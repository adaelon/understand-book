//! Durable admission metadata; business input and output remain in private History.
pub use reader_service::run_input::{ProviderBinding, FrozenTurn, normalize};
use crate::*;
#[path="personal_admission.rs"]
mod personal;
use crate::{
    agent_run::{FinishedRun, NetworkUserPort, PreparedAgentChat},
    authorization::{missing, Authorization, AuthorizedContext},
    control_store::ControlStore,
    published_library::PublishedBookRef,
    user_registry::UserHandle,
    workspace_registry::WorkspaceStamp,
};
use runtime::run_context::CancellationToken;
use runtime::model_settings::{ModelSettings, ModelPurpose};
use rusqlite::{params, OptionalExtension};
use std::sync::{Arc, Mutex};

fn fault(code: &str, category: &str) -> ToolError {
    user_storage_paths::error(code, category, "Run request could not be completed")
}
fn storage() -> ToolError {
    fault("ADMISSION_STORAGE_FAILED", "unavailable")
}
fn closed() -> ToolError {
    fault("REQUEST_KEY_CLOSED", "conflict")
}
fn preparing() -> ToolError {
    fault("ADMISSION_PREPARING", "conflict")
}
fn busy() -> ToolError {
    fault("CHAT_BUSY", "conflict")
}
fn invalid() -> ToolError {
    fault("RUN_INPUT_INVALID", "validation")
}

#[derive(Clone)]
struct RunProvider {
    binding: ProviderBinding,
    config: Option<ProviderConfig>,
    teaching_binding: ProviderBinding,
    make_teaching: Arc<dyn Fn() -> Box<dyn ModelAdapter + Send> + Send + Sync>,
    make: Arc<dyn Fn() -> Box<dyn ModelAdapter + Send> + Send + Sync>,
    make_task: Arc<dyn Fn() -> Box<dyn ModelAdapter + Send> + Send + Sync>,
    make_review: Arc<dyn Fn() -> Box<dyn ModelAdapter + Send> + Send + Sync>,
}

fn prepare_frozen(frozen: &FrozenTurn, access: &Authorization) -> Result<PreparedAgentChat, ToolError> {
        if frozen.version != 1 {
            return Err(fault("RUN_INPUT_INCOMPATIBLE", "conflict"));
        }
        let publication = frozen.publication.as_ref().map(|reference|access.library.lock().unwrap().load(&frozen.owner,reference)).transpose()?;
        Ok(PreparedAgentChat {
            response_language: runtime::response_language::ResponseLanguage::from_request(&frozen.normalized)?,
            exam_calendar: frozen.exam_sprint.as_ref().map(|sprint| sprint.calendar(
                crate::multi_user_host::now(), frozen.learning_workspace_goal.as_ref().map_or(0, |goal| goal.revision),
            )).transpose()?,
            accepted_workspace_goal: None,
            scope: run_scope::RunScope {
                board_context: frozen.board_context.clone(),
                learning_workspace_id: frozen.learning_workspace_id.clone(),
                goal: frozen.learning_workspace_goal.clone(), members: frozen.learning_workspace_members.clone(),
                user_id: frozen.owner.clone(),
                workspace_id: frozen.workspace.clone(),
                workspace_generation: frozen.generation,
                chat_session_id: frozen.chat.clone(),
                turn_id: frozen.turn.clone(),
                confirmation_id: frozen.confirmation.clone(),
                book: publication.as_ref().map(|p|p.book.clone()),
                book_dir: publication.as_ref().map(|p|p.directory().to_path_buf()).unwrap_or_default(),
                publication,
                provider_binding: frozen.provider.profile.clone(),
                reader_input: frozen.reader.clone(),
                question_quote: frozen.quote.clone(),
                music_question: frozen.music_question.clone(),
                presentation_follow_up: frozen.presentation.clone(),
            },
            tutor: frozen.teaching.context.clone(),
            goal: frozen.goal.clone(),
            turn_ref: frozen.turn_ref(),
            message: frozen.message.clone(),
            agent_message: frozen.agent_message.clone(),
            messages: frozen.messages.clone(),
            now: frozen.now.clone(),
        })
    }

