#!/usr/bin/env node
/*
 * TriBody local model-metrics collector.
 *
 * Reads only three deliberately narrow sources:
 *   1. `agy usage --json` -> Gemini shared (Neon/Carbon) and Claude/Opus windows.
 *   2. ~/.codex/sessions/<date>/rollout-*.jsonl -> only event_msg/token_count rows.
 *   3. The current project's ~/.dsh/sessions/<encoded-project>/session-<id>/session.v4.jsonl.zstd
 *      -> numeric aggregates only (tool/call, step/end, usage).
 *
 * Publishes web/model-metrics.json atomically. Never emits prompts, responses,
 * paths, session ids, account names, credentials or free-form provider text.
 * Refuses to publish when the running TriBody service is not loopback-only.
 */
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');

const SCHEMA_VERSION = 1;
const DEFAULT_SERVER = 'http://127.0.0.1:8765';
const DEFAULT_INTERVAL_MS = 5000;
const DEFAULT_AGY_INTERVAL_MS = 5 * 60 * 1000;
const MAX_CODEX_TAIL_BYTES = 128 * 1024;
const MAX_CODEX_DAYS = 14;
const MAX_CODEX_FILES = 200;
const MAX_DSH_FILE_BYTES = 16 * 1024 * 1024;
const MAX_DSH_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DSH_SESSIONS = 3;
const MODEL_SOURCES = new Set(['codex', 'gemini_shared', 'claude', 'dsh']);
const MODEL_IDS = new Set(['astra', 'neon', 'carbon', 'opus', 'v4']);
const WINDOW_NAMES = new Set(['5h', 'weekly', 'other']);
const STATUSES = new Set(['ok', 'stale', 'expired', 'unavailable']);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isoNow() {
  return new Date().toISOString();
}

function finiteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function clampPct(value) {
  if (!Number.isFinite(value)) return null;
  return round1(Math.max(0, Math.min(100, value)));
}

function pctFromFraction(value) {
  const n = finiteNumber(value);
  if (n === null) return null;
  return clampPct(n <= 1 ? n * 100 : n);
}

function toIsoTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  let ms = null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    ms = value < 1e11 ? value * 1000 : value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      ms = n < 1e11 ? n * 1000 : n;
    } else {
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) ms = parsed;
    }
  }
  if (ms === null) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function normalizeWindowName(value) {
  const name = String(value || '').toLowerCase();
  if (/week|7d|seven/.test(name)) return 'weekly';
  if (/5\s*h|5\s*hour|five\s*hour|five_hour|primary/.test(name)) return '5h';
  return WINDOW_NAMES.has(name) ? name : 'other';
}

function windowSort(a, b) {
  const order = { '5h': 0, weekly: 1, other: 2 };
  return (order[a.window] ?? 3) - (order[b.window] ?? 3);
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let remaining = null;
  if (raw.remaining_fraction !== undefined) remaining = pctFromFraction(raw.remaining_fraction);
  else if (raw.remainingFraction !== undefined) remaining = pctFromFraction(raw.remainingFraction);
  else if (raw.remaining_pct !== undefined) remaining = clampPct(finiteNumber(raw.remaining_pct));
  else if (raw.remainingPercent !== undefined) remaining = clampPct(finiteNumber(raw.remainingPercent));
  else if (raw.used_percent !== undefined) {
    const used = finiteNumber(raw.used_percent);
    if (used !== null) remaining = clampPct(100 - used);
  }
  if (remaining === null) return null;
  return {
    window: normalizeWindowName(raw.window ?? raw.window_type ?? raw.windowType ?? raw.period),
    remaining_pct: remaining,
    resets_at: toIsoTimestamp(
      raw.resets_at ?? raw.reset_time ?? raw.resetTime ?? raw.resetsAt ?? raw.reset_at,
    ),
  };
}

