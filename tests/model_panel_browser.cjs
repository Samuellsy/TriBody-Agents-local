#!/usr/bin/env node
/*
 * Real-browser regression for the cockpit model panel.
 *
 * Run against the local TriBody service (collector can stay running):
 *
 *   NODE_PATH=%NODE_PATH% node tests/model_panel_browser.cjs
 *   NODE_PATH=%NODE_PATH% HEADED=1 node tests/model_panel_browser.cjs
 *
 * Synthetic /api/state and /model-metrics.json responses are intercepted in
 * the browser, so this test never reads or mutates real telemetry. It uses the
 * installed Edge channel (msedge), matching the user's 1380px desktop.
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

const BASE = process.env.TRIBODY_URL || 'http://127.0.0.1:8765';
const VIEWPORT = { width: 1380, height: 900 };
const FUTURE = '2099-01-01T00:00:00.000Z';
const MODEL_CHOICE_KEY = 'tribody-model-choice-v1';

const iso = ms => new Date(ms).toISOString();

function model(id, source, windows, activity) {
  return {
    id,
    source,
    status: 'ok',
    updated_at: iso(Date.now()),
    stale_after_sec: id === 'v4' ? 300 : 900,
    windows,
    ...(activity ? { activity } : {}),
  };
}

function metricsFixture(tick, options = {}) {
  const now = Date.now();
  const stopped = !!options.stopped;
  const idle = !!options.idle;
  const v4Start = iso(now - (idle ? 520000 : 61000));
  const v4Last = idle ? iso(now - 420000) : stopped ? iso(now - 10000) : iso(now);
  const v4Updated = idle ? v4Last : iso(now);
  const v4Status = idle ? 'stale' : 'ok';
  const astraUpdated = options.astraStale ? iso(now - 7200000) : iso(now);
  const astraStatus = options.astraStale ? 'stale' : 'ok';
  const opusUpdated = options.opusStale ? iso(now - 7200000) : iso(now);
  const opusStatus = options.opusStale ? 'stale' : 'ok';
  return {
    schema_version: 1,
    generated_at: iso(now),
    stale_after_sec: 20,
    models: {
      astra: {
        ...model('astra', 'codex', [
          { window: '5h', remaining_pct: 12, resets_at: FUTURE },
          { window: 'weekly', remaining_pct: 40, resets_at: FUTURE },
        ], { tokens: 34990503, last_event_at: iso(now) }),
        status: astraStatus,
        updated_at: astraUpdated,
      },
      neon: model('neon', 'gemini_shared', [
        { window: '5h', remaining_pct: 82, resets_at: FUTURE },
        { window: 'weekly', remaining_pct: 64, resets_at: FUTURE },
      ]),
      carbon: model('carbon', 'gemini_shared', [
        { window: '5h', remaining_pct: 60, resets_at: FUTURE },
        { window: 'weekly', remaining_pct: 0, resets_at: FUTURE },
      ]),
      opus: {
        ...model('opus', 'claude', [
          { window: '5h', remaining_pct: 97, resets_at: FUTURE },
          { window: 'weekly', remaining_pct: 95, resets_at: FUTURE },
        ]),
        status: opusStatus,
        updated_at: opusUpdated,
      },
      v4: {
        ...model('v4', 'dsh', [], {
          tool_calls: stopped || idle ? 9 : 7 + tick,
          step_end: stopped || idle ? 4 : 3 + tick,
          events: 45,
          sessions: 8,
          started_at: v4Start,
          last_event_at: v4Last,
          state: stopped || idle ? 'idle' : 'running',
        }),
        status: v4Status,
        updated_at: v4Updated,
      },
    },
  };
}

function orbitNode(id, color, extra = {}) {
  return {
    id,
    name: id === 'advisor' ? 'Supervisors' : id === 'hub' ? 'Hub' : 'Executor',
    provider: id === 'hub' ? 'Codex' : id === 'executor' ? 'DSH' : 'Opus + Carbon',
    role_en: id === 'advisor' ? 'Supervisors' : id,
    role_zh: id === 'advisor' ? '监工组' : id === 'hub' ? '中枢' : '执行',
    color,
    accent: color,
    radius: id === 'hub' ? 0.59 : id === 'advisor' ? 0.34 : 0.31,
    remaining_pct: id === 'advisor' ? 97 : null,
    burn_rate_pct_per_h: null,
    eta_minutes: null,
    resets_at: null,
    window: 'not_applicable',
    source: 'task_scoped',
    synced_at: null,
    reliability: 'ok',
    pressure: 'normal',
    concurrent: id === 'executor' ? 1 : 0,
    satellites: [],
    active: id === 'executor',
    task_scoped: extra.taskScoped,
    ...extra,
  };
}

function stateFixture(mode) {
  const now = Date.now();
  const direct = mode === 'direct';
  const oldReviewTask = {
    task_id: 'T-OLD',
    title: 'Old review task that must not drive the DeepSeek clock',
    owner: 'executor',
    status: 'review',
    initiator: 'codex',
    executor: 'dsh',
    created_at: iso(now - (3 * 3600 + 31 * 60) * 1000),
    updated_at: iso(now - (3 * 3600 + 31 * 60) * 1000),
    project: 'default',
    track: 'track2',
    progress: 60,
    notes: '',
    supervisor_review: { status: 'pending', reviewed: false, reviewers: ['Opus', 'Carbon'], evidence: null },
  };
  const roles = {
    hub: { id: 'hub', name: 'Hub', provider: 'Antigravity · Gemini 4 Neon (high)', color: '#3B82F6', accent: '#7C3AED', radius: 0.59 },
    executor: { id: 'executor', name: 'Executor', provider: 'DeepSeek Harness · subagent', color: '#10A37F', accent: '#34D399', radius: 0.31 },
    advisor: { id: 'advisor', name: 'Advisor', provider: 'Antigravity · Claude Opus 5.5', color: '#D97757', accent: '#FFB547', radius: 0.34 },
  };
  const taskScope = direct ? {
    active: true,
    scope: 'task',
    task_id: 'T-DIRECT',
    title: 'Synthetic direct scope',
    status: 'review',
    stage: 'review',
    initiator: 'codex',
    executor: 'dsh',
    label_en: 'This task only',
    label_zh: '仅本次任务',
    supervisor_review: { status: 'pending', reviewed: false, reviewers: ['Opus', 'Carbon'], evidence: null },
    roles: {
      hub: { name: 'Hub', provider: 'Codex' },
      executor: { name: 'Executor', provider: 'DSH' },
      advisor: { name: 'Supervisors', provider: 'Opus + Carbon', review_status: 'pending', reviewers: ['Opus', 'Carbon'] },
    },
  } : { active: false };
  return {
    schema_version: 1,
    is_demo: false,
    server_time: iso(now),
    read_only_client: false,
    config: { roles },
    routing: {
      tier: 'standard',
      summary_en: 'Synthetic routing',
      summary_zh: '合成路由',
      gate_budget: { limit: 3, used: 1, remaining: 2, window_hours: 5 },
    },
    task_scope: taskScope,
    quotas: {},
    tasks: direct ? [oldReviewTask] : [],
    decisions: [],
    sessions: [
      { session_id: 'RUN-CURRENT', role: 'executor', status: 'running', started_at: iso(now - 61000), updated_at: iso(now) },
    ],
    dispatches: [],
    gates: [],
    orbit: {
      schema_version: 1,
      nodes: [
        orbitNode('hub', '#3B82F6', { taskScoped: direct }),
        orbitNode('executor', '#10A37F', { taskScoped: direct }),
        orbitNode('advisor', '#D97757', { taskScoped: direct }),
      ],
      links: [
        { source: 'hub', target: 'executor', kind: 'dispatch', active: true },
        { source: 'executor', target: 'hub', kind: 'receipt', active: false },
      ],
      events: [],
    },
  };
}

async function installRoutes(page, runtime) {
  await page.route('**/api/state*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(stateFixture(runtime.mode)),
  }));
  await page.route('**/model-metrics.json*', route => {
    runtime.tick += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(metricsFixture(runtime.tick, {
        stopped: runtime.stopped,
        idle: runtime.idle,
        astraStale: runtime.astraStale,
        opusStale: runtime.opusStale,
      })),
    });
  });
}