#[derive(Debug, Clone)]
struct Admission {
    owner: String,
    key: String,
    turn: String,
    chat: String,
    workspace: String,
    generation: u64,
    publication: Option<PublishedBookRef>,
    state: String,
    cancel: bool,
    closed: bool,
    unsaved: bool,
}
impl Admission {fn book_id(&self)->&str{self.publication.as_ref().map(|r|r.book_id.as_str()).unwrap_or_default()}}
fn authorize_source(access:&Authorization,owner:&str,reference:Option<&PublishedBookRef>)->Result<(),ToolError>{
    if let Some(reference)=reference {access.library.lock().unwrap().authorize(owner,reference).map_err(|_|missing())?;}Ok(())
}
fn read_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Admission> {
    Ok(Admission {
        owner: r.get(0)?,
        key: r.get(1)?,
        turn: r.get(2)?,
        chat: r.get(3)?,
        workspace: r.get::<_,Option<String>>(4)?.unwrap_or_default(),
        generation: r.get(5)?,
        publication: r.get::<_,Option<String>>(6)?.zip(r.get::<_,Option<String>>(7)?).map(|(book_id,publication_id)|PublishedBookRef{book_id,publication_id}),
        state: r.get(8)?,
        cancel: r.get(9)?,
        closed: r.get(10)?,
        unsaved: r.get(11)?,
    })
}
const COLUMNS: &str = "owner_user_id,client_request_id,turn_id,chat_session_id,workspace_id,workspace_generation,book_id,publication_id,dispatch_state,cancel_requested,key_closed,unsaved";
struct Active {
    cancellation: CancellationToken,
    stream: Arc<agent_stream::RunStream>,
}
struct Unsaved {
    user: UserHandle,
    prepared: PreparedAgentChat,
    finished: FinishedRun,
    stream: Arc<agent_stream::RunStream>,
}
struct State {
    control: ControlStore,
    deleting: BTreeSet<(String, String)>,
    finishing: BTreeSet<(String, String)>,
    active: BTreeMap<(String, String), Active>,
    reserved: BTreeSet<(String, String)>,
    streams: BTreeMap<(String, String), Arc<agent_stream::RunStream>>,
    last_owner: Option<String>,
    unsaved: BTreeMap<(String, String), Unsaved>,
    stopping: bool,
}
pub(crate) struct RunAdmissions {
    state: Mutex<State>,
    provider: Mutex<Option<RunProvider>>,
    model_settings: Mutex<Option<crate::model_settings_api::StoredModelSettings>>,
    model_settings_path: std::path::PathBuf,
    model_settings_source: Mutex<&'static str>,
    pub(crate) observability: Arc<crate::observability::ObservabilityRuntime>,
    pub(crate) boot: String,
    pub(crate) limits: Arc<crate::service_limits::ServiceLimits>,
    #[cfg(test)]
    pub(crate) fail_after: Mutex<Option<&'static str>>,
}
impl RunAdmissions {
    pub(crate) fn with_limits(
        mut control: ControlStore,
        limits: Arc<crate::service_limits::ServiceLimits>,
    ) -> Self {
        // Admission checks the queue and writes its reservation in the same transaction.
        // Reserve the writer before reading so a concurrent accounting commit cannot invalidate that snapshot.
        control.connection.set_transaction_behavior(rusqlite::TransactionBehavior::Immediate);
        let model_settings_path=control.writer.root().join("model-settings.json");
        Self {
            limits,
            model_settings_path,
            model_settings_source: Mutex::new("environment"),
            model_settings: Mutex::new(None),
            state: Mutex::new(State {
                control,
                deleting: BTreeSet::new(),
                finishing: BTreeSet::new(),
                active: BTreeMap::new(),
                reserved: BTreeSet::new(),
                streams: BTreeMap::new(),
                last_owner: None,
                unsaved: BTreeMap::new(),
                stopping: false,
            }),
            provider: Mutex::new(None),
            observability: crate::observability::ObservabilityRuntime::disabled(None),
            boot: format!("boot-{}", uuid::Uuid::now_v7()),
            #[cfg(test)]
            fail_after: Mutex::new(None),
        }
    }
    fn make_provider(&self, config: ProviderConfig, task_config: ProviderConfig, review_config: ProviderConfig,
        teaching_config: ProviderConfig) -> Result<RunProvider,ToolError> {
        let url = url::Url::parse(&config.base_url).map_err(|_| invalid())?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err(invalid());
        }
        let profile = ProviderRegistry::adapter_from_config(config.clone()).model_runtime_profile();
        let binding = ProviderBinding {
            configuration: config.options.binding.clone(),
            api_protocol: config.options.api_protocol,
            mode: config.mode.as_str().into(),
            endpoint: config.base_url.clone(),
            model: config.model.clone(),
            profile,
        };
        let teaching_binding = ProviderBinding {
            configuration: teaching_config.options.binding.clone(), api_protocol: teaching_config.options.api_protocol,
            mode: teaching_config.mode.as_str().into(), endpoint: teaching_config.base_url.clone(),
            model: teaching_config.model.clone(), profile: ProviderRegistry::adapter_from_config(teaching_config.clone()).model_runtime_profile(),
        };
        let timeouts = runtime::ProviderRequestTimeouts {
            request: std::time::Duration::from_secs(self.limits.model_request_timeout_seconds),
            connect: std::time::Duration::from_secs(self.limits.model_connect_timeout_seconds),
        };
        let review_timeouts = runtime::ProviderRequestTimeouts {
            request: std::time::Duration::from_secs(self.limits.background_model_request_timeout_seconds),
            ..timeouts
        };
        let task_timeouts = runtime::ProviderRequestTimeouts {
            request: crate::SELECTION_TRANSLATION_TIMEOUT,
            ..timeouts
        };
        Ok(RunProvider {
            config: Some(config.clone()), binding, teaching_binding,
            make_teaching: Arc::new(move || ProviderRegistry::adapter_from_config_with_timeouts(teaching_config.clone(),review_timeouts)),
            make: Arc::new(move || ProviderRegistry::adapter_from_config_with_timeouts(config.clone(), timeouts)),
            make_task: Arc::new(move || ProviderRegistry::adapter_from_config_with_timeouts(
                task_config.clone(), task_timeouts,
            )),
            make_review: Arc::new(move || ProviderRegistry::adapter_from_config_with_timeouts(
                review_config.clone(), review_timeouts,
            )),
        })
    }
    pub(crate) fn configure(&self, config: ProviderConfig) -> Result<(),ToolError> {
        let provider=self.make_provider(config.clone(),config.clone(),config.clone(),config)?;
        *self.provider.lock().unwrap()=Some(provider);
        Ok(())
    }
    pub(crate) fn task_adapter(&self) -> Result<Box<dyn ModelAdapter + Send>, ToolError> {
        let make = self.provider.lock().unwrap().as_ref()
            .map(|provider| provider.make_task.clone())
            .ok_or_else(|| fault("TRANSLATION_PROVIDER_UNCONFIGURED", "provider"))?;
        Ok(make())
    }
    pub(crate) fn operational_health(&self, spend: &crate::model_spend_store::ModelSpendStore, now: i64) -> Value {
        let binding = self.provider.lock().unwrap().as_ref()
            .map(|p| (p.binding.endpoint.clone(), p.binding.model.clone()));
        spend.operational_health(binding.as_ref().map(|(p,m)|(p.as_str(),m.as_str())), now)
    }
    pub(crate) fn review_adapter(&self) -> Result<Box<dyn ModelAdapter + Send>, ToolError> {
        let make = self.provider.lock().unwrap().as_ref()
            .map(|provider| provider.make_review.clone())
            .ok_or_else(|| fault("REVIEW_PROVIDER_UNCONFIGURED", "provider"))?;
        Ok(make())
    }
    pub(crate) fn coach_provider_binding(&self) -> Result<Value, ToolError> {
        self.provider.lock().unwrap().as_ref().map(|p|json!(p.teaching_binding))
            .ok_or_else(||fault("TUTOR_COACH_PROVIDER_UNCONFIGURED","provider"))
    }
    pub(crate) fn teaching_adapter(&self) -> Result<Box<dyn ModelAdapter + Send>,ToolError> {
        let make=self.provider.lock().unwrap().as_ref().map(|provider|provider.make_teaching.clone())
            .ok_or_else(||fault("TUTOR_COACH_PROVIDER_UNCONFIGURED","provider"))?;
        Ok(make())
    }

    fn provider_from_settings(&self, settings: &ModelSettings) -> Result<RunProvider,ToolError> {
        let resolve=|purpose|settings.resolve(purpose).map_err(crate::model_settings_api::invalid);
        self.make_provider(resolve(ModelPurpose::Agent)?,resolve(ModelPurpose::Background)?,
            resolve(ModelPurpose::Background)?,resolve(ModelPurpose::Teaching)?)
    }

    pub(crate) fn configure_model_catalog(&self, settings:ModelSettings) -> Result<(),ToolError> {
        let provider=self.provider_from_settings(&settings)?;
        *self.model_settings.lock().unwrap()=Some(crate::model_settings_api::StoredModelSettings {settings,history:vec![]});
        *self.model_settings_source.lock().unwrap()="environment";
        *self.provider.lock().unwrap()=Some(provider);
        Ok(())
    }

    pub(crate) fn load_model_settings(&self) -> Result<bool,ToolError> {
        let Some(stored)=crate::model_settings_api::StoredModelSettings::load(&self.model_settings_path)? else {return Ok(false)};
        let provider=self.provider_from_settings(&stored.settings)?;
        *self.model_settings.lock().unwrap()=Some(stored);
        *self.model_settings_source.lock().unwrap()="settings";
        *self.provider.lock().unwrap()=Some(provider);
        Ok(true)
    }

    pub(crate) fn model_settings_status(&self) -> Value {
        let stored=self.model_settings.lock().unwrap();
        if let Some(stored)=stored.as_ref() {return reader_service::model_settings::status(Some(&stored.settings),*self.model_settings_source.lock().unwrap())}
        let legacy=self.provider.lock().unwrap().as_ref().and_then(|p|p.config.as_ref()).map(ModelSettings::from_resolved);
        reader_service::model_settings::status(legacy.as_ref(),"environment")
    }

    pub(crate) fn save_model_settings(&self, input:ModelSettings, _spend:&crate::model_spend_store::ModelSpendStore) -> Result<Value,ToolError> {
        let mut stored=self.model_settings.lock().unwrap();
        let legacy=self.provider.lock().unwrap().as_ref().and_then(|p|p.config.as_ref()).map(ModelSettings::from_resolved);
        let old=stored.as_ref().map(|s|&s.settings).or(legacy.as_ref());
        let settings=input.prepare_update(old).map_err(crate::model_settings_api::invalid)?;
        let provider=self.provider_from_settings(&settings)?;
        let mut history=stored.as_ref().map(|s|s.history.clone()).unwrap_or_default();
        if let Some(old)=old {history.push(old.clone())}
        let candidate=crate::model_settings_api::StoredModelSettings {settings,history};
        candidate.save(&self.model_settings_path)?;
        let status=reader_service::model_settings::status(Some(&candidate.settings),"settings");
        *stored=Some(candidate);
        *self.model_settings_source.lock().unwrap()="settings";
        *self.provider.lock().unwrap()=Some(provider);
        Ok(status)
    }

    fn provider_for_binding(&self,binding:&ProviderBinding) -> Result<Option<RunProvider>,ToolError> {
        if let Some(provider)=self.provider.lock().unwrap().as_ref().filter(|p|&p.binding==binding).cloned() {return Ok(Some(provider))}
        let stored=self.model_settings.lock().unwrap();
        let Some(stored)=stored.as_ref() else {return Ok(None)};
        for settings in std::iter::once(&stored.settings).chain(stored.history.iter().rev()) {
            let ids:Vec<&str>=if let Some(id)=binding.configuration.as_ref() {
                if id.revision!=settings.revision {continue}
                vec![id.model_config_id.as_str()]
            } else {settings.models.iter().map(|m|m.id.as_str()).collect()};
            for id in ids {
                let Ok(mut config)=settings.resolve_model(id) else {continue};
                if binding.configuration.is_none() {config.options=Default::default()}
                let provider=self.make_provider(config.clone(),config.clone(),config.clone(),config)?;
                if &provider.binding==binding {return Ok(Some(provider))}
            }
        }
        Ok(None)
    }

    pub(crate) fn teaching_adapter_for_binding(&self, binding:Option<&Value>) -> Result<Box<dyn ModelAdapter + Send>,ToolError> {
        if let Some(value)=binding.filter(|value|!value.is_null()) {
            let binding:ProviderBinding=serde_json::from_value(value.clone()).map_err(|_|invalid())?;
            return self.provider_for_binding(&binding)?.map(|provider|(provider.make)())
                .ok_or_else(||fault("PROVIDER_BINDING_UNAVAILABLE","provider"));
        }
        self.teaching_adapter()
    }

    pub(crate) fn test_model_settings(&self,id:&str,input:Option<ModelSettings>,spend:Arc<crate::model_spend_store::ModelSpendStore>) -> Result<Value,ToolError> {
        let current=self.model_settings.lock().unwrap().as_ref().map(|s|s.settings.clone())
            .or_else(||self.provider.lock().unwrap().as_ref().and_then(|p|p.config.as_ref()).map(ModelSettings::from_resolved));
        let settings=reader_service::model_settings::prepare_test_settings(current,input).map_err(crate::model_settings_api::invalid)?;
        crate::model_settings_api::test_model(&settings,id,spend)
    }

    #[cfg(test)]
    pub(crate) fn configure_fake(
        &self,
        make: impl Fn() -> Box<dyn ModelAdapter + Send> + Send + Sync + 'static,
    ) {
        let profile = make().model_runtime_profile();
        let make = Arc::new(make);
        *self.provider.lock().unwrap() = Some(RunProvider {
            config: None,
            teaching_binding: ProviderBinding {
                configuration: None, api_protocol: Default::default(), mode: "fixture".into(),
                endpoint: "fixture".into(), model: "fixture".into(), profile: profile.clone(),
            },
            make_teaching: make.clone(),
            binding: ProviderBinding {
                configuration: None, api_protocol: Default::default(),
                mode: "fixture".into(),
                endpoint: "fixture".into(),
                model: "fixture".into(),
                profile,
            },
            make: make.clone(),
            make_task: make.clone(),
            make_review: make,
        });
    }
    fn point(&self, _point: &'static str) -> Result<(), ToolError> {
        // The MU10 subprocess harness kills the test Host here, with all real
        // file/SQLite commits and locks still live. Never compiled into a server.
        #[cfg(test)]
        if std::env::var("MU10_KILL_POINT").as_deref() == Ok(_point) {
            crate::tests::mu10_tests::kill_barrier();
        }
        #[cfg(test)]
        if *self.fail_after.lock().unwrap() == Some(_point) {
            return Err(fault("INJECTED_CRASH", "unavailable"));
        }
        Ok(())
    }
    fn by_key(&self, owner: &str, key: &str) -> Result<Option<Admission>, ToolError> {
        self.state.lock().unwrap().control.connection.query_row(&format!("SELECT {COLUMNS} FROM run_admissions WHERE owner_user_id=? AND client_request_id=?"),params![owner,key], read_row).optional().map_err(|_| storage())
    }
    fn by_turn(&self, owner: &str, turn: &str) -> Result<Admission, ToolError> {
        self.state
            .lock()
            .unwrap()
            .control
            .connection
            .query_row(
                &format!(
                    "SELECT {COLUMNS} FROM run_admissions WHERE owner_user_id=? AND turn_id=?"
                ),
                params![owner, turn],
                read_row,
            )
            .optional()
            .map_err(|_| storage())?
            .ok_or_else(missing)
    }
    fn rows(&self) -> Result<Vec<Admission>, ToolError> {
        let state = self.state.lock().unwrap();
        let mut q = state.control.connection.prepare(&format!("SELECT {COLUMNS} FROM run_admissions WHERE dispatch_state IN ('preparing','queued','claimed') ORDER BY rowid")).map_err(|_| storage())?;
        let rows = q.query_map([], read_row).map_err(|_| storage())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|_| storage())
    }
    fn update(&self, row: &Admission, stage: &str, key_closed: bool) -> Result<(), ToolError> {
        let mut state = self.state.lock().unwrap();
        #[cfg(test)]
        let _timing = crate::tests::mu10_tests::measure("control_commit");
        state.control.connection.execute("UPDATE run_admissions SET dispatch_state=?,key_closed=MAX(key_closed,?),unsaved=0 WHERE owner_user_id=? AND turn_id=?",params![stage,key_closed,row.owner,row.turn]).map_err(|_| storage())?;
        if matches!(stage, "settled" | "admission_failed") {
            state.streams.remove(&(row.owner.clone(), row.turn.clone()));
        }
        Ok(())
    }
    fn mark_unsaved(&self, row: &Admission) {
        // Even if this metadata write fails, the nonterminal row still owns its chat/workspace.
        let state = self.state.lock().unwrap();
        if let Some(stream) = state.streams.get(&(row.owner.clone(), row.turn.clone())) {
            if stream.snapshot().persistence_state == "pending" {
                stream.finish(None, Some(json!({"error_code":"TURN_UNSAVED"})));
            }
        }
        let _ = state.control.connection.execute(
            "UPDATE run_admissions SET unsaved=1 WHERE owner_user_id=? AND turn_id=?",
            params![row.owner, row.turn],
        );
        if let Err(error) = crate::operations::write_turn(&state.control.connection, &row.owner,
            &row.turn, "unsaved", "save", Some("TURN_UNSAVED"), multi_user_host::now()) {
            eprintln!("operations outcome write failed: {}", error.error_code);
        }
    }
    fn repeat(
        &self,
        access: &Authorization,
        context: &AuthorizedContext,
        row: &Admission,
        normalized: &Value,
    ) -> Result<Value, ToolError> {
        if row.closed {
            return Err(closed());
        }
        authorize_source(access, &row.owner, row.publication.as_ref())
            .map_err(|_| missing())?;
        let user = context.user.lock().unwrap();
        let saved = frozen_input(&user, row)?.ok_or_else(|| if row.state == "preparing" { preparing() } else { closed() })?;
        if &saved.normalized != normalized {
            // A reconnected Reader can replay its page request from a new attachment
            // after the page turn itself has become the chat head.
            if !saved.normalized["presentation_source_turn_id"].is_string() {
                return Err(fault("REQUEST_KEY_CONFLICT", "conflict"));
            }
            let mut replay = normalized.clone();
            for stamp in ["generation", "expected_revision", "attachment_id", "expected_chat_head"] {
                replay[stamp] = saved.normalized[stamp].clone();
            }
            if replay != saved.normalized {
                return Err(fault("REQUEST_KEY_CONFLICT", "conflict"));
            }
        }
        if row.state == "preparing" { return Err(preparing()); }
        Ok(descriptor(row))
    }
    pub(crate) fn admit(
        &self,
        access: &Arc<Authorization>,
        context: &AuthorizedContext,
        workspace: &str,
        input: &Value,
        now: &str,
    ) -> Result<Value, ToolError> {
        if input["scope"]=="personal" {return self.admit_personal(access,context,input,now);}
        let key = input["client_request_id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .ok_or_else(invalid)?;
        let normalized = normalize(workspace, input)?;
        let retry_id = input["retry_of"].as_str().filter(|_| input["entry_action"] == "explain_back");
        if let Some(row) = self.by_key(context.user_id(), key)?
            .filter(|r| retry_id.is_none() && (!r.closed || r.state != "admission_failed"))
        {
            return self.repeat(access, context, &row, &normalized);
        }
        let mut user = context.user.lock().unwrap();
        // Another admission can have finished while this request waited for the private authority.
        #[cfg(test)]
        let _timing = crate::tests::mu10_tests::measure("user_lock");
        let existing = self.by_key(context.user_id(), key)?;
        let interrupted_start = if let Some(retry_id) = retry_id {
            let row = existing.ok_or_else(missing)?;
            if row.turn != retry_id || row.workspace != workspace || row.closed { return Err(closed()); }
            authorize_source(access, &row.owner, row.publication.as_ref())?;
            let saved = frozen_input(&user, &row)?.ok_or_else(missing)?;
            let turn = find_turn(&user, &row).ok_or_else(missing)?;
            if interaction_input::explanation::retry_replay(turn, &normalized, &saved.normalized)? {
                return Ok(descriptor(&row));
            }
            if row.unsaved || !matches!(row.state.as_str(), "settled" | "admission_failed") { return Err(busy()); }
            None
        } else if let Some(row) = existing {
            // A branch already owns its first request key in session.created. Recovery can
            // close its preparing row before turn.accepted exists. Only that still-empty
            // child may finish the original admission, retaining its original turn ID.
            let unsent_branch = row.closed && row.state == "admission_failed" && !row.cancel
                && input["session_id"] == row.chat && user.agent_history.sessions.iter().any(|s|
                    s.id == row.chat && s.turns.is_empty()
                        && s.follow_up_origin.as_ref().is_some_and(|o| o.client_request_id == key));
            if !unsent_branch {
                drop(user);
                return self.repeat(access, context, &row, &normalized);
            }
            Some(row.turn)
        } else { None };
        let provider = self.provider.lock().unwrap().clone()
            .ok_or_else(|| fault("PROVIDER_NOT_CONFIGURED", "unavailable"))?;
        let mut registry = access.workspaces.lock().unwrap();
        let scene = registry.scene(
            context.user_id(),
            workspace,
            &user,
            &access.library,
        )?;
        let mut scene = scene.lock().unwrap();
        registry.refresh_learning_scope(context.user_id(), &mut scene.workspace, true)?;
        if let Some((id, goal)) = scene.workspace.learning_workspace_id.as_deref().zip(scene.workspace.learning_goal.as_ref()) {
            user.learning_store_for_workspace(Some(id))?.sync_workspace_goal(goal.revision, now)?;
        }
        let stamp: WorkspaceStamp = serde_json::from_value(input.clone()).map_err(|_| invalid())?;
        scene.check(&stamp)?;
        if input.get("published_book_ref").is_some_and(|v| {
            !v.is_null() && v != &json!(scene.workspace.publication.as_ref().unwrap().reference)
        }) {
            return Err(fault("PUBLICATION_BINDING_MISMATCH", "conflict"));
        }
        let chat = input["session_id"].as_str().ok_or_else(invalid)?;
        if scene.workspace.selected_chat.as_deref() != Some(chat) {
            return Err(fault("CHAT_SELECTION_CHANGED", "conflict"));
        }
        let session = user
            .agent_history
            .sessions
            .iter()
            .find(|s| s.id == chat && s.matches_scope(scene.workspace.learning_workspace_id.as_deref(), &scene.workspace.book.base.book_id))
            .ok_or_else(missing)?;
        let head = session.turns.last().map(|t| t.turn_id.clone());
        if input.get("expected_chat_head").is_some() && input["expected_chat_head"] != json!(head) {
            return Err(fault("CHAT_HEAD_CHANGED", "conflict"));
        }
        if session
            .turns
            .iter()
            .any(|t| t.status == AgentAssistantStatus::PendingAssistant)
        {
            return Err(busy());
        }
        let ordinal = session
            .turns
            .last()
            .map_or(0, |t| t.user_turn_ordinal)
            .checked_add(1)
            .ok_or_else(invalid)?;
        // A failed preparation may keep a closed admission without appending a History turn.
        // Allocate here so a new request at that same chat ordinal cannot collide with its tombstone.
        let resume_first_question = interrupted_start.is_some();
        let turn = interrupted_start.or_else(|| retry_id.map(str::to_owned)).unwrap_or_else(|| format!("turn_{}", uuid::Uuid::now_v7()));
        let validated = match validate_agent_input(&mut user, &scene.workspace, &input.to_string()) {
            Ok(value) => value,
            Err(reply) if reply.status == 200 => return serde_json::from_str(&reply.body).map_err(|_|invalid()),
            Err(reply) => return Err(reply_error(reply)),
        };
        if validated.interaction.is_some() && input.get("expected_chat_head").is_none() {
            return Err(fault("CHAT_HEAD_CHANGED", "conflict"));
        }
        let row = Admission {
            owner: context.user_id().into(),
            key: key.into(),
            turn,
            chat: chat.into(),
            workspace: workspace.into(),
            generation: scene.workspace.generation,
            publication: Some(scene
                .workspace
                .publication
                .as_ref()
                .unwrap()
                .reference
                .clone()),
            state: "preparing".into(),
            cancel: false,
            closed: false,
            unsaved: false,
        };
        {
            let mut state = self.state.lock().unwrap();
            if state.stopping {
                return Err(fault("SERVICE_STOPPING", "unavailable"));
            }
            if state
                .deleting
                .contains(&(row.owner.clone(), row.chat.clone()))
            {
                return Err(busy());
            }
            #[cfg(test)]
            let _timing = crate::tests::mu10_tests::measure("control_commit");
            let tx = state
                .control
                .connection
                .transaction()
                .map_err(|_| storage())?;
            let occupied:bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM run_admissions WHERE owner_user_id=? AND (chat_session_id=? OR workspace_id=?) AND dispatch_state IN ('preparing','queued','claimed'))",params![row.owner,row.chat,row.workspace],|r|r.get(0)).map_err(|_|storage())?;
            if occupied {
                return Err(busy());
            }
            let (total, own):(u64,u64) = tx.query_row("SELECT count(*),COALESCE(sum(owner_user_id=?),0) FROM run_admissions WHERE dispatch_state IN ('preparing','queued','claimed')",[&row.owner],|r|Ok((r.get(0)?,r.get(1)?))).map_err(|_|storage())?;
            if total >= self.limits.queued_runs as u64 || own >= self.limits.user_queued_runs as u64
            {
                return Err(fault("RUN_QUEUE_FULL", "rate_limit"));
            }
            let publication = row.publication.as_ref().expect("workspace has a publication");
            if retry_id.is_some() {
                let changed = tx.execute("UPDATE run_admissions SET dispatch_state='preparing',cancel_requested=0
                    WHERE owner_user_id=? AND turn_id=? AND dispatch_state IN ('settled','admission_failed') AND key_closed=0 AND unsaved=0",
                    params![row.owner, row.turn]).map_err(|_| storage())?;
                if changed != 1 { return Err(busy()); }
            } else if resume_first_question {
                let reopened = tx.execute(
                    "UPDATE run_admissions SET workspace_id=?,workspace_generation=?,book_id=?,publication_id=?,
                     dispatch_state='preparing',key_closed=0 WHERE owner_user_id=? AND turn_id=? AND
                     dispatch_state='admission_failed' AND key_closed=1 AND attempt=0 AND cancel_requested=0",
                    params![row.workspace,row.generation,publication.book_id,publication.publication_id,row.owner,row.turn]
                ).map_err(|_|storage())?;
                if reopened != 1 { return Err(closed()); }
            } else {
                tx.execute("INSERT INTO run_admissions(owner_user_id,client_request_id,turn_id,chat_session_id,workspace_id,workspace_generation,book_id,publication_id,dispatch_state) VALUES(?,?,?,?,?,?,?,?,'preparing')",params![row.owner,row.key,row.turn,row.chat,row.workspace,row.generation,publication.book_id,publication.publication_id]).map_err(|_|storage())?;
            }
            tx.commit().map_err(|_| storage())?;
        }
        self.point("preparing")?;
        let result: Result<(), ToolError> = (|| {
            if retry_id.is_some() {
                interaction_input::explanation::reopen(&mut user, input, now)?;
                return self.complete_preparation(&mut user, &row, access);
            }
            let ValidatedAgentInput {
                first_follow_up: _,
                personal_notes,
                board_context,
                music_question,
                video_question,
                interaction,
                request,
                message,
                display_user,
                question_anchor_lid,
                question_quote,
                presentation_follow_up,
                mut agent_message,
                presentation_context,
            } = validated;
            let mut session = user.agent_history.sessions.iter().find(|s| s.id == chat)
                .ok_or_else(missing)?.clone();
            let related_goal = interaction_input::related_goal(&user, Some(chat), interaction.as_ref());
            let source_id = request["presentation_source_turn_id"].as_str();
            let source_goal = presentation_phase::source_goal(&mut session, source_id)?;
            let wants_page = presentation_requested(&request)?;
            let turn_ref = append_pending_agent_turn(
                &mut session,
                display_user,
                question_anchor_lid,
                question_quote.clone(),
                presentation_follow_up.clone(),
                request["teaching_ref"].as_str().map(str::to_owned),
                source_goal.as_deref().or(related_goal.as_deref()).or_else(|| request["goal_id"].as_str()),
                request["goal_action"].as_str(),
                row.publication.clone(),
                Some(&row.turn),
                wants_page,
                now,
            )?;
            let domain = &mut session.turns.last_mut().unwrap().domain;
            domain.presentation_requested = wants_page;
            domain.presentation_source_turn_id = source_id.map(str::to_owned);
            session.turns.last_mut().unwrap().domain.choice_event = interaction_input::choice_event(&user, interaction.as_ref(), &turn_ref, now)?;
            session.turns.last_mut().unwrap().domain.interaction = interaction;
            session.turns.last_mut().unwrap().domain.teach_back_attempts = interaction_input::explanation::attempt(input)?.into_iter().collect();
            if input["entry_action"] == "explain_back" {
                session.turns.last_mut().unwrap().domain.teach_back_history_len = Some(session.messages.len());
            }
            session.turns.last_mut().unwrap().board_follow_up = board_context.as_ref().map(|context| context.follow_up.clone());
            session.turns.last_mut().unwrap().domain.board_context = board_context.clone();
            session.turns.last_mut().unwrap().domain.personal_notes = personal_notes;
            let private = PrivateBookContext {
                learning_workspace_id: scene.workspace.learning_workspace_id.as_deref(),
                user: &user,
                book: &scene.workspace.book,
                book_dir: &scene.workspace.book_dir,
                messages: &session.messages,
                selected_chat: Some(chat),
            };
            let interaction = session.turns.last().unwrap().domain.interaction.as_ref();
            let teaching = if interaction.is_some() && !request["course_context"].is_object() {
                // Save acceptance before first-question preparation can create a session.
                teaching::FrozenTeachingPreparation { learning_workspace_id:scene.workspace.learning_workspace_id.clone(), context:None, events:vec![] }
            } else {
                // A course action is bound to the validated lesson and help available
                // at submission. Recovery must replay that snapshot after a restart.
                teaching::freeze_prepare(&private, &turn_ref, &request, interaction, now)?
            };
            if let Some(text) = presentation_context {
                agent_message.push_str(&text);
            }
            let goal = session
                .turns
                .last()
                .and_then(|t| t.goal_ref.as_ref())
                .and_then(|r| session.goals.iter().find(|g| g.id == r.id))
                .cloned();
            let frozen = FrozenTurn {
                board_context,
                exam_sprint: scene.workspace.learning_workspace_id.as_ref().map(|id|
                    crate::exam_sprints::settings(&self.state.lock().unwrap().control.connection,&row.owner,id)
                ).transpose()?.flatten(),
                version: 1,
                learning_workspace_id: scene.workspace.learning_workspace_id.clone(),
                learning_workspace_goal: scene.workspace.learning_goal.clone(),
                learning_workspace_members: scene.workspace.learning_members.clone(),
                owner: row.owner.clone(),
                workspace: row.workspace.clone(),
                generation: row.generation,
                effect_revision: scene.revision,
                chat: row.chat.clone(),
                turn: row.turn.clone(),
                ordinal,
                head,
                publication: row.publication.clone(),
                normalized,
                music_question: music_question.clone(),
                reader: {
                    let mut reader = runtime::run_context::ReaderInputSnapshot::capture(&scene.workspace.book, &scene.workspace.reader, &message);
                    reader.video_question = video_question.clone();
                    Some(reader)
                },
                confirmation: user.agent_history.confirmation_id(chat).map(str::to_owned),
                provider: provider.binding,
                teaching_provider: Some(provider.teaching_binding),
                message,
                agent_message,
                messages: session.messages.clone(),
                quote: question_quote,
                presentation: presentation_follow_up,
                teaching,
                goal,
                now: now.into(),
                preparation_complete: false,
            };
            session.turns.last_mut().unwrap().video_question = video_question.clone();
            session.turns.last_mut().unwrap().music_question = music_question;
            session.turns.last_mut().unwrap().domain.scene = Some(session_event::ReadingScene::capture(&scene.workspace));
            session.turns.last_mut().unwrap().admission_input = Some(frozen);
            if user.session_store.is_some() {
                let user = &mut *user;
                user.session_store.as_mut().unwrap().accept(&mut user.agent_history, session, now)?;
            } else {
                let mut candidate = user.agent_history.clone();
                *candidate.sessions.iter_mut().find(|s| s.id == chat).unwrap() = session;
                save_agent_history_path(&user.history_path, &candidate)?;
                user.agent_history = candidate;
            }
            if let Some(question) = &video_question {
                scene.workspace.video_drafts.retain(|_, d| d.context.draft_id != question.draft_id);
                // The accepted log already owns the binding. An older checkpoint is
                // reconciled against that log if this cleanup cannot be committed.
                if let Err(error) = registry.persist_video_draft_handoff(context.user_id(), &scene) {
                    eprintln!("video draft handoff checkpoint: {}", error.message);
                }
            }
            self.point("pending")?;
            self.complete_preparation(&mut user, &row, access)?;
            Ok(())
        })();
        drop(scene);
        drop(registry);
        match result {
            Ok(()) => Ok(descriptor(&self.by_turn(&row.owner, &row.turn)?)),
            Err(e) if e.error_code == "INJECTED_CRASH" => Err(e),
            Err(e) => {
                if user.session_store.is_some() {
                    let user = &mut *user;
                    if user.session_store.as_mut().unwrap().settle(&mut user.agent_history, &row.chat).is_err() {
                        self.mark_unsaved(&row);
                        return Err(storage());
                    }
                }
                let has_input = frozen_input(&user, &row)?.is_some();
                if find_turn(&user, &row).is_some() {
                    if self
                        .end_pending(&mut user, &row, &e.error_code, false)
                        .is_err()
                    {
                        self.mark_unsaved(&row);
                        return Err(storage());
                    }
                }
                self.update(&row, "admission_failed", !has_input)?;
                if let Err(error) = crate::operations::write_turn(&self.state.lock().unwrap().control.connection,
                    &row.owner, &row.turn, "failed", "admission", Some(&e.error_code), multi_user_host::now()) {
                    eprintln!("operations preparation write failed: {}", error.error_code);
                }
                Err(e)
            }
        }
    }
    fn complete_preparation(
        &self,
        user: &mut user_runtime::UserRuntime,
        row: &Admission,
        access: &Authorization,
    ) -> Result<(), ToolError> {
        let mut frozen = frozen_input(user, row)?
            .ok_or_else(|| fault("RUN_INPUT_MISSING", "conflict"))?;
        if frozen.version != 1 {
            return Err(fault("RUN_INPUT_INCOMPATIBLE", "conflict"));
        }
        if row.publication.is_some() {
        if let Some(event) = find_turn(user, row).and_then(|t| t.domain.choice_event.as_ref()) {
            user.learning_store_for_workspace(frozen.learning_workspace_id.as_deref())?.append_teaching(event)?;
            self.point("chosen_receipt")?;
        }
        if frozen.teaching.context.is_none() && find_turn(user,row).is_some_and(|t|t.domain.interaction.is_some()) {
            let publication = access.library.lock().unwrap().load(&row.owner,row.publication.as_ref().ok_or_else(invalid)?)?;
            let private = PrivateBookContext { user, book:&publication.book, book_dir:publication.directory(),
                learning_workspace_id:frozen.learning_workspace_id.as_deref(),
                messages:&frozen.messages, selected_chat:Some(&row.chat) };
            frozen.teaching = teaching::freeze_prepare(&private,&frozen.turn_ref(),&frozen.normalized,
                find_turn(user,row).and_then(|t|t.domain.interaction.as_ref()),&frozen.now)?;
            // Save the prepared snapshot before writing its first learning fact.
            // Recovery replays this snapshot, even if only some facts were saved.
            if let Some(store) = &mut user.session_store {
                store.append(&mut user.agent_history,&row.chat,&frozen.now,Some(&row.turn),
                    session_event::EventBody::TurnPrepared { teaching:frozen.teaching.clone() })?;
            } else {
                let mut candidate = user.agent_history.clone();
                find_turn_mut(&mut candidate,row).unwrap().admission_input.as_mut().unwrap().set_prepared(frozen.teaching.clone());
                save_agent_history_path(&user.history_path,&candidate)?;
                user.agent_history = candidate;
            }
            frozen.preparation_complete = true;
        }
        // Each original event is checked/reused individually before the private completion flag.
        let mut learning = user.learning_store_for_workspace(frozen.learning_workspace_id.as_deref())?;
        for event in &frozen.teaching.events {
            learning.append_teaching(event)?;
            self.point("teaching_receipt")?;
        }
        if !frozen.preparation_complete {
            if let Some(store) = &mut user.session_store {
                store.append(&mut user.agent_history, &row.chat, &frozen.now, Some(&row.turn),
                    session_event::EventBody::TurnPrepared { teaching: frozen.teaching.clone() })?;
            } else {
            let mut candidate = user.agent_history.clone();
            find_turn_mut(&mut candidate, row).unwrap().admission_input.as_mut().unwrap().set_prepared(frozen.teaching.clone());
            save_agent_history_path(&user.history_path, &candidate)?;
            user.agent_history = candidate;
            }
        }
        session_runtime::link_teaching(user, &frozen.turn_ref(), &frozen.now)?;
        crate::teaching_coach::ensure_turn(user, frozen.learning_workspace_id.as_deref(),
            &frozen.turn_ref(), frozen.teaching.context.as_ref(), &frozen.now)?;
        }
        self.point("prepared")?;
        {
            let mut state = self.state.lock().unwrap();
            let tx = state.control.connection.transaction().map_err(|_|storage())?;
            let changed = tx.execute("UPDATE run_admissions SET dispatch_state='queued',unsaved=0 WHERE owner_user_id=? AND turn_id=? AND dispatch_state='preparing'",params![row.owner,row.turn]).map_err(|_|storage())?;
            if changed == 1 {
                crate::admin_usage::record(&tx, &row.owner, "question", &row.turn, frozen.now.parse().map_err(|_|invalid())?)?;
            }
            tx.commit().map_err(|_|storage())?;
            if changed == 1 {
                if let Some(stream) = state.streams.get(&(row.owner.clone(), row.turn.clone())) {
                    stream.dispatch_state("queued");
                }
            }
        }
        self.point("queued")?;
        Ok(())
    }
    fn end_pending(
        &self,
        user: &mut user_runtime::UserRuntime,
        row: &Admission,
        code: &str,
        cancelled: bool,
    ) -> Result<(), ToolError> {
        if let Some(store) = &mut user.session_store {
            store.settle(&mut user.agent_history, &row.chat)?;
        }
        let turn = find_turn(user, row).ok_or_else(missing)?;
        if turn.status != AgentAssistantStatus::PendingAssistant {
            return Ok(());
        }
        let reference = AgentTurnRef {
            session_id: row.chat.clone(),
            turn_id: row.turn.clone(),
            user_turn_ordinal: turn.user_turn_ordinal,
        };
        let frozen = frozen_input(user, row)?;
        let mut messages = user
            .agent_history
            .sessions
            .iter()
            .find(|s| s.id == row.chat)
            .unwrap()
            .messages
            .clone();
        if let Some(f) = &frozen {
            // A claimed Run may have installed a compaction checkpoint containing run-local tools.
            // Interrupted/cancelled queued work resumes the frozen chat prefix and original question.
            if user.session_store.is_none() {
                messages = f.messages.clone();
                messages.push(Message::user(f.agent_message.clone()));
            } else if messages == f.messages {
                messages.push(Message::user(f.agent_message.clone()));
            }
        }
        let summary = user.session_store.as_ref().map(|store| {
            session_runtime::close_interrupted(&mut messages);
            session_runtime::interrupted_summary(&store.logs[&row.chat], &row.turn)
        }).flatten();
        finalize_user_agent_turn(
            user,
            &reference,
            if cancelled {
                AgentAssistantStatus::Cancelled
            } else {
                AgentAssistantStatus::Failed
            },
            None,
            Some(AgentTurnError {
                error_code: code.into(),
                category: if cancelled {
                    "cancelled"
                } else {
                    "interrupted"
                }
                .into(),
                message: code.into(),
            }),
            summary,
            &messages,
            &multi_user_host::now().to_string(),
        )?;
        self.record_completed(user, &reference)?;
        if let Some(stream) = self
            .state
            .lock()
            .unwrap()
            .streams
            .get(&(row.owner.clone(), row.turn.clone()))
            .cloned()
        {
            let turn = find_turn(user, row).unwrap();
            stream.finish(Some(authorization::turn_json(turn)), None);
        }
        Ok(())
    }
}
fn find_turn<'a>(
    user: &'a user_runtime::UserRuntime,
    row: &Admission,
) -> Option<&'a AgentChatTurn> {
    user.agent_history
        .sessions
        .iter()
        .find(|s| s.id == row.chat)
        .and_then(|s| s.turns.iter().find(|t| t.turn_id == row.turn))
}

