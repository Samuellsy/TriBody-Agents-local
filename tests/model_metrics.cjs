'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const metrics = require('../scripts/model_metrics.cjs');

const FUTURE = '2099-01-01T00:00:00.000Z';
const EARLIER = '2098-12-01T00:00:00.000Z';
const PAST = '2000-01-01T00:00:00.000Z';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tribody-metrics-test-'));
}

function agyFixture() {
  return {
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models (Neon, Carbon shared)',
            buckets: [
              { window: 'weekly', remaining_fraction: 0.64, reset_time: EARLIER },
              { window: '5h', remaining_fraction: 0.82, reset_time: FUTURE },
            ],
          },
          {
            name: 'Claude and GPT models (Opus)',
            buckets: [
              { window: 'weekly', remaining_fraction: 0.97, reset_time: FUTURE },
            ],
          },
        ],
      },
    },
  };
}

test('agy parser keeps both windows and explicit shared group mapping', () => {
  const parsed = metrics.parseAgyUsage(agyFixture());
  assert.equal(parsed.gemini.windows.length, 2);
  assert.deepEqual(parsed.gemini.windows.map(w => w.window), ['5h', 'weekly']);
  assert.equal(parsed.gemini.windows[0].remaining_pct, 82);
  assert.equal(parsed.claude.windows[0].remaining_pct, 97);
});

test('codex parser accepts only event_msg/token_count and ignores content', () => {
  const event = {
    timestamp: '2099-01-02T03:04:05.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: 23.5, resets_at: 4102444800 },
        secondary: { used_percent: 48, resets_at: 4102444801 },
      },
      info: { total_token_usage: { total_tokens: 12345 } },
    },
  };
  const parsed = metrics.parseCodexTokenEvent(event);
  assert.equal(parsed.windows.length, 2);
  assert.equal(parsed.windows[0].remaining_pct, 76.5);
  assert.equal(parsed.activity.tokens, 12345);
  assert.equal(metrics.parseCodexTokenEvent({
    type: 'event_msg',
    payload: { type: 'agent_message', text: 'PRIVATE-CONTENT' },
  }), null);
});

test('codex parser keeps context, cumulative and cache numbers without rate windows', () => {
  const event = {
    timestamp: '2099-01-02T03:04:05.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        model_context_window: 8000,
        last_token_usage: { total_tokens: 600, input_tokens: 500, cached_input_tokens: 300, output_tokens: 100 },
        total_token_usage: {
          total_tokens: 1500, input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100,
        },
      },
      content: 'PRIVATE-CONTENT',
    },
  };
  const parsed = metrics.parseCodexTokenEvent(event);
  assert.ok(parsed);
  assert.equal(parsed.windows.length, 0);
  assert.equal(parsed.activity.tokens, 1500);
  assert.equal(parsed.activity.input_tokens, 1000);
  assert.equal(parsed.activity.cache_read_tokens, 400);
  assert.equal(parsed.activity.output_tokens, 100);
  assert.equal(parsed.activity.context_window, 8000);
  // last_token_usage is context occupancy, not the 1500 cumulative total.
  assert.equal(parsed.activity.context_tokens, 600);
  assert.equal(parsed.activity.context_estimated, true);
  assert.equal(parsed.activity.cache_hit_pct, 40);
  assert.equal(JSON.stringify(parsed).includes('PRIVATE'), false);
  const model = metrics.finalizeModel({
    id: 'astra', source: 'codex', windows: parsed.windows,
    updated_at: parsed.timestamp, stale_after_sec: 3600, activity: parsed.activity,
  });
  assert.equal(model.activity.context_tokens, 600);
  assert.equal(model.activity.cache_hit_pct, 40);
});

test('DSH aggregation exposes counts only, never raw text', () => {
  const text = [
    JSON.stringify({ type: 'tool/call', timestamp: EARLIER, content: 'PRIVATE-TOOL-ARGS', usage: { total_tokens: 100 } }),
    JSON.stringify({ type: 'tool/call', timestamp: EARLIER, content: 'PRIVATE-TOOL-ARGS' }),
    JSON.stringify({ type: 'step/end', timestamp: FUTURE }),
    JSON.stringify({ type: 'message', timestamp: FUTURE, content: 'PRIVATE-MESSAGE' }),
  ].join('\n');
  const activity = metrics.aggregateDshJsonl(text);
  assert.equal(activity.tool_calls, 2);
  assert.equal(activity.step_end, 1);
  assert.equal(activity.events, 4);
  assert.equal(activity.tokens, 100);
  assert.equal(activity.started_at, EARLIER);
  assert.equal(activity.last_event_at, FUTURE);
  assert.equal(JSON.stringify(activity).includes('PRIVATE'), false);
});

test('project session directory is derived without scanning other projects', () => {
  const home = 'C:\\Users\\ADMIN';
  const project = 'C:\\Users\\ADMIN\\TriBody-Agents';
  assert.equal(
    metrics.deriveProjectSessionDir(project, home),
    path.join(home, '.dsh', 'sessions', '--C-Users-ADMIN-TriBody-Agents--'),
  );
});

