use crate::{AppState, Reply, Req};
use serde_json::json;
use std::{path::Path, sync::{Arc, Mutex}};

fn invalid(message: impl ToString) -> read_tools::ToolError {
    crate::user_storage_paths::error("LOCAL_LIBRARY_INVALID", "validation", &message.to_string())
}

pub(crate) fn route(state: &Arc<Mutex<AppState>>, root: &Path, req: Req<'_>) -> Reply {
    if req.url.starts_with("/personal/") {
        return crate::personal_connection::route_host(state, req);
    }
    let result = match (req.method, req.url) {
        ("POST", "/local-agent/library") => {
            let input = match crate::body_value(req.body) {
                Ok(input) => input,
                Err(reply) => return reply,
            };
            let selected = input["selected_dir"]
                .as_str()
                .map(Path::new)
                .filter(|p| p.is_absolute());
            selected
                .ok_or_else(|| invalid("请选择本机书库的绝对路径"))
                .and_then(|selected| {
                    let mut state = state.lock().unwrap();
                    let library = desktop_support::library_settings::LibrarySettingsStore::new(
                        root.join("settings.json"),
                    )
                    .apply_selection(selected)
                    .map_err(invalid)?;
                    state.services.library_root = Some(library.clone());
                    Ok(json!({"library_root":library}))
                })
        }
        ("POST", "/local-agent/extensions") => match crate::body_value(req.body) {
            Ok(input) => crate::learning_extensions::dispatch_local(
                state,
                root,
                input["name"].as_str().unwrap_or(""),
                &input["arguments"],
                req.now,
            ),
            Err(reply) => return reply,
        },
        _ => {
            return Reply {
                status: 404,
                body: "{}".into(),
            }
        }
    };
    match result {
        Ok(value) => crate::ok_json(&value),
        Err(error) => crate::err_reply(&error),
    }
}
