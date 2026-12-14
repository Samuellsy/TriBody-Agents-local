#!/usr/bin/env node
// Real Microsoft Edge acceptance for the TriBody cockpit.
// Uses Edge's CDP directly; Playwright is optional and never required.
// Read-only: /api/state is fetched then replaced in-browser when --fixture=synthetic.
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

// Honour the explicit NODE_PATH used by the local Codex runtime so evidence
// reports the optional Playwright installation accurately.
for (const dir of String(process.env.NODE_PATH || '').split(path.delimiter)) {
  if (dir) module.paths.push(dir);
}

const EDGE_CANDIDATES = [
  path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
];

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function flag(name) {
  return process.argv.includes(name);
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function nowIso() { return new Date().toISOString(); }

function edgePath() {
  const explicit = arg('--edge', '');
  if (explicit && fs.existsSync(explicit)) return explicit;
  return EDGE_CANDIDATES.find(item => fs.existsSync(item)) || null;
}

function parseSizes(text) {
  const rows = [];
  for (const part of String(text || '').split(',')) {
    const match = /^\s*(\d{2,4})x(\d{2,4})\s*$/.exec(part);
    if (!match) continue;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width >= 320 && height >= 320 && width <= 4096 && height <= 4096) rows.push({width, height});
  }
  return rows.length ? rows : [{width: 1280, height: 720}, {width: 1366, height: 768}, {width: 1920, height: 1080}];
}

function safeName(size) { return `${size.width}x${size.height}`; }

