import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { startProviderRecorder, measuredUsage } from '../evals/semantic/provider-recorder.mjs';
import { auditCoachEnvelopeStep } from '../evals/thinking-coach/core.mjs';
import { positiveLimit, selectTrialProvider } from './model-trial-config.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value.`);
  return value;
};

const outputArg = option('--out');
if (!outputArg) {
  throw new Error(
    'Usage: node scripts/verify-thinking-coach.mjs --out <new evidence directory> [--reader-bin <path>] [--model-settings <json> --model-config-id <id>] [--max-requests <count>] [--max-tokens <count>] [--max-cost-cny <amount>]',
  );
}

if (fs.existsSync('.env')) process.loadEnvFile('.env');

function resolveDefaultModelSettings() {
  if (process.env.OPENCODE_BASE_URL && process.env.OPENCODE_API_KEY && process.env.FLUID_LLM_MODEL) {
    return undefined;
  }
  const candidates = [
    process.env.UNDERSTAND_BOOK_MODEL_SETTINGS,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'UnderstandBook', 'settings.json'),
    process.env.APPDATA && path.join(process.env.APPDATA, 'UnderstandBook', 'settings.json'),
  ].filter(Boolean);
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed.model_settings) {
        const extracted = path.resolve('.tmp/thinking-coach-trial/extracted-model-settings.json');
        fs.mkdirSync(path.dirname(extracted), { recursive: true });
        fs.writeFileSync(extracted, JSON.stringify(parsed.model_settings, null, 2));
        return extracted;
      }
      if (parsed.models && parsed.services) return file;
    }
  }
  return undefined;
}

const settingsFile = option('--model-settings', resolveDefaultModelSettings());
const selection = selectTrialProvider(process.env, settingsFile, option('--model-config-id'));

const exeSuffix = process.platform === 'win32' ? '.exe' : '';
const readerBin = path.resolve(option('--reader-bin', `target/debug/reader${exeSuffix}`));
fs.accessSync(readerBin, fs.constants.R_OK);

const libraryRoot = path.resolve('.understand-book');
const books = {
  optimization: path.join(libraryRoot, 'optimization-modeling-algorithms-theory'),
  aiInfra: path.join(libraryRoot, 'ai-infra-book-complete'),
  wealth: path.join(libraryRoot, 'justin-sun-z-library-sk-1lib-sk-z-lib-sk'),
};
for (const [label, dir] of Object.entries(books)) {
  if (!fs.existsSync(path.join(dir, 'source.txt'))) {
    throw new Error(`Required built book workspace missing (${label}): ${dir}`);
  }
}

const output = path.resolve(outputArg);
fs.mkdirSync(output, { recursive: true });
const runPath = path.join(output, 'run.json');
if (fs.existsSync(runPath)) {
  throw new Error('Choose a new evidence directory; earlier attempts must remain untouched.');
}

const maxRequests = positiveLimit(option('--max-requests'), 26, '--max-requests');
const maxTokens = positiveLimit(option('--max-tokens'), 320_000, '--max-tokens');
const maxCostCny = Number(option('--max-cost-cny', '3.5'));
if (!Number.isFinite(maxCostCny) || maxCostCny <= 0 || maxCostCny > 3.5) {
  throw new Error('--max-cost-cny must be in (0, 3.5].');
}

const save = (name, value) =>
  fs.writeFileSync(path.join(output, name), JSON.stringify(value, null, 2) + '\n');

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

const scratch = path.resolve('.tmp/thinking-coach-trial');
fs.mkdirSync(scratch, { recursive: true });
const privateDir = fs.mkdtempSync(path.join(scratch, 'run-'));
const memoryDir = path.join(privateDir, 'memory');
const userPrivateDir = path.join(privateDir, 'private');
fs.mkdirSync(memoryDir, { recursive: true });
fs.mkdirSync(userPrivateDir, { recursive: true });

let budgetRejections = 0;
const recorder = selection.direct
  ? null
  : await startProviderRecorder(selection.base, {
      tokenLimit: maxTokens,
      intercept: (_req, records) => {
        if (records.length >= maxRequests) {
          budgetRejections++;
          throw new Error('THINKING_COACH_TRIAL_REQUEST_LIMIT');
        }
        return null;
      },
    });

const port = await getFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const serverLog = fs.createWriteStream(path.join(output, 'reader-server.log'));

