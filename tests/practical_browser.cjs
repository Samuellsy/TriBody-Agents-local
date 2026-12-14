'use strict';

/*
 * Final-round, read-only browser smoke for the practical cockpit.
 *
 *   node tests/practical_browser.cjs
 *   BASE_URL=http://127.0.0.1:8765/ node tests/practical_browser.cjs
 *
 * Uses Playwright's installed Microsoft Edge channel. It requests advice, never
 * saves a setting, and never creates a task. The empty-data pass intercepts
 * /api/state in the browser only; it does not write server data. The test
 * always closes the browser and has hard timeouts, so it never waits for a
 * human.
 */

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('[practical-browser] playwright is not installed; install it in the test environment.');
  process.exit(2);
}

const BASE = (process.env.BASE_URL || 'http://127.0.0.1:8765/').replace(/\/?$/, '/');
const NAV = [
  ['context', 'overview', '#tab-overview'],
  ['tasks', 'tasks', '#tab-tasks'],
  ['usage', 'usage', '#tab-usage'],
  ['context', 'models', '#tab-models'],
  ['automation', 'automation', '#tab-automation'],
  ['settings', 'setup', '#tab-setup'],
];

async function openWorkspace(page, rail, tab) {
  if (await page.locator('#railBack').isVisible()) await page.locator('#railBack').click();
  await page.locator(`[data-rail="${rail}"]`).click();
  assert(await page.locator('#railNav').isHidden(), 'navigation and details must not stack');
  assert(await page.locator('#railDetail').isVisible(), 'missing in-place page');
  await page.locator(`[data-open-workspace="${tab}"]`).click();
  await page.locator(`#tab-${tab}`).waitFor({ state: 'visible' });
}