/// Execution uses the raw prefix plus its checkpoint. The model projection is
/// installed by the existing runtime, so it must not be compacted twice here.
fn frozen_input(user: &user_runtime::UserRuntime, row: &Admission) -> Result<Option<FrozenTurn>, ToolError> {
    if let Some(store) = &user.session_store {
        let Some(log) = store.logs.get(&row.chat) else { return Ok(None); };
        let Some(input) = log.projection.inputs.get(&row.turn) else { return Ok(None); };
        let messages = match &input.messages {
            session_event::HistoryPosition::Committed { history_through_seq } =>
                log.at(*history_through_seq)?.session.ok_or_else(missing)?.messages,
        };
        Ok(Some(input.clone().map_messages(|_| messages)))
    } else {
        Ok(find_turn(user, row).and_then(|t| t.admission_input.clone()))
    }
}
fn find_turn_mut<'a>(
    history: &'a mut AgentHistory,
    row: &Admission,
) -> Option<&'a mut AgentChatTurn> {
    history
        .sessions
        .iter_mut()
        .find(|s| s.id == row.chat)
        .and_then(|s| s.turns.iter_mut().find(|t| t.turn_id == row.turn))
}
fn descriptor(row: &Admission) -> Value {
    json!({"book_id":row.book_id(),"workspace_id":row.workspace,"workspace_generation":row.generation,"published_book_ref":row.publication,"session_id":row.chat,"turn_id":row.turn,"dispatch_state":row.state,"persistence_state":if row.unsaved{"failed"}else{"saved"}})
}
fn reply_error(reply: Reply) -> ToolError {
    let v: Value = serde_json::from_str(&reply.body).unwrap_or_default();
    fault(
        v["error_code"].as_str().unwrap_or("RUN_INPUT_REJECTED"),
        "validation",
    )
}
impl RunAdmissions {
    /// Startup reconciliation never calls a Provider or the original prepare function.
    pub(crate) fn recover(&self, access: &Arc<Authorization>) -> Result<(), ToolError> {
        for row in self
            .rows()?
            .into_iter()
            .filter(|r| !matches!(r.state.as_str(), "settled" | "admission_failed"))
        {
            let handle = access
                .users
                .lock()
                .unwrap()
                .get_for_recovery(&row.owner, &multi_user_host::now().to_string())?;
            let mut user = handle.lock().unwrap();
            let Some(turn) = find_turn(&user, &row) else {
                self.update(&row, "admission_failed", true)?;
                continue;
            };
            if turn.status != AgentAssistantStatus::PendingAssistant {
                if let Err(error) = self.repair_saved(&mut user, &row) {
                    self.mark_unsaved(&row);
                    if error.error_code != "BOARD_DELIVERY_UNSAVED" {
                        return Err(error);
                    }
                }
                continue;
            }
            let result = (|| {
                if row.state == "claimed" {
                    self.end_pending(&mut user, &row, "INTERRUPTED", false)?;
                    return self.update(&row, "settled", false);
                }
                if row.cancel {
                    self.end_pending(&mut user, &row, "AGENT_RUN_CANCELLED", true)?;
                    return self.update(&row, "settled", false);
                }
                let frozen = frozen_input(&user, &row)?;
                let Some(frozen) = frozen else {
                    self.end_pending(&mut user, &row, "RUN_INPUT_MISSING", false)?;
                    return self.update(&row, "admission_failed", true);
                };
                if let Err(e) = validate_frozen(&user, &row, &frozen) {
                    self.end_pending(&mut user, &row, &e.error_code, false)?;
                    return self.update(&row, "settled", false);
                }
                if is_sensitive_memory_confirmation(&frozen.message) {
                    self.end_pending(&mut user, &row, "SENSITIVE_CONFIRMATION_EXPIRED", false)?;
                    return self.update(&row, "settled", false);
                }
                if authorize_source(access, &row.owner, row.publication.as_ref())
                    .is_err()
                {
                    self.end_pending(&mut user, &row, "RUN_PERMISSION_REVOKED", false)?;
                    return self.update(&row, "settled", false);
                }
                self.complete_preparation(&mut user, &row, access)
            })();
            if let Err(e) = result {
                self.mark_unsaved(&row);
                return Err(e);
            }
        }
        Ok(())
    }
    /// Reserve a user share before loading private state; never hold this lock during execution.
    pub(crate) fn run_one(&self, access: &Arc<Authorization>) -> Result<bool, ToolError> {
        let row = {
            let mut state = self.state.lock().unwrap();
            if state.stopping || state.reserved.len() >= self.limits.active_runs {
                return Ok(false);
            }
            let rows = {
                let mut query = state.control.connection.prepare(&format!("SELECT {COLUMNS} FROM run_admissions WHERE dispatch_state='queued' AND unsaved=0 ORDER BY rowid")).map_err(|_|storage())?;
                let rows = query
                    .query_map([], read_row)
                    .map_err(|_| storage())?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| storage())?;
                rows
            };
            let mut users = BTreeMap::new();
            for row in rows {
                if state
                    .reserved
                    .contains(&(row.owner.clone(), row.turn.clone()))
                    || state
                        .reserved
                        .iter()
                        .filter(|(owner, _)| owner == &row.owner)
                        .count()
                        >= self.limits.user_active_runs
                {
                    continue;
                }
                users.entry(row.owner.clone()).or_insert(row);
            }
            let next = users
                .keys()
                .find(|owner| state.last_owner.as_ref().is_none_or(|last| *owner > last))
                .or_else(|| users.keys().next())
                .cloned();
            let Some(owner) = next else {
                return Ok(false);
            };
            let row = users.remove(&owner).unwrap();
            state.last_owner = Some(owner);
            state.reserved.insert((row.owner.clone(), row.turn.clone()));
            row
        };
        let _active = ActiveGuard(self, (row.owner.clone(), row.turn.clone()));
        let handle = access
            .users
            .lock()
            .unwrap()
            .get_for_recovery(&row.owner, &multi_user_host::now().to_string())?;
        let frozen = {
            let mut user = handle.lock().unwrap();
            let row = self.by_turn(&row.owner, &row.turn)?;
            if row.state != "queued" {
                return Ok(false);
            }
            if row.cancel {
                if let Err(e) = self.end_pending(&mut user, &row, "AGENT_RUN_CANCELLED", true) {
                    self.mark_unsaved(&row);
                    return Err(e);
                }
                self.update(&row, "settled", false)?;
                return Ok(true);
            }
            let check = (|| {
                let frozen = frozen_input(&user, &row)?
                    .ok_or_else(|| fault("RUN_INPUT_MISSING", "conflict"))?;
                validate_frozen(&user, &row, &frozen)?;
                if !frozen.preparation_complete {
                    return Err(fault("RUN_INPUT_INCOMPLETE", "conflict"));
                }
                user.agent_history
                    .expire_confirmations(std::time::Instant::now());
                if is_sensitive_memory_confirmation(&frozen.message)
                    && (frozen.confirmation.is_none()
                        || frozen.confirmation.as_deref()
                            != user.agent_history.confirmation_id(&row.chat))
                {
                    return Err(pending_confirmation::required());
                }
                authorize_source(access, &row.owner, row.publication.as_ref())
                    .map_err(|_| fault("RUN_PERMISSION_REVOKED", "permission"))?;
                frozen.teaching.resume(&user)?;
                Ok(frozen)
            })();
            match check {
                Ok(f) => f,
                Err(e) => {
                    if self
                        .end_pending(&mut user, &row, &e.error_code, false)
                        .is_err()
                    {
                        self.mark_unsaved(&row);
                        return Err(storage());
                    }
                    self.update(&row, "settled", false)?;
                    return Ok(true);
                }
            }
        };
        let coach_ready = (|| {
            let user = handle.lock().unwrap();
            crate::teaching_coach::ensure_turn(&user, frozen.learning_workspace_id.as_deref(),
                &frozen.turn_ref(), frozen.teaching.context.as_ref(), &frozen.now)?;
            crate::teaching_coach::prepare_execution(&user, frozen.learning_workspace_id.as_deref(), &frozen.turn_ref())
        })();
        match coach_ready {
            Ok(false) => return Ok(false),
            Ok(true) => {},
            Err(error) => {
                let mut user=handle.lock().unwrap();
                if let Err(error)=self.end_pending(&mut user,&row,&error.error_code,false) {
                    self.mark_unsaved(&row); return Err(error);
                }
                self.update(&row,"settled",false)?;
                return Ok(true);
            }
        }
        let Some(provider) = self.provider_for_binding(&frozen.provider)? else {
            let mut user = handle.lock().unwrap();
            if let Err(e) = self.end_pending(&mut user, &row, "PROVIDER_BINDING_UNAVAILABLE", false)
            {
                self.mark_unsaved(&row);
                return Err(e);
            }
            self.update(&row, "settled", false)?;
            return Ok(true);
        };
        let mut prepared = prepare_frozen(&frozen, access)?;
        prepared.accepted_workspace_goal = find_turn(&handle.lock().unwrap(), &row)
            .and_then(|turn| turn.domain.workspace_goal_update.clone());
        let mut port = workspace_registry::NetworkRunPort::resume(
            access.clone(),
            handle.clone(),
            prepared.scope.clone(),
            frozen.turn_ref(),
            frozen.effect_revision,
        )?;
        let cancellation = CancellationToken::default();
        let board_commits = find_turn(&handle.lock().unwrap(), &row).map(session_runtime::board_commits).unwrap_or_default();
        let stream;
        {
            let mut state = self.state.lock().unwrap();
            if state.stopping
                || state
                    .finishing
                    .contains(&(row.owner.clone(), row.turn.clone()))
                || state
                    .deleting
                    .contains(&(row.owner.clone(), row.chat.clone()))
            {
                return Ok(false);
            }
            let changed=state.control.connection.execute("UPDATE run_admissions SET dispatch_state='claimed',boot_id=?,attempt=attempt+1 WHERE owner_user_id=? AND turn_id=? AND dispatch_state='queued' AND cancel_requested=0 AND unsaved=0",params![self.boot,row.owner,row.turn]).map_err(|_|storage())?;
            if changed != 1 {
                return Ok(false);
            }
            stream = state
                .streams
                .entry((row.owner.clone(), row.turn.clone()))
                .or_insert_with(|| {
                    agent_stream::RunStream::queued(
                        agent_stream::RunDescriptor {
                            book_id: row.book_id().to_owned(),
                            session_id: row.chat.clone(),
                            turn_id: row.turn.clone(),
                        },
                        &self.boot,
                        self.limits.event_bytes,
                    )
                })
                .clone();
            stream.restore_board_commits(&board_commits);
            stream.started();
            state.active.insert(
                (row.owner.clone(), row.turn.clone()),
                Active {
                    cancellation: cancellation.clone(),
                    stream: stream.clone(),
                },
            );
        }
        self.point("claimed")?;
        port.observe(&stream);
        let user_port = NetworkUserPort {
            user: handle.clone(),
            access: access.clone(),
            owner: row.owner.clone(),
            publication: row.publication.clone(),
        };
        let provider_adapter = (provider.make)();
        // Every nested model purpose inherits this server-owned run attribution.
        let spend_scope = runtime::model_spend::ChargeScope::ReaderRun {
            user_id: row.owner.clone(), run_ref: row.turn.clone(),
        };
        provider_adapter.set_spend_context(spend_scope.clone(), Some(access.spend.port_with_optional_publication(
            spend_scope, row.publication.clone(), runtime::model_spend::ChargeAttribution {
                parent_task_ref: row.turn.clone(),
                learning_workspace_id: prepared.scope.learning_workspace_id.clone(),
                related_learning_workspace_ids: vec![],
            }, cancellation.clone(),
        )));
        let adapter = crate::service_limits::LimitedAdapter {
            background: false,
            inner: provider_adapter.as_ref(),
            resources: access.resources.clone(),
            owner: row.owner.clone(),
            cancellation: cancellation.clone(),
            usage: Mutex::new(Default::default()),
            authorization: row.publication.as_ref().map(|reference|(access.as_ref(),reference)),
            stream: Some(stream.clone()),
        };
        let observation = self.observability.start_run_with_input(
            prepared.scope.book_id(),
            &prepared.turn_ref.session_id,
            || json!({"message":prepared.message,"messages":prepared.messages}),
        );
        let sink: Arc<dyn runtime::run_events::RunEventSink> = match &observation {
            Some(run) => Arc::new(agent_run::RunEventFanout {
                stream: stream.clone(),
                observation: run.sink(),
            }),
            None => stream.clone(),
        };
        let mut finished = agent_run::execute_model(
            &adapter,
            &prepared,
            cancellation,
            Some(&stream),
            Some(sink),
            observation.as_ref().map(|run| run.event_anchor()).unwrap_or_else(std::time::Instant::now),
            |adapter, prepared, context| {
                run_precommitted_with_ports(&user_port, &mut port, adapter, prepared, context, None)
            },
        );
        finished.summary.usage = Some(adapter.usage.lock().unwrap().clone());
        let saved = self.save_finished(&handle, &prepared, &finished);
        if let Some(run) = observation {
            let outcome = finished.result.as_ref().ok();
            let error = finished.result.as_ref().err().map(|error| error.error_code.as_str())
                .or_else(|| outcome.filter(|outcome| crate::observability::lifecycle::delivery_failed(outcome))
                    .map(|_| "ANSWER_DELIVERY_FAILED"))
                .or_else(|| saved.as_ref().err().map(|error| error.error_code.as_str()));
            run.finish(
                outcome,
                finished.cancelled,
                if saved.is_ok() { runtime::observation::PersistenceState::Saved }
                else { runtime::observation::PersistenceState::Failed },
                error,
            );
        }
        match saved {
            Ok(view) => {
                self.point("terminal")?;
                self.update(&row, "settled", false)?;
                stream.finish(Some(view), None);
            }
            Err(_) => {
                stream.finish(None, Some(json!({
                    "error_code":"TURN_UNSAVED",
                    "message":"本次运行结果尚未保存，请重试保存。",
                    "execution_error":finished.result.as_ref().err().map(|error| json!({
                        "error_code":error.error_code,"category":error.category,"message":error.message
                    }))
                })));
                self.mark_unsaved(&row);
                self.state.lock().unwrap().unsaved.insert(
                    (row.owner.clone(), row.turn.clone()),
                    Unsaved {
                        user: handle,
                        prepared,
                        finished,
                        stream,
                    },
                );
            }
        }
        Ok(true)
    }
    fn repair_saved(
        &self,
        user: &mut crate::user_runtime::UserRuntime,
        row: &Admission,
    ) -> Result<(), ToolError> {
        let turn = find_turn(user, row).ok_or_else(missing)?;
        let reference = AgentTurnRef {
            session_id: row.chat.clone(),
            turn_id: row.turn.clone(),
            user_turn_ordinal: turn.user_turn_ordinal,
        };
        let now = frozen_input(user, row)?
            .as_ref()
            .map(|f| f.now.clone())
            .ok_or_else(|| fault("RUN_INPUT_MISSING", "conflict"))?;
        teaching::record_user_delivery(user, &reference, &now)?;
        board_delivery::ensure_saved(user, &reference, &now)?;
        session_runtime::link_teaching(user, &reference, &now)?;
        let cursors = agent_history_review_cursors(&user.agent_history);
        user.store.reconcile_review_jobs(&cursors, &now)?;
        self.record_completed(user, &reference)?;
        let stream = self.state.lock().unwrap().streams
            .get(&(row.owner.clone(), row.turn.clone())).cloned();
        self.update(row, "settled", false)?;
        if let Some(stream) = stream {
            let turn = find_turn(user, row).ok_or_else(missing)?;
            stream.finish(Some(authorization::turn_json(turn)), None);
        }
        Ok(())
    }
    fn save_finished(
        &self,
        handle: &UserHandle,
        prepared: &PreparedAgentChat,
        finished: &FinishedRun,
    ) -> Result<Value, ToolError> {
        let mut user = handle.lock().unwrap();
        #[cfg(test)]
        let _timing = crate::tests::mu10_tests::measure("user_lock");
        let (status, mut outcome, error) = match &finished.result {
            Ok(outcome) => (AgentAssistantStatus::Completed, Some(outcome.clone()), None),
            Err(e) => (
                if finished.cancelled {
                    AgentAssistantStatus::Cancelled
                } else {
                    AgentAssistantStatus::Failed
                },
                None,
                Some(AgentTurnError {
                    error_code: e.error_code.clone(),
                    category: e.category.clone(),
                    message: agent_run::saved_error_message(e),
                }),
            ),
        };
        if prepared.scope.learning_workspace_id.is_some() {
            if let (Some(outcome), Some(publication)) = (&mut outcome, &prepared.scope.publication) {
                for binding in &mut outcome.source_bindings {
                    if binding.publication_id.is_none() && binding.book_id == publication.reference.book_id {
                        binding.publication_id = Some(publication.reference.publication_id.clone());
                        binding.source_revision = Some(prepared.scope.reading_book().source_fingerprint().into());
                    }
                }
            }
        }
        // A retry may still have an uncertain terminal append. Resolve it before
        // deciding whether the model projection and terminal event need saving.
        {
            let user = &mut *user;
            if let Some(store) = user.session_store.as_mut() {
                store.settle(&mut user.agent_history, &prepared.turn_ref.session_id)?;
            }
        }
        let already_saved = user
            .agent_history
            .sessions
            .iter()
            .find(|s| s.id == prepared.turn_ref.session_id)
            .and_then(|s| {
                s.turns
                    .iter()
                    .find(|t| t.turn_id == prepared.turn_ref.turn_id)
            })
            .is_some_and(|t| t.status != AgentAssistantStatus::PendingAssistant);
        if !already_saved {
            session_runtime::model_projection(
                &mut user, &prepared.turn_ref, &finished.messages,
                finished.active_model_projection.as_ref(),
            )?;
            finalize_user_agent_turn(
                &mut user,
                &prepared.turn_ref,
                status,
                outcome,
                error,
                Some(finished.summary.clone()),
                &finished.messages,
                &prepared.now,
            )?;
        }
        board_delivery::ensure_saved(&mut user, &prepared.turn_ref, &prepared.now)?;
        if prepared.scope.book.is_some() {teaching::record_delivery(
            &prepared.scope.private_user(&user),
            &prepared.turn_ref,
            &prepared.now,
        )?;}
        session_runtime::link_teaching(&mut user, &prepared.turn_ref, &prepared.now)?;
        let cursors = agent_history_review_cursors(&user.agent_history);
        user.store.reconcile_review_jobs(&cursors, &prepared.now)?;
        self.record_completed(&user, &prepared.turn_ref)?;
        let t = user
            .agent_history
            .sessions
            .iter()
            .find(|s| s.id == prepared.turn_ref.session_id)
            .and_then(|s| {
                s.turns
                    .iter()
                    .find(|t| t.turn_id == prepared.turn_ref.turn_id)
            })
            .ok_or_else(missing)?;
        Ok(json!(scoped_turn_view(prepared.scope.book.as_deref(), t)))
    }
    fn record_completed(&self, user: &user_runtime::UserRuntime, reference: &AgentTurnRef) -> Result<(),ToolError> {
        let session = user.agent_history.sessions.iter().find(|s|s.id==reference.session_id).ok_or_else(missing)?;
        let turn = session.turns.iter().find(|t|t.turn_id==reference.turn_id).ok_or_else(missing)?;
        let state = self.state.lock().unwrap();
        let owner = user.user_id().ok_or_else(missing)?;
        let now = crate::multi_user_host::now();
        if crate::admin_usage::delivered(session,turn) {
            crate::admin_usage::record(&state.control.connection, owner, "completed", &reference.turn_id, now)?;
        }
        if let Err(error) = crate::operations::save_outcome(&state.control.connection, owner, session, turn, now) {
            eprintln!("operations outcome write failed: {}", error.error_code);
        }
        Ok(())
    }
    pub(crate) fn lookup(
        &self,
        context: &AuthorizedContext,
        key: &str,
        operation: Option<&str>,
    ) -> Result<Value, ToolError> {
        let row = self.by_key(context.user_id(), key)?.ok_or_else(missing)?;
        if let Some(id) = operation {
            let user = context.user.lock().unwrap();
            if find_turn(&user, &row).is_none_or(|t| !t.domain.teach_back_attempts.iter().any(|a| a.operation_id == id)) {
                return Err(missing());
            }
        }
        self.status(context, &row.turn)
    }
    pub(crate) fn status(
        &self,
        context: &AuthorizedContext,
        turn: &str,
    ) -> Result<Value, ToolError> {
        let row = self.by_turn(context.user_id(), turn)?;
        if row.closed {
            return Err(closed());
        }
        let mut value = descriptor(&row);
        if let Ok(saved) = context.turn(turn) {
            value["turn"] = saved["turn"].clone();
        }
        let board_commits = serde_json::from_value::<Vec<memory::boards::BoardDelivery>>(value["turn"]["board_commits"].clone()).unwrap_or_default();
        let state = self.state.lock().unwrap();
        if let Some(stream) = state.streams.get(&(context.user_id().into(), turn.into())) {
            stream.restore_board_commits(&board_commits);
            value["snapshot"] = json!(stream.snapshot());
        }
        if let Some(run) = state.unsaved.get(&(context.user_id().into(), turn.into())) {
            run.stream.restore_board_commits(&board_commits);
            value["snapshot"] = json!(run.stream.snapshot());
            value["persistence_state"] = json!("failed");
        }
        Ok(value)
    }
    pub(crate) fn stream(
        &self,
        context: &AuthorizedContext,
        turn: &str,
    ) -> Option<Arc<agent_stream::RunStream>> {
        let board_commits = {
            let user = context.user.lock().unwrap();
            user.agent_history.sessions.iter().flat_map(|session| &session.turns)
                .find(|saved| saved.turn_id == turn).map(session_runtime::board_commits).unwrap_or_default()
        };
        let mut state = self.state.lock().unwrap();
        let row = state
            .control
            .connection
            .query_row(
                &format!(
                    "SELECT {COLUMNS} FROM run_admissions WHERE owner_user_id=? AND turn_id=?"
                ),
                params![context.user_id(), turn],
                read_row,
            )
            .ok()?;
        if row.closed || !matches!(row.state.as_str(), "queued" | "claimed" | "preparing") {
            return None;
        }
        if let Some(run) = state.unsaved.get(&(row.owner.clone(), row.turn.clone())) {
            run.stream.restore_board_commits(&board_commits);
            return Some(run.stream.clone());
        }
        let stream =
            state
                .streams
                .entry((row.owner.clone(), row.turn.clone()))
                .or_insert_with(|| {
                    let stream = agent_stream::RunStream::queued(
                        agent_stream::RunDescriptor {
                            book_id: row.book_id().to_owned(),
                            session_id: row.chat.clone(),
                            turn_id: row.turn.clone(),
                        },
                        &self.boot,
                        self.limits.event_bytes,
                    );
                    if row.state == "preparing" {
                        stream.dispatch_state("preparing");
                    }
                    if row.unsaved {
                        stream.finish(None, Some(json!({"error_code":"TURN_UNSAVED"})));
                    }
                    stream
                })
                .clone();
        stream.restore_board_commits(&board_commits);
        Some(stream)
    }
    /// Account disable persists cancel_requested in the account transaction first.
    /// Queued work uses run_one/end_pending; active work uses the normal cancel token.
    /// No reader workspace or impersonated Principal is needed.
    pub(crate) fn cancel_disabled_user(&self, owner: &str) {
        let state = self.state.lock().unwrap();
        for ((user, _), active) in &state.active {
            if user == owner {
                active.cancellation.cancel();
                active.stream.cancelling();
            }
        }
    }

    pub(crate) fn cancel(
        &self,
        context: &AuthorizedContext,
        turn: &str,
    ) -> Result<Value, ToolError> {
        let row = {
            let state = self.state.lock().unwrap();
            let row = state
                .control
                .connection
                .query_row(
                    &format!(
                        "SELECT {COLUMNS} FROM run_admissions WHERE owner_user_id=? AND turn_id=?"
                    ),
                    params![context.user_id(), turn],
                    read_row,
                )
                .optional()
                .map_err(|_| storage())?
                .ok_or_else(missing)?;
            if row.closed {
                return Err(closed());
            }
            if matches!(row.state.as_str(), "preparing" | "queued" | "claimed") {
                state.control.connection.execute("UPDATE run_admissions SET cancel_requested=1 WHERE owner_user_id=? AND turn_id=?",params![context.user_id(),turn]).map_err(|_|storage())?;
                if let Some(active) = state.active.get(&(context.user_id().into(), turn.into())) {
                    active.cancellation.cancel();
                    active.stream.cancelling();
                }
            }
            row
        };
        if row.state == "queued" && !row.unsaved {
            let mut user = context.user.lock().unwrap();
            if let Err(e) = self.end_pending(&mut user, &row, "AGENT_RUN_CANCELLED", true) {
                self.mark_unsaved(&row);
                return Err(e);
            }
            self.update(&row, "settled", false)?;
        }
        self.status(context, turn)
    }
    pub(crate) fn retry_save(
        &self,
        context: &AuthorizedContext,
        turn: &str,
    ) -> Result<Value, ToolError> {
        let row = self.by_turn(context.user_id(), turn)?;
        let key = (row.owner.clone(), row.turn.clone());
        let unsaved = {
            let mut state = self.state.lock().unwrap();
            if state.reserved.contains(&key) || !state.finishing.insert(key.clone()) {
                return Err(busy());
            }
            state.unsaved.remove(&key)
        };
        let _finish = FinishGuard {
            runs: self,
            key: key.clone(),
        };
        if let Some(run) = unsaved {
            match self.save_finished(&run.user, &run.prepared, &run.finished) {
                Ok(view) => {
                    self.update(&row, "settled", false)?;
                    run.stream.finish(Some(view), None);
                }
                Err(e) => {
                    self.state.lock().unwrap().unsaved.insert(key, run);
                    return Err(e);
                }
            }
        } else {
            let mut user = context.user.lock().unwrap();
            if find_turn(&user, &row)
                .is_some_and(|t| t.status != AgentAssistantStatus::PendingAssistant)
            {
                self.repair_saved(&mut user, &row)?;
            } else if row.unsaved {
                self.end_pending(
                    &mut user,
                    &row,
                    if row.cancel {
                        "AGENT_RUN_CANCELLED"
                    } else {
                        "INTERRUPTED"
                    },
                    row.cancel,
                )?;
                self.update(
                    &row,
                    if row.state == "preparing" {
                        "admission_failed"
                    } else {
                        "settled"
                    },
                    false,
                )?;
            } else {
                return Err(fault("TURN_NOT_UNSAVED", "conflict"));
            }
        }
        self.status(context, turn)
    }
    pub(crate) fn delete_chat(
        &self,
        access: &Authorization,
        context: &AuthorizedContext,
        chat: &str,
    ) -> Result<Value, ToolError> {
        let key = (context.user_id().to_owned(), chat.to_owned());
        {
            let mut state = self.state.lock().unwrap();
            let busy:bool=state.control.connection.query_row("SELECT EXISTS(SELECT 1 FROM run_admissions WHERE owner_user_id=? AND chat_session_id=? AND dispatch_state IN ('preparing','queued','claimed'))",params![context.user_id(),chat],|r|r.get(0)).map_err(|_|storage())?;
            if busy || !state.deleting.insert(key.clone()) {
                return Err(self::busy());
            }
        }
        let _delete = DeleteGuard { runs: self, key };
        let mut user = context.user.lock().unwrap();
        if !user.agent_history.sessions.iter().any(|s| s.id == chat) {
            return Err(missing());
        }
        if user
            .agent_history
            .sessions
            .iter()
            .filter(|s| s.id == chat)
            .flat_map(|s| &s.turns)
            .any(|t| t.status == AgentAssistantStatus::PendingAssistant)
        {
            return Err(busy());
        }
        let deletion = if user.session_store.is_some() {
            let user = &mut *user;
            user.session_store.as_mut().unwrap().delete(&mut user.agent_history, chat)
        } else {
            let mut candidate = user.agent_history.clone();
            candidate.sessions.retain(|s| s.id != chat);
            candidate.active_by_book.retain(|_, id| id != chat);
            candidate.pending_confirmations.remove(chat);
            candidate.pending_memory_ops.remove(chat);
            candidate.pending_governance_mutations.remove(chat);
            save_agent_history_path(&user.history_path, &candidate)?;
            user.agent_history = candidate;
            Ok(())
        };
        // The JSONL deletion is authoritative even if its selection save failed.
        // Keep the user lock through cancellation so a late review cannot commit.
        if !user.agent_history.sessions.iter().any(|s| s.id == chat) {
            let now = crate::multi_user_host::now().to_string();
            user.store.cancel_session_review_jobs(chat, memory::ReviewErrorState {
                error_code: "REVIEW_SOURCE_DELETED".into(),
                message: "Review cancelled because its source chat was deleted".into(),
                occurred_at: now.clone(),
            }, &now)?;
            if deletion.is_err() {
                access.workspaces.lock().unwrap().clear_chat(context.user_id(), chat)?;
            }
        }
        deletion?;
        // Presentation versions embed their resources and remain in private storage.
        // Memory note associations and committed follow-ups retain their exact receipts;
        // removing this chat never removes another live object's presentation relation.
        self.point("chat_deleted")?;
        self.state.lock().unwrap().control.connection.execute("UPDATE run_admissions SET key_closed=1 WHERE owner_user_id=? AND chat_session_id=?",params![context.user_id(),chat]).map_err(|_|storage())?;
        access
            .workspaces
            .lock()
            .unwrap()
            .clear_chat(context.user_id(), chat)?;
        Ok(json!({"deleted":true,"session_id":chat}))
    }
    pub(crate) fn is_stopping(&self) -> bool {
        self.state.lock().unwrap().stopping
    }
    pub(crate) fn stop(&self) {
        let mut state = self.state.lock().unwrap();
        state.stopping = true;
        for active in state.active.values() {
            active.cancellation.cancel();
            active.stream.cancelling();
        }
    }
}
struct ActiveGuard<'a>(&'a RunAdmissions, (String, String));
impl Drop for ActiveGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap();
        // A pre-claim capacity/storage retry still owns the same queued observation stream.
        if state.active.remove(&self.1).is_some() {
            state.streams.remove(&self.1);
        }
        state.reserved.remove(&self.1);
    }
}
struct FinishGuard<'a> {
    runs: &'a RunAdmissions,
    key: (String, String),
}
impl Drop for FinishGuard<'_> {
    fn drop(&mut self) {
        self.runs.state.lock().unwrap().finishing.remove(&self.key);
    }
}
struct DeleteGuard<'a> {
    runs: &'a RunAdmissions,
    key: (String, String),
}
impl Drop for DeleteGuard<'_> {
    fn drop(&mut self) {
        self.runs.state.lock().unwrap().deleting.remove(&self.key);
    }
}
fn validate_frozen(
    user: &user_runtime::UserRuntime,
    row: &Admission,
    f: &FrozenTurn,
) -> Result<(), ToolError> {
    let session = user
        .agent_history
        .sessions
        .iter()
        .find(|s| s.id == row.chat)
        .ok_or_else(missing)?;
    let valid = (f.publication.is_some() || (f.normalized["scope"]=="personal" && f.reader.is_none() && f.learning_workspace_id.is_none() && session.book_id.is_empty()))
        && f.version == 1
        && f.owner == row.owner
        && f.workspace == row.workspace
        && f.generation == row.generation
        && f.chat == row.chat
        && f.turn == row.turn
        && f.publication == row.publication
        && f.learning_workspace_id == session.learning_workspace_id
        && session
            .turns
            .last()
            .is_some_and(|t| t.turn_id == row.turn && t.user_turn_ordinal == f.ordinal)
        && session.turns.iter().rev().nth(1).map(|t| &t.turn_id) == f.head.as_ref()
        && (user.session_store.is_some() || session.messages == f.messages);
    if valid {
        Ok(())
    } else {
        Err(fault("RUN_INPUT_INCOMPLETE", "conflict"))
    }
}

