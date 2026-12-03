import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { setup, scenario } from './fixtures/tutor-continuation';

const evidence = '../../docs/performance/presentation-request-20261102';

for (const [width, language] of [[1440, 'zh-CN'], [390, 'zh-CN'], [320, 'zh-CN'], [390, 'en']] as const) {
  test(`presentation output is discoverable and usable at ${width}px in ${language}`, async ({ page }) => {
    await mkdir(evidence, { recursive: true });
    await page.setViewportSize({ width, height: width < 400 ? 844 : 900 });
    await page.goto(`/mobile-workspace-visual.html?learning&lang=${language}`);
    if (width < 1024) {
      await page.locator('.workspace-mobile-nav button').filter({ hasText: language === 'en' ? 'Q&A' : '问答' }).click();
    } else {
      await page.getByRole('button', { name: '问答全屏', exact: true }).click();
    }
    const toggle = page.locator('.presentation-request');
    const input = page.locator('.agent-input textarea');
    const draft = await input.inputValue();
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
    await expect(input).toHaveValue(draft);
    await expect(page.locator('.presentation-request-hint')).toHaveText(language === 'en' ? 'Read the explanation first, then try it yourself. The interactive page takes a moment to make.' : '先读讲解，再动手比较变化。演示页现场制作，需稍等。');
    const send = page.locator('.agent-input .send-agent');
    await expect(send).toBeVisible();
    for (const control of [toggle, send, input]) {
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(box!.y + box!.height).toBeLessThanOrEqual(width < 400 ? 844 : 900);
    }
    await page.screenshot({ path: `${evidence}/${width}-${language}.png` });
    await page.locator('.agent-input').screenshot({ path: `${evidence}/composer-${width}-${language}.png` });
    await toggle.press('Space');
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await expect(input).toHaveValue(draft);
    await send.click();
    await expect(input).toHaveValue('');
  });
}

