use crate::intent_build_store::IntentArtifactStore;
use crate::{
    agent_history_review_cursors, ensure_agent_history_for_book, load_session,
    mcp::VisitorSessions, prepare_selection_translation, route,
    save_session, select_start_book, selection_manifest_value, AgentAssistantStatus, AppState,
    Reply, Req, SelectionTranslationRequest, SelectionTranslationResponse,
    SelectionTranslationWork, UnconfiguredAdapter, SELECTION_TRANSLATION_TIMEOUT,
};
use base_schema::{LidNode, NodeKind, ReadOnlyBase, Span};
use memory::{
    HistoricalBackfillJob, HistoricalBackfillJobStatus, MemoryStore, ReviewErrorState,
    ReviewJobStatus,
};
use read_tools::Book;
use reader::{Reader, DEFAULT_RADIUS};
use runtime::memory_review::{
    execute_historical_backfill, HistoricalBackfillExecutionOutput, HistoricalBackfillInput,
    ProviderReviewExecutorFactory, ReviewExecutionOutput, ReviewExecutorFactory, ReviewInput,
    ReviewTurnInput, ReviewTurnStatus,
};
use runtime::run_context::CancellationToken;
use runtime::{AdapterError, ModelAdapter, ProviderConfig, ProviderRegistry};
use runtime::model_settings::{ModelSettings, ModelPurpose};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tiny_http::{Header, Response, Server};

const REVIEW_IDLE_MS: u64 = 60_000;
const REVIEW_TURN_THRESHOLD: u64 = 8;
const REVIEW_RETRY_BASE_MS: u64 = 1_000;
const REVIEW_RETRY_MAX_MS: u64 = 60_000;
const REVIEW_SCHEDULER_POLL_MS: u64 = 250;
const REVIEW_BOUNDARY_TIMEOUT_MS: u64 = 10_000;
const READ_LEDGER_IDLE_FLUSH_MS: u64 = 250;
const READ_LEDGER_POLL_MS: u64 = 25;
const TEACHING_COACH_POLL_MS: u64 = 100;

fn flush_read_ledger_if_ready(
    state: &Arc<Mutex<AppState>>,
    owner: &str,
    idle_for: Duration,
) -> Result<usize, read_tools::ToolError> {
    let mut guard = state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.user.check_owner(owner)?;
    if !guard.user.store.pending_reads_ready(idle_for) {
        return Ok(0);
    }
    guard.user.store.flush_pending_reads()
}

fn force_flush_read_ledger(state: &Arc<Mutex<AppState>>) {
    let result = state
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .user.store
        .flush_pending_reads();
    if let Err(error) = result {
        eprintln!(
            "read ledger shutdown flush failed [{}]: {}",
            error.error_code, error.message
        );
    }
}

fn spawn_read_ledger_worker(
    state: Arc<Mutex<AppState>>,
    stop: Arc<AtomicBool>,
    idle_for: Duration,
    poll_interval: Duration,
) -> JoinHandle<()> {
    let owner = state.lock().unwrap_or_else(|e| e.into_inner()).user.user_id()
        .expect("read ledger requires an explicit user").to_string();
    thread::spawn(move || {
        while !stop.load(Ordering::Acquire) {
            thread::sleep(poll_interval);
            if stop.load(Ordering::Acquire) {
                break;
            }
            if let Err(error) = flush_read_ledger_if_ready(&state, &owner, idle_for) {
                eprintln!(
                    "read ledger background flush failed [{}]: {}",
                    error.error_code, error.message
                );
            }
        }
    })
}

fn spawn_teaching_coach_worker(
    state: Arc<Mutex<AppState>>,
    coordinator: Arc<ReviewCoordinator>,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    let cancellation = CancellationToken::with_host_stop(stop.clone());
    thread::spawn(move || {
        while !cancellation.is_cancelled() {
            // A pending assistant may be waiting for this job's guidance.
            // Coaching therefore runs independently of the review scheduler.
            match crate::teaching_coach::tick_local(
                &state,
                coordinator.provider_for(ModelPurpose::Teaching),
                &cancellation,
            ) {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) if !cancellation.is_cancelled() => eprintln!(
                    "teaching coach background task failed [{}]: {}",
                    error.error_code, error.message
                ),
                Err(_) => break,
            }
            // Practice soundness checks share this worker; they never block a turn.
            match crate::practice_check::tick_local(&state, coordinator.provider_for(ModelPurpose::Teaching), &cancellation) {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) if !cancellation.is_cancelled() => eprintln!(
                    "practice check background task failed [{}]: {}", error.error_code, error.message),
                Err(_) => break,
            }
            match crate::learning_map_build::tick_local(&state, coordinator.provider_for(ModelPurpose::Background), &cancellation) {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) if !cancellation.is_cancelled() => eprintln!(
                    "learning map background task failed [{}]: {}", error.error_code, error.message),
                Err(_) => break,
            }
            thread::sleep(Duration::from_millis(TEACHING_COACH_POLL_MS));
        }
    })
}

trait SelectionTranslationExecutor: Send + Sync {
    fn execute(
        &self,
        provider: ProviderConfig,
        work: SelectionTranslationWork,
        timeout: Duration,
    ) -> Result<SelectionTranslationResponse, read_tools::ToolError>;
}

struct ProviderSelectionTranslationExecutor {
    stop: Arc<AtomicBool>,
}

impl SelectionTranslationExecutor for ProviderSelectionTranslationExecutor {
    fn execute(
        &self,
        provider: ProviderConfig,
        work: SelectionTranslationWork,
        timeout: Duration,
    ) -> Result<SelectionTranslationResponse, read_tools::ToolError> {
        if self.stop.load(Ordering::Acquire) {
            return Err(read_tools::ToolError {
                error_code: "SERVICE_STOPPING".into(),
                category: "internal".into(),
                message: "Reader service is stopping".into(),
            });
        }
        crate::execute_selection_translation(provider, work, timeout)
    }
}

fn selection_translation_method_not_allowed() -> Reply {
    Reply {
        status: 405,
        body: serde_json::to_string(&read_tools::ToolError {
            error_code: "METHOD_NOT_ALLOWED".into(),
            category: "validation".into(),
            message: "reader.selection.translate only accepts POST".into(),
        })
        .expect("method error is serializable"),
    }
}

fn route_selection_translation_request(
    state: &Arc<Mutex<AppState>>,
    provider: Option<ProviderConfig>,
    body: &str,
    executor: &dyn SelectionTranslationExecutor,
) -> Reply {
    let request: SelectionTranslationRequest = match serde_json::from_str(body) {
        Ok(request) => request,
        Err(error) => {
            return crate::err_reply(&read_tools::ToolError {
                error_code: "INVALID_TRANSLATION_REQUEST".into(),
                category: "validation".into(),
                message: format!("reader.selection.translate request is invalid: {error}"),
            });
        }
    };
    let work = {
        let guard = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Err(error) = selection_manifest_value(&guard.workspace.book_dir) {
            return crate::err_reply(&error);
        }
        match prepare_selection_translation(&guard.workspace.book, request) {
            Ok(work) => work,
            Err(error) => return crate::err_reply(&error),
        }
    };
    let Some(provider) = provider else {
        return crate::err_reply(&read_tools::ToolError {
            error_code: "TRANSLATION_PROVIDER_UNCONFIGURED".into(),
            category: "provider".into(),
            message: "Reader Provider is not configured".into(),
        });
    };
    match executor.execute(provider, work, SELECTION_TRANSLATION_TIMEOUT) {
        Ok(response) => crate::ok_json(&response),
        Err(error) => crate::err_reply(&error),
    }
}

pub struct ServerHostConfig {
    pub desktop_host: bool,
    pub reader_only: bool,
    pub book_dir: Option<PathBuf>,
    pub library_root: Option<PathBuf>,
    pub addr: String,
    pub web_dist: PathBuf,
    pub bundled_voice_runtime: Option<PathBuf>,
    pub voice_model_dir: Option<PathBuf>,
    pub voice_model_default_dir: Option<PathBuf>,
}

impl ServerHostConfig {
    pub fn from_env(book_dir: impl Into<PathBuf>) -> Self {
        Self {
            desktop_host: false,
            reader_only: false,
            book_dir: Some(book_dir.into()),
            library_root: std::env::var_os("UNDERSTAND_BOOK_LIBRARY_ROOT").map(PathBuf::from),
            addr: std::env::var("UNDERSTAND_BOOK_ADDR").unwrap_or_else(|_| "127.0.0.1:8787".into()),
            web_dist: std::env::var("UNDERSTAND_BOOK_WEB_DIST")
                .map(PathBuf::from)
                .unwrap_or_else(|_| PathBuf::from("packages").join("web").join("dist")),
            bundled_voice_runtime: None,
            voice_model_dir: None,
            voice_model_default_dir: None,
        }
    }

    pub fn desktop(library_root: PathBuf, web_dist: PathBuf) -> Self {
        Self {
            desktop_host: true,
            reader_only: false,
            book_dir: None,
            library_root: Some(library_root),
            addr: "127.0.0.1:0".into(),
            web_dist,
            bundled_voice_runtime: None,
            voice_model_dir: None,
            voice_model_default_dir: None,
        }
    }
}

pub struct RunningServer {
    pub url: String,
    _local_host: Option<crate::local_profile::ActiveHost>,
    stop: Arc<AtomicBool>,
    handles: Vec<JoinHandle<()>>,
    state: Arc<Mutex<AppState>>,
    review_coordinator: Arc<ReviewCoordinator>,
    pub run_coordinator: Arc<crate::agent_run::RunCoordinator>,
    observability: Arc<crate::observability::ObservabilityRuntime>,
    voice_manager: Arc<crate::voice_model::VoiceModelManager>,
}

pub struct ReviewRunOutcome {
    pub job_id: String,
    pub output: ReviewExecutionOutput,
}

#[derive(Debug)]
pub struct HistoricalBackfillRunOutcome {
    pub job_id: String,
    pub turn_ordinal: u64,
    pub output: HistoricalBackfillExecutionOutput,
}

struct ReviewCoordinator {
    owner: String,
    state: Arc<Mutex<AppState>>,
    provider_config: Mutex<Option<ProviderConfig>>,
    model_settings: Mutex<Option<(ModelSettings, String)>>,
    model_settings_save: Mutex<Option<crate::model_settings::SaveModelSettings>>,
    factory: Arc<dyn ReviewExecutorFactory>,
    serial_gate: Mutex<()>,
    clock: Arc<dyn ReviewClock>,
    schedule: Mutex<ReviewSchedule>,
    wake: Condvar,
    stopping: AtomicBool,
    resident_running: AtomicBool,
}

trait ReviewClock: Send + Sync {
    fn now_millis(&self) -> u64;
}

struct SystemReviewClock;