function normalizeActivity(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const key of [
    'tool_calls', 'step_end', 'tokens', 'events', 'sessions',
    'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
    'context_tokens', 'context_window',
  ]) {
    const n = finiteNumber(raw[key]);
    if (n !== null && n >= 0) out[key] = Math.round(n);
  }
  const cacheHit = finiteNumber(raw.cache_hit_pct);
  if (cacheHit !== null) out.cache_hit_pct = clampPct(cacheHit);
  if (typeof raw.context_estimated === 'boolean') {
    out.context_estimated = raw.context_estimated;
  }
  for (const key of ['started_at', 'last_event_at']) {
    const stamp = toIsoTimestamp(raw[key]);
    if (stamp) out[key] = stamp;
  }
  if (raw.state === 'running' || raw.state === 'idle' || raw.state === 'unknown') {
    out.state = raw.state;
  }
  return out;
}

function deriveStatus(windows, updatedAt, staleAfterSec, hasActivity) {
  const now = Date.now();
  const active = windows.some(w => !w.resets_at || Date.parse(w.resets_at) > now);
  if (windows.length > 0 && !active) return 'expired';
  const updatedMs = Date.parse(updatedAt);
  if (Number.isFinite(updatedMs) && (now - updatedMs) / 1000 > staleAfterSec) return 'stale';
  if (windows.length > 0 || hasActivity) return 'ok';
  return 'unavailable';
}

function finalizeModel({ id, source, windows = [], updated_at, stale_after_sec, activity, shared_with }) {
  const nowIso = isoNow();
  const updated = toIsoTimestamp(updated_at) || nowIso;
  const cleanWindows = windows
    .map(normalizeWindow)
    .filter(Boolean)
    .map(w => ({
      ...w,
      status: w.resets_at && Date.parse(w.resets_at) <= Date.now() ? 'expired' : 'ok',
    }))
    .sort(windowSort);
  const cleanActivity = normalizeActivity(activity);
  const hasActivity = Object.keys(cleanActivity).length > 0;
  const model = {
    id,
    source,
    status: deriveStatus(cleanWindows, updated, stale_after_sec, hasActivity),
    updated_at: updated,
    stale_after_sec,
    windows: cleanWindows,
  };
  if (shared_with && shared_with.length) model.shared_with = [...new Set(shared_with)];
  if (hasActivity) model.activity = cleanActivity;
  return model;
}

function recomputeModel(model) {
  if (!model) return null;
  const windows = (model.windows || []).map(w => ({
    ...w,
    status: w.resets_at && Date.parse(w.resets_at) <= Date.now() ? 'expired' : 'ok',
  }));
  return {
    ...model,
    windows,
    status: deriveStatus(windows, model.updated_at, model.stale_after_sec || 300, !!model.activity),
  };
}

/* ------------------------------ agy usage ------------------------------ */

function agyGroups(json) {
  const data = json?.command?.data ?? json?.data ?? json ?? {};
  if (Array.isArray(data.groups)) return data.groups;
  if (Array.isArray(json?.groups)) return json.groups;
  if (Array.isArray(data)) return data;
  return [];
}

function parseAgyUsage(json) {
  const out = {};
  for (const group of agyGroups(json)) {
    if (!group || typeof group !== 'object') continue;
    const name = [group.name, group.title, group.label, group.id].filter(Boolean).join(' ');
    let kind = null;
    if (/gemini|neon|carbon/i.test(name)) kind = 'gemini';
    else if (/claude|opus|gpt/i.test(name)) kind = 'claude';
    if (!kind || out[kind]) continue;
    const buckets = Array.isArray(group.buckets)
      ? group.buckets
      : Array.isArray(group.windows)
        ? group.windows
        : [];
    const windows = buckets.map(normalizeWindow).filter(Boolean).sort(windowSort);
    if (windows.length) out[kind] = { windows };
  }
  return out;
}

// The official CLI installer drops agy.exe under %LOCALAPPDATA%\agy\bin and
// only adds it to PATH for newly opened shells. Fall back to that absolute
// location so the collector works right after installation.
function defaultAgyBin() {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const local = path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    try {
      if (fs.existsSync(local)) return local;
    } catch {}
  }
  return 'agy';
}

function runAgyUsage({ command = defaultAgyBin(), timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ['usage', '--json'],
      {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        shell: process.platform === 'win32',
      },
      (error, stdout) => {
        if (error) {
          reject(new Error('agy_usage_failed'));
          return;
        }
        resolve(String(stdout || ''));
      },
    );
  });
}

