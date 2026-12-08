import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { setup, scenario } from './fixtures/tutor-continuation';
import type { ThinkingCoachEnvelope } from '../src/api';

const evidenceDir = path.resolve(process.cwd(), '../../docs/evidence/adr0200-ui-20261207');
fs.mkdirSync(evidenceDir, { recursive: true });

const REAL_UNAVAILABLE_REASON =
  '本节偏重目录索引或纯感性片段，不含可证伪的定量约束或论证链；可直接带手头真问题过招，或切回「答疑」伴读。';

for (const width of [1440, 390, 320]) {
  test(`thinking coach ADR-0200 4-slot action gear, 4-muscle relay, reflection self-calibration & zero overflow at ${width}px`, async ({ page }) => {
    const consoleErrors: string[] = [];
    const unexpectedApi404s: string[] = [];
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (
        text.includes('ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS') ||
        text.includes('[vite] failed to connect to websocket') ||
        text.includes('Failed to load resource: the server responded with a status of 404')
      ) {
        return;
      }
      consoleErrors.push(text);
    });
    page.on('response', res => {
      const url = new URL(res.url());
      if (
        res.status() === 404 &&
        url.pathname.startsWith('/api/') &&
        url.pathname !== '/api/book/source_manifest' &&
        url.pathname !== '/api/reader/guidance' &&
        !url.pathname.startsWith('/api/book/course/')
      ) {
        unexpectedApi404s.push(url.pathname);
      }
    });

    const fixture = await setup(page, 'markdown', true, true);
    let unavailableSection = true;
    let stepIndex = 0;
    const envelope: ThinkingCoachEnvelope = {
      session: null,
      messages: [],
      readiness: {
        source_id: scenario.book_id,
        source_revision: 'tc0-source',
        decision: {
          track: 'unavailable',
          reason: REAL_UNAVAILABLE_REASON,
        },
      },
      patterns: [],
    };

    const syncReadiness = () => {
      envelope.readiness = unavailableSection
        ? {
            source_id: scenario.book_id,
            source_revision: 'tc0-source',
            decision: {
              track: 'unavailable',
              reason: REAL_UNAVAILABLE_REASON,
            },
          }
        : {
            source_id: scenario.book_id,
            source_revision: 'tc0-source',
            decision: {
              track: 'quantitative_challenge',
              anchor_lids: ['1.1'],
              heading: '1.3.2 计算与读取分别需要多久',
              summary_cues: ['70 GB 权重读取下界', 'HBM 带宽 vs 算力瓶颈'],
            },
          };
    };

    await page.route('**/api/tutor/thinking-coach', async route => {
      const req = route.request().postDataJSON();
      syncReadiness();
      if (req.action === 'set_mode') {
        if (!envelope.session) {
          envelope.session = {
            id: 'coach-e2e',
            chat_session_id: 'tc0-chat',
            source_id: scenario.book_id,
            source_revision: 'tc0-source',
            revision: 1,
            mode: req.mode,
            status: 'selecting_task',
            can_resume: false,
            scratchpad_slots: [],
            assisted: false,
            halted_or_aborted: false,
            visible_turn_ids: [],
            draft: '',
          };
        } else {
          envelope.session.revision++;
          envelope.session.mode = req.mode;
          if (req.mode === 'answer' && envelope.session.task && envelope.session.can_resume) {
            envelope.session.status = 'paused';
          }
        }
      } else if (req.action === 'resume' && envelope.session) {
        envelope.session.revision++;
        envelope.session.mode = 'coach';
        envelope.session.status = envelope.session.rapid_drill ? 'rapid_drill' : 'scorekeeping_challenge';
      } else if (req.action === 'submit_reflection' && envelope.session) {
        envelope.session.revision++;
        envelope.session.self_attribution = req.choice;
      } else if (req.action === 'draft' && envelope.session) {
        envelope.session.revision++;
        envelope.session.draft = req.draft ?? '';
      } else if (req.action === 'reset_task' && envelope.session) {
        envelope.session.revision++;
        envelope.session.status = 'selecting_task';
        envelope.session.task = undefined;
        envelope.session.scratchpad_slots = [];
        envelope.session.self_attribution = undefined;
        envelope.session.reflection_log = undefined;
        envelope.messages = [];
      }
      await route.fulfill({ json: envelope });
    });

    await page.route('**/api/tutor/coach-step', async route => {
      const req = route.request().postDataJSON();
      syncReadiness();
      const s = envelope.session!;
      s.revision++;
      if (req.step_kind === 'start_book_challenge') {
        stepIndex = 1;
        s.status = 'executing_task';
        s.can_resume = true;
        s.task = {
          kind: 'quantitative_challenge',
          anchor_lids: ['1.1'],
          prompt: '单步生成需读权重 $70\\ \\mathrm{GB}$（带宽 $3350\\ \\mathrm{GB/s}$），算矩阵 $140\\ \\mathrm{GFLOPs}$（算力 $989400\\ \\mathrm{GFLOP/s}$）。有人说把显存扩到 $160\\ \\mathrm{GB}$ 并把算力翻倍就能让单步更快——你同意还是驳回？',
        };
        envelope.messages.push({
          id: 'm1',
          user: '',
          answer: '拿这节的底层下界算个数拍板。',
          explain_direct: false,
          status: 'executing_task',
        });
      } else if (req.step_kind === 'respond' && stepIndex === 1) {
        // Muscle 1/2: Counterexample with compact collapsed premise drawer (zero large duplicate cards!)
        stepIndex = 2;
        s.status = 'counterexample_halt';
        s.scratchpad_slots = [
          { label: '待读权重', compact_value: '$70\\ \\mathrm{GB}$ / 带宽 $3350\\ \\mathrm{GB/s}$' },
        ];
        s.counterexample_verify = {
          learner_claim_quote: '显存翻倍单步延迟就减半',
          satisfied_premises: ['单卡显存从 80GB 升至 160GB', 'HBM 带宽保持 3350 GB/s'],
          math_witness: '$70 / 3350 \\approx 20.90\\ \\mathrm{ms} \\ne 10.45\\ \\mathrm{ms}$',
        };
        envelope.messages.push({
          id: 'm2',
          user: req.text,
          answer: '你把容量和带宽混了：$80\\ \\mathrm{GB}$ 升到 $160\\ \\mathrm{GB}$ 后，搬完 $70\\ \\mathrm{GB}$ 权重仍要 $70/3350\\approx 20.90\\ \\mathrm{ms}$。真正卡住单步下界的是哪个量？',
          explain_direct: false,
          status: 'counterexample_halt',
        });
      } else if (req.step_kind === 'respond' && stepIndex === 2) {
        // Muscle 3: Scorekeeping & time/workload window flip!
        stepIndex = 3;
        s.counterexample_verify = undefined;
        s.status = 'scorekeeping_challenge';
        s.scratchpad_slots = [
          { label: '单步瓶颈', compact_value: '读 $20.9\\text{ms} \\gg$ 算 $0.14\\text{ms}$' },
          { label: '当前记分牌', compact_value: '单并发单 token 生成延迟' },
        ];
        envelope.messages.push({
          id: 'm3',
          user: req.text,
          answer: '单步延迟账算清了。现在换张记分牌：在什么业务负载或请求窗口下，买「$160\\ \\mathrm{GB}$ + 双倍算力」这笔钱反而花对了？',
          explain_direct: false,
          status: 'scorekeeping_challenge',
        });
      } else if (req.step_kind === 'respond' && stepIndex === 3) {
        // Muscle 4: Enters Reflection Gear with 5-second self-attribution check + 4-muscle engineering log!
        stepIndex = 4;
        s.status = 'independent_complete';
        s.can_resume = false;
        s.active_bottleneck = 'rule_interference';
        s.scratchpad_slots = [
          { label: '延迟记分牌', compact_value: '卡在带宽 $20.9\\text{ms}$，扩容无效' },
          { label: '吞吐记分牌', compact_value: '大 Batch / Prefill 下 $160\\text{GB}$ 翻盘' },
        ];
        s.completion_quote = req.text;
        s.completion_reason = '算清带宽下界并独立切出大批量吞吐与长上下文 KV Cache 翻转记分牌。';
        s.latest_coach_reply = '两张记分牌的边界都立住了，收官核对本轮复盘 Log。';
        s.reflection_log = {
          muscle_outcomes: [
            { muscle: 'syntax_deconstruction', outcome: 'coached_recovery', evidence_note: '拆开了“配置翻倍=更快”的笼统直觉，区分延迟与吞吐。' },
            { muscle: 'implementation_landing', outcome: 'coached_recovery', evidence_note: '经 20.90ms 下界反例提醒后分清容量与带宽分工。' },
            { muscle: 'scorekeeping_flip', outcome: 'independent_hit', evidence_note: '一次切出高并发大 Batch 吞吐与 Prefill 算力翻转场景。' },
          ],
          primary_bottleneck: 'rule_interference',
          historical_occurrence_count: 2,
          next_training_focus: '遇到硬件升级判断时，先分列容量、带宽、算力三项物理单位再下结论。',
        };
        envelope.messages.push({
          id: 'm4',
          user: req.text,
          answer: s.latest_coach_reply,
          explain_direct: false,
          status: 'independent_complete',
        });
      }
      await route.fulfill({ json: envelope });
    });

    await page.setViewportSize({ width, height: width < 600 ? (width === 320 ? 568 : 760) : 900 });
    await page.reload();
    if (width < 1024) {
      await page.getByRole('navigation', { name: '阅读工作区' }).getByRole('button', { name: '问答', exact: true }).click();
    }

    const rail = page.locator('.right-rail');
    await expect(rail.locator('.reading-gear-bar')).toHaveCount(0);
    const answerGear = rail.locator('[data-reading-gear="answer"]');
    const coachGear = rail.locator('[data-reading-gear="coach"]');
    await expect(answerGear).toHaveAttribute('aria-selected', 'true');

    // Answer mode stays 100% untouched
    const answerControlsBox = (await rail.locator('.composer-controls').boundingBox())!;
    expect(answerControlsBox.height).toBeLessThanOrEqual(42);
    const answerRailBox = (await rail.boundingBox())!;
    const answerTranscriptBox = (await rail.locator('.transcript').boundingBox())!;
    expect(answerTranscriptBox.height / answerRailBox.height).toBeGreaterThanOrEqual(0.68);

    // Unavailable section check
    await coachGear.click();
    const panel = rail.locator('[data-coach-panel]');
    await expect(panel.locator('[data-coach-action="start-book"]')).toBeDisabled();

    // Start single-focus bare challenge (no (1)/(2) checklist, scaffold-first escape visible on turn 0)
    unavailableSection = false;
    await answerGear.click();
    await coachGear.click();
    await panel.locator('[data-coach-action="start-book"]').click();
    await expect(panel.locator('[data-coach-card="mother-task"]')).toHaveCount(1);
    await expect(panel.locator('[data-coach-action="scaffold-first"]')).toBeVisible();

    const replyInput = panel.locator('[data-coach-reply-input]');
    if (width < 1024) {
      const fontSize = await replyInput.evaluate(el => Number.parseFloat(getComputedStyle(el).fontSize));
      expect(fontSize).toBeGreaterThanOrEqual(16);
    }

    // Turn 1 -> Action Gear Counterexample: zero meta-labels, zero large duplicate cards, folded history, KaTeX rendered!
    await replyInput.fill('我觉得显存翻倍单步延迟就减半');
    await panel.locator('[data-coach-action="send"]').click();
    await expect(panel.locator('.coach-bottleneck-pill')).toHaveCount(0);
    await expect(panel.locator('[data-coach-card="counterexample"]')).toHaveCount(0);
    await expect(panel.locator('[data-coach-history-fold]')).toBeVisible();
    await expect(panel.locator('[data-coach-verify]')).toBeVisible();
    await expect(panel.locator('[data-coach-scratchpad] .katex').first()).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: path.join(evidenceDir, `coach-action-4slot-${width}px.png`) });

    // Turn 2 -> Muscle 3 Scorekeeping flip challenge + Pause/Resume check
    await replyInput.fill('卡在 HBM 带宽，20.90ms 远大于计算 0.14ms');
    await panel.locator('[data-coach-action="send"]').click();
    await expect(panel.locator('.coach-status-pill')).toContainText('记分牌与边界翻转');
    await expect(panel.locator('.coach-scratchpad-slot')).toHaveCount(2);

    await answerGear.click();
    await expect(coachGear).toContainText('未结');
    await coachGear.click();
    await panel.getByRole('button', { name: '继续刚才的试刀', exact: true }).click();

    // Turn 3 -> Enters Reflection Gear: composer input hides, 5-second self-attribution check appears first!
    await replyInput.fill('切到大 Batch 高并发吞吐、超长上下文 KV Cache 或 Prefill 阶段时翻盘');
    await panel.locator('[data-coach-action="send"]').click();
    await expect(panel.locator('[data-coach-reflection]')).toBeVisible();
    await expect(panel.locator('[data-coach-reply-input]')).toHaveCount(0);
    await expect(panel.locator('[data-coach-self-check]')).toBeVisible();
    await page.screenshot({ path: path.join(evidenceDir, `coach-reflection-selfcheck-${width}px.png`) });

    // Tap self-attribution -> reveals calibration, 4-muscle engineering log & cross-chapter smoothing!
    await panel.locator('[data-coach-attr="missed_implementation"]').click();
    await expect(panel.locator('[data-coach-engineering-log]')).toBeVisible();
    await expect(panel.locator('[data-coach-calibration]')).toContainText('体感校准一致');
    await expect(panel.locator('.coach-muscle-row')).toHaveCount(3);
    await expect(panel.locator('[data-coach-smoothing]')).toContainText('本书已重复 2 次');
    expect(await rail.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: path.join(evidenceDir, `coach-reflection-log-${width}px.png`) });

    expect(fixture.errors).toEqual([]);
    expect(unexpectedApi404s).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
}