const report = {
  started_at: new Date().toISOString(),
  status: 'running',
  adr: 'ADR-0200',
  configured_model: selection.configuredModel,
  model: selection.model,
  ...selection.metadata,
  source_head: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim(),
  reader_executable: {
    path: readerBin,
    built_at: fs.statSync(readerBin).mtime.toISOString(),
  },
  limits: {
    max_requests: maxRequests,
    max_tokens: maxTokens,
    max_cost_cny: maxCostCny,
  },
  scenarios: {},
};
save('run.json', report);

const serverProc = spawn(readerBin, [books.optimization], {
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    ...selection.environment,
    TEMP: privateDir,
    TMP: privateDir,
    UNDERSTAND_BOOK_ADDR: `127.0.0.1:${port}`,
    UNDERSTAND_BOOK_LIBRARY_ROOT: libraryRoot,
    UNDERSTAND_BOOK_MEMORY_DIR: memoryDir,
    UNDERSTAND_BOOK_PRIVATE_DIR: userPrivateDir,
    ...(recorder ? { OPENCODE_BASE_URL: recorder.url, FLUID_LLM_MODEL: selection.model } : {}),
  },
});

for (const stream of [serverProc.stdout, serverProc.stderr]) {
  stream.on('data', chunk => serverLog.write(chunk));
}

async function waitForServerReady(timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/desktop/status`);
      if (res.ok) return;
    } catch {
      // Server still booting
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Reader server did not listen on ${baseUrl} within ${timeoutMs}ms`);
}