impl ReviewClock for SystemReviewClock {
    fn now_millis(&self) -> u64 {
        system_now_millis()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReviewTrigger {
    Startup,
    TurnThreshold,
    Idle,
    Retry,
}

#[derive(Debug, Default)]
struct ReviewSchedule {
    last_resident_activity_ms: Option<u64>,
    force_after_turn: bool,
    startup_requested: bool,
}

impl ReviewSchedule {
    fn note_resident_activity(&mut self, now_ms: u64, unreviewed_turns: u64) {
        self.last_resident_activity_ms = Some(now_ms);
        self.force_after_turn |= unreviewed_turns >= REVIEW_TURN_THRESHOLD;
    }

    fn request_startup(&mut self) {
        self.startup_requested = true;
    }

    fn take_trigger(
        &mut self,
        now_ms: u64,
        has_ready_job: bool,
        has_due_retry: bool,
    ) -> Option<ReviewTrigger> {
        if !has_ready_job {
            return None;
        }
        if self.startup_requested {
            self.startup_requested = false;
            return Some(ReviewTrigger::Startup);
        }
        if self.force_after_turn {
            self.force_after_turn = false;
            return Some(ReviewTrigger::TurnThreshold);
        }
        if has_due_retry {
            return Some(ReviewTrigger::Retry);
        }
        self.last_resident_activity_ms
            .is_some_and(|last| now_ms.saturating_sub(last) >= REVIEW_IDLE_MS)
            .then_some(ReviewTrigger::Idle)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReviewDrainStatus {
    Drained,
    TimedOut,
}

enum BoundaryWaitResult<T> {
    Completed(T),
    TimedOut,
    Disconnected,
}

trait BoundaryWaiter {
    fn wait<T>(&self, receiver: Receiver<T>, timeout: Duration) -> BoundaryWaitResult<T>;
}

struct SystemBoundaryWaiter;

impl BoundaryWaiter for SystemBoundaryWaiter {
    fn wait<T>(&self, receiver: Receiver<T>, timeout: Duration) -> BoundaryWaitResult<T> {
        match receiver.recv_timeout(timeout) {
            Ok(value) => BoundaryWaitResult::Completed(value),
            Err(RecvTimeoutError::Timeout) => BoundaryWaitResult::TimedOut,
            Err(RecvTimeoutError::Disconnected) => BoundaryWaitResult::Disconnected,
        }
    }
}

impl ReviewCoordinator {
    fn new(
        state: Arc<Mutex<AppState>>,
        provider_config: Option<ProviderConfig>,
        factory: Arc<dyn ReviewExecutorFactory>,
    ) -> Self {
        Self::new_with_clock(state, provider_config, factory, Arc::new(SystemReviewClock))
    }

    fn new_with_clock(
        state: Arc<Mutex<AppState>>,
        provider_config: Option<ProviderConfig>,
        factory: Arc<dyn ReviewExecutorFactory>,
        clock: Arc<dyn ReviewClock>,
    ) -> Self {
        let owner = state.lock().unwrap_or_else(|e| e.into_inner()).user.user_id()
            .expect("review requires an explicit user").to_string();
        Self {
            owner,
            state,
            provider_config: Mutex::new(provider_config),
            model_settings: Mutex::new(None),
            model_settings_save: Mutex::new(None),
            factory,
            serial_gate: Mutex::new(()),
            clock,
            schedule: Mutex::new(ReviewSchedule::default()),
            wake: Condvar::new(),
            stopping: AtomicBool::new(false),
            resident_running: AtomicBool::new(false),
        }
    }

    fn set_provider_config(&self, config: ProviderConfig) {
        *self.model_settings.lock().unwrap() = None;
        *self
            .provider_config
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(config);
        self.wake.notify_all();
    }

    fn provider_config_snapshot(&self) -> Option<ProviderConfig> {
        self.provider_for(ModelPurpose::Agent)
    }

    fn provider_for(&self, purpose: ModelPurpose) -> Option<ProviderConfig> {
        if let Some((settings, _)) = self.model_settings.lock().unwrap().as_ref() {
            return settings.resolve(purpose).ok();
        }
        self.provider_config.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn settings_snapshot(&self) -> Option<ModelSettings> {
        self.model_settings.lock().unwrap().as_ref().map(|(settings, _)| settings.clone())
            .or_else(|| self.provider_config.lock().unwrap().as_ref().map(ModelSettings::from_resolved))
    }

    fn settings_status(&self) -> serde_json::Value {
        let managed=self.model_settings.lock().unwrap();
        if let Some((settings,source))=managed.as_ref() {
            return crate::model_settings::status(Some(settings),source);
        }
        let legacy=self.provider_config.lock().unwrap().as_ref().map(ModelSettings::from_resolved);
        crate::model_settings::status(legacy.as_ref(),"environment")
    }

    fn save_settings(&self, input: ModelSettings, stop: &Arc<AtomicBool>) -> Result<serde_json::Value,String> {
        let mut managed=self.model_settings.lock().unwrap();
        let legacy=self.provider_config.lock().unwrap().as_ref().map(ModelSettings::from_resolved);
        let old=managed.as_ref().map(|(settings,_)|settings).or(legacy.as_ref());
        let settings=input.prepare_update(old)?;
        let config=settings.resolve(ModelPurpose::Agent)?;
        let save=self.model_settings_save.lock().unwrap().clone().ok_or("Model settings are read-only in this host")?;
        save(&settings)?;
        let mut state=self.state.lock().unwrap_or_else(|e|e.into_inner());
        state.services.provider_binding=Some(crate::run_input::ProviderBinding::from_config(&config));
        state.services.adapter=if cfg!(target_os="linux") && state.services.reader_only {
            crate::host_lifecycle::ServiceAdapter::from_config(config,stop.clone())
        } else {ProviderRegistry::adapter_from_config(config)};
        *managed=Some((settings,"settings".into()));
        self.wake.notify_all();
        Ok(crate::model_settings::status(managed.as_ref().map(|(settings,_)|settings),"settings"))
    }

    fn run_one(&self, now: &str) -> Result<Option<ReviewRunOutcome>, read_tools::ToolError> {
        self.run_one_at(ReviewMoment {
            millis: now.parse().unwrap_or(0),
            timestamp: now.into(),
        })
    }

    fn run_one_backfill(
        &self,
        now: &str,
    ) -> Result<Option<HistoricalBackfillRunOutcome>, read_tools::ToolError> {
        self.run_one_backfill_at(ReviewMoment {
            millis: now.parse().unwrap_or(0),
            timestamp: now.into(),
        })
    }

    fn request_startup_run(&self) {
        self.schedule
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .request_startup();
        self.wake.notify_all();
    }

    fn note_resident_activity(&self) {
        let unreviewed_turns = {
            let state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.user.check_owner(&self.owner).is_err() { return; }
            max_unreviewed_turns(&state)
        };
        if unreviewed_turns == 0 {
            return;
        }
        self.schedule
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .note_resident_activity(self.clock.now_millis(), unreviewed_turns);
        self.wake.notify_all();
    }

    fn scheduler_tick(&self) -> Result<usize, read_tools::ToolError> {
        if self.stopping.load(Ordering::Acquire) || self.resident_running.load(Ordering::Acquire) {
            return Ok(0);
        }
        let now_ms = self.clock.now_millis();
        if self.ready_backfill_count() > 0 {
            return self
                .run_one_backfill_at(ReviewMoment::from_millis(now_ms))
                .map(|outcome| usize::from(outcome.is_some()));
        }
        let (has_ready_job, has_due_retry) = {
            let state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.user.check_owner(&self.owner)?;
            ready_review_summary(&state, now_ms)
        };
        let trigger = self
            .schedule
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take_trigger(now_ms, has_ready_job, has_due_retry);
        if trigger.is_none() {
            return Ok(0);
        }
        self.run_due_reviews(ReviewMoment::from_millis(now_ms))
    }

    fn wait_for_schedule_signal(&self, timeout: Duration) {
        let schedule = self
            .schedule
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = self
            .wake
            .wait_timeout(schedule, timeout)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }

    fn run_due_reviews(&self, moment: ReviewMoment) -> Result<usize, read_tools::ToolError> {
        let mut completed = 0;
        let mut first_error = None;
        while !self.stopping.load(Ordering::Acquire) {
            let ready_before = self.ready_review_count(moment.millis);
            if ready_before == 0 {
                break;
            }
            match self.run_one_at(moment.clone()) {
                Ok(Some(_)) => completed += 1,
                Ok(None) => break,
                Err(error) => {
                    first_error.get_or_insert(error);
                    if self.ready_review_count(moment.millis) >= ready_before {
                        break;
                    }
                }
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(completed),
        }
    }

    fn ready_review_count(&self, now_ms: u64) -> usize {
        let state = self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.user.check_owner(&self.owner).is_err() { return 0; }
        state.user.store
            .review_state()
            .review_jobs
            .iter()
            .filter(|job| review_job_is_ready(state.user.store.review_state(), job, now_ms))
            .count()
    }

    fn ready_backfill_count(&self) -> usize {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.user.check_owner(&self.owner).is_err() { return 0; }
        let current_book_id = &state.workspace.book.base.book_id;
        state
            .user.store
            .historical_backfill_jobs()
            .iter()
            .filter(|job| {
                &job.book_id == current_book_id
                    && matches!(
                        job.status,
                        HistoricalBackfillJobStatus::Queued | HistoricalBackfillJobStatus::Running
                    )
            })
            .count()
    }

    fn drain_boundary(
        self: &Arc<Self>,
        timeout: Duration,
    ) -> Result<ReviewDrainStatus, read_tools::ToolError> {
        self.drain_boundary_with_waiter(timeout, &SystemBoundaryWaiter)
    }

    fn drain_boundary_with_waiter<W: BoundaryWaiter>(
        self: &Arc<Self>,
        timeout: Duration,
        waiter: &W,
    ) -> Result<ReviewDrainStatus, read_tools::ToolError> {
        let now_ms = self.clock.now_millis();
        let moment = ReviewMoment::from_millis(now_ms);
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.user.check_owner(&self.owner)?;
            let cursors = agent_history_review_cursors(&state.user.agent_history);
            state
                .user.store
                .reconcile_review_jobs(&cursors, &moment.timestamp)?;
        }
        let (sender, receiver) = mpsc::channel();
        let coordinator = self.clone();
        thread::spawn(move || {
            let _ = sender.send(coordinator.run_due_reviews(moment));
        });
        match waiter.wait(receiver, timeout) {
            BoundaryWaitResult::Completed(Ok(_)) => Ok(ReviewDrainStatus::Drained),
            BoundaryWaitResult::Completed(Err(error)) => Err(error),
            BoundaryWaitResult::TimedOut => {
                self.record_review_error(
                    "REVIEW_DRAIN_TIMEOUT",
                    "review drain exceeded the boundary time budget",
                    now_ms,
                )?;
                Ok(ReviewDrainStatus::TimedOut)
            }
            BoundaryWaitResult::Disconnected => {
                let error = review_error(
                    "REVIEW_DRAIN_WORKER_FAILED",
                    "review drain worker disconnected before reporting a result",
                );
                self.record_review_error(&error.error_code, &error.message, now_ms)?;
                Err(error)
            }
        }
    }

    fn record_review_error(
        &self,
        error_code: &str,
        message: &str,
        now_ms: u64,
    ) -> Result<(), read_tools::ToolError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.user.check_owner(&self.owner)?;
        state.user.store.record_review_error(ReviewErrorState {
            error_code: error_code.into(),
            message: message.into(),
            occurred_at: now_ms.to_string(),
        })
    }

    fn run_one_at(
        &self,
        moment: ReviewMoment,
    ) -> Result<Option<ReviewRunOutcome>, read_tools::ToolError> {
        let _serial = self
            .serial_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let config = self.provider_for(ModelPurpose::Background);

        let (job_id, input, claimed) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.user.check_owner(&self.owner)?;
            let Some(job_id) = state
                .user.store
                .review_state()
                .review_jobs
                .iter()
                .find(|job| review_job_is_ready(state.user.store.review_state(), job, moment.millis))
                .map(|job| job.job_id.clone())
            else {
                return Ok(None);
            };
            let claimed = state.user.store.claim_review_job(&job_id, &moment.timestamp)?;
            let input = match copy_review_input(&state, &claimed) {
                Ok(input) => input,
                Err(error) => {
                    mark_review_retryable(&mut state.user.store, &claimed, &error, &moment)?;
                    return Err(error);
                }
            };
            if config.is_none() {
                let error = review_error(
                    "REVIEW_PROVIDER_UNCONFIGURED",
                    "review provider is not configured",
                );
                mark_review_retryable(&mut state.user.store, &claimed, &error, &moment)?;
                return Err(error);
            }
            (job_id, input, claimed)
        };

        let config = config.expect("checked before claim");
        let mut executor = self.factory.create(&config);
        let execution = executor.execute(&input);

        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.user.check_owner(&self.owner)?;
        if !review_job_is_running(&state.user.store, &claimed.job_id) {
            return Ok(None);
        }
        let finished = ReviewMoment::from_millis(self.clock.now_millis().max(moment.millis));
        if let Err(error) = user_review_session(&state.user, &claimed) {
            mark_review_retryable(&mut state.user.store, &claimed, &error, &finished)?;
            return Err(error);
        }
        match execution {
            Ok(output) => {
                let eligible_turn_ids: Vec<String> = input
                    .turns
                    .iter()
                    .map(|turn| turn.turn_id.clone())
                    .collect();
                if let Err(error) = state.user.store.commit_review_result(
                    &job_id,
                    &eligible_turn_ids,
                    &input.existing_facts,
                    &output.fact_candidates,
                    &output.intent_observations,
                    &finished.timestamp,
                ) {
                    mark_review_retryable(&mut state.user.store, &claimed, &error, &finished)?;
                    return Err(error);
                }
                Ok(Some(ReviewRunOutcome { job_id, output }))
            }
            Err(error) => {
                let provider_error = review_provider_error(error);
                mark_review_retryable(&mut state.user.store, &claimed, &provider_error, &finished)?;
                Err(provider_error)
            }
        }
    }

    fn run_one_backfill_at(
        &self,
        moment: ReviewMoment,
    ) -> Result<Option<HistoricalBackfillRunOutcome>, read_tools::ToolError> {
        let _serial = self
            .serial_gate
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let config = self.provider_for(ModelPurpose::Background);

        let (job_id, input, running) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.user.check_owner(&self.owner)?;
            let current_book_id = state.workspace.book.base.book_id.clone();
            let Some(selected) = state
                .user.store
                .historical_backfill_jobs()
                .iter()
                .find(|job| {
                    job.book_id == current_book_id
                        && matches!(
                            job.status,
                            HistoricalBackfillJobStatus::Queued
                                | HistoricalBackfillJobStatus::Running
                        )
                })
                .cloned()
            else {
                return Ok(None);
            };
            let running = if selected.status == HistoricalBackfillJobStatus::Queued {
                state
                    .user.store
                    .claim_historical_backfill_job(&selected.job_id, &moment.timestamp)?
            } else {
                selected
            };
            if config.is_none() {
                let error = review_error(
                    "HISTORICAL_BACKFILL_PROVIDER_UNCONFIGURED",
                    "historical backfill provider is not configured",
                );
                mark_historical_backfill_retryable(&mut state.user.store, &running, &error, &moment)?;
                return Err(error);
            }
            let input = match copy_historical_backfill_input(&state, &running) {
                Ok(input) => input,
                Err(error) => {
                    mark_historical_backfill_retryable(
                        &mut state.user.store,
                        &running,
                        &error,
                        &moment,
                    )?;
                    return Err(error);
                }
            };
            (running.job_id.clone(), input, running)
        };

        let config = config.expect("checked before historical backfill claim");
        let mut executor = self.factory.create(&config);
        let execution = execute_historical_backfill(executor.as_mut(), &input);

        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.user.check_owner(&self.owner)?;
        if !historical_backfill_job_is_running(&state.user.store, &job_id) {
            return Ok(None);
        }
        match execution {
            Ok(output) => {
                if let Err(error) = state.user.store.commit_historical_backfill_turn(
                    &job_id,
                    input.turn.user_turn_ordinal,
                    &input.turn.turn_id,
                    &output.fact_candidates,
                    &moment.timestamp,
                ) {
                    mark_historical_backfill_retryable(
                        &mut state.user.store,
                        &running,
                        &error,
                        &moment,
                    )?;
                    return Err(error);
                }
                Ok(Some(HistoricalBackfillRunOutcome {
                    job_id,
                    turn_ordinal: input.turn.user_turn_ordinal,
                    output,
                }))
            }
            Err(error) => {
                let provider_error = historical_backfill_provider_error(error);
                mark_historical_backfill_retryable(
                    &mut state.user.store,
                    &running,
                    &provider_error,
                    &moment,
                )?;
                Err(provider_error)
            }
        }
    }
}

#[derive(Clone)]
pub struct ReviewMoment {
    millis: u64,
    timestamp: String,
}

impl ReviewMoment {
    pub fn from_millis(millis: u64) -> Self {
        Self {
            millis,
            timestamp: millis.to_string(),
        }
    }
}

fn max_unreviewed_turns(state: &AppState) -> u64 {
    state
        .user.agent_history
        .sessions
        .iter()
        .filter_map(|session| {
            let latest = session.turns.last().map(|turn| turn.user_turn_ordinal)?;
            let watermark = state
                .user.store
                .review_state()
                .reviewed_through
                .get(&session.id)
                .copied()
                .unwrap_or(0);
            Some(latest.saturating_sub(watermark))
        })
        .max()
        .unwrap_or(0)
}

fn ready_review_summary(state: &AppState, now_ms: u64) -> (bool, bool) {
    let mut has_ready_job = false;
    let mut has_due_retry = false;
    for job in &state.user.store.review_state().review_jobs {
        if review_job_is_ready(state.user.store.review_state(), job, now_ms) {
            has_ready_job = true;
            has_due_retry |= job.status == ReviewJobStatus::Retryable;
        }
    }
    (has_ready_job, has_due_retry)
}

fn review_job_is_ready(state: &memory::ReviewState, job: &memory::ReviewJob, now_ms: u64) -> bool {
    if state.reviewed_through.get(&job.session_id).copied().unwrap_or(0) != job.from_turn_exclusive {
        return false;
    }
    match job.status {
        ReviewJobStatus::Queued => true,
        ReviewJobStatus::Retryable => job
            .next_attempt_at
            .as_deref()
            .and_then(|value| value.parse::<u64>().ok())
            .is_none_or(|next_attempt_ms| next_attempt_ms <= now_ms),
        ReviewJobStatus::Running | ReviewJobStatus::Completed
        | ReviewJobStatus::Failed | ReviewJobStatus::Cancelled => false,
    }
}

fn retry_delay_ms(attempts: u32) -> u64 {
    let shift = attempts.saturating_sub(1).min(16);
    REVIEW_RETRY_BASE_MS
        .saturating_mul(1_u64 << shift)
        .min(REVIEW_RETRY_MAX_MS)
}

pub fn mark_review_retryable(
    store: &mut MemoryStore,
    job: &memory::ReviewJob,
    error: &read_tools::ToolError,
    moment: &ReviewMoment,
) -> Result<(), read_tools::ToolError> {
    // A chat can be deleted while its provider call is in flight. Never revive it.
    if !review_job_is_running(store, &job.job_id) {
        return Ok(());
    }
    let error = ReviewErrorState {
        error_code: error.error_code.clone(),
        message: error.message.clone(),
        occurred_at: moment.timestamp.clone(),
    };
    if error.error_code == "REVIEW_INPUT_MISSING" {
        return store.cancel_session_review_jobs(&job.session_id, error, &moment.timestamp);
    }
    if matches!(error.error_code.as_str(), "REVIEW_INPUT_GAP" | "REVIEW_INPUT_MISMATCH") {
        return store.fail_review_job(&job.job_id, error, &moment.timestamp);
    }
    let next_attempt_at = moment
        .millis
        .saturating_add(retry_delay_ms(job.attempts))
        .to_string();
    store.mark_review_job_retryable(
        &job.job_id,
        &next_attempt_at,
        error,
        &moment.timestamp,
    )?;
    Ok(())
}

pub fn review_job_is_running(store: &MemoryStore, job_id: &str) -> bool {
    store.review_state().review_jobs.iter()
        .any(|job| job.job_id == job_id && job.status == ReviewJobStatus::Running)
}

fn historical_backfill_job_is_running(store: &MemoryStore, job_id: &str) -> bool {
    store
        .historical_backfill_jobs()
        .iter()
        .any(|job| job.job_id == job_id && job.status == HistoricalBackfillJobStatus::Running)
}

fn mark_historical_backfill_retryable(
    store: &mut MemoryStore,
    job: &HistoricalBackfillJob,
    error: &read_tools::ToolError,
    moment: &ReviewMoment,
) -> Result<(), read_tools::ToolError> {
    if !historical_backfill_job_is_running(store, &job.job_id) {
        return Ok(());
    }
    store.mark_historical_backfill_retryable(
        &job.job_id,
        ReviewErrorState {
            error_code: error.error_code.clone(),
            message: error.message.clone(),
            occurred_at: moment.timestamp.clone(),
        },
        &moment.timestamp,
    )?;
    Ok(())
}

fn copy_historical_backfill_input(
    state: &AppState,
    job: &HistoricalBackfillJob,
) -> Result<HistoricalBackfillInput, read_tools::ToolError> {
    let turn_ordinal = job
        .processed_through
        .checked_add(1)
        .filter(|ordinal| *ordinal <= job.to_turn_inclusive)
        .ok_or_else(|| {
            review_error(
                "HISTORICAL_BACKFILL_RANGE_EXHAUSTED",
                "historical backfill job has no remaining selected turn",
            )
        })?;
    let session = state
        .user.agent_history
        .sessions
        .iter()
        .find(|session| session.id == job.session_id && session.book_id == job.book_id
            && session.learning_workspace_id == job.learning_workspace_id)
        .ok_or_else(|| {
            review_error(
                "HISTORICAL_BACKFILL_INPUT_MISSING",
                "historical backfill session does not exist",
            )
        })?;
    let turn = session
        .turns
        .iter()
        .find(|turn| turn.user_turn_ordinal == turn_ordinal)
        .ok_or_else(|| {
            review_error(
                "HISTORICAL_BACKFILL_INPUT_GAP",
                "historical backfill selected turn is missing from AgentHistory",
            )
        })?;
    Ok(HistoricalBackfillInput {
        job_id: job.job_id.clone(),
        session_id: job.session_id.clone(),
        book_id: job.book_id.clone(),
        content_profile: crate::current_content_profile(&state.workspace.book).into(),
        turn: ReviewTurnInput {
            book_id: turn.published_book_ref.as_ref().map(|r|r.book_id.clone()).or_else(||Some(session.book_id.clone())),
            turn_id: turn.turn_id.clone(),
            user_turn_ordinal: turn.user_turn_ordinal,
            observed_at_ms: review_turn_time(&state.user, &session.id, &turn.turn_id),
            user: turn.user_authored_text().into(),
            input_action: turn.domain.interaction.as_ref().map(|a|a.action.clone()),
            assistant_status: match turn.status {
                AgentAssistantStatus::PendingAssistant => ReviewTurnStatus::PendingAssistant,
                AgentAssistantStatus::Completed => ReviewTurnStatus::Completed,
                AgentAssistantStatus::Failed => ReviewTurnStatus::Failed,
                AgentAssistantStatus::Cancelled => ReviewTurnStatus::Cancelled,
            },
            assistant_answer: turn
                .outcome
                .as_ref()
                .and_then(|outcome| outcome.answer.clone()),
        },
    })
}

fn copy_review_input(
    state: &AppState,
    job: &memory::ReviewJob,
) -> Result<ReviewInput, read_tools::ToolError> {
    copy_user_review_input(&state.user, job, crate::current_content_profile(&state.workspace.book))
}

pub fn copy_user_review_input(
    user: &crate::user_runtime::UserRuntime,
    job: &memory::ReviewJob,
    content_profile: &str,
) -> Result<ReviewInput, read_tools::ToolError> {
    let session = user_review_session(user, job)?;
    let turns: Vec<ReviewTurnInput> = session
        .turns
        .iter()
        .filter(|turn| {
            turn.user_turn_ordinal > job.from_turn_exclusive
                && turn.user_turn_ordinal <= job.to_turn_inclusive
        })
        .map(|turn| ReviewTurnInput {
            book_id: turn.published_book_ref.as_ref().map(|r|r.book_id.clone()).or_else(||Some(session.book_id.clone())),
            turn_id: turn.turn_id.clone(),
            user_turn_ordinal: turn.user_turn_ordinal,
            observed_at_ms: review_turn_time(user, &session.id, &turn.turn_id),
            user: turn.user_authored_text().into(),
            input_action: turn.domain.interaction.as_ref().map(|a|a.action.clone()),
            assistant_status: match turn.status {
                AgentAssistantStatus::PendingAssistant => ReviewTurnStatus::PendingAssistant,
                AgentAssistantStatus::Completed => ReviewTurnStatus::Completed,
                AgentAssistantStatus::Failed => ReviewTurnStatus::Failed,
                AgentAssistantStatus::Cancelled => ReviewTurnStatus::Cancelled,
            },
            assistant_answer: turn
                .outcome
                .as_ref()
                .and_then(|outcome| outcome.answer.clone()),
        })
        .collect();
    let expected_len = job.to_turn_inclusive - job.from_turn_exclusive;
    if u64::try_from(turns.len()).ok() != Some(expected_len)
        || turns.iter().enumerate().any(|(index, turn)| {
            u64::try_from(index)
                .ok()
                .and_then(|index| job.from_turn_exclusive.checked_add(index + 1))
                != Some(turn.user_turn_ordinal)
        })
    {
        return Err(review_error(
            "REVIEW_INPUT_GAP",
            "review job turn range is not contiguous in AgentHistory",
        ));
    }
    let books: std::collections::BTreeSet<_> = turns.iter()
        .map(|turn| turn.book_id.as_deref().unwrap_or(&job.book_id)).collect();
    let mut existing_fact_evidence = BTreeMap::new();
    let existing_facts = user.store.profile_facts().iter().filter(|fact| {
        matches!(fact.status, memory::FactStatus::Confirmed | memory::FactStatus::Provisional | memory::FactStatus::Pending)
            && (fact.capture == memory::ProfileFactCapture::CurrentInteraction || fact.status == memory::FactStatus::Confirmed)
            && fact.sensitivity == memory::Sensitivity::Normal
            && match &fact.applicability {
                memory::Applicability::Any => true,
                memory::Applicability::ContentProfile { profile_id } => books.len() == 1 && profile_id == content_profile,
                _ => false,
            }
            && match &fact.scope {
                memory::ProfileScope::Global => true,
                memory::ProfileScope::Book { book_id } => job.learning_workspace_id.is_none() && books.contains(book_id.as_str()),
                memory::ProfileScope::Workspace { learning_workspace_id, book_id } =>
                    job.learning_workspace_id.as_ref() == Some(learning_workspace_id) && books.contains(book_id.as_str()),
            }
    }).map(|fact| {
        let mut fact = fact.clone();
        let mut evidence_times = Vec::new();
        let mut quotes = Vec::new();
        for evidence in &fact.evidence {
            if let memory::EvidenceRef::Turn { session_id, turn_id } = evidence {
                evidence_times.push(review_turn_time(user, session_id, turn_id));
                if let Some(turn) = user.agent_history.sessions.iter().find(|s| s.id == *session_id)
                    .and_then(|s| s.turns.iter().find(|t| t.turn_id == *turn_id)) {
                    quotes.push(turn.user_authored_text().to_owned());
                }
            } else if let memory::EvidenceRef::MemoryRecord { mem_id } = evidence {
                let record = user.store.profile_evidence_record(mem_id);
                evidence_times.push(record.and_then(|record| memory::profile_timestamp_ms(&record.generated_at)));
                if let Some(record) = record { quotes.push(record.content.clone()); }
            } else { evidence_times.push(None); }
        }
        if fact.observed_at_ms.is_none() {
            fact.observed_at_ms = evidence_times.into_iter().collect::<Option<Vec<_>>>()
                .and_then(|times| times.into_iter().max());
        }
        existing_fact_evidence.insert(fact.fact_id.clone(), quotes);
        fact
    }).collect();
    Ok(ReviewInput {
        job_id: job.job_id.clone(),
        session_id: job.session_id.clone(),
        book_id: job.book_id.clone(),
        content_profile: content_profile.into(),
        from_turn_exclusive: job.from_turn_exclusive,
        to_turn_inclusive: job.to_turn_inclusive,
        turns,
        existing_facts,
        existing_fact_evidence,
    })
}

fn review_turn_time(user: &crate::user_runtime::UserRuntime, session_id: &str, turn_id: &str) -> Option<u64> {
    user.session_store.as_ref()?.logs.get(session_id)?.projection.turn_started_at.get(turn_id)
        .and_then(|time| memory::profile_timestamp_ms(time))
}

pub fn user_review_session<'a>(
    user: &'a crate::user_runtime::UserRuntime,
    job: &memory::ReviewJob,
) -> Result<&'a crate::AgentChatSession, read_tools::ToolError> {
    let session = user.agent_history.sessions.iter()
        .find(|session| session.id == job.session_id)
        .ok_or_else(|| review_error("REVIEW_INPUT_MISSING", "review session does not exist"))?;
    if session.book_id != job.book_id || session.learning_workspace_id != job.learning_workspace_id {
        return Err(review_error("REVIEW_INPUT_MISMATCH", "review source ownership does not match its session"));
    }
    Ok(session)
}

