//! Explicit HTTPS-proxy application Host. Every data route, including aliases,
//! passes authentication and the same capability resolver before dispatch.
use crate::{
    auth,
    authorization::{self, Authorization, Capability},
    user_registry::UserRegistry,
};
use read_tools::ToolError;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::Read,
    net::SocketAddr,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tiny_http::{Header, Response, Server};

pub struct MultiUserConfig {
    pub root: PathBuf,
    pub addr: SocketAddr,
    pub origin: String,
}
pub struct RunningMultiUserServer {
    pub url: String,
    stop: Arc<AtomicBool>,
    handles: Vec<thread::JoinHandle<()>>,
    access: Arc<Authorization>,
    waiters: Arc<Mutex<Vec<thread::JoinHandle<()>>>>,
}
impl RunningMultiUserServer {
    pub fn observability_status(&self) -> crate::observability::ObservabilityStatus {
        self.access.runs.observability.status()
    }

    pub fn shutdown(mut self) {
        self.access.runs.stop();
        self.stop.store(true, Ordering::Release);
        for h in self.handles.drain(..) {
            let _ = h.join();
        }
        for h in self.waiters.lock().unwrap().drain(..) {
            let _ = h.join();
        }
        self.access.runs.observability.shutdown();
        if let Err(e) = self.access.users.lock().unwrap().flush_reads() {
            eprintln!("User flush: {}", e.error_code);
        }
    }
    pub fn wait(mut self) {
        for h in self.handles.drain(..) {
            let _ = h.join();
        }
    }
}
pub(crate) struct Site {
    origin: String,
    host: String,
    pub(crate) mail: crate::account_mail::AccountMail,
}
impl Site {
    pub(crate) fn new(origin: &str) -> Result<Self, String> {
        let parsed = url::Url::parse(origin).map_err(|_| "Expected an HTTPS origin".to_string())?;
        if parsed.scheme() != "https"
            || parsed.host_str().is_none()
            || parsed.path() != "/"
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("Expected an HTTPS origin without credentials or a path".into());
        }
        let normalized = parsed.origin().ascii_serialization();
        let host = normalized.strip_prefix("https://").unwrap().to_string();
        Ok(Self {
            mail: crate::account_mail::AccountMail::disabled(&normalized),
            origin: normalized,
            host,
        })
    }
    fn validate(&self, headers: &Headers, write: bool) -> Result<(), ToolError> {
        if headers.get("Host") != Some(self.host.as_str()) {
            return Err(authorization::forbidden());
        }
        if (write || headers.get("Origin").is_some())
            && headers.get("Origin") != Some(self.origin.as_str())
        {
            return Err(crate::user_storage_paths::error(
                "ORIGIN_REJECTED",
                "permission",
                "Request origin is not trusted",
            ));
        }
        Ok(())
    }
}
pub(crate) struct Headers(pub Vec<(String, String)>);
impl Headers {
    pub(crate) fn get(&self, name: &str) -> Option<&str> {
        let mut values = self
            .0
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name));
        let value = values.next()?.1.as_str();
        if values.next().is_some() {
            None
        } else {
            Some(value)
        }
    }
}
pub(crate) struct HttpReply {
    media: Option<PathBuf>,
    pub status: u16,
    pub body: Vec<u8>,
    pub content_type: String,
    pub cookie: Option<String>,
    extra_headers: Vec<(String, String)>,
    waiting: Option<PendingReply>,
    observation: Option<(
        Arc<crate::agent_stream::RunStream>,
        authorization::AuthorizedObservation,
        Option<u64>,
    )>,
}
impl HttpReply {
    pub(crate) fn json(value: Value) -> Self {
        Self {
            media: None,
            status: 200,
            body: value.to_string().into_bytes(),
            content_type: "application/json; charset=utf-8".into(),
            cookie: None,
            extra_headers: vec![],
            observation: None,
            waiting: None,
        }
    }
    fn from_reply(reply: crate::Reply) -> Self {
        if reply.status >= 400 {
            let mut result = Self::json(
                json!({"error_code":"REQUEST_FAILED","message":"The requested operation could not be completed"}),
            );
            result.status = reply.status;
            result
        } else {
            Self {
                media: None,
                status: reply.status,
                body: reply.body.into_bytes(),
                content_type: "application/json; charset=utf-8".into(),
                cookie: None,
                extra_headers: vec![],
                observation: None,
                waiting: None,
            }
        }
    }
    fn error(error: ToolError) -> Self {
        let status = match error.category.as_str() {
            "authentication" => 401,
            "permission" => 403,
            "not_found" => 404,
            "rate_limit" => 429,
            "validation" => 400,
            "conflict" => 409,
            "not_implemented" => 501,
            _ => 503,
        };
        let message = match status {
            401 => "Sign in with an active account",
            403 => "Operation or request origin is not permitted",
            404 => "Object is unavailable",
            429 => "Capacity reached; try again later",
            501 => "This operation is not enabled in this service version",
            400 => "Invalid request",
            _ => "The operation could not be completed",
        };
        let mut reply = Self::json(json!({"error_code":error.error_code,"category":error.category,"message":message}));
        reply.status = status;
        reply
    }
}
fn method_error() -> ToolError {
    crate::user_storage_paths::error("METHOD_NOT_ALLOWED", "method", "Unsupported method")
}
fn expect_method(method: &str, expected: &str) -> Result<(), ToolError> {
    if method == expected {
        Ok(())
    } else {
        Err(method_error())
    }
}
fn invalid() -> ToolError {
    crate::user_storage_paths::error("INVALID_REQUEST", "validation", "Invalid request")
}

fn request_body_limit(url: &str, default: usize) -> usize {
    let path = url.split('?').next().unwrap_or(url);
    let action = path.strip_prefix("/api/workspaces/").and_then(|rest| rest.split_once('/')).map(|(_, action)| action);
    match action {
        // A supported 4 MiB PNG needs ~5.34 MiB as base64, plus question context.
        Some("agent/runs" | "reader/video_draft") => default.max(6 * 1024 * 1024),
        Some("reader/voice-transcribe") => crate::voice_input::REQUEST_BYTES,
        _ => default,
    }
}
pub(crate) use reader_service::service_error::now;

