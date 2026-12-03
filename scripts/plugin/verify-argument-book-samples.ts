// node --import tsx scripts/plugin/verify-argument-book-samples.ts prepare|prepare-short|prepare-rope <original.md> <old-book> <fresh-evidence-dir>
// node --import tsx scripts/plugin/verify-argument-book-samples.ts plan <evidence-dir> <fresh-report.json>
// node --import tsx scripts/plugin/verify-argument-book-samples.ts audit <evidence-dir> <published-book> <fresh-report.json>
// node --import tsx scripts/plugin/verify-argument-book-samples.ts live <evidence-dir> <fresh-trial-dir> <codex.exe> <installed-build.exe> [slots]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { planArgumentBook } from "../../packages/core/src/argument-book-packets.js";
import { loadBookSource } from "../../packages/core/src/book-source.js";
import { TECHNICAL_LEARNING_PROFILE } from "../../packages/core/src/content-profile.js";
import { analyzeProfileSidecarSemanticUnits } from "../../packages/core/src/profile-sidecar-router.js";
import { splitWindows } from "../../packages/core/src/window.js";
import {
  BookStructureSidecarZ, FormulaSemanticsSidecarZ, ReadOnlyBaseZ, TechnicalLearningDiscourseIndexZ,
} from "../../packages/core/src/zod.js";

const read = (file: string) => readFileSync(file, "utf8");
const json = (file: string) => JSON.parse(read(file));
const save = (file: string, data: unknown) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });

const probes = [
  { id: "11233", question: "恒等式成立要对 φ 作什么假设？激活函数的例子怎样满足它？",
    needles: ["是任意奇函数", "它们都是奇函数"] },
  { id: "9675", question: "定位取位式与频率向量式。解释 β、n、m、d 的各自含义、共同因子和两种周期操作的区别。",
    needles: ["\\label{a9675-eq:mod}", "\\label{a9675-eq:sinu}", "\\beta=10000^{2/d}"] },
  { id: "9948", question: "后篇借用了前篇的哪一个前提？去掉低频后的位置信息有何限制？指出两个来源。",
    needles: ["低频对应的就是高位", "无法准确表达出位置信息来"],
    related: { id: "9675", needles: ["高频外推、低频内插", "除掉取整函数这个无关紧要的差异外"] } },
  { id: "11233", question: "结构是否仅因同属神经网络就把激活函数短文作为 RoPE 长度外推的依据？", needles: ["两层神经网络有退化为一层的能力"] },
];

type Span = { start: number; end: number };
type Article = { id: string; title: string; original: Span; sample: Span };
type Lid = { lid: string; kind: string; span: Span; children: string[] };

