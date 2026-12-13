'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const usage = require('../web/model-usage.js');

const FUTURE = '2099-01-01T00:00:00.000Z';
const PAST = '2000-01-01T00:00:00.000Z';

function nowIso() {
  return new Date().toISOString();
}

function fixture(overrides = {}) {
  const now = Date.now();
  return {
    schema_version: 1,
    generated_at: overrides.generated_at || new Date(now).toISOString(),
    stale_after_sec: 20,
    models: {
      astra: {
        id: 'astra',
        source: 'codex',
        status: 'ok',
        updated_at: nowIso(),
        stale_after_sec: 3600,
        windows: [
          { window: '5h', remaining_pct: 12, resets_at: overrides.astraReset || FUTURE },
          { window: 'weekly', remaining_pct: 40, resets_at: overrides.astraWeeklyReset || FUTURE },
        ],
        activity: { tokens: 500, last_event_at: nowIso() },
      },
      neon: {
        id: 'neon',
        source: 'gemini_shared',
        status: 'ok',
        updated_at: nowIso(),
        stale_after_sec: 900,
        shared_with: ['carbon'],
        windows: [
          { window: '5h', remaining_pct: 82, resets_at: FUTURE },
          { window: 'weekly', remaining_pct: 64, resets_at: FUTURE },
        ],
      },
      carbon: {
        id: 'carbon',
        source: 'gemini_shared',
        status: 'ok',
        updated_at: nowIso(),
        stale_after_sec: 900,
        shared_with: ['neon'],
        windows: [
          { window: '5h', remaining_pct: 60, resets_at: FUTURE },
          { window: 'weekly', remaining_pct: 0, resets_at: FUTURE },
        ],
      },
      opus: {
        id: 'opus',
        source: 'claude',
        status: 'ok',
        updated_at: nowIso(),
        stale_after_sec: 900,
        windows: [
          { window: '5h', remaining_pct: 97, resets_at: FUTURE },
          { window: 'weekly', remaining_pct: 97, resets_at: FUTURE },
        ],
      },
      v4: {
        id: 'v4',
        source: 'dsh',
        status: 'ok',
        updated_at: nowIso(),
        stale_after_sec: 300,
        windows: [],
        activity: {
          tool_calls: 7,
          step_end: 3,
          tokens: 12345,
          events: 22,
          sessions: 2,
          started_at: new Date(now - 125000).toISOString(),
          last_event_at: new Date(now - 1000).toISOString(),
          state: 'running',
        },
      },
    },
  };
}

function snapshot(direct = false, source = 'codex') {
  const created = new Date(Date.now() - 61000).toISOString();
  return {
    is_demo: false,
    tasks: direct ? [{
      task_id: 'T-1',
      title: 'Synthetic task',
      owner: 'executor',
      status: 'in_progress',
      created_at: created,
      updated_at: created,
      initiator: source,
      executor: 'dsh',
    }] : [],
    sessions: [],
    task_scope: direct ? {
      active: true,
      task_id: 'T-1',
      initiator: source,
      label_zh: '仅本次任务',
      label_en: 'This task only',
      roles: {},
      supervisor_review: { status: 'pending', reviewers: ['Opus', 'Carbon'] },
    } : { active: false },
    orbit: {
      nodes: [
        { id: 'hub', name: 'Hub', provider: 'N', color: '#3B82F6', remaining_pct: 1, concurrent: 0 },
        { id: 'executor', name: 'Executor', provider: 'D', color: '#10A37F', remaining_pct: 1, concurrent: 0 },
        { id: 'advisor', name: 'Advisors', provider: 'O', color: '#D97757', remaining_pct: 97, concurrent: 0 },
      ],
    },
  };
}

test('formatRuntime does not masquerade as progress', () => {
  assert.equal(usage.formatRuntime(3723000), '1h 02m 03s');
  assert.equal(usage.formatRuntime(61000), '1m 01s');
  assert.equal(usage.formatRuntime(4000), '4s');
});

