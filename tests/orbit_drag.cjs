#!/usr/bin/env node
'use strict';

/*
 * Read-only browser acceptance for the shared TriBody orbit.
 *
 * Run while the cockpit is already serving (do not start or mutate it):
 *   node tests/orbit_drag.cjs
 *
 * Optional real screenshots for manual review (same viewport, real canvas):
 *   ORBIT_CAPTURE_DIR=C:\temp\orbit-shots node tests/orbit_drag.cjs
 *
 * The test uses Playwright's installed Edge. It never calls a mutating API:
 * pause/reset/zoom are client-side controls, and the canvas probe is injected
 * by this script rather than exposed by production code.
 */

const fs = require('fs');
const path = require('path');
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch (err) {
  console.error('This acceptance test needs the Playwright package already installed.');
  console.error('Run it from an environment where require("playwright") resolves; no install is attempted here.');
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}

const BASE = (process.env.ORBIT_BASE || 'http://127.0.0.1:8765').replace(/\/+$/, '');
const PAGES = [
  { path: '/', name: 'cockpit' },
  { path: '/orbit', name: 'fullscreen' },
];

let CAPTURE_DIR = process.env.ORBIT_CAPTURE_DIR
  ? path.resolve(process.env.ORBIT_CAPTURE_DIR)
  : '';
if (CAPTURE_DIR) {
  try {
    fs.mkdirSync(CAPTURE_DIR, { recursive: true });
    console.log(`Screenshots enabled: ${CAPTURE_DIR}`);
  } catch (err) {
    console.error(`Could not create ORBIT_CAPTURE_DIR (${err.message}); screenshots disabled.`);
    CAPTURE_DIR = '';
  }
}

const results = [];
const failures = [];

function check(name, ok, detail = '') {
  const line = `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`;
  console.log(line);
  results.push({ name, ok, detail });
  if (!ok) failures.push(line);
}

function round(n, digits = 1) {
  return Number(n.toFixed(digits));
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function edgeCandidates() {
  const env = process.env.EDGE_PATH;
  return [
    env,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
}

async function launchEdge() {
  try {
    return await chromium.launch({ channel: 'msedge', headless: true });
  } catch (channelError) {
    for (const executablePath of edgeCandidates()) {
      if (!fs.existsSync(executablePath)) continue;
      try {
        return await chromium.launch({ executablePath, headless: true });
      } catch {}
    }
    throw new Error(
      `Unable to launch local Microsoft Edge with Playwright.\n`
      + `channel error: ${channelError.message}\n`
      + `Tried: ${edgeCandidates().join(', ') || '(none)'}`,
    );
  }
}

async function captureShot(page, name) {
  if (!CAPTURE_DIR) return;
  const safe = String(name).replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'orbit';
  const file = path.join(CAPTURE_DIR, `${safe}.png`);
  try {
    await page.screenshot({ path: file });
    console.log(`CAPTURE  ${file}`);
  } catch (err) {
    console.log(`CAPTURE FAILED  ${name} — ${err.message}`);
  }
}

async function installCanvasProbe(context) {
  await context.addInitScript(() => {
    const probe = { draws: [] };
    Object.defineProperty(window, '__orbitProbe', { value: probe, configurable: true });
    const proto = CanvasRenderingContext2D.prototype;
    const original = proto.drawImage;
    proto.drawImage = function patchedDrawImage(...args) {
      try {
        let dx;
        let dy;
        let dw;
        let dh;
        if (args.length === 3) {
          dx = args[1]; dy = args[2];
          dw = args[0].width; dh = args[0].height;
        } else if (args.length === 5) {
          dx = args[1]; dy = args[2]; dw = args[3]; dh = args[4];
        } else if (args.length === 9) {
          dx = args[5]; dy = args[6]; dw = args[7]; dh = args[8];
        } else {
          return original.apply(this, args);
        }
        const image = args[0];
        const src = image && (image.currentSrc || image.src || '');
        const match = /(?:^|\/)orbit-(hub|executor|advisor)\.webp/i.exec(src);
        if (match) {
          probe.draws.push({
            id: match[1],
            cx: dx + dw / 2,
            cy: dy + dh / 2,
            r: dw / 2,
            t: performance.now(),
          });
          if (probe.draws.length > 12000) probe.draws.splice(0, 4000);
        }
      } catch {}
      return original.apply(this, args);
    };
  });
}

function collectErrors(page, bucket) {
  page.on('console', msg => {
    if (msg.type() === 'error') bucket.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', err => bucket.push(`pageerror: ${err.message}`));
}

async function readCenters(page) {
  return page.evaluate(() => {
    const out = {};
    for (const d of (window.__orbitProbe && window.__orbitProbe.draws) || []) {
      if (!out[d.id] || d.t >= out[d.id].t) {
        out[d.id] = { x: d.cx, y: d.cy, r: d.r, t: d.t };
      }
    }
    return out;
  });
}

async function readLabels(page) {
  return page.evaluate(() => {
    const out = {};
    for (const id of ['hub', 'executor', 'advisor']) {
      const el = document.querySelector(`[data-node="${id}"]`);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      // drawImage centres are canvas-local, while DOM rectangles include the page offset.
      const canvas = document.querySelector('.orbit-stage canvas').getBoundingClientRect();
      out[id] = { x: r.x - canvas.left, y: r.y - canvas.top };
    }
    return out;
  });
}

async function readCanvasSize(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector('.orbit-stage canvas');
    if (!canvas) return null;
    return { w: canvas.clientWidth, h: canvas.clientHeight };
  });
}

async function waitForCanvasDraws(page) {
  const canvas = page.locator('.orbit-stage canvas').first();
  await canvas.waitFor({ state: 'visible', timeout: 15000 });
  await canvas.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const probe = window.__orbitProbe;
    if (!probe || !probe.draws.length) return false;
    const ids = new Set(probe.draws.map(d => d.id));
    return ids.has('hub') && ids.has('executor') && ids.has('advisor');
  }, null, { timeout: 15000 });
  await page.waitForTimeout(250);
}

async function ensurePaused(page) {
  const button = page.locator('[data-action="pause"]').first();
  const label = ((await button.textContent()) || '').trim();
  if (!/(resume|继续)/i.test(label)) {
    await button.click();
    await page.waitForTimeout(150);
  }
  const after = ((await button.textContent()) || '').trim();
  if (!/(resume|继续)/i.test(after)) {
    throw new Error(`Pause control did not enter the paused state (label: "${after}")`);
  }
}

async function clearProbe(page) {
  await page.evaluate(() => {
    if (window.__orbitProbe) window.__orbitProbe.draws.length = 0;
  });
}