async function collectAgyUsage(options = {}) {
  const text = await runAgyUsage(options);
  let json;
  try {
    json = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  const parsed = parseAgyUsage(json);
  if (!parsed.gemini && !parsed.claude) return null;
  return { ...parsed, updated_at: isoNow() };
}

/* ------------------------------- Codex -------------------------------- */

function parseCodexTokenEvent(obj) {
  if (!obj || obj.type !== 'event_msg') return null;
  const payload = obj.payload;
  if (!payload || payload.type !== 'token_count') return null;
  const timestamp = toIsoTimestamp(obj.timestamp ?? obj.at ?? obj.time);
  if (!timestamp) return null;
  const rate = payload.rate_limits ?? payload.rateLimits ?? {};
  const specs = [
    ['5h', rate.primary ?? rate.primary_window],
    ['weekly', rate.secondary ?? rate.secondary_window],
  ];
  const windows = [];
  for (const [window, raw] of specs) {
    if (!raw || typeof raw !== 'object') continue;
    const used = finiteNumber(raw.used_percent ?? raw.usedPercent);
    if (used === null) continue;
    windows.push({
      window,
      remaining_pct: clampPct(100 - used),
      resets_at: toIsoTimestamp(raw.resets_at ?? raw.resetsAt),
    });
  }
  const info = payload.info && typeof payload.info === 'object' ? payload.info : {};
  const totalUsage = info.total_token_usage ?? info.totalTokenUsage ?? {};
  const lastUsage = info.last_token_usage ?? info.lastTokenUsage ?? {};
  const total = finiteNumber(totalUsage.total_tokens ?? totalUsage.totalTokens);
  const input = finiteNumber(totalUsage.input_tokens ?? totalUsage.inputTokens);
  const cachedInput = finiteNumber(
    totalUsage.cached_input_tokens ?? totalUsage.cachedInputTokens,
  );
  const output = finiteNumber(totalUsage.output_tokens ?? totalUsage.outputTokens);
  const contextWindow = finiteNumber(
    info.model_context_window
      ?? info.context_window
      ?? info.modelContextWindow
      ?? info.contextWindow,
  );
  const lastTotal = finiteNumber(
    lastUsage.total_tokens ?? lastUsage.totalTokens,
  );
  const hasNumbers = [total, input, cachedInput, output, contextWindow, lastTotal]
    .some(value => value !== null && value >= 0);
  if (!windows.length && !hasNumbers) return null;
  const activity = { last_event_at: timestamp };
  if (total !== null && total >= 0) activity.tokens = Math.round(total);
  if (input !== null && input >= 0) activity.input_tokens = Math.round(input);
  if (cachedInput !== null && cachedInput >= 0) activity.cache_read_tokens = Math.round(cachedInput);
  if (output !== null && output >= 0) activity.output_tokens = Math.round(output);
  if (contextWindow !== null && contextWindow > 0) {
    activity.context_window = Math.round(contextWindow);
  }
  if (lastTotal !== null && lastTotal >= 0) {
    // last_token_usage is the most recent input snapshot.  It is an estimate of
    // occupancy, never the cumulative session total.
    activity.context_tokens = Math.round(lastTotal);
    activity.context_estimated = true;
  }
  if (input !== null && input > 0 && cachedInput !== null && cachedInput >= 0) {
    activity.cache_hit_pct = clampPct((cachedInput / input) * 100);
  }
  return { timestamp, windows, activity };
}

async function readTailText(file, maxBytes = MAX_CODEX_TAIL_BYTES) {
  let handle = null;
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size <= 0) return '';
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    handle = await fsp.open(file, 'r');
    let read = 0;
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    let text = buffer.toString('utf8');
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text;
  } catch {
    return '';
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function listCodexRolloutFiles(home, { maxDays = MAX_CODEX_DAYS, maxFiles = MAX_CODEX_FILES } = {}) {
  const root = path.join(home, '.codex', 'sessions');
  const files = [];
  const now = new Date();
  for (let offset = 0; offset < maxDays && files.length < maxFiles; offset += 1) {
    const localDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const utcDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
    const dirs = new Set([
      path.join(root, String(localDay.getFullYear()), String(localDay.getMonth() + 1).padStart(2, '0'), String(localDay.getDate()).padStart(2, '0')),
      path.join(root, String(utcDay.getUTCFullYear()), String(utcDay.getUTCMonth() + 1).padStart(2, '0'), String(utcDay.getUTCDate()).padStart(2, '0')),
    ]);
    for (const dir of dirs) {
      let names = [];
      try {
        names = await fsp.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!/^rollout-.*\.jsonl$/i.test(name)) continue;
        files.push(path.join(dir, name));
        if (files.length >= maxFiles) break;
      }
      if (files.length >= maxFiles) break;
    }
  }
  return files;
}