function closeEnough(a, b, tolerance = 1) {
  if (!a || !b) return false;
  return Math.abs(a - b) <= tolerance;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout:${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    ws.onmessage = event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.id && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
        return;
      }
      for (const listener of this.listeners) {
        try { listener(message); } catch {}
      }
    };
    ws.onclose = () => { this.closed = true; };
    ws.onerror = () => {};
  }
  send(method, params = {}, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error('cdp_closed'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp_timeout:${method}`));
      }, timeoutMs);
      const settle = (fn) => (value) => { clearTimeout(timer); fn(value); };
      this.pending.set(id, {resolve: settle(resolve), reject: settle(reject)});
      try {
        this.ws.send(JSON.stringify({id, method, params}));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  on(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      try { pending.reject(new Error('cdp_closed')); } catch {}
    }
    this.pending.clear();
    this.listeners.clear();
    try { this.ws.close(); } catch {}
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await withTimeout(new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = event => reject(new Error('websocket: ' + (event.message || 'failed')));
      ws.onclose = () => reject(new Error('websocket_closed'));
    }), 10000, 'websocket_connect');
    return new Cdp(ws);
  }
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitForTargets(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find(item => item.type === 'page');
      if (page && page.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(200);
  }
  throw new Error('edge_cdp_timeout');
}

function childExit(child) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise(resolve => child.once('exit', code => resolve(code)));
}

async function terminateChild(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null) return true;
  try { child.kill(); } catch {}
  const exited = await Promise.race([
    childExit(child).then(() => true),
    sleep(timeoutMs).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch {}
    await Promise.race([childExit(child), sleep(2000)]);
  }
  return child.exitCode !== null;
}

function removeTree(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 120}); } catch {}
}

function syntheticState(original) {
  const state = original && typeof original === 'object' ? original : {};
  const now = Date.now();
  const current = {
    task_id: 'T-ACCEPT-CURRENT',
    title: '浏览器验收 · 侧栏与星轨稳定性',
    project: 'TriBody',
    owner: 'executor',
    initiator: 'codex',
    executor: 'dsh',
    stage: 'done',
    status: 'done',
    progress: 100,
    rework_count: 0,
    updated_at: new Date(now).toISOString(),
    acceptance: {
      status: 'passed', ran: true, passed: 1, failed: 0, skipped: 0,
      evidence: {kind: 'acceptance', not_supervisor_review: true},
    },
  };
  const old = {
    task_id: 'T-ACCEPT-OLD',
    title: '上一条已完成任务',
    project: 'TriBody',
    owner: 'executor',
    initiator: 'codex',
    executor: 'dsh',
    stage: 'done',
    status: 'done',
    progress: 100,
    updated_at: new Date(now - 3600000).toISOString(),
  };
  const timeline = ['接单', '完成改动', '自动验收通过', '等待查看详情'].map((text, index) => ({
    at: new Date(now - (3 - index) * 60000).toISOString(),
    text,
  }));
  state.tasks = [current, old];
  state.current_task = current;
  state.task_scope = {
    ...current,
    active: false,
    origin_zh: 'Codex 直派',
    hub_model: 'Astra',
    progress: {
      ...current,
      phase: 'done',
      pct: 100,
      phase_zh: '完成',
      phase_en: 'Done',
      label_zh: '完成 100%',
      timeline,
      last_3: timeline.slice(-3),
    },
  };
  if (state.orbit && typeof state.orbit === 'object') state.orbit.task_scope = state.task_scope;
  state.practical = state.practical && typeof state.practical === 'object' ? state.practical : {};
  state.practical.cost = state.practical.cost && typeof state.practical.cost === 'object' ? state.practical.cost : {};
  state.practical.cost.by_task = state.practical.cost.by_task && typeof state.practical.cost.by_task === 'object' ? state.practical.cost.by_task : {};
  state.practical.cost.by_task[current.task_id] = {
    task_id: current.task_id,
    title: current.title,
    timeline,
    durations: {total_ms: 184000, quality: 'measured'},
    cost: {available: true, tokens: {total: 7310}, quality: 'measured'},
  };
  return state;
}

async function installFixture(cdp, baseUrl) {
  const stats = {enabled: true, requests: 0, fulfilled: 0, bypassed: 0, failed: 0};
  cdp.on(async message => {
    if (message.method !== 'Fetch.requestPaused') return;
    const requestId = message.params.requestId;
    const url = message.params.request.url;
    if (!/\/api\/state(?:[?#]|$)/.test(url)) {
      try { await cdp.send('Fetch.continueRequest', {requestId}); } catch { stats.bypassed += 1; }
      return;
    }
    stats.requests += 1;
    try {
      const original = await fetch(url, {headers: {'accept': 'application/json'}});
      const json = await original.json();
      const body = Buffer.from(JSON.stringify(syntheticState(json)), 'utf8').toString('base64');
      await cdp.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [
          {name: 'Content-Type', value: 'application/json; charset=utf-8'},
          {name: 'Cache-Control', value: 'no-store'},
          {name: 'X-TriBody-Fixture', value: 'synthetic'},
        ],
        body,
      });
      stats.fulfilled += 1;
    } catch (error) {
      stats.failed += 1;
      try { await cdp.send('Fetch.continueRequest', {requestId}); } catch {}
    }
  });
  await cdp.send('Fetch.enable', {patterns: [{urlPattern: '*api/state*', requestStage: 'Request'}]});
  return stats;
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluate_failed');
  }
  return result.result?.value;
}

const MEASURE = `(() => {
  const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2}; };
  const visible = (el) => !!el && !el.hidden && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden';
  const scrollInfo = (el) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    const canY = /(auto|scroll)/.test(cs.overflowY);
    const canX = /(auto|scroll)/.test(cs.overflowX);
    const overflowY = el.scrollHeight > el.clientHeight + 1;
    const overflowX = el.scrollWidth > el.clientWidth + 1;
    return {
      clientH: el.clientHeight, scrollH: el.scrollHeight,
      clientW: el.clientWidth, scrollW: el.scrollWidth,
      overflowY: cs.overflowY, overflowX: cs.overflowX,
      scrollableY: canY && overflowY,
      scrollableX: canX && overflowX,
      contentOverflowY: overflowY,
      contentOverflowX: overflowX,
      unhandledOverflowY: overflowY && !canY,
      unhandledOverflowX: overflowX && !canX,
    };
  };
  const scrollRegions = (root) => {
    if (!root) return [];
    const out = [];
    const nodes = [root, ...root.querySelectorAll('*')];
    for (const el of nodes) {
      if (el.hidden) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (!/(auto|scroll)/.test(cs.overflowY)) continue;
      if (el.scrollHeight > el.clientHeight + 1) {
        out.push({tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 60), scrollH: el.scrollHeight, clientH: el.clientHeight});
      }
    }
    return out;
  };
  const rail = document.querySelector('#rail');
  const railNav = document.querySelector('#railNav');
  const detail = document.querySelector('#railDetail');
  const stage = document.querySelector('.orbit-stage');
  const canvas = document.querySelector('.orbit-stage canvas') || document.querySelector('canvas');
  const topBody = document.querySelector('#quotaGrid .quota-card .quota-card-body');
  const topToggle = document.querySelector('#quotaGrid .quota-card [data-model-card-toggle]');
  const canvasRect = canvas ? rect(canvas) : null;
  const viewport = {w: innerWidth, h: innerHeight};
  return {
    ready: document.readyState,
    bodyText: (document.body.innerText || '').trim().length,
    fixtureMarker: (document.body.innerText || '').includes('T-ACCEPT-') || !!document.querySelector('[data-recent-task^="T-ACCEPT-"]'),
    viewport,
    page: {sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, iw: innerWidth, ih: innerHeight},
    rail: rail ? {w: rect(rail).w, info: scrollInfo(rail), scrollRegions: scrollRegions(rail)} : null,
    railNav: railNav ? {hidden: !!railNav.hidden, visible: visible(railNav), info: scrollInfo(railNav), scrollRegions: scrollRegions(railNav)} : null,
    detail: detail ? {hidden: !!detail.hidden, visible: visible(detail), info: scrollInfo(detail), scrollRegions: scrollRegions(detail)} : null,
    railBackHidden: document.querySelector('#railBack') ? !!document.querySelector('#railBack').hidden : null,
    railScrollRegionCount: rail ? scrollRegions(rail).length : null,
    stage: rect(stage),
    canvas: canvas ? {rect: canvasRect, width: canvas.width, height: canvas.height} : null,
    canvasCenterError: canvasRect ? {dx: canvasRect.cx - viewport.w / 2, dy: canvasRect.cy - viewport.h / 2} : null,
    topCollapsed: topBody ? !visible(topBody) : null,
    topCardCount: document.querySelectorAll('#quotaGrid .quota-card').length,
    topToggleExists: !!topToggle,
    ids: {
      rail: !!document.querySelector('#rail'),
      railBrand: !!document.querySelector('#railBrand'),
      railBack: !!document.querySelector('#railBack'),
      railDetail: !!document.querySelector('#railDetail'),
      dockToggle: !!document.querySelector('#dockToggle'),
    },
  };
})()`;

async function click(cdp, selector) {
  return evaluate(cdp, `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`);
}

async function waitFor(cdp, expression, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(cdp, expression)) return true;
    } catch {}
    await sleep(120);
  }
  return false;
}

async function pressEscape(cdp) {
  await cdp.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27});
  await cdp.send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27});
}

function pickShotSize(outDir, name, label) {
  const file = path.join(outDir, `${name}-${label}.png`);
  return {file, name: path.basename(file)};
}

async function shot(cdp, outDir, name, label) {
  const target = pickShotSize(outDir, name, label);
  const result = await cdp.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
  fs.writeFileSync(target.file, Buffer.from(result.data, 'base64'));
  return target.name;
}

async function measureViewport(cdp, size, outDir, pageErrors, fixtureStats) {
  const name = safeName(size);
  const checks = {};
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: size.width, height: size.height, deviceScaleFactor: 1, mobile: false,
  });
  pageErrors.length = 0;
  await cdp.send('Page.navigate', {url: arg('--url', 'http://127.0.0.1:8765/')});
  await waitFor(cdp, `document.readyState === 'complete'`, 15000);
  await waitFor(cdp, `(document.body.innerText || '').length > 100`, 8000);
  await sleep(400);

  const initial = await evaluate(cdp, MEASURE);
  checks.ids = !!initial.ids && Object.values(initial.ids).every(Boolean);
  checks.rendered = initial.ready === 'complete' && initial.bodyText > 100 && !!initial.canvas && initial.canvas.width > 0 && initial.canvas.height > 0;
  checks.fixture_synthetic_applied = (arg('--fixture', 'synthetic') || 'synthetic').toLowerCase() !== 'synthetic'
    || (initial.fixtureMarker === true && fixtureStats.fulfilled > 0 && fixtureStats.failed === 0);
  checks.rail_default_52 = !!initial.rail && Math.abs(initial.rail.w - 52) <= 1;
  checks.canvas_center_within_1px = !!initial.canvasCenterError
    && Math.abs(initial.canvasCenterError.dx) <= 1 && Math.abs(initial.canvasCenterError.dy) <= 1;
  checks.no_page_scroll = initial.page.sw <= initial.page.iw + 1 && initial.page.sh <= initial.page.ih + 1;
  checks.top_default_collapsed = initial.topCollapsed === true;
  checks.rail_nav_single_scroll = !!initial.railNav && initial.railNav.scrollRegions.length <= 1;
  checks.rail_nav_no_unhandled_overflow = !!initial.railNav
    && !initial.railNav.info.unhandledOverflowY && !initial.railNav.info.unhandledOverflowX;
  const baseStage = initial.stage;
  const baseCanvas = initial.canvas ? initial.canvas.rect : null;
  const shots = {};

  async function takeShot(label) {
    shots[label] = await shot(cdp, outDir, name, label);
    return shots[label];
  }

  await takeShot('initial');
  checks.initial_screenshot_bytes = fs.statSync(path.join(outDir, shots.initial)).size > 20000;

  // Rail: opening a category widens it to 224px; the brand toggles it back to
  // the 52px icon rail. Neither may move the orbit center.
  if (!(await click(cdp, '[data-rail="tasks"]'))) throw new Error('rail_nav_missing');
  await sleep(350);
  const open = await evaluate(cdp, MEASURE);
  checks.rail_open_224 = !!open.rail && Math.abs(open.rail.w - 224) <= 2;
  checks.sidebar_open_keeps_stage_center = closeEnough(open.stage?.cx, baseStage?.cx) && closeEnough(open.stage?.cy, baseStage?.cy);
  checks.sidebar_open_keeps_canvas_center = open.canvas && closeEnough(open.canvas.rect?.cx, baseCanvas?.cx) && closeEnough(open.canvas.rect?.cy, baseCanvas?.cy);
  checks.no_double_scroll = !!open.rail && open.railScrollRegionCount <= 1
    && !!open.railNav && !open.railNav.info.unhandledOverflowY && !open.railNav.info.unhandledOverflowX
    && (!open.detail || (!open.detail.info.unhandledOverflowY && !open.detail.info.unhandledOverflowX));
  await takeShot('rail-open');
  await pressEscape(cdp);
  await sleep(250);
  await click(cdp, '#railBrand');
  await sleep(350);
  const closed = await evaluate(cdp, MEASURE);
  checks.rail_closed_52 = !!closed.rail && Math.abs(closed.rail.w - 52) <= 1;
  checks.sidebar_closed_keeps_stage_center = closeEnough(closed.stage?.cx, baseStage?.cx) && closeEnough(closed.stage?.cy, baseStage?.cy);
  await takeShot('rail-closed');

  // Top card: default collapsed, open, Escape closes, orbit stays put.
  if (initial.topCollapsed === true) {
    // Hover-capable desktops open the panel on pointer hover; focus drives the
    // same code path from the keyboard and keeps the check deterministic.
    const toggled = await evaluate(cdp, `(() => {
      const el = document.querySelector('#quotaGrid .quota-card [data-model-card-toggle]');
      if (!el) return false;
      el.focus();
      return true;
    })()`);
    checks.top_toggle_exists = !!toggled;
    await sleep(250);
    const topOpen = await evaluate(cdp, MEASURE);
    checks.top_opens = topOpen.topCollapsed === false;
    checks.top_open_keeps_stage_center = closeEnough(topOpen.stage?.cx, baseStage?.cx) && closeEnough(topOpen.stage?.cy, baseStage?.cy);
    await takeShot('top-open');
    await pressEscape(cdp);
    await sleep(250);
    const topClosed = await evaluate(cdp, MEASURE);
    checks.esc_closes_top = topClosed.topCollapsed === true;
    checks.esc_keeps_stage_center = closeEnough(topClosed.stage?.cx, baseStage?.cx) && closeEnough(topClosed.stage?.cy, baseStage?.cy);
    await takeShot('top-closed');
  } else {
    checks.top_toggle_exists = !!initial.topToggleExists;
    checks.top_opens = false;
    checks.esc_closes_top = false;
  }

  // Dock collapse must not move the orbit center.
  await click(cdp, '#dockToggle');
  await sleep(350);
  const dock = await evaluate(cdp, MEASURE);
  checks.dock_keeps_stage_center = closeEnough(dock.stage?.cx, baseStage?.cx) && closeEnough(dock.stage?.cy, baseStage?.cy);
  await takeShot('dock-collapsed');
  await click(cdp, '#dockToggle');
  await sleep(350);

  // Rail detail: one real scroll region at most, no unhandled content overflow,
  // and Escape must return to the main menu.
  const detailPage = await click(cdp, '[data-rail="tasks"]');
  await sleep(300);
  const detailOpen = await evaluate(cdp, MEASURE);
  checks.rail_detail_page_opens = !!detailPage && detailOpen.detail?.hidden === false && detailOpen.detail?.visible === true;
  checks.rail_detail_single_scroll = !!detailOpen.detail && detailOpen.detail.scrollRegions.length <= 1;
  checks.rail_detail_no_unhandled_overflow = !!detailOpen.detail
    && !detailOpen.detail.info.unhandledOverflowY && !detailOpen.detail.info.unhandledOverflowX;
  checks.rail_detail_keeps_stage_center = closeEnough(detailOpen.stage?.cx, baseStage?.cx) && closeEnough(detailOpen.stage?.cy, baseStage?.cy);
  await takeShot('rail-detail');
  await pressEscape(cdp);
  await sleep(300);
  const back = await evaluate(cdp, MEASURE);
  checks.esc_returns_main_menu = back.detail?.hidden === true && back.railNav?.hidden === false
    && back.railBackHidden === true && back.detail?.visible === false;
  checks.esc_return_keeps_stage_center = closeEnough(back.stage?.cx, baseStage?.cx) && closeEnough(back.stage?.cy, baseStage?.cy);
  await takeShot('esc-main-menu');
  await click(cdp, '#railBrand');
  await sleep(250);

  // Recent-task detail must not jump the list or the current-task panel.
  const beforeDetail = await evaluate(cdp, `(() => { const r=document.querySelector('#recentDockBody'); const p=document.querySelector('#currentTaskPanel'); const f=(e)=>{if(!e)return null;const x=e.getBoundingClientRect();return{x:x.x,y:x.y,w:x.width,h:x.height}}; return {list:f(r), panel:f(p), has:!!document.querySelector('#recentDockBody [data-recent-task]')}; })()`);
  checks.recent_task_exists = !!beforeDetail.has;
  if (beforeDetail.has) {
    await click(cdp, '#recentDockBody [data-recent-task]');
    await sleep(350);
    const detailRow = await evaluate(cdp, `(() => { const d=document.querySelector('#recentDockBody .recent-detail'); const r=document.querySelector('#recentDockBody'); const p=document.querySelector('#currentTaskPanel'); const f=(e)=>{if(!e)return null;const x=e.getBoundingClientRect();return{x:x.x,y:x.y,w:x.width,h:x.height}}; return {visible:!!d && !d.hidden, list:f(r), panel:f(p), back:!!document.querySelector('#recentDockBody [data-recent-back]')}; })()`);
    checks.recent_detail_opens = detailRow.visible && detailRow.back;
    checks.recent_list_no_jump = closeEnough(detailRow.list?.x, beforeDetail.list?.x) && closeEnough(detailRow.list?.y, beforeDetail.list?.y, 4);
    checks.current_panel_no_jump = closeEnough(detailRow.panel?.x, beforeDetail.panel?.x) && closeEnough(detailRow.panel?.y, beforeDetail.panel?.y, 4);
    await takeShot('recent-detail');
    await click(cdp, '#recentDockBody [data-recent-back]');
    await sleep(250);
  } else {
    checks.recent_detail_opens = false;
    checks.recent_list_no_jump = false;
    checks.current_panel_no_jump = false;
  }

  checks.no_page_errors = pageErrors.length === 0;
  const failures = Object.entries(checks).filter(([key, value]) => {
    if (key.endsWith('_bytes')) return !value;
    return value === false;
  }).map(([key]) => key);
  return {
    viewport: size,
    ok: failures.length === 0,
    checks,
    failures,
    fixture: {expected: (arg('--fixture', 'synthetic') || 'synthetic').toLowerCase(), applied: initial.fixtureMarker === true, stats: {...fixtureStats}},
    measurements: {
      initial, open, closed, dock, detailOpen, back,
      centers: {
        initialCanvasError: initial.canvasCenterError,
        stage: baseStage,
        canvas: baseCanvas,
      },
    },
    errors: pageErrors.slice(),
    screenshots: shots,
  };
}

async function main() {
  const url = arg('--url', 'http://127.0.0.1:8765/');
  const sizes = parseSizes(arg('--sizes', '1280x720,1366x768,1920x1080'));
  const outDir = path.resolve(arg('--out', path.join('data', 'supervision', 'browser', String(Date.now()))));
  const evidencePath = path.resolve(arg('--evidence', path.join(outDir, 'browser-acceptance.json')));
  fs.mkdirSync(outDir, {recursive: true});
  fs.mkdirSync(path.dirname(evidencePath), {recursive: true});
  const fixture = (arg('--fixture', 'synthetic') || 'synthetic').toLowerCase();
  let playwright = 'not_installed';
  try { require.resolve('playwright'); playwright = 'installed_unused'; } catch {}
  const edge = edgePath();
  const evidence = {
    schema_version: 1,
    kind: 'browser_acceptance',
    url,
    started_at: nowIso(),
    finished_at: null,
    browser: {name: 'msedge', path: edge, protocol: 'cdp', playwright, node: process.version},
    sizes,
    fixture,
    viewports: [],
    passed: 0,
    failed: 0,
    skipped: 0,
    ignored_browser_flags: [],
    status: 'blocked',
    warnings: [],
    not_supervisor_review: true,
  };

  if (!edge) {
    evidence.warnings.push('edge_not_found');
    fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.error('BLOCKED: Microsoft Edge not found');
    process.exitCode = 2;
    return;
  }

  const userDataDir = fs.mkdtempSync(path.join(path.dirname(outDir), '.edge-'));
  const port = await freePort();
  let child = null;
  let cdp = null;
  let fixtureStats = {enabled: false, requests: 0, fulfilled: 0, bypassed: 0, failed: 0};
  const pageErrors = [];
  try {
    child = spawn(edge, [
      '--headless=new', '--disable-gpu', '--no-first-run',
      '--disable-extensions', '--disable-background-networking',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`,
      'about:blank',
    ], {stdio: 'ignore', windowsHide: true});
    child.on('error', () => {});

    const target = await withTimeout(Promise.race([
      waitForTargets(port, 15000).then(page => ({page})),
      childExit(child).then(code => ({exitCode: code})),
    ]), 17000, 'edge_start');
    if (target.exitCode !== undefined) throw new Error('edge_exited:' + target.exitCode);
    if (!target.page) throw new Error('edge_target_missing');

    cdp = await Cdp.connect(target.page.webSocketDebuggerUrl);
    cdp.on(message => {
      if (message.method === 'Runtime.exceptionThrown') {
        const text = message.params.exceptionDetails?.exception?.description
          || message.params.exceptionDetails?.text
          || 'page_error';
        pageErrors.push(String(text).slice(0, 240));
      }
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    if (fixture === 'synthetic') fixtureStats = await installFixture(cdp, url);
    evidence.fixture_stats = {...fixtureStats};

    for (const size of sizes) {
      try {
        const row = await measureViewport(cdp, size, outDir, pageErrors, fixtureStats);
        evidence.viewports.push(row);
        const booleans = Object.values(row.checks).filter(value => typeof value === 'boolean');
        evidence.passed += booleans.filter(Boolean).length;
        evidence.failed += booleans.filter(value => !value).length;
      } catch (error) {
        evidence.viewports.push({
          viewport: size, ok: false, checks: {}, failures: ['exception'],
          errors: [String(error.message || error).slice(0, 240)], screenshots: {},
        });
        evidence.failed += 1;
        pageErrors.push(String(error.message || error).slice(0, 240));
      }
    }
    evidence.status = evidence.failed === 0 ? 'passed' : 'failed';
  } catch (error) {
    evidence.status = 'blocked';
    evidence.warnings.push(String(error.message || error).slice(0, 200));
  } finally {
    if (cdp) cdp.close();
    const cleanExit = await terminateChild(child);
    if (!cleanExit) evidence.warnings.push('edge_cleanup_timeout');
    removeTree(userDataDir);
    evidence.fixture_stats = {...fixtureStats};
    evidence.finished_at = nowIso();
    fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', 'utf8');
  }

  console.log(JSON.stringify({
    ok: evidence.status === 'passed',
    status: evidence.status,
    evidence: evidencePath,
    passed: evidence.passed,
    failed: evidence.failed,
    viewports: evidence.viewports.length,
    playwright,
    cleaned: true,
  }));
  const exitCode = evidence.status === 'passed' ? 0 : (evidence.status === 'blocked' ? 2 : 1);
  process.exitCode = exitCode;
  // All CDP/child/profile resources are closed above.  Exit explicitly so a
  // late browser event or a lost race handler can never keep Node alive.
  process.exit(exitCode);
}

if (require.main === module) {
  main().catch(error => {
    console.error(error && error.stack || error);
    process.exitCode = 1;
  });
}

module.exports = {parseSizes, closeEnough, syntheticState, edgePath, safeName};
