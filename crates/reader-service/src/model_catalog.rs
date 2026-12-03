use runtime::cloud_provider::Deployment;
use runtime::model_settings::{ApiProtocol, AuthMethod, ModelService, ModelSettings};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeSet, time::Duration};
use url::Url;

const MAGPIE_BASE: &str = "http://127.0.0.1:3425/v1";

#[derive(Deserialize)]
pub struct MagpieRequest {
    service_id: Option<String>,
    api_key: Option<String>,
}

pub fn magpie(current: Option<&ModelSettings>, input: MagpieRequest) -> Result<Value, String> {
    probe_magpie(MAGPIE_BASE, current, input, Duration::from_millis(1500))
}

fn probe_magpie(
    base: &str,
    current: Option<&ModelSettings>,
    input: MagpieRequest,
    timeout: Duration,
) -> Result<Value, String> {
    let saved = match input.service_id {
        Some(id) => {
            let service = current
                .and_then(|settings| settings.services.iter().find(|s| s.id == id))
                .ok_or("未找到所选服务连接")?;
            let same_endpoint = Url::parse(service.base_url.trim())
                .is_ok_and(|url| url.as_str().trim_end_matches('/') == base);
            if !same_endpoint
                || service.auth != AuthMethod::Bearer
                || service.deployment != Deployment::Direct
            {
                return Err("请选择此 Magpie 地址对应的服务连接".into());
            }
            Some(service)
        }
        None => None,
    };
    let key = [input.api_key.as_deref(), saved.map(|s| s.api_key.as_str())]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|key| !key.is_empty())
        .unwrap_or("magpie");
    let agent = ureq::AgentBuilder::new()
        .try_proxy_from_env(false)
        .redirects(0)
        .timeout_connect(timeout)
        .timeout(timeout)
        .build();
    let mut request = agent
        .get(&format!("{base}/models"))
        .set("Accept", "application/json");
    if let Some(service) = saved {
        for (name, value) in &service.headers {
            request = request.set(name, value);
        }
    }
    Ok(magpie_catalog(
        request
            .set("Authorization", &format!("Bearer {key}"))
            .call(),
    ))
}

fn magpie_catalog(response: Result<ureq::Response, ureq::Error>) -> Value {
    let response = match response {
        Ok(response) => response,
        Err(ureq::Error::Status(code, _)) => {
            let status = if matches!(code, 401 | 403) {
                "denied"
            } else {
                "invalid"
            };
            return json!({"status":status,"http_status":code,"models":[]});
        }
        Err(ureq::Error::Transport(_)) => return json!({"status":"unreachable","models":[]}),
    };
    let code = response.status();
    if code != 200 {
        return json!({"status":"invalid","http_status":code,"models":[]});
    }
    let body = match response.into_json::<Value>() {
        Ok(body) => body,
        Err(err) if err.kind() == std::io::ErrorKind::TimedOut => {
            return json!({"status":"unreachable","http_status":code,"models":[]})
        }
        Err(_) => return json!({"status":"invalid","http_status":code,"models":[]}),
    };
    let Some(entries) = body["data"].as_array() else {
        return json!({"status":"invalid","http_status":code,"models":[]});
    };
    if entries.is_empty() {
        return json!({"status":"empty","http_status":code,"models":[]});
    }
    let mut seen = BTreeSet::new();
    let mut models = Vec::new();
    for entry in entries {
        let Some(id) = entry["id"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        if !seen.insert(id) {
            continue;
        }
        let mut model = json!({"id":id});
        let tools = entry["tool_call"].as_bool().or_else(|| {
            let params = entry["supported_parameters"].as_array()?;
            params.iter().any(|param| param == "tools").then_some(true)
        });
        if let Some(tools) = tools {
            model["native_tools"] = json!(tools);
        }
        if let Some(inputs) = entry["modalities"]["input"]
            .as_array()
            .filter(|inputs| !inputs.is_empty())
        {
            model["images"] = json!(inputs.iter().any(|input| input == "image"));
        }
        for (from, to) in [
            ("context_window", "context_window_tokens"),
            ("max_output_tokens", "output_token_limit"),
        ] {
            if let Some(limit) = entry[from]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| *n > 0)
            {
                model[to] = json!(limit);
            }
        }
        models.push(model);
    }
    json!({"status":if models.is_empty() {"invalid"} else {"ready"},"http_status":code,"models":models})
}

