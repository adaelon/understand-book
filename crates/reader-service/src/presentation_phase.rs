use super::*;
use runtime::goal::GoalStatus;

fn source_unavailable() -> ToolError {
    user_storage_paths::error(
        "PRESENTATION_SOURCE_UNAVAILABLE",
        "conflict",
        "请从这本书聊天中已保存的正式回答制作演示页",
    )
}

fn source<'a>(
    session: &'a AgentChatSession,
    source_id: &str,
) -> Result<&'a AgentChatTurn, ToolError> {
    session
        .turns
        .iter()
        .find(|turn| {
            turn.turn_id == source_id
                && turn.domain.presentation_source_turn_id.is_none()
                && turn.status == AgentAssistantStatus::Completed
                && turn.outcome.as_ref().is_some_and(|outcome| {
                    !outcome.incomplete
                        && outcome.warning.is_none()
                        && outcome
                            .answer
                            .as_deref()
                            .is_some_and(|answer| !answer.trim().is_empty())
                })
        })
        .ok_or_else(source_unavailable)
}

/// Apply the additional deliverable to the original Goal in the same acceptance
/// transaction that appends the pending production turn.
pub fn source_goal(
    session: &mut AgentChatSession,
    source_id: Option<&str>,
) -> Result<Option<String>, ToolError> {
    let Some(source_id) = source_id else {
        return Ok(None);
    };
    let goal_id = source(session, source_id)?
        .goal_ref
        .as_ref()
        .ok_or_else(source_unavailable)?
        .id
        .clone();
    let goal = session
        .goals
        .iter_mut()
        .find(|goal| {
            goal.id == goal_id && matches!(goal.status, GoalStatus::Open | GoalStatus::Completed)
        })
        .ok_or_else(source_unavailable)?;
    if goal.status == GoalStatus::Completed {
        goal.status = GoalStatus::Open;
        goal.revision += 1;
    }
    goal.require_presentation(source_id);
    Ok(Some(goal_id))
}

pub(super) fn prepare_message(
    user: &user_runtime::UserRuntime,
    workspace: &reader_workspace::ReaderWorkspace,
    request: &Value,
    message: &mut String,
) -> Result<(), ToolError> {
    if request["presentation_source_turn_id"].is_null() {
        if presentation_requested(request)? {
            message.push_str("\n\nFirst deliver the reader's complete explanation in ordinary text, checking the relevant original source and citing it. The Reader schedules presentation authoring in a separate turn after this answer has been saved.");
        }
        return Ok(());
    }
    let source_id = request["presentation_source_turn_id"]
        .as_str()
        .ok_or_else(source_unavailable)?;
    if presentation_requested(request)?
        || request["client_request_id"]
            .as_str()
            .is_none_or(|id| id.trim().is_empty())
        || request["session_id"].as_str().is_none()
        || !request["goal_action"].is_null()
    {
        return Err(user_storage_paths::error(
            "PRESENTATION_REQUEST_INVALID",
            "validation",
            "制作请求需要正文、聊天及请求标识",
        ));
    }
    let session = user
        .agent_history
        .sessions
        .iter()
        .find(|session| Some(session.id.as_str()) == workspace.selected_chat.as_deref())
        .ok_or_else(source_unavailable)?;
    let turn = source(session, source_id)?;
    if turn.published_book_ref.as_ref() != workspace.publication.as_ref().map(|p| &p.reference)
        || turn
            .published_book_ref
            .as_ref()
            .map(|p| &p.book_id)
            .unwrap_or(&session.book_id)
            != &workspace.book.base.book_id
    {
        return Err(source_unavailable());
    }
    let basis = json!({"original_question":turn.user, "saved_answer":turn.outcome.as_ref().and_then(|o| o.answer.as_ref()),
        "source_bindings":turn.source_bindings});
    message.push_str(&format!("\n\nCreate the presentation for this already delivered explanation: {basis}. Re-read the original source needed for this page. Save one specific first action and its observable effect in the entry HTML and readable_content of the same revision. Whenever optimization_2d, discrete_update, compare_curves, or process_steps fits the core relationship (and always on text-only models), deliver in one call via presentation.author(operation=\"compile_template\") with observed source_ref_ids. Use custom HTML (prepare -> write -> preview -> deliver, performing the first action in preview and inspecting screenshots) only when custom visuals outside those four verified engines are required."));
    Ok(())
}