pub fn start(config: MultiUserConfig) -> Result<RunningMultiUserServer, String> {
    if !config.addr.ip().is_loopback() {
        return Err(
            "Multi-user backend must bind loopback behind the configured HTTPS proxy".into(),
        );
    }
    let mut site = Site::new(&config.origin)?;
    site.mail = crate::account_mail::AccountMail::from_env(&site.origin)?;
    let site = Arc::new(site);
    let mut access = Authorization::new(UserRegistry::open(&config.root).map_err(|e| e.error_code)?)
        .map_err(|e| e.error_code)?;
    access.runs.observability = crate::observability::ObservabilityRuntime::from_env();
    let access = Arc::new(access);
    if !access.runs.load_model_settings().map_err(|error|error.message)? {
        if let Some(settings)=runtime::model_settings::ModelSettings::from_env()? {
            let provider=settings.resolve(runtime::model_settings::ModelPurpose::Agent)?;
            if let Err(e)=access.spend.validate_provider(&provider.base_url,&provider.model) {
                eprintln!("Managed model sends unavailable: {}; check model-rates.json",e.code());
            }
            access.runs.configure_model_catalog(settings).map_err(|error|error.message)?;
        }
    }
    start_with_access(config.addr, site, access)
}
pub(crate) fn start_with_access(
    addr: SocketAddr,
    site: Arc<Site>,
    access: Arc<Authorization>,
) -> Result<RunningMultiUserServer, String> {
    if !addr.ip().is_loopback() {
        return Err("Multi-user backend must bind loopback".into());
    }
    access.runs.recover(&access).map_err(|e| e.error_code)?;
    let server =
        Arc::new(Server::http(addr).map_err(|_| "Could not bind multi-user backend".to_string())?);
    let url = format!(
        "http://{}",
        server.server_addr().to_ip().ok_or("Expected IP listener")?
    );
    let stop = Arc::new(AtomicBool::new(false));
    let mut handles = Vec::new();
    if let Some(warmup) = crate::semantic_retrieval::preload() { handles.push(warmup); }
    #[cfg(unix)]
    handles.push(crate::online_publication::start(
        access.users.lock().unwrap().writer(), stop.clone(),
    )?);
    let waiters = Arc::new(Mutex::new(Vec::<thread::JoinHandle<()>>::new()));
    {
        let (access, stop) = (access.clone(), stop.clone());
        handles.push(thread::spawn(move || {
            let cancellation=runtime::run_context::CancellationToken::with_host_stop(stop.clone());
            let mut backlog=access.users.lock().unwrap().pending_coach_owners().unwrap_or_else(|error| {
                eprintln!("Teaching coach recovery: {}",error.error_code); Default::default()
            });
            let mut recovered=std::collections::BTreeSet::new();
            while !stop.load(Ordering::Acquire) {
                let mut users=access.users.lock().unwrap().loaded_users();
                if let Some(owner)=backlog.pop_front() {
                    match access.users.lock().unwrap().load_for_review(&owner,&now().to_string()) {
                        Ok(handle) => if !users.iter().any(|user|Arc::ptr_eq(user,&handle)) {users.push(handle);},
                        Err(error) if error.error_code=="USER_RUNTIME_CAPACITY" => backlog.push_back(owner),
                        Err(error) => eprintln!("Teaching coach recovery: {}",error.error_code),
                    }
                }
                let mut progressed=false;
                for handle in users {
                    if cancellation.is_cancelled() {break;}
                    let owner=handle.lock().unwrap().user_id().unwrap().to_owned();
                    if recovered.insert(owner.clone()) {
                        if let Err(error)=crate::teaching_coach::recover_user(&handle.lock().unwrap()) {
                            recovered.remove(&owner);
                            eprintln!("Teaching coach recovery: {}",error.error_code);
                            continue;
                        }
                    }
                    match crate::teaching_coach::tick_network(&access,&handle,&cancellation) {
                        Ok(changed) => progressed |= changed,
                        Err(error) => eprintln!("Teaching coach: {}",error.error_code),
                    }
                    match crate::practice_check::tick_network(&access,&handle,&cancellation) {
                        Ok(changed) => progressed |= changed,
                        Err(error) => eprintln!("Practice check: {}",error.error_code),
                    }
                    match crate::learning_map_build::tick_network(&access,&handle,&cancellation) {
                        Ok(changed) => progressed |= changed,
                        Err(error) => eprintln!("Learning map: {}",error.error_code),
                    }
                    // Keep pending work discoverable if this idle user is evicted.
                    if handle.lock().unwrap().learning_store().and_then(|store|store.coach_job_workspaces()).is_ok_and(|scopes|!scopes.is_empty())
                        && !backlog.contains(&owner) {backlog.push_back(owner);}
                }
                if !progressed {thread::sleep(Duration::from_millis(100));}
            }
        }));
    }
    {
        let (access, stop) = (access.clone(), stop.clone());
        handles.push(thread::spawn(move || {
            let cancellation = runtime::run_context::CancellationToken::with_host_stop(stop.clone());
            let mut backlog = access.users.lock().unwrap().pending_review_owners().unwrap_or_else(|e| {
                eprintln!("Memory review recovery: {}",e.error_code); Default::default()
            });
            while !stop.load(Ordering::Acquire) {
                crate::multi_user_review::remember_pending(&access, &mut backlog);
                let now_ms = time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000;
                let recovering = backlog.pop_front().map(|owner| {
                    let handle = access.users.lock().unwrap().load_for_review(&owner,&now_ms.to_string());
                    (owner,handle)
                });
                crate::multi_user_review::tick(&access, &cancellation, now_ms as u64);
                if let Some((owner,handle)) = recovering {
                    match handle {
                        Ok(handle) => if handle.lock().unwrap().store.review_state().review_jobs.iter().any(|j| j.status.is_pending()) { backlog.push_back(owner); },
                        Err(e) if e.error_code == "USER_RUNTIME_CAPACITY" => backlog.push_back(owner),
                        Err(e) => eprintln!("Memory review recovery: {}",e.error_code),
                    }
                }
                for _ in 0..10 {
                    if stop.load(Ordering::Acquire) { break; }
                    thread::sleep(Duration::from_millis(100));
                }
            }
        }));
    }
    {
        let (access, stop) = (access.clone(), stop.clone());
        handles.push(thread::spawn(move || {
            let mut last = std::time::Instant::now();
            while !stop.load(Ordering::Acquire) {
                thread::sleep(Duration::from_millis(100));
                if last.elapsed() < Duration::from_secs(60) {
                    continue;
                }
                if let Err(e) = access
                    .workspaces
                    .lock()
                    .unwrap()
                    .evict_idle(std::time::Instant::now())
                {
                    eprintln!("Workspace maintenance: {}", e.error_code);
                }
                if let Err(e) = crate::cloud_storage::maintenance(&access, now()) {
                    eprintln!("Cloud storage maintenance: {}", e.error_code);
                }
                last = std::time::Instant::now();
            }
        }));
    }
    for _ in 0..access.resources.limits.active_runs {
        let (access, stop) = (access.clone(), stop.clone());
        handles.push(thread::spawn(move || {
            while !stop.load(Ordering::Acquire) {
                match access.runs.run_one(&access) {
                    Ok(true) => continue,
                    Ok(false) => {}
                    Err(e) => eprintln!("Run worker: {}", e.error_code),
                }
                thread::sleep(Duration::from_millis(100));
            }
        }));
    }
    for _ in 0..access.resources.limits.http_workers {
        let waiters = waiters.clone();
        let (server, stop, site, access) =
            (server.clone(), stop.clone(), site.clone(), access.clone());
        handles.push(thread::spawn(move || {
            while !stop.load(Ordering::Acquire) {
                let Ok(Some(mut request)) = server.recv_timeout(Duration::from_millis(100)) else {
                    continue;
                };
                let method = request.method().to_string();
                let url = request.url().to_string();
                let headers = Headers(
                    request
                        .headers()
                        .iter()
                        .map(|h| (h.field.to_string(), h.value.to_string()))
                        .collect(),
                );
                let mut body = String::new();
                let limit = request_body_limit(&url, access.resources.limits.request_bytes);
                let read = request
                    .as_reader()
                    .take(limit as u64 + 1)
                    .read_to_string(&mut body);
                let reply = if body.len() > limit {
                    let mut reply = HttpReply::json(json!({"error_code":"REQUEST_TOO_LARGE", "category":"validation", "message":"图片或附件过大，请缩小后重新发送。"}));
                    reply.status = 413;
                    reply
                } else if read.is_err() {
                    HttpReply::error(invalid())
                } else {
                    dispatch(&access, &site, &method, &url, &headers, &body, now())
                };
                if let Some((stream, permit, cursor)) = reply.observation {
                    crate::agent_stream::serve_authorized(request, stream, cursor, permit);
                    continue;
                }
                if let Some(wait) = reply.waiting {
                    let access = access.clone();
                    let stop = stop.clone();
                    let mut handles = waiters.lock().unwrap();
                    let mut pending = Vec::new();
                    for handle in handles.drain(..) {
                        if handle.is_finished() {
                            let _ = handle.join();
                        } else {
                            pending.push(handle);
                        }
                    }
                    *handles = pending;
                    handles.push(thread::spawn(move || {
                        let reply = match wait {
                            PendingReply::Turn(wait) => wait_for_turn(&access, &wait),
                            PendingReply::Voice(task) => match task.execute(&access,
                                runtime::run_context::CancellationToken::with_host_stop(stop)) {
                                Ok(value) => HttpReply::json(value),
                                Err(error) => HttpReply::error(error),
                            },
                            PendingReply::Guidance(task) => match task.execute(
                                &access, runtime::run_context::CancellationToken::with_host_stop(stop),
                            ) {
                                Ok(value) => HttpReply::json(value),
                                Err(error) => HttpReply::error(error),
                            },
                            PendingReply::Translation(task) => match task.execute(
                                &access,
                                runtime::run_context::CancellationToken::with_host_stop(stop),
                            ) {
                                Ok(value) => HttpReply::json(value),
                                Err(error) => HttpReply::error(error),
                            },
                        };
                        respond(request, reply);
                    }));
                    continue;
                }
                respond(request, reply);
            }
        }));
    }
    Ok(RunningMultiUserServer {
        url,
        stop,
        handles,
        access,
        waiters,
    })
}