test('thinking coach English locale renders zero Han characters across starter and Reflection Gear', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('understand-book.locale', 'en'));
  const fixture = await setup(page, 'markdown', true, true);
  let session: ThinkingCoachEnvelope['session'] = null;
  await page.route('**/api/tutor/thinking-coach', async route => {
    const req = route.request().postDataJSON();
    if (req.action === 'set_mode') {
      session = {
        id: 'coach-en',
        chat_session_id: 'tc0-chat',
        source_id: scenario.book_id,
        source_revision: 'tc0-source',
        revision: (session?.revision ?? 0) + 1,
        mode: req.mode,
        status: 'independent_complete',
        can_resume: false,
        active_bottleneck: 'scorekeeping_blindspot',
        task: {
          kind: 'quantitative_challenge',
          anchor_lids: ['1.1'],
          prompt: 'Does doubling compute halve single-token latency when HBM bandwidth stays fixed?',
        },
        scratchpad_slots: [{ label: 'Bottleneck', compact_value: 'Read 20.9ms >> Compute 0.14ms' }],
        reflection_log: {
          muscle_outcomes: [
            { muscle: 'syntax_deconstruction', outcome: 'independent_hit', evidence_note: 'Unpacked speed into latency vs throughput.' },
            { muscle: 'implementation_landing', outcome: 'independent_hit', evidence_note: 'Computed 20.9ms HBM bound.' },
            { muscle: 'scorekeeping_flip', outcome: 'coached_recovery', evidence_note: 'Identified large-batch throughput flip.' },
          ],
          primary_bottleneck: 'scorekeeping_blindspot',
          historical_occurrence_count: 1,
          next_training_focus: 'Test alternative workload scoreboards before generalizing.',
        },
        self_attribution: 'single_scoreboard_blind',
        latest_coach_reply: 'Both scoreboards are clearly established.',
        assisted: false,
        halted_or_aborted: false,
        visible_turn_ids: [],
        draft: '',
      };
    }
    await route.fulfill({
      json: {
        session,
        messages: [],
        readiness: {
          source_id: scenario.book_id,
          source_revision: 'tc0-source',
          decision: {
            track: 'unavailable',
            reason: REAL_UNAVAILABLE_REASON,
          },
        },
        patterns: [],
      },
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  const rail = page.locator('.right-rail');
  await rail.locator('[data-reading-gear="coach"]').click();
  const panel = rail.locator('[data-coach-panel]');
  await expect(panel.locator('[data-coach-engineering-log]')).toBeVisible();
  const text = await panel.innerText();
  expect(text).not.toMatch(/[\u3400-\u9fff]/);
  await page.screenshot({ path: path.join(evidenceDir, 'coach-reflection-en-1440px.png') });
  expect(fixture.errors).toEqual([]);
});