function makeSample(source: string, action: string) {
  const shortOnly = action === "prepare-short", formulaOnly = action === "prepare-rope";
  const wanted = new Set(shortOnly ? ["11233"] : formulaOnly ? ["9675"] : probes.map(probe => probe.id));
  const headings = [...source.matchAll(/^<a id="(a\d+|part-\d+)"><\/a>\r?$/gm)];
  const articles: Article[] = [];
  let sample = formulaOnly ? "# RoPE 位置编码\n\n" : shortOnly ? "# 科学空间短文对照样本\n\n" : "# 科学空间三篇对照样本\n\n";
  headings.forEach((anchor, index) => {
    const id = anchor[1].slice(1);
    if (!wanted.has(id)) return;
    const original = { start: anchor.index!, end: headings[index + 1]?.index ?? source.length };
    const title = source.slice(original.start, original.end).match(/^### (.+?)\r?$/m)?.[1];
    assert(title, "Missing title at article " + id);
    if (formulaOnly) {
      const from = source.indexOf('<a id="a9675-s5"></a>', original.start);
      const to = source.indexOf("建立起这个联系后", from);
      assert(original.start < from && from < to && to < original.end, "RoPE evidence passage moved");
      original.start = from; original.end = to;
    }
    const part = source.slice(original.start, original.end);
    articles.push({ id, title, original, sample: { start: sample.length, end: sample.length + part.length } });
    sample += part;
  });
  assert.deepEqual(articles.map(a => a.id).sort(), [...wanted].sort(), "Missing or duplicate article anchor");
  return { sample, articles };
}

function member(lids: Lid[], span: Span) {
  return lids.filter(({ span: s }) => s.start >= span.start && s.end <= span.end);
}

function referenceAnswers(source: string, articles: Article[], lids: Lid[], scope: "original" | "sample") {
  return probes.filter(probe => articles.some(a => a.id === probe.id)).map(probe => {
    const sides = probe.related ? [probe, probe.related] : [probe];
    const anchors = sides.flatMap(side => {
      const range = articles.find(a => a.id === side.id)![scope];
      return side.needles.map(needle => {
        const at = source.indexOf(needle, range.start);
        assert(at >= range.start && at + needle.length <= range.end, "Missing reference text: " + needle);
        const node = member(lids, range).filter(({ span }) => span.start <= at && span.end >= at + needle.length)
          .sort((a, b) => (a.span.end - a.span.start) - (b.span.end - b.span.start))[0];
        assert(node, "Reference text has no source LID: " + needle);
        return { article: side.id, lid: node.lid, span: node.span, quote: source.slice(node.span.start, node.span.end) };
      });
    });
    return { article: probe.id, question: probe.question, anchors };
  });
}

function oldEvidence(oldDir: string, source: string, articles: Article[]) {
  assert.equal(read(path.join(oldDir, "source.txt")) === source, true, "Archive and original source differ");
  const raw = json(path.join(oldDir, "base.json"));
  const lids: Lid[] = raw.lid_nodes;
  const selected = new Set(articles.flatMap(article => member(lids, article.original).map(node => node.lid)));
  const roots = path.join(oldDir, ".build", "automatic-build", "v2", "tasks");
  const tasks = [];
  for (const stage of ["pass1", "profile_sidecar"]) {
    for (const unit of readdirSync(path.join(roots, stage))) {
      const dir = path.join(roots, stage, unit, "attempts");
      if (!existsSync(dir)) continue;
      for (const attempt of readdirSync(dir)) {
        const attemptDir = path.join(dir, attempt);
        const candidatePath = path.join(attemptDir, "candidate.json");
        const receiptPath = path.join(attemptDir, "receipt.json");
        if (!existsSync(candidatePath) || !existsSync(receiptPath)) continue;
        const candidate = json(candidatePath);
        const discourse = (candidate.discourse_items ?? []).filter((item: { lid: string }) => selected.has(item.lid));
        const nodes = (candidate.nodes ?? []).flatMap((node: { id: string; name: string; occurrences: string[]; source_lid?: string }) => {
          const citations = (node.occurrences ?? []).filter(lid => selected.has(lid));
          if (node.source_lid && selected.has(node.source_lid) && !citations.includes(node.source_lid)) citations.push(node.source_lid);
          return citations.length ? [{ id: node.id, name: node.name, citations }] : [];
        });
        if (!discourse.length && !nodes.length) continue;
        const receipt = json(receiptPath);
        if (receipt.state !== "committed") continue;
        tasks.push({ stage, unit, attempt, receipt: path.relative(oldDir, receiptPath), candidate: path.relative(oldDir, candidatePath),
          metrics: receipt.metrics, nodes, discourse });
      }
    }
  }
  return { archive: oldDir, references: referenceAnswers(source, articles, lids, "original"), tasks,
    timing_scope: "Receipts include any committed candidate citing a selected LID. A Pass1 task can include other articles. Per-task executor milliseconds overlap. The archive has no independent wall time or bill for these three articles.",
    sample_wall_ms: null, sample_cost: null };
}

function prepare(original: string, oldDir: string, out: string, action: string) {
  const source = read(original);
  const { sample, articles } = makeSample(source, action);
  const baseline = oldEvidence(oldDir, source, articles);
  const assets = [...new Set([...sample.matchAll(/!\[[^\]]*\]\((assets\/[^)\s]+)\)/g)].map(match => match[1]))];
  const dir = path.join(out, "samples");
  mkdirSync(path.dirname(out), { recursive: true });
  mkdirSync(out);
  mkdirSync(dir);
  for (const asset of assets) {
    const dest = path.join(dir, asset);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(path.join(path.dirname(original), asset), dest);
  }
  const file = samplePath(out, articles);
  writeFileSync(file, sample, { flag: "wx" });
  save(path.join(out, "selection.json"), { source: original, articles, assets });
  save(path.join(out, "baseline.json"), baseline);
  console.log(JSON.stringify({ sample: file, bytes: Buffer.byteLength(sample), assets: assets.length,
    selected: articles.map(a => a.id), committed_pass1_touching_sample: baseline.tasks.filter(task => task.stage === "pass1").length,
    committed_discourse_touching_sample: baseline.tasks.filter(task => task.stage === "profile_sidecar").length }));
}

function samplePath(out: string, articles: Article[]) {
  const file = articles.length > 1 ? "three-articles.md" : articles[0].id === "11233" ? "short-article.md" : "rope-formulas.md";
  return path.join(out, "samples", file);
}

