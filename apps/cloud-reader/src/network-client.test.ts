// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@understand-book/web/reader/api';
import { network, installIdentity, installWorkspace, forgetNetwork, bindSceneApi, readerKey, type NetworkWorkspace } from './network-context';
import { admissionSnapshot, networkFetch, networkRequest, recoverSubmissions, pendingSubmissions, unconfirmedSubmissions, workspaceAction, retrySubmission, recoverWorkspaceBinding } from './network-client';
import { readReaderSurfacePreference, writeReaderSurfacePreference } from '@understand-book/web/reader/reader-surface';
const scene = { workspace_id: 'w', generation: 2, revision: 3, selected_chat: 'chat', published_book_ref: { book_id: 'b', publication_id: 'p' }, reader: {} } as NetworkWorkspace;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
beforeEach(() => { sessionStorage.clear(); localStorage.clear(); installIdentity({ user_id: 'A', csrf_token: 'csrf-A' }); installWorkspace(scene); });
afterEach(() => { vi.unstubAllGlobals(); network.value = { ...network.value, enabled: false }; });
describe('MU8 authorized browser context', () => {
  it('previews a follow-up without installing its workspace snapshot and creates without switching chats', async () => {
    const nodes = [{ session_id:'chat' }, { session_id:'child', origin:{ parent_session_id:'chat' } }];
    const fetch = vi.fn(async (url: string, options: RequestInit) => {
      if (url === '/api/workspaces/w/chat/follow-ups') {
        expect(JSON.parse(String(options.body))).toMatchObject({ session_id:'chat', generation:2 });
        return json({ ...scene, revision:1, result:{ nodes } });
      }
      if (url === '/api/workspaces/w') return json(scene);
      if (url === '/api/workspaces/w/chat/follow-ups/create') {
        expect(JSON.parse(String(options.body))).toMatchObject({ parent_session_id:'chat', client_request_id:'question-key' });
        return json({ ...scene, result:{ session_id:'child' } });
      }
      throw new Error('Unexpected request ' + url);
    });
    vi.stubGlobal('fetch', fetch);
    expect(await networkRequest('GET','/agent/follow-ups?session_id=chat')).toEqual({ nodes });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(network.value.workspace?.revision).toBe(3);
    expect(await networkRequest('POST','/agent/follow-ups',{parent_session_id:'chat',client_request_id:'question-key'})).toEqual({session_id:'child'});
    expect(network.value.workspace?.selected_chat).toBe('chat');
  });
  it('reads learning tasks with GET and selects through the stamped workspace write while returning only its task result', async () => {
    const task = { learning_workspace_id: 'learning', published_book_ref: scene.published_book_ref,
      course_run_id: 'course-run', chat_session_id: 'chat', selected_at: 10, kind: 'course', title: '继续原问题',
      status: 'active', lesson_id: 'lesson', stage: 'explanation', closed_book_id: null, question: '为什么？', message: null };
    const tasks = { tasks: [task] }, selected = { task }, fresh = { ...scene, revision: 7 };
    const fetch = vi.fn(async (url: string, options: RequestInit) => {
      if (url === '/api/workspaces/w/learning-task' && options.method === 'GET') return json(tasks);
      if (url === '/api/workspaces/w' && options.method === 'GET') return json(fresh);
      if (url === '/api/workspaces/w/learning-task' && options.method === 'POST') return json({ ...fresh, result: selected });
      throw new Error(`Unexpected ${options.method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);

    await expect(api.learningTasks()).resolves.toEqual(tasks);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: 'GET' });
    expect(fetch.mock.calls[0][1].body).toBeUndefined();
    expect(network.value.workspace?.revision).toBe(3);

    await expect(api.selectLearningTask({ course_run_id: 'course-run', chat_session_id: 'chat' })).resolves.toEqual(selected);
    expect(fetch.mock.calls.map(([url, options]) => `${options.method} ${url}`)).toEqual([
      'GET /api/workspaces/w/learning-task', 'GET /api/workspaces/w', 'POST /api/workspaces/w/learning-task',
    ]);
    const write = fetch.mock.calls[2][1];
    expect(JSON.parse(String(write.body))).toEqual({ course_run_id: 'course-run', chat_session_id: 'chat',
      attachment_id: network.value.attachment, generation: 2, expected_revision: 7 });
    expect(write.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-A' });
    expect(network.value.workspace?.revision).toBe(7);
  });

  it('does not submit when the browser cannot retain the recovery key', async () => {
    const setItem = sessionStorage.setItem.bind(sessionStorage);
    vi.spyOn(sessionStorage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('understand-book:pending:')) throw new DOMException('full', 'QuotaExceededError');
      setItem(key, value);
    });
    const fetch = vi.fn(async () => json(scene));
    vi.stubGlobal('fetch', fetch);
    await expect(api.agentRunCreate('原问题仍可编辑')).rejects.toMatchObject({ status: 400, errorCode: 'SUBMISSION_STORAGE_FAILED' });
    expect(fetch.mock.calls).toHaveLength(1);
    expect(pendingSubmissions()).toEqual([]);
    vi.restoreAllMocks();
  });
  it('clears an HTML 413 rejection and allows the next question', async () => {
    let rejectImage = true;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/agent/runs')) {
        if (rejectImage) return new Response('<html><h1>413 Request Entity Too Large</h1></html>', { status: 413 });
        return json({ turn_id: 'next-answer', session_id: 'chat', book_id: 'b', dispatch_state: 'completed' });
      }
      if (url.includes('client_request_id=')) return json({ error_code: 'OBJECT_NOT_FOUND' }, 404);
      return json(scene);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(api.agentRunCreate('这里做一个和声分析', { music_question: { image: { png_base64: 'large-image' } } as never }))
      .rejects.toMatchObject({ status: 413, errorCode: 'HTTP_413', message: '图片或附件过大，请缩小后重新发送。' });
    expect(pendingSubmissions()).toEqual([]);
    rejectImage = false;
    await expect(api.agentRunCreate('问另一个问题')).resolves.toMatchObject({ turn_id: 'next-answer' });
    expect(pendingSubmissions()).toEqual([]);
  });
  it('recovers an HTML gateway failure by the original key without duplicating the question', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.includes('client_request_id=')) return json({ turn_id: 'accepted', session_id: 'chat', book_id: 'b', dispatch_state: 'completed' });
      if (url.endsWith('/agent/runs')) return new Response('<html>502 Bad Gateway</html>', { status: 502 });
      return json(scene);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(api.agentRunCreate('原问题')).resolves.toMatchObject({ turn_id: 'accepted' });
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/agent/runs'))).toHaveLength(1);
    expect(pendingSubmissions()).toEqual([]);
  });
  it('clears a previously stuck image submission when its explicit retry is rejected', async () => {
    sessionStorage.setItem('understand-book:pending:A:old-image', JSON.stringify({ key: 'old-image', workspace: 'w', body: { session_id: 'chat', message: '原问题' } }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('client_request_id=')
      ? json({ error_code: 'OBJECT_NOT_FOUND' }, 404)
      : new Response('<html>413 Request Entity Too Large</html>', { status: 413 })));
    await expect(retrySubmission('old-image')).rejects.toMatchObject({ status: 413 });
    expect(pendingSubmissions()).toEqual([]);
  });
  it('transcribes with current scene authority and an abort signal without changing the workspace revision', async () => {
    const fetch = vi.fn(async () => json({ result: { text: '我的思路', duration_ms: 1200 } }));
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    await expect(api.voiceTranscribe({ audio: 'YXVkaW8=', mime_type: 'audio/webm', locale: 'zh-CN' }, controller.signal)).resolves.toMatchObject({ text: '我的思路' });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/workspaces/w/reader/voice-transcribe');
    expect(JSON.parse(String(init.body))).toMatchObject({ generation: 2, expected_revision: 3, attachment_id: network.value.attachment });
    expect(init.signal).toBe(controller.signal);
    expect(network.value.workspace?.revision).toBe(3);
  });
  it('preserves an intentional null guidance result without returning the workspace envelope', async () => {
    const fetch = vi.fn(async () => json({ result: null }));
    vi.stubGlobal('fetch', fetch);
    await expect(api.readingGuidance({ purpose: 'followup', scope: 'material', quote: '', material_title: '当前材料',
      scope_label: '整份材料', known_intent: '', medium: 'text', locale: 'zh-CN' })).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(network.value.workspace?.revision).toBe(3);
  });
  it('keeps an absent closed-book practice null when a first learner opens a course', async () => {
    const fetch=vi.fn(async(url:string)=>url.endsWith('/tutor/closed-book') ? json({...scene,revision:4,result:null}) : json(scene));
    vi.stubGlobal('fetch',fetch);
    await expect(api.closedBook({action:'state',chat_session_id:'chat'})).resolves.toBeNull();
    expect(network.value.workspace?.revision).toBe(4);
  });
  it('routes thinkingCoach state/step via workspaceRead and control mutations via workspaceAction', async () => {
    const envelope = {
      session: { id: 'coach-1', chat_session_id: 'chat', source_id: 'b', source_revision: 'rev1', revision: 1, mode: 'coach', status: 'selecting_task', can_resume: false, pinned_intermediates: [], assisted: false, halted_or_aborted: false, visible_turn_ids: [], draft: '' },
      messages: [],
      readiness: { source_id: 'b', source_revision: 'rev1', decision: { track: 'quantitative_challenge', anchor_lids: ['1.1'], heading: '§1.1', summary_cues: ['KKT'] } },
      patterns: [],
    };
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/workspaces/w/tutor/thinking-coach') {
        const body = JSON.parse(String(init?.body));
        if (body.action === 'state') {
          expect(body).toMatchObject({ action: 'state', generation: 2, expected_revision: 3 });
          return json({ ...scene, revision: 3, result: envelope });
        }
        expect(body).toMatchObject({ action: 'set_mode', mode: 'coach', generation: 2, expected_revision: 3 });
        return json({ ...scene, revision: 4, result: envelope });
      }
      if (url === '/api/workspaces/w/tutor/coach-step') {
        expect(JSON.parse(String(init?.body))).toMatchObject({ step_kind: 'start_book_challenge', operation_id: 'op-step', revision: 1, generation: 2, expected_revision: 4 });
        return json({ result: { ...envelope, session: { ...envelope.session, revision: 2, status: 'executing_task' } } });
      }
      return json(scene);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(api.thinkingCoach({ action: 'state', chat_session_id: 'chat' })).resolves.toEqual(envelope);
    expect(network.value.workspace?.revision).toBe(3);
    await expect(api.thinkingCoach({ action: 'set_mode', mode: 'coach', chat_session_id: 'chat', operation_id: 'op-mode', revision: 0 })).resolves.toEqual(envelope);
    expect(network.value.workspace?.revision).toBe(4);
    await expect(api.thinkingCoachStep({ step_kind: 'start_book_challenge', chat_session_id: 'chat', operation_id: 'op-step', revision: 1 })).resolves.toMatchObject({ session: { revision: 2, status: 'executing_task' } });
    expect(network.value.workspace?.revision).toBe(4);
  });
  it('admits the first whole-board question once into the chat created for it', async () => {
    installWorkspace({ ...scene, selected_chat: null });
    let current = { ...scene, selected_chat: null } as NetworkWorkspace;
    const requests: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/chat/new')) { current = { ...scene, generation: 3, selected_chat: 'first-board-chat' }; return json(current); }
      if (url.endsWith('/agent/runs')) {
        requests.push(JSON.parse(String(init?.body)));
        return json({ turn_id: 'board-answer', session_id: current.selected_chat, book_id: 'b', dispatch_state: 'completed' });
      }
      return json(current);
    });
    vi.stubGlobal('fetch', fetch);
    const context = { board_id: 'empty-board', board_revision: 1 };
    expect(await api.agentRunCreate('请画出状态与上下文的关系', { session_id: '', client_request_id: 'first-board-question', board_follow_up: context })).toMatchObject({ turn_id: 'board-answer', session_id: 'first-board-chat' });
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/chat/new'))).toHaveLength(1);
    expect(requests).toEqual([expect.objectContaining({ session_id: 'first-board-chat', client_request_id: 'first-board-question', board_follow_up: context })]);
    expect(pendingSubmissions()).toEqual([]);
  });
  it('rejects a real chat change after first-board initialization without sending its captured question', async () => {
    installWorkspace({ ...scene, selected_chat: null });
    let created = false;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/chat/new')) { created = true; return json({ ...scene, generation: 3, selected_chat: 'created' }); }
      return json(created ? { ...scene, generation: 3, selected_chat: 'changed-elsewhere' } : { ...scene, selected_chat: null });
    });
    vi.stubGlobal('fetch', fetch);
    await expect(api.agentRunCreate('保留我的问题', { session_id: '', client_request_id: 'captured', board_follow_up: { board_id: 'board', board_revision: 1 } })).rejects.toMatchObject({ errorCode: 'CHAT_SELECTION_CHANGED' });
    expect(fetch.mock.calls.some(([url]) => url.endsWith('/agent/runs'))).toBe(false);
    expect(network.value.workspace?.selected_chat).toBe('changed-elsewhere');
    expect(pendingSubmissions()).toEqual([]);
  });
  it('recovers a board question with the exact captured target and request key', async () => {
    const input = { session_id: 'chat', client_request_id: 'wb2-question', board_follow_up: { board_id: 'board-A', board_revision: 8, item_id: 'point-A', block_id: 'block-A' } };
    let saved: unknown;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('client_request_id=')) return json({ turn_id: 'board-answer', session_id: 'chat', book_id: 'b', dispatch_state: 'completed' });
      if (url.endsWith('/agent/runs')) { saved = JSON.parse(String(init?.body)); throw new Error('response lost'); }
      return json(scene);
    }));
    expect(await api.agentRunCreate('解释这一点', input)).toMatchObject({ turn_id: 'board-answer' });
    expect(saved).toMatchObject({ ...input, message: '解释这一点' });
    expect(pendingSubmissions()).toEqual([]);
  });
  it('bounds a stalled video draft request without submitting or automatically retrying it', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((_, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true });
      }));
      vi.stubGlobal('fetch', fetch);
      const save = api.videoDraft({ window_id: 'window', action: 'save', draft: { message: 'question', context: {} as never } });
      const rejected = expect(save).rejects.toThrow('视频提问保存超时，请重试。');
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][0]).toBe('/api/workspaces/w/reader/video_draft');
      expect(pendingSubmissions()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('saves video drafts in one round trip and refreshes only an explicit revision conflict', async () => {
    let conflict = false;
    const calls: string[] = [];
    const draft = { message: 'question', context: { draft_id: 'video-draft' } };
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      calls.push(`${options.method} ${url}`);
      if (options.method === 'GET') return json({ ...scene, revision: 5 });
      if (conflict) { conflict = false; return json({ error_code: 'WORKSPACE_REVISION_CONFLICT' }, 409); }
      const input = JSON.parse(String(options.body));
      expect(input.draft).toEqual(draft);
      return json({ ...scene, revision: input.expected_revision + 1, result: { draft } });
    }));
    const input = { window_id: 'window', action: 'save' as const, draft: draft as never };
    expect(await api.videoDraft(input)).toEqual({ draft });
    expect(calls).toEqual(['POST /api/workspaces/w/reader/video_draft']);
    conflict = true; calls.length = 0;
    await api.videoDraft(input);
    expect(calls).toEqual(['POST /api/workspaces/w/reader/video_draft', 'GET /api/workspaces/w', 'POST /api/workspaces/w/reader/video_draft']);
    expect(network.value.workspace?.revision).toBe(6);
  });

  it.each([false, true])('SE5 routes all feedback operations with the current attachment (linked=%s)', async linked => {
    installWorkspace(scene, linked ? 'linked-attachment' : 'parent-attachment', linked);
    const reference = { presentation_id: 'p', revision: 2 };
    const selection = { choice: 'like' as const, reasons: [], comment: '' };
    const receipt = { session_id: 'chat', turn_id: 't', reference, state_revision: 3, saved_state_ref: 'saved' };
    const feedback = { session_id: 'chat', turn_id: 't', reference, feedback_revision: 4, selection, saved_state: receipt, created_at: 'now', updated_at: 'now' };
    const fetch = vi.fn(async (url: string, options: RequestInit) => json(options.method === 'GET' ? scene : { ...scene, result: feedback }));
    vi.stubGlobal('fetch', fetch);
    expect(await api.presentationFeedbackRead('chat', 't', reference)).toEqual(feedback);
    expect(await api.presentationFeedbackSet('chat', 't', reference, selection)).toEqual(feedback);
    expect(await api.presentationFeedbackClear('chat', 't', reference)).toEqual(feedback);
    expect(await api.presentationFeedbackAttachState('chat', 't', reference, 4, receipt)).toEqual(feedback);
    const posts = fetch.mock.calls.filter(([, options]) => options.method === 'POST');
    expect(posts.map(([url]) => url)).toEqual(['read', 'set', 'clear', 'attach_state'].map(op => `/api/workspaces/w/presentation/feedback/${op}`));
    for (const [, options] of posts) {
      expect(JSON.parse(String(options.body))).toMatchObject({ session_id: 'chat', turn_id: 't', reference,
        attachment_id: linked ? 'linked-attachment' : 'parent-attachment', generation: 2, expected_revision: 3 });
      expect(options.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-A' });
    }
    expect(JSON.parse(String(posts[1][1].body)).selection).toEqual(selection);
    expect(JSON.parse(String(posts[3][1].body))).toMatchObject({ feedback_revision: 4, saved_state: receipt });
    expect(network.value.workspace).toMatchObject(scene);
  });
  it('keeps the original choice head and key on lost-response recovery', async () => {
    const input = { session_id:'chat', client_request_id:'tc5-choice', expected_chat_head:'original', teaching_choice:{delivery_ref:'delivery',option_id:'compare'} };
    let saved: any;
    const fetch=vi.fn(async (url: string, init?: RequestInit) => {
      if(url.includes('client_request_id=')) return json({turn_id:'accepted',session_id:'chat',book_id:'b',dispatch_state:'completed'});
      if(url.endsWith('/agent/runs')) {saved=JSON.parse(String(init?.body)); throw new Error('lost');}
      return json(scene);
    });
    vi.stubGlobal('fetch',fetch);
    expect(await api.agentRunCreate('',input)).toMatchObject({turn_id:'accepted'});
    expect(saved).toMatchObject(input); expect(pendingSubmissions()).toEqual([]);
    expect(fetch.mock.calls.filter(([url])=>url.endsWith('/agent/runs'))).toHaveLength(1);
  });
  it('rejects a typed action captured in a different chat before posting it', async () => {
    const fetch=vi.fn(async () => json(scene)); vi.stubGlobal('fetch',fetch);
    await expect(api.agentRunCreate('',{session_id:'old-chat',client_request_id:'tc5-old',entry_action:'clarify_answer',answer_ref:{turn_id:'old-answer'},expected_chat_head:'old-answer'})).rejects.toMatchObject({errorCode:'CHAT_SELECTION_CHANGED'});
    expect(fetch).toHaveBeenCalledTimes(1); expect(pendingSubmissions()).toEqual([]);
  });

  it('checks the exact comparison attempt on a lost response before retrying the same expression', async () => {
    const input = { entry_action: 'explain_back' as const, session_id: 'chat', answer_ref: { turn_id: 'explanation' },
      teach_back_reply: {kind:'dispute_interpretation' as const, round_id:'tb:earlier', row_id:'reason'},
      expression_id: 'expression', client_request_id: 'expression', operation_id: 'second-attempt', retry_of: 'original-turn' };
    let accepted = false;
    const posts: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('client_request_id=')) {
        expect(url).toContain('client_request_id=expression&operation_id=second-attempt');
        return accepted ? json({ turn_id: 'original-turn', session_id: 'chat', book_id: 'b' }) : json({ error_code: 'OBJECT_NOT_FOUND' }, 404);
      }
      if (url.endsWith('/agent/runs')) {
        posts.push(JSON.parse(String(init?.body)));
        accepted = posts.length === 2;
        throw new Error('response lost');
      }
      return json(scene);
    }));
    await expect(api.agentRunCreate('我的原话', input)).rejects.toThrow('response lost');
    expect(pendingSubmissions().map(item => item.key)).toEqual(['expression']);
    await retrySubmission('expression');
    expect(posts).toHaveLength(2);
    expect(posts[0].teach_back_reply).toEqual(input.teach_back_reply);
    expect(posts[0]).toEqual(posts[1]);
    expect(pendingSubmissions()).toEqual([]);
  });
  it('keeps the follow-up first question bound to its captured child across the workspace refresh', async () => {
    const fetch = vi.fn(async () => json({ ...scene, selected_chat:'parent-chat' }));
    vi.stubGlobal('fetch',fetch);
    await expect(api.agentRunCreate('Which students?', {
      session_id:'chat',client_request_id:'follow-start',expected_chat_head:null
    })).rejects.toMatchObject({errorCode:'CHAT_SELECTION_CHANGED'});
    expect(fetch).toHaveBeenCalledOnce();
    expect(pendingSubmissions()).toEqual([]);
  });
  it('preserves the purpose, captured scope and original head when a submission response is lost', async () => {
    const input = { session_id: 'chat', client_request_id: 'learning-purpose-exam', expected_chat_head: 'previous-turn',
      entry_action: 'learn_with_purpose' as const, learning_purpose: 'exam' as const, chapter_lid: '1',
      source_id: 'b', source_revision: 'source-revision', question_quote: null };
    let saved: unknown;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('client_request_id=')) return json({ turn_id: 'accepted-purpose', session_id: 'chat', book_id: 'b', dispatch_state: 'completed' });
      if (url.endsWith('/agent/runs')) { saved = JSON.parse(String(init?.body)); throw new Error('response lost'); }
      return json(scene);
    });
    vi.stubGlobal('fetch', fetch);
    expect(await api.agentRunCreate('', input)).toMatchObject({ turn_id: 'accepted-purpose' });
    expect(saved).toMatchObject(input);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/agent/runs'))).toHaveLength(1);
    expect(pendingSubmissions()).toEqual([]);
  });
  it('reads a source window without blocking reader writes or reinstalling its older workspace revision', async () => {
    let release!: (value: Response) => void;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/boards/source.read')) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ board_id: 'board', item_id: 'item', source_ref_id: 'source', anchor_lid: '2.3', direction: 'after', expected_revision: 3 });
        return new Promise<Response>(resolve => { release = resolve; });
      }
      return json({ ...scene, revision: 4 });
    });
    vi.stubGlobal('fetch', fetch);
    const read = api.boardSourceRead({ board_id: 'board', item_id: 'item', source_ref_id: 'source', anchor_lid: '2.3', direction: 'after' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const write = workspaceAction('checkpoint');
    await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/checkpoint'))).toBe(true));
    await write;
    release(json({ ...scene, result: { source_ref_id: 'source', segments: [], source_lid: '1.2', focus_lid: '2.4', previous_lid: null, next_lid: null } }));
    await expect(read).resolves.toMatchObject({ source_ref_id: 'source', focus_lid: '2.4' });
    expect(network.value.workspace?.revision).toBe(4);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/boards/source.read'))).toHaveLength(1);
  });
  it.each(['selection.translate', 'guidance'])('does not put %s in the reader write queue', async action => {
    let release!: (value: Response) => void;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith(`/reader/${action}`)) return new Promise<Response>(resolve => { release = resolve; });
      return json(scene);
    });
    vi.stubGlobal('fetch', fetch);
    const translation = action === 'guidance'
      ? api.readingGuidance({ purpose: 'welcome', scope: 'material', quote: '', material_title: 'Book', scope_label: 'Book', known_intent: '', medium: 'text', locale: 'zh-CN' })
      : api.pdfSelectionTranslate({ status: 'resolved', raw_quote: 'X', resolved_quote: 'X', ranges: [{ lid: '1.1', range: { start: 0, end: 1 } }] });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(fetch).toHaveBeenCalledTimes(1);
    const write = workspaceAction('checkpoint');
    await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/checkpoint'))).toBe(true));
    const result = action === 'guidance' ? { question: '想读什么？', draft: '我想读懂这一节。' } : { translation_markdown: '译文', target_locale: 'zh-CN' };
    release(json({ result }));
    await expect(translation).resolves.toMatchObject(result);
    await write;
  });
  it('preserves reader commands across a chat change while rejecting old responses and old chat commands', async () => {
    const reader = bindSceneApi(api, readerKey), chat = bindSceneApi(api);
    const initialReader = readerKey();
    let release!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/library')) return new Promise<Response>(resolve => { release = resolve; });
      if (url.endsWith('/chat/new')) return json({ ...scene, generation: 3, selected_chat: 'new' });
      if (url.endsWith('/memory/recall')) return json({ result: [] });
      return json(scene);
    }));
    const oldResponse = networkFetch('GET', '/library');
    const rejected = expect(oldResponse).rejects.toMatchObject({ errorCode: 'CLIENT_CONTEXT_STALE' });
    await workspaceAction('chat/new');
    expect(readerKey()).toBe(initialReader);
    release(json({ stale: true })); await rejected;
    expect(() => chat.recall()).toThrow('阅读现场已切换');
    expect(() => chat.recall()).toThrow(ApiError);
    expect(await reader.recall()).toEqual([]);
    // Revision-only updates must not undo the preserved Reader identity.
    installWorkspace({ ...network.value.workspace!, revision: 6 });
    expect(readerKey()).toBe(initialReader);
    installWorkspace({ ...network.value.workspace!, generation: 4 });
    expect(() => reader.recall()).toThrow('阅读现场已切换');
  });

  it('reads Tutor admission from the selected publication independently of teaching completeness', async () => {
    const fetch = vi.fn(async () => json({ status: 'ready', teaching_assets: { status: 'preparing' } }));
    vi.stubGlobal('fetch', fetch);
    expect(await api.tutorReadiness()).toMatchObject({ status: 'ready', teaching_assets: { status: 'preparing' } });
    expect(fetch.mock.calls[0]).toEqual(['/api/books/b/publications/p/tutor_readiness', expect.objectContaining({ method: 'GET' })]);
  });
  it('reattaches an evicted workspace before installing its new generation, then history reads succeed', async () => {
    const requests: string[] = [];
    let attached = false;
    const cold = { ...scene, generation: 3, revision: 4 };
    const restored = { ...cold, generation: 4, revision: 5 };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      requests.push(`${init.method} ${url}`);
      if (init.method === 'GET') return json(cold);
      if (url.endsWith('/attach')) {
        expect(network.value.workspace?.generation).toBe(2);
        expect(JSON.parse(String(init.body))).toMatchObject({ generation: 3, expected_revision: 4, attachment_id: network.value.attachment });
        attached = true; return json(restored);
      }
      expect(url).toBe('/api/workspaces/w/chat/history');
      return attached ? json({ result: { active_session_id: 'chat' } }) : json({ error_code: 'WORKSPACE_STALE' }, 409);
    }));
    await expect(api.agentHistory()).rejects.toMatchObject({ errorCode: 'WORKSPACE_STALE' });
    await Promise.all([recoverWorkspaceBinding(), recoverWorkspaceBinding()]);
    expect(network.value.workspace).toEqual(restored);
    expect(await api.agentHistory()).toEqual({ active_session_id: 'chat' });
    expect(requests.filter(r => r.endsWith('/attach'))).toHaveLength(1);
    expect(requests.some(r => r.includes('/agent/runs'))).toBe(false);
  });
  it('does not reattach a linked window or install a recovery response after an account switch', async () => {
    installWorkspace(scene, 'linked', true);
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    await expect(recoverWorkspaceBinding()).rejects.toMatchObject({ errorCode: 'WORKSPACE_STALE' });
    expect(fetch).not.toHaveBeenCalled();
    installWorkspace(scene, 'parent', false);
    let release!: (response: Response) => void;
    fetch.mockImplementation(() => new Promise<Response>(resolve => { release = resolve; }));
    const recovery = recoverWorkspaceBinding();
    await new Promise(resolve => setTimeout(resolve, 0));
    installIdentity({ user_id: 'B', csrf_token: 'csrf-B' });
    release(json(scene));
    await expect(recovery).rejects.toMatchObject({ errorCode: 'CLIENT_CONTEXT_STALE' });
    expect(network.value.workspace).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('reads recap with its exact cutoff through the private GET route without workspace writes', async () => {
    const fetch = vi.fn(async () => json({ session_id: 'chat:1', through_seq: 17 }));
    vi.stubGlobal('fetch', fetch);
    expect(await api.sessionRecap('chat:1', 17)).toMatchObject({ through_seq: 17 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]).toEqual(['/api/agent/history/recap?session_id=chat%3A1&through_seq=17', expect.objectContaining({ method: 'GET' })]);
  });
  it('preserves publication cover URLs in the reader book picker', async () => {
    const cover = { kind: 'pdf', url: '/api/books/b/publications/p/pdf/original' };
    vi.stubGlobal('fetch', vi.fn(async () => json({ books: [{ published_book_ref: scene.published_book_ref, cover }] })));
    expect((await api.bookLibrary()).books[0]).toMatchObject({ cover, dir: JSON.stringify(scene.published_book_ref), route: 'reader' });
  });
  it('reads with one request while a write waits and never rolls back its newer revision', async () => {
    let releaseWrite!: (value: Response) => void;
    let releaseRead!: (value: Response) => void;
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      calls.push(url);
      if (url.endsWith('/memory/recall')) return new Promise<Response>(resolve => { releaseRead = resolve; });
      if (url.endsWith('/checkpoint')) return Promise.resolve(json({ ...scene, revision: 5 }));
      return new Promise<Response>(resolve => { releaseWrite = resolve; });
    }));
    const write = workspaceAction('checkpoint');
    await new Promise(resolve => setTimeout(resolve, 0));
    const read = api.recall();
    expect(calls).toEqual(['/api/workspaces/w', '/api/workspaces/w/memory/recall']);
    releaseWrite(json({ ...scene, revision: 4 }));
    await write;
    releaseRead(json({ ...scene, revision: 3, result: [] }));
    expect(await read).toEqual([]);
    expect(network.value.workspace?.revision).toBe(5);
  });
  it('rejects a late A response after B signs in and blocks retained A component commands', async () => {
    let release!: (value: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
    const bound = bindSceneApi(api);
    const old = networkFetch('GET', '/library');
    forgetNetwork(); installIdentity({ user_id: 'B', csrf_token: 'csrf-B' }); installWorkspace(scene);
    release(json({ secret: 'A' }));
    await expect(old).rejects.toMatchObject({ errorCode: 'CLIENT_CONTEXT_STALE' });
    expect(() => bound.recall()).toThrow('阅读现场已切换');
  });
  it('reads the exact question snapshot without restoring it; only explicit restore writes', async () => {
    const receipt = { session_id: 'chat', turn_id: 't', reference: { presentation_id: 'p', revision: 2 }, state_revision: 3, saved_state_ref: 'saved' };
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      calls.push(url.replace('/api/workspaces/w', '') || 'workspace');
      if (options.method === 'GET') return json(scene);
      expect(JSON.parse(String(options.body)).saved_state).toEqual(receipt);
      return json({ ...scene, result: { restored_state: { visible_step: '尾声' } } });
    }));
    expect((await api.presentationRead('chat', 't', receipt.reference, receipt)).restored_state?.visible_step).toBe('尾声');
    expect(calls).toEqual(['/presentation/read']);
    calls.length = 0;
    await api.presentationRestore(receipt);
    expect(calls).toEqual(['workspace', '/presentation/restore', '/presentation/read']);
  });
  it('only exposes a recovery action after both the original POST and its receipt lookup fail', async () => {
    let failPost!: (error: Error) => void;
    const post = new Promise<Response>((_, reject) => { failPost = reject; });
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      requests.push(`${options.method} ${url}`);
      if (url === '/api/workspaces/w') return json(scene);
      if (options.method === 'POST') return post;
      return json({ error_code: 'OBJECT_NOT_FOUND' }, 404);
    }));
    const rejected = expect(api.agentRunCreate('啊')).rejects.toThrow('response lost');
    await vi.waitFor(() => expect(pendingSubmissions()).toHaveLength(1));
    const [original] = pendingSubmissions();
    expect(unconfirmedSubmissions()).toEqual([]);
    await recoverSubmissions();
    expect(requests).toHaveLength(2);
    failPost(new TypeError('response lost'));
    await rejected;
    expect(unconfirmedSubmissions()).toEqual([original]);
    expect(requests.at(-1)).toBe(`GET /api/agent/runs?client_request_id=${original.key}`);
  });
  it('saves the key before POST, discovers a lost response by exact key, never POSTs again', async () => {
    const requests: string[] = [];
    let requestKey = '';
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      requests.push(`${options.method} ${url}`);
      if (url === '/api/workspaces/w') return json(scene);
      if (options.method === 'POST') {
        const input = JSON.parse(String(options.body)); requestKey = input.client_request_id;
        expect(pendingSubmissions()[0].key).toBe(requestKey);
        expect(input).toMatchObject({ generation: 2, expected_revision: 3, session_id: 'chat', published_book_ref: scene.published_book_ref });
        expect(options.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-A' });
        throw new TypeError('response lost');
      }
      expect(url).toContain(`client_request_id=${requestKey}`);
      return json({ turn_id: 'turn', session_id: 'chat', book_id: 'b', dispatch_state: 'queued' });
    }));
    expect(await api.agentRunCreate('question')).toMatchObject({ turn_id: 'turn' });
    await recoverSubmissions();
    expect(requests.filter(r => r.startsWith('POST'))).toHaveLength(1);
    expect(pendingSubmissions()).toEqual([]);
  });
  it('keeps an unconfirmed key across refresh, and logout removes it', async () => {
    sessionStorage.setItem('understand-book:pending:A:key', JSON.stringify({ key: 'key', body: { message: 'original' }, workspace: 'w' }));
    vi.stubGlobal('fetch', vi.fn(async () => json({ error_code: 'OBJECT_NOT_FOUND' }, 404)));
    await recoverSubmissions(); expect(unconfirmedSubmissions()).toHaveLength(1);
    forgetNetwork(); expect(sessionStorage.getItem('understand-book:pending:A:key')).toBeNull();
  });
  it('explicitly retries the original key and clears a definite rejection', async () => {
    const item = { key: 'original', workspace: 'w', body: { message: 'same question', client_request_id: 'original', generation: 1 } };
    sessionStorage.setItem('understand-book:pending:A:original', JSON.stringify(item));
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
      calls.push(options.method!);
      if (options.method === 'GET') return json({ error_code: 'OBJECT_NOT_FOUND' }, 404);
      expect(JSON.parse(String(options.body))).toEqual(item.body);
      return json({ error_code: 'WORKSPACE_STALE' }, 409);
    }));
    await expect(retrySubmission('original')).rejects.toMatchObject({ errorCode: 'WORKSPACE_STALE' });
    expect(calls).toEqual(['GET', 'POST']); expect(pendingSubmissions()).toEqual([]);
  });
  it('uses exact publication URLs and expires an attached page when its parent changes generation', () => {
    expect(api.pdfOriginalUrl()).toBe('/api/books/b/publications/p/pdf/original');
    installWorkspace(scene, 'attached', true);
    installWorkspace({ ...scene, generation: 3 });
    expect(network.value.workspace).toBeNull();
    expect(() => api.pdfOriginalUrl()).toThrow('请先选择材料');
  });
  it('serializes CAS mutations using the latest server revision', async () => {
    let revision = 3;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
      if (options.method === 'GET') return json({ ...scene, revision });
      expect(JSON.parse(String(options.body)).expected_revision).toBe(revision);
      return json({ ...scene, revision: ++revision, result: { ok: true } });
    }));
    await Promise.all([workspaceAction('reader/scroll', { delta: 1 }), workspaceAction('reader/scroll', { delta: 1 })]);
    expect(network.value.workspace?.revision).toBe(5);
  });
  it('rejects commands after generation change without replaying navigation', async () => {
    const fetch = vi.fn(async () => json({ error_code: 'WORKSPACE_STALE' }, 409)); vi.stubGlobal('fetch', fetch);
    await expect(workspaceAction('reader/goto', { lid: '1.1' })).rejects.toMatchObject({ errorCode: 'WORKSPACE_STALE' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('namespaces the same book device preference by user', () => {
    const identity = { bookId: 'b', sourceFingerprint: 's', userId: 'A' };
    writeReaderSurfacePreference(localStorage, identity, 'markdown');
    expect(readReaderSurfacePreference(localStorage, { ...identity, userId: 'B' })).toBeNull();
    expect(readReaderSurfacePreference(localStorage, identity)).toBe('markdown');
  });
});


describe('JL6 workspace effect disposition', () => {
  it('uses the authenticated workspace stamp and returns the server receipt', async () => {
    const receipt = { started: { disposition_id: 'd', effect_id: 'memory:m', action: 'undo' },
      receipt: { disposition_id: 'd', original_object_id: 'm', result_object_id: null, error: null } };
    const fetch = vi.fn(async (url: string, options: RequestInit) => {
      if (url === '/api/workspaces/w') return json(scene);
      expect(url).toBe('/api/workspaces/w/agent/effect/dispose');
      expect(JSON.parse(String(options.body))).toMatchObject({ session_id: 'chat', turn_id: 'turn', effect_id: 'memory:m', action: 'undo', generation: 2, expected_revision: 3 });
      expect(options.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-A' });
      return json({ ...scene, revision: 4, result: receipt });
    });
    vi.stubGlobal('fetch', fetch);
    expect(await api.disposeEffect({ session_id: 'chat', turn_id: 'turn', effect_id: 'memory:m', action: 'undo' })).toEqual(receipt);
    expect(network.value.workspace?.revision).toBe(4);
  });
});

it('projects durable board parts from pending, cancelled and failed admissions without a live event buffer', () => {
  const part = { board_id: 'board', commit_id: 'saved-part', before_revision: 1, after_revision: 2, item_ids: ['answer'], block_ids: ['block'], origin_session_id: 'session', origin_turn_id: 'turn', parent_item_id: 'point' };
  for (const dispatch of ['claimed', 'cancelled', 'failed']) {
    const recovered = admissionSnapshot({ book_id: 'b', session_id: 'session', turn_id: 'turn', dispatch_state: dispatch, persistence_state: dispatch === 'claimed' ? 'pending' : dispatch === 'failed' ? 'failed' : 'saved',
      turn: { turn_id: 'turn', user_turn_ordinal: 1, user: '继续解释', question_source_label: null, question_quote: null, status: dispatch === 'claimed' ? 'pending_assistant' : dispatch === 'cancelled' ? 'cancelled' : 'failed', effect_labels: [], board_commits: [part] } });
    expect(recovered.board_commits).toEqual([part]);
    expect(recovered.persistence_state).toBe(dispatch === 'claimed' ? 'pending' : dispatch === 'failed' ? 'failed' : 'saved');
  }
});
