// Replay explicit selections against the resident Reader and the frozen, post-correction profile.
// node evals/answer-quality/recall-selection.mjs <clock-probe.exe> <new-output-dir> [--live-t13]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startProviderRecorder } from '../semantic/provider-recorder.mjs';
import { apiRequest } from '../semantic/server.mjs';

const [, , executable, output, mode] = process.argv;
assert(executable && output && (!mode || mode === '--live-t13'), 'expected probe, new output directory, optional --live-t13');
const exe = path.resolve(executable), out = path.resolve(output), live = mode === '--live-t13';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const saveJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
assert(fs.existsSync(exe), exe);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.mkdirSync(out);
const save = (name, value) => saveJson(path.join(out, name + '.json'), value);
const frozen = path.resolve(process.env.UB_RECALL_FROZEN_PROFILE ?? path.join(root,
  'docs/evidence/resident-reading-companion-20261127/growth-04-immediate-unspoken'));
const { reader_inputs: reader, clock } = readJson(path.join(frozen, 'summary.json'));
const book = path.resolve(process.env.UB_READING_CONTINUATION_BOOK ?? path.join(root,
  'docs/evidence/resident-direct-answer-20261127/library/justin-sun-z-library-sk-1lib-sk-z-lib-sk'));
const primaryBase = readJson(path.join(book, 'base.json'));
const primaryText = fs.readFileSync(path.join(book, 'source.txt'), 'utf8');
const web = path.join(root, 'packages/web/dist');
const at = Date.parse(clock.next_reading_admitted_at);
const preference = '我偏好用一个具体的例子说明。';
const budget = { calls: 0, maximum_calls: 2, reserved_tokens: 0, maximum_tokens: 60000 };
function liveService() {
  const settings = readJson(path.join(frozen, 'profile/settings.json')).model_settings;
  const selected = settings.models.find(m => m.id === settings.bindings.default_model);
  const local = readJson(path.join(process.env.LOCALAPPDATA, 'app.understandbook.local/settings.json'));
  const service = local.model_settings.services.find(s => s.id === selected?.service_id);
  assert(service?.base_url && service.api_key, 'configure the service used by the frozen model');
  return service;
}
const liveModel = live ? liveService() : null;
function readerNotes(messages) {
  const notes = [];
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'system' && message.role !== 'developer') continue;
    const body = message.content;
    if (typeof body !== 'string') continue;
    const snapshot = body.startsWith('runtime_state_snapshot.v1\n');
    const fragments = snapshot ? body.split('\n\nkey=').slice(1) : [];
    const note = body.startsWith('context_fragment.v1\nkey=agent.reader_note\n')
      ? body.split('\ncontent:\n')[1] : fragments.find(part => part.startsWith('agent.reader_note\n'))?.split('\n').slice(1).join('\n');
    if (note) notes.push({ index, body: note.trimEnd(), characters: [...note.trimEnd()].length, lines: note.trimEnd().split('\n').length });
  }
  return notes;
}
function selection(lid) {
  const { span } = primaryBase.lid_nodes.find(node => node.lid === lid);
  const quote = primaryText.slice(span.start, span.end);
  return { lid, quote, status: 'resolved', resolution_basis: 'exact', raw_quote: quote, resolved_quote: quote,
    ranges: [{ lid, range: { start: 0, end: quote.length } }] };
}
function completion(request, content) {
  return { id: 'reading-acceptance-fixture', model: request.model, choices: [{ index: 0,
    finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
}
function observer(request) {
  const input = request.messages.map(m => { try { return JSON.parse(m.content); } catch { return null; } })
    .find(v => v?.observation_facts);
  assert(input);
  return { observations: input.observation_facts.map(fact => ({ fact_ref: fact.fact_ref,
    decision: 'no_new_information', reason: '本次提问没有新增读者自己的解释。' })), reason: '保留冻结的读者表达。' };
}
async function run(label, sourceProfile, message, lid, origin, addPreference = false) {
  const profile = path.join(out, label + '-profile');
  fs.cpSync(sourceProfile, profile, { recursive: true });
  let author = 0;
  const samples = [];
  const recorder = await startProviderRecorder(liveModel?.base_url ?? 'http://127.0.0.1:1', {
    apiKey: liveModel?.api_key,
    beforeSend(request, row) {
      const prompt = request.messages[0]?.content ?? '';
      if (!prompt.startsWith('You are reading with someone who has a question of their own.')) return;
      author++;
      const entry = { ordinal: row.ordinal, request: row.request, note: readerNotes(request.messages) };
      samples.push(entry);
      save(label + '-author-' + author, entry);
      if (label !== 't13' || !live) return;
      if (author === 1) {
        const observed = entry.note.map(note => note.body).join('\n');
        for (const required of [reader.correction, reader.mistake, 'after seeing a comparison', 'after earlier help']) {
          assert(observed.includes(required), 'T13 frozen observation did not reach the author');
        }
        assert(JSON.stringify(row.request.messages).includes(selection('35.2').quote), 'selected source did not reach author');
      }
      assert.equal(request.max_tokens, 8192);
      const upper = Buffer.byteLength(JSON.stringify(request)) + request.max_tokens + 1024;
      if (budget.calls >= budget.maximum_calls || budget.reserved_tokens + upper > budget.maximum_tokens) {
        return 'T13_REAL_SAMPLING_LIMIT';
      }
      budget.calls++;
      budget.reserved_tokens += upper;
      save('t13-forwarded', budget);
    },
    intercept(request) {
      const prompt = request.messages[0]?.content ?? '';
      if (prompt.startsWith('You are reading with someone who has a question of their own.')) {
        if (label === 't13' && live) return null;
        return completion(request, '这是用于核验本轮阅读输入的固定回包。');
      }
      if (prompt.startsWith('你整理 Understand Book')) return completion(request, JSON.stringify(observer(request)));
      if (prompt.startsWith('You extract durable reader-profile')) return completion(request, '{"candidates":[]}');
      throw Error('Unexpected workflow: ' + prompt.slice(0, 90));
    },
  });
  const settings = readJson(path.join(profile, 'settings.json'));
  for (const service of settings.model_settings.services) {
    service.base_url = recorder.url;
    service.api_key = 'loopback-only';
  }
  for (const model of settings.model_settings.models) model.output_token_limit = 8192;
  saveJson(path.join(profile, 'settings.json'), settings);
  const host = spawn(exe, [profile, book, web], { cwd: profile, windowsHide: true, stdio: 'pipe', env: {
    ...process.env, UNDERSTAND_BOOK_LOCAL_DATA_DIR: profile, UNDERSTAND_BOOK_WEB_DIST: web,
    LANGSMITH_TRACING: 'false', UB_OBSERVABILITY_MODE: 'off', OPENCODE_BASE_URL: recorder.url, OPENCODE_API_KEY: 'local',
  } });
  const done = once(host, 'exit');
  host.stderr.on('data', bytes => fs.appendFileSync(path.join(out, label + '-host.log'), bytes));
  const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  try {
    const { url } = JSON.parse((await lines.next()).value);
    const api = (route, body) => apiRequest(url, route, body, body === undefined ? 'GET' : 'POST');
    if (!origin) await api('agent/new', {});
    const chat = (await api('agent/history')).current;
    if (origin) assert.equal(chat.turns.at(-1)?.turn_id, origin);
    else assert.equal(chat.turns.length, 0);
    if (addPreference) {
      const action = { kind: 'remember', operation_id: 't14-confirmed-preference', evidence_text: preference,
        fact: { scope_kind: 'book', applicability_kind: 'any', payload_kind: 'explanation_preference',
          payload_key: 'example', payload_value: preference, sensitivity: 'normal' } };
      for (let attempt = 0; ; attempt++) {
        const before = await api('profile/memory');
        try {
          await api('profile/memory/apply', { expected_document_revision: before.status.document_revision, action });
          break;
        } catch (error) {
          // Restoring the profile also resumes its pending background reviews.
          if (attempt === 4 || !String(error).includes('MEMORY_DOCUMENT_REVISION_CONFLICT')) throw error;
        }
      }
    }
    const body = { session_id: chat.id, expected_chat_head: origin, client_request_id: randomUUID(),
      response_language: 'zh-CN', message, ...(lid ? { question_quote: selection(lid) } : {}) };
    save(label + '-submission', body);
    host.stdin.write(JSON.stringify({ body, now: String(origin ? at + 60000 : at) }) + '\n');
    const reply = JSON.parse((await lines.next()).value);
    save(label + '-reply', reply);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const turn = (await api('agent/history')).current.turns.at(-1);
    save(label + '-turn', turn);
    assert.equal(turn.user, message);
    assert.equal(turn.status, 'completed');
    assert(!turn.outcome.incomplete);
    const first = samples[0].note.map(note => note.body).join('\n');
    if (label === 't13') {
      for (const required of [reader.correction, reader.mistake, 'after seeing a comparison', 'after earlier help']) {
        assert(first.includes(required), first);
      }
    } else {
      for (const sample of samples) {
        const note = sample.note.map(n => n.body).join('\n');
        for (const stale of [reader.correction, reader.mistake, '兑金', '黄金储备']) assert(!note.includes(stale), note);
      }
      if (addPreference) assert(first.includes(preference), first);
      else assert.equal(first, '');
    }
    return { profile, turn: turn.turn_id, samples: samples.length, new_note: first };
  } finally {
    host.stdin.end();
    await done;
    await recorder.stop(10000);
    save(label + '-provider', recorder.records);
  }
}
const result = {};
result.t13 = await run('t13', path.join(frozen, 'profile'), reader.question, '35.2', null);
for (const addPreference of [false, true]) {
  for (const [key, message, lid] of [['coffee', reader.unrelated, null], ['radar', '雷达模具的成本要如何分摊？', '35.8']]) {
    const label = 't14-' + key + (addPreference ? '-preference' : '-clean');
    result[label] = await run(label, result.t13.profile, message, lid, result.t13.turn, addPreference);
  }
}
save('summary', { results: result, budget });
console.log(JSON.stringify({ completed: Object.keys(result), budget }));