#[cfg(test)]
mod queue_write_tests {
    use super::*;

    #[test]
    fn admission_queue_check_keeps_its_snapshot_writable() {
        let root = tempfile::tempdir().unwrap();
        let writer = crate::control_store::ServiceWriter::acquire(root.path()).unwrap();
        let runs = RunAdmissions::with_limits(ControlStore::open(writer).unwrap(), Default::default());
        let accounting = rusqlite::Connection::open(root.path().join("control.sqlite")).unwrap();
        accounting.busy_timeout(std::time::Duration::ZERO).unwrap();

        let mut state = runs.state.lock().unwrap();
        let admission = state.control.connection.transaction().unwrap();
        let pending: i64 = admission.query_row("SELECT count(*) FROM run_admissions", [], |row| row.get(0)).unwrap();
        assert_eq!(pending, 0);
        let contention = accounting.execute_batch("BEGIN IMMEDIATE").expect_err("queue reads must reserve the write transaction");
        assert_eq!(contention.sqlite_error_code(), Some(rusqlite::ErrorCode::DatabaseBusy));
        admission.commit().unwrap();
        accounting.execute_batch("BEGIN IMMEDIATE; COMMIT").unwrap();
    }
}

#[cfg(test)]
mod model_settings_tests {
    use super::*;