fn review_error(code: &str, message: impl Into<String>) -> read_tools::ToolError {
    read_tools::ToolError {
        error_code: code.into(),
        category: "internal".into(),
        message: message.into(),
    }
}

fn review_provider_error(error: AdapterError) -> read_tools::ToolError {
    read_tools::ToolError {
        error_code: "REVIEW_EXECUTOR_FAILED".into(),
        category: "provider".into(),
        message: error.message,
    }
}

fn historical_backfill_provider_error(error: AdapterError) -> read_tools::ToolError {
    read_tools::ToolError {
        error_code: "HISTORICAL_BACKFILL_EXECUTOR_FAILED".into(),
        category: "provider".into(),
        message: error.message,
    }
}

impl RunningServer {
    pub fn observability_status(&self) -> crate::observability::ObservabilityStatus {
        self.observability.status()
    }

    pub fn set_library_root(&self, library_root: PathBuf) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.services.library_root = Some(library_root);
    }

    pub fn library_root(&self) -> Option<PathBuf> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .services.library_root
            .clone()
    }

    pub fn set_provider_config(&self, config: ProviderConfig) {
        self.review_coordinator.set_provider_config(config.clone());
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.services.provider_binding=Some(crate::run_input::ProviderBinding::from_config(&config));
        state.services.adapter = if cfg!(target_os = "linux") && state.services.reader_only {
            crate::host_lifecycle::ServiceAdapter::from_config(config, self.stop.clone())
        } else {
            ProviderRegistry::adapter_from_config(config)
        };
    }

    /// Install host-owned settings and persistence before exposing its settings UI.
    pub fn configure_model_settings(&self, settings: Option<ModelSettings>, source: &str,
        save: crate::model_settings::SaveModelSettings) -> Result<(), String> {
        if let Some(settings)=settings {
            settings.validate()?;
            let config=settings.resolve(ModelPurpose::Agent)?;
            self.set_provider_config(config);
            *self.review_coordinator.model_settings.lock().unwrap()=Some((settings,source.into()));
        }
        *self.review_coordinator.model_settings_save.lock().unwrap()=Some(save);
        Ok(())
    }

    pub fn configure_voice_model_persistence(&self, save: crate::voice_model::SaveVoiceModelDir) {
        self.voice_manager.set_persistence(save);
    }

    pub fn model_settings_status(&self) -> serde_json::Value {
        self.review_coordinator.settings_status()
    }

    pub fn save_model_settings(&self, input: ModelSettings) -> Result<serde_json::Value,String> {
        self.review_coordinator.save_settings(input,&self.stop)
    }

    pub fn model_settings_snapshot(&self) -> Option<ModelSettings> {
        self.review_coordinator.settings_snapshot()
    }

    pub fn run_one_review(
        &self,
        now: &str,
    ) -> Result<Option<ReviewRunOutcome>, read_tools::ToolError> {
        self.review_coordinator.run_one(now)
    }

    pub fn run_one_historical_backfill(
        &self,
        now: &str,
    ) -> Result<Option<HistoricalBackfillRunOutcome>, read_tools::ToolError> {
        self.review_coordinator.run_one_backfill(now)
    }

    pub fn drain_review_boundary(&self, timeout: Duration) -> Result<bool, read_tools::ToolError> {
        self.review_coordinator
            .drain_boundary(timeout)
            .map(|status| status == ReviewDrainStatus::Drained)
    }

    pub fn wait(mut self) {
        for handle in self.handles.drain(..) {
            let _ = handle.join();
        }
        self.state.lock().unwrap().services.stage_processes.stop_all();
        self.observability.shutdown();
        force_flush_read_ledger(&self.state);
    }

    pub fn shutdown(mut self) {
        self.run_coordinator.stop_and_wait();
        self.stop.store(true, Ordering::Release);
        self.review_coordinator
            .stopping
            .store(true, Ordering::Release);
        self.review_coordinator.wake.notify_all();
        for handle in self.handles.drain(..) {
            let _ = handle.join();
        }
        self.state.lock().unwrap().services.stage_processes.stop_all();
        self.observability.shutdown();
        force_flush_read_ledger(&self.state);
    }
}

fn open_resident_memory_store(memory_path: &Path, now: &str) -> Result<MemoryStore, read_tools::ToolError> {
    let open = || -> Result<MemoryStore, read_tools::ToolError> {
        let unavailable = |message: String| read_tools::ToolError {
            error_code: memory::READER_PRIVATE_STORAGE_UNAVAILABLE.into(),
            category: "unavailable".into(),
            message,
        };
        let directory = memory_path.parent().filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| unavailable("Local reader storage has no parent directory".into()))?;
        memory::ReaderPrivateStorageGate::create_dir_all(directory)
            .map_err(|e| unavailable(format!("Cannot create local reader storage: {e}")))?;
        // Acquire before loading or recovering any snapshots. Keep the file in place:
        // replacing it would let two processes lock different files for the same root.
        let lock = std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true)
            .open(directory.join("reader.lock"))
            .map_err(|e| unavailable(format!("Cannot open local reader storage lock: {e}")))?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => return Err(read_tools::ToolError {
                error_code: "READER_PRIVATE_STORAGE_BUSY".into(),
                category: "conflict".into(),
                message: "This local reader storage is already open. Close the other reader or select a different memory directory.".into(),
            }),
            Err(error) => return Err(unavailable(format!("Cannot lock local reader storage: {error}"))),
        }
        let mut store = MemoryStore::open_private(memory_path)?;
        store.retain_writer_lease(Arc::new(lock));
        Ok(store)
    };
    match open() {
        Ok(store) => Ok(store),
        Err(error) if error.error_code == "READER_PRIVATE_STORAGE_BUSY" => Err(error),
        Err(error) => Ok(MemoryStore::unavailable(memory_path, error, now)),
    }
}

fn route_paper_localization_request(
    state: &Arc<Mutex<AppState>>,
    adapter: &dyn ModelAdapter,
) -> Reply {
    let (base, cache_path) = {
        let guard = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (
            guard.workspace.book.paper_minimap(),
            guard.workspace.localization_cache_path(),
        )
    };
    crate::localize_paper_minimap(base, cache_path, adapter)
}

fn bind_host_http(addr: &str, desktop_host: bool) -> Result<Server, String> {
    if desktop_host && addr == "127.0.0.1:0" {
        // Windows may allocate a low ephemeral port rejected by WebView (e.g. 1719).
        // Keep the listener bound while handing it to tiny_http; concurrent apps
        // simply advance to the next available port in the private dynamic range.
        for port in 49152..=65535 {
            match std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)) {
                Ok(listener) => {
                    return Server::from_listener(listener, None)
                        .map_err(|error| format!("failed to start desktop HTTP listener: {error}"))
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::AddrInUse | std::io::ErrorKind::PermissionDenied
                    ) =>
                {
                    continue
                }
                Err(error) => return Err(format!("failed to bind desktop loopback: {error}")),
            }
        }
        return Err("no available desktop loopback port in 49152..65535".into());
    }
    Server::http(addr).map_err(|error| format!("failed to bind {addr}: {error}"))
}

pub fn start_server(config: ServerHostConfig) -> Result<RunningServer, String> {
    start_server_with_model_settings(config,None)
}

/// Desktop settings are supplied before any model configuration or worker starts.
pub fn start_server_with_model_settings(config: ServerHostConfig, settings: Option<ModelSettings>) -> Result<RunningServer,String> {
    crate::board_preview::set_web_dist(config.web_dist.clone());
    start_server_with_initial_models(config,MemoryStore::default_path(),settings.map(|settings|(settings,"settings".into())))
}

fn start_server_with_memory_path(config: ServerHostConfig,memory_path: PathBuf) -> Result<RunningServer,String> {
    start_server_with_initial_models(config,memory_path,None)
}

