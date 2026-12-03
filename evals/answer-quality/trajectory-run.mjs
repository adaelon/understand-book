import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { apiRequest } from '../semantic/server.mjs';
import { comparisonJobs, observedMaterials } from './core.mjs';
import { trajectories } from './reading-trajectories.mjs';

const filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(filename), '../..');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const print = value => console.log(JSON.stringify(value, null, 2));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

export function select(id, variant) {
  const task = trajectories.find(item => item.id === id);
  if (!task) throw Error('Unknown trajectory: ' + id);
  if (!variant) return task;
  const branch = task.branches.find(item => item.id === variant);
  if (!branch) throw Error('Unknown branch: ' + variant);
  return { ...task, branches: [branch] };
}

function checkPrior(branch, turns, priorHistory) {
  if (branch.prior) {
    const prior = (priorHistory?.current ?? priorHistory)?.turns;
    if (!prior?.length || turns.length !== prior.length || !prior.every((turn, index) =>
      turn.turn_id === turns[index].turn_id && turn.user === turns[index].user &&
      turn.outcome?.answer && !turn.outcome.incomplete && turn.status === 'completed' &&
      turn.outcome.answer === turns[index].outcome?.answer && turns[index].status === 'completed')) {
      throw Error('Continuation did not start from the specified recorded head.');
    }
  }
  const head = turns.at(-1);
  if (branch.priorAnswer && (head?.outcome?.answer !== branch.priorAnswer || head.status !== 'completed' || head.outcome.incomplete)) {
    throw Error('Controlled correct prior answer was not delivered in this history.');
  }
}

export function replay(task, branch, history, priorHistory) {
  const turns = (history.current ?? history).turns;
  if (!Array.isArray(turns)) throw Error('Reader history must contain turns.');
  const start = turns.length - branch.turns.length;
  if (start < 0) throw Error('History ends before the expected turns.');
  checkPrior(branch, turns.slice(0, start), priorHistory);
  const deliveries = branch.turns.map((question, i) => {
    const turn = turns[start + i];
    if (turn.user !== question) throw Error('Wrong reader turn ' + (i + 1) + ': ' + turn.user);
    return { turn_id: turn.turn_id, user: turn.user, status: turn.status,
      incomplete: turn.outcome?.incomplete ?? null, answer: turn.outcome?.answer ?? null,
      can_explain_back: turn.can_explain_back ?? null, answer_view: turn.outcome?.answer_view ?? null };
  });
  return { case_id: task.id, branch: branch.id, setup: branch.setup, deliveries,
    delivery: deliveries.every(t => t.status === 'completed' && t.incomplete === false && t.answer?.trim()) ? 'delivered' : 'incomplete',
    semantic_review: 'pending', assessment: task.assessment, required_evidence: branch.observe };
}

export function replayWriter(branch, packets) {
  if (!packets.length || packets.length > branch.turns.length) throw Error('Provide the captured final-writing requests and results.');
  const start = branch.turns.length - packets.length;
  const deliveries = [];
  for (const [i, { request, result }] of packets.entries()) {
    const expected = branch.turns.slice(0, start + i + 1);
    let dialogue = request.messages.filter(m => m.role === 'user' || m.role === 'assistant');
    if (dialogue.some(m => m.content?.startsWith('Historical conversation record (context only,'))) {
      // Reader encodes prior tool calls and answers as inert data, then repeats the
      // current question after its writing instruction. Keep the accepted exchanges.
      dialogue = dialogue.flatMap(message => {
        if (message.content?.startsWith('context_fragment.v1\n')) return [];
        if (!message.content?.startsWith('Historical conversation record (context only,')) return [message];
        const record = JSON.parse(message.content.slice(message.content.indexOf('\n') + 1));
        return record.role === 'Assistant' && record.content && !record.tool_calls?.length ?
          [{ role: 'assistant', content: record.content }] : [];
      });
      const tail = dialogue.at(-1);
      if (tail?.role === 'user' && dialogue.at(-2)?.role === 'user' && dialogue.at(-2).content === tail.content) dialogue.pop();
      dialogue = dialogue.slice(-(2 * expected.length - 1));
    }
    if (dialogue.length !== 2 * expected.length - 1 || expected.some((question, j) =>
        dialogue[j * 2]?.role !== 'user' || dialogue[j * 2].content !== question ||
        (j > 0 && !(dialogue[j * 2 - 1]?.role === 'assistant' && dialogue[j * 2 - 1].content?.trim())))) {
      throw Error('Writer request does not match this trajectory.');
    }
    for (const [j, previous] of deliveries.entries()) {
      if (dialogue[(start + j) * 2 + 1].content !== previous.answer) {
        throw Error('Follow-up did not receive the preceding delivered answer.');
      }
    }
    const choice = result.choice;
    const answer = choice?.message?.content;
    deliveries.push({ user: expected.at(-1), answer, usage: result.usage ?? null,
      delivery: result.status === 200 && choice?.finish_reason === 'stop' && answer?.trim() ? 'delivered' : 'incomplete' });
  }
  return { turns_from_prior_request: start, deliveries, semantic_review: 'pending' };
}