fn respond(request: tiny_http::Request, reply: HttpReply) {
    if let Some(path) = reply.media {
        if let Some(root) = std::env::var_os("UNDERSTAND_BOOK_MEDIA_ACCEL_ROOT").filter(|_| reply.content_type != "application/octet-stream") {
            if let Some(uri) = crate::video_media::accel_uri(&path, std::path::Path::new(&root)) {
                let response = Response::empty(200)
                    .with_header(Header::from_bytes("X-Accel-Redirect", uri).unwrap())
                    .with_header(Header::from_bytes("Content-Type", crate::video_media::content_type(&path)).unwrap())
                    .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap());
                let _ = request.respond(response);
                return;
            }
        }
        if reply.content_type == "application/octet-stream" {
            match std::fs::File::open(path) {
                Ok(file) => {
                    let mut response = Response::from_file(file).with_chunked_threshold(usize::MAX);
                    for (name, value) in reply.extra_headers.into_iter().chain([
                        ("Content-Type".into(), reply.content_type),
                        ("Cache-Control".into(), "no-store".into()),
                        ("X-Content-Type-Options".into(), "nosniff".into()),
                    ]) {
                        if let Ok(header) = Header::from_bytes(name, value) { response.add_header(header); }
                    }
                    let _ = request.respond(response);
                }
                Err(_) => { let _ = request.respond(Response::empty(404)); }
            }
        } else {
            crate::video_media::serve(request, &path);
        }
        return;
    }
    let remote_mcp = request.url().split('?').next() == Some("/mcp");
    let mut response = Response::from_data(reply.body).with_status_code(reply.status);
    if remote_mcp && reply.status == 405 {
        response.add_header(Header::from_bytes("Allow", "POST").unwrap());
    }
    if remote_mcp && reply.status == 401 {
        response.add_header(Header::from_bytes("WWW-Authenticate", "Bearer realm=\"understand-book-mcp\"").unwrap());
    }
    if reply.content_type == "application/pdf" {
        // Both complete and bounded PDF responses have a known Content-Length.
        response = response.with_chunked_threshold(usize::MAX);
    }
    for (key, value) in reply.extra_headers {
        response.add_header(Header::from_bytes(key, value).unwrap());
    }
    for (key, value) in [
                    ("Content-Type", reply.content_type.as_str()), ("Cache-Control", "no-store"),
                    ("X-Content-Type-Options", "nosniff"), ("Referrer-Policy", "same-origin"),
                    ("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
                ] { response.add_header(Header::from_bytes(key, value).unwrap()); }
    if let Some(cookie) = reply.cookie {
        response.add_header(Header::from_bytes("Set-Cookie", cookie).unwrap());
    }
    if reply.status == 429 {
        response.add_header(Header::from_bytes("Retry-After", "60").unwrap());
    }
    let _ = request.respond(response);
}

