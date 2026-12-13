#!/usr/bin/env node
/*
 * Dual-source orbit regression.
 *
 * Run while the cockpit is serving:
 *   NODE_PATH=... node tests/dual_hub_browser.cjs
 *
 * All API responses are synthetic and routed inside the browser. No write is
 * sent to the live service and no real task/quota record is touched.
 */
'use strict';

const assert = require('node:assert/strict');

let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  console.error('playwright is required. Set NODE_PATH to the runtime that contains playwright.');
  process.exit(2);
}

const BASE = (process.env.TRIBODY_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
const VIEWPORT = { width: 1180, height: 860 };
const FUTURE = '2099-01-01T00:00:00.000Z';

function iso(ms) {
  return new Date(ms).toISOString();
}

function progress(taskId, pct, phaseZh, phaseEn, rework = false) {
  const timeline = [
    { at: iso(Date.now() - 300000), phase: 'intake', text: '接单 · 任务已创建' },
    { at: iso(Date.now() - 240000), phase: 'dispatch', text: '调度开始 · 任务进入执行' },
    { at: iso(Date.now() - 120000), phase: 'develop', text: '阶段结论 · 核心接口已完成' },
    { at: iso(Date.now() - 60000), phase: 'selftest', text: '阶段结论 · 单元测试通过' },
    { at: iso(Date.now() - 10000), phase: 'report', text: '阶段结论 · 等待浏览器回归' },
  ];
  return {
    task_id: taskId,
    title: taskId === 'T-CODEX' ? 'Codex 直派任务' : 'Neon 派单任务',
    phase: rework ? 'rework' : 'selftest',
    phase_zh: phaseZh,
    phase_en: phaseEn,
    pct,
    is_rework: rework,
    is_idle: false,
    label_zh: `${phaseZh} ${pct}%`,
    label_en: `${phaseEn} ${pct}%`,
    summary_zh: `${phaseZh} ${pct}% · 阶段结论 · 单元测试通过`,
    summary_en: `${phaseEn} ${pct}% · unit tests passed`,
    timeline,
    last_3: timeline.slice(-3),
  };
}

function node(id, source, task) {
  const neon = source === 'antigravity';
  return {
    id,
    name: id === 'advisor' ? 'Supervisors' : id === 'hub' ? 'Hub' : 'Executor',
    provider: id === 'hub' ? (neon ? 'Neon' : 'Astra') : id === 'executor' ? 'DeepSeek' : (neon ? 'Astra + Opus' : 'Carbon + Opus'),
    role_zh: id === 'advisor' ? '监工组' : id === 'hub' ? '中枢' : '执行',
    role_en: id === 'advisor' ? 'Supervisors' : id,
    color: id === 'hub' ? '#3B82F6' : id === 'executor' ? '#10A37F' : '#D97757',
    accent: id === 'hub' ? '#7C3AED' : id === 'executor' ? '#34D399' : '#FFB547',
    radius: id === 'hub' ? 0.59 : id === 'executor' ? 0.31 : 0.34,
    remaining_pct: id === 'advisor' ? 77 : null,
    burn_rate_pct_per_h: null,
    eta_minutes: null,
    resets_at: null,
    window: id === 'advisor' ? '5h' : 'not_applicable',
    source: 'task_scoped',
    synced_at: null,
    reliability: 'ok',
    pressure: 'normal',
    concurrent: 1,
    satellites: [],
    active: true,
    task_scoped: true,
    scope_origin_zh: neon ? 'Antigravity 派单' : 'Codex 直派',
    scope_origin_en: neon ? 'Antigravity dispatch' : 'Codex direct',
    hub_model: neon ? 'Neon' : 'Astra',
    review_status: 'pending',
    reviewed: false,
    reviewers: neon ? ['Astra', 'Opus'] : ['Carbon', 'Opus'],
    task_progress: task,
  };
}

const CODEX = { id: 'T-CODEX', initiator: 'codex', hub: 'Astra', title: 'Codex 直派任务', pct: 52, phase: '开发 52%' };
const NEON = { id: 'T-NEON', initiator: 'antigravity', hub: 'Neon', title: 'Neon 派单任务', pct: 78, phase: '自测 78%' };

function stateFor(taskId) {
  const selected = taskId === 'T-CODEX' ? CODEX : NEON;
  const other = selected === CODEX ? NEON : CODEX;
  const task = progress(selected.id, selected.pct, selected.phase.split(' ')[0], selected.phase.split(' ')[0] === '开发' ? 'Build' : 'Self-test');
  // Keep tab cards derived from the same task records as the selected progress.
  const card = (item, status, pct, phaseZh, phaseEn) => ({
    task_id: item.id,
    title: item.title,
    initiator: item.initiator,
    hub: item.hub,
    status,
    stage: status === 'review' ? 'review' : 'execute',
    pct,
    phase_zh: phaseZh,
    phase_en: phaseEn,
    label_zh: `${phaseZh} ${pct}%`,
    label_en: `${phaseEn} ${pct}%`,
    origin_zh: item.initiator === 'codex' ? 'Codex 直派' : 'Antigravity 派单',
    origin_en: item.initiator === 'codex' ? 'Codex direct' : 'Antigravity dispatch',
    is_rework: false,
    updated_at: status === 'review' ? iso(Date.now() - 60000) : iso(Date.now()),
  });
  return {
    schema_version: 1,
    is_demo: false,
    server_time: iso(Date.now()),
    read_only_client: false,
    config: { roles: {} },
    routing: { tier: 'standard', summary_en: 'Synthetic routing', summary_zh: '合成路由', gate_budget: { remaining: 2, limit: 3 } },
    tasks: [
      { task_id: selected.id, title: selected.title, initiator: selected.initiator, executor: 'dsh', status: 'in_progress', stage: 'execute', progress: selected.pct, owner: 'executor', updated_at: iso(Date.now()) },
      { task_id: other.id, title: other.title, initiator: other.initiator, executor: 'dsh', status: 'review', stage: 'review', progress: 90, owner: 'executor', updated_at: iso(Date.now() - 60000) },
    ],
    task_scope: {
      active: true,
      task_id: selected.id,
      title: selected.title,
      initiator: selected.initiator,
      executor: 'dsh',
      hub_model: selected.hub,
      label_zh: '仅本次任务',
      label_en: 'This task only',
      origin_zh: selected.initiator === 'codex' ? 'Codex 直派' : 'Antigravity 派单',
      origin_en: selected.initiator === 'codex' ? 'Codex direct' : 'Antigravity dispatch',
      supervisor_review: { status: 'pending', reviewed: false, reviewers: selected.initiator === 'codex' ? ['Carbon', 'Opus'] : ['Astra', 'Opus'], evidence: null },
      roles: {
        hub: { provider: selected.hub },
        executor: { provider: 'DeepSeek' },
        advisor: { provider: selected.initiator === 'codex' ? 'Carbon + Opus' : 'Astra + Opus' },
      },
      progress: task,
      active_tasks: [
        card(selected, 'in_progress', selected.pct, selected.phase.split(' ')[0], selected.phase.split(' ')[0] === '开发' ? 'Build' : 'Self-test'),
        card(other, 'review', 90, '待验收', 'Review'),
      ],
    },
    quotas: {},
    sessions: [{ session_id: 'RUN-1', role: 'executor', status: 'running', updated_at: iso(Date.now()) }],
    dispatches: [],
    gates: [],
    orbit: {
      schema_version: 1,
      nodes: [
        node('hub', selected.initiator, task),
        node('executor', selected.initiator, task),
        node('advisor', selected.initiator, task),
      ],
      links: [{ source: 'hub', target: 'executor', kind: 'dispatch', active: true }],
      events: [],
    },
  };
}

function metricsFixture() {
  const now = Date.now();
  const model = (id, source, windows) => ({
    id, source, status: 'ok', updated_at: iso(now), stale_after_sec: 900, windows,
  });
  return {
    schema_version: 1,
    generated_at: iso(now),
    stale_after_sec: 20,
    models: {
      astra: model('astra', 'codex', [{ window: '5h', remaining_pct: 12, resets_at: FUTURE }]),
      neon: model('neon', 'gemini_shared', [{ window: '5h', remaining_pct: 82, resets_at: FUTURE }]),
      carbon: model('carbon', 'gemini_shared', [{ window: '5h', remaining_pct: 60, resets_at: FUTURE }]),
      opus: model('opus', 'claude', [{ window: '5h', remaining_pct: 97, resets_at: FUTURE }]),
      v4: {
        id: 'v4', source: 'dsh', status: 'ok', updated_at: iso(now), stale_after_sec: 300, windows: [],
        activity: { tool_calls: 7, step_end: 3, sessions: 2, started_at: iso(now - 61000), last_event_at: iso(now), state: 'running' },
      },
    },
  };
}

async function installRoutes(page, runtime) {
  await page.route('**/api/state*', route => {
    const url = new URL(route.request().url());
    const taskId = url.searchParams.get('task') || runtime.current;
    runtime.current = taskId;
    runtime.requests.push(taskId);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(stateFor(taskId)) });
  });
  await page.route('**/model-metrics.json*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(metricsFixture()),
  }));
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: !process.env.HEADED });
  const context = await browser.newContext({ viewport: VIEWPORT });
  await context.addInitScript(() => {
    try {
      localStorage.setItem('tribody-language', 'zh');
      localStorage.removeItem('tribody-task-choice-v1');
    } catch {}
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const runtime = { current: 'T-NEON', requests: [] };
  try {
    await installRoutes(page, runtime);
    await page.goto(`${BASE}/orbit`, { waitUntil: 'domcontentloaded' });

    // Two concurrent direct tasks: newest executing is Neon by default.
    await page.locator('.orbit-nodes button[data-node="hub"] .node-capsule').waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('.orbit-task-tabs button').length === 2);
    const currentTab = await page.locator('.orbit-task-tabs button.is-current').innerText();
    assert.match(currentTab, /Antigravity/);
    assert.match(currentTab, /Neon 派单任务/);
    assert.match(currentTab, /78%/);

    const hub = page.locator('.orbit-nodes button[data-node="hub"]');
    assert.match(await hub.innerText(), /Neon/, 'Neon dispatch must show Neon Hub');
    assert.match(await hub.innerText(), /自测 78%/, 'capsule must show estimated progress');
    const fill = await page.locator('.orbit-nodes button[data-node="executor"] .node-progress i').evaluate(el => el.style.width);
    assert.equal(fill, '78%', 'thin progress bar must follow the selected task');

    // Switch to the Codex task; that request must carry the task id.
    await page.locator('.orbit-task-tabs button[aria-pressed="false"]').click();
    await page.waitForFunction(() => document.querySelector('.orbit-nodes button[data-node="hub"]')?.innerText.includes('Astra'));
    assert.ok(runtime.requests.includes('T-CODEX'), `switch must request T-CODEX, got ${runtime.requests.join(',')}`);
    assert.match(await hub.innerText(), /Astra/, 'Codex dispatch must show Astra Hub');
    assert.match(await page.locator('.orbit-nodes button[data-node="advisor"]').innerText(), /Carbon \+ Opus/);
    assert.match(await hub.innerText(), /开发 52%/, 'Codex progress must use its own task state');

    // Capsule opens the compact popover, three newest rows first, expandable.
    const capsule = hub.locator('[data-task-capsule]');
    const capsuleBox = await capsule.boundingBox();
    assert.ok(capsuleBox && capsuleBox.width < 130 && capsuleBox.height < 30, 'capsule must stay small');
    await capsule.click();
    const popover = page.locator('.orbit-task-popover');
    await popover.waitFor({ state: 'visible' });
    const popText = await popover.innerText();
    assert.match(popText, /开发 52%/, 'popover shows estimated percent');
    assert.match(popText, /监工待评审/, 'assignment is not a review');
    assert.match(popText, /展开全部 \(5\)/, 'popover offers the full timeline');
    assert.equal(await popover.locator('.orbit-task-timeline li').count(), 3, 'collapsed timeline shows the latest 3 rows');
    await popover.locator('[data-progress-expand]').click();
    assert.equal(await popover.locator('.orbit-task-timeline li').count(), 5, 'expanded timeline shows all rows');
    const box = await popover.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= VIEWPORT.width && box.y + box.height <= VIEWPORT.height, `popover must stay in viewport: ${JSON.stringify(box)}`);
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'hidden' });

    // Drag/zoom must still work with the added UI.
    const canvas = page.locator('.orbit-stage canvas');
    const cbox = await canvas.boundingBox();
    await page.mouse.move(cbox.x + cbox.width * 0.7, cbox.y + cbox.height * 0.7);
    await page.mouse.down();
    await page.mouse.move(cbox.x + cbox.width * 0.74, cbox.y + cbox.height * 0.72, { steps: 4 });
    await page.mouse.up();
    assert.equal(await page.locator('.orbit-stage').getAttribute('data-dragging'), null, 'drag must finish cleanly');
    await page.locator('[data-action="in"]').click();

    assert.deepEqual(errors, [], `browser page errors: ${errors.join(' | ')}`);
    console.log('PASS  dual-source task tabs, Neon/Astra switch, per-task progress bars');
    console.log('PASS  capsule popover: pct, latest 3 timeline rows, expand all, viewport clamp');
    console.log('PASS  supervisor assignment stays pending without evidence; drag/zoom unaffected');
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
})().catch(error => {
  console.error('FAIL ', error && error.stack ? error.stack : error);
  process.exit(1);
});