test('daily defaults: hub Neon and supervisors Astra, never Opus 97%', () => {
  usage._setMetricsForTest(fixture());
  usage.setChoice('advisor', 'astra', false);
  usage.setChoice('hub', 'neon', false);
  const data = usage.decorateSnapshot(snapshot(false));
  const nodes = Object.fromEntries(data.orbit.nodes.map(n => [n.id, n]));
  assert.equal(nodes.hub.display_selected, 'neon');
  assert.equal(nodes.hub.display_primary_pct, 82);
  assert.equal(nodes.advisor.display_selected, 'astra');
  assert.equal(nodes.advisor.display_primary_pct, 12);
  assert.notEqual(nodes.advisor.display_primary_pct, 97);
  assert.equal(nodes.advisor.display_provider, 'Astra + Opus');
  assert.equal(nodes.executor.display_selected, 'v4');
  assert.equal(nodes.executor.display_primary_pct, null);
  assert.match(usage.taskScopeText(data), /Executor[^·]*DeepSeek/);
  const advisorCard = usage.quotaCardHtml(nodes.advisor);
  assert.match(advisorCard, /5 小时/);
  assert.match(advisorCard, /周/);
  assert.doesNotMatch(advisorCard, /97%/);
});

test('main cards show the fixed model name and both supervisor buttons', () => {
  usage._setMetricsForTest(fixture());
  usage.setChoice('hub', 'neon', false);
  usage.setChoice('advisor', 'astra', false);
  const data = usage.decorateSnapshot(snapshot(false));
  const nodes = Object.fromEntries(data.orbit.nodes.map(n => [n.id, n]));

  const hubCard = usage.quotaCardHtml(nodes.hub);
  assert.match(hubCard, /data-model-pick="hub:neon"/);
  assert.match(hubCard, /data-model-pick="hub:astra"/);
  assert.match(hubCard, />Neon</);
  assert.match(hubCard, />Astra</);
  assert.match(hubCard, /model-switch-kicker/);

  const executorCard = usage.quotaCardHtml(nodes.executor);
  assert.match(executorCard, /class="model-fixed">DeepSeek</);

  const advisorCard = usage.quotaCardHtml(nodes.advisor);
  assert.match(advisorCard, /data-role="advisor"/);
  assert.match(advisorCard, /data-model-pick="advisor:astra"/);
  assert.match(advisorCard, /data-model-pick="advisor:opus"/);
  assert.match(advisorCard, /监工额度/);
});

test('a 0% weekly window is an alert, never "normal"', () => {
  usage._setMetricsForTest(fixture());
  usage.setChoice('advisor', 'carbon', true);
  const data = usage.decorateSnapshot(snapshot(true));
  const advisor = data.orbit.nodes.find(n => n.id === 'advisor');
  assert.equal(advisor.display_primary_pct, 60);
  assert.equal(advisor.display_lowest_pct, 0);
  assert.equal(advisor.display_pressure, 'critical');
  const card = usage.quotaCardHtml(advisor);
  assert.match(card, /is-exhausted/);
  assert.match(card, /周额度用尽/);
  assert.match(card, /已用尽/);
  assert.doesNotMatch(card, />正常</);
});

test('direct defaults: hub Astra and supervisors Carbon', () => {
  usage._setMetricsForTest(fixture());
  usage.setChoice('advisor', 'carbon', true);
  usage.setChoice('hub', 'astra', true);
  const data = usage.decorateSnapshot(snapshot(true));
  const nodes = Object.fromEntries(data.orbit.nodes.map(n => [n.id, n]));
  assert.equal(nodes.hub.display_selected, 'astra');
  assert.equal(nodes.hub.display_primary_pct, 12);
  assert.equal(nodes.advisor.display_selected, 'carbon');
  assert.equal(nodes.advisor.display_primary_pct, 60);
  assert.equal(nodes.advisor.display_provider, 'Carbon + Opus');
  assert.match(usage.taskScopeText(data), /Carbon \+ Opus/);
  assert.equal(data.model_view.direct, true);
});

