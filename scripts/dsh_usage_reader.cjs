// Read-only DSH session reader. It deliberately returns only numeric usage,
// turn metadata and the session's cwd/origin; never prompts, messages, tool
// outputs or transcript text.
'use strict';

const fs = require('fs');
const zlib = require('zlib');

function decode(path) {
  const raw = fs.readFileSync(path);
  if (path.endsWith('.zstd')) {
    return zlib.zstdDecompressSync(raw).toString('utf8');
  }
  return raw.toString('utf8');
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function usageOf(value) {
  if (!value || typeof value !== 'object') return null;
  const input = number(value.inputTokens);
  const cached = number(value.cacheReadTokens);
  const output = number(value.outputTokens);
  const total = number(value.totalTokens);
  if (input === null && cached === null && output === null && total === null) return null;
  return {
    input: input === null ? 0 : input,
    cached: cached === null ? 0 : cached,
    output: output === null ? 0 : output,
    total: total === null ? (input || 0) + (cached || 0) + (output || 0) : total,
  };
}

function main() {
  const path = process.argv[2];
  if (!path) {
    console.error('usage: dsh_usage_reader.cjs <session-file>');
    process.exit(2);
  }
  let text;
  try {
    text = decode(path);
  } catch (error) {
    console.log(JSON.stringify({ok: false, error: 'decode_failed'}));
    process.exit(1);
  }
  const session = {id: null, cwd: null, origin: null, parentSession: null, createdAt: null};
  const records = [];
  const turns = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type === 'session') {
      session.id = typeof obj.id === 'string' ? obj.id : null;
      session.cwd = typeof obj.cwd === 'string' ? obj.cwd : null;
      session.origin = typeof obj.origin === 'string' ? obj.origin : null;
      session.parentSession = typeof obj.parentSession === 'string' ? obj.parentSession : null;
      session.createdAt = number(obj.createdAt);
      continue;
    }
    if (obj.type === 'turn/start' && obj.data) {
      const turn = number(obj.data.turn);
      if (turn !== null) {
        const row = turns.get(turn) || {turn, start: obj.time || null, end: null, calls: 0, usage: {input: 0, cached: 0, output: 0, total: 0}};
        row.start = obj.time || row.start;
        turns.set(turn, row);
      }
      continue;
    }
    if (obj.type === 'turn/end' && obj.data) {
      const turn = number(obj.data.turn);
      if (turn !== null) {
        const row = turns.get(turn) || {turn, start: null, end: null, calls: 0, usage: {input: 0, cached: 0, output: 0, total: 0}};
        row.end = obj.time || row.end;
        turns.set(turn, row);
      }
      continue;
    }
    if (obj.type !== 'assistant/message' || !obj.data) continue;
    const usage = usageOf(obj.data.usage);
    if (!usage) continue;
    const turn = number(obj.data.turn);
    records.push({
      type: 'assistant/message',
      seq: number(obj.seq),
      time: number(obj.time),
      turn,
      step: number(obj.data.step),
      usage,
      model: typeof obj.data.model === 'string' ? obj.data.model.slice(0, 80) : null,
    });
    if (turn !== null) {
      const row = turns.get(turn) || {turn, start: null, end: null, calls: 0, usage: {input: 0, cached: 0, output: 0, total: 0}};
      row.calls += 1;
      for (const key of ['input', 'cached', 'output', 'total']) row.usage[key] += usage[key];
      turns.set(turn, row);
    }
  }
  records.sort((a, b) => (a.seq || 0) - (b.seq || 0));
  console.log(JSON.stringify({
    ok: true,
    session,
    records,
    turns: [...turns.values()].sort((a, b) => a.turn - b.turn),
  }));
}

main();