async function collectCodex(home) {
  const files = await listCodexRolloutFiles(home);
  let latest = null;
  let latestWindows = [];
  let latestWindowsAt = '';
  for (const file of files) {
    const text = await readTailText(file);
    if (!text || !text.includes('token_count')) continue;
    for (const line of text.split(/\r?\n/)) {
      if (!line || !line.includes('token_count')) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const event = parseCodexTokenEvent(parsed);
      if (!event) continue;
      if (!latest || event.timestamp > latest.timestamp) latest = event;
      if (event.windows.length && event.timestamp > latestWindowsAt) {
        latestWindows = event.windows;
        latestWindowsAt = event.timestamp;
      }
    }
  }
  if (!latest) return null;
  return finalizeModel({
    id: 'astra',
    source: 'codex',
    // Rate-limit windows are often present only on some token_count rows.  Keep
    // the newest windows even when the newest activity row is numeric-only.
    windows: latestWindows,
    updated_at: latest.timestamp,
    stale_after_sec: 3600,
    activity: latest.activity,
  });
}

/* -------------------------------- DSH --------------------------------- */

function deriveProjectSessionDir(project, home) {
  const encoded = path.resolve(project).replace(/[\\/:]+/g, '-');
  return path.join(home, '.dsh', 'sessions', `--${encoded}--`);
}

async function readDshSessionText(file) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_DSH_FILE_BYTES) return null;
  let compressed;
  try {
    compressed = await fsp.readFile(file);
  } catch {
    return null;
  }
  try {
    const output = zlib.zstdDecompressSync(compressed, {
      maxOutputLength: MAX_DSH_DECOMPRESSED_BYTES,
    });
    if (!output || output.length > MAX_DSH_DECOMPRESSED_BYTES) return null;
    return output.toString('utf8');
  } catch {
    return null;
  }
}