test('antigravity direct: hub Neon and supervisors Astra + Opus, isolated from Codex', () => {
  usage._setMetricsForTest(fixture());
  usage.setChoice('advisor', 'astra', 'antigravity');
  usage.setChoice('hub', 'neon', 'antigravity');
  usage.setChoice('advisor', 'carbon', 'direct');
  usage.setChoice('hub', 'astra', 'direct');

  const neon = snapshot(true, 'antigravity');
  const data = usage.decorateSnapshot(neon);
  const nodes = Object.fromEntries(data.orbit.nodes.map(n => [n.id, n]));
  assert.equal(usage.scopeFor(data), 'antigravity');
  assert.equal(usage.isDirect(data), true);
  assert.equal(nodes.hub.display_selected, 'neon');
  assert.equal(nodes.hub.display_primary_pct, 82);
  assert.equal(nodes.advisor.display_selected, 'astra');
  assert.equal(nodes.advisor.display_primary_pct, 12);
  assert.equal(nodes.advisor.display_provider, 'Astra + Opus');
  assert.match(usage.taskScopeText(data), /Antigravity|Neon/);
  const card = usage.quotaCardHtml(nodes.advisor);
  assert.match(card, /data-model-scope="antigravity"/);

  // The Codex-source view keeps its own choices (Astra + Carbon).
  const codex = usage.decorateSnapshot(snapshot(true, 'codex'));
  const codexNodes = Object.fromEntries(codex.orbit.nodes.map(n => [n.id, n]));
  assert.equal(codexNodes.hub.display_selected, 'astra');
  assert.equal(codexNodes.advisor.display_selected, 'carbon');
  assert.equal(codexNodes.advisor.display_provider, 'Carbon + Opus');
  assert.notEqual(usage.getChoice('advisor', 'antigravity'), usage.getChoice('advisor', 'direct'));
});

test('switching supervisors to Opus uses Opus own 97%, then restores Astra', () => {
  usage._setMetricsForTest(fixture());
  usage.setChoice('advisor', 'opus', false);
  let data = usage.decorateSnapshot(snapshot(false));
  let advisor = data.orbit.nodes.find(n => n.id === 'advisor');
  assert.equal(advisor.display_selected, 'opus');
  assert.equal(advisor.display_primary_pct, 97);
  usage.setChoice('advisor', 'astra', false);
  data = usage.decorateSnapshot(snapshot(false));
  advisor = data.orbit.nodes.find(n => n.id === 'advisor');
  assert.equal(advisor.display_primary_pct, 12);
});

test('expired and stale data are labelled and never shown as live percentages', () => {
  usage._setMetricsForTest(fixture({ astraReset: PAST, astraWeeklyReset: PAST }));
  const expired = usage._modelStateForTest('astra');
  assert.equal(expired.status, 'expired');
  assert.equal(expired.primaryPct, null);
  assert.equal(expired.windows[0].expired, true);

  usage._setMetricsForTest(fixture({ generated_at: new Date(Date.now() - 120000).toISOString() }));
  const stale = usage._modelStateForTest('astra');
  assert.equal(stale.status, 'stale');
});

test('DeepSeek card falls back to measured activity instead of an empty ring', () => {
  usage._setMetricsForTest(fixture());
  const data = usage.decorateSnapshot(snapshot(false));
  const executor = data.orbit.nodes.find(n => n.id === 'executor');
  const html = usage.quotaCardHtml(executor);
  assert.match(html, /data-runtime-start/);
  assert.match(html, /工具调用/);
  assert.match(html, /Token/);
  assert.doesNotMatch(html, /ring-arc/);
});

test('DeepSeek runtime uses the collector current session, not an old review task', () => {
  usage._setMetricsForTest(fixture());
  const snap = snapshot(true);
  snap.tasks[0].created_at = new Date(Date.now() - (3 * 3600 + 31 * 60) * 1000).toISOString();
  snap.tasks[0].updated_at = snap.tasks[0].created_at;
  const data = usage.decorateSnapshot(snap);
  const executor = data.orbit.nodes.find(n => n.id === 'executor');
  assert.equal(executor.display_activity.running, true);
  assert.equal(executor.display_activity.start, usage.getMetrics().models.v4.activity.started_at);
  const html = usage.quotaCardHtml(executor);
  assert.match(html, /当前运行/);
  assert.doesNotMatch(html, /3h 31m/);
});

test('an idle DeepSeek run freezes at its last event', () => {
  const stopped = fixture();
  stopped.models.v4.activity.state = 'idle';
  stopped.models.v4.activity.started_at = new Date(Date.now() - 70000).toISOString();
  stopped.models.v4.activity.last_event_at = new Date(Date.now() - 10000).toISOString();
  stopped.models.v4.activity.tool_calls = 9;
  usage._setMetricsForTest(stopped);
  const data = usage.decorateSnapshot(snapshot(false));
  const executor = data.orbit.nodes.find(n => n.id === 'executor');
  assert.equal(executor.display_activity.running, false);
  assert.equal(executor.display_activity.end, stopped.models.v4.activity.last_event_at);
  const html = usage.quotaCardHtml(executor);
  assert.match(html, /data-runtime-end=/);
  assert.match(html, /空闲/);
  assert.doesNotMatch(html, /数据过期/);
  assert.match(html, /工具调用/);
});