test('snapshot contains independent model windows and no private strings', () => {
  const now = new Date();
  const snapshot = metrics.buildSnapshot({
    agy: { ...metrics.parseAgyUsage(agyFixture()), updated_at: now.toISOString() },
    codex: metrics.finalizeModel({
      id: 'astra',
      source: 'codex',
      windows: [{ window: '5h', remaining_pct: 12, resets_at: FUTURE }],
      updated_at: now.toISOString(),
      stale_after_sec: 3600,
      activity: { tokens: 500, last_event_at: now.toISOString() },
    }),
    dsh: metrics.finalizeModel({
      id: 'v4',
      source: 'dsh',
      windows: [],
      updated_at: now.toISOString(),
      stale_after_sec: 300,
      activity: { tool_calls: 7, step_end: 3, tokens: 900, started_at: now.toISOString(), state: 'running' },
    }),
    now,
  });
  assert.equal(metrics.validateSnapshot(snapshot), true);
  assert.equal(snapshot.models.neon.windows.length, 2);
  assert.deepEqual(snapshot.models.neon.shared_with, ['carbon']);
  assert.equal(snapshot.models.astra.windows[0].remaining_pct, 12);
  assert.equal(snapshot.models.opus.windows[0].remaining_pct, 97);
  assert.equal(snapshot.models.v4.windows.length, 0);
  assert.equal(snapshot.models.v4.activity.tool_calls, 7);
  assert.equal(JSON.stringify(snapshot).includes('PRIVATE'), false);
});

test('expired windows are marked expired and loopback gate is exact', () => {
  const model = metrics.finalizeModel({
    id: 'astra',
    source: 'codex',
    windows: [{ window: '5h', remaining_pct: 12, resets_at: PAST }],
    updated_at: new Date().toISOString(),
    stale_after_sec: 3600,
  });
  assert.equal(model.status, 'expired');
  assert.equal(model.windows[0].status, 'expired');
  assert.equal(metrics.isLoopbackHost('127.0.0.1'), true);
  assert.equal(metrics.isLoopbackHost('::1'), true);
  assert.equal(metrics.isLoopbackHost('0.0.0.0'), false);
  assert.equal(metrics.isLoopbackHost('192.168.1.10'), false);
});

test('bounded zstd reader returns synthetic session text', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const text = '{"type":"step/end"}\n';
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(text)));
  assert.equal(await metrics.readDshSessionText(file), text);
});

test('collectDsh reads only the derived project directory', async () => {
  const home = tempDir();
  const project = path.join(home, 'TriBody-Agents');
  const sessionDir = metrics.deriveProjectSessionDir(project, home);
  fs.mkdirSync(path.join(sessionDir, 'session-1'), { recursive: true });
  const text = [
    JSON.stringify({ type: 'tool/call', timestamp: EARLIER }),
    JSON.stringify({ type: 'step/end', timestamp: FUTURE, usage: { input_tokens: 10, output_tokens: 20 } }),
  ].join('\n');
  fs.writeFileSync(
    path.join(sessionDir, 'session-1', 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(text)),
  );
  const model = await metrics.collectDsh(project, home);
  assert.equal(model.id, 'v4');
  assert.equal(model.activity.tool_calls, 1);
  assert.equal(model.activity.step_end, 1);
  assert.equal(model.activity.tokens, 30);
  assert.equal(model.activity.sessions, 1);
});

test('collectCodex finds the latest token_count event by event time', async () => {
  const home = tempDir();
  const day = new Date();
  const dir = path.join(
    home,
    '.codex',
    'sessions',
    String(day.getUTCFullYear()),
    String(day.getUTCMonth() + 1).padStart(2, '0'),
    String(day.getUTCDate()).padStart(2, '0'),
  );
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-1.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', text: 'PRIVATE' } }),
    JSON.stringify({
      timestamp: '2099-01-02T03:04:05.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: { primary: { used_percent: 20, resets_at: 4102444800 } },
        info: { total_token_usage: { total_tokens: 42 } },
      },
    }),
    JSON.stringify({
      timestamp: '2099-01-02T04:04:05.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: { primary: { used_percent: 25, resets_at: 4102444800 } },
        info: { total_token_usage: { total_tokens: 99 } },
      },
    }),
  ].join('\n'));
  const model = await metrics.collectCodex(home);
  assert.equal(model.windows[0].remaining_pct, 75);
  assert.equal(model.activity.tokens, 99);
  assert.equal(JSON.stringify(model).includes('PRIVATE'), false);
});

test('atomic write creates valid JSON', () => {
  const dir = tempDir();
  const file = path.join(dir, 'web', 'model-metrics.json');
  const payload = { schema_version: 1, generated_at: new Date().toISOString(), stale_after_sec: 20, models: {} };
  metrics.atomicWriteJson(file, payload);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), payload);
});