function aggregateDshJsonl(text) {
  const aggregate = {
    tool_calls: 0,
    step_end: 0,
    events: 0,
    hasTokens: false,
    tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    session_tokens_seen: 0,
    context_tokens: null,
    context_window: null,
    context_estimated: false,
    started_at: null,
    last_event_at: null,
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    aggregate.events += 1;
    const type = String(obj.type ?? obj.event ?? obj.kind ?? '').toLowerCase();
    if (type === 'tool/call' || type === 'tool_call' || type === 'toolcall') aggregate.tool_calls += 1;
    if (type === 'step/end' || type === 'step_end' || type === 'stepend') aggregate.step_end += 1;
    const stamp = toIsoTimestamp(obj.timestamp ?? obj.time ?? obj.ts ?? obj.at);
    if (stamp) {
      if (!aggregate.started_at || stamp < aggregate.started_at) aggregate.started_at = stamp;
      if (!aggregate.last_event_at || stamp > aggregate.last_event_at) aggregate.last_event_at = stamp;
    }
    const usage = obj.usage ?? obj.payload?.usage ?? obj.token_usage ?? obj.tokenUsage;
    if (usage && typeof usage === 'object') {
      const input = finiteNumber(usage.input_tokens ?? usage.inputTokens);
      const output = finiteNumber(usage.output_tokens ?? usage.outputTokens);
      const cacheRead = finiteNumber(
        usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cache_read_tokens ?? usage.cacheReadTokens,
      );
      const cacheWrite = finiteNumber(
        usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens ?? usage.cache_write_tokens ?? usage.cacheWriteTokens,
      );
      if (input !== null && input >= 0) aggregate.input_tokens += Math.round(input);
      if (output !== null && output >= 0) aggregate.output_tokens += Math.round(output);
      if (cacheRead !== null && cacheRead >= 0) aggregate.cache_read_tokens += Math.round(cacheRead);
      if (cacheWrite !== null && cacheWrite >= 0) aggregate.cache_write_tokens += Math.round(cacheWrite);
      const total = finiteNumber(
        usage.total_tokens ?? usage.totalTokens ?? usage.total,
      );
      if (total !== null && total >= 0) {
        aggregate.tokens += Math.round(total);
        aggregate.hasTokens = true;
      } else {
        if (input !== null || output !== null) {
          aggregate.tokens += Math.round(Math.max(0, input || 0) + Math.max(0, output || 0));
          aggregate.hasTokens = true;
        }
      }
      const lastUsage = usage.last_token_usage ?? usage.lastTokenUsage
        ?? obj.payload?.info?.last_token_usage ?? obj.payload?.info?.lastTokenUsage;
      const window = finiteNumber(
        usage.context_window ?? usage.contextWindow ?? obj.payload?.info?.context_window ?? obj.payload?.info?.contextWindow,
      );
      if (window !== null && window > 0) aggregate.context_window = Math.round(window);
      if (lastUsage && typeof lastUsage === 'object') {
        const lastTotal = finiteNumber(lastUsage.total_tokens ?? lastUsage.totalTokens ?? lastUsage.total);
        const lastInput = finiteNumber(lastUsage.input_tokens ?? lastUsage.inputTokens);
        const lastOutput = finiteNumber(lastUsage.output_tokens ?? lastUsage.outputTokens);
        const lastWindow = finiteNumber(lastUsage.context_window ?? lastUsage.contextWindow);
        if (lastWindow !== null && lastWindow > 0) aggregate.context_window = Math.round(lastWindow);
        if (lastTotal !== null && lastTotal >= 0) {
          aggregate.context_tokens = Math.round(lastTotal);
          aggregate.context_estimated = false;
        } else if (lastInput !== null || lastOutput !== null) {
          aggregate.context_tokens = Math.round(Math.max(0, lastInput || 0) + Math.max(0, lastOutput || 0));
          aggregate.context_estimated = true;
        }
      }
    }
  }
  const activity = {
    tool_calls: aggregate.tool_calls,
    step_end: aggregate.step_end,
    events: aggregate.events,
    state:
      aggregate.last_event_at && Date.now() - Date.parse(aggregate.last_event_at) <= 120000
        ? 'running'
        : 'idle',
  };
  if (aggregate.started_at) activity.started_at = aggregate.started_at;
  if (aggregate.last_event_at) activity.last_event_at = aggregate.last_event_at;
  if (aggregate.hasTokens) activity.tokens = aggregate.tokens;
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']) {
    if (aggregate[key] > 0) activity[key] = aggregate[key];
  }
  if (aggregate.context_tokens !== null) activity.context_tokens = aggregate.context_tokens;
  if (aggregate.context_window !== null) activity.context_window = aggregate.context_window;
  if (aggregate.context_tokens !== null) activity.context_estimated = aggregate.context_estimated;
  const cacheBase = aggregate.cache_read_tokens + aggregate.input_tokens;
  if (cacheBase > 0 && aggregate.cache_read_tokens >= 0) {
    activity.cache_hit_pct = round1((aggregate.cache_read_tokens / cacheBase) * 100);
  }
  return activity;
}

async function listDshSessions(root) {
  let entries = [];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return { sessions: [], total: 0 };
  }
  const sessions = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^session-/.test(entry.name)) continue;
    const file = path.join(root, entry.name, 'session.v4.jsonl.zstd');
    let stat;
    try {
      stat = await fsp.stat(file);
    } catch {
      continue;
    }
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_DSH_FILE_BYTES) {
      sessions.push({ file, mtimeMs: stat.mtimeMs });
    }
  }
  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { sessions: sessions.slice(0, MAX_DSH_SESSIONS), total: sessions.length };
}