async function closeWorkspace(page) {
  if (await page.locator('#workspaceDialog').isVisible()) {
    await page.locator('[data-close-workspace]').click();
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

(async () => {
  const errors = [];
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.setDefaultNavigationTimeout(12000);
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });

  try {
    const response = await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    assert(response && response.ok(), `page did not load: ${response && response.status()}`);
    await page.waitForSelector('#quotaGrid .quota-card');
    assert(await page.locator('#quotaGrid .quota-card').count() === 3, 'expected 3 top quota cards');
    assert(await page.locator('#orbitMount canvas').count() > 0, '3D orbit canvas missing');
    const expected = ['overview','tasks','automation','anomalies','acceptance','decisions','context','usage'];
    const entries = await page.locator('.rail-nav .rail-item').evaluateAll(nodes => nodes.map(n => n.dataset.rail));
    assert(entries.join() === expected.join(), 'expected eight grouped navigation items with combined models and quota');
    await page.locator('#railToggle').click();
    assert(await page.locator('#railDetail').isHidden(), 'overview must not duplicate task details');
    assert(await page.locator('#railNav').evaluate(n=>n.scrollHeight<=n.clientHeight+1),'desktop menu must fit');
    for (const category of ['anomalies','acceptance','decisions']) {
      await page.locator(`[data-rail="${category}"]`).click();
      assert(await page.locator('#railNav').isHidden(), 'menu must be replaced');
      await page.keyboard.press('Escape');
      assert(await page.locator('#railNav').isVisible(), 'Escape must return to navigation');
    }
    const stage = await page.locator('.orbit-stage').boundingBox();
    const viewport = page.viewportSize();
    assert(stage && stage.x === 0 && stage.y === 0 && Math.abs(stage.width - viewport.width) <= 1 && Math.abs(stage.height - viewport.height) <= 1, 'orbit must fill the viewport');

    // Collapsible current-task panel / drawer.
    const toggle = page.locator('#currentTaskToggle');
    const body = page.locator('#currentTaskBody');
    const before = await body.isHidden();
    await toggle.click();
    assert((await body.isHidden()) !== before, 'current task panel did not toggle');
    await toggle.click();

    for (const [width,height] of [[1280,720],[1366,768]]) {
      await page.setViewportSize({width,height});
      const recent = page.locator('#recentDockBody');
      if (await recent.locator('[data-recent-task]').count()) {
        const initial = await recent.boundingBox();
        await recent.locator('[data-recent-task]').first().click();
        await recent.locator('[data-recent-back]').waitFor();
        const detail = await recent.boundingBox();
        assert(['x','y','width','height'].every(k=>Math.abs(initial[k]-detail[k])<=1),
          'recent detail moved at '+width+' '+JSON.stringify([initial,detail]));
        await recent.locator('[data-recent-back]').click();
      }
    }
    await page.setViewportSize({width:1360,height:900});
    for (const [rail, tab, selector] of NAV) {
      await openWorkspace(page, rail, tab);
      assert(await page.locator(selector).isVisible(), `${selector} not visible after navigation`);
      if (tab === 'usage' && await page.locator('[data-recent-task]').count()) {
        await page.locator('#costBrief table').first().waitFor();
        await page.locator('#costBrief .brief-history summary').click();
        await page.locator('#costBrief .brief-history table').waitFor();
      }
      await closeWorkspace(page);
    }

    // Settings are read-only in this smoke: values must exist, never save.
    await openWorkspace(page, 'settings', 'setup');
    assert(await page.locator('#thresholdForm input[name="idle_minutes"]').inputValue() !== '', 'threshold value missing');
    await closeWorkspace(page);

    // Open a real task detail if one exists (read-only inspection).
    await openWorkspace(page, 'tasks', 'tasks');
    const inspect = page.locator('#tasksList [data-inspect-task]').first();
    if (await inspect.count()) {
      await inspect.click();
      assert(await page.locator('#taskDetailDialog[open]').count() === 1, 'task detail dialog did not open');
      assert(await page.locator('#copyHandoffBtn').isVisible(), 'handoff action missing');
      await page.locator('#taskBrief [data-copy-checks]').waitFor();
      await page.locator('#taskDetailDialog [data-close-modal]').click();
    }
    await closeWorkspace(page);

    await page.locator('#railBack').click();
    await page.locator('#newTaskBtn').click();
    const source = page.locator('#newTaskForm [name="dispatch_source"]');
    const initialSource = await source.inputValue();
    await page.locator('#newTaskForm [name="title"]').fill('检查任务列表');
    for (const [category,label] of [['frontend','前端交互'],['backend','后端逻辑']]) {
      await page.locator('#adviceCategory').selectOption(category);
      await page.locator('#dispatchAdvice strong').filter({hasText:label}).waitFor();
      assert(await source.inputValue() === initialSource,'advice changed executor without confirmation');
    }
    const heading = await page.locator('#dispatchAdvice strong').innerText();
    await page.locator('[data-use-advice]').click();
    assert(await source.inputValue() === (heading.includes('DSH')?'codex':'codex-direct-edit'),'incorrect executor');
    await page.keyboard.press('Escape');
    // Empty-data pass: intercept only /api/state in this browser, keeping all
    // real data untouched. This also exercises empty lists and empty drawer.
    const stateResponse = await context.request.get(`${BASE}api/state?lang=zh`);
    assert(stateResponse.ok(), 'read-only state fetch failed');
    const realState = await stateResponse.json();
    const emptyState = {
      ...realState,
      tasks: [],
      decisions: [],
      dispatches: [],
      gates: [],
      sessions: [],
      task_scope: { active: false, scope: 'task', initiator: null, executor: null, roles: {}, active_tasks: [] },
      practical: {
        ...(realState.practical || {}),
        anomalies: [],
        cost: { reports: [], by_task: {}, projects: [], by_executor: [], filters: {} },
        context: { available: false, reason: 'synthetic_empty' },
      },
    };
    await page.route('**/api/state*', route => route.fulfill({
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(emptyState),
    }));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openWorkspace(page, 'context', 'overview');
    await page.waitForSelector('#overviewAnomalies');
    assert((await page.locator('#overviewAnomalies').innerText()).length > 0, 'empty anomaly note missing');
    assert((await page.locator('#recentTasks').innerText()).length > 0, 'empty recent tasks note missing');
    assert((await page.locator('#currentTaskBody').innerText()).length > 0, 'empty current task note missing');
    await closeWorkspace(page);
    await openWorkspace(page, 'usage', 'usage');
    assert((await page.locator('#costEmpty').innerText()).length > 0, 'empty cost note missing');

    const fatal = errors.filter(message => !/favicon|model-metrics\.json|Failed to load resource/i.test(message));
    assert(fatal.length === 0, `browser errors: ${fatal.join(' | ')}`);
    console.log(`[practical-browser] PASS ${BASE} · orbit-first rail, workspace views, task detail, settings, empty state`);
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
})().catch(error => {
  console.error(`[practical-browser] FAIL ${error.message}`);
  process.exitCode = 1;
});