test('fresh snapshot + old last event is idle, not stale, and freezes counts', () => {
  const oldEvent = new Date(Date.now() - 420000).toISOString();
  const idle = fixture();
  idle.models.v4.status = 'stale'; // original resident collector derives this from updated_at
  idle.models.v4.updated_at = oldEvent;
  idle.models.v4.activity.last_event_at = oldEvent;
  idle.models.v4.activity.started_at = new Date(Date.parse(oldEvent) - 90000).toISOString();
  idle.models.v4.activity.state = 'idle';
  usage._setMetricsForTest(idle);

  const executor = usage._modelStateForTest('v4');
  assert.equal(executor.status, 'ok', 'a fresh global snapshot keeps an idle executor Live');
  assert.equal(executor.activityOnly, true);

  const data = usage.decorateSnapshot(snapshot(false));
  const node = data.orbit.nodes.find(n => n.id === 'executor');
  assert.equal(node.display_status, 'ok');
  assert.equal(node.display_idle, true);
  assert.equal(node.display_pressure, 'idle');
  assert.equal(node.display_activity.running, false);
  assert.equal(node.display_activity.idle, true);
  assert.equal(node.display_activity.end, oldEvent);
  assert.equal(data.model_view.roles.executor.idle, true);

  const card = usage.quotaCardHtml(node);
  assert.match(card, /空闲/);
  assert.match(card, /上次活动/);
  assert.match(card, /data-runtime-end=/);
  assert.match(card, /工具调用/);
  assert.match(card, /采集正常/);
  assert.doesNotMatch(card, /数据过期|当前运行/);
  assert.doesNotMatch(usage.miniDot(node), /数据过期/);
  assert.match(usage.miniDot(node), /DeepSeek 空闲/);
  const mini = usage.miniQuotaHtml(node);
  assert.match(mini, /空闲/);
  assert.match(mini, /上次活动/);
  assert.match(mini, /时长/);
  assert.match(mini, /工具 7/);
});

test('an idle executor does not hide another model stale warning', () => {
  const oldEvent = new Date(Date.now() - 420000).toISOString();
  const mixed = fixture();
  mixed.models.v4.status = 'stale';
  mixed.models.v4.updated_at = oldEvent;
  mixed.models.v4.activity.last_event_at = oldEvent;
  mixed.models.v4.activity.state = 'idle';
  mixed.models.astra.status = 'stale';
  mixed.models.astra.updated_at = new Date(Date.now() - 7200000).toISOString();
  usage._setMetricsForTest(mixed);
  usage.setChoice('advisor', 'astra', false);

  assert.equal(usage._modelStateForTest('v4').status, 'ok');
  assert.equal(usage._modelStateForTest('astra').status, 'stale');

  const data = usage.decorateSnapshot(snapshot(false));
  const executor = data.orbit.nodes.find(n => n.id === 'executor');
  const advisor = data.orbit.nodes.find(n => n.id === 'advisor');
  assert.match(usage.quotaCardHtml(executor), /空闲/);
  assert.match(usage.quotaCardHtml(advisor), /数据过期/);
  assert.match(usage.quotaCardHtml(advisor), /采集数据已过期/);
});

test('a disconnected collector still shows stale for activity-only models', () => {
  const disconnected = fixture({ generated_at: new Date(Date.now() - 120000).toISOString() });
  disconnected.models.v4.activity.state = 'idle';
  usage._setMetricsForTest(disconnected);

  const executor = usage._modelStateForTest('v4');
  assert.equal(executor.status, 'stale');
  const data = usage.decorateSnapshot(snapshot(false));
  const node = data.orbit.nodes.find(n => n.id === 'executor');
  assert.equal(node.display_idle, false);
  const card = usage.quotaCardHtml(node);
  assert.match(card, /数据过期/);
  assert.match(card, /采集数据已过期/);
  assert.doesNotMatch(card, /空闲/);
});

test('a missing executor entry is unavailable, not idle', () => {
  const missing = fixture();
  delete missing.models.v4;
  usage._setMetricsForTest(missing);
  const executor = usage._modelStateForTest('v4');
  assert.equal(executor.status, 'unavailable');
  const data = usage.decorateSnapshot(snapshot(false));
  const node = data.orbit.nodes.find(n => n.id === 'executor');
  assert.equal(node.display_idle, false);
  const card = usage.quotaCardHtml(node);
  assert.match(card, /无数据/);
  assert.match(card, /暂无采集数据/);
});