const noteHeader = "Reader's earlier understanding and interests (private)";
const observation = /^(The reader previously said|Reader said|The reader corrected that interpretation:|The reader's explanation supported:|Earlier, on the same relationship|Open in that explanation:|A possible connection for this topic:)/;
function withoutObservation(text, lines) {
  if (!text.includes('key=agent.reader_note\n') || !text.includes('\n' + noteHeader + '\n')) return undefined;
  const [envelope, body] = text.split('\n' + noteHeader + '\n');
  const original = body.split('\n');
  if (!lines.every(line => observation.test(line) && original.includes(line))) {
    throw Error('Select exact relevant understanding lines from this reader note.');
  }
  const remaining = original.filter(line => !lines.includes(line));
  return remaining.some(line => line.trim()) ? [envelope, noteHeader, ...remaining].join('\n') : '';
}

export function pairedRequests(request, observationLines) {
  if (!Array.isArray(request.messages) || !observationLines?.length) throw Error('A recorded request and understanding lines are required.');
  const without = structuredClone(request);
  let removed = 0;
  function edit(text) {
    const result = withoutObservation(text, observationLines);
    if (result !== undefined) removed++;
    return result ?? text;
  }
  function blocks(items) {
    return items.flatMap(item => {
      if (typeof item.text !== 'string') return [item];
      const text = edit(item.text);
      return text ? [{ ...item, text }] : [];
    });
  }
  if (Array.isArray(without.system)) without.system = blocks(without.system);
  else if (typeof without.system === 'string') {
    without.system = edit(without.system);
    if (!without.system) delete without.system;
  }
  without.messages = without.messages.flatMap(message => {
    if (message.role !== 'system' && message.role !== 'developer') return [message];
    if (typeof message.content === 'string') {
      const content = edit(message.content);
      return content ? [{ ...message, content }] : [];
    }
    if (!Array.isArray(message.content)) return [message];
    const content = blocks(message.content);
    return content.length ? [{ ...message, content }] : [];
  });
  if (removed !== 1) throw Error('Expected one active reader note with the selected observations.');
  const remainingText = JSON.stringify(without);
  for (const line of observationLines) {
    // A transcript or a tool result can quote yesterday's exchange independently of the note.
    const evidence = [...line.matchAll(/“([^”]+)”/g)].map(match => match[1]);
    if (remainingText.includes(line) || evidence.some(quote => remainingText.includes(quote))) {
      throw Error('Private understanding repeated elsewhere; use identical clean final contexts for both arms.');
    }
  }
  return { with_note: structuredClone(request), without_note: without };
}

export function reviewPair(packet) {
  if (!packet.branch) throw Error('Choose the actual T13 branch.');
  const task = select('T13', packet.branch);
  const branch = task.branches[0];
  const arms = ['with_note', 'without_note'];
  const expected = pairedRequests(packet.with_note.request, packet.observation_lines);
  if (!isDeepStrictEqual(expected.without_note, packet.without_note.request)) throw Error('Final requests differ outside the selected observations.');
  if (!packet.with_note.request.messages.some(m => m.role === 'user' && (typeof m.content === 'string'
    ? m.content === branch.turns[0] : m.content?.some(b => b.text === branch.turns[0])))) throw Error('Missing T13 question in final request.');
  const samples = arms.map((name, i) => {
    const sample = packet[name];
    if (sample.status === 'delivered' && !sample.answer?.trim()) throw Error('Delivered arm has no answer: ' + name);
    return { case_id: task.id, arm: i ? 'without_note' : 'product', status: sample.status, answer: sample.answer };
  });
  const run = { cases: [{ id: task.id, question: branch.turns[0], assessment: task.assessment,
    baseline_mode: 'same_material', reference_facts: packet.observation_lines }], samples };
  const materials = observedMaterials([{ request: packet.with_note.request }]);
  return { samples, jobs: comparisonJobs(run, { T13: materials }) };
}

// The caller prepares a disposable Reader and its initial head. Only a plain-chat
// track is driven here; actual card, board and observer actions use their host.
export async function play(task, branch, api, out) {
  if (!['T01', 'T03', 'T04', 'T05', 'T07', 'T08', 'T09', 'T11'].includes(task.id)) {
    throw Error('Capture this branch at its Reader or UI entry point, then use replay.');
  }
  const current = async () => {
    const history = await api('agent/history');
    return history.current ?? history;
  };
  let head = await current();
  const prior = branch.prior ? json(path.join(root, branch.prior)) : undefined;
  const start = head.turns.length;
  if (branch.prior || branch.priorAnswer) {
    checkPrior(branch, head.turns, prior);
  } else if (task.id === 'T11' ? head.turns.at(-1)?.user !== select('T01').branches[0].turns[0] : start !== 0) {
    throw Error('Prepare the initial chat specified by the branch.');
  }
  fs.mkdirSync(out);
  save(path.join(out, 'initial.json'), head);
  const session = head.id;
  for (const [index, question] of branch.turns.entries()) {
    const request = { response_language: 'zh-CN', session_id: session, expected_chat_head: head.turns.at(-1)?.turn_id ?? null,
      client_request_id: randomUUID(), message: question };
    const capture = path.join(out, 'turn-' + (index + 1) + '.json');
    save(capture, { request });
    const admission = await api('agent/runs', request, 'POST');
    if (!admission.turn_id) throw Error('Reader did not accept the turn.');
    const route = 'agent/runs/' + encodeURIComponent(admission.turn_id);
    save(capture, { request, admission });
    const deadline = Date.now() + 300000;
    for (;;) {
      const status = await api(route);
      if (['settled', 'admission_failed'].includes(status.dispatch_state) ||
        (['completed', 'failed', 'ended', 'cancelled', 'interrupted'].includes(status.execution_state) && status.persistence_state !== 'pending')) {
        save(capture, { request, admission, status });
        break;
      }
      if (Date.now() >= deadline) {
        await api(route + '/cancel', {}, 'POST');
        throw Error('Turn timed out. Saved its admission in ' + capture);
      }
      await delay(500);
    }
    head = await current();
    save(path.join(out, 'history.json'), head);
    const last = head.turns.at(-1);
    if (head.id !== session || head.turns.length !== start + index + 1 || last?.turn_id !== admission.turn_id ||
      last.status !== 'completed' || last.outcome?.incomplete !== false) throw Error('Turn did not complete in the original chat.');
  }
  return replay(task, branch, head, prior);
}

if (process.argv[1] && path.resolve(process.argv[1]) === filename) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'list') print(trajectories.map(t => ({ id: t.id, title: t.title, branches: t.branches.map(b => b.id) })));
  else if (command === 'select') print(select(...args));
  else if (command === 'play') {
    const [id, variant, address, out] = args;
    const task = select(id, variant);
    if (!variant || !out) throw Error('Use play <case> <branch> <reader-url> <new-output-directory>.');
    print(await play(task, task.branches[0], (...input) => apiRequest(address, ...input), out));
  }
  else if (command === 'replay') {
    const [id, variant, historyFile, priorFile] = args;
    const task = select(id, variant);
    if (!variant) throw Error('Choose a branch using list.');
    const branch = task.branches[0];
    if (!historyFile && !branch.archive) throw Error('Provide the captured Reader history for this branch.');
    const report = replay(task, branch, json(historyFile ?? path.join(root, branch.archive)),
      branch.prior ? json(priorFile ?? path.join(root, branch.prior)) : undefined);
    print(report);
    if (report.delivery !== 'delivered') process.exitCode = 1;
  } else if (command === 'pair-input') {
    const [requestFile, linesFile, out] = args;
    const pair = pairedRequests(json(requestFile), json(linesFile));
    fs.mkdirSync(out);
    for (const [arm, request] of Object.entries(pair)) save(path.join(out, arm + '.json'), request);
  } else if (command === 'replay-writer') {
    const [id, variant, ...directories] = args;
    if (!variant) throw Error('Choose the branch and provide captured request/result directories.');
    const task = select(id, variant);
    const report = replayWriter(task.branches[0], directories.map(dir => ({
      request: json(path.join(dir, 'request.json')), result: json(path.join(dir, 'result.json')) })));
    print({ case_id: id, branch: variant, assessment: task.assessment, ...report });
    if (report.deliveries.some(row => row.delivery !== 'delivered')) process.exitCode = 1;
  } else if (command === 'pair-review') {
    const [packetFile, out] = args;
    const { samples, jobs } = reviewPair(json(packetFile));
    fs.mkdirSync(out);
    save(path.join(out, 'mapping.private.json'), { samples, mapping: jobs.map(job => ({ id: job.id, mapping: job.mapping })) });
    for (const [i, job] of jobs.entries()) save(path.join(out, 'review-' + (i + 1) + '.json'), job.input);
    if (!jobs.length) process.exitCode = 1;
  } else throw Error('Use list, select, play, replay, replay-writer, pair-input or pair-review.');
}