function comparePlan(out: string, report: string) {
  const articles: Article[] = json(path.join(out, "selection.json")).articles;
  const book = loadBookSource(samplePath(out, articles));
  const windows = splitWindows(book.lidNodes, book.source);
  const old = analyzeProfileSidecarSemanticUnits({ byLid: new Map(book.lidNodes.map(item => [item.lid, item])),
    windows, source: book.source, content_profile: TECHNICAL_LEARNING_PROFILE, allow_over_limit_packets: true });
  const now = planArgumentBook(book);
  const targets = now.packets.flatMap(packet => packet.targets);
  const expected = Object.values(old.packets);
  const routed = targets.flatMap(target => target.kind === "pass1" ? [] : [target.sidecar]);
  const unique = (ids: string[]) => [...new Set(ids)].sort();
  assert.deepEqual(unique(now.windows.flatMap(w => w.leafLids)), unique(windows.flatMap(w => w.leafLids)), "Pass1 leaf coverage changed");
  for (const field of ["discourse_lids", "math_anchor_lids", "formula_lids"] as const) {
    assert.deepEqual(unique(routed.flatMap(p => p[field])), unique(expected.flatMap(p => p[field])), field + " coverage changed");
  }
  const result = { old_windows: windows.length, old_routes: expected.length, local_targets: targets.length,
    local_packets: now.packets.length, multi_target_packets: now.packets.filter(p => p.targets.length > 1).length,
    discourse_lids: unique(routed.flatMap(p => p.discourse_lids)).length, math_lids: unique(routed.flatMap(p => p.math_anchor_lids)).length,
    formula_lids: unique(routed.flatMap(p => p.formula_lids)).length,
    same_source_coverage: true, scope: "Local planner only. Counts exclude subsequent BookStructure generations and host turns." };
  save(report, result);
  console.log(JSON.stringify(result));
}

function audit(out: string, book: string, report: string) {
  const source = read(path.join(book, "source.txt"));
  const articles: Article[] = json(path.join(out, "selection.json")).articles;
  assert.equal(source === read(samplePath(out, articles)), true, "Published source differs from sample");
  const base = ReadOnlyBaseZ.parse(json(path.join(book, "base.json")));
  const discourse = TechnicalLearningDiscourseIndexZ.parse(json(path.join(book, "discourse_index.json")));
  const formulas = FormulaSemanticsSidecarZ.parse(json(path.join(book, "formula_semantics.json")));
  const structure = BookStructureSidecarZ.parse(json(path.join(book, "book_structure.json")));
  const references = referenceAnswers(source, articles, base.lid_nodes, "sample");
  const byArticle = articles.map(article => {
    const lids = new Set(member(base.lid_nodes, article.sample).map(node => node.lid));
    return { article: article.id,
      claims: base.graph_nodes.filter(node => node.type === "claim" && node.source_lid && lids.has(node.source_lid)),
      discourse: discourse.items.filter(item => lids.has(item.lid)), formulas: formulas.items.filter(item => lids.has(item.formula_lid)) };
  });
  save(report, { book, book_id: base.book_id, references, by_article: byArticle, graph_edges: base.graph_edges, structure,
    semantic_verdict: "pending_source_review", timing_scope: "Use host run receipts for both executions. File timestamps and old mixed-scope executor times are not elapsed time or token usage." });
  console.log(JSON.stringify({ report, book_id: base.book_id, counts: byArticle.map(row => ({
    article: row.article, claims: row.claims.length, discourse: row.discourse.length, formulas: row.formulas.length,
  })), semantic_verdict: "pending_source_review" }));
}

function readMeta(file: string) {
  const fd = openSync(file, "r"), chunks = [];
  try {
    for (;;) {
      const buf = Buffer.alloc(8192);
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) return;
      const part = buf.subarray(0, n);
      const nl = part.indexOf(10);
      chunks.push(nl < 0 ? part : part.subarray(0, nl));
      if (nl >= 0) return JSON.parse(Buffer.concat(chunks).toString("utf8")).payload;
    }
  } finally { closeSync(fd); }
}