pub(crate) fn dispatch(
    access: &Arc<Authorization>,
    site: &Site,
    method: &str,
    url: &str,
    headers: &Headers,
    body: &str,
    now: i64,
) -> HttpReply {
    if url.split('?').next() == Some("/mcp") {
        if let Err(error) = site.validate(headers, false) {
            return HttpReply::error(error);
        }
        return crate::remote_mcp::dispatch(access, &site.origin, method, headers, body);
    }
    let result = (|| -> Result<HttpReply, ToolError> {
        site.validate(headers, !matches!(method, "GET" | "HEAD"))?;
        // Only this fixed credential-free shell is public. No SPA/static fallback for unknown URLs.
        if method == "GET" {
            let public = match url.split('?').next().unwrap_or(url) {
                "/" | "/login" => Some((
                    include_str!("multi_user_login.html"),
                    "text/html; charset=utf-8",
                )),
                "/auth.js" => Some((
                    include_str!("multi_user_login.js"),
                    "text/javascript; charset=utf-8",
                )),
                "/auth.css" => Some((
                    include_str!("multi_user_login.css"),
                    "text/css; charset=utf-8",
                )),
                _ => None,
            };
            if let Some((body, content_type)) = public {
                return Ok(HttpReply {
                    media: None,
                    status: 200,
                    body: body.as_bytes().to_vec(),
                    content_type: content_type.into(),
                    cookie: None,
                    extra_headers: vec![],
                    observation: None,
                    waiting: None,
                });
            }
        }
        let (path, _) = authorization::canonical(url)?;
        if matches!(url, "/api/auth/register/start" | "/api/auth/register/resend" | "/api/auth/register/complete") {
            expect_method(method, "POST")?;
            let result = match path {
                "/auth/register/start" => access.registration.start(serde_json::from_str(body).map_err(|_| invalid())?, &site.mail, now),
                "/auth/register/resend" => access.registration.resend(serde_json::from_str(body).map_err(|_| invalid())?, &site.mail, now),
                _ => access.registration.complete(serde_json::from_str(body).map_err(|_| invalid())?, now).map_err(Into::into),
            };
            return Ok(match result {
                Ok(value) => HttpReply::json(value),
                Err(failure) => {
                    let mut reply = HttpReply::error(failure.error);
                    if let Some(request) = failure.request {
                        let mut body: Value = serde_json::from_slice(&reply.body).unwrap();
                        body.as_object_mut().unwrap().extend(request.as_object().unwrap().clone());
                        reply.body = body.to_string().into_bytes();
                    }
                    reply
                }
            });
        }
        let token = headers
            .get("Cookie")
            .and_then(|c| auth::token_from_cookie(c).ok());
        if matches!(url, "/api/auth/password/forgot" | "/api/auth/password/reset") {
            expect_method(method, "POST")?;
            let resetting = path == "/auth/password/reset";
            let value = if resetting {
                access.password.reset(serde_json::from_str(body).map_err(|_| invalid())?, now)?
            } else {
                access.password.forgot(serde_json::from_str(body).map_err(|_| invalid())?, &site.mail, now)?
            };
            let mut reply = HttpReply::json(value);
            if resetting { reply.cookie = Some(auth::cookie("", true)); }
            return Ok(reply);
        }
        if path == "/auth/login" {
            expect_method(method, "POST")?;
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Login {
                username: String,
                password: String,
            }
            let input: Login = serde_json::from_str(body).map_err(|_| invalid())?;
            let token = access
                .auth
                .login(&input.username, &input.password, token, now)?;
            let principal = access.auth.authenticate(&token, now)?;
            let mut reply =
                HttpReply::json(json!({"user_id":principal.user_id(),"email":access.auth.email(&principal,now)?,"csrf_token":auth::csrf(&token)}));
            reply.cookie = Some(auth::cookie(&token, false));
            return Ok(reply);
        }
        if path == "/auth/desktop/exchange" {
            expect_method(method, "POST")?;
            if !crate::parse_query(url).1.is_empty() { return Err(invalid()); }
            return access.auth.desktop_exchange(serde_json::from_str(body).map_err(|_| invalid())?, now)
                .map(|session| HttpReply::json(json!(session)));
        }
        let token = token.ok_or_else(auth::unauthenticated)?;
        let principal = access.auth.authenticate(token, now)?;
        if !matches!(method, "GET" | "HEAD")
            && headers.get("X-CSRF-Token") != Some(auth::csrf(token).as_str())
        {
            return Err(crate::user_storage_paths::error(
                "CSRF_REJECTED",
                "permission",
                "CSRF token is required",
            ));
        }
        let (_, query) = crate::parse_query(url);
        let input: Value = if body.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(body).map_err(|_| invalid())?
        };
        if path.starts_with("/admin/") && url.starts_with("/api/admin/") {
            access.auth.require_reader_admin(&principal, now)?;
            return crate::admin_api::dispatch(access, &principal, method, path, &query, input, now)
                .map(HttpReply::json);
        }
        for key in [
            "user_id",
            "owner_user_id",
            "dir",
            "book_dir",
            "service_root",
        ] {
            if query.contains_key(key) || input.get(key).is_some() {
                return Err(invalid());
            }
        }
        let capability = authorization::capability(path)?;
        // Account management does not load private Reader state.
        match capability {
            Capability::DesktopAuthorize => {
                expect_method(method, "POST")?;
                if !query.is_empty() { return Err(invalid()); }
                return access.auth.desktop_authorize(&principal, serde_json::from_value(input).map_err(|_| invalid())?, now)
                    .map(|authorization| HttpReply::json(json!(authorization)));
            }
            Capability::CloudPlans => {
                expect_method(method, "GET")?;
                if !query.is_empty() || !input.is_null() { return Err(invalid()); }
                let control = access.admin.control.lock().unwrap();
                return crate::cloud_plans::summary(&control.connection, principal.user_id(), now).map(HttpReply::json);
            }
            Capability::CloudStorage => {
                if !query.is_empty() || (method == "GET" && !input.is_null()) { return Err(invalid()); }
                return crate::cloud_storage::request(access, principal.user_id(), method, input, now).map(HttpReply::json);
            }
            Capability::CloudStorageDownload => {
                expect_method(method, "GET")?;
                if query.len() != 1 || !input.is_null() { return Err(invalid()); }
                let storage_id = query.get("storage_id").ok_or_else(invalid)?;
                let (path, filename) = crate::cloud_storage::download(access, principal.user_id(), storage_id)?;
                let encoded: String = url::form_urlencoded::byte_serialize(filename.as_bytes()).collect();
                let mut reply = HttpReply::json(Value::Null);
                reply.content_type = "application/octet-stream".into();
                reply.media = Some(path);
                reply.extra_headers.push(("Content-Disposition".into(), format!("attachment; filename*=UTF-8''{}", encoded.replace('+', "%20"))));
                return Ok(reply);
            }
            Capability::WorkspaceReleaseUse(ref id,version) => {
                expect_method(method,"POST")?;
                if !query.is_empty(){return Err(invalid());}
                return access.admin.control.lock().unwrap().use_workspace_release(principal.user_id(),id,version,
                    serde_json::from_value(input).map_err(|_|invalid())?,now).map(HttpReply::json);
            }
            Capability::WorkspaceInstance(ref workspace,action) => {
                if action == "course" {
                    let context = access.context(principal.clone(), now)?;
                    return crate::inquiry_course::request(access, &context, principal.user_id(), workspace, method, &query, input, now).map(HttpReply::json);
                }
                let mut control=access.admin.control.lock().unwrap();
                let result=match (method,action) {
                    ("GET","") if query.is_empty() => control.workspace_release_instance(principal.user_id(),workspace),
                    ("GET","preview") if query.len()==1 => {
                        let version=query.get("version").ok_or_else(invalid)?.parse().map_err(|_|invalid())?;
                        control.preview_workspace_release_update(principal.user_id(),workspace,version)
                    },
                    ("POST","update") if query.is_empty() => control.update_workspace_release_instance(principal.user_id(),workspace,serde_json::from_value(input).map_err(|_|invalid())?,now),
                    _=>Err(invalid()),
                };
                return result.map(HttpReply::json);
            }
            Capability::WorkspaceRelease(ref reference, export) => {
                expect_method(method, "GET")?;
                if !(input.is_null() || input.as_object().is_some_and(|value|value.is_empty())) { return Err(invalid()); }
                let result = if let Some((id, version)) = reference {
                    if !query.is_empty() { return Err(invalid()); }
                    access.admin.workspace_release(Some(principal.user_id()),id,*version,export)
                } else {
                    let mut pagination = query.clone();
                    let book_id = pagination.remove("book_id");
                    let (limit,offset) = crate::admin_api::page(&pagination)?;
                    access.admin.workspace_releases(Some(principal.user_id()),limit,offset,book_id.as_deref())
                };
                return result.map(HttpReply::json);
            }
            Capability::CostSummary => {
                expect_method(method, "GET")?;
                if input.as_object().is_some_and(|v|!v.is_empty()) { return Err(invalid()); }
                let mut pagination = query.clone();
                let range = if pagination.contains_key("from") || pagination.contains_key("to") {
                    Some(crate::admin_usage::range(&mut pagination,now)?)
                } else { None };
                let (limit,offset) = crate::admin_api::page(&pagination)?;
                return access.spend.cost_summary(Some(principal.user_id()),range.as_ref(),limit,offset,true,now).map(HttpReply::json);
            }
            Capability::LearningWorkspace(ref id, action) => {
                if !query.is_empty() || (method == "GET" && !input.is_null()) {
                    return Err(invalid());
                }
                if action == "notes" {
                    expect_method(method, "POST")?;
                    let scope = id.as_deref().ok_or_else(invalid)?;
                    let workspace = access.learning_workspace_metadata(principal.user_id(), scope)?;
                    let operation = path.rsplit('/').next().ok_or_else(invalid)?;
                    if workspace.archived && !matches!(operation, "list" | "read" | "source.resolve" | "source.read") {
                        return Err(crate::user_storage_paths::error("LEARNING_WORKSPACE_ARCHIVED", "conflict", "Restore the learning workspace before changing its notes"));
                    }
                    let context = access.context(principal, now)?;
                    let user = context.user.lock().unwrap();
                    if matches!(operation, "source.resolve" | "source.read") {
                        let owner = context.user_id();
                        let binding = crate::workspace_notes_api::scoped_source_binding(&user, Some(scope), &input)?;
                        return if operation == "source.read" {
                            crate::cross_book::source_window(&access.library, owner, &binding, &input)
                        } else {
                            crate::cross_book::source_view(&access.library, owner, &binding, false)
                        }.map(HttpReply::json);
                    }
                    return crate::workspace_notes_api::account(&user, scope, operation, &input, &now.to_string()).map(HttpReply::json);
                }
                if action == "preparations" {
                    access.learning_workspace_metadata(principal.user_id(), id.as_deref().ok_or_else(invalid)?)?;
                    return crate::personal_preparations::request(access, principal.user_id(), id.as_deref().ok_or_else(invalid)?, method, input, now).map(HttpReply::json);
                }
                if action == "records" {
                    let context = access.context(principal, now)?;
                    return crate::learning_record_api::linked_request(access, &context, method,
                        id.as_deref().ok_or_else(invalid)?, input, now).map(HttpReply::json);
                }
                return access.learning_workspace_request(&principal, method, id.as_deref(), action, input, now)
                    .map(HttpReply::json);
            }
            Capability::McpList => {
                expect_method(method, "GET")?;
                if !query.is_empty() || !matches!(input, Value::Null) { return Err(invalid()); }
                let credentials = access.mcp_access.list(&principal, now)?;
                let usage = crate::remote_mcp::usage_value(access.mcp_usage.status(principal.user_id())?, 0, Value::Null, &site.origin);
                return Ok(HttpReply::json(json!({"credentials":credentials,"usage":usage,"mcp_url":format!("{}/mcp", site.origin)})));
            }
            Capability::McpCreate => {
                expect_method(method, "POST")?;
                if !query.is_empty() { return Err(invalid()); }
                let input: crate::mcp_access::Create = serde_json::from_value(input).map_err(|_| invalid())?;
                return Ok(HttpReply::json(json!(access.mcp_access.create(&principal, &input.label, now)?)));
            }
            Capability::McpRevoke(ref id) => {
                expect_method(method, "POST")?;
                if !query.is_empty() || !(input.is_null() || input.as_object().is_some_and(|v|v.is_empty())) { return Err(invalid()); }
                access.mcp_access.revoke(&principal, id, now)?;
                return Ok(HttpReply::json(json!({"revoked":true})));
            }
            Capability::Password => {
                expect_method(method, "POST")?;
                if !query.is_empty() { return Err(invalid()); }
                let value = access.password.change(&principal, serde_json::from_value(input).map_err(|_| invalid())?, &access.auth, now)?;
                let mut reply = HttpReply::json(value);
                reply.cookie = Some(auth::cookie("", true));
                return Ok(reply);
            }
            Capability::EmailBinding => {
                expect_method(method, "POST")?;
                if !query.is_empty() { return Err(invalid()); }
                let result = match path {
                    "/account/email/start" => access.email_binding.start(&principal, serde_json::from_value(input).map_err(|_| invalid())?, &access.auth, &site.mail, now),
                    "/account/email/resend" => access.email_binding.resend(&principal, serde_json::from_value(input).map_err(|_| invalid())?, &site.mail, now),
                    _ => access.email_binding.complete(&principal, serde_json::from_value(input).map_err(|_| invalid())?, now).map_err(Into::into),
                };
                return Ok(match result {
                    Ok(value) => HttpReply::json(value),
                    Err(failure) => {
                        let mut reply = HttpReply::error(failure.error);
                        if let Some(request) = failure.request {
                            let mut body: Value = serde_json::from_slice(&reply.body).unwrap();
                            body.as_object_mut().unwrap().extend(request.as_object().unwrap().clone());
                            reply.body = body.to_string().into_bytes();
                        }
                        reply
                    }
                });
            }
            Capability::Allowance => {
                expect_method(method, "GET")?;
                if !query.is_empty() || input.as_object().is_some_and(|v|!v.is_empty()) { return Err(invalid()); }
                return access.spend.allowance(principal.user_id(), now).map(HttpReply::json);
            }
            Capability::AccountUsage => {
                expect_method(method, "GET")?;
                if input.as_object().is_some_and(|v|!v.is_empty()) { return Err(invalid()); }
                let mut pagination = query.clone();
                let reference = crate::admin_api::charge_reference(&mut pagination,true)?;
                let range = if pagination.contains_key("from") || pagination.contains_key("to") {
                    Some(crate::admin_usage::range(&mut pagination,now)?)
                } else { None };
                let (limit,offset) = crate::admin_api::page(&pagination)?;
                return access.spend.charges(Some(principal.user_id()),false,limit,offset,true,range.as_ref(),reference.as_ref().map(|(kind,value)|(*kind,value.as_str())),Some("account")).map(HttpReply::json);
            }
            Capability::Presence => {
                expect_method(method, "POST")?;
                if !query.is_empty() || input.as_object().is_none_or(|object| !object.is_empty()) {
                    return Err(invalid());
                }
                access.monitor.heartbeat(&principal);
                return Ok(HttpReply::json(json!({"ok":true})));
            }
            Capability::Me => {
                expect_method(method, "GET")?;
                return Ok(HttpReply::json(
                    json!({"user_id":principal.user_id(),"email":access.auth.email(&principal,now)?,"is_guest":access.auth.is_guest(&principal,now)?,"csrf_token":auth::csrf(token),"capabilities":{"presentation":access.sandbox.capability(),"admin":access.auth.is_reader_admin(&principal, now)?}}),
                ));
            }
            Capability::Logout => {
                expect_method(method, "POST")?;
                access.auth.logout(&principal)?;
                let mut reply = HttpReply::json(json!({"ok":true}));
                reply.cookie = Some(auth::cookie("", true));
                return Ok(reply);
            }
            _ => {}
        }
        let context = access.context(principal, now)?;
        match capability {
            Capability::Videos => {
                expect_method(method, "GET")?;
                let root = access.users.lock().unwrap().writer().root().to_path_buf();
                Ok(HttpReply::json(json!({"videos":crate::video_media::catalog(&root, context.user_id())})))
            }
            Capability::Video(reference, leaf) => {
                let root = access.users.lock().unwrap().writer().root().to_path_buf();
                let dir = crate::video_media::authorized_dir(&root, context.user_id(), &reference)?;
                match (leaf.as_str(), method) {
                    ("status", "GET") => Ok(HttpReply::json(crate::video_media::projection(&dir)?)),
                    ("transcript", "GET") => {
                        let (publication, _) = crate::video_media::linked_publication(&dir)?;
                        access.library.lock().unwrap().authorize(context.user_id(), &publication)?;
                        Ok(HttpReply::json(crate::video_media::transcript(&dir)?))
                    },
                    ("media", "GET" | "HEAD") => {
                        let mut reply = HttpReply::json(json!({}));
                        reply.media = Some(crate::video_media::media_path(&dir)?);
                        Ok(reply)
                    }
                    ("ask", "POST") => Err(crate::user_storage_paths::error("VIDEO_TRANSCRIPT_NOT_READY", "conflict", "全片转写与首个发布尚未就绪")),
                    _ => Err(authorization::missing()),
                }
            }
            Capability::Library => {
                expect_method(method, "GET")?;
                Ok(HttpReply::json(
                    json!({"books":access.library.lock().unwrap().list(context.user_id())?}),
                ))
            }
            Capability::BoardLibrary => {
                expect_method(method, "GET")?;
                if !query.is_empty() || !input.is_null() { return Err(invalid()); }
                let user = context.user.lock().unwrap();
                crate::board_api::account_list(&user).map(HttpReply::json)
            }
            Capability::Book(reference, leaf) => {
                let user = context.user.lock().unwrap();
                let mut library = access.library.lock().unwrap();
                library
                    .authorize(context.user_id(), &reference)
                    .map_err(|_| authorization::missing())?;
                if !authorization::book_leaf_allowed(&leaf) {
                    return Err(authorization::missing());
                }
                // Conditional and range requests never bypass material authorization.
                if !matches!(method, "GET" | "HEAD") {
                    return Err(method_error());
                }
                if leaf == "video_playback" {
                    // A regular book returns null without opening or parsing its content.
                    return Ok(HttpReply::json(library.video_playback(context.user_id(), &reference)?));
                }
                if leaf.starts_with("music/") {
                    let mut reply = HttpReply::json(json!({}));
                    reply.media = Some(library.music_asset(context.user_id(), &reference, &leaf)?);
                    return Ok(reply);
                }
                if leaf == "video/media" || leaf.starts_with("video/playback/") {
                    let (directory, cache) = library.video_directories(context.user_id(), &reference)?;
                    let mut reply = HttpReply::json(json!({}));
                    reply.media = Some(if leaf == "video/media" {
                        directory.join(crate::video_playback::source(&directory)?.source.imported_path)
                    } else { crate::video_playback::file(&cache, &leaf)? });
                    return Ok(reply);
                }
                if matches!(leaf.as_str(), "pdf/original" | "original.pdf") {
                    // No validators are emitted, so an If-Range request gets the full representation.
                    let range = if method == "GET" && headers.get("If-Range").is_none() {
                        headers.get("Range")
                    } else {
                        None
                    };
                    let pdf = library.pdf(context.user_id(), &reference, range)
                        .map_err(|_| authorization::missing())?;
                    let mut extra_headers = vec![("Accept-Ranges".into(), "bytes".into())];
                    if let Some(value) = pdf.content_range {
                        extra_headers.push(("Content-Range".into(), value));
                    }
                    return Ok(HttpReply {
                        status: pdf.status, body: pdf.body, content_type: "application/pdf".into(),
                        cookie: None, extra_headers, observation: None, waiting: None, media: None,
                    });
                }
                let reply = if leaf.starts_with("assets/") || leaf == "video/cover"
                    || matches!(leaf.as_str(), "pdf/original" | "original.pdf")
                {
                    let asset = library
                        .asset(
                            context.user_id(),
                            &reference,
                            if leaf.starts_with("assets/") || leaf == "video/cover" {
                                &leaf
                            } else {
                                "original.pdf"
                            },
                        )
                        .map_err(|_| authorization::missing())?;
                    HttpReply {
                        media: None,
                        status: asset.status,
                        body: asset.body,
                        content_type: asset.content_type,
                        cookie: None,
                        extra_headers: vec![],
                        observation: None,
                        waiting: None,
                    }
                } else {
                    HttpReply::from_reply(library.read(
                        context.user_id(),
                        &reference,
                        &leaf,
                        &query,
                        &user,
                    )?)
                };
                // tiny_http suppresses HEAD bytes while preserving GET's Content-Length.
                Ok(reply)
            }
            Capability::Recap => {
                expect_method(method, "GET")?;
                Ok(HttpReply::json(serde_json::to_value(crate::session_recap::network(access, &context, &query, &now.to_string())?).unwrap()))
            }
            Capability::History => {
                expect_method(method, "GET")?;
                Ok(HttpReply::json(
                    context.history(query.get("session_id").map(String::as_str))?,
                ))
            }
            Capability::LearningRecords(id) => {
                expect_method(method, "GET")?;
                if !input.is_null() { return Err(invalid()); }
                crate::learning_record_api::read(access, &context, id.as_deref(), &query, now).map(HttpReply::json)
            }
            Capability::PersonalNotes(action) => {
                expect_method(method,"POST")?;
                if !query.is_empty(){return Err(invalid());}
                if action=="search" {
                    let port=crate::agent_run::NetworkUserPort{user:context.user.clone(),access:access.clone(),owner:context.principal.user_id().into(),publication:None};
                    return crate::personal_note_retrieval::search_user(&port,&input).map(HttpReply::json);
                }
                let mut user=context.user.lock().unwrap();
                crate::personal_note_api::dispatch(&mut user,&action,input,&now.to_string()).map(HttpReply::json)
            }
            Capability::Chat(id) => {
                if method == "DELETE" {
                    return Ok(HttpReply::json(
                        access.runs.delete_chat(access, &context, &id)?,
                    ));
                }
                let value = context.history(Some(&id))?;
                expect_method(method, "GET")?;
                Ok(HttpReply::json(value))
            }
            Capability::Admission(wait) => {
                if method == "GET" && !wait {
                    return Ok(HttpReply::json(reader_run_view(access, &context, access.runs.lookup(
                        &context,
                        query.get("client_request_id").ok_or_else(invalid)?,
                        query.get("operation_id").map(String::as_str),
                    )?)?));
                }
                expect_method(method, "POST")?;
                let workspace = if input["scope"]=="personal" {""} else {input["workspace_id"].as_str().ok_or_else(invalid)?};
                admit_reply(access, &context, workspace, &input, &now.to_string(), wait)
            }
            Capability::Workspace(id) => {
                let prefix = format!("/workspaces/{id}");
                let action = path.strip_prefix(&prefix).unwrap().trim_start_matches('/');
                let task_read = action == "learning-task" && method == "GET";
                expect_method(method, if action.is_empty() || action == "resumption" || task_read { "GET" } else { "POST" })?;
                if matches!(action, "agent/runs" | "agent/chat") {
                    return admit_reply(
                        access,
                        &context,
                        &id,
                        &input,
                        &now.to_string(),
                        action == "agent/chat",
                    );
                }
                if action == "reader/voice-status" {
                    let user = context.user.lock().unwrap();
                    access.workspaces.lock().unwrap().check_voice_scene(&context,&user,&access.library,&id,&input)?;
                    return Ok(HttpReply::json(json!({"result":crate::voice_input::status()})));
                }
                if action == "reader/voice-transcribe" {
                    let task = crate::voice_input::PreparedVoice::prepare(access,context,&id,&input)?;
                    let mut reply = HttpReply::json(Value::Null);
                    reply.waiting = Some(PendingReply::Voice(task));
                    return Ok(reply);
                }
                if matches!(action, "reader/guidance" | "tutor/ask-step" | "tutor/grade" | "tutor/coach-step") {
                    let task = crate::reading_guidance::PreparedGuidance::prepare(access, context, &id, action, &input)?;
                    let mut reply = HttpReply::json(Value::Null);
                    reply.waiting = Some(PendingReply::Guidance(task));
                    return Ok(reply);
                }
                if action == "reader/selection.translate" {
                    let task = crate::selection_translation::PreparedTranslation::prepare(
                        access, context, &id, &input,
                    )?;
                    let mut reply = HttpReply::json(Value::Null);
                    reply.waiting = Some(PendingReply::Translation(task));
                    return Ok(reply);
                }
                access.workspace(&context, &id)?;
                let mut user = context.user.lock().unwrap();
                #[cfg(test)]
                let _timing = crate::tests::mu10_tests::measure("user_lock");
                let value = access.workspaces.lock().unwrap().request(
                    &context,
                    &mut user,
                    &access.library,
                    &id,
                    if task_read { "learning-task/state" } else { action },
                    &input,
                    &now.to_string(),
                )?;
                if matches!(action, "attach" | "takeover" | "fork" | "book/open") {
                    access.admin.record_read(context.user_id(), now)?;
                }
                Ok(HttpReply::json(value))
            }
            Capability::ChatAction => {
                let id = input["session_id"].as_str().ok_or_else(invalid)?;
                context.history(Some(id))?;
                expect_method(method, "POST")?;
                if path == "/agent/history/select" {
                    let workspace = input["workspace_id"].as_str().ok_or_else(invalid)?;
                    access.workspace(&context, workspace)?;
                    let mut user = context.user.lock().unwrap();
                    return Ok(HttpReply::json(access.workspaces.lock().unwrap().request(
                        &context,
                        &mut user,
                        &access.library,
                        workspace,
                        "chat/select",
                        &input,
                        &now.to_string(),
                    )?));
                }
                Ok(HttpReply::json(
                    access.runs.delete_chat(access, &context, id)?,
                ))
            }
            Capability::ReadingResumption => {
                expect_method(method, "GET")?;
                let user = context.user.lock().unwrap();
                access.workspaces.lock().unwrap()
                    .latest_resumption(context.user_id(), &user, &access.library)
                    .map(HttpReply::json)
            }
            Capability::LearningTasks => {
                expect_method(method, "GET")?;
                let user = context.user.lock().unwrap();
                crate::learning_task::network_list(&user, context.user_id(),
                    &access.admin.control.lock().unwrap(), &access.library)
                    .map(HttpReply::json)
            }
            Capability::NewWorkspace => {
                expect_method(method, "POST")?;
                let user = context.user.lock().unwrap();
                let value = access.workspaces.lock().unwrap().create(
                    &context,
                    &user,
                    &access.library,
                    &input,
                )?;
                access.admin.record_read(context.user_id(), now)?;
                Ok(HttpReply::json(value))
            }
            Capability::Tutor(mutate) => {
                expect_method(method, if mutate { "POST" } else { "GET" })?;
                let user = context.user.lock().unwrap();
                let scope = query.get("learning_workspace_id").map(String::as_str);
                if let Some(id) = scope {
                    access.learning_workspace_request(&context.principal, "GET", Some(id), "", Value::Null, now)?;
                    access.sync_learning_goal(&user, id, &now.to_string())?;
                }
                let mut learning = user.learning_store_for_workspace(scope)?;
                if let Some(source) = query.get("source_id").filter(|source| !source.is_empty()) {
                    learning = learning.with_source(source);
                }
                let value = if mutate {
                    let request: memory::learning::TutorMutation = serde_json::from_value(input).map_err(|_| invalid())?;
                    if matches!(request.action, memory::learning::TutorAction::SetEnabled { .. }) {
                        return Err(crate::user_storage_paths::error("TUTOR_ACTION_INVALID", "validation", "连续教学开关已移除；提问、接续和练习直接使用各自入口。"));
                    }
                    if matches!(request.action, memory::learning::TutorAction::SyncWorkspaceGoal { .. }) {
                        return Err(invalid());
                    }
                    if let Some(id) = scope.filter(|_| matches!(request.action,
                        memory::learning::TutorAction::Start { .. } | memory::learning::TutorAction::Resume { .. })) {
                        if !access.learning_workspace_active(context.user_id(), id)? {
                            return Err(crate::user_storage_paths::error("LEARNING_WORKSPACE_ARCHIVED", "conflict", "Restore the learning workspace before starting a teaching stage"));
                        }
                    }
                    learning.mutate(&request, &now.to_string())?
                } else {
                    learning.state()?
                };
                Ok(HttpReply::json(json!(value)))
            }
            Capability::Run(id, action) => {
                let value = reader_run_view(access, &context, context.turn(&id)?)?;
                expect_method(
                    method,
                    if matches!(action.as_str(), "cancel" | "retry-save") {
                        "POST"
                    } else {
                        "GET"
                    },
                )?;
                if action == "retry-save" {
                    return Ok(HttpReply::json(reader_run_view(access, &context, access.runs.retry_save(&context, &id)?)?));
                }
                if action == "cancel" {
                    match access.runs.cancel(&context, &id) {
                        Ok(v) => return Ok(HttpReply::json(reader_run_view(access, &context, v)?)),
                        Err(e)
                            if e.error_code == "OBJECT_NOT_FOUND"
                                && value["turn"]["status"] != "pending_assistant" =>
                        {
                            return Ok(HttpReply::json(value))
                        }
                        Err(e) => return Err(e),
                    }
                }
                if action.is_empty() {
                    match access.runs.status(&context, &id) {
                        Ok(v) => return Ok(HttpReply::json(reader_run_view(access, &context, v)?)),
                        Err(e) if e.error_code == "OBJECT_NOT_FOUND" => {
                            return Ok(HttpReply::json(value))
                        }
                        Err(e) => return Err(e),
                    }
                }
                if action == "events" || action == "cancel" {
                    let reference: crate::published_library::PublishedBookRef =
                        serde_json::from_value(value["turn"]["published_book_ref"].clone())
                            .map_err(|_| authorization::missing())?;
                    access
                        .library
                        .lock()
                        .unwrap()
                        .authorize(context.user_id(), &reference)
                        .map_err(|_| authorization::missing())?;
                    let permit = access.observation(&context, &id)?;
                    let stream = if let Some(stream) = access.runs.stream(&context, &id) {
                        stream
                    } else {
                        // Read again after selecting the live stream: completion may have crossed the first read.
                        let value = reader_run_view(access, &context, context.turn(&id)?)?;
                        let snapshot = crate::agent_stream::RunSnapshot {
                            board_commits: serde_json::from_value(value["turn"]["board_commits"].clone()).unwrap_or_default(),
                            music_command: None,
                            presentation_command: None,
                            descriptor: crate::agent_stream::RunDescriptor {
                                book_id: value["book_id"].as_str().unwrap().into(),
                                session_id: value["session_id"].as_str().unwrap().into(),
                                turn_id: id.clone(),
                            },
                            last_seq: 0,
                            execution_state: value["turn"]["status"].as_str().unwrap().into(),
                            persistence_state: "saved".into(),
                            activities: vec![],
                            effects: vec![],
                            reader_state: None,
                            draft: None,
                            final_view: Some(value["turn"].clone()),
                            error: value["turn"].get("error").filter(|v| !v.is_null()).cloned(),
                        };
                        crate::agent_stream::RunStream::with_observation(
                            snapshot,
                            Some(format!("{}-{}", access.runs.boot, uuid::Uuid::now_v7())),
                            access.resources.limits.event_bytes,
                        )
                    };
                    let cursor = stream.cursor(
                        headers
                            .get("Last-Event-ID")
                            .or_else(|| query.get("after").map(String::as_str)),
                    )?;
                    return Ok(HttpReply {
                        media: None,
                        status: 200,
                        body: vec![],
                        content_type: "text/event-stream".into(),
                        cookie: None,
                        extra_headers: vec![],
                        waiting: None,
                        observation: Some((stream, permit, cursor)),
                    });
                }
                Ok(HttpReply::json(value))
            }
            Capability::Presentation(_) | Capability::PresentationFeedback(_) => {
                expect_method(method, "POST")?;
                let session_id = input["session_id"].as_str().ok_or_else(invalid)?;
                let turn_id = input["turn_id"].as_str().ok_or_else(invalid)?;
                let user = context.user.lock().unwrap();
                let session = user
                    .agent_history
                    .sessions
                    .iter()
                    .find(|s| s.id == session_id)
                    .ok_or_else(authorization::missing)?;
                let turn = session
                    .turns
                    .iter()
                    .find(|t| t.turn_id == turn_id)
                    .ok_or_else(authorization::missing)?;
                let reference = turn
                    .published_book_ref
                    .as_ref()
                    .ok_or_else(authorization::missing)?;
                let publication = access
                    .library
                    .lock()
                    .unwrap()
                    .load(context.user_id(), reference)
                    .map_err(|_| authorization::missing())?;
                let private = crate::PrivateBookContext {
                    learning_workspace_id: session.learning_workspace_id.as_deref(),
                    user: &user,
                    book: &publication.book,
                    book_dir: publication.directory(),
                    messages: &session.messages,
                    selected_chat: Some(session_id),
                };
                if let Capability::PresentationFeedback(operation) = capability {
                    return Ok(HttpReply::from_reply(crate::presentation_api::feedback_route(&private, body, operation, &now.to_string())));
                }
                let reply = crate::presentation_api::route(&private, body, matches!(capability, Capability::Presentation(true)));
                if reply.status != 200 {
                    return Err(authorization::missing());
                }
                Ok(HttpReply::from_reply(reply))
            }
            Capability::Me | Capability::Presence | Capability::Logout | Capability::Allowance | Capability::CloudPlans | Capability::CloudStorage | Capability::CloudStorageDownload | Capability::DesktopAuthorize | Capability::AccountUsage | Capability::CostSummary | Capability::WorkspaceRelease(_, _) | Capability::WorkspaceReleaseUse(_,_) | Capability::WorkspaceInstance(_,_) | Capability::EmailBinding | Capability::Password | Capability::McpList | Capability::McpCreate | Capability::McpRevoke(_) | Capability::LearningWorkspace(_, _) => unreachable!(),
        }
    })();
    match result {
        Ok(reply) => reply,
        Err(e) if e.category == "method" => {
            let mut r = HttpReply::error(e);
            r.status = 405;
            r
        }
        Err(e) => HttpReply::error(e),
    }
}

