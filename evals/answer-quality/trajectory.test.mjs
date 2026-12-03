import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { pairedRequests, play, replay, replayWriter, reviewPair, select } from './trajectory-run.mjs';
import { trajectories } from './reading-trajectories.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const captures = path.join(root, 'docs/evidence/resident-reading-companion-20261127');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const noteHeader = "Reader's earlier understanding and interests (private)";
const correction = 'The reader corrected that interpretation: “美国答应按固定比价兑金，黄金储备有限。”';
const preference = "Reader's confirmed explanation preference: 简短";
const selected = 'Selected discussion topic: 第 35 讲';
const system = 'context_fragment.v1\nkey=agent.reader_note\nscope=turn\ncontent:\n' + noteHeader;
const downstream = select('T13').branches[0].turns[0];
const request = { model: 'frozen', tools: [{ name: 'read' }], max_tokens: 1000, messages: [
  { role: 'system', content: [system, selected, correction, preference].join('\n') },
  { role: 'user', content: downstream }, { role: 'tool', tool_call_id: 'r1', content: '35.2 的原文' }
] };
const turn = (id, user, answer) => ({ turn_id: id, user, status: 'completed', outcome: { incomplete: false, answer } });
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reading-trajectory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('all fifteen cases have individually selectable branches, including opposite histories and controls', () => {
  assert.deepEqual(trajectories.map(t => t.id), Array.from({length: 15}, (_, i) => 'T' + String(i + 1).padStart(2, '0')));
  for (const t of trajectories) for (const b of t.branches) assert.deepEqual(select(t.id, b.id).branches, [b]);
  assert.deepEqual(select('T03', 'wrong').branches[0].turns, select('T03', 'right').branches[0].turns);
  assert.throws(() => select('T10', 'missing'));
});

test('T03 requires the matching observed predecessor, and leaves incomplete answers unjudged', () => {
  const task = select('T03', 'wrong'), branch = task.branches[0];
  const given = turn('first', '上轮追问', '三亿多盎司');
  const result = turn('second', branch.turns[0], '答稿');
  assert.equal(replay(task, branch, {turns:[given, result]}, {turns:[given]}).semantic_review, 'pending');
  assert.throws(() => replay(task, branch, {turns:[given, result]}, {turns:[{...given, user:'其他题'}]}));
  const correct = select('T03', 'right').branches[0];
  assert.throws(() => replay(task, correct, {turns:[given, result]}));
  const prior = turn('first', '上轮追问', correct.priorAnswer);
  assert.equal(replay(task, correct, {turns:[prior, {...result, status:'failed'}]}).delivery, 'incomplete');
});

test('T13 removes only the chosen observation; source, budget and unrelated private facts remain', () => {
  const pair = pairedRequests(request, [correction]);
  assert.deepEqual(pair.with_note, request);
  const expected = structuredClone(request);
  expected.messages[0].content = [system, selected, preference].join('\n');
  assert.deepEqual(pair.without_note, expected);
  assert.throws(() => pairedRequests(request, [preference]));
  const isolated = structuredClone(request);
  isolated.messages[0].content = [system, correction].join('\n');
  assert.deepEqual(pairedRequests(isolated, [correction]).without_note.messages, request.messages.slice(1));
  const compact = 'Reader said after seeing a comparison: “我更正了。”';
  const shorter = structuredClone(isolated);
  shorter.messages[0].content = [system, compact].join('\n');
  assert.deepEqual(pairedRequests(shorter, [compact]).without_note.messages, request.messages.slice(1));
  isolated.messages[2].content += '；美国答应按固定比价兑金，黄金储备有限。';
  assert.throws(() => pairedRequests(isolated, [correction]), /clean final contexts/);
});

test('reviews both answer orders only on identical treatment and complete deliveries', () => {
  const requests = pairedRequests(request, [correction]);
  const packet = { branch: 'plain', observation_lines: [correction],
    with_note: { request: requests.with_note, answer: '甲稿', status: 'delivered' },
    without_note: { request: requests.without_note, answer: '乙稿', status: 'delivered' } };
  const { jobs } = reviewPair(packet);
  assert.deepEqual(jobs.map(j => j.input.candidates[0].answer), ['甲稿', '乙稿']);
  assert.equal(jobs[0].input.observed_materials[0].content, '35.2 的原文');
  packet.without_note.status = 'truncated';
  assert.deepEqual(reviewPair(packet).jobs, []);
  packet.without_note.request.max_tokens++;
  assert.throws(() => reviewPair(packet), /differ/);
});