async function collectDsh(project, home) {
  const root = deriveProjectSessionDir(project, home);
  const listed = await listDshSessions(root);
  if (!listed.sessions.length) return null;
  let best = null;
  for (const candidate of listed.sessions) {
    const text = await readDshSessionText(candidate.file);
    if (!text) continue;
    const activity = aggregateDshJsonl(text);
    if (!best || String(activity.last_event_at || '') > String(best.last_event_at || '')) {
      best = activity;
    }
  }
  if (!best) return null;
  best.sessions = listed.total;
  return finalizeModel({
    id: 'v4',
    source: 'dsh',
    windows: [],
    updated_at: best.last_event_at || isoNow(),
    stale_after_sec: 300,
    activity: best,
  });
}

/* ------------------------------ Snapshot ------------------------------- */

function buildSnapshot({ agy = null, codex = null, dsh = null, now = new Date() } = {}) {
  const models = {};
  const add = model => {
    if (!model) return;
    models[model.id] = recomputeModel(model);
  };
  if (agy?.gemini) {
    add(finalizeModel({
      id: 'neon',
      source: 'gemini_shared',
      windows: agy.gemini.windows,
      updated_at: agy.updated_at,
      stale_after_sec: 900,
      shared_with: ['carbon'],
    }));
    add(finalizeModel({
      id: 'carbon',
      source: 'gemini_shared',
      windows: agy.gemini.windows,
      updated_at: agy.updated_at,
      stale_after_sec: 900,
      shared_with: ['neon'],
    }));
  }
  if (agy?.claude) {
    add(finalizeModel({
      id: 'opus',
      source: 'claude',
      windows: agy.claude.windows,
      updated_at: agy.updated_at,
      stale_after_sec: 900,
    }));
  }
  add(codex);
  add(dsh);
  return {
    schema_version: SCHEMA_VERSION,
    generated_at: now.toISOString(),
    stale_after_sec: 20,
    models,
  };
}

function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase();
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'].includes(value);
}