#[derive(Deserialize)]
pub struct CatalogRequest {
    service: ModelService,
    api_protocol: ApiProtocol,
}

pub fn list(current: Option<&ModelSettings>, input: CatalogRequest) -> Result<Value, String> {
    use ApiProtocol::*;
    let service = &input.service;
    if service.deployment != Deployment::Direct {
        return Err("This deployment requires a manually entered model ID.".into());
    }
    let mut url = Url::parse(service.base_url.trim()).map_err(|_| "Invalid service address")?;
    if !matches!(url.scheme(), "http" | "https") { return Err("Use an HTTP or HTTPS service address.".into()); }
    let origin = url.origin();
    let path = url.path().trim_end_matches('/');
    let endpoint = match input.api_protocol {
        OpenaiChatCompletions | OpenaiResponses => {
            let base = path.strip_suffix("/chat/completions").or_else(|| path.strip_suffix("/responses")).unwrap_or(path);
            format!("{base}/models")
        }
        AnthropicMessages => {
            let base = path.strip_suffix("/v1/messages").or_else(|| path.strip_suffix("/v1")).unwrap_or(path);
            format!("{base}/v1/models")
        }
        GeminiGenerateContent | GeminiInteractions => format!("{}/models", if path.is_empty() { "/v1beta" } else { path }),
        OllamaChat => {
            let base = path.strip_suffix("/api/chat").or_else(|| path.strip_suffix("/api")).unwrap_or(path);
            format!("{base}/api/tags")
        }
        _ => return Err("This protocol requires a manually entered model ID.".into()),
    };
    url.set_path(&endpoint);
    if matches!(input.api_protocol, GeminiGenerateContent | GeminiInteractions) { url.query_pairs_mut().append_pair("pageSize", "1000"); }
    if input.api_protocol == AnthropicMessages { url.query_pairs_mut().append_pair("limit", "1000"); }

    let http = ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_secs(15)).build();
    let mut request = http.get(url.as_str()).set("Accept", "application/json");
    for (name, value) in &service.headers { request = request.set(name, value); }
    if input.api_protocol == AnthropicMessages { request = request.set("anthropic-version", "2023-06-01"); }
    if service.auth.requires_api_key() {
        let key = if !service.api_key.trim().is_empty() { service.api_key.trim() } else {
            current.and_then(|settings| settings.services.iter().find(|saved| !service.clear_api_key
                && saved.id == service.id && saved.auth == service.auth
                && Url::parse(saved.base_url.trim()).is_ok_and(|url| url.origin() == origin)))
                .map(|saved| saved.api_key.trim()).filter(|key| !key.is_empty())
                .ok_or("Enter an API key for this service address.")?
        };
        request = match service.auth {
            AuthMethod::Bearer => request.set("Authorization", &format!("Bearer {key}")),
            _ if matches!(input.api_protocol, GeminiGenerateContent | GeminiInteractions) => request.set("x-goog-api-key", key),
            _ if input.api_protocol == AnthropicMessages => request.set("x-api-key", key),
            _ => request.set("api-key", key),
        };
    } else if service.auth != AuthMethod::None { return Err("This authentication method requires a manually entered model ID.".into()); }
    let response = request.call().map_err(|err| match err {
        ureq::Error::Status(code, _) => format!("HTTP {code}"),
        ureq::Error::Transport(_) => "Connection failed or timed out".into(),
    })?;
    if response.status() != 200 { return Err(format!("HTTP {}", response.status())); }
    let body: Value = response.into_json().map_err(|_| "The service did not return a model list.")?;
    let (items, key) = match input.api_protocol {
        OllamaChat | GeminiGenerateContent | GeminiInteractions => (&body["models"], "name"),
        _ => (&body["data"], "id"),
    };
    let entries = items.as_array().ok_or("The service did not return a model list.")?;
    let ids: BTreeSet<_> = entries.iter().filter_map(|entry| {
        if input.api_protocol == GeminiGenerateContent && entry["supportedGenerationMethods"].as_array()
            .is_some_and(|methods| !methods.iter().any(|m| m.as_str() == Some("generateContent"))) { return None; }
        let id = entry[key].as_str()?.trim();
        let id = if matches!(input.api_protocol, GeminiGenerateContent | GeminiInteractions) { id.strip_prefix("models/").unwrap_or(id) } else { id };
        (!id.is_empty()).then_some(id)
    }).collect();
    Ok(json!({ "models": ids, "has_more": body["has_more"].as_bool() == Some(true) || body["nextPageToken"].as_str().is_some_and(|s| !s.is_empty()) }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::thread;

    fn mock_gateway(
        expected_key: &'static str,
        reply: impl FnOnce(TcpStream) + Send + 'static,
    ) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let worker = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim_end(), "GET /v1/models HTTP/1.1");
            let mut bearer = None;
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 || line.trim_end().is_empty() {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("authorization") {
                        bearer = Some(value.trim().to_owned());
                    }
                }
            }
            assert_eq!(bearer, Some(format!("Bearer {expected_key}")));
            reply(stream);
        });
        (base, worker)
    }

    fn probe_reply(code: u16, body: &'static str) -> Value {
        let (base, worker) = mock_gateway("magpie", move |mut stream| {
            write!(
                stream,
                "HTTP/1.1 {code} Result\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let input = MagpieRequest {
            service_id: None,
            api_key: None,
        };
        let result = probe_magpie(&base, None, input, Duration::from_millis(1500)).unwrap();
        worker.join().unwrap();
        result
    }

    #[test]
    fn magpie_preserves_route_order_and_supported_capabilities() {
        let result = probe_reply(
            200,
            r#"{"data":[
            {"id":"codex/gpt-6.2-sol","tool_call":true,"modalities":{"input":["text","image"]},"context_window":500000,"max_output_tokens":128000},
            {"id":"group/auto"},
            {"id":"text","tool_call":false,"modalities":{"input":["text"],"output":["text","image"]}},
            {"id":"tools-only","supported_parameters":["tools"]},
            {"id":"codex/gpt-6.2-sol"}
        ]}"#,
        );
        assert_eq!(
            result,
            json!({"status":"ready","http_status":200,"models":[
                {"id":"codex/gpt-6.2-sol","native_tools":true,"images":true,"context_window_tokens":500000,"output_token_limit":128000},
                {"id":"group/auto"},{"id":"text","native_tools":false,"images":false},{"id":"tools-only","native_tools":true}
            ]})
        );
    }

    #[test]
    fn magpie_reports_http_and_catalog_errors_separately() {
        for (code, body, status) in [
            (200, r#"{"data":[]}"#, "empty"),
            (200, "unexpected html", "invalid"),
            (200, r#"{"models":[]}"#, "invalid"),
            (200, r#"{"data":[{"id":""},{}]}"#, "invalid"),
            (401, "", "denied"),
            (403, "", "denied"),
            (500, "", "invalid"),
        ] {
            assert_eq!(
                probe_reply(code, body),
                json!({"status":status,"http_status":code,"models":[]})
            );
        }
    }

    #[test]
    fn magpie_uses_selected_connection_and_full_endpoint() {
        let (base, worker) = mock_gateway("second-key", |mut stream| {
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"data\":[]}")
                .unwrap();
        });
        let settings: ModelSettings = serde_json::from_value(json!({
            "services":[
                {"id":"one","name":"one","base_url":base,"api_key":"first-key"},
                {"id":"two","name":"two","base_url":format!("{base}/"),"api_key":"second-key"},
                {"id":"other","name":"other","base_url":format!("{base}/other"),"api_key":"other-key"}
            ],
            "models":[],"bindings":{"default_model":""}
        })).unwrap();
        let selected = |id: &str| MagpieRequest {
            service_id: Some(id.to_owned()),
            api_key: None,
        };
        assert!(probe_magpie(
            &base,
            Some(&settings),
            selected("other"),
            Duration::from_secs(1)
        )
        .is_err());
        assert_eq!(
            probe_magpie(
                &base,
                Some(&settings),
                selected("two"),
                Duration::from_secs(1)
            )
            .unwrap()["status"],
            "empty"
        );
        worker.join().unwrap();
    }

    #[test]
    fn magpie_deadline_includes_reading_the_body() {
        let (base, worker) = mock_gateway("entered-key", |mut stream| {
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{")
                .unwrap();
            thread::sleep(Duration::from_millis(1600));
            let _ = stream.write_all(br#""data":[]}"#);
        });
        let input = MagpieRequest {
            service_id: None,
            api_key: Some("entered-key".into()),
        };
        let result = probe_magpie(&base, None, input, Duration::from_millis(800)).unwrap();
        worker.join().unwrap();
        assert_eq!(
            result,
            json!({"status":"unreachable","http_status":200,"models":[]})
        );
    }
}