async function visibleControl(page, selector, label) {
  const control = page.locator(selector).first();
  await control.waitFor({ state: 'visible', timeout: 10000 });
  const box = await control.boundingBox();
  assert.ok(box && box.width > 12 && box.height > 12, `${label} has no usable box: ${JSON.stringify(box)}`);
  const hit = await control.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return !!(top && (top === el || el.contains(top)));
  });
  assert.ok(hit, `${label} is covered by another element`);
  const computed = await control.evaluate(el => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return { display: style.display, visibility: style.visibility, opacity: Number(style.opacity), width: rect.width, height: rect.height };
  });
  assert.notEqual(computed.display, 'none', `${label} is display:none`);
  assert.notEqual(computed.visibility, 'hidden', `${label} is visibility:hidden`);
  assert.ok(computed.opacity > 0.05, `${label} is transparent`);
  return control;
}

function card(page, id) {
  return page.locator(`#quotaGrid .quota-card`).nth({ hub: 0, executor: 1, advisor: 2 }[id]);
}

async function openCard(page, id) {
  const target = card(page, id);
  if (!(await target.evaluate(el => el.classList.contains('is-open')))) {
    await target.locator('[data-model-card-toggle]').click();
    await target.locator('.quota-card-body').waitFor({ state: 'visible', timeout: 5000 });
  }
  return target;
}