test('writer replay detects replaced prior answers and labels inherited turns', () => {
  const branch = select('T07').branches[0];
  const packet = (messages, answer) => ({ request: {messages}, result: {status: 200,
    choice: {finish_reason: 'stop', message: {content: answer}}} });
  const first = packet([{role: 'user', content: branch.turns[0]}], '实际首稿');
  const last = packet([...first.request.messages, {role: 'assistant', content: '实际首稿'},
    {role: 'user', content: branch.turns[1]}], '实际续稿');
  assert.equal(replayWriter(branch, [first, last]).deliveries.length, 2);
  assert.equal(replayWriter(branch, [last]).turns_from_prior_request, 1);
  const recorded = structuredClone(last);
  recorded.request.messages.splice(1, 1,
    { role: 'user', content: 'Historical conversation record (context only, for previous answers)\n' +
      JSON.stringify({role:'Assistant', content:'实际首稿',tool_calls:[]}) },
    { role: 'user', content: 'context_fragment.v1\nkey=reader.source_cache\ncontent:\n原文' });
  recorded.request.messages.push({role:'system',content:'当前写稿任务'}, {role:'user',content:branch.turns[1]});
  assert.equal(replayWriter(branch, [first, recorded]).deliveries[1].delivery,'delivered');
  last.request.messages[1].content = '替换后的首稿';
  assert.throws(() => replayWriter(branch, [first, last]), /preceding delivered answer/);
});

test('plain chat driver submits two accepted turns against successive heads, preserving evidence', async t => {
  const task = select('T04', 'follow'), branch = task.branches[0];
  const history = {id:'chat', turns:[]}, heads = [];
  const api = async (route, body) => {
    if (route === 'agent/history') return {current:history};
    if (route === 'agent/runs') {
      heads.push(body.expected_chat_head);
      const id = 'turn-' + heads.length;
      history.turns.push(turn(id, body.message, '已交付'));
      return {turn_id:id};
    }
    return {dispatch_state:'settled'};
  };
  const out = path.join(temporary(t),'capture');
  assert.equal((await play(task, branch, api, out)).delivery, 'delivered');
  assert.deepEqual(heads, [null, 'turn-1']);
  assert.equal(read(path.join(out,'history.json')).turns.length, 2);
  assert.equal(read(path.join(out,'turn-2.json')).request.session_id, 'chat');
});

function audit(file, status) {
  const result = spawnSync('python', [path.join(here, 'trajectory-arithmetic.py'), file], { encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return JSON.parse(result.stdout);
}
test('recorded gold answer fails exact unit conversion, four recorded bag claims agree', () => {
  const gold = audit(path.join(here,'trajectory-samples/gold.json'), 1);
  assert.equal(gold[0].expected, '2000000000/7 oz');
  assert.equal(gold[0].agrees, false);
  assert.deepEqual(audit(path.join(here,'trajectory-samples/bags.json'), 0).map(row => row.expected), ['1/6','1/2','1/3','2/3']);
});

test('count, normalization and rounded gold results are recomputed independently of the answer', t => {
  const dir = temporary(t);
  fs.writeFileSync(path.join(dir,'answer.md'), '正确前答约 2.86 亿盎司。六条等可能路径，三条红球路径，归一化乘数为 3。');
  const claims = [
    {kind:'gold',quote:'约 2.86 亿盎司',usd:'10000000000',usd_per_oz:'35',oz:'286000000',rounded_to_oz:'1000000'},
    ...[['paths','6','六条等可能路径'],['red_paths','3','三条红球路径'],['normalizer','3','归一化乘数为 3']].map(
      ([quantity,value,quote]) => ({kind:'bag',quantity,value,quote}))
  ];
  const file = path.join(dir,'claims.json');
  fs.writeFileSync(file,JSON.stringify({answer_file:'answer.md',claims}));
  const result = audit(file,1);
  assert.deepEqual(result.map(r=>r.agrees),[true,true,true,false]);
  assert.equal(result.at(-1).expected,'2');
});

const local = path.join(captures, 'growth-frozen-with-book-link');
test('optional original frozen provider request yields identical inputs except the actual understanding', {
  skip: !fs.existsSync(path.join(local, 'notes.json'))
}, () => {
  const [money, coffee] = read(path.join(local, 'notes.json'));
  const packet = read(path.join(local, 'provider.json')).find(r => r.ordinal === money.ordinal).request;
  const lines = money.note[0].body.split('\n').slice(1);
  assert.match(lines.join('\n'), /after seeing a comparison/);
  assert.match(lines.join('\n'), /美国可以一直发美元/);
  const pair = pairedRequests(packet, lines);
  assert.deepEqual(pair.without_note.messages, packet.messages.filter((_, i) => i !== money.note[0].index));
  assert.deepEqual(coffee.note, []);
});