fn start_server_with_initial_models(
    config: ServerHostConfig,
    memory_path: PathBuf,
    initial: Option<(ModelSettings,String)>,
) -> Result<RunningServer, String> {
    let profile_root = if config.desktop_host && !config.reader_only {
        memory_path.parent().filter(|dir| dir.file_name().is_some_and(|n| n == "memory"))
            .and_then(Path::parent).map(Path::to_owned)
    } else {
        None
    };
    if profile_root.is_some() && !config.addr.parse::<std::net::SocketAddr>()
        .is_ok_and(|addr| addr.ip().is_loopback()) {
        return Err("个人学习连接需要绑定本机回环地址".into());
    }
    let local_host = profile_root.as_deref().map(crate::local_profile::ActiveHost::acquire).transpose()?;
    let settings_path=memory_path.parent().unwrap_or(Path::new(".")).join("model-settings.json");
    let selected_settings=match initial {
        Some(initial)=>Some(initial),
        None=>match if config.desktop_host {None} else {crate::model_settings::read_file(&settings_path)?} {
            Some(settings)=>Some((settings,"settings".into())),
            None=>ModelSettings::from_env()?.map(|settings|(settings,"environment".into())),
        },
    };
    if let Some((settings,_))=&selected_settings {settings.validate()?;}
    let stop = Arc::new(AtomicBool::new(false));
    let service_mode = cfg!(target_os = "linux") && config.reader_only;
    let startup_now = now_ts();
    let mut store = open_resident_memory_store(&memory_path, &startup_now)
        .map_err(|error| format!("[{}] {}", error.error_code, error.message))?;
    let (session_path, history_path) = if store.private_storage_available() {
        let parent = memory_path.parent();
        (
            parent.map(|path| path.join("session.json")),
            parent.map(|path| path.join("agent-history.json")),
        )
    } else {
        (None, None)
    };
    let session = load_session(&session_path);
    let prepared_video = config.book_dir.as_ref().filter(|p| p.join("video_import.json").is_file()).cloned();
    let (dir, book, saved_top) = match config.book_dir {
        Some(book_dir) if prepared_video.is_some() => {
            if let Ok((_, published)) = crate::video_media::linked_publication(&book_dir) {
                let published = crate::video_publication::local_resume_directory(&published, &session_path);
                let dir = published.to_string_lossy().into_owned();
                let book = Book::load(&dir).map_err(|e|format!("failed to load video publication: {e}"))?;
                (dir, book, None)
            } else { bootstrap_book(config.library_root.as_deref())? }
        },
        Some(book_dir) => {
            let requested = book_dir.to_string_lossy().into_owned();
            let (dir, saved_top) = if read_tools::ubk::is_ubk_path(&book_dir) {
                let top = session
                    .as_ref()
                    .and_then(|s| s.top_lid_for_dir(&requested).map(str::to_string));
                (requested, top)
            } else {
                select_start_book(requested, session.as_ref())
            };
            let book =
                Book::load(&dir).map_err(|error| format!("failed to load book {dir}: {error}"))?;
            (dir, book, saved_top)
        }
        None => {
            if let Some(saved) = session.as_ref().filter(|saved| {
                let p = Path::new(&saved.current_book_dir);
                p.is_dir() || read_tools::ubk::is_ubk_path(p)
            }) {
                if let Ok(book) = Book::load(&saved.current_book_dir) {
                    let dir = saved.current_book_dir.clone();
                    let top = saved.top_lid_for_dir(&dir).map(str::to_string);
                    (dir, book, top)
                } else {
                    bootstrap_book(config.library_root.as_deref())?
                }
            } else {
                bootstrap_book(config.library_root.as_deref())?
            }
        }
    };
    let mut reader = Reader::new(&book, DEFAULT_RADIUS);
    if let Some(top) = saved_top {
        reader.restore_top_lid(&book, &top);
    }
    if let Some(position) = session.as_ref().and_then(|s| s.visible_position_for_dir(&dir)) { reader.restore_visible_position(&book, position); }
    crate::restore_saved_paper_minimap_overlay(&mut reader, &book, &session_path)
        .map_err(|error| format!("failed to restore paper minimap overlay: {}", error.message))?;
    let provider_config = selected_settings.as_ref().map(|(settings,_)|settings.resolve(ModelPurpose::Agent)).transpose()?;
    let adapter: Box<dyn ModelAdapter + Send> = provider_config
        .clone()
        .map(|config| {
            if service_mode {
                crate::host_lifecycle::ServiceAdapter::from_config(config, stop.clone())
            } else {
                ProviderRegistry::adapter_from_config(config)
            }
        })
        .unwrap_or_else(|| Box::new(UnconfiguredAdapter));
    let (mut agent_history, mut session_store) = crate::session_store::load_chat_storage(&history_path)
        .map_err(|error| format!("failed to load agent history: {}", error.message))?;
    if let Some(store) = &mut session_store {
        crate::session_runtime::recover(store, &mut agent_history, &Default::default())
            .map_err(|e| e.message)?;
    }
    if session_store.is_none() {
        crate::agent_run::recover_pending(&mut agent_history, &history_path)
            .map_err(|error| format!("failed to recover pending Agent runs: {}", error.message))?;
    } else if !agent_history.sessions.iter().any(|s| s.book_id == book.base.book_id) {
        let session = crate::new_agent_session(&book.base.book_id, "server-start", agent_history.sessions.len());
        session_store.as_mut().unwrap().create(&mut agent_history, session)
            .map_err(|e| e.message)?;
    }
    let messages =
        ensure_agent_history_for_book(&mut agent_history, &book.base.book_id, "server-start");
    let review_cursors = agent_history_review_cursors(&agent_history);
    if store.private_storage_available() {
        store
            .initialize_review_watermark_baseline(&review_cursors, &startup_now)
            .map_err(|error| {
                format!(
                    "failed to initialize memory review baseline: {}",
                    error.message
                )
            })?;
        store
            .resume_review_jobs(&review_cursors, &startup_now)
            .map_err(|error| format!("failed to resume memory review jobs: {}", error.message))?;
        store
            .resume_interrupted_historical_backfill_jobs(&startup_now)
            .map_err(|error| {
                format!(
                    "failed to resume historical backfill jobs: {}",
                    error.message
                )
            })?;
    }
    let startup_review_pending = store
        .review_state()
        .review_jobs
        .iter()
        .any(|job| job.status.is_pending());
    let state = Arc::new(Mutex::new(AppState {
        services: crate::service_state::ServiceState { provider_binding: provider_config.as_ref().map(crate::run_input::ProviderBinding::from_config),
            desktop_host: config.desktop_host,
            reader_only: config.reader_only,
            library_root: config.library_root.clone(),
            adapter,
            stage_processes: Default::default(),
        },
        user: crate::user_runtime::UserRuntime::local(
            store,
            history_path,
            agent_history,
            IntentArtifactStore::default_root().ok(),
        ),

        mcp_artifact_read_port: None,

        visitor_sessions: VisitorSessions::default(),

        workspace: crate::reader_workspace::ReaderWorkspace::local(PathBuf::from(&dir), book.into(), reader, messages, session_path),
}));
    {
        let mut guard = state.lock().unwrap();
        let AppState { workspace, user, .. } = &mut *guard;
        user.session_store = session_store;
        crate::board_delivery::repair(user, &startup_now)
            .map_err(|error| format!("failed to restore board deliveries: {}", error.message))?;
        for turn in user.agent_history.sessions.iter().flat_map(|s| &s.turns).filter(|t| t.domain.local_action.is_some()) {
            crate::interaction_input::resume_local_facts(&user, turn).map_err(|e| e.message)?;
        }
        workspace.restore_chat(&mut user.agent_history, "server-start");
    }
    crate::teaching_coach::recover_local(&state)
        .map_err(|error| format!("failed to recover teaching coach jobs: {}", error.message))?;
    let observability = crate::observability::ObservabilityRuntime::from_env();
    let mut run_coordinator = crate::agent_run::RunCoordinator::new(
        state.clone(),
        stop.clone(),
        observability.clone(),
    );
    run_coordinator.local_profile = profile_root.clone();
    let run_coordinator = Arc::new(run_coordinator);
    let review_coordinator = Arc::new(ReviewCoordinator::new(
        state.clone(),
        provider_config,
        if service_mode {
            Arc::new(crate::host_lifecycle::ServiceReviewFactory(stop.clone()))
        } else {
            Arc::new(ProviderReviewExecutorFactory)
        },
    ));
    *review_coordinator.model_settings.lock().unwrap()=selected_settings;
    if !config.desktop_host {
        *review_coordinator.model_settings_save.lock().unwrap()=Some(Arc::new(move |settings|
            crate::model_settings::write_file(&settings_path,settings)));
    }
    if startup_review_pending {
        review_coordinator.request_startup_run();
    }
    {
        let guard = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !is_bootstrap_dir(&guard.workspace.book_dir) {
            let _ = save_session(&guard, Some(dir.as_str()));
        }
    }

    let server = Arc::new(bind_host_http(&config.addr, config.desktop_host)?);
    let address = server
        .server_addr()
        .to_ip()
        .ok_or_else(|| "server did not bind an IP address".to_string())?;
    let url = format!("http://{address}");
    if let Some(guard) = &local_host { guard.publish(&url)?; }
    let mut handles = Vec::new();
    {
        let coordinator = review_coordinator.clone();
        let stop_signal = stop.clone();
        handles.push(thread::spawn(move || {
            while !stop_signal.load(Ordering::Acquire) {
                let _ = coordinator.scheduler_tick();
                coordinator
                    .wait_for_schedule_signal(Duration::from_millis(REVIEW_SCHEDULER_POLL_MS));
            }
        }));
    }
    handles.push(spawn_read_ledger_worker(
        state.clone(),
        stop.clone(),
        Duration::from_millis(READ_LEDGER_IDLE_FLUSH_MS),
        Duration::from_millis(READ_LEDGER_POLL_MS),
    ));
    handles.push(spawn_teaching_coach_worker(
        state.clone(),
        review_coordinator.clone(),
        stop.clone(),
    ));
    let boundary_timeout = review_boundary_timeout();
    let selection_translation_executor: Arc<dyn SelectionTranslationExecutor> =
        Arc::new(ProviderSelectionTranslationExecutor { stop: stop.clone() });
    // Playback needs only the selected directory. A private-history or build-intent
    // request can hold AppState for seconds while a score or an audio range is due.
    let music_book_dir = Arc::new(Mutex::new(PathBuf::from(&dir)));
    let voice_manager = crate::voice_model::VoiceModelManager::new(
        config.bundled_voice_runtime.clone(),
        config.voice_model_default_dir.clone(),
        config.voice_model_dir.clone(),
        stop.clone(),
    );
    for _ in 0..4 {
        let profile_root = profile_root.clone();
        let server = server.clone();
        let state = state.clone();
        let music_book_dir = music_book_dir.clone();
        let review_coordinator = review_coordinator.clone();
        let selection_translation_executor = selection_translation_executor.clone();
        let run_coordinator = run_coordinator.clone();
        let observability = observability.clone();
        let dist = config.web_dist.clone();
        let voice_manager = voice_manager.clone();
        let reader_only = config.reader_only;
        let prepared_video = prepared_video.clone();
        let stop_signal = stop.clone();
        handles.push(thread::spawn(move || {
            while !stop_signal.load(Ordering::Acquire) {
                let Ok(request) = server.recv_timeout(Duration::from_millis(100)) else {
                    break;
                };
                let Some(mut request) = request else { continue };
                if stop_signal.load(Ordering::Acquire) {
                    break;
                }
                let method = request.method().to_string();
                let url = request.url().to_string();
                let video_url = normalize_api_url(&url);
                let (calibration_path, _) = crate::parse_query(&video_url);
                if (calibration_path == "/build_workbench/music/audio" || calibration_path.starts_with("/build_workbench/music/score/"))
                    && matches!(method.as_str(), "GET" | "HEAD") {
                    let source = crate::music_calibration::local_asset(&state.lock().unwrap(), &video_url);
                    match source { Ok(path) => crate::video_media::serve(request, &path), Err(_) => { let _ = request.respond(tiny_http::Response::empty(404)); } }
                    continue;
                }
                if let Some(path) = video_url.strip_prefix("/book/video/source/").and_then(|v| v.strip_suffix("/media")) {
                    if matches!(method.as_str(), "GET" | "HEAD") {
                        let source = (|| {
                            let (turn_id, source_ref_id) = path.split_once('/').ok_or_else(crate::service_error::missing)?;
                            let guard = state.lock().unwrap();
                            let binding = crate::agent_source_binding(&guard, &crate::AgentSourceRequest { turn_id: turn_id.into(), source_ref_id: source_ref_id.into(), note_mem_id: None })?;
                            let media = binding.media.ok_or_else(crate::service_error::missing)?;
                            let directory = crate::video_source::local_directory(&guard.workspace, &media.publication)?;
                            let book = Book::load(directory.to_str().ok_or_else(crate::service_error::missing)?).map_err(|_| crate::service_error::missing())?;
                            let (manifest, _) = book.load_video_source(&directory)?;
                            Ok::<_, read_tools::ToolError>(directory.join(manifest.source.imported_path))
                        })();
                        match source { Ok(path) => crate::video_media::serve(request, &path), Err(_) => { let _ = request.respond(tiny_http::Response::empty(404)); } }
                        continue;
                    }
                }
                if let Some(source) = video_url.strip_prefix("/book/music/source/") {
                    if matches!(method.as_str(), "GET" | "HEAD") {
                        let path = crate::music_source::local_asset(&state.lock().unwrap(), source);
                        match path { Ok(path) => crate::video_media::serve(request, &path), Err(_) => { let _ = request.respond(tiny_http::Response::empty(404)); } }
                        continue;
                    }
                }
                if (video_url.starts_with("/book/music/") || (video_url.starts_with("/books/") && video_url.contains("/music/")))
                    && matches!(method.as_str(), "GET" | "HEAD") {
                    let directory = music_book_dir.lock().unwrap().clone();
                    let source = crate::music_media::local_path(&directory, &video_url);
                    match source { Ok(path) => crate::video_media::serve(request, &path), Err(_) => { let _ = request.respond(tiny_http::Response::empty(404)); } }
                    continue;
                }
                if video_url == "/book/video/media" && matches!(method.as_str(), "GET" | "HEAD") {
                    let source = {
                        let guard = state.lock().unwrap();
                        guard.workspace.book.load_video_source(&guard.workspace.book_dir)
                            .map(|(m,_)| guard.workspace.book_dir.join(m.source.imported_path))
                    };
                    match source { Ok(path) => crate::video_media::serve(request, &path), Err(_) => { let _ = request.respond(tiny_http::Response::empty(404)); } }
                    continue;
                }
                if video_url == "/videos" || video_url.starts_with("/videos/") {
                    let dirs = {
                        let guard = state.lock().unwrap();
                        crate::video_media::local_dirs(prepared_video.as_deref(), guard.services.library_root.as_deref())
                    };
                    if video_url == "/videos" && method == "GET" {
                        let videos: Vec<_> = dirs.iter().filter_map(|d| crate::video_media::projection(d).ok()).collect();
                        let active = prepared_video.as_ref().and_then(|d|crate::video_media::read_import(d).ok()).map(|s|s.video);
                        let _ = request.respond(response_from_json(200, json!({"videos":videos,"active":active}).to_string()));
                    } else if let Some((reference, leaf)) = crate::video_media::route_parts(&video_url) {
                        let dir = dirs.iter().find(|d|crate::video_media::read_import(d).is_ok_and(|s|s.video == reference));
                        match (dir, leaf, method.as_str()) {
                            (Some(dir), "media", "GET" | "HEAD") => match crate::video_media::media_path(dir) {
                                Ok(path) => crate::video_media::serve(request, &path),
                                Err(e) => { let _ = request.respond(response_from_json(404, json!({"message":e.message}).to_string())); }
                            },
                            (Some(dir), "open", "POST") => {
                                let reply = match crate::video_media::linked_publication(dir) {
                                    Ok((_, directory)) => crate::route_open_book(&mut state.lock().unwrap(), &json!({"dir":directory}).to_string(), &now_ts()),
                                    Err(e) => crate::err_reply(&e),
                                };
                                let _ = request.respond(response_from_json(reply.status, reply.body));
                            }
                            (Some(dir), "status" | "transcript", "GET") => {
                                let reply = if leaf == "transcript" { crate::video_media::transcript(dir) } else { crate::video_media::projection(dir) };
                                let _ = request.respond(response_from_json(if reply.is_ok() {200} else {404},
                                    reply.unwrap_or_else(|e|json!({"message":e.message})).to_string()));
                            }
                            (Some(_), "ask", "POST") => { let _ = request.respond(response_from_json(409,
                                json!({"error_code":"VIDEO_TRANSCRIPT_NOT_READY","message":"全片转写与首个发布尚未就绪"}).to_string())); }
                            _ => { let _ = request.respond(response_from_json(404, "{}".into())); }
                        }
                    } else { let _ = request.respond(response_from_json(404, "{}".into())); }
                    continue;
                }
                let mut body = String::new();
                let _ = request.as_reader().read_to_string(&mut body);
                if method == "GET"
                    && split_url(&normalize_api_url(&url)).0 == "/observability/status"
                {
                    let _ = request.respond(response_from_json(
                        200,
                        json!(observability.status()).to_string(),
                    ));
                    continue;
                }
                let response = match static_response(&dist, &method, &url) {
                    Some(reply) => response_from_static(reply),
                    None => {
                        let api_url = normalize_api_url(&url);
                        let request_now = now_ts();
                        if stop_signal.load(Ordering::Acquire) {
                            break;
                        }
                        let path = split_url(&api_url).0;
                        let personal = path.starts_with("/local-agent/") || path.starts_with("/personal/");
                        if personal || (profile_root.is_some() && is_resident_turn_request(&method, path)) {
                            if !local_request_origin(&request, address) {
                                let _ = request.respond(response_from_json(403, json!({"message":"Local Reader origin required"}).to_string()));
                                continue;
                            }
                        }
                        if personal {
                            let reply = match profile_root.as_deref() {
                                Some(root) => crate::local_reader_tools::route(&state, root, Req {
                                    method: &method, url: path, body: &body, now: &request_now,
                                }),
                                None => Reply { status:404, body:"{}".into() },
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if method == "POST" && split_url(&api_url).0 == "/build_intent/usage.event" {
                            let prepared = {
                                let guard = state.lock().unwrap_or_else(|error| error.into_inner());
                                crate::build_intent_api::prepare_reader_usage(&guard, &body)
                            };
                            // Reader startup metrics must not hold AppState while the Core process runs.
                            let reply = match prepared {
                                Ok(input) => crate::build_intent_api::execute_reader_usage(&input),
                                Err(error) => crate::err_reply(&error),
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if let Some(tail) = split_url(&api_url).0.strip_prefix("/agent/runs/") {
                            let (id, action) = tail.split_once('/').unwrap_or((tail, ""));
                            if method == "POST" && action == "retry-save" {
                                let reply = match run_coordinator.retry_save(id, &request_now) {
                                    Ok(snapshot) => crate::ok_json(&snapshot),
                                    Err(error) => crate::err_reply(&error),
                                };
                                let _ = request.respond(response_from_json(reply.status, reply.body));
                                continue;
                            }
                            let stream = run_coordinator.stream(id);
                            let allowed = (method == "GET" && matches!(action, "" | "events")) || (method == "POST" && action == "cancel");
                            if !allowed {
                                let _ = request.respond(response_from_json(405, json!({"error_code":"METHOD_NOT_ALLOWED","category":"validation","message":"Unsupported run operation"}).to_string()));
                            } else if let Some(stream) = stream {
                                if action == "events" {
                                    let header = request.headers().iter().find(|h| h.field.equiv("Last-Event-ID")).map(|h| h.value.as_str());
                                    let query = api_url.split_once('?').and_then(|(_, q)| q.split('&').find_map(|pair| pair.strip_prefix("after=")));
                                    let cursor = header.or(query);
                                    let after = cursor.map(str::parse::<u64>).transpose();
                                    match after {
                                        Ok(after) => crate::agent_stream::serve(request, stream, after),
                                        Err(_) => { let _ = request.respond(response_from_json(400, json!({"error_code":"INVALID_CURSOR","category":"validation","message":"Event cursor must be an unsigned integer"}).to_string())); }
                                    }
                                } else {
                                    let snapshot = if action == "cancel" { run_coordinator.cancel_run(id).unwrap_or_else(|| stream.snapshot()) } else { stream.snapshot() };
                                    let _ = request.respond(response_from_json(200, json!(snapshot).to_string()));
                                }
                            } else {
                                let _ = request.respond(response_from_json(404, json!({"error_code":"AGENT_RUN_NOT_FOUND","category":"not_found","message":"Run does not exist"}).to_string()));
                            }
                            continue;
                        }
                        if matches!(api_url.as_str(), "/model-settings" | "/model-settings/test" | "/model-settings/catalog" | "/model-settings/magpie") {
                            let result: Result<serde_json::Value,String> = if api_url.ends_with("/test") && method=="POST" {
                                serde_json::from_str::<crate::model_settings::ModelTestRequest>(&body).map_err(|e|e.to_string()).and_then(|request| {
                                    let settings=crate::model_settings::prepare_test_settings(review_coordinator.settings_snapshot(),request.input)?;
                                    crate::model_settings::test_model(&settings,&request.model_config_id)
                                })
                            } else if api_url=="/model-settings/catalog" && method=="POST" {
                                serde_json::from_str(&body).map_err(|e| e.to_string()).and_then(|input|
                                    crate::model_catalog::list(review_coordinator.settings_snapshot().as_ref(), input))
                            } else if api_url=="/model-settings/magpie" && method=="POST" && address.ip().is_loopback() {
                                serde_json::from_str(&body).map_err(|e| e.to_string()).and_then(|input|
                                    crate::model_catalog::magpie(review_coordinator.settings_snapshot().as_ref(), input))
                            } else if api_url=="/model-settings" && method=="GET" {
                                Ok(review_coordinator.settings_status())
                            } else if api_url=="/model-settings" && method=="POST" {
                                serde_json::from_str(&body).map_err(|e|e.to_string())
                                    .and_then(|input|review_coordinator.save_settings(input,&stop_signal))
                            } else { Err("Unsupported model settings operation".into()) };
                            let (status,value)=match result {Ok(value)=>(200,value),Err(message)=>(400,json!({"error_code":"MODEL_SETTINGS_INVALID","category":"validation","message":message}))};
                            let _=request.respond(response_from_json(status,value.to_string()));
                            continue;
                        }
                        if is_resident_turn_request(&method, &api_url) {
                            let adapter: Box<dyn ModelAdapter + Send> = match review_coordinator
                                .provider_config_snapshot()
                            {
                                Some(config) => ProviderRegistry::adapter_from_config_with_timeout(
                                    config,
                                    crate::host_lifecycle::RESIDENT_PROVIDER_TIMEOUT,
                                ),
                                None => Box::new(UnconfiguredAdapter),
                            };
                            if split_url(&api_url).0 == "/agent/runs" {
                                let on_exit = review_coordinator.clone();
                                let reply = run_coordinator.start(&body, &request_now, adapter,
                                    || { review_coordinator.resident_running.store(true, Ordering::Release); review_coordinator.note_resident_activity(); },
                                    move || { on_exit.resident_running.store(false, Ordering::Release); on_exit.note_resident_activity(); });
                                let _ = request.respond(response_from_json(reply.status, reply.body));
                                continue;
                            }
                            let reply = run_coordinator.run(
                                &body,
                                &request_now,
                                adapter.as_ref(),
                                || {
                                    review_coordinator
                                        .resident_running
                                        .store(true, Ordering::Release);
                                    review_coordinator.note_resident_activity();
                                },
                                || {
                                    review_coordinator
                                        .resident_running
                                        .store(false, Ordering::Release);
                                    review_coordinator.note_resident_activity();
                                },
                            );
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if api_url == "/reader/voice-status" {
                            let reply = if method == "GET" {
                                crate::ok_json(&voice_manager.voice_status_json())
                            }
                                else { Reply {status:405,body:"{}".into()} };
                            let _ = request.respond(response_from_json(reply.status,reply.body));
                            continue;
                        }
                        if api_url == "/reader/voice-model" {
                            let reply = if method == "GET" {
                                crate::ok_json(&voice_manager.status_json())
                            } else {
                                Reply { status: 405, body: "{}".into() }
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if api_url == "/reader/voice-model/download" {
                            let reply = if method != "POST" {
                                Reply { status: 405, body: "{}".into() }
                            } else {
                                let req = if body.trim().is_empty() {
                                    Ok(crate::voice_model::DownloadRequest { target_dir: None, source: None, base_url: None })
                                } else {
                                    serde_json::from_str::<crate::voice_model::DownloadRequest>(&body)
                                        .map_err(|_| crate::user_storage_paths::error("VOICE_MODEL_INVALID_REQUEST", "validation", "下载参数格式无效。"))
                                };
                                match req.and_then(|input| voice_manager.start_download(input)) {
                                    Ok(value) => crate::ok_json(&value),
                                    Err(error) => crate::err_reply(&error),
                                }
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if api_url == "/reader/voice-model/select" {
                            let reply = if method != "POST" {
                                Reply { status: 405, body: "{}".into() }
                            } else {
                                let req = serde_json::from_str::<crate::voice_model::SelectDirRequest>(&body)
                                    .map_err(|_| crate::user_storage_paths::error("VOICE_MODEL_INVALID_REQUEST", "validation", "请提供有效的模型目录路径。"));
                                match req.and_then(|input| voice_manager.select_dir(input)) {
                                    Ok(value) => crate::ok_json(&value),
                                    Err(error) => crate::err_reply(&error),
                                }
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if api_url == "/reader/voice-model/cancel" {
                            let reply = if method != "POST" {
                                Reply { status: 405, body: "{}".into() }
                            } else {
                                crate::ok_json(&voice_manager.cancel_download())
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if api_url == "/reader/voice-model/remove" {
                            let reply = if method != "POST" {
                                Reply { status: 405, body: "{}".into() }
                            } else {
                                let req = if body.trim().is_empty() {
                                    Ok(crate::voice_model::RemoveModelRequest { delete_files: true })
                                } else {
                                    serde_json::from_str::<crate::voice_model::RemoveModelRequest>(&body)
                                        .map_err(|_| crate::user_storage_paths::error("VOICE_MODEL_INVALID_REQUEST", "validation", "删除参数格式无效。"))
                                };
                                match req.and_then(|input| voice_manager.remove_model(input)) {
                                    Ok(value) => crate::ok_json(&value),
                                    Err(error) => crate::err_reply(&error),
                                }
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if api_url == "/reader/voice-transcribe" {
                            let result = if method != "POST" {
                                Err(crate::user_storage_paths::error("METHOD_NOT_ALLOWED","validation","Voice input accepts POST"))
                            } else {
                                serde_json::from_str(&body).map_err(|_|crate::user_storage_paths::error("VOICE_INVALID","validation","录音读取失败。"))
                                    .and_then(|input| crate::voice_input::Work::prepare_with_manager(&input, &voice_manager))
                                    .and_then(|work|work.execute(&runtime::run_context::CancellationToken::with_host_stop(stop_signal.clone())))
                            };
                            let reply = match result { Ok(value)=>crate::ok_json(&value),Err(error)=>crate::err_reply(&error) };
                            let _ = request.respond(response_from_json(reply.status,reply.body));
                            continue;
                        }
                        if matches!(api_url.as_str(), "/reader/guidance" | "/tutor/ask-step" | "/tutor/grade") {
                            let reply = if method != "POST" {
                                Reply { status: 405, body: json!({"message":"reader.guidance only accepts POST"}).to_string() }
                            } else {
                                let prepared = serde_json::from_str::<serde_json::Value>(&body)
                                    .map_err(|error| crate::user_storage_paths::error("INVALID_READING_GUIDANCE", "validation", &error.to_string()))
                                    .and_then(|input| crate::reading_guidance::GuidanceWork::prepare(&state.lock().unwrap().private_context(),
                                        api_url.trim_start_matches('/'), &input, &request_now));
                                match prepared {
                                    Err(error) => crate::err_reply(&error),
                                    Ok(input) => {
                                        let adapter: Box<dyn ModelAdapter + Send> = match review_coordinator.provider_for(ModelPurpose::Teaching) {
                                            Some(config) => crate::host_lifecycle::ServiceAdapter::from_config(config, stop_signal.clone()),
                                            None => Box::new(UnconfiguredAdapter),
                                        };
                                        match input.execute(adapter.as_ref()).and_then(|value|
                                            input.finish(&state.lock().unwrap().private_context(), value, &request_now)) {
                                            Ok(value) => crate::ok_json(&value), Err(error) => crate::err_reply(&error),
                                        }
                                    }
                                }
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if api_url == "/reader/selection.translate" {
                            let reply = if method == "POST" {
                                route_selection_translation_request(
                                    &state,
                                    review_coordinator.provider_for(ModelPurpose::Background),
                                    &body,
                                    selection_translation_executor.as_ref(),
                                )
                            } else {
                                selection_translation_method_not_allowed()
                            };
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if api_url == "/reader/paper_minimap.localize" && method == "POST" {
                            let adapter: Box<dyn ModelAdapter + Send> =
                                match review_coordinator.provider_for(ModelPurpose::Background) {
                                    Some(config) if service_mode => {
                                        crate::host_lifecycle::ServiceAdapter::from_config(
                                            config,
                                            stop_signal.clone(),
                                        )
                                    }
                                    Some(config) => ProviderRegistry::adapter_from_config(config),
                                    None => Box::new(UnconfiguredAdapter),
                                };
                            let reply = route_paper_localization_request(&state, adapter.as_ref());
                            let _ = request.respond(response_from_json(reply.status, reply.body));
                            continue;
                        }
                        if method == "GET" {
                            if split_url(&api_url).0 == "/book/library/cover" {
                                let library_root = {
                                    let guard = state
                                        .lock()
                                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                                    crate::state_library_root(&guard)
                                };
                                if let Some(reply) = crate::book_cover::route_local_for_root(&library_root, &api_url) {
                                    let is_ok = reply.status == 200;
                                    let mut response = response_from_binary(reply);
                                    if is_ok {
                                        if let Ok(cache) = Header::from_bytes(&b"Cache-Control"[..], &b"public, max-age=3600"[..]) {
                                            response.add_header(cache);
                                        }
                                    }
                                    let _ = request.respond(response);
                                    continue;
                                }
                            }
                            let asset = {
                                let guard = state
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                                crate::route_workspace_asset_file(&guard.workspace, &api_url)
                            };
                            if let Some(reply) = asset {
                                let _ = request.respond(response_from_binary(reply));
                                continue;
                            }
                        }
                        if api_url == "/me/notes/search" && method == "POST" && !reader_only {
                            let reply=match crate::body_value(&body) {
                                Ok(input)=>match crate::personal_note_retrieval::search_user(&state,&input){Ok(value)=>crate::ok_json(&value),Err(error)=>crate::err_reply(&error)},
                                Err(reply)=>reply,
                            };
                            let _=request.respond(response_from_json(reply.status,reply.body));
                            continue;
                        }
                        let action = || {
                            if is_review_boundary(&method, &api_url) {
                                let _ = review_coordinator.drain_boundary(boundary_timeout);
                            }
                            let mut guard = state
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            let reply = route(
                                &mut guard,
                                Req {
                                    method: &method,
                                    url: &api_url,
                                    body: &body,
                                    now: &request_now,
                                },
                            );
                            if method == "POST" {
                                music_book_dir.lock().unwrap().clone_from(&guard.workspace.book_dir);
                            }
                            reply
                        };
                        let boundary = (is_review_boundary(&method, &api_url)
                            || (method == "POST"
                                && split_url(&api_url).0 == "/agent/history/delete"
                                && run_coordinator.deletes_active_session(&body)))
                            && !(reader_only && crate::reader_only_disallows(&api_url, &method));
                        let reply = if boundary {
                            run_coordinator.with_boundary(action)
                        } else {
                            action()
                        };
                        response_from_json(reply.status, reply.body)
                    }
                };
                let _ = request.respond(response);
            }
        }));
    }
    Ok(RunningServer {
        url,
        _local_host: local_host,
        stop,
        handles,
        state,
        review_coordinator,
        run_coordinator,
        observability,
        voice_manager,
    })
}

fn bootstrap_book(library_root: Option<&Path>) -> Result<(String, Book, Option<String>), String> {
    let root = library_root
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(".understand-book"));
    let source = "Select or create a book.";
    let base = ReadOnlyBase {
        book_id: "__desktop_bootstrap__".into(),
        lid_nodes: vec![LidNode {
            lid: "1".into(),
            path: vec![1],
            kind: NodeKind::Paragraph,
            span: Span {
                start: 0,
                end: source.encode_utf16().count(),
            },
            children: Vec::new(),
        }],
        graph_nodes: Vec::new(),
        graph_edges: Vec::new(),
    };
    Ok((
        root.join("__desktop_bootstrap__")
            .to_string_lossy()
            .into_owned(),
        Book::new(base, source),
        None,
    ))
}

fn is_bootstrap_dir(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()) == Some("__desktop_bootstrap__")
}

fn now_ts() -> String {
    system_now_millis().to_string()
}

fn system_now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0) as u64
}

fn review_boundary_timeout() -> Duration {
    let millis = std::env::var("UNDERSTAND_BOOK_REVIEW_DRAIN_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(REVIEW_BOUNDARY_TIMEOUT_MS);
    Duration::from_millis(millis)
}

fn is_review_boundary(method: &str, url: &str) -> bool {
    method == "POST"
        && matches!(
            split_url(url).0,
            "/agent/new"
                | "/agent/history/select"
                | "/book/open"
                | "/book/create"
                | "/build_workbench/input.import"
        )
}

fn local_request_origin(request: &tiny_http::Request, address: std::net::SocketAddr) -> bool {
    let header = |name: &'static str| request.headers().iter()
        .find(|header| header.field.equiv(name)).map(|header| header.value.as_str());
    let Some(host) = header("Host") else { return false };
    let is_local = host == address.to_string() || host == format!("localhost:{}", address.port());
    is_local && header("Origin").is_none_or(|origin| origin == format!("http://{host}"))
        && header("Sec-Fetch-Site") != Some("cross-site")
}

fn is_resident_turn_request(method: &str, url: &str) -> bool {
    method == "POST" && matches!(split_url(url).0, "/agent/chat" | "/agent/runs")
}

struct StaticReply {
    status: u16,
    content_type: &'static str,
    cache_control: Option<&'static str>,
    body: Vec<u8>,
}

fn normalize_api_url(url: &str) -> String {
    let (path, query) = split_url(url);
    path.strip_prefix("/api/")
        .map(|rest| format!("/{rest}{query}"))
        .unwrap_or_else(|| url.to_string())
}

fn is_api_url(url: &str) -> bool {
    let (path, _) = split_url(url);
    let path = path.strip_prefix("/api").unwrap_or(path);
    path.starts_with("/book/")
        || path.starts_with("/local-agent/")
        || path.starts_with("/personal/")
        || path == "/learning-task"
        || matches!(path, "/model-settings" | "/model-settings/test" | "/model-settings/catalog" | "/model-settings/magpie")
        || path.starts_with("/books/")
        || path.starts_with("/reader/")
        || path.starts_with("/memory/")
        || path.starts_with("/tutor/")
        || path.starts_with("/agent/")
        || path.starts_with("/profile/")
        || path.starts_with("/desktop/")
        || path.starts_with("/build_intent/")
        || path.starts_with("/build_workbench/")
}

fn static_response(dist: &Path, method: &str, url: &str) -> Option<StaticReply> {
    if method != "GET" || is_api_url(url) {
        return None;
    }
    let (path, _) = split_url(url);
    let requested = static_path(dist, path)?;
    let is_real_file = requested.is_file();
    let file = if is_real_file {
        requested
    } else {
        dist.join("index.html")
    };
    let cache_control = if !is_real_file || path == "/" || path.ends_with(".html") {
        Some("no-cache")
    } else if path.starts_with("/assets/") {
        Some("public, max-age=31536000, immutable")
    } else {
        Some("public, max-age=3600")
    };
    Some(match std::fs::read(&file) {
        Ok(body) => StaticReply {
            status: 200,
            content_type: mime_for(&file),
            cache_control,
            body,
        },
        Err(_) => StaticReply {
            status: 404,
            content_type: "text/plain; charset=utf-8",
            cache_control: None,
            body: format!("web dist not found: {}", dist.display()).into_bytes(),
        },
    })
}

fn static_path(dist: &Path, path: &str) -> Option<PathBuf> {
    if path.contains('\\') {
        return None;
    }
    let mut out = dist.to_path_buf();
    for segment in path.trim_start_matches('/').split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." || segment.contains(':') {
            return None;
        }
        out.push(segment);
    }
    Some(out)
}

fn split_url(url: &str) -> (&str, &str) {
    url.find('?')
        .map(|index| (&url[..index], &url[index..]))
        .unwrap_or((url, ""))
}

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
    {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn response_from_json(status: u16, body: String) -> Response<std::io::Cursor<Vec<u8>>> {
    let header = Header::from_bytes(
        &b"Content-Type"[..],
        &b"application/json; charset=utf-8"[..],
    )
    .expect("valid content-type header");
    Response::from_string(body)
        .with_status_code(status)
        .with_header(header)
}

fn response_from_static(reply: StaticReply) -> Response<std::io::Cursor<Vec<u8>>> {
    let header = Header::from_bytes(&b"Content-Type"[..], reply.content_type.as_bytes())
        .expect("valid content-type header");
    let mut response = Response::from_data(reply.body)
        .with_status_code(reply.status)
        .with_header(header);
    if let Some(cache) = reply.cache_control.and_then(|v| Header::from_bytes(&b"Cache-Control"[..], v.as_bytes()).ok()) {
        response.add_header(cache);
    }
    response
}

fn response_from_binary(reply: crate::BinaryReply) -> Response<std::io::Cursor<Vec<u8>>> {
    let header = Header::from_bytes(&b"Content-Type"[..], reply.content_type.as_bytes())
        .expect("valid content-type header");
    Response::from_data(reply.body)
        .with_status_code(reply.status)
        .with_header(header)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AgentChatSession, AgentChatTurn, AgentHistory, AgentTurnError};
    use memory::{
        Applicability, CreateProfileFact, EvidenceRef, FactSource, FactStatus,
        HistoricalBackfillJobStatus, HistoricalBackfillRange, PreferenceClaim, ProfileFactCapture,
        ProfilePayload, ProfileScope, ProfileStatus, ReviewFactCandidate, ReviewJobStatus,
        ReviewSessionCursor, Sensitivity,
    };
    use runtime::memory_review::{ReviewExecutor, ReviewExecutorFactory};
    use runtime::orchestrator::new_session;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicU64, AtomicUsize};
    use std::sync::mpsc;
    use std::sync::Condvar;

    #[derive(Default)]
    struct ExecutorControlState {
        entered: usize,
        active: usize,
        max_active: usize,
        release: bool,
        models: Vec<String>,
    }

    struct ExecutorControl {
        state: Mutex<ExecutorControlState>,
        changed: Condvar,
    }

    struct ControlledFactory {
        control: Arc<ExecutorControl>,
    }

    struct ControlledExecutor {
        model: String,
        control: Arc<ExecutorControl>,
    }

    impl ReviewExecutorFactory for ControlledFactory {
        fn create(&self, config: &ProviderConfig) -> Box<dyn ReviewExecutor> {
            Box::new(ControlledExecutor {
                model: config.model.clone(),
                control: self.control.clone(),
            })
        }
    }

    impl ReviewExecutor for ControlledExecutor {
        fn execute(&mut self, input: &ReviewInput) -> Result<ReviewExecutionOutput, AdapterError> {
            let mut state = self.control.state.lock().unwrap();
            state.entered += 1;
            state.active += 1;
            state.max_active = state.max_active.max(state.active);
            state.models.push(self.model.clone());
            self.control.changed.notify_all();
            while !state.release {
                state = self.control.changed.wait(state).unwrap();
            }
            state.active -= 1;
            self.control.changed.notify_all();
            let fact = ReviewFactCandidate::new(CreateProfileFact {
                scope: ProfileScope::Book {
                    book_id: input.book_id.clone(),
                },
                applicability: Applicability::Any,
                payload: ProfilePayload::ExplanationPreference(PreferenceClaim {
                    key: "example_order".into(),
                    value: "worked_examples_first".into(),
                }),
                source: FactSource::UserStated,
                evidence: vec![EvidenceRef::Turn {
                    session_id: input.session_id.clone(),
                    turn_id: input.turns[0].turn_id.clone(),
                }],
                confidence: None,
                sensitivity: Sensitivity::Normal,
                valid_until: None,
            })
            .unwrap();
            Ok(ReviewExecutionOutput {
                fact_candidates: vec![fact],
                intent_observations: Vec::new(),
            })
        }
    }

    #[derive(Default)]
    struct FakeClock {
        now_ms: AtomicU64,
    }

    impl FakeClock {
        fn set(&self, now_ms: u64) {
            self.now_ms.store(now_ms, Ordering::SeqCst);
        }
    }

    impl ReviewClock for FakeClock {
        fn now_millis(&self) -> u64 {
            self.now_ms.load(Ordering::SeqCst)
        }
    }

    struct ImmediateFactory {
        calls: Arc<AtomicUsize>,
    }

    struct ImmediateExecutor {
        calls: Arc<AtomicUsize>,
    }

    impl ReviewExecutorFactory for ImmediateFactory {
        fn create(&self, _config: &ProviderConfig) -> Box<dyn ReviewExecutor> {
            Box::new(ImmediateExecutor {
                calls: self.calls.clone(),
            })
        }
    }

    impl ReviewExecutor for ImmediateExecutor {
        fn execute(&mut self, _input: &ReviewInput) -> Result<ReviewExecutionOutput, AdapterError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(ReviewExecutionOutput {
                fact_candidates: Vec::new(),
                intent_observations: Vec::new(),
            })
        }
    }

    struct FailingFactory {
        calls: Arc<AtomicUsize>,
    }

    struct FailingExecutor {
        calls: Arc<AtomicUsize>,
    }

    impl ReviewExecutorFactory for FailingFactory {
        fn create(&self, _config: &ProviderConfig) -> Box<dyn ReviewExecutor> {
            Box::new(FailingExecutor {
                calls: self.calls.clone(),
            })
        }
    }

    impl ReviewExecutor for FailingExecutor {
        fn execute(&mut self, _input: &ReviewInput) -> Result<ReviewExecutionOutput, AdapterError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Err(AdapterError {
                spend_stop: None,
                message: "temporary review failure".into(),
            })
        }
    }

    struct EnteredTimeoutWaiter {
        control: Arc<ExecutorControl>,
    }

    impl BoundaryWaiter for EnteredTimeoutWaiter {
        fn wait<T>(&self, receiver: Receiver<T>, _timeout: Duration) -> BoundaryWaitResult<T> {
            let mut state = self.control.state.lock().unwrap();
            while state.entered == 0 {
                state = self.control.changed.wait(state).unwrap();
            }
            drop(state);
            drop(receiver);
            BoundaryWaitResult::TimedOut
        }
    }

    struct CompletingWaiter;

    impl BoundaryWaiter for CompletingWaiter {
        fn wait<T>(&self, receiver: Receiver<T>, _timeout: Duration) -> BoundaryWaitResult<T> {
            match receiver.recv() {
                Ok(value) => BoundaryWaitResult::Completed(value),
                Err(_) => BoundaryWaitResult::Disconnected,
            }
        }
    }

    fn review_provider(model: &str) -> ProviderConfig {
        ProviderConfig::from_values("native", "test-key", "https://example.com", model).unwrap()
    }

    #[test]
    fn local_reader_tools_require_profile_owner_and_same_origin() {
        let root = tempfile::tempdir().unwrap();
        let config = || ServerHostConfig::desktop(root.path().join("library"), root.path().join("dist"));
        let memory = root.path().join("memory/memory.json");
        let running = start_server_with_memory_path(config(), memory.clone()).unwrap();
        for path in ["settings", "permission"] {
            let reply = ureq::post(&format!("{}/api/local-agent/{path}", running.url)).set("Origin", &running.url)
                .send_json(json!({})).unwrap_err();
            assert!(matches!(reply, ureq::Error::Status(404, _)));
        }
        let url = format!("{}/api/personal/connection", running.url);
        let settings: serde_json::Value = ureq::get(&url).set("Origin", &running.url).call().unwrap().into_json().unwrap();
        assert_eq!(settings["enabled"], false);
        let forbidden = ureq::post(&url).set("Origin", "https://other.example")
            .send_json(json!({"action":"revoke"})).unwrap_err();
        assert!(matches!(forbidden, ureq::Error::Status(403, _)));
        assert_eq!(crate::local_profile::active_url(root.path()).unwrap().as_deref(), Some(running.url.as_str()));
        assert!(start_server_with_memory_path(config(), memory.clone()).is_err());
        running.shutdown();
        assert!(crate::local_profile::active_url(root.path()).unwrap().is_none());
        let mut public = config();
        public.desktop_host = false;
        let running = start_server_with_memory_path(public, memory).unwrap();
        let absent = ureq::get(&format!("{}/api/personal/connection", running.url)).call().unwrap_err();
        assert!(matches!(absent, ureq::Error::Status(404, _)));
        running.shutdown();
    }

    #[test]
    fn model_settings_http_save_reload_and_restart_share_the_persisted_catalog() {
        let root=tempfile::tempdir().unwrap();
        let memory_path=root.path().join("memory/memory.json");
        let config=||{let mut config=ServerHostConfig::desktop(root.path().join("library"),root.path().join("dist"));config.desktop_host=false;config};
        let running=start_server_with_memory_path(config(),memory_path.clone()).unwrap();
        let settings=ModelSettings::from_legacy(&review_provider("http-model"));
        let saved:serde_json::Value=ureq::post(&format!("{}/api/model-settings",running.url))
            .send_json(serde_json::to_value(settings).unwrap()).unwrap().into_json().unwrap();
        assert_eq!(saved["settings"]["revision"],1);
        assert!(!saved.to_string().contains("test-key"));
        let loaded:serde_json::Value=ureq::get(&format!("{}/api/model-settings",running.url)).call().unwrap().into_json().unwrap();
        assert_eq!(loaded,saved);
        // The same API must bypass the SPA fallback once a web build is present.
        std::fs::create_dir_all(root.path().join("dist")).unwrap();
        std::fs::write(root.path().join("dist/index.html"),"<html>Reader app</html>").unwrap();
        let loaded_with_web_dist:serde_json::Value=ureq::get(&format!("{}/api/model-settings",running.url)).call().unwrap().into_json().unwrap();
        assert_eq!(loaded_with_web_dist,saved);
        assert_eq!(running.review_coordinator.provider_config_snapshot().unwrap().model,"http-model");
        let (session_id,turn_id,original_binding,log_path)={
            let mut state=running.state.lock().unwrap();
            let created=crate::personal_chat::create(&mut state.user,"1").unwrap();
            let session_id=created["session_id"].as_str().unwrap().to_owned();
            let prepared=crate::personal_chat::prepare(&mut state,&json!({"scope":"personal","session_id":session_id,"message":"Remember the original model"}).to_string(),"2").unwrap();
            let original_binding=state.user.agent_history.sessions.iter().find(|s|s.id==session_id).unwrap()
                .turns[0].domain.provider_binding.clone().unwrap();
            let log_path=state.user.session_store.as_ref().unwrap().paths.session(&session_id);
            (session_id,prepared.turn_ref.turn_id,original_binding,log_path)
        };
        let mut changed=saved["settings"].clone();
        changed["models"][0]["model_id"]=json!("next-model");
        let updated:serde_json::Value=ureq::post(&format!("{}/api/model-settings",running.url))
            .send_json(changed).unwrap().into_json().unwrap();
        let events=std::fs::read_to_string(log_path).unwrap();
        let accepted:serde_json::Value=events.lines().map(|line|serde_json::from_str::<serde_json::Value>(line).unwrap())
            .find(|event|event["kind"]=="turn.accepted").unwrap();
        assert_eq!(accepted["payload"]["turn"]["domain"]["provider_binding"],json!(original_binding));
        assert!(!events.contains("test-key"));
        running.shutdown();
        let restarted=start_server_with_memory_path(config(),memory_path).unwrap();
        let restored:serde_json::Value=ureq::get(&format!("{}/api/model-settings",restarted.url)).call().unwrap().into_json().unwrap();
        assert_eq!(restored,updated);
        assert_eq!(restarted.review_coordinator.provider_config_snapshot().unwrap().api_key,"test-key");
        {
            let mut state=restarted.state.lock().unwrap();
            let prior=state.user.agent_history.sessions.iter().find(|s|s.id==session_id).unwrap()
                .turns.iter().find(|turn|turn.turn_id==turn_id).unwrap();
            assert_eq!(prior.domain.provider_binding.as_ref(),Some(&original_binding));
            assert_eq!(prior.error.as_ref().unwrap().error_code,"INTERRUPTED");
            crate::personal_chat::prepare(&mut state,&json!({"scope":"personal","session_id":session_id,"message":"Use the selected model"}).to_string(),"3").unwrap();
            let current=state.user.agent_history.sessions.iter().find(|s|s.id==session_id).unwrap().turns.last().unwrap();
            assert_eq!(current.domain.provider_binding.as_ref().unwrap().model,"next-model");
            assert_eq!(current.domain.provider_binding.as_ref().unwrap().configuration.as_ref().unwrap().revision,2);
        }
        restarted.shutdown();
    }

    #[test]
    fn model_settings_http_tests_draft_without_saving_or_changing_active_model() {
        let root=tempfile::tempdir().unwrap();
        let memory_path=root.path().join("memory/memory.json");
        let mut config=ServerHostConfig::desktop(root.path().join("library"),root.path().join("dist"));
        config.desktop_host=false;
        let running=start_server_with_memory_path(config,memory_path.clone()).unwrap();
        let saved=running.save_model_settings(ModelSettings::from_legacy(&review_provider("saved-model"))).unwrap();
        let settings_path=memory_path.parent().unwrap().join("model-settings.json");
        let original=std::fs::read(&settings_path).unwrap();
        let fixture=tiny_http::Server::http("127.0.0.1:0").unwrap();
        let mut input=saved["settings"].clone();
        input["services"][0]["base_url"]=json!(format!("http://{}",fixture.server_addr()));
        input["models"][0]["model_id"]=json!("draft-model");
        let response=thread::spawn(move|| {
            let mut request=fixture.recv_timeout(Duration::from_secs(10)).unwrap().expect("draft model request");
            assert_eq!(request.headers().iter().find(|header|header.field.equiv("Authorization")).unwrap().value.as_str(),"Bearer test-key");
            let body:serde_json::Value=serde_json::from_reader(request.as_reader()).unwrap();
            assert_eq!(body["model"],"draft-model");
            request.respond(tiny_http::Response::from_string(json!({"choices":[{"message":{"content":"OK"},"finish_reason":"stop"}],
                "usage":{"prompt_tokens":10,"completion_tokens":1,"total_tokens":11}}).to_string())
                .with_header(tiny_http::Header::from_bytes("Content-Type","application/json").unwrap())).unwrap();
        });
        let result:serde_json::Value=ureq::post(&format!("{}/api/model-settings/test",running.url))
            .send_json(json!({"model_config_id":"default-model","input":input})).unwrap().into_json().unwrap();
        response.join().unwrap();
        assert_eq!(result["ok"],true);
        assert_eq!(running.model_settings_status(),saved);
        assert_eq!(running.review_coordinator.provider_config_snapshot().unwrap().model,"saved-model");
        assert_eq!(std::fs::read(settings_path).unwrap(),original);
        running.shutdown();
    }

    #[test]
    fn model_settings_explicit_environment_preserves_ollama_catalog_and_rejects_missing_file() {
        let root=tempfile::tempdir().unwrap();
        let file=root.path().join("environment-models.json");
        let mut settings=ModelSettings::from_legacy(&review_provider("default-local"));
        settings.revision=7;
        settings.services[0].auth=runtime::model_settings::AuthMethod::None;
        settings.services[0].api_key.clear();
        settings.models[0].api_protocol=runtime::model_settings::ApiProtocol::OllamaChat;
        settings.models[0].agent_reasoning_effort=None;
        settings.models[0].capabilities.native_tools=Some(true);
        let mut second=settings.models[0].clone();second.id="selected-agent".into();second.model_id="selected-local".into();
        settings.models.push(second);
        settings.bindings.teaching=Some("default-model".into());
        std::fs::write(&file,serde_json::to_vec(&settings).unwrap()).unwrap();
        for (name,path,expected) in [("valid",file.clone(),"valid"),("invalid",root.path().join("missing.json"),"invalid")] {
            let probe_root=root.path().join(name);
            std::fs::create_dir_all(&probe_root).unwrap();
            let output=std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact","host::tests::model_settings_explicit_environment_startup_probe","--nocapture"])
                .env("UB_MODEL_SETTINGS_PROBE_ROOT",&probe_root).env("UB_MODEL_SETTINGS_PROBE_EXPECTED",expected)
                .env("UNDERSTAND_BOOK_MODEL_SETTINGS",path).env("UNDERSTAND_BOOK_MODEL_CONFIG_ID","selected-agent")
                .env("OPENCODE_API_KEY","legacy-key").env("OPENCODE_BASE_URL","https://legacy.example/v1")
                .env("FLUID_LLM_MODEL","legacy-model").output().unwrap();
            assert!(output.status.success(),"{}\n{}",String::from_utf8_lossy(&output.stdout),String::from_utf8_lossy(&output.stderr));
            assert_eq!(std::fs::read_to_string(probe_root.join("probe-completed")).unwrap(),"ok");
        }
    }

    #[test]
    fn model_settings_explicit_environment_startup_probe() {
        let Some(root)=std::env::var_os("UB_MODEL_SETTINGS_PROBE_ROOT").map(PathBuf::from) else {return};
        let mut config=ServerHostConfig::desktop(root.join("library"),root.join("dist"));config.desktop_host=false;
        let result=start_server_with_memory_path(config,root.join("memory/memory.json"));
        if std::env::var("UB_MODEL_SETTINGS_PROBE_EXPECTED").unwrap()=="invalid" {
            match result {Err(error)=>assert!(error.contains("UNDERSTAND_BOOK_MODEL_SETTINGS")),Ok(running)=>{running.shutdown();panic!("invalid explicit file used legacy environment")}}
        } else {
            let running=result.unwrap();
            let status=running.model_settings_status();
            assert_eq!(status["source"],"environment");
            assert_eq!(status["settings"]["models"].as_array().unwrap().len(),2);
            assert_eq!(status["settings"]["services"][0]["auth"],"none");
            assert_eq!(status["settings"]["models"][0]["api_protocol"],"ollama_chat");
            assert_eq!(running.review_coordinator.provider_config_snapshot().unwrap().model,"selected-local");
            assert_eq!(running.review_coordinator.provider_for(ModelPurpose::Teaching).unwrap().model,"default-local");
            let updated=running.save_model_settings(serde_json::from_value(status["settings"].clone()).unwrap()).unwrap();
            assert_eq!(updated["settings"]["revision"],8);
            assert_eq!(updated["settings"]["services"][0]["auth"],"none");
            let config=running.review_coordinator.provider_config_snapshot().unwrap();
            assert_eq!(config.options.api_protocol,runtime::model_settings::ApiProtocol::OllamaChat);
            assert!(config.api_key.is_empty());
            let saved=crate::model_settings::read_file(&root.join("memory/model-settings.json")).unwrap().unwrap();
            assert_eq!(saved.models.len(),2);
            assert_eq!(saved.bindings.agent.as_deref(),Some("selected-agent"));
            running.shutdown();
        }
        std::fs::write(root.join("probe-completed"),"ok").unwrap();
    }

    #[test]
    fn model_settings_save_preserves_secrets_freezes_selection_and_routes_purposes() {
        let directory=tempfile::tempdir().unwrap();
        let path=directory.path().join("models.json");
        let store_path=path.clone();
        let state=review_test_state("model-settings");
        let coordinator=ReviewCoordinator::new(state,Some(review_provider("agent-one")),Arc::new(ProviderReviewExecutorFactory));
        *coordinator.model_settings_save.lock().unwrap()=Some(Arc::new(move|settings|crate::model_settings::write_file(&store_path,settings)));
        let frozen=coordinator.provider_config_snapshot().unwrap();
        let mut settings=coordinator.settings_snapshot().unwrap();
        let mut teaching=settings.models[0].clone(); teaching.id="teacher".into(); teaching.model_id="teaching-model".into();
        settings.models.push(teaching);
        settings.bindings.teaching=Some("teacher".into());
        settings.models[0].model_id="agent-two".into();
        settings.services[0].api_key.clear();
        let status=coordinator.save_settings(settings,&Arc::new(AtomicBool::new(false))).unwrap();
        assert_eq!(frozen.model,"agent-one");
        assert_eq!(coordinator.provider_config_snapshot().unwrap().model,"agent-two");
        assert_eq!(coordinator.provider_for(ModelPurpose::Teaching).unwrap().model,"teaching-model");
        assert_eq!(coordinator.provider_for(ModelPurpose::Background).unwrap().model,"agent-two");
        assert!(!status.to_string().contains("test-key"));
        let saved=crate::model_settings::read_file(&path).unwrap().unwrap();
        assert_eq!(saved.services[0].api_key,"test-key");
        assert_eq!(saved.revision,1);
        *coordinator.model_settings_save.lock().unwrap()=Some(Arc::new(|_|Err("disk full".into())));
        let mut failed=saved.clone(); failed.models[0].model_id="uncommitted".into();
        assert!(coordinator.save_settings(failed,&Arc::new(AtomicBool::new(false))).is_err());
        assert_eq!(coordinator.provider_config_snapshot().unwrap().model,"agent-two");
        assert_eq!(crate::model_settings::read_file(&path).unwrap(),Some(saved));
    }

    #[test]
    fn resident_store_open_failure_degrades_to_empty_diagnostic_state() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let blocker = std::env::temp_dir().join(format!(
            "ub-private-storage-blocker-{}-{nonce}",
            std::process::id()
        ));
        std::fs::write(&blocker, "not a directory").unwrap();
        let memory_path = blocker.join("memory.json");

        let store = open_resident_memory_store(&memory_path, "t-storage").unwrap();

        assert!(!store.private_storage_available());
        assert_eq!(store.profile_facts().len(), 0);
        assert_eq!(
            store.private_storage_diagnostic().unwrap().error_code,
            memory::READER_PRIVATE_STORAGE_UNAVAILABLE
        );
        assert!(!memory_path.exists());
        std::fs::remove_file(blocker).unwrap();
    }

    #[test]
    fn local_reader_writer_child() {
        let Some(path) = std::env::var_os("UB_TEST_LOCAL_WRITER_MEMORY") else { return; };
        let error = open_resident_memory_store(Path::new(&path), "child").err().unwrap();
        assert_eq!(error.error_code, "READER_PRIVATE_STORAGE_BUSY");
    }

    #[test]
    fn local_reader_writer_rejects_second_host_and_preserves_notes() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("memory/memory.json");
        let content = |text: &str| memory::NoteContent {
            content: text.into(), title: None, authorship: memory::NoteAuthorship::User,
            context: memory::NoteContext::default(), source_refs: vec![], change_note: None,
            based_on_turn: None, source: None, capture: None,
        };
        let mut first = open_resident_memory_store(&path, "first").unwrap();
        first.create_personal_note(content("first reader note"), "first", "2026-11-16T00:00:00Z").unwrap();
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "host::tests::local_reader_writer_child", "--nocapture"])
            .env("UB_TEST_LOCAL_WRITER_MEMORY", &path).output().unwrap();
        assert!(child.status.success(), "{}\n{}", String::from_utf8_lossy(&child.stdout), String::from_utf8_lossy(&child.stderr));
        let duplicate = start_server_with_memory_path(
            ServerHostConfig::desktop(root.path().join("library"), root.path().join("dist")), path.clone(),
        ).err().expect("A duplicate host must fail before opening session or history storage");
        assert!(duplicate.contains("READER_PRIVATE_STORAGE_BUSY"), "{duplicate}");
        drop(first);
        let mut second = open_resident_memory_store(&path, "second").unwrap();
        second.create_personal_note(content("second reader note"), "second", "2026-11-16T00:01:00Z").unwrap();
        drop(second);
        let reopened = open_resident_memory_store(&path, "reopen").unwrap();
        let texts: std::collections::BTreeSet<_> = reopened.personal_notes(None, None, 100)
            .into_iter().map(|note| note.value.record.content).collect();
        assert_eq!(texts, ["first reader note".to_string(), "second reader note".to_string()].into_iter().collect());
    }

    #[test]
    fn local_reader_writer_lives_through_learning_connection() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("memory.json");
        let first = open_resident_memory_store(&path, "first").unwrap();
        let learning = first.learning_store().unwrap();
        drop(first);
        assert_eq!(open_resident_memory_store(&path, "second").err().unwrap().error_code, "READER_PRIVATE_STORAGE_BUSY");
        drop(learning);
        assert!(open_resident_memory_store(&path, "reopen").is_ok());
    }

    #[test]
    fn read_ledger_worker_flushes_deferred_touches_through_owned_store() {
        let state = review_test_state("read-ledger-worker");
        let book_id = {
            let mut guard = state.lock().unwrap();
            let book_id = guard.workspace.book.base.book_id.clone();
            guard.user.store.enqueue_read(&book_id, "1.1", "t0").unwrap();
            assert_eq!(guard.user.store.pending_read_count(), 1);
            assert!(guard.user.store.read_lids(&book_id).is_empty());
            book_id
        };
        let stop = Arc::new(AtomicBool::new(false));
        let handle = spawn_read_ledger_worker(
            state.clone(),
            stop.clone(),
            Duration::ZERO,
            Duration::from_millis(1),
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            if state.lock().unwrap().user.store.pending_read_count() == 0 {
                break;
            }
            assert!(std::time::Instant::now() < deadline, "worker did not flush");
            thread::sleep(Duration::from_millis(1));
        }
        stop.store(true, Ordering::Release);
        handle.join().unwrap();

        let guard = state.lock().unwrap();
        assert_eq!(guard.user.store.read_lids(&book_id), vec!["1.1"]);
    }

    #[test]
    fn mu2_background_workers_reject_a_replaced_owner() {
        let state = review_test_state("mu2-worker-owner");
        let coordinator = ReviewCoordinator::new(state.clone(), Some(review_provider("fake")), Arc::new(ProviderReviewExecutorFactory));
        let root = tempfile::tempdir().unwrap();
        let paths = crate::user_storage_paths::UserStoragePaths::for_service(root.path(), "B").unwrap();
        let other = crate::user_runtime::UserRuntime::open_private_storage(&paths, Arc::new(())).unwrap();
        state.lock().unwrap().user = other;
        assert_eq!(coordinator.run_one("1").err().unwrap().error_code, "USER_OWNER_MISMATCH");
        assert_eq!(coordinator.run_one_backfill("1").unwrap_err().error_code, "USER_OWNER_MISMATCH");
        state.lock().unwrap().user.store.enqueue_read("B-book", "1.1", "1").unwrap();
        assert_eq!(flush_read_ledger_if_ready(&state, "local", Duration::ZERO).unwrap_err().error_code, "USER_OWNER_MISMATCH");
        assert_eq!(state.lock().unwrap().user.store.pending_read_count(), 1);
        assert!(state.lock().unwrap().user.store.read_lids("B-book").is_empty());
    }

    #[test]
    fn read_ledger_force_flush_ignores_idle_delay_for_orderly_shutdown() {
        let state = review_test_state("read-ledger-shutdown");
        let book_id = {
            let mut guard = state.lock().unwrap();
            let book_id = guard.workspace.book.base.book_id.clone();
            guard.user.store.enqueue_read(&book_id, "1.1", "t0").unwrap();
            book_id
        };

        force_flush_read_ledger(&state);

        let guard = state.lock().unwrap();
        assert_eq!(guard.user.store.pending_read_count(), 0);
        assert_eq!(guard.user.store.read_lids(&book_id), vec!["1.1"]);
    }

    #[test]
    fn running_server_shutdown_flushes_a_still_pending_touch() {
        let root = std::env::temp_dir().join(format!("ub-lx6-host-{}", system_now_millis()));
        let memory_path = root.join("memory/memory.json");
        let running = start_server_with_memory_path(
            ServerHostConfig::desktop(root.join("library"), root.join("dist")),
            memory_path.clone(),
        )
        .unwrap();
        let book_id = {
            let mut state = running.state.lock().unwrap();
            let book_id = state.workspace.book.base.book_id.clone();
            state
                .user.store
                .enqueue_read(&book_id, "1", "lx6-final-touch")
                .unwrap();
            assert_eq!(state.user.store.pending_read_count(), 1);
            book_id
        };
        running.shutdown();
        assert_eq!(
            MemoryStore::open(memory_path).unwrap().read_lids(&book_id),
            vec!["1"]
        );
    }

    #[test]
    fn startup_interrupts_unfinished_teaching_coach_without_repeating_attempt() {
        let root = tempfile::tempdir().unwrap();
        let memory_path = root.path().join("memory/memory.json");
        std::fs::create_dir_all(memory_path.parent().unwrap()).unwrap();
        let memory = MemoryStore::open_private(memory_path.clone()).unwrap();
        {
            let mut learning = memory.learning_store().unwrap();
            learning.ensure_coach_job(&memory::tutor_coach::CoachJobInput {
                job_ref: "coach-interrupted-at-shutdown".into(),
                origin: memory::tutor_coach::CoachJobOrigin::AfterTurn,
                binding: memory::teaching::TeachingBinding {
                    tutor_session_id: "teaching-stage".into(),
                    session_revision: 1,
                    control_revision: 1,
                    source_id: "__desktop_bootstrap__".into(),
                    source_revision: "1".into(),
                    map_revision: None,
                    chat_session_id: "prior-chat".into(),
                    turn_id: "completed-turn".into(),
                },
                source_ref: "completed-turn".into(),
                workspace_goal_revision: None,
                context: json!({"delivered": "A completed teaching reply"}),
            }, "before-restart").unwrap();
            learning.claim_coach_job("coach-interrupted-at-shutdown", "before-restart").unwrap().unwrap();
        }

        for _ in 0..2 {
            let running = start_server_with_memory_path(
                ServerHostConfig::desktop(root.path().join("library"), root.path().join("dist")),
                memory_path.clone(),
            ).unwrap();
            running.shutdown();
            let job = memory.learning_store().unwrap()
                .coach_job("coach-interrupted-at-shutdown").unwrap().unwrap();
            assert_eq!(job.status, memory::tutor_coach::CoachJobStatus::Interrupted);
            assert_eq!(job.attempt, 1);
            assert_eq!(job.attempts.len(), 1);
            assert!(job.guidance.is_none());
        }
    }

    #[test]
    fn jl7_startup_preserves_unreadable_old_history_and_creates_new_log() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "ub-agent-history-startup-failure-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let memory_path = root.join("memory.json");
        let history_path = root.join("agent-history.json");
        let source = b"{malformed-agent-history";
        std::fs::write(&history_path, source).unwrap();

        let result = start_server_with_memory_path(
            ServerHostConfig {
                desktop_host: true,
                reader_only: false,
                book_dir: None,
                library_root: Some(root.join("library")),
                addr: "127.0.0.1:0".into(),
                web_dist: root.join("web-dist"),
                bundled_voice_runtime: None,
                voice_model_dir: None,
                voice_model_default_dir: None,
            },
            memory_path,
        );
        let running = result.unwrap();
        {
            let state = running.state.lock().unwrap();
            assert!(state.user.session_store.is_some());
            assert_eq!(state.user.agent_history.sessions.len(), 1);
        }
        running.shutdown();
        assert_eq!(std::fs::read(&history_path).unwrap(), source);
        assert!(!history_path.with_extension("replace.tmp").exists());
        assert!(!history_path.with_extension("replace.bak").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    fn review_test_state(name: &str) -> Arc<Mutex<AppState>> {
        review_test_state_with(name, 2, 1)
    }

    fn review_test_state_with(
        name: &str,
        session_count: usize,
        turns_per_session: u64,
    ) -> Arc<Mutex<AppState>> {
        let (dir, book, _) = bootstrap_book(None).unwrap();
        let reader = Reader::new(&book, DEFAULT_RADIUS);
        let memory_path = std::env::temp_dir().join(format!("ub-review-host-{name}.json"));
        let _ = std::fs::remove_file(&memory_path);
        let mut store = MemoryStore::open(memory_path).unwrap();
        let cursors: Vec<_> = (0..session_count)
            .map(|index| ReviewSessionCursor {
                turns: Vec::new(),
                learning_workspace_id: None,
                session_id: format!("review-session-{index}"),
                book_id: book.base.book_id.clone(),
                latest_user_turn_ordinal: turns_per_session,
            })
            .collect();
        store.reconcile_review_jobs(&cursors, "0").unwrap();
        let sessions = (0..session_count)
            .map(|index| AgentChatSession {
                follow_up_origin: None,
                learning_workspace_id: None,
                id: format!("review-session-{index}"),
                book_id: book.base.book_id.clone(),
                title: "review".into(),
                created_at: "0".into(),
                updated_at: "0".into(),
                turns: (1..=turns_per_session)
                    .map(|ordinal| AgentChatTurn { music_question: None,
                        board_follow_up: None,
                        board_delivery: None,
                        board_delivery_error: None,
                        video_question: None,
                        domain: Default::default(),
                        admission_input: None,
                        published_book_ref: None,
                        teaching_ref: None,
                        goal_ref: None,
                        presentation_follow_up: None,
                        turn_id: format!("turn-review-{index}-{ordinal}"),
                        user_turn_ordinal: ordinal,
                        user: format!("I prefer worked examples {ordinal}"),
                        status: AgentAssistantStatus::Failed,
                        run_summary: None,
                        outcome: None,
                        error: Some(AgentTurnError {
                            error_code: "PROVIDER_ERROR".into(),
                            category: "provider".into(),
                            message: "earlier main-agent failure".into(),
                        }),
                        question_anchor_lid: None,
                        question_quote: None,
                        source_bindings: Vec::new(),
                        delivery_diagnostics: None,
                    })
                    .collect(),
                messages: new_session(),
                goals: vec![],
                compaction_checkpoint: None,
            })
            .collect();
        Arc::new(Mutex::new(AppState {
            services: crate::service_state::ServiceState { provider_binding: None, stage_processes: Default::default(),
                desktop_host: false,
                reader_only: false,
                library_root: None,
                adapter: Box::new(UnconfiguredAdapter),
            },
            user: crate::user_runtime::UserRuntime::local(
                store,
                None,
                AgentHistory {
                    active_by_book: BTreeMap::from([(
                        "__desktop_bootstrap__".into(),
                        "review-session-0".into(),
                    )]),
                    sessions,
                    pending_memory_ops: BTreeMap::new(),
                    pending_governance_mutations: BTreeMap::new(),
                    pending_confirmations: BTreeMap::new(),
                },
                None,
            ),

            mcp_artifact_read_port: None,

            visitor_sessions: VisitorSessions::default(),

        workspace: crate::reader_workspace::ReaderWorkspace::local(PathBuf::from(dir), book.into(), reader, new_session(), None),
}))
    }

    #[test]
    fn profile_review_input_reads_original_event_times_evidence_and_only_its_scope() {
        let state = review_test_state_with("profile-revision-context", 1, 2);
        let mut state = state.lock().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let paths = crate::session_store::SessionPaths::from_history(&dir.path().join("history.json"));
        let session = state.user.agent_history.sessions[0].clone();
        let mut log = crate::session_log::SessionLog::open(paths.session(&session.id)).unwrap();
        for mut event in crate::session_event::tests::sample_events(&session) {
            event.at = match &event.body {
                crate::session_event::EventBody::TurnAccepted(_) if event.turn_id.as_deref() == Some("turn-review-0-1") => "1",
                crate::session_event::EventBody::TurnAccepted(_) => "2",
                _ => "999",
            }.into();
            log.append(event).unwrap();
        }
        let (sessions, history) = crate::session_store::SessionStore::open(paths).unwrap();
        state.user.session_store = Some(sessions);
        state.user.agent_history = history;
        let fact = CreateProfileFact {
            scope: ProfileScope::Book { book_id: session.book_id.clone() },
            applicability: Applicability::Any,
            payload: ProfilePayload::ExplanationPreference(PreferenceClaim { key: "style".into(), value: "examples".into() }),
            source: FactSource::UserStated,
            evidence: vec![EvidenceRef::Turn { session_id: session.id.clone(), turn_id: "turn-review-0-1".into() }],
            confidence: None, sensitivity: Sensitivity::Normal, valid_until: None,
        };
        // Simulate a pre-field document; original event time must be recovered.
        let old = state.user.store.create_profile_fact(fact.clone(), "legacy-unknown").unwrap();
        let mut foreign = fact;
        foreign.scope = ProfileScope::Workspace { learning_workspace_id: "other-workspace".into(), book_id: session.book_id.clone() };
        state.user.store.create_profile_fact(foreign, "legacy-unknown").unwrap();
        let explicit = state.user.store.apply_memory_op(memory::MemoryOp::Remember {
            operation_id: "remember-language".into(), book_id: session.book_id.clone(),
            evidence_text: "我长期偏好中文讲解。".into(),
            fact: memory::ExplicitProfileFact {
                scope: ProfileScope::Global, applicability: Applicability::Any,
                payload: ProfilePayload::ExplanationPreference(PreferenceClaim { key: "language".into(), value: "Chinese".into() }),
                sensitivity: Sensitivity::Normal, valid_until: None, sensitive_plaintext_acknowledged: false,
            },
        }, "3").unwrap();
        let memory::MemoryOpOutcome::Remembered { fact: explicit, .. } = explicit else { panic!() };
        let job = state.user.store.review_state().review_jobs[0].clone();
        let input = copy_review_input(&state, &job).unwrap();
        assert_eq!(input.turns.iter().map(|turn| turn.observed_at_ms).collect::<Vec<_>>(), vec![Some(1_000), Some(2_000)]);
        assert_eq!(input.existing_facts.len(), 2);
        assert_eq!(input.existing_facts.iter().find(|fact| fact.fact_id == old.fact_id).unwrap().observed_at_ms, Some(1_000));
        assert_eq!(input.existing_fact_evidence[&old.fact_id], vec!["I prefer worked examples 1"]);
        assert_eq!(input.existing_fact_evidence[&explicit.fact_id], vec!["我长期偏好中文讲解。"]);
        assert!(state.user.store.profile_facts().iter().find(|fact| fact.fact_id == old.fact_id).unwrap().observed_at_ms.is_none(), "copying input is read-only");
    }

    fn translation_host_state(name: &str) -> Arc<Mutex<AppState>> {
        let dir = std::env::temp_dir().join(format!("ub-translation-host-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("pdf_selection_map")).unwrap();
        std::fs::write(dir.join("pdf_selection_map").join("manifest.json"), "{}").unwrap();
        let source = "X".repeat(100);
        let mut base = base_schema::sample_base();
        base.book_id = format!("translation-{name}");
        let book =
            Book::new(base, &source).with_book_structure(Some(read_tools::BookStructureSidecar {
                header: read_tools::ProfileArtifactHeader {
                    book_id: format!("translation-{name}"),
                    book_version: "v1".into(),
                    profile_id: "paper".into(),
                    profile_version: "v1".into(),
                    core_schema_version: "v1".into(),
                    generated_at: "test".into(),
                },
                spine: vec![],
                throughlines: vec![],
                key_stops: vec![],
            }));
        let reader = Reader::new(&book, DEFAULT_RADIUS);
        let store = MemoryStore::open(dir.join("memory.json")).unwrap();
        Arc::new(Mutex::new(AppState {
            services: crate::service_state::ServiceState { provider_binding: None, stage_processes: Default::default(),
                desktop_host: false,
                reader_only: false,
                library_root: None,
                adapter: Box::new(UnconfiguredAdapter),
            },
            user: crate::user_runtime::UserRuntime::local(
                store,
                None,
                AgentHistory::default(),
                None,
            ),

            mcp_artifact_read_port: None,

            visitor_sessions: VisitorSessions::default(),

        workspace: crate::reader_workspace::ReaderWorkspace::local(dir, book.into(), reader, new_session(), None),
}))
    }

    fn translation_request_body() -> &'static str {
        r#"{"status":"resolved","raw_quote":"X","resolved_quote":"X","ranges":[{"lid":"1.1","range":{"start":0,"end":1}}]}"#
    }

    #[derive(Default)]
    struct TranslationExecutionState {
        entered: bool,
        release: bool,
        timeout: Option<Duration>,
    }

    struct TranslationExecutionControl {
        state: Mutex<TranslationExecutionState>,
        changed: Condvar,
    }

    struct BlockingSelectionTranslationExecutor {
        control: Arc<TranslationExecutionControl>,
    }

    impl SelectionTranslationExecutor for BlockingSelectionTranslationExecutor {
        fn execute(
            &self,
            _provider: ProviderConfig,
            _work: SelectionTranslationWork,
            timeout: Duration,
        ) -> Result<SelectionTranslationResponse, read_tools::ToolError> {
            let mut state = self.control.state.lock().unwrap();
            state.entered = true;
            state.timeout = Some(timeout);
            self.control.changed.notify_all();
            while !state.release {
                state = self.control.changed.wait(state).unwrap();
            }
            Ok(SelectionTranslationResponse {
                translation_markdown: "译文".into(),
                target_locale: "zh-CN".into(),
            })
        }
    }

    struct FailingSelectionTranslationExecutor;

    impl SelectionTranslationExecutor for FailingSelectionTranslationExecutor {
        fn execute(
            &self,
            _provider: ProviderConfig,
            _work: SelectionTranslationWork,
            _timeout: Duration,
        ) -> Result<SelectionTranslationResponse, read_tools::ToolError> {
            Err(read_tools::ToolError {
                error_code: "TRANSLATION_PROVIDER_FAILED".into(),
                category: "provider".into(),
                message: "provider failed".into(),
            })
        }
    }

    #[test]
    fn selection_translation_executes_after_releasing_app_state_lock() {
        let state = translation_host_state("lock-release");
        let control = Arc::new(TranslationExecutionControl {
            state: Mutex::new(TranslationExecutionState::default()),
            changed: Condvar::new(),
        });
        let executor = BlockingSelectionTranslationExecutor {
            control: Arc::clone(&control),
        };
        let request_state = Arc::clone(&state);
        let running = thread::spawn(move || {
            route_selection_translation_request(
                &request_state,
                Some(review_provider("translation-model")),
                translation_request_body(),
                &executor,
            )
        });
        {
            let mut execution = control.state.lock().unwrap();
            while !execution.entered {
                execution = control.changed.wait(execution).unwrap();
            }
        }

        {
            let mut guard = match state.try_lock() {
                Ok(guard) => guard,
                Err(_) => panic!("AppState lock remained held during translation Provider call"),
            };
            let reader = route(
                &mut guard,
                Req {
                    method: "POST",
                    url: "/reader/state",
                    body: "",
                    now: "translation-lock-test",
                },
            );
            assert_eq!(reader.status, 200, "{}", reader.body);
        }

        {
            let mut execution = control.state.lock().unwrap();
            assert_eq!(execution.timeout, Some(Duration::from_secs(60)));
            execution.release = true;
            control.changed.notify_all();
        }
        let reply = running.join().unwrap();
        assert_eq!(reply.status, 200, "{}", reply.body);
        assert!(reply.body.contains("\"translation_markdown\":\"译文\""));
    }

    #[test]
    fn selection_translation_endpoint_classifies_method_request_provider_and_capability_errors() {
        let state = translation_host_state("errors");
        let provider = Some(review_provider("translation-model"));

        let method = selection_translation_method_not_allowed();
        assert_eq!(method.status, 405);
        assert!(method.body.contains("METHOD_NOT_ALLOWED"));

        let invalid = route_selection_translation_request(
            &state,
            provider.clone(),
            r#"{"status":"unresolved"}"#,
            &FailingSelectionTranslationExecutor,
        );
        assert_eq!(invalid.status, 400, "{}", invalid.body);
        assert!(invalid.body.contains("INVALID_TRANSLATION_REQUEST"));

        let unconfigured = route_selection_translation_request(
            &state,
            None,
            translation_request_body(),
            &FailingSelectionTranslationExecutor,
        );
        assert_eq!(unconfigured.status, 502, "{}", unconfigured.body);
        assert!(unconfigured
            .body
            .contains("TRANSLATION_PROVIDER_UNCONFIGURED"));

        let provider_failure = route_selection_translation_request(
            &state,
            provider,
            translation_request_body(),
            &FailingSelectionTranslationExecutor,
        );
        assert_eq!(provider_failure.status, 502, "{}", provider_failure.body);
        assert!(provider_failure
            .body
            .contains("TRANSLATION_PROVIDER_FAILED"));

        let missing_map_state = translation_host_state("missing-map");
        let map_dir = missing_map_state.lock().unwrap().workspace.book_dir.clone();
        std::fs::remove_file(map_dir.join("pdf_selection_map").join("manifest.json")).unwrap();
        let unavailable = route_selection_translation_request(
            &missing_map_state,
            Some(review_provider("translation-model")),
            translation_request_body(),
            &FailingSelectionTranslationExecutor,
        );
        assert_eq!(unavailable.status, 404, "{}", unavailable.body);
        assert!(unavailable.body.contains("PDF_SELECTION_MAP_NOT_FOUND"));
    }

    #[test]
    fn paper_localization_provider_does_not_hold_reader_lock() {
        struct Probe(Arc<Mutex<AppState>>, Arc<AtomicBool>);
        impl ModelAdapter for Probe {
            fn complete(
                &self,
                _: runtime::CompletionRequest,
            ) -> Result<runtime::ParsedResponse, AdapterError> {
                unreachable!()
            }
            fn chat(
                &self,
                _: &runtime::AgentRequestPlan,
            ) -> Result<runtime::AssistantTurn, AdapterError> {
                unreachable!()
            }
            fn complete_structured(
                &self,
                _: runtime::CompletionRequest,
            ) -> Result<serde_json::Value, AdapterError> {
                assert!(
                    self.0.try_lock().is_ok(),
                    "localization must release Reader state before calling Provider"
                );
                self.1.store(true, Ordering::SeqCst);
                Ok(serde_json::json!({}))
            }
        }
        let mut fixture = crate::tests::state_named("paper-localization-lock");
        crate::tests::attach_paper_profile(&mut fixture);
        crate::tests::write_pdf_runtime_artifacts(&mut fixture);
        fixture.workspace.book = Book::load(fixture.workspace.book_dir.to_str().unwrap()).unwrap().into();
        fixture.workspace.session_path = None;
        let state = Arc::new(Mutex::new(fixture));
        let called = Arc::new(AtomicBool::new(false));
        let response =
            route_paper_localization_request(&state, &Probe(state.clone(), called.clone()));
        assert_eq!(response.status, 200);
        assert!(called.load(Ordering::SeqCst));
    }

    #[test]
    fn desktop_host_uses_browser_safe_available_loopback_port() {
        let config = ServerHostConfig {
            desktop_host: true,
            reader_only: false,
            book_dir: Some(PathBuf::from("book")),
            library_root: None,
            addr: "127.0.0.1:0".into(),
            web_dist: PathBuf::from("dist"),
            bundled_voice_runtime: None,
            voice_model_dir: None,
            voice_model_default_dir: None,
        };
        let first = bind_host_http(&config.addr, config.desktop_host).unwrap();
        let second = bind_host_http(&config.addr, config.desktop_host).unwrap();
        let first_addr = first.server_addr().to_ip().unwrap();
        let second_addr = second.server_addr().to_ip().unwrap();
        assert!(first_addr.ip().is_loopback());
        assert!(
            first_addr.port() >= 49152,
            "browser-safe dynamic range: {first_addr}"
        );
        assert!(second_addr.port() >= 49152);
        assert_ne!(first_addr, second_addr);
    }

    #[test]
    fn api_prefix_is_stripped_before_routing() {
        assert_eq!(
            normalize_api_url("/api/book/text?lid=1.1"),
            "/book/text?lid=1.1"
        );
        assert_eq!(
            normalize_api_url("/book/text?lid=1.1"),
            "/book/text?lid=1.1"
        );
    }

    #[test]
    fn api_paths_are_not_static_fallback_candidates() {
        assert!(is_api_url("/api/book/manifest"));
        assert!(is_api_url("/api/books/book/publications/pub/assets/image.png"));
        assert!(is_api_url("/api/profile/manifest"));
        assert!(is_api_url("/api/model-settings"));
        assert!(is_api_url("/api/model-settings/test"));
        assert!(is_api_url("/api/model-settings/magpie"));
        assert!(is_api_url("/model-settings"));
        assert!(is_api_url("/build_intent/status"));
        assert!(is_api_url("/api/build_intent/artifacts"));
        assert!(is_api_url("/build_workbench/job.status"));
        assert!(!is_api_url("/assets/index.js"));
    }

    #[test]
    fn static_path_rejects_traversal() {
        assert!(static_path(Path::new("dist"), "/assets/app.js").is_some());
        assert!(static_path(Path::new("dist"), "/../Cargo.toml").is_none());
        assert!(static_path(Path::new("dist"), "/a\\b").is_none());
    }

    #[test]
    fn review_executor_releases_app_state_serializes_runs_and_uses_hot_config() {
        let state = review_test_state("lock-and-hot-config");
        let control = Arc::new(ExecutorControl {
            state: Mutex::new(ExecutorControlState::default()),
            changed: Condvar::new(),
        });
        let coordinator = Arc::new(ReviewCoordinator::new(
            state.clone(),
            Some(review_provider("model-a")),
            Arc::new(ControlledFactory {
                control: control.clone(),
            }),
        ));

        let first = {
            let coordinator = coordinator.clone();
            thread::spawn(move || coordinator.run_one("t1"))
        };
        {
            let mut observed = control.state.lock().unwrap();
            while observed.entered < 1 {
                observed = control.changed.wait(observed).unwrap();
            }
        }

        let local_reply = {
            let mut state = state.lock().unwrap();
            route(
                &mut state,
                Req {
                    method: "POST",
                    url: "/reader/state",
                    body: "",
                    now: "t1",
                },
            )
        };
        assert_eq!(local_reply.status, 200);

        // A foreground write during the model wait must survive the later review commit.
        state.lock().unwrap().user.store.mark_read("foreground-book", "1.1", "t1").unwrap();
        coordinator.set_provider_config(review_provider("model-b"));
        let (ready_tx, ready_rx) = mpsc::channel();
        let second = {
            let coordinator = coordinator.clone();
            thread::spawn(move || {
                ready_tx.send(()).unwrap();
                coordinator.run_one("t2")
            })
        };
        ready_rx.recv().unwrap();
        assert_eq!(control.state.lock().unwrap().entered, 1);

        {
            let mut observed = control.state.lock().unwrap();
            observed.release = true;
            control.changed.notify_all();
        }
        let first = first.join().unwrap().unwrap().unwrap();
        let second = second.join().unwrap().unwrap().unwrap();
        assert_ne!(first.job_id, second.job_id);
        assert_eq!(first.output.fact_candidates.len(), 1);
        assert_eq!(second.output.fact_candidates.len(), 1);

        let observed = control.state.lock().unwrap();
        assert_eq!(observed.entered, 2);
        assert_eq!(observed.max_active, 1);
        assert_eq!(observed.models, vec!["model-a", "model-b"]);
        drop(observed);
        let state = state.lock().unwrap();
        assert_eq!(state.user.store.read_lids("foreground-book"), vec!["1.1"]);
        assert!(state
            .user.store
            .review_state()
            .review_jobs
            .iter()
            .all(|job| job.status == ReviewJobStatus::Completed));
        assert_eq!(state.user.store.review_state().reviewed_through.len(), 2);
        assert!(state.user.store.review_state().last_error.is_none());
        assert_eq!(state.user.store.profile_facts().len(), 2);
    }

    #[test]
    fn tc6_historical_backfill_copies_only_authored_supplement() {
        let state=review_test_state_with("tc6-backfill",1,1);
        let mut state=state.lock().unwrap();
        let book_id=state.workspace.book.base.book_id.clone();
        let job=state.user.store.start_historical_backfill_job(HistoricalBackfillRange {
            turn_book_ids: Default::default(),
            learning_workspace_id: None,
            goal_revisions: Vec::new(),
            session_id:"review-session-0".into(),book_id,from_turn_exclusive:0,to_turn_inclusive:1,
        },"start").unwrap();
        for supplement in ["","Across books I prefer concise explanations."] {
            let turn=&mut state.user.agent_history.sessions[0].turns[0];
            turn.user="选择：请用例子解释".into();
            turn.domain.interaction=Some(serde_json::from_value(serde_json::json!({
                "action":{"origin":"ui_choice","teaching_choice":{"delivery_ref":"delivery","option_id":"example"},"move_kind":"explain"},
                "user_supplement":supplement,"accepted_request":"请用例子解释","source_bindings":[],
                "answer_ref":null,"answer_text":"助手的说明","source_excerpt":null,"target":null,
                "expected_chat_head":null,"presentation_follow_up":null})).unwrap());
            let input=copy_historical_backfill_input(&state,&job).unwrap();
            assert_eq!(input.turn.user,supplement);
            assert!(input.turn.input_action.is_some());
            assert!(input.review_input().is_ok());
        }
    }

    #[test]
    fn historical_backfill_executor_processes_one_frozen_turn_per_run_as_pending() {
        let state = review_test_state_with("historical-backfill-turns", 1, 2);
        let job_id = {
            let mut state = state.lock().unwrap();
            let book_id = state.workspace.book.base.book_id.clone();
            state
                .user.store
                .start_historical_backfill_job(
                    HistoricalBackfillRange {
                        turn_book_ids: Default::default(),
                        learning_workspace_id: None,
                        goal_revisions: Vec::new(),
                        session_id: "review-session-0".into(),
                        book_id,
                        from_turn_exclusive: 0,
                        to_turn_inclusive: 2,
                    },
                    "start",
                )
                .unwrap()
                .job_id
        };
        let control = Arc::new(ExecutorControl {
            state: Mutex::new(ExecutorControlState {
                release: true,
                ..Default::default()
            }),
            changed: Condvar::new(),
        });
        let coordinator = ReviewCoordinator::new(
            state.clone(),
            Some(review_provider("backfill-model")),
            Arc::new(ControlledFactory { control }),
        );

        let first = coordinator.run_one_backfill("10").unwrap().unwrap();
        assert_eq!(first.job_id, job_id);
        assert_eq!(first.turn_ordinal, 1);
        assert_eq!(first.output.fact_candidates.len(), 1);
        {
            let state = state.lock().unwrap();
            let job = &state.user.store.historical_backfill_jobs()[0];
            assert_eq!(job.status, HistoricalBackfillJobStatus::Running);
            assert_eq!(job.processed_through, 1);
            assert_eq!(state.user.store.profile_facts().len(), 1);
            assert_eq!(state.user.store.profile_facts()[0].status, FactStatus::Pending);
            assert_eq!(
                state.user.store.profile_facts()[0].capture,
                ProfileFactCapture::HistoricalBackfill
            );
            assert_eq!(
                state.user.store.profile_facts()[0].source,
                FactSource::UserStated
            );
        }

        let second = coordinator.run_one_backfill("20").unwrap().unwrap();
        assert_eq!(second.turn_ordinal, 2);
        let state = state.lock().unwrap();
        let job = &state.user.store.historical_backfill_jobs()[0];
        assert_eq!(job.status, HistoricalBackfillJobStatus::Completed);
        assert_eq!(job.processed_through, 2);
        assert_eq!(state.user.store.profile_facts().len(), 2);
        assert!(state
            .user.store
            .profile_facts()
            .iter()
            .all(|fact| fact.status == FactStatus::Pending));
    }

    #[test]
    fn cancelling_during_backfill_model_call_discards_that_turn_without_holding_app_state() {
        let state = review_test_state_with("historical-backfill-cancel", 1, 1);
        let job_id = {
            let mut state = state.lock().unwrap();
            let book_id = state.workspace.book.base.book_id.clone();
            state
                .user.store
                .start_historical_backfill_job(
                    HistoricalBackfillRange {
                        turn_book_ids: Default::default(),
                        learning_workspace_id: None,
                        goal_revisions: Vec::new(),
                        session_id: "review-session-0".into(),
                        book_id,
                        from_turn_exclusive: 0,
                        to_turn_inclusive: 1,
                    },
                    "start",
                )
                .unwrap()
                .job_id
        };
        let control = Arc::new(ExecutorControl {
            state: Mutex::new(ExecutorControlState::default()),
            changed: Condvar::new(),
        });
        let coordinator = Arc::new(ReviewCoordinator::new(
            state.clone(),
            Some(review_provider("backfill-model")),
            Arc::new(ControlledFactory {
                control: control.clone(),
            }),
        ));
        let running = {
            let coordinator = coordinator.clone();
            thread::spawn(move || coordinator.run_one_backfill("10"))
        };
        {
            let mut observed = control.state.lock().unwrap();
            while observed.entered == 0 {
                observed = control.changed.wait(observed).unwrap();
            }
        }
        {
            let mut state = state.lock().unwrap();
            state
                .user.store
                .cancel_historical_backfill_job(&job_id, "cancel")
                .unwrap();
        }
        {
            let mut observed = control.state.lock().unwrap();
            observed.release = true;
            control.changed.notify_all();
        }

        assert!(running.join().unwrap().unwrap().is_none());
        let state = state.lock().unwrap();
        assert_eq!(
            state.user.store.historical_backfill_jobs()[0].status,
            HistoricalBackfillJobStatus::Cancelled
        );
        assert_eq!(
            state.user.store.historical_backfill_jobs()[0].processed_through,
            0
        );
        assert!(state.user.store.profile_facts().is_empty());
    }

    #[test]
    fn unconfigured_backfill_provider_becomes_explicit_retryable_status() {
        let state = review_test_state_with("historical-backfill-unconfigured", 1, 1);
        {
            let mut state = state.lock().unwrap();
            let book_id = state.workspace.book.base.book_id.clone();
            state
                .user.store
                .start_historical_backfill_job(
                    HistoricalBackfillRange {
                        turn_book_ids: Default::default(),
                        learning_workspace_id: None,
                        goal_revisions: Vec::new(),
                        session_id: "review-session-0".into(),
                        book_id,
                        from_turn_exclusive: 0,
                        to_turn_inclusive: 1,
                    },
                    "start",
                )
                .unwrap();
        }
        let calls = Arc::new(AtomicUsize::new(0));
        let coordinator = ReviewCoordinator::new(
            state.clone(),
            None,
            Arc::new(ImmediateFactory {
                calls: calls.clone(),
            }),
        );

        assert_eq!(
            coordinator.run_one_backfill("10").unwrap_err().error_code,
            "HISTORICAL_BACKFILL_PROVIDER_UNCONFIGURED"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        let state = state.lock().unwrap();
        let job = &state.user.store.historical_backfill_jobs()[0];
        assert_eq!(job.status, HistoricalBackfillJobStatus::Retryable);
        assert_eq!(job.processed_through, 0);
        assert_eq!(
            job.last_error.as_ref().unwrap().error_code,
            "HISTORICAL_BACKFILL_PROVIDER_UNCONFIGURED"
        );
    }

    #[test]
    fn fake_clock_triggers_idle_review_only_after_sixty_seconds() {
        let state = review_test_state_with("idle-trigger", 1, 1);
        let clock = Arc::new(FakeClock::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let coordinator = ReviewCoordinator::new_with_clock(
            state.clone(),
            Some(review_provider("model-idle")),
            Arc::new(ImmediateFactory {
                calls: calls.clone(),
            }),
            clock.clone(),
        );
        clock.set(100);
        coordinator.note_resident_activity();

        clock.set(60_099);
        assert_eq!(coordinator.scheduler_tick().unwrap(), 0);
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        clock.set(60_100);
        assert_eq!(coordinator.scheduler_tick().unwrap(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let state = state.lock().unwrap();
        assert_eq!(state.user.store.review_state().reviewed_through.len(), 1);
        assert_eq!(
            state.user.store.review_state().reviewed_through["review-session-0"],
            1
        );
    }

    #[test]
    fn fake_clock_forces_review_after_eight_unreviewed_turns() {
        let state = review_test_state_with("turn-threshold", 1, 8);
        let clock = Arc::new(FakeClock::default());
        clock.set(500);
        let calls = Arc::new(AtomicUsize::new(0));
        let coordinator = ReviewCoordinator::new_with_clock(
            state.clone(),
            Some(review_provider("model-threshold")),
            Arc::new(ImmediateFactory {
                calls: calls.clone(),
            }),
            clock,
        );

        coordinator.note_resident_activity();
        assert_eq!(coordinator.scheduler_tick().unwrap(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            state.lock().unwrap().user.store.review_state().reviewed_through["review-session-0"],
            8
        );
    }

    #[test]
    fn retry_backoff_is_durable_and_fake_clock_gated() {
        let state = review_test_state_with("retry-backoff", 1, 1);
        let clock = Arc::new(FakeClock::default());
        let calls = Arc::new(AtomicUsize::new(0));
        let coordinator = ReviewCoordinator::new_with_clock(
            state.clone(),
            Some(review_provider("model-retry")),
            Arc::new(FailingFactory {
                calls: calls.clone(),
            }),
            clock.clone(),
        );
        coordinator.request_startup_run();

        assert_eq!(
            coordinator.scheduler_tick().unwrap_err().error_code,
            "REVIEW_EXECUTOR_FAILED"
        );
        {
            let state = state.lock().unwrap();
            let job = &state.user.store.review_state().review_jobs[0];
            assert_eq!(job.status, ReviewJobStatus::Retryable);
            assert_eq!(job.attempts, 1);
            assert_eq!(job.next_attempt_at.as_deref(), Some("1000"));
            assert_eq!(
                state
                    .user.store
                    .review_state()
                    .last_error
                    .as_ref()
                    .unwrap()
                    .error_code,
                "REVIEW_EXECUTOR_FAILED"
            );
        }

        clock.set(999);
        assert_eq!(coordinator.scheduler_tick().unwrap(), 0);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        clock.set(1_000);
        assert_eq!(
            coordinator.scheduler_tick().unwrap_err().error_code,
            "REVIEW_EXECUTOR_FAILED"
        );
        let state = state.lock().unwrap();
        let job = &state.user.store.review_state().review_jobs[0];
        assert_eq!(job.attempts, 2);
        assert_eq!(job.next_attempt_at.as_deref(), Some("3000"));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn review_retry_deadline_starts_after_slow_provider_failure() {
        struct SlowFailure(Arc<FakeClock>);
        impl ReviewExecutorFactory for SlowFailure {
            fn create(&self, _: &ProviderConfig) -> Box<dyn ReviewExecutor> {
                Box::new(SlowFailure(self.0.clone()))
            }
        }
        impl ReviewExecutor for SlowFailure {
            fn execute(&mut self, _: &ReviewInput) -> Result<ReviewExecutionOutput, AdapterError> {
                self.0.set(180_000);
                Err(AdapterError { message: "provider timed out".into(), spend_stop: None })
            }
        }
        let state = review_test_state_with("retry-finish-clock", 1, 1);
        let clock = Arc::new(FakeClock::default());
        let coordinator = ReviewCoordinator::new_with_clock(
            state.clone(), Some(review_provider("slow-review")),
            Arc::new(SlowFailure(clock.clone())), clock.clone(),
        );
        coordinator.request_startup_run();
        assert!(coordinator.scheduler_tick().is_err());
        {
            let state = state.lock().unwrap();
            let job = &state.user.store.review_state().review_jobs[0];
            assert_eq!(job.updated_at, "180000");
            assert_eq!(job.next_attempt_at.as_deref(), Some("181000"));
            assert_eq!(job.last_error.as_ref().unwrap().occurred_at, "180000");
        }
        clock.set(180_999);
        assert_eq!(coordinator.scheduler_tick().unwrap(), 0);
    }

    #[test]
    fn stopped_review_discards_provider_output_without_committing_or_retrying() {
        struct DeleteDuringReview(Arc<Mutex<AppState>>);
        impl ReviewExecutorFactory for DeleteDuringReview {
            fn create(&self, _: &ProviderConfig) -> Box<dyn ReviewExecutor> {
                Box::new(DeleteDuringReview(self.0.clone()))
            }
        }
        impl ReviewExecutor for DeleteDuringReview {
            fn execute(&mut self, input: &ReviewInput) -> Result<ReviewExecutionOutput, AdapterError> {
                let mut state = self.0.lock().unwrap();
                state.user.agent_history.sessions.retain(|session| session.id != input.session_id);
                state.user.store.cancel_session_review_jobs(&input.session_id, ReviewErrorState {
                    error_code: "REVIEW_SOURCE_DELETED".into(), message: "chat deleted".into(), occurred_at: "2".into(),
                }, "2").unwrap();
                Ok(ReviewExecutionOutput { fact_candidates: vec![], intent_observations: vec![] })
            }
        }
        let state = review_test_state_with("review-deleted-inflight", 1, 1);
        let coordinator = ReviewCoordinator::new_with_clock(
            state.clone(), Some(review_provider("review-delete")),
            Arc::new(DeleteDuringReview(state.clone())), Arc::new(FakeClock::default()),
        );
        assert!(coordinator.run_one("1").unwrap().is_none());
        assert!(coordinator.run_one("3").unwrap().is_none());
        let state = state.lock().unwrap();
        let job = &state.user.store.review_state().review_jobs[0];
        assert_eq!(job.status, ReviewJobStatus::Cancelled);
        assert_eq!(job.attempts, 1);
        assert!(state.user.store.review_state().reviewed_through.is_empty());
    }

    #[test]
    fn permanent_review_input_errors_stop_before_model_calls() {
        for reason in ["missing", "mismatch", "gap"] {
            let state = review_test_state_with(&format!("review-permanent-{reason}"), 1, 2);
            {
                let mut state = state.lock().unwrap();
                match reason {
                    "missing" => state.user.agent_history.sessions.clear(),
                    "mismatch" => state.user.agent_history.sessions[0].book_id = "different-book".into(),
                    "gap" => { state.user.agent_history.sessions[0].turns.pop(); },
                    _ => unreachable!(),
                }
            }
            let calls = Arc::new(AtomicUsize::new(0));
            let coordinator = ReviewCoordinator::new_with_clock(
                state.clone(), Some(review_provider("review-invalid-source")),
                Arc::new(ImmediateFactory { calls: calls.clone() }), Arc::new(FakeClock::default()),
            );
            assert!(coordinator.run_one("1").is_err());
            assert!(coordinator.run_one("2").unwrap().is_none());
            assert_eq!(calls.load(Ordering::SeqCst), 0);
            let state = state.lock().unwrap();
            let job = &state.user.store.review_state().review_jobs[0];
            assert_eq!(job.status, if reason == "missing" { ReviewJobStatus::Cancelled } else { ReviewJobStatus::Failed });
            assert_eq!(job.attempts, 1);
        }
    }

    #[test]
    fn startup_resume_replays_interrupted_job_once_without_duplicate_fact() {
        let name = "startup-crash-recovery";
        let memory_path = std::env::temp_dir().join(format!("ub-review-host-{name}.json"));
        let state = review_test_state_with(name, 1, 1);
        {
            let mut state = state.lock().unwrap();
            let job_id = state.user.store.review_state().review_jobs[0].job_id.clone();
            state.user.store.claim_review_job(&job_id, "10").unwrap();
            state.user.store = MemoryStore::open(&memory_path).unwrap();
            let cursors = crate::agent_history_review_cursors(&state.user.agent_history);
            state.user.store.resume_review_jobs(&cursors, "20").unwrap();
            assert_eq!(
                state.user.store.review_state().review_jobs[0].status,
                ReviewJobStatus::Queued
            );
        }
        let control = Arc::new(ExecutorControl {
            state: Mutex::new(ExecutorControlState {
                release: true,
                ..Default::default()
            }),
            changed: Condvar::new(),
        });
        let clock = Arc::new(FakeClock::default());
        clock.set(20);
        let coordinator = ReviewCoordinator::new_with_clock(
            state.clone(),
            Some(review_provider("model-resume")),
            Arc::new(ControlledFactory { control }),
            clock,
        );
        coordinator.request_startup_run();

        assert_eq!(coordinator.scheduler_tick().unwrap(), 1);
        coordinator.request_startup_run();
        assert_eq!(coordinator.scheduler_tick().unwrap(), 0);

        let state = state.lock().unwrap();
        let job = &state.user.store.review_state().review_jobs[0];
        assert_eq!(job.status, ReviewJobStatus::Completed);
        assert_eq!(job.attempts, 2);
        assert_eq!(
            state.user.store.review_state().reviewed_through["review-session-0"],
            1
        );
        assert_eq!(state.user.store.profile_facts().len(), 1);
        let reopened = MemoryStore::open(memory_path).unwrap();
        assert_eq!(reopened.profile_facts().len(), 1);
        assert_eq!(
            reopened.review_state().reviewed_through["review-session-0"],
            1
        );
    }

    #[test]
    fn fake_boundary_timeout_projects_stale_pending_context_and_visible_error() {
        let state = review_test_state_with("boundary-timeout", 1, 1);
        let control = Arc::new(ExecutorControl {
            state: Mutex::new(ExecutorControlState::default()),
            changed: Condvar::new(),
        });
        let clock = Arc::new(FakeClock::default());
        clock.set(42);
        let coordinator = Arc::new(ReviewCoordinator::new_with_clock(
            state.clone(),
            Some(review_provider("model-boundary")),
            Arc::new(ControlledFactory {
                control: control.clone(),
            }),
            clock,
        ));
        let waiter = EnteredTimeoutWaiter {
            control: control.clone(),
        };

        let status = coordinator
            .drain_boundary_with_waiter(Duration::from_secs(10), &waiter)
            .unwrap();
        assert_eq!(status, ReviewDrainStatus::TimedOut);
        {
            let mut state = state.lock().unwrap();
            let book_id = state.workspace.book.base.book_id.clone();
            let request = crate::profile_snapshot_request(
                &state,
                &state.workspace.book,
                &book_id,
                crate::current_content_profile(&state.workspace.book),
                "42",
            );
            let snapshot = state.user.store.project_reader_profile_snapshot(&request);
            assert_eq!(snapshot.profile_status, ProfileStatus::Stale);
            assert_eq!(snapshot.pending_context.len(), 1);
            assert_eq!(snapshot.pending_context[0].turn_id, "turn-review-0-1");
            let reply = route(
                &mut state,
                Req {
                    method: "GET",
                    url: "/profile/memory",
                    body: "",
                    now: "42",
                },
            );
            assert_eq!(reply.status, 200);
            let view: serde_json::Value = serde_json::from_str(&reply.body).unwrap();
            assert_eq!(view["status"]["profile_status"], "stale");
            assert_eq!(view["status"]["pending_review_jobs"], 1);
            assert_eq!(
                view["status"]["review_error"]["error_code"],
                "REVIEW_DRAIN_TIMEOUT"
            );
            assert_eq!(
                view["snapshot"]["pending_context"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
            let lid = state.workspace.reader.viewport().anchor_lid;
            let body = serde_json::json!({ "lid": lid }).to_string();
            let navigation = route(
                &mut state,
                Req {
                    method: "POST",
                    url: "/reader/goto",
                    body: &body,
                    now: "42",
                },
            );
            assert_eq!(navigation.status, 200, "{}", navigation.body);
        }

        {
            let mut control_state = control.state.lock().unwrap();
            control_state.release = true;
            control.changed.notify_all();
        }
        assert!(coordinator.run_one("43").unwrap().is_none());
        let state = state.lock().unwrap();
        assert!(state.user.store.review_state().last_error.is_none());
        assert_eq!(
            state.user.store.review_state().review_jobs[0].status,
            ReviewJobStatus::Completed
        );
        let request = crate::profile_snapshot_request(
            &state,
                &state.workspace.book,
            &state.workspace.book.base.book_id,
            crate::current_content_profile(&state.workspace.book),
            "43",
        );
        assert_eq!(request.profile_status, ProfileStatus::Current);
        assert!(request.pending_context.is_empty());
    }

    #[test]
    fn boundary_reconciles_cross_file_history_gap_before_draining() {
        let state = review_test_state_with("boundary-history-gap", 1, 1);
        {
            let mut state = state.lock().unwrap();
            let empty_path = std::env::temp_dir().join("ub-review-host-boundary-gap-empty.json");
            let _ = std::fs::remove_file(&empty_path);
            state.user.store = MemoryStore::open(empty_path).unwrap();
            assert!(state.user.store.review_state().review_jobs.is_empty());
        }
        let clock = Arc::new(FakeClock::default());
        clock.set(77);
        let calls = Arc::new(AtomicUsize::new(0));
        let coordinator = Arc::new(ReviewCoordinator::new_with_clock(
            state.clone(),
            Some(review_provider("model-boundary-gap")),
            Arc::new(ImmediateFactory {
                calls: calls.clone(),
            }),
            clock,
        ));

        let status = coordinator
            .drain_boundary_with_waiter(Duration::from_secs(10), &CompletingWaiter)
            .unwrap();

        assert_eq!(status, ReviewDrainStatus::Drained);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let state = state.lock().unwrap();
        assert_eq!(state.user.store.review_state().review_jobs.len(), 1);
        assert_eq!(
            state.user.store.review_state().review_jobs[0].status,
            ReviewJobStatus::Completed
        );
        assert_eq!(
            state.user.store.review_state().reviewed_through["review-session-0"],
            1
        );
    }

    #[test]
    fn review_boundary_detection_covers_resident_context_switches() {
        for path in [
            "/agent/new",
            "/agent/history/select",
            "/book/open",
            "/book/create",
            "/build_workbench/input.import",
        ] {
            assert!(is_review_boundary("POST", path), "missing {path}");
        }
        assert!(!is_review_boundary("GET", "/book/open"));
        assert!(!is_review_boundary("POST", "/reader/state"));
        assert!(is_resident_turn_request("POST", "/agent/chat"));
        assert!(!is_resident_turn_request("POST", "/book/query"));
    }
}

#[cfg(test)]
#[path = "agent_run_tests.rs"]
mod agent_run_tests;