function preserveRollouts(trial: string, rootId: string, started: number) {
  const sessions = path.join(process.env.CODEX_HOME || path.join(homedir(), ".codex"), "sessions");
  const days = new Set([new Date(started), new Date()].map(date => date.toISOString().slice(0, 10).replaceAll("-", "/")));
  const rolloutDir = path.join(trial, "rollouts");
  mkdirSync(rolloutDir);
  const threads = [];
  for (const day of days) {
    const dir = path.join(sessions, day);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter(name => name.endsWith(".jsonl"))) {
      const file = path.join(dir, name);
      if (statSync(file).birthtimeMs < started - 2_000) continue;
      const meta = readMeta(file);
      const parent = meta?.parent_thread_id ?? meta?.source?.subagent?.thread_spawn?.parent_thread_id;
      if (!meta || (meta.id !== rootId && parent !== rootId)) continue;
      copyFileSync(file, path.join(rolloutDir, name));
      const events = read(file).trim().split(/\r?\n/).map(line => JSON.parse(line));
      const counts = events.filter(e => e.type === "event_msg" && e.payload.type === "token_count" && e.payload.info?.total_token_usage);
      const context = events.filter(e => e.type === "turn_context").at(-1)?.payload;
      let previous = 0;
      const incremental = counts.length > 0 && counts.every(event => {
        const { total_token_usage: total, last_token_usage: last } = event.payload.info;
        const delta = total.total_tokens - previous;
        previous = total.total_tokens;
        return delta > 0 && delta === last?.total_tokens;
      });
      threads.push({ id: meta.id, parent, role: meta.agent_role ?? "root", rollout: name,
        observed_model: context?.model ?? context?.collaboration_mode?.settings?.model,
        observed_effort: context?.effort ?? context?.reasoning_effort ?? context?.collaboration_mode?.settings?.reasoning_effort,
        usage_updates: counts.length, verified_response_count: incremental ? counts.length : null,
        total_usage: counts.at(-1)?.payload.info.total_token_usage ?? null });
    }
  }
  return threads;
}