async function resetScene(page) {
  await clearProbe(page);
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(180);
}

async function pickHandle(page, id) {
  const centers = await readCenters(page);
  const center = centers[id];
  if (!center) throw new Error(`No canvas draw found for ${id}`);
  return page.evaluate(({ id: planetId, c }) => {
    const canvas = document.querySelector('.orbit-stage canvas');
    const stage = canvas.closest('.orbit-stage');
    const rect = canvas.getBoundingClientRect();
    const candidates = [
      [0, 0],
      [c.r * 0.45, 0],
      [-c.r * 0.45, 0],
      [0, c.r * 0.45],
      [0, -c.r * 0.45],
      [c.r * 0.3, c.r * 0.3],
      [-c.r * 0.3, -c.r * 0.3],
    ];
    for (const [ox, oy] of candidates) {
      const x = rect.left + c.x + ox;
      const y = rect.top + c.y + oy;
      const el = document.elementFromPoint(x, y);
      if (el === canvas || el === stage) return { x, y, id: planetId };
    }
    return null;
  }, { id, c: center });
}

async function dragWithMouse(page, id, dx, dy, steps = 10) {
  const before = await readCenters(page);
  if (!before[id]) throw new Error(`No draw for ${id} before drag`);
  const labelBefore = await page.evaluate(planetId => {
    const el = document.querySelector(`[data-node="${planetId}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y };
  }, id);
  const handle = await pickHandle(page, id);
  if (!handle) throw new Error(`Could not find an exposed handle for ${id}`);
  const startCenter = { x: before[id].x, y: before[id].y };
  await page.mouse.move(handle.x, handle.y);
  await page.waitForTimeout(60);
  const hover = await page.evaluate(() => {
    const canvas = document.querySelector('.orbit-stage canvas');
    return {
      planet: canvas.dataset.hoverPlanet || '',
      cursor: getComputedStyle(canvas).cursor,
    };
  });
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(handle.x + (dx * i) / steps, handle.y + (dy * i) / steps);
    await page.waitForTimeout(28);
  }
  await page.waitForTimeout(60);
  const during = await readCenters(page);
  const labelDuring = await page.evaluate(planetId => {
    const el = document.querySelector(`[data-node="${planetId}"]`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y };
  }, id);
  await page.mouse.up();
  return { before, during, startCenter, labelBefore, labelDuring, hover };
}

async function touchDrag(page, context, handle, dx, dy, steps = 10) {
  const client = await context.newCDPSession(page);
  const point = (x, y) => [{ x, y, id: 1, radiusX: 8, radiusY: 8, force: 1 }];
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: point(handle.x, handle.y),
  });
  await page.waitForTimeout(40);
  for (let i = 1; i <= steps; i++) {
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: point(handle.x + (dx * i) / steps, handle.y + (dy * i) / steps),
    });
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(60);
  const during = await readCenters(page);
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  return during;
}

async function collectRebound(page, id, start, timeoutMs = 3200) {
  const history = [];
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await page.waitForTimeout(40);
    const centers = await readCenters(page);
    if (!centers[id]) continue;
    const d = distance(centers[id], start);
    history.push(d);
    if (history.length > 45 && d < 1.8) break;
  }
  return history;
}

async function pickEmptyPoint(page, centers, side = 'left') {
  return page.evaluate(({ centers: c, side: s }) => {
    const canvas = document.querySelector('.orbit-stage canvas');
    const stage = canvas.closest('.orbit-stage');
    const rect = canvas.getBoundingClientRect();
    const labels = [...document.querySelectorAll('.orbit-nodes button')].map(b => {
      const r = b.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    const xs = s === 'right'
      ? [0.82, 0.86, 0.90, 0.94, 0.98]
      : [0.18, 0.14, 0.10, 0.06, 0.03];
    const ys = [0.22, 0.34, 0.46, 0.58, 0.70, 0.80];
    const candidates = [];
    for (const x of xs) for (const y of ys) candidates.push([x, y]);
    for (const [px, py] of candidates) {
      const x = rect.left + rect.width * px;
      const y = rect.top + rect.height * py;
      let ok = true;
      for (const center of Object.values(c)) {
        if (Math.hypot(x - (rect.left + center.x), y - (rect.top + center.y)) < center.r + 34) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      if (labels.some(r => x > r.left - 8 && x < r.right + 8 && y > r.top - 8 && y < r.bottom + 8)) continue;
      if (x > rect.left + rect.width - 190 && y > rect.top + rect.height - 54) continue;
      const el = document.elementFromPoint(x, y);
      if (el !== canvas && el !== stage) continue;
      return { x, y, side: s };
    }
    return null;
  }, { centers, side });
}

async function pickPinchPair(page, centers) {
  return page.evaluate(({ centers: c }) => {
    const canvas = document.querySelector('.orbit-stage canvas');
    const stage = canvas.closest('.orbit-stage');
    const rect = canvas.getBoundingClientRect();
    const labels = [...document.querySelectorAll('.orbit-nodes button')].map(b => {
      const r = b.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    const candidates = [];
    for (const fy of [0.08, 0.14, 0.20, 0.26]) {
      for (const fx of [0.16, 0.28, 0.40, 0.60, 0.72, 0.84]) {
        const x = rect.left + rect.width * fx;
        const y = rect.top + rect.height * fy;
        if (labels.some(r => x > r.left - 6 && x < r.right + 6 && y > r.top - 6 && y < r.bottom + 6)) continue;
        if (Object.values(c).some(q =>
          Math.hypot(x - (rect.left + q.x), y - (rect.top + q.y)) < q.r + 10)) continue;
        const el = document.elementFromPoint(x, y);
        if (el !== canvas && el !== stage) continue;
        candidates.push({ x, y, fx });
      }
    }
    if (candidates.length < 2) return null;
    candidates.sort((a, b) => a.fx - b.fx);
    return { a: candidates[0], b: candidates[candidates.length - 1] };
  }, { centers });
}

function checkThreeBodies(label, centers) {
  const ids = ['hub', 'executor', 'advisor'];
  for (const id of ids) {
    check(`${label}: ${id} is drawn`, !!centers[id], centers[id]
      ? `center (${round(centers[id].x)}, ${round(centers[id].y)}), r=${round(centers[id].r)}`
      : 'missing');
    check(`${label}: ${id} has a visible radius`, !!centers[id] && centers[id].r > 5,
      centers[id] ? `r=${round(centers[id].r)}` : 'missing');
  }
  const present = ids.filter(id => centers[id]);
  if (present.length === 3) {
    check(`${label}: three bodies are distinct`,
      distance(centers.hub, centers.executor) > 8
      && distance(centers.hub, centers.advisor) > 8
      && distance(centers.executor, centers.advisor) > 8);
  }
}

async function checkPlanetDrag(page, id, dx, dy, label = '') {
  const prefix = label ? `${label}: ` : '';
  const { before, during, startCenter, labelBefore, labelDuring, hover } = await dragWithMouse(page, id, dx, dy);
  const moved = distance(during[id], startCenter);
  const expected = Math.hypot(dx, dy);
  check(`${prefix}${id}: grabbed center follows the pointer`,
    Math.abs((during[id].x - startCenter.x) - dx) < 8
    && Math.abs((during[id].y - startCenter.y) - dy) < 8,
    `moved (${round(during[id].x - startCenter.x)}, ${round(during[id].y - startCenter.y)}) vs (${dx}, ${dy})`);
  check(`${prefix}${id}: drag distance is not clamped below the test offset`,
    Math.abs(moved - expected) < 10, `moved ${round(moved)} px of ${round(expected)} px`);
  check(`${prefix}${id}: floating label tracks the displaced body`,
    !!labelBefore && !!labelDuring
    && Math.hypot(labelDuring.x - labelBefore.x, labelDuring.y - labelBefore.y) > 10,
    labelBefore && labelDuring
      ? `label moved ${round(Math.hypot(labelDuring.x - labelBefore.x, labelDuring.y - labelBefore.y))} px`
      : 'label missing');
  check(`${prefix}${id}: hover exposes the grab affordance`,
    hover.planet === id && hover.cursor === 'grab',
    `hover=${hover.planet || 'none'}, cursor=${hover.cursor}`);

  for (const other of ['hub', 'executor', 'advisor']) {
    if (other === id) continue;
    check(`${prefix}${id}: ${other} does not follow`, distance(during[other], before[other]) < 3,
      `drift ${round(distance(during[other], before[other]))} px`);
  }

  const history = await collectRebound(page, id, startCenter);
  const peak = history.length ? Math.max(...history) : 0;
  const last = history.length ? history[history.length - 1] : Infinity;
  check(`${prefix}${id}: release keeps finite travel before returning`, peak > 12,
    `largest post-release offset ${round(peak)} px`);
  check(`${prefix}${id}: damped rebound reaches the original orbit`, last < 2.5,
    `final offset ${round(last)} px after ${history.length} samples`);
}

/* ------------------------------------------------------------------ *
 * Texture probes: read real canvas pixels inside the hub disc.
 * ------------------------------------------------------------------ */

function colorDiff(a, b) {
  if (!a || !b) return Infinity;
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
}

function textureChanged(before, after, threshold = 10) {
  if (!before || !after) return 0;
  let changed = 0;
  for (let i = 0; i < before.points.length; i++) {
    if (colorDiff(before.points[i], after.points[i]) >= threshold) changed++;
  }
  return changed;
}

function maxTextureDiff(before, after) {
  if (!before || !after) return Infinity;
  let max = 0;
  for (let i = 0; i < before.points.length; i++) {
    max = Math.max(max, colorDiff(before.points[i], after.points[i]));
  }
  return max;
}

function median(values) {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return Infinity;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

function outsideDiff(before, after) {
  if (!before || !after) return Infinity;
  return median(before.outside.map((value, i) => colorDiff(value, after.outside[i])));
}

async function readHubTexture(page, center) {
  if (!center) return null;
  return page.evaluate(({ c }) => {
    const canvas = document.querySelector('.orbit-stage canvas');
    if (!canvas || !canvas.clientWidth || !canvas.clientHeight) return null;
    const ctx = canvas.getContext('2d');
    const sx = canvas.width / canvas.clientWidth;
    const sy = canvas.height / canvas.clientHeight;
    const cx = c.x * sx;
    const cy = c.y * sy;
    // The probe radius is the full source image half-size; the visible disc is
    // about 1% smaller, and the sphere edge fade starts at 96% of that.
    const rr = c.r * 0.99 * sx;
    const patch = (nx, ny, scale) => {
      const px = Math.round(cx + nx * rr * scale);
      const py = Math.round(cy + ny * rr * scale);
      const half = 2;
      const x0 = Math.max(0, Math.min(canvas.width - (half * 2 + 1), px - half));
      const y0 = Math.max(0, Math.min(canvas.height - (half * 2 + 1), py - half));
      try {
        const data = ctx.getImageData(x0, y0, half * 2 + 1, half * 2 + 1).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < data.length; i += 4) {
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
        }
        return n ? [r / n, g / n, b / n] : null;
      } catch {
        return null;
      }
    };
    // Interior samples stay below 0.45r, far away from the rim, halo or label.
    const points = [
      [0, 0],
      [0.34, 0.18],
      [-0.31, 0.27],
      [0.19, -0.36],
      [-0.14, -0.43],
    ].map(([nx, ny]) => patch(nx, ny, 1));
    // Halo/background ring: outside the drawn disc, inside the soft glow.
    // Sample the complete circumference. At narrower widths several of the
    // eight compass points can land on moving orbit lines and leaders.
    const outside = [];
    const samples = 64;
    for (let i = 0; i < samples; i++) {
      const a = (i / samples) * Math.PI * 2;
      outside.push(patch(Math.cos(a), Math.sin(a), 1.2));
    }
    return { points, outside, center: { x: c.x, y: c.y, r: c.r } };
  }, { c: center });
}

/* ------------------------------------------------------------------ *
 * Camera orbit gestures
 * ------------------------------------------------------------------ */

async function blankCameraDrag(page, centers, side, dx, dy, options = {}) {
  const steps = options.steps || 14;
  const holdMs = options.holdMs ?? 70;
  const empty = options.start || await pickEmptyPoint(page, centers, side);
  if (!empty) throw new Error(`Could not find an empty-space drag point on the ${side}`);
  const labelBefore = await readLabels(page);
  await page.mouse.move(empty.x, empty.y);
  await page.mouse.down();
  const modes = [];
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(empty.x + (dx * i) / steps, empty.y + (dy * i) / steps);
    await page.waitForTimeout(26);
    modes.push(await page.evaluate(() => document.querySelector('.orbit-stage')?.dataset.dragging || ''));
  }
  await page.waitForTimeout(holdMs);
  const during = await readCenters(page);
  const labelDuring = await readLabels(page);
  const modeDuring = await page.evaluate(() => document.querySelector('.orbit-stage')?.dataset.dragging || '');
  const texture = options.texture ? await readHubTexture(page, during.hub) : null;
  if (options.captureName) await captureShot(page, options.captureName);
  if (!options.hold) {
    await page.mouse.up();
  }
  return { empty, modes, during, labelBefore, labelDuring, modeDuring, texture, dx, dy };
}

async function touchCamera(page, context, handle, dx, dy, steps = 10, withTexture = false) {
  const client = await context.newCDPSession(page);
  const point = (x, y) => [{ x, y, id: 1, radiusX: 8, radiusY: 8, force: 1 }];
  const labelBefore = await readLabels(page);
  const before = await readCenters(page);
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: point(handle.x, handle.y),
  });
  await page.waitForTimeout(40);
  const modes = [];
  for (let i = 1; i <= steps; i++) {
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: point(handle.x + (dx * i) / steps, handle.y + (dy * i) / steps),
    });
    await page.waitForTimeout(30);
    modes.push(await page.evaluate(() => document.querySelector('.orbit-stage')?.dataset.dragging || ''));
  }
  await page.waitForTimeout(80);
  const during = await readCenters(page);
  const labelDuring = await readLabels(page);
  const mode = await page.evaluate(() => document.querySelector('.orbit-stage')?.dataset.dragging || '');
  const texture = withTexture ? await readHubTexture(page, during.hub) : null;
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(380);
  const after = await readCenters(page);
  return { before, during, after, labelBefore, labelDuring, modes, mode, texture };
}

async function touchPinch(page, context, a, b, factor = 1.55, steps = 10) {
  const client = await context.newCDPSession(page);
  const center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const start = [{ x: a.x, y: a.y, id: 1 }, { x: b.x, y: b.y, id: 2 }];
  const pointX = (p, f, id) => [{
    x: center.x + (p.x - center.x) * f,
    y: center.y + (p.y - center.y) * f,
    id,
    radiusX: 8,
    radiusY: 8,
    force: 1,
  }];
  await client.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [...pointX(start[0], 1, 1), ...pointX(start[1], 1, 2)],
  });
  await page.waitForTimeout(40);
  for (let i = 1; i <= steps; i++) {
    const f = 1 + (factor - 1) * (i / steps);
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [...pointX(start[0], f, 1), ...pointX(start[1], f, 2)],
    });
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(120);
  const during = await readCenters(page);
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(600);
  const after = await readCenters(page);
  return { during, after, factor };
}

async function checkCameraRotation(page, label, axis) {
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(300);
  const before = await readCenters(page);
  const labelBefore = await readLabels(page);
  const dx = axis === 'horizontal' ? 130 : 0;
  // Drag down on blank sky to elevate the camera and look from above.
  const dy = axis === 'vertical' ? 190 : 0;
  const run = await blankCameraDrag(page, before, 'left', dx, dy, { steps: 14, holdMs: 60, hold: true });

  check(`${label}: ${axis} blank drag enters camera mode`,
    run.modeDuring === 'camera' && run.modes.length > 0 && run.modes.every(mode => mode === 'camera'),
    `dragging=${run.modeDuring || 'none'}, modes: ${run.modes.join(',') || 'none'}`);

  check(`${label}: ${axis} drag keeps the hub fixed at the initial centre`,
    distance(run.during.hub, before.hub) < 1.2,
    `hub moved (${round(run.during.hub.x - before.hub.x)}, ${round(run.during.hub.y - before.hub.y)}) px`);
  check(`${label}: ${axis} drag does not zoom`,
    Math.abs(run.during.hub.r - before.hub.r) < 0.8,
    `hub radius ${round(before.hub?.r ?? NaN)} -> ${round(run.during.hub?.r ?? NaN)}`);

  const outer = ['executor', 'advisor'];
  let moved = false;
  for (const id of outer) {
    if (distance(run.during[id], before[id]) > 4) moved = true;
  }
  check(`${label}: ${axis} drag moves outer bodies`, moved,
    outer.map(id => `${id} ${round(distance(run.during[id], before[id]))}px`).join(', '));

  const moveE = { x: run.during.executor.x - before.executor.x, y: run.during.executor.y - before.executor.y };
  const moveA = { x: run.during.advisor.x - before.advisor.x, y: run.during.advisor.y - before.advisor.y };
  check(`${label}: ${axis} drag gives outer bodies different displacements`,
    Math.hypot(moveE.x - moveA.x, moveE.y - moveA.y) > 3,
    `executor (${round(moveE.x)}, ${round(moveE.y)}), advisor (${round(moveA.x)}, ${round(moveA.y)})`);

  const oneToOne = outer.every(id => {
    const mx = run.during[id].x - before[id].x;
    const my = run.during[id].y - before[id].y;
    return Math.abs(mx - dx) < 2.5 && Math.abs(my - dy) < 2.5;
  });
  check(`${label}: ${axis} drag is a 3D orbit, not a 1:1 translation`, !oneToOne);

  for (const id of outer) {
    const labelDx = run.labelDuring[id].x - labelBefore[id].x;
    const labelDy = run.labelDuring[id].y - labelBefore[id].y;
    check(`${label}: ${axis} drag keeps the ${id} label synced with its body`,
      Math.hypot(labelDx, labelDy) > 2
      && distance(run.labelDuring[id], run.during[id]) < 380,
      `label moved (${round(labelDx)}, ${round(labelDy)}), now ${round(distance(run.labelDuring[id], run.during[id]))} px from its body`);
  }

  if (axis === 'horizontal') {
    check(`${label}: horizontal drag changes the yaw (outer x displacement)`,
      Math.abs(moveE.x) > 4 || Math.abs(moveA.x) > 4,
      `executor x ${round(moveE.x)}, advisor x ${round(moveA.x)}`);
  } else {
    check(`${label}: vertical drag changes the elevation (outer y displacement)`,
      Math.abs(moveE.y) > 4 || Math.abs(moveA.y) > 4,
      `executor y ${round(moveE.y)}, advisor y ${round(moveA.y)}`);
  }

  await page.mouse.up();
  await page.waitForTimeout(80);
  const coast = await readCenters(page);
  const coastMove = Math.max(...outer.map(id => distance(coast[id], run.during[id])));
  check(`${label}: ${axis} release has a short inertial glide`, coastMove > 1.2,
    `additional ${round(coastMove)} px 80ms after release`);

  await page.waitForTimeout(1100);
  const stopped = await readCenters(page);
  await page.waitForTimeout(450);
  const still = await readCenters(page);
  const settleDrift = Math.max(...outer.map(id => distance(still[id], stopped[id])));
  check(`${label}: ${axis} inertia stops smoothly and holds the angle`, settleDrift < 0.8,
    `drift ${round(settleDrift)} px over 450ms`);

  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(320);
  const reset = await readCenters(page);
  const resetDrift = Math.max(...['hub', 'executor', 'advisor'].map(id => distance(reset[id], before[id])));
  check(`${label}: reset clears the ${axis} camera angle`, resetDrift < 1.5,
    `residual ${round(resetDrift)} px`);
}

async function checkCrossBodyKeepsCamera(page, label) {
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(280);
  const before = await readCenters(page);
  const labelBefore = await readLabels(page);
  const empty = await pickEmptyPoint(page, before, 'left');
  if (!empty) throw new Error('Could not find a left starfield point for the crossing test');
  const path = await page.evaluate(({ centers: c, start }) => {
    const canvas = document.querySelector('.orbit-stage canvas');
    const rect = canvas.getBoundingClientRect();
    return {
      start,
      through: { x: rect.left + c.hub.x, y: rect.top + c.hub.y },
      end: { x: rect.left + rect.width * 0.92, y: rect.top + rect.height * 0.42 },
    };
  }, { centers: before, start: empty });

  await page.mouse.move(path.start.x, path.start.y);
  await page.mouse.down();
  await page.mouse.move(path.start.x + 8, path.start.y + 2, { steps: 1 });
  await page.waitForTimeout(35);
  const modes = [await page.evaluate(() => document.querySelector('.orbit-stage')?.dataset.dragging || '')];
  for (let i = 1; i <= 12; i++) {
    const t = i / 12;
    const x = t < 0.55
      ? path.start.x + (path.through.x - path.start.x) * (t / 0.55)
      : path.through.x + (path.end.x - path.through.x) * ((t - 0.55) / 0.45);
    const y = t < 0.55
      ? path.start.y + (path.through.y - path.start.y) * (t / 0.55)
      : path.through.y + (path.end.y - path.through.y) * ((t - 0.55) / 0.45);
    await page.mouse.move(x, y);
    await page.waitForTimeout(24);
    modes.push(await page.evaluate(() => document.querySelector('.orbit-stage')?.dataset.dragging || ''));
  }
  await page.waitForTimeout(60);
  const during = await readCenters(page);
  const labelDuring = await readLabels(page);
  await page.mouse.up();
  await page.waitForTimeout(360);

  check(`${label}: blank drag crossing a body never switches to a single-ball grab`,
    modes.every(mode => mode === 'camera'), `modes: ${modes.join(',')}`);
  check(`${label}: crossing a body leaves the hub fixed`, distance(during.hub, before.hub) < 1.2,
    `hub moved ${round(distance(during.hub, before.hub))} px`);
  check(`${label}: crossing a body orbits the outer bodies`,
    distance(during.executor, before.executor) > 6 || distance(during.advisor, before.advisor) > 6,
    `executor ${round(distance(during.executor, before.executor))} px, advisor ${round(distance(during.advisor, before.advisor))} px`);
  check(`${label}: crossing a body keeps the outer labels synced`,
    Math.hypot(labelDuring.executor.x - labelBefore.executor.x,
      labelDuring.executor.y - labelBefore.executor.y) > 3
    || Math.hypot(labelDuring.advisor.x - labelBefore.advisor.x,
      labelDuring.advisor.y - labelBefore.advisor.y) > 3);

  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(260);
}

async function checkZoomControls(page, label) {
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(300);
  const before = await readCenters(page);
  const empty = await pickEmptyPoint(page, before, 'left');
  if (!empty) throw new Error('Could not find an empty-space wheel point');
  await page.mouse.move(empty.x, empty.y);
  await page.mouse.wheel(0, -360);
  await page.waitForTimeout(550);
  const after = await readCenters(page);
  check(`${label}: wheel zoom still enlarges the hub`,
    after.hub.r > before.hub.r + 2,
    `hub radius ${round(before.hub.r)} -> ${round(after.hub.r)}`);
  check(`${label}: wheel zoom keeps the hub centred`,
    distance(after.hub, before.hub) < 1.5,
    `hub moved ${round(distance(after.hub, before.hub))} px`);
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(300);
  const reset = await readCenters(page);
  check(`${label}: reset clears the wheel zoom`,
    Math.abs(reset.hub.r - before.hub.r) < 1.5
    && distance(reset.hub, before.hub) < 1.5);
}

async function checkDoubleClickReset(page, label) {
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(300);
  const initial = await readCenters(page);
  await blankCameraDrag(page, initial, 'left', 120, 0, { steps: 12, holdMs: 50, hold: false });
  await page.waitForTimeout(1000);
  const rotated = await readCenters(page);
  check(`${label}: camera is rotated before the double-click reset`,
    distance(rotated.executor, initial.executor) > 6,
    `executor moved ${round(distance(rotated.executor, initial.executor))} px`);
  const empty = await pickEmptyPoint(page, rotated, 'left')
    || await pickEmptyPoint(page, rotated, 'right');
  if (!empty) throw new Error('Could not find an empty-space double-click point after rotating');
  await page.mouse.dblclick(empty.x, empty.y, { delay: 40 });
  await page.waitForTimeout(350);
  const reset = await readCenters(page);
  const drift = Math.max(...['hub', 'executor', 'advisor'].map(id => distance(reset[id], initial[id])));
  check(`${label}: double-click empty sky resets the camera`, drift < 1.5,
    `residual ${round(drift)} px`);
}

async function checkOutsideBodyStartsCamera(page, label) {
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(260);
  const centers = await readCenters(page);
  const point = await page.evaluate(({ centers: c }) => {
    const canvas = document.querySelector('.orbit-stage canvas');
    const stage = canvas.closest('.orbit-stage');
    const rect = canvas.getBoundingClientRect();
    for (const id of ['hub', 'executor', 'advisor']) {
      const p = c[id];
      for (const angle of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
        for (const pad of [10, 20, 34]) {
          const x = rect.left + p.x + Math.cos(angle) * (p.r + pad);
          const y = rect.top + p.y + Math.sin(angle) * (p.r + pad);
          if (Object.values(c).some(q =>
            Math.hypot(x - (rect.left + q.x), y - (rect.top + q.y)) < q.r + 8)) continue;
          if (x < rect.left + 8 || x > rect.left + rect.width - 8) continue;
          if (y < rect.top + 8 || y > rect.top + rect.height - 8) continue;
          const el = document.elementFromPoint(x, y);
          if (el !== canvas && el !== stage) continue;
          return { x, y, id };
        }
      }
    }
    return null;
  }, { centers });
  if (!point) throw new Error('Could not find a point just outside the visible bodies');
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 90, point.y - 30, { steps: 10 });
  await page.waitForTimeout(60);
  const mode = await page.evaluate(() => document.querySelector('.orbit-stage')?.dataset.dragging || '');
  const during = await readCenters(page);
  await page.mouse.up();
  await page.waitForTimeout(300);
  check(`${label}: just outside a body starts a camera orbit, not a single-ball grab`,
    mode === 'camera', `dragging=${mode || 'none'}, ${point.id} + outside`);
  check(`${label}: outside-body camera orbit keeps the hub fixed`,
    distance(during.hub, centers.hub) < 1.2,
    `hub moved ${round(distance(during.hub, centers.hub))} px`);
  check(`${label}: outside-body camera orbit moves the outer bodies`,
    distance(during.executor, centers.executor) > 6 || distance(during.advisor, centers.advisor) > 6);
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(240);
}

async function checkTextureFollowsCamera(page, pageName, capture) {
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(320);
  await ensurePaused(page);
  const initialCenters = await readCenters(page);
  const initialEmpty = await pickEmptyPoint(page, initialCenters, 'left');
  if (initialEmpty) {
    await page.mouse.move(initialEmpty.x, initialEmpty.y);
    await page.waitForTimeout(100);
  }
  const initialTexture = await readHubTexture(page, initialCenters.hub);
  check(`${pageName}: hub texture probe reads opaque pixels inside the disc`,
    !!initialTexture && initialTexture.points.length === 5 && initialTexture.points.every(Boolean));
  if (capture) await captureShot(page, `${pageName}-initial`);

  /* Horizontal orbit, sampled while the pointer is still held. */
  const horizontal = await blankCameraDrag(page, initialCenters, 'left', 140, 0, {
    steps: 14,
    holdMs: 90,
    hold: true,
    texture: true,
    start: initialEmpty,
    captureName: capture ? `${pageName}-horizontal` : '',
  });
  check(`${pageName}: horizontal texture sample is taken during the drag`,
    horizontal.modeDuring === 'camera');
  check(`${pageName}: horizontal drag keeps the hub silhouette fixed`,
    distance(horizontal.during.hub, initialCenters.hub) < 1.2
    && Math.abs(horizontal.during.hub.r - initialCenters.hub.r) < 0.8,
    `center (${round(horizontal.during.hub.x)}, ${round(horizontal.during.hub.y)}), r=${round(horizontal.during.hub.r)}`);

  const horizontalChanged = textureChanged(initialTexture, horizontal.texture, 10);
  check(`${pageName}: horizontal orbit changes real hub interior texture (not rim/glow)`,
    horizontalChanged >= 3,
    `changed ${horizontalChanged}/5 interior patches; silhouette unchanged`);
  const horizontalOutside = outsideDiff(initialTexture, horizontal.texture);
  check(`${pageName}: horizontal orbit leaves the halo/background ring alone`,
    horizontalOutside < 16, `median outside diff ${round(horizontalOutside)}`);

  await page.mouse.up();
  await page.waitForTimeout(1100);
  const horizontalSettledCenters = await readCenters(page);
  const horizontalSettled = await readHubTexture(page, horizontalSettledCenters.hub);
  check(`${pageName}: hub texture holds the horizontal angle after inertia stops`,
    textureChanged(initialTexture, horizontalSettled, 10) >= 3,
    `still differs from initial in ${textureChanged(initialTexture, horizontalSettled, 10)}/5 patches`);
  await page.waitForTimeout(450);
  const horizontalStill = await readHubTexture(page, horizontalSettledCenters.hub);
  check(`${pageName}: hub texture stays still once the camera has stopped`,
    maxTextureDiff(horizontalSettled, horizontalStill) < 4,
    `max drift ${round(maxTextureDiff(horizontalSettled, horizontalStill))}`);

  /* Reset must restore the initial texture exactly (idle spin is paused). */
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(320);
  const afterResetCenters = await readCenters(page);
  const afterResetTexture = await readHubTexture(page, afterResetCenters.hub);
  check(`${pageName}: reset restores the initial hub texture`,
    textureChanged(initialTexture, afterResetTexture, 8) === 0,
    `${textureChanged(initialTexture, afterResetTexture, 8)}/5 patches changed`);
  check(`${pageName}: reset restores the initial outer bodies`,
    distance(afterResetCenters.executor, initialCenters.executor) < 1.2
    && distance(afterResetCenters.advisor, initialCenters.advisor) < 1.2);

  /* Vertical orbit (drag down => camera above), also sampled while held. */
  const verticalEmpty = await pickEmptyPoint(page, afterResetCenters, 'left');
  if (verticalEmpty) {
    await page.mouse.move(verticalEmpty.x, verticalEmpty.y);
    await page.waitForTimeout(100);
  }
  const verticalInitial = await readHubTexture(page, afterResetCenters.hub);
  const vertical = await blankCameraDrag(page, afterResetCenters, 'left', 0, 190, {
    steps: 14,
    holdMs: 90,
    hold: true,
    texture: true,
    start: verticalEmpty,
  });
  check(`${pageName}: vertical texture sample is taken during the drag`,
    vertical.modeDuring === 'camera');
  check(`${pageName}: vertical drag keeps the hub silhouette fixed`,
    distance(vertical.during.hub, afterResetCenters.hub) < 1.2
    && Math.abs(vertical.during.hub.r - afterResetCenters.hub.r) < 0.8);
  const verticalChanged = textureChanged(verticalInitial, vertical.texture, 10);
  check(`${pageName}: vertical orbit changes real hub interior texture (not rim/glow)`,
    verticalChanged >= 3,
    `changed ${verticalChanged}/5 interior patches; silhouette unchanged`);
  const verticalOutside = outsideDiff(verticalInitial, vertical.texture);
  check(`${pageName}: vertical orbit leaves the halo/background ring alone`,
    verticalOutside < 16, `median outside diff ${round(verticalOutside)}`);
  check(`${pageName}: horizontal and vertical orbits produce different texture views`,
    textureChanged(horizontal.texture, vertical.texture, 10) >= 2,
    `${textureChanged(horizontal.texture, vertical.texture, 10)}/5 patches differ`);

  await page.mouse.up();
  await page.waitForTimeout(1100);
  const verticalSettledCenters = await readCenters(page);
  const verticalSettled = await readHubTexture(page, verticalSettledCenters.hub);
  if (capture) await captureShot(page, `${pageName}-vertical`);
  check(`${pageName}: hub texture holds the vertical angle after inertia stops`,
    textureChanged(verticalInitial, verticalSettled, 10) >= 3);
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(320);

  /* Reverse drag: net zero pointer displacement must restore the exact view. */
  const reverseCenters = await readCenters(page);
  const reverseEmpty = await pickEmptyPoint(page, reverseCenters, 'left');
  if (reverseEmpty) {
    await page.mouse.move(reverseEmpty.x, reverseEmpty.y);
    await page.waitForTimeout(100);
  }
  const reverseInitial = await readHubTexture(page, reverseCenters.hub);
  if (!reverseEmpty) throw new Error('Could not find an empty-space point for the reverse test');
  await page.mouse.move(reverseEmpty.x, reverseEmpty.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(reverseEmpty.x + 140 * (i / 12), reverseEmpty.y);
    await page.waitForTimeout(24);
  }
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(reverseEmpty.x + 140 * (1 - i / 12), reverseEmpty.y);
    await page.waitForTimeout(24);
  }
  await page.waitForTimeout(80);
  const reversed = await readHubTexture(page, (await readCenters(page)).hub);
  check(`${pageName}: dragging back to the start reverses the hub texture`,
    textureChanged(reverseInitial, reversed, 8) === 0,
    `${textureChanged(reverseInitial, reversed, 8)}/5 patches changed after a net-zero drag`);
  await page.mouse.up();
  await page.waitForTimeout(300);
  await page.locator('[data-action="reset"]').first().click();
  await page.waitForTimeout(320);
  const finalCenters = await readCenters(page);
  const finalEmpty = await pickEmptyPoint(page, finalCenters, 'left');
  if (finalEmpty) {
    await page.mouse.move(finalEmpty.x, finalEmpty.y);
    await page.waitForTimeout(100);
  }
  const finalTexture = await readHubTexture(page, finalCenters.hub);
  check(`${pageName}: final reset restores the hub texture and centre`,
    textureChanged(initialTexture, finalTexture, 8) === 0
    && distance(finalCenters.hub, initialCenters.hub) < 1.2,
    `texture changed ${textureChanged(initialTexture, finalTexture, 8)}/5 patches`);
}

async function checkPauseAndControls(page, label) {
  const pause = page.locator('[data-action="pause"]').first();
  let text = ((await pause.textContent()) || '').trim();
  if (!/(resume|继续)/i.test(text)) {
    await pause.click();
    await page.waitForTimeout(100);
  }
  text = ((await pause.textContent()) || '').trim();
  check(`${label}: pause control still enters the paused state`, /(resume|继续)/i.test(text), text);
  await pause.click();
  await page.waitForTimeout(100);
  text = ((await pause.textContent()) || '').trim();
  check(`${label}: pause control toggles back`, /(pause|暂停)/i.test(text), text);

  const capsule = page.locator('[data-node="hub"] [data-task-capsule]').first();
  if (await capsule.count()) {
    await capsule.click({ force: true });
    await page.waitForTimeout(150);
    const visible = await page.locator('.orbit-task-popover').first().isVisible().catch(() => false);
    check(`${label}: task capsule still opens its popover`, visible);
    if (visible) await page.locator('.orbit-task-popover-close').first().click();
  } else {
    check(`${label}: task capsule is rendered`, false, 'missing [data-task-capsule]');
  }

  await page.locator('[data-node="executor"]').click({ force: true });
  await page.waitForTimeout(100);
  const cardVisible = await page.locator('.orbit-card').first().isVisible().catch(() => false);
  check(`${label}: node button still opens the detail card`, cardVisible);
  if (cardVisible) await page.locator('.orbit-close').first().click();

  text = ((await pause.textContent()) || '').trim();
  if (!/(resume|继续)/i.test(text)) {
    await pause.click();
    await page.waitForTimeout(100);
  }
}

async function checkCatchMidReturn(page) {
  const before = await readCenters(page);
  const start = { x: before.hub.x, y: before.hub.y };
  const handle = await pickHandle(page, 'hub');
  if (!handle) throw new Error('Could not find hub handle for catch test');
  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  await page.mouse.move(handle.x + 120, handle.y - 42, { steps: 8 });
  await page.waitForTimeout(50);
  await page.mouse.up();
  await page.waitForTimeout(110);

  const moving = await readCenters(page);
  check('hub: still displaced shortly after release', distance(moving.hub, start) > 8,
    `offset ${round(distance(moving.hub, start))} px`);
  const catchHandle = await pickHandle(page, 'hub');
  if (!catchHandle) throw new Error('Could not catch the returning hub');
  await page.mouse.move(catchHandle.x, catchHandle.y);
  await page.mouse.down();
  // The spring keeps returning between the probe above and this press, so the
  // grab position must be sampled only after the press has been painted. The
  // press freezes the body, so one painted frame later the recorded centers are
  // the position that was actually caught.
  await page.waitForTimeout(100);
  const caughtCenters = await readCenters(page);
  const catchStart = { x: caughtCenters.hub.x, y: caughtCenters.hub.y };
  await page.mouse.move(catchHandle.x + 52, catchHandle.y + 24, { steps: 6 });
  await page.waitForTimeout(70);
  const caught = await readCenters(page);
  await page.mouse.up();
  check('hub: a returning body can be caught mid-flight',
    Math.abs((caught.hub.x - catchStart.x) - 52) < 9
    && Math.abs((caught.hub.y - catchStart.y) - 24) < 9,
    `moved (${round(caught.hub.x - catchStart.x)}, ${round(caught.hub.y - catchStart.y)}) vs (52, 24)`);
  const history = await collectRebound(page, 'hub', start);
  check('hub: caught body still returns to its original orbit',
    history.length > 0 && history[history.length - 1] < 2.5,
    `final offset ${round(history[history.length - 1] ?? Infinity)} px`);
}

async function checkMobileTouch(browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: 'reduce',
  });
  const errors = [];
  await installCanvasProbe(context);
  const page = await context.newPage();
  collectErrors(page, errors);
  try {
    await page.goto(`${BASE}/orbit`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await waitForCanvasDraws(page);
    await ensurePaused(page);
    await resetScene(page);
    const canvasSize = await readCanvasSize(page);
    const centers = await readCenters(page);
    checkThreeBodies('mobile', centers);
    const initialMobileTexture = await readHubTexture(page, centers.hub);
    check('mobile: hub starts at the canvas centre',
      Math.abs(centers.hub.x - canvasSize.w / 2) < 1.5
      && Math.abs(centers.hub.y - canvasSize.h / 2) < 1.5,
      `hub (${round(centers.hub.x)}, ${round(centers.hub.y)}), canvas ${canvasSize.w}x${canvasSize.h}`);

    const handle = await pickHandle(page, 'hub');
    if (!handle) throw new Error('Could not find mobile hub handle');
    const startCenter = { x: centers.hub.x, y: centers.hub.y };
    const during = await touchDrag(page, context, handle, 86, -34);
    check('mobile: touch drag moves the hub with the finger',
      Math.abs((during.hub.x - startCenter.x) - 86) < 10
      && Math.abs((during.hub.y - startCenter.y) + 34) < 10,
      `moved (${round(during.hub.x - startCenter.x)}, ${round(during.hub.y - startCenter.y)}) vs (86, -34)`);

    const history = await collectRebound(page, 'hub', startCenter);
    check('mobile: touch release rebounds to the original orbit',
      history.length > 0 && history[history.length - 1] < 3,
      `final offset ${round(history[history.length - 1] ?? Infinity)} px`);
    await page.locator('[data-action="reset"]').first().click();
    await page.waitForTimeout(300);

    // A blank one-finger drag orbits the camera; it must not pan or grab.
    const blankBefore = await readCenters(page);
    const blank = await pickEmptyPoint(page, blankBefore, 'left');
    if (!blank) throw new Error('Could not find a mobile starfield touch point');
    const cam = await touchCamera(page, context, blank, 90, -30, 10, true);
    check('mobile: starfield touch drag enters camera mode',
      cam.mode === 'camera' && cam.modes.every(mode => mode === 'camera'),
      `dragging=${cam.mode || 'none'}, modes: ${cam.modes.join(',')}`);
    check('mobile: touch camera orbit keeps the hub fixed',
      distance(cam.during.hub, blankBefore.hub) < 1.5,
      `hub moved ${round(distance(cam.during.hub, blankBefore.hub))} px`);
    check('mobile: touch camera orbit moves the outer bodies',
      distance(cam.during.executor, blankBefore.executor) > 5
      || distance(cam.during.advisor, blankBefore.advisor) > 5);
    check('mobile: touch camera orbit keeps labels synced',
      Math.hypot(cam.labelDuring.executor.x - cam.labelBefore.executor.x,
        cam.labelDuring.executor.y - cam.labelBefore.executor.y) > 3);
    check('mobile: touch camera orbit changes the hub interior texture',
      textureChanged(initialMobileTexture, cam.texture, 10) >= 2,
      `changed ${textureChanged(initialMobileTexture, cam.texture, 10)}/5 patches`);

    await page.locator('[data-action="reset"]').first().click();
    await page.waitForTimeout(300);
    const pinchBefore = await readCenters(page);
    const pair = await pickPinchPair(page, pinchBefore);
    if (!pair) throw new Error('Could not find two mobile pinch points');
    const pinch = await touchPinch(page, context, pair.a, pair.b, 1.35);
    check('mobile: two-finger pinch zooms the orbit',
      pinch.during.hub.r > pinchBefore.hub.r + 2,
      `hub radius ${round(pinchBefore.hub.r)} -> ${round(pinch.during.hub.r)}`);
    check('mobile: pinch zoom keeps the hub centred',
      distance(pinch.during.hub, pinchBefore.hub) < 2,
      `hub moved ${round(distance(pinch.during.hub, pinchBefore.hub))} px`);

    await page.locator('[data-action="reset"]').first().click();
    await page.waitForTimeout(300);
    const mobileReset = await readCenters(page);
    check('mobile: reset button returns the chart to the initial view',
      distance(mobileReset.hub, centers.hub) < 3
      && Math.abs(mobileReset.hub.r - centers.hub.r) < 1.5);
    check('mobile: no console or page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  } finally {
    await context.close();
  }
}

async function runDesktop(browser, spec) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  const errors = [];
  await installCanvasProbe(context);
  const page = await context.newPage();
  collectErrors(page, errors);
  try {
    await page.goto(`${BASE}${spec.path}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await waitForCanvasDraws(page);
    await ensurePaused(page);
    await resetScene(page);

    const canvasSize = await readCanvasSize(page);
    const centers = await readCenters(page);
    checkThreeBodies(spec.name, centers);
    check(`${spec.name}: hub starts at the canvas centre`,
      Math.abs(centers.hub.x - canvasSize.w / 2) < 1.5
      && Math.abs(centers.hub.y - canvasSize.h / 2) < 1.5,
      `hub (${round(centers.hub.x)}, ${round(centers.hub.y)}), canvas ${canvasSize.w}x${canvasSize.h}`);

    const hint = (await page.locator('.orbit-hint').first().textContent()) || '';
    check(`${spec.name}: hint documents blank-drag orbit, spring, zoom and reset`,
      /(spring|回弹)/i.test(hint) && /(orbit|环绕|转动|旋转|视角)/i.test(hint)
      && /(zoom|缩放)/i.test(hint) && /(empty|空白)/i.test(hint)
      && /(reset|复位|还原)/i.test(hint) && !/(pan|平移)/i.test(hint),
      hint.trim());

    for (const [id, dx, dy] of [['hub', 112, -38], ['executor', 76, 46], ['advisor', -68, -44]]) {
      await resetScene(page);
      await checkPlanetDrag(page, id, dx, dy, spec.name);
    }

    await checkPauseAndControls(page, spec.name);
    await ensurePaused(page);
    await checkZoomControls(page, spec.name);
    await checkCameraRotation(page, spec.name, 'horizontal');
    await checkCameraRotation(page, spec.name, 'vertical');
    await checkDoubleClickReset(page, spec.name);
    await checkCrossBodyKeepsCamera(page, spec.name);
    await checkOutsideBodyStartsCamera(page, spec.name);
    await checkTextureFollowsCamera(page, spec.name, !!CAPTURE_DIR);
    await ensurePaused(page);

    if (spec.path === '/orbit') {
      await resetScene(page);
      await checkCatchMidReturn(page);
    }

    check(`${spec.name}: no console or page errors`, errors.length === 0,
      errors.slice(0, 3).join(' | '));
  } finally {
    await context.close();
  }
}

(async () => {
  let browser;
  try {
    browser = await launchEdge();
    for (const spec of PAGES) {
      console.log(`\n=== ${spec.name} (${BASE}${spec.path}) ===`);
      await runDesktop(browser, spec);
    }
    console.log('\n=== mobile touch (/orbit) ===');
    await checkMobileTouch(browser);
  } catch (err) {
    console.error(`\nFATAL: ${err && err.stack ? err.stack : err}`);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  const passed = results.filter(r => r.ok).length;
  console.log(`\n${passed}/${results.length} checks passed`);
  if (failures.length) {
    console.error(`\n${failures.length} check(s) failed:`);
    for (const failure of failures) console.error(`  ${failure}`);
    process.exitCode = 1;
  }
})();