async function checkLoopbackService(server = DEFAULT_SERVER, timeoutMs = 1800) {
  try {
    const url = new URL('/api/remote-info', server);
    const res = await fetch(url, {
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, reason: 'service_unavailable' };
    const info = await res.json();
    if (!info || typeof info !== 'object' || typeof info.host !== 'string') {
      return { ok: false, reason: 'service_unavailable' };
    }
    if (!isLoopbackHost(info.host)) return { ok: false, reason: 'non_loopback_listen' };
    return { ok: true, host: info.host };
  } catch {
    return { ok: false, reason: 'service_unavailable' };
  }
}

function atomicWriteJson(file, payload) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

function validateSnapshot(snapshot) {
  if (!snapshot || snapshot.schema_version !== SCHEMA_VERSION) return false;
  if (!toIsoTimestamp(snapshot.generated_at)) return false;
  if (!snapshot.models || typeof snapshot.models !== 'object') return false;
  for (const [id, model] of Object.entries(snapshot.models)) {
    if (!MODEL_IDS.has(id) || !model || model.id !== id) return false;
    if (!MODEL_SOURCES.has(model.source) || !STATUSES.has(model.status)) return false;
    if (!toIsoTimestamp(model.updated_at)) return false;
    if (!Array.isArray(model.windows)) return false;
    for (const window of model.windows) {
      if (!WINDOW_NAMES.has(window.window)) return false;
      if (typeof window.remaining_pct !== 'number' || window.remaining_pct < 0 || window.remaining_pct > 100) return false;
      if (window.resets_at && !toIsoTimestamp(window.resets_at)) return false;
    }
  }
  return true;
}

/* -------------------------------- CLI ---------------------------------- */

function parseArgs(argv) {
  const options = {
    once: false,
    intervalMs: DEFAULT_INTERVAL_MS,
    agyIntervalMs: DEFAULT_AGY_INTERVAL_MS,
    server: DEFAULT_SERVER,
    out: null,
    project: process.cwd(),
    home: os.homedir(),
    agy: true,
    help: false,
  };
  for (const arg of argv) {
    if (arg === '--once') options.once = true;
    else if (arg === '--no-agy') options.agy = false;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('--interval=')) options.intervalMs = Number(arg.slice(11));
    else if (arg.startsWith('--agy-interval=')) options.agyIntervalMs = Number(arg.slice(15));
    else if (arg.startsWith('--server=')) options.server = arg.slice(9);
    else if (arg.startsWith('--out=')) options.out = arg.slice(6);
    else if (arg.startsWith('--project=')) options.project = arg.slice(10);
    else if (arg.startsWith('--home=')) options.home = arg.slice(7);
    else throw new Error(`unknown_argument:${arg}`);
  }
  options.intervalMs = Math.max(1000, Number.isFinite(options.intervalMs) ? options.intervalMs : DEFAULT_INTERVAL_MS);
  options.agyIntervalMs = Math.max(60000, Number.isFinite(options.agyIntervalMs) ? options.agyIntervalMs : DEFAULT_AGY_INTERVAL_MS);
  options.project = path.resolve(options.project);
  options.home = path.resolve(options.home);
  options.out = path.resolve(options.out || path.join(options.project, 'web', 'model-metrics.json'));
  return options;
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch {
    console.error('[model-metrics] bad arguments; use --help');
    return 2;
  }
  if (options.help) {
    console.log(
      [
        'Usage: node scripts/model_metrics.cjs [--once] [--interval=5000] [--agy-interval=300000]',
        '       [--out=web/model-metrics.json] [--project=PATH] [--home=PATH] [--server=URL] [--no-agy]',
        '',
        'Publishes local metrics only while the TriBody service listens on loopback.',
      ].join('\n'),
    );
    return 0;
  }

  const cache = { agy: null, codex: null, dsh: null, lastAgyAt: 0 };
  let lastGateReason = '';
  const logGate = reason => {
    if (reason !== lastGateReason) {
      lastGateReason = reason;
      console.error(`[model-metrics] paused (${reason})`);
    }
  };

  async function refresh() {
    const gate = await checkLoopbackService(options.server);
    if (!gate.ok) {
      logGate(gate.reason);
      return false;
    }
    lastGateReason = '';

    if (options.agy && Date.now() - cache.lastAgyAt >= options.agyIntervalMs) {
      cache.lastAgyAt = Date.now();
      try {
        const agy = await collectAgyUsage();
        if (agy) cache.agy = agy;
      } catch {
        // Keep the previous numeric snapshot; it becomes stale by timestamp.
      }
    }

    try {
      const codex = await collectCodex(options.home);
      if (codex) cache.codex = codex;
    } catch {}
    try {
      const dsh = await collectDsh(options.project, options.home);
      if (dsh) cache.dsh = dsh;
    } catch {}

    const snapshot = buildSnapshot({ agy: cache.agy, codex: cache.codex, dsh: cache.dsh });
    if (!validateSnapshot(snapshot)) {
      console.error('[model-metrics] skipped invalid snapshot');
      return false;
    }
    atomicWriteJson(options.out, snapshot);
    return true;
  }

  if (options.once) {
    return (await refresh()) ? 0 : 2;
  }

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  while (!stopping) {
    try {
      await refresh();
    } catch {
      console.error('[model-metrics] refresh failed; retrying');
    }
    if (!stopping) await sleep(options.intervalMs);
  }
  return 0;
}

module.exports = {
  SCHEMA_VERSION,
  MAX_DSH_FILE_BYTES,
  aggregateDshJsonl,
  atomicWriteJson,
  buildSnapshot,
  checkLoopbackService,
  collectAgyUsage,
  collectCodex,
  collectDsh,
  deriveProjectSessionDir,
  finalizeModel,
  isLoopbackHost,
  listCodexRolloutFiles,
  normalizeWindow,
  parseAgyUsage,
  parseCodexTokenEvent,
  parseArgs,
  pctFromFraction,
  readDshSessionText,
  recomputeModel,
  toIsoTimestamp,
  validateSnapshot,
};

if (require.main === module) {
  main()
    .then(code => {
      if (code !== 0) process.exitCode = code;
    })
    .catch(() => {
      process.exitCode = 1;
    });
}