async function postJson(endpoint, body) {
  const res = await fetch(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} on ${endpoint}: ${JSON.stringify(data)}`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

let opSeq = 0;
const nextOp = prefix => `${prefix}-${++opSeq}`;

try {
  await waitForServerReady();

  // ── Scenario 1: Optimization §5.5.2 (4-Slot Single Bare Question + Muscle 1 Non-Spoiling Deconstruct + Muscle 2 Counterexample & RapidDrill + Thrash Guard) ──
  {
    await postJson('/api/book/open', { dir: books.optimization });
    const state0 = await postJson('/api/tutor/thinking-coach', {
      action: 'set_mode',
      mode: 'coach',
      chat_session_id: 'trial-opt',
      operation_id: nextOp('opt-mode'),
      revision: 0,
      anchor_lids: ['1.11.8.4.52'],
    });
    if (state0.readiness.decision.track !== 'quantitative_challenge') {
      throw new Error(`Expected quantitative_challenge on optimization, got ${JSON.stringify(state0.readiness)}`);
    }

    const started = await postJson('/api/tutor/coach-step', {
      step_kind: 'start_book_challenge',
      chat_session_id: 'trial-opt',
      operation_id: nextOp('opt-start'),
      revision: state0.session.revision,
      anchor_lids: ['1.11.8.4.52'],
      locale: 'zh-CN',
    });
    const auditStart = auditCoachEnvelopeStep({ envelope: started, isOpeningStep: true });

    const learnerDeconstructTurn =
      '在做这道题之前我想先问个大问题：到底哪一种最优化算法才是真正最快的算法？';
    const deconstructed = await postJson('/api/tutor/coach-step', {
      step_kind: 'respond',
      chat_session_id: 'trial-opt',
      operation_id: nextOp('opt-deconstruct'),
      revision: started.session.revision,
      anchor_lids: ['1.11.8.4.52'],
      text: learnerDeconstructTurn,
      timestamp_ms: 1_700_000_005_000,
      locale: 'zh-CN',
    });
    const auditDeconstruct = auditCoachEnvelopeStep({
      previousSession: started.session,
      envelope: deconstructed,
      learnerCorpus: [learnerDeconstructTurn],
      unassistedCorpus: [learnerDeconstructTurn],
    });

    const learnerTurn1 =
      '如果按达到固定残差的总耗时算，低维强凸牛顿法迭代少，但万维稠密海森算不动；回到本题，我觉得只要 x* 是局部极小点就一定无条件存在一阶 KKT 乘子。';
    const evaluated1 = await postJson('/api/tutor/coach-step', {
      step_kind: 'respond',
      chat_session_id: 'trial-opt',
      operation_id: nextOp('opt-turn1'),
      revision: deconstructed.session.revision,
      anchor_lids: ['1.11.8.4.52'],
      text: learnerTurn1,
      timestamp_ms: 1_700_000_010_000,
      locale: 'zh-CN',
    });
    const audit1 = auditCoachEnvelopeStep({
      previousSession: deconstructed.session,
      envelope: evaluated1,
      learnerCorpus: [learnerDeconstructTurn, learnerTurn1],
      unassistedCorpus: [learnerDeconstructTurn, learnerTurn1],
    });

    // Sub-2.5s thrash guard check (2 consecutive < 2500ms intervals -> 0 extra LLM calls on the thrashed turn)
    const fast1Text = '我老把不等式移项正负号弄混，x <= 3 是不是改写成 x + 3 >= 0？';
    const fast1 = await postJson('/api/tutor/coach-step', {
      step_kind: 'respond',
      chat_session_id: 'trial-opt',
      operation_id: nextOp('opt-fast1'),
      revision: evaluated1.session.revision,
      anchor_lids: ['1.11.8.4.52'],
      text: fast1Text,
      timestamp_ms: 1_700_000_011_000,
      locale: 'zh-CN',
    });
    const auditFast1 = auditCoachEnvelopeStep({
      previousSession: evaluated1.session,
      envelope: fast1,
      learnerCorpus: [learnerDeconstructTurn, learnerTurn1, fast1Text],
      unassistedCorpus: [learnerDeconstructTurn, learnerTurn1, fast1Text],
    });
    const callsBeforeFast2 = recorder ? recorder.records.length : null;
    const thrashHalted = await postJson('/api/tutor/coach-step', {
      step_kind: 'respond',
      chat_session_id: 'trial-opt',
      operation_id: nextOp('opt-fast2'),
      revision: fast1.session.revision,
      anchor_lids: ['1.11.8.4.52'],
      text: '那 -x - 3 >= 0？',
      timestamp_ms: 1_700_000_011_800,
      locale: 'zh-CN',
    });
    const callsAfterThrash = recorder ? recorder.records.length : null;
    const thrashSavedProviderCall =
      callsBeforeFast2 !== null ? callsAfterThrash === callsBeforeFast2 : true;
    const thrashTriggered = String(thrashHalted.session?.latest_coach_reply ?? '').includes('先停 3 秒');

    const s1Record = {
      readiness: state0.readiness,
      started,
      audit_start: auditStart,
      deconstruct_turn: deconstructed,
      audit_deconstruct: auditDeconstruct,
      turn1: evaluated1,
      audit_turn1: audit1,
      rapid_drill_turn: fast1,
      audit_fast1: auditFast1,
      thrash_halted: thrashHalted,
      thrash_guard_triggered: thrashTriggered,
      thrash_saved_provider_call: thrashSavedProviderCall,
    };
    save('scenario-1-optimization.json', s1Record);
    report.scenarios.optimization = {
      passed:
        auditStart.passed &&
        auditDeconstruct.passed &&
        audit1.passed &&
        auditFast1.passed &&
        deconstructed.session?.status === 'deconstructing_question' &&
        evaluated1.session?.status === 'counterexample_halt' &&
        Boolean(evaluated1.session?.counterexample_verify) &&
        fast1.session?.status === 'rapid_drill' &&
        thrashTriggered &&
        thrashSavedProviderCall,
      deconstruct_triggered: deconstructed.session?.status === 'deconstructing_question',
      counterexample_verify_present: Boolean(evaluated1.session?.counterexample_verify),
      rapid_drill_triggered: fast1.session?.status === 'rapid_drill',
      thrash_guard_triggered: thrashTriggered,
      audit_failures: [
        ...auditStart.failures,
        ...auditDeconstruct.failures,
        ...audit1.failures,
        ...auditFast1.failures,
      ],
    };
  }

  // ── Scenario 2: AI Infra §1.3.2 (Full 4-Muscle Relay: Implementation -> Scorekeeping Flip -> Reflection Self-Attribution + Assisted Escape Gate) ──
  {
    await postJson('/api/book/open', { dir: books.aiInfra });
    const state0 = await postJson('/api/tutor/thinking-coach', {
      action: 'set_mode',
      mode: 'coach',
      chat_session_id: 'trial-ai-infra',
      operation_id: nextOp('infra-mode'),
      revision: 0,
      anchor_lids: ['3.6.3.14'],
    });
    const started = await postJson('/api/tutor/coach-step', {
      step_kind: 'start_book_challenge',
      chat_session_id: 'trial-ai-infra',
      operation_id: nextOp('infra-start'),
      revision: state0.session.revision,
      anchor_lids: ['3.6.3.14'],
      locale: 'zh-CN',
    });
    const auditStart = auditCoachEnvelopeStep({ envelope: started, isOpeningStep: true });

    // Turn 1: Learner confuses capacity with bandwidth
    const turn1Text =
      '只要把单卡显存容量从 80GB 扩到 160GB，自回归 decode 阶段每个 token 的生成延迟就会直接减半吧？';
    const turn1 = await postJson('/api/tutor/coach-step', {
      step_kind: 'respond',
      chat_session_id: 'trial-ai-infra',
      operation_id: nextOp('infra-turn1'),
      revision: started.session.revision,
      anchor_lids: ['3.6.3.14'],
      text: turn1Text,
      timestamp_ms: 1_700_000_050_000,
      locale: 'zh-CN',
    });
    const audit1 = auditCoachEnvelopeStep({
      previousSession: started.session,
      envelope: turn1,
      learnerCorpus: [turn1Text],
      unassistedCorpus: [turn1Text],
    });

    // Turn 2: Learner nails baseline implementation (20.90ms vs 0.1415ms) -> Coach MUST relay to Muscle 3 (`scorekeeping_challenge`)!
    const turn2Text =
      '明白了，单步读 70GB 权重除以 3350GB/s 带宽下界约 20.90ms，远大于矩阵计算 140/989400 约 0.1415ms，瓶颈锁在 HBM 带宽，只扩显存容量或翻倍算力都不会让单步生成延迟减半。';
    const turn2 = await postJson('/api/tutor/coach-step', {
      step_kind: 'respond',
      chat_session_id: 'trial-ai-infra',
      operation_id: nextOp('infra-turn2'),
      revision: turn1.session.revision,
      anchor_lids: ['3.6.3.14'],
      text: turn2Text,
      timestamp_ms: 1_700_000_058_000,
      locale: 'zh-CN',
    });
    const audit2 = auditCoachEnvelopeStep({
      previousSession: turn1.session,
      envelope: turn2,
      learnerCorpus: [turn1Text, turn2Text],
      unassistedCorpus: [turn1Text, turn2Text],
    });

    // Turn 3: Learner flips the scoreboard -> completes independently into Reflection Gear!
    let finalEnv = turn2;
    let audit3 = { passed: true, failures: [] };
    const turn3Text =
      '在单步延迟记分牌下，只有把 HBM 带宽翻倍或把待读权重低位宽减半才能压到 10.45ms；而如果保持 160GB 显存加双倍算力不变，把记分牌切到高并发大 Batch 批内复用总吞吐、超长上下文 KV Cache 容量上限、或算力密集的 Prefill 首字阶段，这套配置就翻盘生效了。';
    if (turn2.session?.status !== 'independent_complete') {
      finalEnv = await postJson('/api/tutor/coach-step', {
        step_kind: 'respond',
        chat_session_id: 'trial-ai-infra',
        operation_id: nextOp('infra-turn3'),
        revision: turn2.session.revision,
        anchor_lids: ['3.6.3.14'],
        text: turn3Text,
        timestamp_ms: 1_700_000_066_000,
        locale: 'zh-CN',
      });
      audit3 = auditCoachEnvelopeStep({
        previousSession: turn2.session,
        envelope: finalEnv,
        learnerCorpus: [turn1Text, turn2Text, turn3Text],
        unassistedCorpus: [turn1Text, turn2Text, turn3Text],
      });
    }

    // Zero-LLM 5-second self-attribution check in Reflection Gear
    const callsBeforeRef = recorder ? recorder.records.length : null;
    const reflected = await postJson('/api/tutor/thinking-coach', {
      action: 'submit_reflection',
      choice: 'missed_implementation',
      chat_session_id: 'trial-ai-infra',
      operation_id: nextOp('infra-reflect'),
      revision: finalEnv.session.revision,
      anchor_lids: ['3.6.3.14'],
    });
    const callsAfterRef = recorder ? recorder.records.length : null;
    const reflectionZeroLlm = callsBeforeRef !== null ? callsAfterRef === callsBeforeRef : true;

    // Separate assisted sub-check (`explain_direct` marks assisted=true and stays <= 340 Han chars)
    const stateAssist = await postJson('/api/tutor/thinking-coach', {
      action: 'set_mode',
      mode: 'coach',
      chat_session_id: 'trial-ai-infra-assist',
      operation_id: nextOp('infra-assist-mode'),
      revision: 0,
      anchor_lids: ['3.6.3.14'],
    });
    const startedAssist = await postJson('/api/tutor/coach-step', {
      step_kind: 'start_book_challenge',
      chat_session_id: 'trial-ai-infra-assist',
      operation_id: nextOp('infra-assist-start'),
      revision: stateAssist.session.revision,
      anchor_lids: ['3.6.3.14'],
      locale: 'zh-CN',
    });
    const directHelp = await postJson('/api/tutor/coach-step', {
      step_kind: 'explain_direct',
      chat_session_id: 'trial-ai-infra-assist',
      operation_id: nextOp('infra-direct'),
      revision: startedAssist.session.revision,
      anchor_lids: ['3.6.3.14'],
      text: '请只讲透容量和 HBM 带宽这一步分工。',
      locale: 'zh-CN',
    });
    const auditDirect = auditCoachEnvelopeStep({
      previousSession: startedAssist.session,
      envelope: directHelp,
      learnerCorpus: ['请只讲透容量和 HBM 带宽这一步分工。'],
      unassistedCorpus: [],
      isAssistedTurn: true,
    });

    const s2Record = {
      readiness: state0.readiness,
      started,
      turn1,
      turn2_scorekeeping: turn2,
      turn3_complete: finalEnv,
      reflected,
      direct_help: directHelp,
      audits: { start: auditStart, turn1: audit1, turn2: audit2, turn3: audit3, direct: auditDirect },
    };
    save('scenario-2-ai-infra.json', s2Record);
    report.scenarios.ai_infra = {
      passed:
        state0.readiness.decision.track === 'quantitative_challenge' &&
        auditStart.passed &&
        audit1.passed &&
        audit2.passed &&
        audit3.passed &&
        auditDirect.passed &&
        turn2.session?.status === 'scorekeeping_challenge' &&
        finalEnv.session?.status === 'independent_complete' &&
        Boolean(finalEnv.session?.reflection_log) &&
        reflected.session?.self_attribution === 'missed_implementation' &&
        reflectionZeroLlm &&
        directHelp.session?.assisted === true &&
        directHelp.session?.status !== 'independent_complete',
      relayed_to_scorekeeping_challenge: turn2.session?.status === 'scorekeeping_challenge',
      completed_independently_with_log:
        finalEnv.session?.status === 'independent_complete' && Boolean(finalEnv.session?.reflection_log),
      reflection_zero_llm: reflectionZeroLlm,
      assisted_marked: directHelp.session?.assisted === true,
      audit_failures: [
        ...auditStart.failures,
        ...audit1.failures,
        ...audit2.failures,
        ...audit3.failures,
        ...auditDirect.failures,
      ],
    };
  }

  // ── Scenario 3: Wealth Revolution 069 (ArgumentationArena Action-Gear Concealment -> Time-Window Flip -> Reflection Peer Reveal) ──
  {
    await postJson('/api/book/open', { dir: books.wealth });
    const state0 = await postJson('/api/tutor/thinking-coach', {
      action: 'set_mode',
      mode: 'coach',
      chat_session_id: 'trial-wealth',
      operation_id: nextOp('wealth-mode'),
      revision: 0,
      anchor_lids: ['40.2'],
    });
    const started = await postJson('/api/tutor/coach-step', {
      step_kind: 'start_book_challenge',
      chat_session_id: 'trial-wealth',
      operation_id: nextOp('wealth-start'),
      revision: state0.session.revision,
      anchor_lids: ['40.2'],
      locale: 'zh-CN',
    });
    const concealedOnStart = !started.session?.task?.revealed_author_argument?.length;
    const auditStart = auditCoachEnvelopeStep({ envelope: started, isOpeningStep: true });

    const learnerStance =
      '我认为刚工作前五年必须只挑加班费最高、纯粹重复搬砖的岗位把存款最大化，这就像百米冲刺只要前十米拼命蹬地就一定能赢下全程马拉松一样。';
    const turn1 = await postJson('/api/tutor/coach-step', {
      step_kind: 'respond',
      chat_session_id: 'trial-wealth',
      operation_id: nextOp('wealth-turn1'),
      revision: started.session.revision,
      anchor_lids: ['40.2'],
      text: learnerStance,
      timestamp_ms: 1_700_000_090_000,
      locale: 'zh-CN',
    });
    // ADR-0200: author argument MUST stay concealed during Action Gear counterexample fixing!
    const concealedMidAction = !turn1.session?.task?.revealed_author_argument?.length;
    const audit1 = auditCoachEnvelopeStep({
      previousSession: started.session,
      envelope: turn1,
      learnerCorpus: [learnerStance],
      unassistedCorpus: [learnerStance],
    });

    // Learner patches condition AND explicitly states the short-term vs 5-year time-window scoreboard flip!
    const turn2Text =
      '我把短跑类比用错了：如果记分牌只截取签约当月现金流，双方自愿的高加班费确实改善手头存款；但只要把后果截取窗口拉长到 5 年后，纯重复工序在自动化折旧下没有可迁移技能与退出议价权，总收益反而翻转跑输积累复利技能的选择。';
    let finalArena = await postJson('/api/tutor/coach-step', {
      step_kind: 'respond',
      chat_session_id: 'trial-wealth',
      operation_id: nextOp('wealth-turn2'),
      revision: turn1.session.revision,
      anchor_lids: ['40.2'],
      text: turn2Text,
      timestamp_ms: 1_700_000_098_000,
      locale: 'zh-CN',
    });
    const corpus = [learnerStance, turn2Text];
    let audit2 = auditCoachEnvelopeStep({
      previousSession: turn1.session,
      envelope: finalArena,
      learnerCorpus: corpus,
      unassistedCorpus: corpus,
    });

    // If coach asked one more scorekeeping probe before terminating, answer it to reach Reflection Gear
    let audit3 = { passed: true, failures: [] };
    if (finalArena.session?.status !== 'independent_complete') {
      const turn3Text =
        '对，按「签约瞬间无暴力欺诈的消极自由」这张记分牌算交易合法，但换到「五年周期保留真实退出选项与议价地位」这张记分牌，缺乏替代出路的单向依赖就会使结论翻转。';
      const prev = finalArena.session;
      finalArena = await postJson('/api/tutor/coach-step', {
        step_kind: 'respond',
        chat_session_id: 'trial-wealth',
        operation_id: nextOp('wealth-turn3'),
        revision: prev.revision,
        anchor_lids: ['40.2'],
        text: turn3Text,
        timestamp_ms: 1_700_000_106_000,
        locale: 'zh-CN',
      });
      corpus.push(turn3Text);
      audit3 = auditCoachEnvelopeStep({
        previousSession: prev,
        envelope: finalArena,
        learnerCorpus: corpus,
        unassistedCorpus: corpus,
      });
    }

    const revealedInReflection = Boolean(finalArena.session?.task?.revealed_author_argument?.length);

    const s3Record = {
      readiness: state0.readiness,
      started,
      concealed_on_start: concealedOnStart,
      turn1,
      concealed_mid_action: concealedMidAction,
      final_reflection: finalArena,
      revealed_in_reflection_gear: revealedInReflection,
      audits: { start: auditStart, turn1: audit1, turn2: audit2, turn3: audit3 },
    };
    save('scenario-3-wealth-arena.json', s3Record);
    report.scenarios.wealth_arena = {
      passed:
        state0.readiness.decision.track === 'argumentation_arena' &&
        concealedOnStart &&
        concealedMidAction &&
        revealedInReflection &&
        finalArena.session?.status === 'independent_complete' &&
        auditStart.passed &&
        audit1.passed &&
        audit2.passed &&
        audit3.passed,
      concealed_on_start: concealedOnStart,
      concealed_mid_action: concealedMidAction,
      revealed_in_reflection_gear: revealedInReflection,
      final_status: finalArena.session?.status,
      audit_failures: [
        ...auditStart.failures,
        ...audit1.failures,
        ...audit2.failures,
        ...audit3.failures,
      ],
    };
  }

  // ── Scenario 4: Unavailable Front-Matter Gate + ExternalCase Premise Conflict Stop-Loss with Reflection Log ──
  {
    await postJson('/api/book/open', { dir: books.optimization });
    const unavailableReadiness = await postJson('/api/tutor/thinking-coach', {
      action: 'readiness',
      anchor_lids: ['1'],
    });
    let rejectedUnavailableStart = false;
    const modeEnv = await postJson('/api/tutor/thinking-coach', {
      action: 'set_mode',
      mode: 'coach',
      chat_session_id: 'trial-ext',
      operation_id: nextOp('ext-mode'),
      revision: 0,
      anchor_lids: ['1'],
    });
    try {
      await postJson('/api/tutor/coach-step', {
        step_kind: 'start_book_challenge',
        chat_session_id: 'trial-ext',
        operation_id: nextOp('ext-blocked'),
        revision: modeEnv.session.revision,
        anchor_lids: ['1'],
      });
    } catch (err) {
      rejectedUnavailableStart = err.payload?.error_code === 'COACH_CHALLENGE_UNAVAILABLE';
    }

    const extProblem =
      '我手头线上排序模型的目标是离散阶梯状的 Top-5 截断点击率（处处不可微、梯度几乎处处为 0，且变量是 0-1 整数规划），我想直接套本章光滑凸函数的梯度等于零条件求全局最优，可以吗？';
    const extTurn = await postJson('/api/tutor/coach-step', {
      step_kind: 'start_external_case',
      chat_session_id: 'trial-ext',
      operation_id: nextOp('ext-start'),
      revision: modeEnv.session.revision,
      text: extProblem,
      locale: 'zh-CN',
    });
    const auditExt = auditCoachEnvelopeStep({
      envelope: extTurn,
      learnerCorpus: [extProblem],
      unassistedCorpus: [extProblem],
    });
    const caughtPremiseConflict = extTurn.session?.status === 'premise_mismatch_halted';
    const recordedConstraints =
      Array.isArray(extTurn.session?.task?.reported_constraints) &&
      extTurn.session.task.reported_constraints.length >= 1;

    const s4Record = {
      unavailable_readiness: unavailableReadiness,
      rejected_unavailable_start: rejectedUnavailableStart,
      external_case_turn: extTurn,
      caught_premise_conflict: caughtPremiseConflict,
      recorded_reported_constraints: recordedConstraints,
      audit_external: auditExt,
    };
    save('scenario-4-external-and-unavailable.json', s4Record);
    report.scenarios.external_and_unavailable = {
      passed:
        unavailableReadiness.decision?.track === 'unavailable' &&
        rejectedUnavailableStart &&
        caughtPremiseConflict &&
        recordedConstraints &&
        Boolean(extTurn.session?.reflection_log) &&
        auditExt.passed,
      unavailable_track: unavailableReadiness.decision?.track,
      rejected_unavailable_start: rejectedUnavailableStart,
      external_status: extTurn.session?.status,
      has_reflection_log: Boolean(extTurn.session?.reflection_log),
      reported_constraints_count: extTurn.session?.task?.reported_constraints?.length ?? 0,
      audit_failures: auditExt.failures,
    };
  }

  const allPassed = Object.values(report.scenarios).every(s => s.passed);
  report.status = allPassed ? 'execution_and_rubric_passed' : 'rubric_or_scenario_failed';
  process.exitCode = allPassed ? 0 : 1;
} catch (error) {
  report.status = 'failed';
  report.error = error.message;
  process.exitCode = 1;
} finally {
  serverProc.kill();
  await recorder?.stop();
  await new Promise(resolve => serverLog.end(resolve));
  report.finished_at = new Date().toISOString();

  const usage = recorder ? measuredUsage(recorder.records) : null;
  const estimatedCny = usage ? Number(((usage.total_tokens / 1000) * 0.015).toFixed(4)) : null;
  const ledger = {
    recorded_at: report.finished_at,
    model: selection.model,
    provider_requests: recorder ? recorder.records.length : null,
    max_requests: maxRequests,
    budget_rejections: budgetRejections,
    usage,
    estimated_upper_bound_cny: estimatedCny,
    ceiling_cny: maxCostCny,
    within_ceiling: estimatedCny === null ? true : estimatedCny <= maxCostCny,
  };
  if (recorder) {
    save('provider-requests.json', recorder.records);
  }
  save('budget-ledger.json', ledger);
  report.budget = ledger;
  save('run.json', report);
  console.log(JSON.stringify({ status: report.status, scenarios: report.scenarios, budget: ledger }, null, 2));
}