async function waitForCards(page) {
  await page.locator('#quotaGrid .quota-card').first().waitFor({ state: 'visible', timeout: 10000 });
  await page.waitForFunction(() => document.querySelectorAll('#quotaGrid .quota-card').length === 3, null, { timeout: 10000 });
}

async function readRuntimeMinutes(page) {
  const text = await (await openCard(page, 'executor')).locator('.metric-big').innerText();
  const match = text.match(/(?:(\d+)h\s*)?(\d+)m\s+(\d+)s/);
  assert.ok(match, `unexpected runtime text: ${text}`);
  return Number(match[1] || 0) * 60 + Number(match[2]);
}

async function readCounter(page, label) {
  const text = await (await openCard(page, 'executor')).locator('.quota-stats').innerText();
  const match = text.match(new RegExp(`${label}\\s*(\\d+)`));
  assert.ok(match, `missing ${label} in: ${text}`);
  return Number(match[1]);
}

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: !process.env.HEADED });
  const errors = [];
  let dailyContext;
  let directContext;
  try {
    // Daily mode: fresh storage, no task scope, supervisors default Astra.
    dailyContext = await browser.newContext({ viewport: VIEWPORT });
    await dailyContext.addInitScript(() => {
      try { localStorage.setItem('tribody-language', 'zh'); } catch {}
    });
    const daily = await dailyContext.newPage();
    daily.on('pageerror', error => errors.push(`daily: ${error.message}`));
    const dailyRuntime = { mode: 'daily', tick: 0, stopped: false };
    await installRoutes(daily, dailyRuntime);
    await daily.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await waitForCards(daily);

    const gridColumns = await daily.locator('#quotaGrid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').filter(Boolean).length);
    assert.equal(gridColumns, 3, '1380px main page should show three columns');

    const cards = daily.locator('#quotaGrid .quota-card');
    assert.equal(await cards.count(), 3);
    for (let i = 0; i < 3; i += 1) {
      const box = await cards.nth(i).boundingBox();
      assert.ok(box && box.width > 180 && box.height >= 52 && box.height <= 70, `card ${i} should start as a 56px summary`);
    }

    await openCard(daily, 'hub');
    assert.ok((await card(daily, 'hub').locator('.quota-card-body').boundingBox()).height > 100, 'expanded card body missing');
    await visibleControl(daily, '#quotaGrid .quota-card:nth-child(1) .model-switch', 'Hub model switch');
    await visibleControl(daily, '#quotaGrid .quota-card:nth-child(1) [data-model-pick="hub:neon"]', 'Hub Neon button');
    await openCard(daily, 'executor');
    await visibleControl(daily, '#quotaGrid .quota-card:nth-child(2) .model-fixed', 'Executor fixed DeepSeek name');
    await openCard(daily, 'advisor');
    await visibleControl(daily, '#quotaGrid .quota-card:nth-child(3) [data-model-pick="advisor:astra"]', 'Astra supervisor button');
    await visibleControl(daily, '#quotaGrid .quota-card:nth-child(3) [data-model-pick="advisor:opus"]', 'Opus supervisor button');

    await openCard(daily, 'executor');
    assert.equal((await card(daily, 'executor').locator('.model-fixed').innerText()).trim(), 'DeepSeek');
    await openCard(daily, 'advisor');
    assert.match(await card(daily, 'advisor').innerText(), /Astra/);
    assert.equal(await card(daily, 'advisor').locator('[data-model-pick="advisor:astra"]').getAttribute('aria-pressed'), 'true');

    // Topbar must use the same DeepSeek short name, not an internal V4 id.
    const summary = await daily.locator('#menuBarSummary').innerText();
    assert.match(summary, /DeepSeek/, `topbar summary should say DeepSeek: ${summary}`);
    assert.doesNotMatch(summary, /V4/, `topbar summary must not expose a V4 label: ${summary}`);

    // Daily mode has no task-level supervisor review banner/pending label.
    assert.equal(await daily.locator('#taskScopeBanner').isVisible(), false, 'daily mode must not show the direct-scope banner');
    assert.doesNotMatch(await daily.locator('#quotaGrid').innerText(), /待评审|待审/);

    // DeepSeek runtime uses the collector session start, not the 3h31m review task.
    const runtimeMinutes = await readRuntimeMinutes(daily);
    assert.ok(runtimeMinutes < 5, `DeepSeek runtime should be minutes, got ${runtimeMinutes}m`);
    assert.ok(await readCounter(daily, '工具调用') >= 8, 'tool counter should start from collector activity');

    // Astra tokens are labelled cumulative.
    await openCard(daily, 'advisor');
    await card(daily, 'advisor').locator('[data-model-pick="advisor:astra"]').click();
    await daily.locator('#quotaGrid [data-model-pick="advisor:astra"][aria-pressed="true"]').waitFor({ state: 'visible' });
    assert.match(await card(daily, 'advisor').innerText(), /累计 Token/);

    // Opus switches only its own numbers.
    await openCard(daily, 'advisor');
    await card(daily, 'advisor').locator('[data-model-pick="advisor:opus"]').click();
    await daily.locator('#quotaGrid [data-model-pick="advisor:opus"][aria-pressed="true"]').waitFor({ state: 'visible' });
    assert.match(await card(daily, 'advisor').innerText(), /97%/, 'Opus should show its own 5h window');
    assert.doesNotMatch(await card(daily, 'advisor').innerText(), /12%/, 'Opus must not reuse Astra windows');
    const stored = await daily.evaluate(key => JSON.parse(localStorage.getItem(key) || '{}'), MODEL_CHOICE_KEY);
    assert.equal(stored?.daily?.advisor, 'opus', 'daily Opus choice should persist');

    // Polling keeps the choice and refreshes tool/step counters.
    const toolsBeforePoll = await readCounter(daily, '工具调用');
    await daily.waitForTimeout(6500);
    await openCard(daily, 'advisor');
    assert.equal(await daily.locator('#quotaGrid [data-model-pick="advisor:opus"]').getAttribute('aria-pressed'), 'true', 'polling must keep Opus selected');
    const toolsAfterPoll = await readCounter(daily, '工具调用');
    assert.ok(toolsAfterPoll > toolsBeforePoll, `tool calls should refresh: ${toolsBeforePoll} -> ${toolsAfterPoll}`);
    await openCard(daily, 'advisor');
    assert.match(await card(daily, 'advisor').innerText(), /97%/);

    // Direct mode: fresh storage, default Carbon, weekly 0% must alert.
    directContext = await browser.newContext({ viewport: VIEWPORT });
    await directContext.addInitScript(() => {
      try { localStorage.setItem('tribody-language', 'zh'); } catch {}
    });
    const direct = await directContext.newPage();
    direct.on('pageerror', error => errors.push(`direct: ${error.message}`));
    const directRuntime = { mode: 'direct', tick: 0, stopped: false };
    await installRoutes(direct, directRuntime);
    await direct.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
    await waitForCards(direct);

    await openCard(direct, 'hub');
    assert.equal(await card(direct, 'hub').locator('[data-model-pick="hub:astra"]').getAttribute('aria-pressed'), 'true', 'direct Hub default should be Astra');
    await openCard(direct, 'advisor');
    assert.equal(await card(direct, 'advisor').locator('[data-model-pick="advisor:carbon"]').getAttribute('aria-pressed'), 'true', 'direct supervisors default should be Carbon');
    const taskScopeText = await direct.locator('#taskScopeBanner').innerText();
    assert.match(taskScopeText, /待评审|pending/i);
    assert.match(taskScopeText, /DeepSeek/, 'task scope banner should use DeepSeek');
    assert.doesNotMatch(taskScopeText, /V4|DSH/, 'task scope banner must not expose internal model ids');

    const advisorText = await card(direct, 'advisor').innerText();
    assert.match(advisorText, /周/, 'weekly window should be visible');
    assert.match(advisorText, /已用尽|周额度用尽/, 'weekly 0% should be called out');
    assert.notEqual(await card(direct, 'advisor').locator('.pressure-tag').getAttribute('data-pressure'), 'normal');
    assert.notEqual((await card(direct, 'advisor').locator('.pressure-tag').innerText()).trim(), '正常', 'weekly 0% must not be labelled normal');

    // Opus in direct mode also switches independently and survives a reload.
    await openCard(direct, 'advisor');
    await card(direct, 'advisor').locator('[data-model-pick="advisor:opus"]').click();
    await direct.locator('#quotaGrid [data-model-pick="advisor:opus"][aria-pressed="true"]').waitFor({ state: 'visible' });
    assert.match(await card(direct, 'advisor').innerText(), /97%/);
    await direct.reload({ waitUntil: 'domcontentloaded' });
    await waitForCards(direct);
    await openCard(direct, 'advisor');
    assert.equal(await card(direct, 'advisor').locator('[data-model-pick="advisor:opus"]').getAttribute('aria-pressed'), 'true', 'direct Opus choice should survive refresh');

    // Stopped runs freeze at the last event instead of counting forever.
    directRuntime.stopped = true;
    await direct.waitForTimeout(6500);
    const stopped = await openCard(direct, 'executor');
    assert.match(await stopped.innerText(), /空闲/, 'stopped run should be labelled idle');
    assert.equal(await stopped.locator('[data-runtime-end]').count(), 1, 'stopped run needs a fixed end timestamp');
    const frozen = await stopped.locator('.metric-big').innerText();
    await direct.waitForTimeout(2500);
    assert.equal(await stopped.locator('.metric-big').innerText(), frozen, 'stopped runtime must not keep ticking');

    // A fresh collector snapshot with an old last event is idle, not stale.
    // The resident collector still reports V4 status=stale from updated_at.
    directRuntime.stopped = false;
    directRuntime.idle = true;
    directRuntime.opusStale = true;
    await direct.waitForTimeout(6500);
    const idleCard = await openCard(direct, 'executor');
    const idleText = await idleCard.innerText();
    assert.match(idleText, /空闲/, 'idle executor should be labelled 空闲');
    assert.match(idleText, /上次活动/, 'idle executor should show last activity');
    assert.doesNotMatch(idleText, /数据过期/, 'a fresh snapshot must not mark the idle executor stale');
    assert.doesNotMatch(idleText, /当前运行/, 'idle executor must not claim to be running');
    assert.equal(await idleCard.locator('.pressure-tag').getAttribute('data-pressure'), 'idle');
    assert.equal(await idleCard.locator('[data-runtime-end]').count(), 1, 'idle runtime needs a frozen end timestamp');
    const idleFrozen = await idleCard.locator('.metric-big').innerText();
    await direct.waitForTimeout(2500);
    assert.equal(await idleCard.locator('.metric-big').innerText(), idleFrozen, 'idle runtime must not keep ticking');
    assert.match(await direct.locator('#menuBarSummary').innerText(), /DeepSeek 空闲/, 'topbar should show DeepSeek idle');

    // The idle executor must not mask a genuinely stale quota model (Opus is
    // still the selected supervisor after the reload above).
    const staleAdvisor = await openCard(direct, 'advisor');
    assert.match(await staleAdvisor.innerText(), /数据过期/, 'Opus must keep its own stale warning');
    assert.notEqual(await staleAdvisor.locator('.pressure-tag').getAttribute('data-pressure'), 'idle');

    // Orbit detail uses the same idle/frozen telemetry as the card.
    await direct.keyboard.press('Escape');
    await direct.locator('.orbit-nodes button[data-node="executor"]').click();
    const detail = direct.locator('.orbit-card');
    await detail.waitFor({ state: 'visible', timeout: 5000 });
    const detailText = await detail.innerText();
    assert.match(detailText, /空闲|Idle/, 'orbit detail should show idle');
    assert.match(detailText, /上次活动|Last active/, 'orbit detail should show last activity');
    assert.doesNotMatch(detailText, /数据过期|Stale/, 'orbit detail must not call the idle executor stale');

    // Mini widget shares the same labels/status and keeps the Opus stale warning.
    const widget = await directContext.newPage();
    widget.on('pageerror', error => errors.push(`widget: ${error.message}`));
    await installRoutes(widget, directRuntime);
    await widget.goto(`${BASE}/widget`, { waitUntil: 'domcontentloaded' });
    await widget.locator('#widgetRings .popover-ring-item').first().waitFor({ state: 'visible', timeout: 10000 });
    await widget.waitForFunction(() => {
      const text = document.querySelector('#widgetRings')?.innerText || '';
      return text.includes('DeepSeek') && text.includes('空闲') && text.includes('数据过期');
    }, null, { timeout: 10000 });
    const widgetText = await widget.locator('#widgetRings').innerText();
    assert.match(widgetText, /DeepSeek/, 'widget should use the DeepSeek display name');
    assert.match(widgetText, /空闲/, 'widget should show idle');
    assert.match(widgetText, /数据过期/, 'widget must keep the stale supervisor warning');

    assert.deepEqual(errors, [], `browser page errors: ${errors.join(' | ')}`);
    console.log('PASS  model panel browser regression (daily + direct, 1380px, msedge)');
    console.log('PASS  visible fixed names + Astra/Opus and Carbon/Opus switches');
    console.log('PASS  Opus independent data, polling retention, counters refresh, stopped timer freeze');
    console.log('PASS  weekly 0% alert, DeepSeek topbar label, daily has no pending review');
    console.log('PASS  fresh-snapshot idle executor + frozen counters, Opus stale warning preserved');
  } finally {
    await dailyContext?.close().catch(() => {});
    await directContext?.close().catch(() => {});
    await browser.close().catch(() => {});
  }
})().catch(error => {
  console.error('FAIL ', error && error.stack ? error.stack : error);
  process.exit(1);
});