// Admission storage keeps private turn facts; browser recovery needs the same
// quote/effect labels and answer projection as chat history and live completion.
fn reader_run_view(
    access: &Authorization,
    context: &authorization::AuthorizedContext,
    mut value: Value,
) -> Result<Value, ToolError> {
    if let Some(id) = value["turn"]["turn_id"].as_str() {
        let user = context.user.lock().unwrap();
        let turn = user.agent_history.sessions.iter()
            .flat_map(|session| &session.turns)
            .find(|turn| turn.turn_id == id)
            .ok_or_else(authorization::missing)?;
        let publication = turn.published_book_ref.as_ref().map(|reference|access.library.lock().unwrap().load(context.user_id(),reference)).transpose()?;
        let view = json!(crate::scoped_turn_view(publication.as_ref().map(|p|p.book.as_ref()), turn));
        value["turn"].as_object_mut().unwrap().extend(view.as_object().unwrap().clone());
    }
    Ok(value)
}

fn admit_reply(
    access: &Arc<Authorization>,
    context: &authorization::AuthorizedContext,
    workspace: &str,
    input: &Value,
    now: &str,
    wait: bool,
) -> Result<HttpReply, ToolError> {
    let admitted = access.runs.admit(access, context, workspace, input, now).map_err(|error| {
        if let Err(record_error) = crate::operations::rejection(&access.admin.control.lock().unwrap().connection,
            context.user_id(), input, &error, now.parse().unwrap_or_else(|_| self::now())) {
            eprintln!("operations admission write failed: {}", record_error.error_code);
        }
        error
    })?;
    let mut accepted = reader_run_view(access, context, admitted)?;
    if accepted["kind"] == "activity_help" { return Ok(HttpReply::json(accepted)); }
    if accepted["dispatch_state"] == "admission_failed" {
        accepted["error_code"] = json!("ADMISSION_FAILED");
        let mut reply = HttpReply::json(accepted);
        reply.status = 409;
        return Ok(reply);
    }
    if !wait {
        let mut reply = HttpReply::json(accepted);
        reply.status = 202;
        return Ok(reply);
    }
    let turn = accepted["turn_id"].as_str().ok_or_else(invalid)?.to_owned();
    let permit = access
        .resources
        .try_acquire(crate::service_limits::Resource::SyncWait, context.user_id());
    let Some(permit) = permit else {
        // Acceptance already happened; return the same turn for asynchronous observation.
        let mut reply = HttpReply::json(accepted);
        reply.status = 202;
        return Ok(reply);
    };
    let mut reply = HttpReply::json(accepted);
    reply.waiting = Some(PendingReply::Turn(SyncWait {
        context: authorization::AuthorizedContext {
            principal: context.principal.clone(),
            user: context.user.clone(),
        },
        turn,
        _permit: permit,
    }));
    Ok(reply)
}
enum PendingReply {
    Turn(SyncWait),
    Guidance(crate::reading_guidance::PreparedGuidance),
    Voice(crate::voice_input::PreparedVoice),
    Translation(crate::selection_translation::PreparedTranslation),
}
struct SyncWait {
    context: authorization::AuthorizedContext,
    turn: String,
    _permit: crate::service_limits::Permit,
}
fn wait_for_turn(access: &Arc<Authorization>, wait: &SyncWait) -> HttpReply {
    let result = (|| -> Result<HttpReply, ToolError> {
        let context = &wait.context;
        let turn = wait.turn.as_str();
        loop {
            if access.runs.is_stopping() {
                return Err(crate::user_storage_paths::error(
                    "SERVICE_STOPPING",
                    "unavailable",
                    "Service is stopping",
                ));
            }
            access.auth.validate(&context.principal, self::now())?;
            let status = access.runs.status(context, turn)?;
            if status["persistence_state"] == "failed" {
                return Err(crate::user_storage_paths::error(
                    "TURN_UNSAVED",
                    "unavailable",
                    "Turn result is not saved",
                ));
            }
            if matches!(
                status["dispatch_state"].as_str(),
                Some("settled" | "admission_failed")
            ) {
                if !status["turn"]["outcome"].is_null() {
                    return Ok(HttpReply::json(status["turn"]["outcome"].clone()));
                }
                return Ok(HttpReply::json(status));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    })();
    result.unwrap_or_else(HttpReply::error)
}