test('topbar mini dots use DeepSeek and surface a 0% weekly window', () => {
  usage._setMetricsForTest(fixture());
  usage.setChoice('advisor', 'carbon', true);
  const data = usage.decorateSnapshot(snapshot(true));
  const nodes = Object.fromEntries(data.orbit.nodes.map(n => [n.id, n]));
  assert.match(usage.miniDot(nodes.executor), /DeepSeek/);
  assert.doesNotMatch(usage.miniDot(nodes.executor), /V4/);
  assert.match(usage.miniDot(nodes.advisor), /周 0%/);
});

test('Astra tokens are labelled cumulative', () => {
  usage._setMetricsForTest(fixture());
  usage.setChoice('advisor', 'astra', false);
  const data = usage.decorateSnapshot(snapshot(false));
  const advisor = data.orbit.nodes.find(n => n.id === 'advisor');
  assert.match(usage.quotaCardHtml(advisor), /累计 Token/);
});

test('contextSummary defaults to Astra and uses the backend numeric supplement', () => {
  const withCollector = fixture();
  withCollector.models.astra.activity = {
    tokens: 1500,
    context_tokens: 600,
    context_window: 8000,
    context_estimated: true,
    cache_read_tokens: 400,
    cache_hit_pct: 40,
  };
  usage._setMetricsForTest(withCollector);
  let summary = usage.contextSummary();
  assert.equal(summary.model_id, 'astra');
  assert.equal(summary.label, 'Astra');
  assert.equal(summary.context_tokens, 600);
  assert.equal(summary.context_pct, 7.5);
  assert.equal(summary.context_estimated, true);
  assert.equal(summary.cache_hit_pct, 40);
  assert.equal(summary.session_cumulative_tokens, 1500);
  assert.equal(summary.context_source, 'collector');

  const oldCollector = fixture();
  oldCollector.models.astra.activity = { tokens: 1500, last_event_at: nowIso() };
  usage._setMetricsForTest(oldCollector);
  usage.setServerContext({
    models: {
      astra: {
        available: true,
        context_tokens: 600,
        context_window: 8000,
        context_pct: 7.5,
        context_estimated: true,
        session_cumulative_tokens: 1500,
        cache_read_tokens: 400,
        cache_hit_pct: 40,
        updated_at: nowIso(),
      },
      v4: { available: true, context_tokens: 300, context_window: 6000, context_pct: 5 },
    },
  });
  summary = usage.contextSummary();
  assert.equal(summary.context_pct, 7.5);
  assert.equal(summary.context_source, 'server');
  assert.equal(summary.session_cumulative_tokens, 1500);
  assert.equal(summary.cache_hit_pct, 40);
  assert.equal(usage.contextSummary('v4').context_pct, 5);

  const decoratedSnap = snapshot(false);
  decoratedSnap.practical = {
    context: {
      models: {
        astra: {
          available: true,
          context_tokens: 600,
          context_window: 8000,
          context_estimated: true,
          session_cumulative_tokens: 1500,
          cache_read_tokens: 400,
          cache_hit_pct: 40,
        },
      },
    },
  };
  usage.setChoice('advisor', 'astra', false);
  const decorated = usage.decorateSnapshot(decoratedSnap);
  const advisor = decorated.orbit.nodes.find(n => n.id === 'advisor');
  assert.equal(advisor.display_activity.context_pct, 7.5);
  assert.equal(advisor.display_activity.cache_hit_pct, 40);
  assert.match(usage.quotaCardHtml(advisor), /上下文/);
  assert.match(usage.quotaCardHtml(advisor), /缓存命中/);

  const cumulativeOnly = fixture();
  cumulativeOnly.models.astra.activity = { tokens: 999999 };
  usage._setMetricsForTest(cumulativeOnly);
  usage.setServerContext(null);
  summary = usage.contextSummary();
  assert.equal(summary.available, false, 'cumulative tokens are never used as context');
  assert.equal(summary.context_tokens, null);
  assert.equal(summary.context_pct, null);
});

test('demo mode is passed through untouched', () => {
  const demo = { is_demo: true, orbit: { nodes: [] } };
  assert.equal(usage.decorateSnapshot(demo), demo);
});

test('normalizer rejects HTML and invalid schema', () => {
  assert.equal(usage.normalizeMetrics('<html>not json</html>'), null);
  assert.equal(usage.normalizeMetrics({ schema_version: 1, generated_at: nowIso(), models: null }), null);
});