function live(out: string, trial: string, codex: string, engine: string, slotOverride?: string) {
  const articles: Article[] = json(path.join(out, "selection.json")).articles;
  const short = articles.length === 1;
  const formulaOnly = short && articles[0].id === "9675";
  const bookId = short ? (formulaOnly ? "rope-formulas" : "short-article") : "three-articles";
  const slots = Number(slotOverride ?? (short ? 2 : 8));
  assert(Number.isInteger(slots) && slots >= 1 && slots <= 8, "Expected 1–8 executor slots");
  const minutes = formulaOnly ? 10 : short ? 15 : 40;
  const generations = formulaOnly ? 20 : short ? 45 : 140;
  assert(existsSync(codex) && existsSync(engine), "Supply installed Codex and Build Engine executables");
  mkdirSync(trial);
  const scratch = path.join(trial, "tmp");
  mkdirSync(scratch);
  const env = { ...process.env, TEMP: scratch, TMP: scratch, UNDERSTAND_BOOK_BUILD_EXE: engine,
    UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT: path.join(trial, "registry") };
  const run = (exe: string, args: string[]) => {
    const result = spawnSync(exe, args, { env, cwd: trial, windowsHide: true, encoding: "utf8" });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  };
  const login = spawnSync(codex, ["login", "status"], { env, cwd: trial, windowsHide: true, encoding: "utf8" });
  assert(login.status === 0 && /Logged in using ChatGPT/i.test(login.stdout + login.stderr), "ChatGPT login required");
  const started = Date.now();
  const plan = JSON.parse(run(engine, ["standard-plan", samplePath(out, articles), "--root", trial, "--book-id", bookId,
    "--max-generations", String(generations), "--max-wall-clock-minutes", String(minutes)]));
  const initial = JSON.parse(run(engine, ["argument-book", "start", plan.build_plan_path, "--confirm", plan.confirmation_ref ?? plan.plan.plan_digest,
    "--max-parallel", String(slots), "--available-agent-slots", String(slots)]));
  save(path.join(trial, "start.json"), initial);
  assert.equal(initial.state, "running", JSON.stringify(initial));
  const prompt = [
    "Run the authorized book extraction through the installed Understand Book plugin and the registered native understand_book_executor role.",
    "The engine has started under the approved plan of " + slots + " concurrent workers, " + minutes + " minutes, and " + generations + " generations.",
    "Use collaboration.spawn_agent (or the equivalent native spawn_agent), fork_turns=none, agent_type=understand_book_executor.",
    "For each opaque ref spawn one native executor. The only content in its message is: Execute this opaque handoff ref: <ref>.",
    "Map each ref to its child. Wait for any child to complete, release its slot, pass its ref once as --ended-handoff, and dispatch new refs. Continue through local and structure stages.",
    "To poll, run in PowerShell: & $env:UNDERSTAND_BOOK_BUILD_EXE argument-book poll '" + initial.runRoot.replaceAll("'", "''") + "' --available-agent-slots <free> [--ended-handoff <ref> ...]. Use the number of free slots within this run's worker cap.",
    "If an executor cannot start, report that ref as ended. If the registered role or its MCP tools are unavailable, stop and report the failure. Never substitute a generic agent.",
    "The root may poll the engine and manage workers only. Only dedicated executors read source packets and generate/exchange candidates.",
    ...(formulaOnly ? ["This source-review experiment ends as soon as all local items are materialized and stage changes to book_structure. On child termination first poll with zero free slots. If stage is book_structure, return immediately without spawning any structure workers. The caller will cancel the remaining structure work."] : []),
    "Stop on an engine terminal state, close owned agents, and return that state. Initial engine response:",
    JSON.stringify(initial),
  ].join("\n");
  const args = ["exec", "--json", ...(formulaOnly ? [] : ["--ephemeral"]), "--sandbox", "workspace-write", "--skip-git-repo-check", "--cd", trial,
    "-c", "shell_environment_policy.set.UNDERSTAND_BOOK_BUILD_EXE=" + JSON.stringify(engine),
    "-c", "shell_environment_policy.set.UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT=" + JSON.stringify(env.UNDERSTAND_BOOK_AUTOMATIC_BUILD_DRIVER_ROOT),
    "-c", "agents.max_threads=" + (slots + 1),
    "-c", "model_reasoning_effort=\"medium\"", "--model", "gpt-6.2-sol", "-"];
  const log = path.join(trial, "host.jsonl");
  const stdOut = openSync(log, "wx");
  const stdErr = openSync(path.join(trial, "host.stderr"), "wx");
  const result = (() => {
    try {
      return spawnSync(codex, args, { env, cwd: trial, windowsHide: true, input: prompt, timeout: (minutes + 2) * 60_000,
        stdio: ["pipe", stdOut, stdErr] });
    } finally { closeSync(stdOut); closeSync(stdErr); }
  })();
  const observed = JSON.parse(run(engine, ["argument-book", "poll", initial.runRoot, "--available-agent-slots", "0"]));
  if (observed.state === "running") run(engine, ["argument-book", "cancel", initial.runRoot]);
  const events = read(log).split(/\r?\n/).filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  const rollouts = formulaOnly ? preserveRollouts(trial, events.find(e => e.type === "thread.started")?.thread_id, started) : undefined;
  const host = { codex_version: run(codex, ["--version"]), requested_model: "gpt-6.2-sol", requested_effort: "medium",
    observed_wall_ms: Date.now() - started, host_exit: result.status, error: result.error?.message,
    root_usage_events: events.filter(e => e.type === "turn.completed").map(e => e.usage ?? null),
    executor_usage: rollouts?.filter(t => t.parent).map(t => t.total_usage) ?? null,
    network_retry_log_lines: read(path.join(trial, "host.stderr")).split("\n").filter(l => /retrying sampling request|stream connection failed; waiting to retry/.test(l)).length,
    rollouts, engine: observed };
  save(path.join(trial, "live-report.json"), host);
  console.log(JSON.stringify(host));
  if (formulaOnly) {
    assert.equal(observed.progress.accepted, observed.progress.total, "Local extraction incomplete");
    const book = observed.outputDir ?? path.join(initial.runRoot, "work", ".understand-book", bookId);
    const base = ReadOnlyBaseZ.parse(json(path.join(book, "base.json")));
    const formulas = FormulaSemanticsSidecarZ.parse(json(path.join(book, "formula_semantics.json"))).items;
    const refs = referenceAnswers(read(path.join(book, "source.txt")), articles, base.lid_nodes, "sample");
    const cases = refs[0].anchors.slice(0, 2).map(anchor => ({ evidence: anchor, formula: formulas.find(x => x.formula_lid === anchor.lid) }));
    save(path.join(trial, "formula-review.json"), { cases, references: refs });
    assert(cases.every(x => x.formula?.parameters.length && x.formula.context_links.length), "Review the two formulas' structured fields");
    return;
  }
  assert.equal(observed.state, "completed", "See live-report.json and the Codex event stream");
  audit(out, observed.outputDir, path.join(trial, "source-review.json"));
}

const [action, ...args] = process.argv.slice(2);
const [a, b, c, d] = args.map(arg => path.resolve(arg));
if ((args.length === 4 || args.length === 5) && action === "live") live(a, b, c, d, args[4]);
else if (args.length === 2 && action === "plan") comparePlan(a, b);
else if (args.length === 3 && ["prepare", "prepare-short", "prepare-rope"].includes(action)) prepare(a, b, c, action);
else if (args.length === 3 && action === "audit") audit(a, b, c);
else throw new Error("Use prepare|prepare-short <original.md> <old-book> <fresh-evidence-dir>, plan <evidence-dir> <fresh-report.json>, audit <evidence-dir> <published-book> <fresh-report.json>, or live <short-evidence-dir> <fresh-trial-dir> <codex.exe> <installed-build.exe>.");
