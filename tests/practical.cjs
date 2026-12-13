'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const metrics = require('../scripts/model_metrics.cjs');
const usage = require('../web/model-usage.js');

const NOW = new Date().toISOString();

test('DSH aggregate keeps context numeric, cache and session totals separate', () => {
  const text = [
    JSON.stringify({
      type: 'step/end',
      timestamp: NOW,
      content: 'PRIVATE-PROMPT',
      usage: {
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_input_tokens: 600,
        cache_creation_input_tokens: 50,
        total_tokens: 1200,
        context_window: 200000,
        last_token_usage: { total_tokens: 48000 },
      },
    }),
  ].join('\n');
  const activity = metrics.aggregateDshJsonl(text);
  assert.equal(activity.tokens, 1200);
  assert.equal(activity.input_tokens, 1000);
  assert.equal(activity.output_tokens, 200);
  assert.equal(activity.cache_read_tokens, 600);
  assert.equal(activity.cache_write_tokens, 50);
  assert.equal(activity.context_tokens, 48000);
  assert.equal(activity.context_window, 200000);
  assert.equal(activity.context_estimated, false);
  assert.ok(activity.cache_hit_pct > 0);
  assert.equal(JSON.stringify(activity).includes('PRIVATE'), false);
});

test('missing last_token_usage derives an explicitly estimated context value', () => {
  const text = JSON.stringify({
    type: 'step/end',
    timestamp: NOW,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      context_window: 1000,
      last_token_usage: { input_tokens: 300, output_tokens: 100 },
    },
  });
  const activity = metrics.aggregateDshJsonl(text);
  assert.equal(activity.context_tokens, 400);
  assert.equal(activity.context_estimated, true);
  assert.equal(activity.context_window, 1000);
});

test('payload.info last_token_usage is read when usage does not carry it', () => {
  const text = JSON.stringify({
    type: 'step/end',
    timestamp: NOW,
    payload: { info: { last_token_usage: { total_tokens: 321 }, context_window: 4096 } },
    usage: { input_tokens: 10, output_tokens: 2 },
  });
  const activity = metrics.aggregateDshJsonl(text);
  assert.equal(activity.context_tokens, 321);
  assert.equal(activity.context_window, 4096);
});

test('model usage normalizes only bounded numeric context fields', () => {
  const clean = usage.normalizeMetrics({
    schema_version: 1,
    generated_at: NOW,
    stale_after_sec: 20,
    models: {
      v4: {
        id: 'v4',
        source: 'dsh',
        status: 'ok',
        updated_at: NOW,
        stale_after_sec: 300,
        windows: [],
        activity: {
          tokens: 12345,
          context_tokens: 48000,
          context_window: 200000,
          cache_read_tokens: 600,
          cache_hit_pct: 37.5,
          context_estimated: false,
          private_prompt: 'SECRET',
        },
      },
    },
  });
  const activity = clean.models.v4.activity;
  assert.equal(activity.context_tokens, 48000);
  assert.equal(activity.cache_hit_pct, 37.5);
  assert.equal(activity.private_prompt, undefined);
  assert.equal(JSON.stringify(clean).includes('SECRET'), false);
});

test('an unavailable model card does not invent a quota percentage', () => {
  const node = {
    id: 'hub',
    display_status: 'stale',
    display_primary_pct: 40,
    display_selected: 'neon',
    display_name: 'Neon',
    display_provider: 'Gemini',
    color: '#3B82F6',
    windows: [],
  };
  const html = usage.quotaCardHtml(node);
  assert.match(html, /无数据|No data/);
  assert.equal(html.includes('>40%<'), false);
});