for (const width of [1366, 390]) {
  test(`opens the page delivered for the saved explanation and performs its first action at ${width}px`, async ({ page }) => {
    const fixture = await setup(page, 'markdown', true, true);
    const source = fixture.turns[0];
    source.goal_ref = {id: 'goal', revision: 1};
    source.domain = {presentation_requested: true, effects: []};
    const reference = {presentation_id: 'journey', revision: 1};
    const descriptor = {book_id: scenario.book_id, session_id:'tc0-chat', turn_id:'journey-page'};
    const firstStep = '增加一次停留，观察总时间如何变化。';
    const pageTurn = {turn_id: descriptor.turn_id, user:'制作演示页', user_turn_ordinal: 2, status:'completed', effect_labels: [],
      domain: {presentation_source_turn_id:source.turn_id, effects:[]}, outcome: {...source.outcome as object,
        answer:'演示页已完成', answer_view:{parts:[{kind:'presentation', ...reference}], sources:[]}}};
    await page.route('**/api/model-settings', route => route.fulfill({json: {settings: {
      bindings:{agent:'vision'}, models:[{id:'vision', api_protocol:'openai_chat_completions', capabilities:{images:true}}]}}}));
    await page.route('**/api/agent/runs', async route => {
      fixture.requests.push(route.request().postDataJSON());
      fixture.turns.push(pageTurn);
      return route.fulfill({json:descriptor});
    });
    await page.route('**/api/agent/presentation.read', route => {
      expect(route.request().postDataJSON()).toMatchObject({turn_id: descriptor.turn_id, reference});
      return route.fulfill({json:{reference, entrypoint:'index.html', title:'停留时间', initial_state:{}, sources:[], assumptions:[],
        action_contract:[], animation_assets:{}, restored_state:null, restored_state_revision:null,
        readable_view:{parts:[{kind:'markdown',text:firstStep}],sources:[]},
        content_files:{'index.html':`<p>${firstStep}</p><button>增加一次停留</button><output>总时间 2 小时</output>
          <script>document.querySelector('button').onclick = () => document.querySelector('output').textContent = '总时间 3 小时'</script>`}}});
    });
    await page.setViewportSize({width, height: width < 1024 ? 844 : 900});
    await page.reload();
    if (width < 1024) await page.getByRole('navigation', {name:'阅读工作区'}).getByRole('button', {name:'问答',exact:true}).click();
    const original = page.locator('[data-turn-id="tc0-answer"]');
    await expect(original.locator('.ans-text')).toContainText(scenario.answer_excerpt);
    await original.getByRole('button', {name:'打开演示 · 版本 1'}).click();
    const frame = page.frameLocator('.agent-presentation iframe:visible');
    await expect(frame.getByText(firstStep)).toBeVisible();
    await frame.getByRole('button', {name:'增加一次停留'}).click();
    await expect(frame.locator('output')).toHaveText('总时间 3 小时');
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]).toMatchObject({presentation_source_turn_id: source.turn_id, session_id:descriptor.session_id});
  });

  test(`stopping the page preview preserves its saved explanation after reload at ${width}px`, async ({ page }, testInfo) => {
    const fixture = await setup(page, 'markdown', true, true);
    const parent = fixture.turns[0];
    parent.goal_ref = { id: 'goal', revision: 1 };
    parent.domain = { presentation_requested: true, effects: [] };
    parent.outcome = {...parent.outcome as object, answer_view:{
      parts:[{kind:'markdown',text:scenario.answer}, {kind:'sources',source_ref_ids:['definition']}],
      sources:[{source_ref_id:'definition',label:'平均速度定义'}],
    }};
    await page.route('**/api/agent/source.resolve', route => route.fulfill({ json:{
      source_ref_id:'definition', label:'平均速度定义', highlighted_quote:scenario.quote, context_before:'', context_after:'',
      stale:false, can_open_in_reader:true, excerpt:{text:scenario.quote,highlight:{start:0,end:scenario.quote.length}},
    }}));
    let opened: unknown;
    await page.route('**/api/agent/source.open', route => {
      opened = route.request().postDataJSON();
      return route.fulfill({json:{opened:true,source_ref_id:'definition',evidence_range:{start_lid:'1.1',end_lid:'1.1'}}});
    });
    const child = { turn_id: 'page-preview', user_turn_ordinal: 2, user: '根据已保存的回答制作演示页', status: 'pending_assistant',
      domain: { presentation_source_turn_id: parent.turn_id, effects: [] }, effect_labels: [] };
    fixture.turns.push(child);
    const descriptor = { book_id: scenario.book_id, session_id: 'tc0-chat', turn_id: child.turn_id };
    let stops = 0;
    await page.route('**/api/agent/runs/page-preview**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/cancel')) {
        stops++;
        child.status = 'cancelled';
      }
      const stopped = child.status === 'cancelled';
      const snapshot = { descriptor, last_seq: stopped ? 2 : 1, execution_state: stopped ? 'cancelled' : 'running',
        persistence_state: stopped ? 'saved' : 'pending', final_view: stopped ? child : null, error: null,
        activities: [{ step_id: 'preview', kind: 'tool', name: 'presentation.preview', label: '预览交互页',
          parent_step_id: null, status: stopped ? 'cancelled' : 'running', elapsed_ms: 100 }] };
      if (path.endsWith('/events')) return route.fulfill({contentType: 'text/event-stream',
        body: `event: run.snapshot\ndata: ${JSON.stringify({turn_id: child.turn_id, seq: snapshot.last_seq, type:'run.snapshot', payload: snapshot})}\n\n`});
      return route.fulfill({ json: snapshot });
    });
    await page.setViewportSize({width, height: width < 1024 ? 844 : 900});
    const showChat = async () => {
      await page.reload();
      if (width < 1024) await page.getByRole('navigation', {name: '阅读工作区'}).getByRole('button', {name:'问答', exact:true}).click();
    };
    await showChat();
    const prose = page.locator('[data-turn-id="tc0-answer"]');
    const preview = page.locator('[data-turn-id="page-preview"]');
    await expect(prose.locator('.ans-text')).toContainText(scenario.answer_excerpt);
    await expect(preview).toContainText('正文已保存，正在制作演示页');
    await expect(preview).toContainText('预览交互页');
    await preview.getByRole('button', {name:'停止制作演示页'}).click();
    await expect(preview).toContainText('演示页制作已停止');
    await showChat();
    await expect(preview).toContainText('演示页制作已停止');
    await preview.getByRole('button', {name:'回到讲解正文'}).click();
    await expect(prose.locator('.ans-text')).toBeInViewport();
    await expect(prose.locator('.turn-quote')).toContainText(scenario.quote);
    expect(stops).toBe(1);
    expect(fixture.requests).toHaveLength(0);
    await page.screenshot({path: testInfo.outputPath(`stopped-presentation-${width}.png`)});
    await prose.locator('.agent-source-button').click();
    await page.getByRole('button', {name:'在正文中查看'}).click();
    await expect.poll(() => opened).toMatchObject({turn_id: parent.turn_id, source_ref_id:'definition'});
  });
}