    #[test]
    fn model_settings_resolved_and_full_catalog_keep_explicit_protocols_in_status_and_save() {
        let root=tempfile::tempdir().unwrap();
        let access=Authorization::new(crate::user_registry::UserRegistry::open(root.path()).unwrap()).unwrap();
        let config=ProviderConfig::from_values("native","initial-key","http://127.0.0.1:11434","local-one").unwrap();
        let mut settings=ModelSettings::from_legacy(&config);
        settings.services[0].auth=runtime::model_settings::AuthMethod::None;
        settings.services[0].api_key.clear();
        settings.models[0].api_protocol=runtime::model_settings::ApiProtocol::OllamaChat;
        settings.models[0].agent_reasoning_effort=None;
        settings.models[0].capabilities.native_tools=Some(true);
        access.runs.configure(settings.resolve(ModelPurpose::Agent).unwrap()).unwrap();
        let single=access.runs.model_settings_status();
        assert_eq!(single["settings"]["models"][0]["api_protocol"],"ollama_chat");
        assert_eq!(single["settings"]["services"][0]["auth"],"none");
        let mut second=settings.models[0].clone();second.id="teacher".into();second.model_id="local-teacher".into();
        settings.models.push(second);settings.bindings.teaching=Some("teacher".into());
        access.runs.configure_model_catalog(settings).unwrap();
        let before=access.runs.model_settings_status();
        assert_eq!(before["source"],"environment");
        assert_eq!(before["settings"]["models"].as_array().unwrap().len(),2);
        let saved=access.runs.save_model_settings(serde_json::from_value(before["settings"].clone()).unwrap(),&access.spend).unwrap();
        assert_eq!(saved["source"],"settings");
        assert_eq!(saved["settings"]["models"][0]["api_protocol"],"ollama_chat");
        assert_eq!(access.runs.coach_provider_binding().unwrap()["model"],"local-teacher");
        assert_eq!(access.runs.provider.lock().unwrap().as_ref().unwrap().config.as_ref().unwrap().options.auth,runtime::model_settings::AuthMethod::None);
    }

    #[test]
    fn model_settings_original_bindings_survive_default_changes_and_restart() {
        let root=tempfile::tempdir().unwrap();
        let access=Authorization::new(crate::user_registry::UserRegistry::open(root.path()).unwrap()).unwrap();
        let config=ProviderConfig::from_values("native","private-key","https://models.example/v1","first").unwrap();
        access.runs.configure(config.clone()).unwrap();
        let legacy_binding=access.runs.provider.lock().unwrap().as_ref().unwrap().binding.clone();
        let settings=ModelSettings::from_legacy(&config);
        access.runs.save_model_settings(settings,&access.spend).unwrap();
        let frozen=access.runs.provider.lock().unwrap().as_ref().unwrap().binding.clone();
        let mut update=access.runs.model_settings.lock().unwrap().as_ref().unwrap().settings.clone();
        let mut teacher=update.models[0].clone();teacher.id="teacher".into();teacher.model_id="feedback".into();
        update.models.push(teacher);update.bindings.teaching=Some("teacher".into());
        update.models[0].model_id="second".into();update.services[0].api_key.clear();
        let value=access.runs.save_model_settings(update,&access.spend).unwrap();
        assert!(!value.to_string().contains("private-key"));
        assert_eq!(access.runs.coach_provider_binding().unwrap()["model"],"feedback");
        assert_eq!(access.runs.provider.lock().unwrap().as_ref().unwrap().binding.model,"second");
        assert_eq!(access.runs.provider_for_binding(&frozen).unwrap().unwrap().binding,frozen);
        assert!(access.runs.provider_for_binding(&legacy_binding).unwrap().is_some());
        let writer=access.runs.state.lock().unwrap().control.writer.clone();
        let restored=RunAdmissions::with_limits(ControlStore::open(writer).unwrap(),access.runs.limits.clone());
        assert!(restored.load_model_settings().unwrap());
        assert_eq!(restored.provider_for_binding(&frozen).unwrap().unwrap().binding,frozen);
        let teacher_binding=access.runs.coach_provider_binding().unwrap();
        assert_eq!(restored.teaching_adapter_for_binding(Some(&teacher_binding)).unwrap().model_runtime_profile().matched_model,"feedback");
        let mut missing=frozen.clone();missing.configuration.as_mut().unwrap().revision=99;
        assert!(restored.provider_for_binding(&missing).unwrap().is_none());
        // A failed file replacement leaves the last applied model usable.
        std::fs::create_dir(root.path().join("model-settings.json.tmp")).unwrap();
        let mut update=restored.model_settings.lock().unwrap().as_ref().unwrap().settings.clone();
        update.models[0].model_id="never-applied".into();
        assert!(restored.save_model_settings(update,&access.spend).is_err());
        assert_eq!(restored.provider.lock().unwrap().as_ref().unwrap().binding.model,"second");
    }
}
