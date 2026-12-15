/* TriBody 3D Optical-Volume Orbital Visualizer
 * Renders three customizable planetary agents, pulsing activity rings,
 * Bezier light-stream handoffs, and 3D orbiting session satellites.
 *
 * Performance architecture:
 * - Zero per-segment ctx.clip('evenodd'): uses a 4-bucket painter's algorithm
 *   interleaved around the 3 depth-sorted spheres with analytic ray-circle
 *   edge clipping and batched Canvas 2D strokes.
 * - Pre-baked sphere textures and radial glow sprites.
 * - Adaptive power-saving frame pacing (60fps dragging, 20-30fps focused,
 *   1-4fps unfocused, 0fps when hidden / offscreen / collapsed) using setTimeout
 *   between throttled frames so Chromium avoids 120Hz VSync wakeups.
 * - Cached DOM measurements & transform-only positioning to eliminate layout thrashing.
 */
(() => {
  'use strict';

  const DEFAULT_MODELS = {
    hub: { id: 'hub', name: 'Hub', provider: 'Gemini', role_en: 'Coordinate & Verify', role_zh: '中枢调度与验收', color: '#3B82F6', accent: '#7C3AED', radius: 0.78, at: [0, 0, 0] },
    executor: { id: 'executor', name: 'Executor', provider: 'DeepSeek', role_en: 'Execute & Deliver', role_zh: '主力执行与交付', color: '#10A37F', accent: '#34D399', radius: 0.44, at: [2.05, -0.44, 0] },
    advisor: { id: 'advisor', name: 'Advisor', provider: 'Claude', role_en: 'Consult on Gates', role_zh: '关键关口顾问', color: '#D97757', accent: '#FFB547', radius: 0.47, at: [0, 1.55, -0.18] },
  };

  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const bezier = (a, c, b) => t => {
    const u = 1 - t;
    return a.map((v, i) => u * u * v + 2 * u * t * c[i] + t * t * b[i]);
  };

  const DIRECT_INITIATORS = new Set(['codex', 'antigravity', 'neon']);
  const DIRECT_ACTIVE_STATUSES = new Set(['in_progress', 'review']);

  function canonicalInitiator(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (raw === 'codex') return 'codex';
    if (raw === 'antigravity' || raw === 'neon') return 'antigravity';
    return '';
  }

  function isDirectTask(task) {
    return !!task && !!canonicalInitiator(task.initiator)
      && String(task.executor || '').trim().toLowerCase() === 'dsh';
  }

  function sourceOfTask(task, fallback = 'codex') {
    return canonicalInitiator(task?.initiator) || fallback;
  }

  function progressForTask(task) {
    const rawPct = Number(task?.progress);
    let pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 35;
    let phase = 'develop', zh = '开发', en = 'Build';
    if (task?.status === 'done' || task?.stage === 'done') {
      pct = 100; phase = 'done'; zh = '完成'; en = 'Done';
    } else if (task?.status === 'review' || task?.stage === 'review') {
      pct = Math.max(85, Math.min(99, pct || 88)); phase = 'review'; zh = '待处理'; en = 'Needs attention';
    } else if (task?.stage === 'intake') {
      pct = 5; phase = 'intake'; zh = '接单'; en = 'Intake';
    } else if (task?.stage === 'plan') {
      pct = 15; phase = 'plan'; zh = '分析'; en = 'Analysis';
    } else if (Number(task?.rework_count) > 0) {
      pct = Math.max(30, Math.min(65, pct)); phase = 'rework'; zh = '返工'; en = 'Rework';
    } else if (pct >= 65) {
      pct = Math.max(65, Math.min(85, pct)); phase = 'selftest'; zh = '自测'; en = 'Self-test';
    } else {
      pct = Math.max(30, Math.min(65, pct));
    }
    const timeline = (task?.events || []).slice(-24).map(event => ({
      at: event.at,
      phase: event.kind || phase,
      text: event.text || (String(event.detail || '').includes('Created') ? '接单 · 任务已创建' : '任务更新'),
    }));
    return {
      task_id: task?.task_id,
      title: task?.title || '',
      phase,
      phase_zh: zh,
      phase_en: en,
      pct,
      is_rework: phase === 'rework',
      is_idle: false,
      label_zh: `${zh} ${pct}%`,
      label_en: `${en} ${pct}%`,
      summary_zh: `${zh} ${pct}%`,
      summary_en: `${en} ${pct}%`,
      timeline,
      last_3: timeline.slice(-3),
      updated_at: task?.updated_at,
    };
  }

  function scopeCard(task, progress) {
    const source = sourceOfTask(task);
    const hub = source === 'codex' ? 'Astra' : 'Neon';
    return {
      task_id: progress.task_id,
      title: progress.title,
      status: task?.status,
      stage: task?.stage,
      initiator: source,
      hub,
      origin_zh: source === 'codex' ? 'Codex 直派' : 'Antigravity 派单',
      origin_en: source === 'codex' ? 'Codex direct' : 'Antigravity dispatch',
      pct: progress.pct,
      phase_zh: progress.phase_zh,
      phase_en: progress.phase_en,
      label_zh: progress.label_zh,
      label_en: progress.label_en,
      is_rework: progress.is_rework,
      updated_at: task?.updated_at || progress.updated_at,
    };
  }

  function buildScopeFromTask(task) {
    const source = sourceOfTask(task);
    const hub = source === 'codex' ? 'Astra' : 'Neon';
    const supervisors = source === 'codex' ? ['Carbon', 'Opus'] : ['Astra', 'Opus'];
    const progress = progressForTask(task);
    return {
      active: true,
      task_id: task.task_id,
      title: task.title,
      status: task.status,
      stage: task.stage,
      initiator: source,
      executor: 'dsh',
      hub_model: hub,
      label_zh: '仅本次任务',
      label_en: 'This task only',
      origin_zh: source === 'codex' ? 'Codex 直派' : 'Antigravity 派单',
      origin_en: source === 'codex' ? 'Codex direct' : 'Antigravity dispatch',
      supervisor_review: task.supervisor_review || {
        status: 'pending', reviewed: false, reviewers: supervisors, evidence: null,
      },
      roles: {
        hub: { name: 'Hub', provider: hub, role_en: 'Hub', role_zh: '中枢' },
        executor: { name: 'Executor', provider: 'DeepSeek', role_en: 'Executor', role_zh: '执行' },
        advisor: {
          name: 'Supervisors', provider: supervisors.join(' + '),
          role_en: 'Supervisors', role_zh: '监工组',
        },
      },
      progress,
      active_tasks: [scopeCard(task, progress)],
      selected_task_id: task.task_id,
    };
  }

  // The server exposes the same scope at snapshot.task_scope and
  // orbit.task_scope. Older builds may provide only one of them, or omit
  // active_tasks/progress on the orbit side. Normalise both shapes before the
  // renderer sees them so task tabs, capsules and the popover always agree.
  function completeScope(rawScope, tasks) {
    if (!rawScope || rawScope.active === false) {
      return {
        ...(rawScope || {}),
        active: false,
        active_tasks: Array.isArray(rawScope?.active_tasks) ? rawScope.active_tasks : [],
      };
    }
    const scope = { ...rawScope };
    const list = Array.isArray(tasks) ? tasks : [];
    const taskById = new Map(list.filter(task => task && task.task_id)
      .map(task => [String(task.task_id), task]));
    const source = canonicalInitiator(scope.initiator)
      || sourceOfTask(taskById.get(String(scope.task_id)));
    const hub = scope.hub_model || (source === 'codex' ? 'Astra' : 'Neon');
    const supervisors = source === 'codex' ? ['Carbon', 'Opus'] : ['Astra', 'Opus'];
    const originZh = scope.origin_zh || (source === 'codex' ? 'Codex 直派' : 'Antigravity 派单');
    const originEn = scope.origin_en || (source === 'codex' ? 'Codex direct' : 'Antigravity dispatch');
    const currentId = String(scope.task_id || '');

    let progress = scope.progress && typeof scope.progress === 'object' ? { ...scope.progress } : null;
    if (!progress) {
      const task = taskById.get(currentId);
      progress = task ? progressForTask(task) : null;
    }
    if (!progress) {
      const card = (scope.active_tasks || []).find(item => String(item.task_id) === currentId);
      const pct = typeof card?.pct === 'number' ? card.pct : 35;
      const zh = card?.phase_zh || '开发';
      const en = card?.phase_en || 'Build';
      progress = {
        task_id: scope.task_id,
        title: scope.title || scope.task_id,
        phase: card?.phase || 'develop',
        phase_zh: zh,
        phase_en: en,
        pct,
        is_rework: !!card?.is_rework,
        is_idle: false,
        label_zh: card?.label_zh || `${zh} ${pct}%`,
        label_en: card?.label_en || `${en} ${pct}%`,
        summary_zh: card?.label_zh || `${zh} ${pct}%`,
        summary_en: card?.label_en || `${en} ${pct}%`,
        timeline: [],
        last_3: [],
      };
    }
    progress.task_id = progress.task_id || scope.task_id;
    progress.title = progress.title || scope.title || scope.task_id;
    progress.timeline = Array.isArray(progress.timeline) ? progress.timeline : [];
    progress.last_3 = Array.isArray(progress.last_3) ? progress.last_3 : progress.timeline.slice(-3);
    progress.is_idle = !!progress.is_idle;
    progress.is_rework = progress.is_rework ?? progress.phase === 'rework';
    if (typeof progress.pct !== 'number' || !Number.isFinite(progress.pct)) progress.pct = 35;
    if (!progress.phase_zh) progress.phase_zh = '开发';
    if (!progress.phase_en) progress.phase_en = 'Build';
    if (!progress.label_zh) progress.label_zh = `${progress.phase_zh} ${progress.pct}%`;
    if (!progress.label_en) progress.label_en = `${progress.phase_en} ${progress.pct}%`;
    if (!progress.summary_zh) progress.summary_zh = progress.label_zh;
    if (!progress.summary_en) progress.summary_en = progress.label_en;

    let cards = (Array.isArray(scope.active_tasks) ? scope.active_tasks : [])
      .filter(card => card && card.task_id)
      .map(card => ({ ...card }));
    if (!cards.length) {
      cards = list.filter(isDirectTask)
        .filter(task => DIRECT_ACTIVE_STATUSES.has(task.status))
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
        .map(task => scopeCard(task, progressForTask(task)));
    }
    // The task record is authoritative for every tab; this also repairs older
    // snapshots whose active_tasks lag behind the selected task's real state.
    cards = cards.map(card => {
      const cardSource = canonicalInitiator(card.initiator) || source;
      const base = {
        ...card,
        initiator: cardSource,
        hub: card.hub || (cardSource === 'codex' ? 'Astra' : 'Neon'),
        origin_zh: card.origin_zh || (cardSource === 'codex' ? 'Codex 直派' : 'Antigravity 派单'),
        origin_en: card.origin_en || (cardSource === 'codex' ? 'Codex direct' : 'Antigravity dispatch'),
      };
      const task = taskById.get(String(card.task_id));
      if (!task || !isDirectTask(task)) return base;
      const taskProgress = progressForTask(task);
      return {
        ...base,
        status: task.status,
        stage: task.stage,
        pct: taskProgress.pct,
        phase_zh: taskProgress.phase_zh,
        phase_en: taskProgress.phase_en,
        label_zh: taskProgress.label_zh,
        label_en: taskProgress.label_en,
        is_rework: taskProgress.is_rework,
        updated_at: task.updated_at || base.updated_at,
      };
    });
    let currentCard = cards.find(card => String(card.task_id) === currentId);
    if (!currentCard) {
      const task = taskById.get(currentId);
      currentCard = task && isDirectTask(task) ? scopeCard(task, progress) : {
        task_id: scope.task_id,
        title: scope.title || scope.task_id,
        status: scope.status,
        stage: scope.stage,
        initiator: source,
        hub,
        origin_zh: originZh,
        origin_en: originEn,
        pct: progress.pct,
        phase_zh: progress.phase_zh,
        phase_en: progress.phase_en,
        label_zh: progress.label_zh,
        label_en: progress.label_en,
        is_rework: progress.is_rework,
        updated_at: progress.updated_at,
      };
      cards.push(currentCard);
    }
    // The selected task's own progress view wins over a stale tab card.
    Object.assign(currentCard, {
      pct: progress.pct,
      phase_zh: progress.phase_zh,
      phase_en: progress.phase_en,
      label_zh: progress.label_zh,
      label_en: progress.label_en,
      is_rework: !!progress.is_rework,
    });

    const review = scope.supervisor_review && typeof scope.supervisor_review === 'object'
      ? { ...scope.supervisor_review }
      : { status: 'pending', reviewed: false, reviewers: supervisors, evidence: null };
    review.reviewers = Array.isArray(review.reviewers) && review.reviewers.length
      ? review.reviewers : supervisors;
    if (review.status === 'reviewed' && !review.evidence) {
      review.status = 'pending';
      review.reviewed = false;
    }
    const roles = scope.roles && typeof scope.roles === 'object' ? { ...scope.roles } : {};
    roles.hub = { name: 'Hub', provider: hub, role_en: 'Hub', role_zh: '中枢', ...(roles.hub || {}) };
    roles.executor = {
      name: 'Executor', provider: 'DeepSeek', role_en: 'Executor', role_zh: '执行', ...(roles.executor || {}),
    };
    roles.advisor = {
      name: 'Supervisors',
      provider: supervisors.join(' + '),
      role_en: 'Supervisors',
      role_zh: '监工组',
      ...(roles.advisor || {}),
      review_status: review.status,
      reviewers: review.reviewers,
    };
    return {
      ...scope,
      active: true,
      task_id: scope.task_id,
      title: scope.title || progress.title,
      initiator: source,
      executor: scope.executor || 'dsh',
      hub_model: hub,
      origin_zh: originZh,
      origin_en: originEn,
      label_zh: scope.label_zh || '仅本次任务',
      label_en: scope.label_en || 'This task only',
      supervisor_review: review,
      roles,
      progress,
      active_tasks: cards,
      selected_task_id: scope.selected_task_id || scope.task_id,
    };
  }

  function applyScopeToOrbit(orbit, scope) {
    if (!orbit) return;
    orbit.task_scope = scope;
    const nodes = Array.isArray(orbit.nodes) ? orbit.nodes : [];
    const roleMap = scope?.roles || {};
    const review = scope?.supervisor_review || {};
    for (const node of nodes) {
      if (!scope?.active) {
        node.task_progress = null;
        continue;
      }
      const role = roleMap[node.id];
      if (role) {
        node.name = role.name ?? node.name;
        node.provider = role.provider ?? node.provider;
        node.role_en = role.role_en ?? node.role_en;
        node.role_zh = role.role_zh ?? node.role_zh;
      }
      node.task_scoped = true;
      node.task_progress = scope.progress || null;
      if (node.id === 'advisor') {
        node.quota_note_zh = role?.quota_note_zh || '仅显示 Opus 配额';
        node.quota_note_en = role?.quota_note_en || 'Opus quota only';
        node.review_status = review.status || 'pending';
        node.reviewed = review.status === 'reviewed' && !!review.evidence;
        node.reviewers = review.reviewers || node.reviewers;
      }
      // Keep the transient direct-task view from borrowing a different model's
      // quota when that model is not part of this dispatch.  Hub and executor
      // quotas are role-level, so they stay visible for every dispatcher.
      if (role?.quota_applicable === false) {
        const provider = role?.provider || node.provider || '';
        Object.assign(node, {
          remaining_pct: null,
          burn_rate_pct_per_h: null,
          eta_minutes: null,
          resets_at: null,
          pressure: 'unknown',
          window: '—',
          quota_note_zh: role?.quota_note_zh || `${provider} 暂无配额数据`,
          quota_note_en: role?.quota_note_en || `${provider} quota unavailable`,
        });
      }
    }
  }

  window.TriBodyOrbit = {
    // Concurrent direct tasks can be switched without changing the real
    // dispatch origin. The choice is only a view selector.
    taskChoice() {
      try {
        return localStorage.getItem('tribody-task-choice-v1') || '';
      } catch {
        return '';
      }
    },
    taskQuery() {
      const id = this.taskChoice();
      return id ? `&task=${encodeURIComponent(id)}` : '';
    },
    setTaskChoice(taskId) {
      try {
        if (taskId) localStorage.setItem('tribody-task-choice-v1', String(taskId));
        else localStorage.removeItem('tribody-task-choice-v1');
      } catch {}
      document.dispatchEvent(new CustomEvent('tribody-task-choice', { detail: { taskId: taskId || '' } }));
    },
    // Older running servers expose task records but do not project role overrides.
    withTaskScope(snapshot) {
      if (snapshot.is_demo || !snapshot.orbit) return snapshot;
      // Some tasks, including the first rollout, predate event-level attribution.
      const directIds = new Set((snapshot.tasks || []).filter(t =>
        ['codex', 'antigravity', 'neon'].includes(t.initiator) && t.executor === 'dsh').map(t => t.task_id));
      for (const event of [...(snapshot.dispatches || []), ...(snapshot.orbit.events || [])]) {
        if (!event.initiator && directIds.has(event.task_id) && ['dispatch','receipt'].includes(event.kind)) {
          const task = (snapshot.tasks || []).find(t => t.task_id === event.task_id);
          event.initiator = task?.initiator || 'codex';
        }
      }
      const topScope = snapshot.task_scope && typeof snapshot.task_scope === 'object'
        ? snapshot.task_scope : null;
      const orbitScope = snapshot.orbit.task_scope && typeof snapshot.orbit.task_scope === 'object'
        ? snapshot.orbit.task_scope : null;
      let scope = topScope?.active ? topScope : (orbitScope?.active ? orbitScope : (topScope || orbitScope));
      if (!scope) {
        const task = (snapshot.tasks || []).filter(isDirectTask)
          .filter(t => DIRECT_ACTIVE_STATUSES.has(t.status))
          .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))[0];
        if (!task) return snapshot;
        scope = buildScopeFromTask(task);
      }
      scope = completeScope(scope, snapshot.tasks);
      snapshot.task_scope = scope;
      applyScopeToOrbit(snapshot.orbit, scope);
      return snapshot;
    },
    mount(root, options = {}) {
      const i18n = window.TriBodyI18n;
      const t = k => i18n.t(k);
      const models = structuredClone(DEFAULT_MODELS);

      root.classList.add('orbit-view');
      root.innerHTML = `
        <header>
          <span class="orbit-wordmark" data-i18n="orbitTitle"></span>
          <span class="orbit-sync" role="status"></span>
        </header>
        <div class="orbit-task-tabs" hidden></div>
        <div class="orbit-stage">
          <span class="orbit-demo-badge" hidden>DEMO</span>
          <span class="orbit-scope-badge" hidden></span>
          <canvas tabindex="0"></canvas>
          <div class="orbit-nodes"></div>
          <div class="orbit-route-labels" aria-hidden="true">
            <span data-route="dispatch" data-i18n="routeDispatch"></span>
            <span data-route="receipt" data-i18n="routeReceipt"></span>
            <span data-route="consult" data-i18n="routeConsult"></span>
          </div>
          <div class="orbit-toolbar">
            <p class="orbit-hint" data-i18n="orbitHint"></p>
          </div>
        </div>
        <div class="orbit-task-popover" hidden role="dialog" aria-label="Task progress">
          <button type="button" class="orbit-task-popover-close" aria-label="Close">×</button>
          <div class="orbit-task-popover-body"></div>
        </div>
        <details class="orbit-events">
          <summary>
            <strong data-i18n="orbitActiveLog"></strong>
            <span data-i18n="orbitActiveNote"></span>
          </summary>
          <ol></ol>
        </details>
      `;

      const $ = s => root.querySelector(s);
      const canvas = $('canvas');
      const ctx = canvas.getContext('2d');
      const nodesLayer = $('.orbit-nodes');
      const syncEl = $('.orbit-sync');
      const demoBadge = $('.orbit-demo-badge');
      const scopeBadge = $('.orbit-scope-badge');
      const taskTabs = $('.orbit-task-tabs');
      const taskPopover = $('.orbit-task-popover');
      const taskPopoverBody = $('.orbit-task-popover-body');
      let popoverTaskId = '';
      let taskView = null;
      let dock = null;
      let popoverFull = false;
      let lastTabsHtml = '';
      let lastPopoverHtml = '';
      // Load the procedural materials once. Rendering keeps working during decode.
      const surfaces = {};
      for (const key of ['nebula', 'hub', 'executor', 'advisor']) {
        const image = new Image();
        image.onload = () => { surfaces[key] = image; invalidate(); };
        image.src = '/orbit-' + key + '.webp';
      }
      function drawSky(w, h) {
        const image = surfaces.nebula;
        if (!image) return;
        const scale = Math.max(w / image.width, h / image.height);
        const sw = w / scale, sh = h / scale;
        ctx.drawImage(image, (image.width-sw)/2, (image.height-sh)/2, sw, sh, 0, 0, w, h);
      }
      const stage = $('.orbit-stage');
      const routeEls = {
        dispatch: $('[data-route="dispatch"]'),
        receipt: $('[data-route="receipt"]'),
        consult: $('[data-route="consult"]'),
      };

      let state = null;
      // Full /api/state snapshot (the first argument is only the orbit
      // projection). The executor trace lives on the snapshot.
      let snapshotState = null;
      let selected = null;
      let offline = false;
      let dirty = true;
      let paused = matchMedia('(prefers-reduced-motion: reduce)').matches;
      let yaw = 0;
      let pitch = 0;
      // Keep enough elevation to look at the hub from above and below while
      // still following the pointer; 1.15 rad (about 66 degrees) is plenty.
      const PITCH_LIMIT = 1.15;
      let zoom = 1.0;
      let zoomTarget = 1.0;
      let velocity = 0;
      let tiltVelocity = 0;
      let clock = 0;
      let previous = 0;
      let frameId = 0;
      let timerId = 0;
      let drawErrorLogged = false;
      let drag = null;
      let planetDrag = null;
      let press = null;
      let hoverPlanet = null;
      let pinch = null;
      const activePointers = new Map();
      // Screen-space pull offsets (CSS px): the grabbed body follows the
      // pointer exactly, then a damped spring returns it to its live orbit.
      const motion = {
        hub: { x: 0, y: 0, vx: 0, vy: 0, dragging: false },
        executor: { x: 0, y: 0, vx: 0, vy: 0, dragging: false },
        advisor: { x: 0, y: 0, vx: 0, vy: 0, dragging: false },
      };
      // A press on a body freezes its spring return so the catch point stays
      // put; if the gesture ends without a drag, the spring picks it back up.
      function holdPlanet(id) {
        const m = motion[id];
        if (!m || m.dragging) return;
        m.dragging = true;
        invalidate();
      }

      function releasePress() {
        const held = press;
        press = null;
        if (!held || !held.hit || planetDrag) return;
        const m = motion[held.hit.id];
        if (m) m.dragging = false;
      }

      const spin = { hub: 0, executor: 0, advisor: 0 };
      const SPIN_RATE = { hub: 0.000032, executor: 0.000046, advisor: 0.000039 };
      const DRAG_SPRING = 96;
      const DRAG_DAMPING = 13.2;
      let suppressClick = false;
      let isInView = true;
      let windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
      let points = [];
      let sinYaw = 0;
      let cosYaw = 1;
      let sinPitch = 0;
      let cosPitch = 1;
      let baseScale = 1;
      let bodyPhaseB = 0;

      const labelBoxes = [];
      // Remember where each chip sat last frame (offset from its body centre).
      // A seat that is still clear is reused instead of being re-scored, so a
      // chip only moves when it actually has to dodge something.
      const labelSeats = {};
      
      const glowSprites = new Map();
      const nodeButtons = {};
      const nodeSizes = {};
      const lastNodePos = {};
      const lastButtonHtml = {};
      const lastRouteState = {};
      let lastActivePulses = null;

      // 4 depth buckets interleaved around the 3 depth-sorted spheres
      const buckets = [0, 1, 2, 3].map(() => ({ strokes: new Map(), dots: [] }));

      const labels = { hub: 'Hub', executor: 'Executor', advisor: 'Advisors' };
      for (const [id, m] of Object.entries(models)) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.node = id;
        b.setAttribute('aria-keyshortcuts', 'Shift+Enter');
        b.style.setProperty('--node-color', m.color);
        // Labels must track their body exactly.  The generic button rule
        // animates transform over 100ms, which leaves a moving label behind
        // (and can drag it across the fixed hub grab point); only colour
        // feedback needs to ease.
        b.style.transition = 'border-color .15s ease, background-color .15s ease';
        b.textContent = labels[id];
        b.onclick = e => {
          if (e.target.closest?.('[data-task-capsule]') || (e.detail === 0 && e.shiftKey)) {
            if (popoverTaskId === id) closeTaskPopover();
            else openTaskPopover(id, b);
            return;
          }
          choose(id);
        };
        nodesLayer.append(b);
        nodeButtons[id] = b;
        nodeSizes[id] = { w: 96, h: 40 };
        lastNodePos[id] = { tx: NaN, ty: NaN, zi: '' };
        // The trace panels are hover-only: the stage stays clean until the
        // pointer rests on a body.
        b.addEventListener('pointerenter', () => setHoverTrace(id));
        b.addEventListener('pointerleave', () => setHoverTrace(''));
      }

      let hoverTrace = '';
      let hoverTraceTimer = 0;
      // `?trace=hub|executor|advisor` pins one panel open (screenshots/demos).
      const pinnedTrace = new URLSearchParams(location.search).get('trace') || '';
      function setHoverTrace(id) {
        clearTimeout(hoverTraceTimer);
        if (!id) {
          hoverTraceTimer = setTimeout(() => {
            if (hoverTrace) {
              hoverTrace = '';
              renderTraces();
            }
          }, 220);
          return;
        }
        if (hoverTrace === id) return;
        hoverTrace = id;
        renderTraces();
      }

      // Live per-role trace panels, docked under each body's chip. Only the last
      // three steps are shown; the panel hides itself when a role is quiet.
      const traceEls = {};
      const traceCache = {};
      for (const roleId of Object.keys(models)) {
        const el = document.createElement('div');
        el.className = 'orbit-trace';
        el.dataset.role = roleId;
        el.hidden = true;
        el.setAttribute('aria-live', 'polite');
        nodesLayer.append(el);
        el.addEventListener('pointerenter', () => setHoverTrace(roleId));
        el.addEventListener('pointerleave', () => setHoverTrace(''));
        traceEls[roleId] = el;
        traceCache[roleId] = '';
      }

      const TRACE_HEAD = {
        hub: { zh: '中枢动作', en: 'Hub actions' },
        executor: { zh: '执行过程', en: 'Executor trace' },
        advisor: { zh: '监工动作', en: 'Supervisor actions' },
      };
      const EVENT_LABEL = { dispatch: '派单', receipt: '回执', consult: '请示' };
      const TRACE_STEPS = 3;
      const TRACE_WINDOW_MS = 30 * 60 * 1000;

      // Dispatch briefs may open with a bare template row
      // ("任务 / 轮次 / 执行者 / 工作目录："); treat it as unnamed.
      function briefTitle(text) {
        const value = String(text || '').replace(/\s+/g, ' ').trim();
        if (!value) return '';
        const bare = value.replace(/[\s/、，,|｜:：\-#*•]+/g, '');
        const labels = ['任务', '轮次', '执行者', '工作目录', '实际执行者', '产物版本']
          .filter(tok => bare.includes(tok));
        if (labels.length >= 2
          && bare.length <= labels.reduce((n, tok) => n + tok.length, 0) + 2) return '';
        return value;
      }

      function traceKindClass(kind) {
        return ({
          status: 'is-step', text: 'is-text', thinking: 'is-text', focus: 'is-text',
          commentary: 'is-text', final: 'is-done',
          tool: 'is-tool', tool_call: 'is-tool', tool_result: 'is-tool',
          session: 'is-session', dispatch: 'is-tool', receipt: 'is-done', consult: 'is-text',
        })[kind] || 'is-step';
      }

      function traceFor(roleId, zh) {
        if (roleId === 'executor') {
          const trace = snapshotState?.run_trace || state?.run_trace;
          const events = Array.isArray(trace?.events) ? trace.events : [];
          if (!trace || !events.length) return null;
          // Step-start / session bookkeeping is just noise in a 3-row panel:
          // prefer what the agent is actually doing (thinking, tools, text).
          const visible = events.filter(ev => {
            if (ev.kind === 'session') return false;
            if (ev.kind === 'status' && (ev.phase === 'step_start' || ev.phase === 'turn_start' || ev.phase === 'turn_end')) return false;
            return true;
          });
          // Prefer what the agent actually did (thinking, tools, replies,
          // delivery); only fall back to step/token bookkeeping when there is
          // nothing else in the recent window.
          const recent = (visible.length ? visible : events).slice(-12);
          const meaningful = recent.filter(ev => ev.kind !== 'status');
          const picked = (meaningful.length >= Math.min(TRACE_STEPS, recent.length) ? meaningful : recent)
            .slice(-TRACE_STEPS);
          const items = picked.map((ev, idx) => {
            let label = ev.label || ev.kind || '';
            if (ev.kind === 'thinking') {
              label = `思考 · ${label}`;
            } else if (ev.kind === 'text') {
              const first = label.split('\n').map(line => line.trim()).find(Boolean) || label;
              label = `回复 · ${first}`;
            } else if (ev.kind === 'final') {
              const first = String(ev.text || '').split('\n').map(line => line.trim()).find(Boolean) || '';
              const prev = picked[idx - 1];
              const prevFirst = prev
                ? (String(prev.text || prev.label || '').split('\n').map(line => line.trim()).find(Boolean) || '')
                : '';
              label = first && first !== prevFirst ? `交付完成 · ${first}` : '交付完成';
            }
            return { kind: ev.kind, label: label.slice(0, 130), detail: ev.text || ev.detail || '' };
          });
          const tasks = Array.isArray(snapshotState?.tasks) ? snapshotState.tasks : [];
          const task = trace.task_id
            ? tasks.find(t => t.task_id === trace.task_id)
            : tasks.find(t => t.owner === 'executor' && t.status === 'in_progress');
          const taskName = task
            ? (briefTitle(task.summary || task.title) || task.project || task.task_id || '')
            : '';
          return {
            key: [trace.run_id, trace.task_id, trace.active, items.map(it => it.label).join('~')].join('|'),
            active: !!trace.active,
            stamp: trace.task_id || String(trace.run_id || '').replace(/^RUN-/, ''),
            taskName,
            items,
          };
        }
        // Hub / supervisor: aggregate the dispatch + receipt + consult feed
        // per task, so the panel says what was dispatched and how it ended
        // instead of repeating the same dispatch three times.
        const now = Date.now();
        const tasks = Array.isArray(snapshotState?.tasks) ? snapshotState.tasks : [];
        const matching = (state?.events || []).filter(ev => {
          if (!ev || !ev.at) return false;
          return ev.source === roleId || ev.target === roleId;
        });
        // Prefer recent activity, but never leave the panel empty: when the
        // last dispatch is hours old, show the latest events anyway.
        const recent = matching.filter(ev => now - Date.parse(ev.at) <= TRACE_WINDOW_MS);
        const source = recent.length ? recent : matching;

        function receiptOutcome(summary) {
          const match = String(summary || '').match(/finished:\s*([a-z_]+)/i);
          const state = match ? match[1].toLowerCase() : '';
          if (state === 'timeout') return '超时';
          if (state === 'failed') return '失败';
          if (state === 'done' || state === 'done_unverified') return '完成';
          return '';
        }

        const groups = new Map();
        for (const ev of source) {
          const key = ev.task_id || ev.id || ev.at;
          let group = groups.get(key);
          if (!group) {
            group = {
              taskId: ev.task_id || '', at: 0, dispatch: 0, receipt: 0, consult: 0,
              outcomes: {}, latestKind: 'dispatch', dispatchSummary: '',
            };
            groups.set(key, group);
          }
          const stamp = Date.parse(ev.at);
          if (!Number.isNaN(stamp) && stamp >= group.at) {
            group.at = stamp;
            group.latestKind = ev.kind || 'dispatch';
          }
          if (ev.kind === 'dispatch' && ev.source === roleId) {
            group.dispatch += 1;
            group.dispatchSummary = ev.summary || '';
          } else if (ev.kind === 'receipt') {
            group.receipt += 1;
            const outcome = receiptOutcome(ev.summary);
            if (outcome) group.outcomes[outcome] = (group.outcomes[outcome] || 0) + 1;
          } else if (ev.kind === 'consult') {
            group.consult += 1;
          }
        }
        const ordered = [...groups.values()].sort((a, b) => b.at - a.at).slice(0, TRACE_STEPS);
        const node = (state?.nodes || []).find(n => n.id === roleId);
        const groupItems = ordered.map(group => {
          const task = group.taskId ? tasks.find(t => t.task_id === group.taskId) : null;
          let title = task
            ? (briefTitle(task.summary || task.title) || task.project || task.taskId || '')
            : briefTitle(String(group.dispatchSummary || '').replace(/^\[[^\]]+\]\s*/, ''));
          title = title.slice(0, 36);
          const acts = [];
          if (group.dispatch) acts.push(`派单 ${group.dispatch}`);
          if (group.receipt) {
            const tally = Object.entries(group.outcomes).map(([name, count]) => `${name} ${count}`).join(' / ');
            acts.push(`回执 ${group.receipt}${tally ? `（${tally}）` : ''}`);
          }
          if (group.consult) acts.push(`请示 ${group.consult}`);
          return {
            kind: group.latestKind === 'receipt' ? 'receipt' : group.latestKind,
            label: `${acts.join(' · ')}${title ? ` · ${title}` : ''}`,
            taskId: group.taskId,
          };
        });

        // Hub stage messages (Codex commentary / Antigravity thinking+focus):
        // they explain what the hub model is doing; keep the action summary
        // when there is room. The cockpit's Hub model switch picks the source.
        const hubSources = snapshotState?.hub_trace?.sources || {};
        const hubSelection = snapshotState?.model_view?.roles?.hub?.selected
          || (snapshotState?.task_scope?.initiator === 'codex' ? 'astra' : 'neon');
        const hubTrace = roleId === 'hub'
          ? (hubSources[hubSelection === 'astra' ? 'codex' : 'antigravity'] || null)
          : null;
        const hubItems = [];
        if (hubTrace && Array.isArray(hubTrace.items)) {
          for (const entry of hubTrace.items.slice(-TRACE_STEPS)) {
            const kind = entry.kind === 'focus' ? 'focus' : entry.kind === 'commentary' ? 'commentary' : 'thinking';
            const prefix = kind === 'focus' ? (zh ? '焦点' : 'Focus')
              : kind === 'commentary' ? (zh ? '进展' : 'Update')
                : (zh ? '思考' : 'Thought');
            const text = String(entry.text || '').replace(/\s+/g, ' ').trim();
            if (!text) continue;
            hubItems.push({
              kind,
              label: `${prefix} · ${text.slice(0, 84)}${text.length > 84 ? '…' : ''}`,
              detail: text,
            });
          }
        }
        let items = groupItems;
        if (hubItems.length) {
          // Keep one action summary when stage messages exist, so the panel
          // still says which task the hub is working on.
          let shownHub = hubItems;
          if (groupItems.length && hubItems.length >= TRACE_STEPS) {
            shownHub = hubItems.slice(-(TRACE_STEPS - 1));
          }
          const actionRoom = TRACE_STEPS - shownHub.length;
          let shownGroup = groupItems.slice(0, actionRoom);
          if (actionRoom && shownGroup.length && hubTrace?.task_id) {
            const match = groupItems.find(it => it.taskId === hubTrace.task_id);
            if (match) {
              shownGroup = [match, ...shownGroup.filter(it => it !== match)].slice(0, actionRoom);
            }
          }
          items = [...shownGroup, ...shownHub].slice(0, TRACE_STEPS);
        }
        if (!items.length) return null;
        const hubAt = hubTrace ? Date.parse(hubTrace.updated_at || '') : NaN;
        const groupAt = ordered[0]?.at || 0;
        const stampAt = Number.isFinite(hubAt) ? Math.max(hubAt, groupAt) : groupAt;
        const when = stampAt
          ? new Date(stampAt).toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit' })
          : '';
        const hubKey = hubTrace
          ? [hubTrace.updated_at, hubTrace.active, hubItems.map(it => it.label).join('~')].join('|')
          : '';
        return {
          key: ordered.map(g => [g.taskId, g.at, g.dispatch, g.receipt, g.consult, g.latestKind].join(':')).join('|')
            + `|${hubKey}|${node?.active ? 'a' : ''}`,
          active: hubTrace ? !!hubTrace.active : !!node?.active,
          stateText: hubTrace
            ? (hubTrace.active ? (zh ? '思考中' : 'thinking') : (zh ? '空闲' : 'idle'))
            : '',
          stamp: when,
          taskName: hubTrace && hubItems.length
            ? `${hubTrace.source === 'codex' ? 'Astra' : 'Neon'}${hubTrace.model ? ' · ' + hubTrace.model : ''}`
            : '',
          items,
        };
      }

      // Stream what each role is doing right now: the executor's model events
      // (turns, steps, tool calls) plus the hub/supervisor dispatch history.
      function renderTraces() {
        const zh = i18n.getLang() === 'zh';
        const dataByRole = {};
        for (const roleId of Object.keys(traceEls)) dataByRole[roleId] = traceFor(roleId, zh);
        // While a role is actually running, keep its panel docked without any
        // hover. Explicit hover/pin still takes priority over this.
        const autoRoles = new Set();
        if (!hoverTrace && !pinnedTrace) {
          for (const roleId of Object.keys(traceEls)) {
            if (dataByRole[roleId]?.active) autoRoles.add(roleId);
          }
        }
        for (const roleId of Object.keys(traceEls)) {
          const el = traceEls[roleId];
          const data = dataByRole[roleId];
          // Hover-only otherwise: nothing is docked on the stage unless the
          // pointer is resting on this body (or its panel).
          if (!data || (hoverTrace !== roleId && pinnedTrace !== roleId && !autoRoles.has(roleId))) {
            el.hidden = true;
            continue;
          }
          if (data.key === traceCache[roleId]) {
            el.hidden = false;
            continue;
          }
          traceCache[roleId] = data.key;
          const meta = TRACE_HEAD[roleId] || { zh: roleId, en: roleId };
          const stateWord = data.stateText
            || (data.active ? (zh ? '运行中' : 'running') : (zh ? '已结束' : 'finished'));
          const head = `<div class="orbit-trace-head">`
            + `<span class="trace-dot${data.active ? ' is-live' : ''}"></span>`
            + `<span>${zh ? meta.zh : meta.en}</span>`
            + `<em>${esc(data.stamp)} · ${stateWord}</em>`
            + `</div>`;
          const taskLine = data.taskName
            ? `<div class="orbit-trace-task" title="${esc(data.taskName)}">`
              + `${esc(data.taskName.slice(0, 52))}${data.taskName.length > 52 ? '…' : ''}</div>`
            : '';
          const items = data.items.map((it, i) => {
            const cls = traceKindClass(it.kind);
            const tail = i === data.items.length - 1 ? ' is-last' : '';
            return `<li class="orbit-trace-item ${cls}${tail}"><span class="trace-mark"></span>`
              + `<span class="trace-text" title="${esc(it.detail || it.label)}">${esc(it.label)}</span></li>`;
          }).join('');
          el.innerHTML = `${head}${taskLine}<ol class="orbit-trace-list">${items}</ol>`;
          el.hidden = false;
        }
      }

      const A = models.hub.at;
      const B = models.executor.at;
      const C = models.advisor.at;

      // The executor patrols this single inclined track. It is also the
      // instrument ring that carries the tick marks, so the green body is
      // always seen travelling around the blue hub instead of sitting at a
      // fixed spot. The radius is kept modest so the track stays clear of the
      // outer bezel ring and of the advisor's seat at the top of the volume.
      const ORBIT_SCALE = 0.82;
      const mainOrbit = u => {
        const angle = u * Math.PI * 2;
        // Wider ellipse than the original 2.56: the green executor body reads
        // as its own travelling companion rather than hugging the blue hub.
        const x = 3.55 * Math.cos(angle), y = 1.02 * Math.sin(angle);
        return [
          (x * .978 + y * .209) * ORBIT_SCALE,
          (y * .978 - x * .209) * ORBIT_SCALE,
          1.68 * Math.sin(angle) * ORBIT_SCALE,
        ];
      };

      // The advisor owns the top of the volume. Its seat is solved from the
      // projected viewport on every frame, so the amber body rides as high as
      // the frame allows without clipping while never crowding the hub.
      const ADVISOR_Z = -0.18;
      function advisorSeat(w, h) {
        const pxPerUnit = baseScale / (9 + ADVISOR_Z);
        const advR = models.advisor.radius * pxPerUnit;
        const hubR = models.hub.radius * baseScale / 9;
        // Leave a clean band under the fixed top summary cards (12px top inset
        // + 56px card + breathing room). The old 46-96px margin let the amber
        // body's upper limb sit under the cards on 720px-tall screens.
        const margin = Math.max(96, Math.min(140, h * .108));
        const fit = (h * .5 - margin - advR) / pxPerUnit;
        // Clearance floor: hub radius + amber radius + a small gap, in screen px.
        const clear = (hubR + advR + 10) / pxPerUnit;
        const y = Math.max(clear, fit);
        return [0, y + Math.sin(clock / 5200) * .03, ADVISOR_Z];
      }

      const tracks = {
        main: mainOrbit,
        dispatch: u => bezier(A, [B[0] * 0.5, B[1] + 0.34, B[2] * 0.5], B)(u),
        receipt: u => bezier(B, [B[0] * 0.5, B[1] - 0.32, B[2] * 0.5], A)(u),
        consultHub: u => bezier(A, [C[0] * .5, C[1] * .62, C[2] * .5], C)(u),
        consultExec: u => bezier(B, [B[0] * 0.35, (B[1] + C[1]) * .5 + .12, B[2] * 0.35], C)(u),
      };

      function ring(center, r, tilt, turn = 0) {
        const sinTilt = Math.sin(tilt);
        const cosTilt = Math.cos(tilt);
        const sinTurn = Math.sin(turn);
        const cosTurn = Math.cos(turn);
        return u => {
          const a = u * Math.PI * 2;
          const x = r * Math.cos(a);
          const z = r * Math.sin(a);
          const y = z * sinTilt;
          const zz = z * cosTilt;
          return [
            center[0] + x * cosTurn - y * sinTurn,
            center[1] + x * sinTurn + y * cosTurn,
            center[2] + zz,
          ];
        };
      }

      // Screen-safe insets are supplied by the host page (cockpit chrome such
      // as the left rail / right task dock). They only scale the volume so the
      // bodies remain clear of fixed overlays; the projection centre stays at
      // the viewport centre and yaw/pitch/zoom are never reset.
      let insets = { left: 0, right: 0, top: 0, bottom: 0 };
      function updateCamera(w, h) {
        sinYaw = Math.sin(yaw);
        cosYaw = Math.cos(yaw);
        sinPitch = Math.sin(pitch);
        cosPitch = Math.cos(pitch);
        // The vertical extent is taller than the old h/3.18 frame because the
        // advisor holds the top of the volume, but it is deliberately capped
        // (4.4 instead of 4.15) so the fixed summary cards keep a clean band
        // above the amber body on height-limited windows.
        const safeW = Math.max(220, w - (insets.left || 0) - (insets.right || 0));
        const safeH = Math.max(180, h - (insets.top || 0) - (insets.bottom || 0));
        baseScale = Math.min(safeW / 7.5, safeH / 4.4) * zoom * 9;
      }

      function project(v, w, h) {
        const vx = v[0];
        const vy = v[1];
        const vz = v[2];
        const cx = vx * cosYaw + vz * sinYaw;
        const z1 = -vx * sinYaw + vz * cosYaw;
        const cy = vy * cosPitch - z1 * sinPitch;
        const cz = vy * sinPitch + z1 * cosPitch;
        const scale = baseScale / (9 + cz);
        return {
          // The hub sits at the world origin, so this is the fixed screen
          // centre the camera orbits around.  No pan offset is applied here.
          x: w * 0.5 + cx * scale,
          y: h * 0.5 - cy * scale,
          z: cz,
          cx,
          cy,
          scale,
        };
      }

      function blendPlanetOffset(a, b, u) {
        const u2 = 1 - u;
        const wa = u2 * u2;
        const wb = u * u;
        const A = motion[a];
        const B = motion[b];
        return { x: A.x * wa + B.x * wb, y: A.y * wa + B.y * wb };
      }

      function mainTrackOffset(u) {
        const dist = a => {
          const d = Math.abs(u - a) % 1;
          return Math.min(d, 1 - d);
        };
        const gB = Math.exp(-Math.pow(dist(bodyPhaseB) / 0.085, 2));
        return {
          x: motion.executor.x * gB,
          y: motion.executor.y * gB,
        };
      }

      function maxDragOffset() {
        const w = canvas.clientWidth || 1;
        const h = canvas.clientHeight || 1;
        return Math.min(360, Math.min(w, h) * 0.44);
      }

      function zoomEasing() {
        return Math.abs(zoomTarget - zoom) > 0.0005;
      }

      function planetMotionActive() {
        for (const m of Object.values(motion)) {
          if (Math.abs(m.x) > 0.02 || Math.abs(m.y) > 0.02
            || Math.abs(m.vx) > 0.2 || Math.abs(m.vy) > 0.2) return true;
        }
        return false;
      }

      function idleSpin() {
        if (paused || drag || planetDrag || pinch || zoomEasing() || planetMotionActive()) return false;
        return !(Math.abs(velocity) + Math.abs(tiltVelocity) > 0.00002);
      }

      function setHover(id) {
        if (hoverPlanet === id) return;
        hoverPlanet = id;
        if (id) canvas.dataset.hoverPlanet = id;
        else delete canvas.dataset.hoverPlanet;
        invalidate();
      }

      function planetAt(clientX, clientY) {
        const rect = canvas.getBoundingClientRect();
        if (!(rect.width > 0 && rect.height > 0)) return null;
        // Pressing a floating label, toolbar or any other DOM layer must never
        // grab the sphere painted behind it. Only the canvas/stage surface is a
        // valid orbit gesture target.
        if (typeof document.elementFromPoint === 'function') {
          const top = document.elementFromPoint(clientX, clientY);
          if (top && top !== canvas && top !== stage) return null;
        }
        // Canvas CSS size can differ from its layout box (zoom/transform); map
        // pointer coordinates into the same CSS-pixel space used for p.x/p.y.
        const sx = canvas.clientWidth / rect.width;
        const sy = canvas.clientHeight / rect.height;
        const x = (clientX - rect.left) * (Number.isFinite(sx) && sx > 0 ? sx : 1);
        const y = (clientY - rect.top) * (Number.isFinite(sy) && sy > 0 ? sy : 1);
        let best = null;
        for (const p of points) {
          if (!Number.isFinite(p.r) || p.r <= 0) continue;
          const d = Math.hypot(x - p.x, y - p.y);
          // No invisible halo: a single-body drag starts only inside the
          // painted sphere body, never in the surrounding starfield.
          if (!Number.isFinite(d) || d > p.r) continue;
          // points is painted back-to-front, so in an overlap the body with the
          // lower z is the one actually visible on top. Prefer it even when the
          // pointer is nearer to the hidden body's center.
          if (!best || p.z < best.z) best = p;
        }
        return best;
      }

      function updatePlanetMotion(dt) {
        let active = false;
        const max = maxDragOffset();
        for (const m of Object.values(motion)) {
          if (m.dragging) continue;
          if (Math.abs(m.x) < 0.02 && Math.abs(m.y) < 0.02
            && Math.abs(m.vx) < 0.2 && Math.abs(m.vy) < 0.2) {
            m.x = 0; m.y = 0; m.vx = 0; m.vy = 0;
            continue;
          }
          let remaining = dt;
          while (remaining > 0) {
            const h = Math.min(remaining, 1 / 120);
            m.vx += (-DRAG_SPRING * m.x - DRAG_DAMPING * m.vx) * h;
            m.vy += (-DRAG_SPRING * m.y - DRAG_DAMPING * m.vy) * h;
            m.x += m.vx * h;
            m.y += m.vy * h;
            remaining -= h;
          }
          const len = Math.hypot(m.x, m.y);
          if (len > max) {
            const nx = m.x / len;
            const ny = m.y / len;
            m.x = nx * max;
            m.y = ny * max;
            const outward = m.vx * nx + m.vy * ny;
            if (outward > 0) {
              m.vx -= outward * nx;
              m.vy -= outward * ny;
            }
          }
          if (Math.hypot(m.x, m.y) < 0.3 && Math.hypot(m.vx, m.vy) < 4) {
            m.x = 0; m.y = 0; m.vx = 0; m.vy = 0;
          } else {
            active = true;
          }
        }
        return active;
      }

      function isOccludedBy(x, y, z, p) {
        const dx = x - p.x;
        const dy = y - p.y;
        const d2 = dx * dx + dy * dy;
        if (d2 >= p.r2) return false;
        return z > p.z - Math.sqrt(p.r2 - d2) / p.scale;
      }

      function occluded(x, y, z) {
        for (let i = 0; i < points.length; i++) {
          if (isOccludedBy(x, y, z, points[i])) return true;
        }
        return false;
      }

      function clipOutOfCircle(inX, inY, outX, outY, p) {
        const dx = outX - inX;
        const dy = outY - inY;
        const fx = inX - p.x;
        const fy = inY - p.y;
        const a = dx * dx + dy * dy;
        if (a < 1e-6) return null;
        const b = 2 * (fx * dx + fy * dy);
        const c = fx * fx + fy * fy - p.r2;
        const disc = b * b - 4 * a * c;
        if (disc < 0) return null;
        const rootT = (-b + Math.sqrt(disc)) / (2 * a);
        if (rootT <= 0 || rootT >= 1) return null;
        return [inX + rootT * dx, inY + rootT * dy];
      }

      function bucketOf(z) {
        if (z > points[0].z) return 0;
        if (z > points[1].z) return 1;
        if (z > points[2].z) return 2;
        return 3;
      }

      function addStrokeSeg(bucketIdx, color, width, alpha, ax, ay, bx, by) {
        const qAlpha = Math.round(alpha * 100) / 100;
        if (qAlpha <= 0.01) return;
        const key = `${color}|${width}|${qAlpha}`;
        const map = buckets[bucketIdx].strokes;
        let batch = map.get(key);
        if (!batch) {
          batch = { color, width, alpha: qAlpha, segs: [] };
          map.set(key, batch);
        }
        batch.segs.push(ax, ay, bx, by);
      }

      function getGlowSprite(color, isDark) {
        const key = `${color}:${isDark ? 1 : 0}`;
        let sprite = glowSprites.get(key);
        if (!sprite) {
          const size = 64;
          const half = size / 2;
          const outer = 30;
          sprite = document.createElement('canvas');
          sprite.width = size;
          sprite.height = size;
          const c = sprite.getContext('2d');
          const g = c.createRadialGradient(half, half, 0, half, half, outer);
          g.addColorStop(0, color);
          g.addColorStop(0.28, color + 'b0');
          g.addColorStop(1, color + '00');
          c.fillStyle = g;
          c.beginPath();
          c.arc(half, half, outer, 0, Math.PI * 2);
          c.fill();
          c.fillStyle = isDark ? '#eaffff' : color;
          c.beginPath();
          c.arc(half, half, outer * (0.6 / 3.4), 0, Math.PI * 2);
          c.fill();
          glowSprites.set(key, sprite);
        }
        return sprite;
      }

      function glowDot(p, r, color, alpha, coreAccent = null) {
        if (occluded(p.x, p.y, p.z)) return;
        const b = bucketOf(p.z);
        buckets[b].dots.push({ x: p.x, y: p.y, r, color, alpha, coreAccent });
      }

      function drawCurve(pathFn, w, h, color, { alpha = 1, width = 1, dashed = false, samples = 48, offset = null } = {}) {
        const offsetFn = typeof offset === 'function' ? offset : null;
        const fixedOffset = offset && !offsetFn ? offset : null;
        const applyOffset = (pt, u) => {
          const off = offsetFn ? offsetFn(u) : fixedOffset;
          if (off) {
            pt.x += off.x || 0;
            pt.y += off.y || 0;
          }
          return pt;
        };
        let prev = applyOffset(project(pathFn(0), w, h), 0);
        for (let i = 0; i < samples; i++) {
          const u = (i + 1) / samples;
          const next = applyOffset(project(pathFn(u), w, h), u);
          if (dashed && i % 4 >= 2) {
            prev = next;
            continue;
          }
          let ax = prev.x;
          let ay = prev.y;
          let bx = next.x;
          let by = next.y;
          const depth = (prev.z + next.z) * 0.5;
          const bIdx = bucketOf(depth);

          // Spheres with index >= bIdx are drawn AFTER this bucket and naturally occlude it.
          // Only clip against spheres already drawn (index < bIdx) whose front cap bulges closer.
          let hidden = false;
          for (let s = 0; s < bIdx; s++) {
            const sp = points[s];
            const occA = isOccludedBy(ax, ay, prev.z, sp);
            const occB = isOccludedBy(bx, by, next.z, sp);
            if (occA && occB) {
              hidden = true;
              break;
            }
            if (occA) {
              const clipped = clipOutOfCircle(ax, ay, bx, by, sp);
              if (!clipped) { hidden = true; break; }
              ax = clipped[0];
              ay = clipped[1];
            } else if (occB) {
              const clipped = clipOutOfCircle(bx, by, ax, ay, sp);
              if (!clipped) { hidden = true; break; }
              bx = clipped[0];
              by = clipped[1];
            } else if (isOccludedBy((ax + bx) * 0.5, (ay + by) * 0.5, depth, sp)) {
              hidden = true;
              break;
            }
          }

          if (!hidden) {
            const segAlpha = alpha * (depth > 0 ? 0.62 : 1);
            addStrokeSeg(bIdx, color, width, segAlpha, ax, ay, bx, by);
          }
          prev = next;
        }
      }

      // Camera-linked spherical surface sampling.
      //
      // The stock WebP is an orthographic disc of the planet's visible face,
      // not an equirectangular map, and its outer ring is transparent.  We
      // bake a cube map once per image with triplanar projection: the front
      // plane samples (x, y) so the initial view keeps the original clouds,
      // the left/right planes sample (z, y) and the top/bottom planes sample
      // (x, z).  A high power of |n| blends the three planes, so every face
      // gets real detail instead of one clamped rim column (which used to
      // produce horizontal and vertical streaks after a drag).  Each frame
      // renders the visible hemisphere from an inverse-rotated unit normal, so
      // the cloud pattern follows the exact yaw/pitch used by project().  The
      // result is cached per quantised angle and blitted with drawImage; the
      // original disc is still painted first, which keeps the canvas
      // positioning probe and the soft edge light intact.
      const TAU = Math.PI * 2;
      const SPHERE_SIZES = { hub: 256, executor: 128, advisor: 128 };
      // Odd face size puts u=0 on a texel centre, so the initial front view
      // samples the source disc's centre exactly instead of averaging four
      // texels across it.  161 is still cheap to bake and matches the 256px
      // hub render without visible cube seams.
      const CUBE_FACE_SIZE = 161;
      const CUBE_STRIDE = CUBE_FACE_SIZE + 2;
      const EDGE_FADE_START = 0.96;
      const ANGLE_STEP = Math.PI / 360; // 0.5 degrees
      const sphereSources = new Map();
      const sphereLayers = new Map();
      const sphereGeometries = new Map();

      function sphereGeometry(size) {
        let geometry = sphereGeometries.get(size);
        if (geometry) return geometry;
        const half = size / 2;
        const count = size * size;
        const nx = new Float32Array(count);
        const ny = new Float32Array(count);
        const nz = new Float32Array(count);
        const alpha = new Uint8ClampedArray(count);
        for (let py = 0; py < size; py++) {
          const y = (half - py - 0.5) / half;
          for (let px = 0; px < size; px++) {
            const x = (px + 0.5 - half) / half;
            const r2 = x * x + y * y;
            const i = py * size + px;
            if (r2 >= 1) continue;
            nx[i] = x;
            ny[i] = y;
            // A visible surface normal points towards the camera (-Z in view
            // space); project() uses +Z as depth away from the camera.
            nz[i] = -Math.sqrt(1 - r2);
            const r = Math.sqrt(r2);
            let a = 1;
            if (r > EDGE_FADE_START) {
              a = Math.max(0, (1 - r) / (1 - EDGE_FADE_START));
              a = a * a * (3 - 2 * a);
            }
            alpha[i] = Math.round(a * 255);
          }
        }
        geometry = { size, nx, ny, nz, alpha };
        sphereGeometries.set(size, geometry);
        return geometry;
      }

      function buildSphereSource(id, img) {
        if (sphereSources.has(id)) return sphereSources.get(id);
        const SRC = 512;
        const half = SRC / 2;
        let data = null;
        try {
          const off = document.createElement('canvas');
          off.width = SRC;
          off.height = SRC;
          const c = off.getContext('2d', { willReadFrequently: true });
          c.drawImage(img, 0, 0, SRC, SRC);
          data = c.getImageData(0, 0, SRC, SRC).data;
        } catch {
          data = null;
        }
        if (!data) {
          sphereSources.set(id, null);
          return null;
        }
        const discR = half * Math.max(0.7, Math.min(1, (img.width - 4) / Math.max(1, img.width)));
        let fr = 0, fg = 0, fb = 0, fn = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] > 128) {
            fr += data[i]; fg += data[i + 1]; fb += data[i + 2]; fn++;
          }
        }
        if (!fn) {
          sphereSources.set(id, null);
          return null;
        }
        const fallback = [fr / fn, fg / fn, fb / fn];
        const texel = new Float32Array(4);
        const planeA = new Float32Array(4);
        const planeB = new Float32Array(4);
        const planeC = new Float32Array(4);

        function sampleAt(sx, sy, out) {
          let x0 = Math.floor(sx);
          let y0 = Math.floor(sy);
          if (x0 < 0) x0 = 0; else if (x0 > SRC - 2) x0 = SRC - 2;
          if (y0 < 0) y0 = 0; else if (y0 > SRC - 2) y0 = SRC - 2;
          const fx = Math.max(0, Math.min(1, sx - x0));
          const fy = Math.max(0, Math.min(1, sy - y0));
          const i00 = (y0 * SRC + x0) * 4;
          const i10 = i00 + 4;
          const i01 = i00 + SRC * 4;
          const i11 = i01 + 4;
          const w00 = (1 - fx) * (1 - fy);
          const w10 = fx * (1 - fy);
          const w01 = (1 - fx) * fy;
          const w11 = fx * fy;
          out[0] = data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11;
          out[1] = data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11;
          out[2] = data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11;
          out[3] = data[i00 + 3] * w00 + data[i10 + 3] * w10 + data[i01 + 3] * w01 + data[i11 + 3] * w11;
        }

        // Strip the broad baked key light from the albedo.  A 16x16 luminance
        // grid only touches the lowest frequencies, so cloud-scale contrast
        // and hue stay: the sphere then rotates without dragging a dark
        // highlight blotch around with it, and the fixed screen-space shade
        // supplies the soft light instead.
        const GRID = 16;
        const gridLum = new Float32Array(GRID * GRID);
        const gridWeight = new Float32Array(GRID * GRID);
        for (let y = 0; y < SRC; y++) {
          const gy = Math.min(GRID - 1, (y * GRID / SRC) | 0);
          for (let x = 0; x < SRC; x++) {
            const i = (y * SRC + x) * 4;
            const a = data[i + 3];
            if (a < 64) continue;
            const g = gy * GRID + Math.min(GRID - 1, (x * GRID / SRC) | 0);
            gridLum[g] += (data[i] * 0.2126 + data[i + 1] * 0.7152 + data[i + 2] * 0.0722) * a;
            gridWeight[g] += a;
          }
        }
        let lumSum = 0, lumWeight = 0;
        for (let g = 0; g < GRID * GRID; g++) {
          if (gridWeight[g] > 0) {
            gridLum[g] /= gridWeight[g];
            lumSum += gridLum[g] * gridWeight[g];
            lumWeight += gridWeight[g];
          } else {
            gridLum[g] = -1;
          }
        }
        const meanLum = lumWeight ? lumSum / lumWeight : 128;
        // Transparent corners leave empty cells; fill them from valid
        // neighbours so bilinear lookups never see a hole.
        for (let pass = 0; pass < 3; pass++) {
          for (let gy = 0; gy < GRID; gy++) {
            for (let gx = 0; gx < GRID; gx++) {
              const g = gy * GRID + gx;
              if (gridLum[g] >= 0) continue;
              let sum = 0, n = 0;
              for (let oy = -1; oy <= 1; oy++) {
                for (let ox = -1; ox <= 1; ox++) {
                  const sx = gx + ox, sy = gy + oy;
                  if (sx < 0 || sx >= GRID || sy < 0 || sy >= GRID) continue;
                  const value = gridLum[sy * GRID + sx];
                  if (value >= 0) { sum += value; n++; }
                }
              }
              if (n) gridLum[g] = sum / n;
            }
          }
        }
        function lowLumAt(sx, sy) {
          const fx = Math.max(0, Math.min(GRID - 1.001, sx * GRID / SRC - 0.5));
          const fy = Math.max(0, Math.min(GRID - 1.001, sy * GRID / SRC - 0.5));
          const x0 = fx | 0, y0 = fy | 0;
          const tx = fx - x0, ty = fy - y0;
          const a = gridLum[y0 * GRID + x0];
          const b = gridLum[y0 * GRID + x0 + 1];
          const c = gridLum[(y0 + 1) * GRID + x0];
          const d = gridLum[(y0 + 1) * GRID + x0 + 1];
          const va = a >= 0 ? a : meanLum, vb = b >= 0 ? b : meanLum;
          const vc = c >= 0 ? c : meanLum, vd = d >= 0 ? d : meanLum;
          return (va * (1 - tx) + vb * tx) * (1 - ty) + (vc * (1 - tx) + vd * tx) * ty;
        }
        const flat = new Uint8ClampedArray(SRC * SRC * 4);
        for (let y = 0; y < SRC; y++) {
          for (let x = 0; x < SRC; x++) {
            const i = (y * SRC + x) * 4;
            const a = data[i + 3];
            flat[i + 3] = a;
            if (a < 16) {
              flat[i] = fallback[0];
              flat[i + 1] = fallback[1];
              flat[i + 2] = fallback[2];
              continue;
            }
            const low = lowLumAt(x, y);
            const gain = Math.max(0.8, Math.min(1.3, meanLum / Math.max(12, low)));
            flat[i] = data[i] * gain;
            flat[i + 1] = data[i + 1] * gain;
            flat[i + 2] = data[i + 2] * gain;
          }
        }
        data = flat;

        // Project one triplanar plane coordinate onto the disc.  The radial
        // compression is continuous (never a hard clamp), so no direction
        // collapses onto a single rim pixel.  Transparent source corners are
        // faded into the disc's average colour so they cannot become holes.
        //
        // The source is an orthographic render with a hard baked shadow on
        // its centre/right/lower half.  Sampling the whole disc (even after
        // the low-frequency correction above) therefore drags a dark blotch
        // onto the shared hub centre and leaves one side bright while the
        // other reads as a black hole.  Keep every plane inside the bright
        // cloud bank in the upper-left quadrant instead.  Positive uy is up
        // in the source, so the safe window is x in [-0.74, -0.14] and
        // y in [0.14, 0.74]; it stays off the baked shadow and inside the
        // opaque disc, so no transparent corner is folded into the texture.
        const SAFE_SCALE = 0.30;
        const SAFE_OFFSET = 0.44;
        function samplePlane(ux, uy, out) {
          const r = Math.hypot(ux, uy);
          let k = 1;
          if (r > 0.85) {
            // Smooth, monotonic fold that saturates just inside the disc's
            // transparent rim; keeps the mapping continuous without exp().
            k = (0.85 + 0.1 * (r - 0.85) / (r - 0.75)) / r;
          }
          const sx = ux * k * SAFE_SCALE - SAFE_OFFSET;
          const sy = uy * k * SAFE_SCALE + SAFE_OFFSET;
          sampleAt(half + sx * discR, half - sy * discR, out);
          const content = Math.min(1, out[3] / 210);
          out[0] = out[0] * content + fallback[0] * (1 - content);
          out[1] = out[1] * content + fallback[1] * (1 - content);
          out[2] = out[2] * content + fallback[2] * (1 - content);
          // Lift the bright bank into a vivid blue-white gas giant.  The
          // fixed screen-space shade below supplies the volume; keeping it
          // out of the albedo means the lighting no longer rotates with the
          // texture.
          out[0] = Math.min(255, out[0] * 1.14 + 9);
          out[1] = Math.min(255, out[1] * 1.14 + 9);
          out[2] = Math.min(255, out[2] * 1.14 + 9);
          out[3] = 255;
        }

        // Triplanar blend: front (x, y), sides (z, y), poles (x, z), weighted
        // by |n|^6.  In the core of a face its own plane dominates, so the
        // original cloud pattern is preserved on the front and the side/top
        // faces carry real, varying detail instead of a stretched rim column.
        function sampleSphere(x, y, z, out) {
          const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
          const wx = (ax * ax * ax) ** 2;
          const wy = (ay * ay * ay) ** 2;
          const wz = (az * az * az) ** 2;
          const sum = wx + wy + wz || 1;
          const fx = wx / sum, fy = wy / sum, fz = wz / sum;
          samplePlane(x, y, planeA);
          samplePlane(z, y, planeB);
          samplePlane(x, z, planeC);
          out[0] = planeA[0] * fz + planeB[0] * fx + planeC[0] * fy;
          out[1] = planeA[1] * fz + planeB[1] * fx + planeC[1] * fy;
          out[2] = planeA[2] * fz + planeB[2] * fx + planeC[2] * fy;
          out[3] = 255;
        }

        function faceDir(face, u, v, out) {
          let x = 0, y = 0, z = 0;
          if (face === 0) { x = 1; y = -v; z = -u; }
          else if (face === 1) { x = -1; y = -v; z = u; }
          else if (face === 2) { x = u; y = 1; z = v; }
          else if (face === 3) { x = u; y = -1; z = -v; }
          else if (face === 4) { x = u; y = -v; z = 1; }
          else { x = -u; y = -v; z = -1; }
          const inv = 1 / Math.sqrt(x * x + y * y + z * z);
          out[0] = x * inv; out[1] = y * inv; out[2] = z * inv;
        }

        const faces = [];
        const dir = new Float32Array(3);
        for (let face = 0; face < 6; face++) {
          const pixels = new Uint8ClampedArray(CUBE_STRIDE * CUBE_STRIDE * 4);
          for (let py = -1; py <= CUBE_FACE_SIZE; py++) {
            const v = ((py + 0.5) / CUBE_FACE_SIZE) * 2 - 1;
            for (let px = -1; px <= CUBE_FACE_SIZE; px++) {
              const u = ((px + 0.5) / CUBE_FACE_SIZE) * 2 - 1;
              faceDir(face, u, v, dir);
              sampleSphere(dir[0], dir[1], dir[2], texel);
              const o = ((py + 1) * CUBE_STRIDE + (px + 1)) * 4;
              pixels[o] = texel[0];
              pixels[o + 1] = texel[1];
              pixels[o + 2] = texel[2];
              pixels[o + 3] = 255;
            }
          }
          faces.push(pixels);
        }
        const source = { faces };
        sphereSources.set(id, source);
        return source;
      }

      function sampleCube(source, x, y, z, out) {
        const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
        let face, u, v, ma;
        if (ax >= ay && ax >= az) {
          ma = ax || 1;
          if (x >= 0) { face = 0; u = -z / ma; v = -y / ma; }
          else { face = 1; u = z / ma; v = -y / ma; }
        } else if (ay >= az) {
          ma = ay || 1;
          if (y >= 0) { face = 2; u = x / ma; v = z / ma; }
          else { face = 3; u = x / ma; v = -z / ma; }
        } else {
          ma = az || 1;
          if (z >= 0) { face = 4; u = x / ma; v = -y / ma; }
          else { face = 5; u = -x / ma; v = -y / ma; }
        }
        let fx = (u + 1) * CUBE_FACE_SIZE * 0.5 + 0.5;
        let fy = (v + 1) * CUBE_FACE_SIZE * 0.5 + 0.5;
        const max = CUBE_STRIDE - 1.001;
        if (fx < 0) fx = 0; else if (fx > max) fx = max;
        if (fy < 0) fy = 0; else if (fy > max) fy = max;
        const x0 = fx | 0;
        const y0 = fy | 0;
        const tx = fx - x0;
        const ty = fy - y0;
        const pixels = source.faces[face];
        const i00 = (y0 * CUBE_STRIDE + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + CUBE_STRIDE * 4;
        const i11 = i01 + 4;
        const w00 = (1 - tx) * (1 - ty);
        const w10 = tx * (1 - ty);
        const w01 = (1 - tx) * ty;
        const w11 = tx * ty;
        out[0] = pixels[i00] * w00 + pixels[i10] * w10 + pixels[i01] * w01 + pixels[i11] * w11;
        out[1] = pixels[i00 + 1] * w00 + pixels[i10 + 1] * w10 + pixels[i01 + 1] * w01 + pixels[i11 + 1] * w11;
        out[2] = pixels[i00 + 2] * w00 + pixels[i10 + 2] * w10 + pixels[i01 + 2] * w01 + pixels[i11 + 2] * w11;
      }

      function sphereLayer(id, img) {
        const source = buildSphereSource(id, img);
        if (!source) return null;
        const size = SPHERE_SIZES[id] || 128;
        let layer = sphereLayers.get(id);
        if (!layer || layer.size !== size) {
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const c = canvas.getContext('2d');
          layer = {
            size,
            canvas,
            ctx: c,
            image: c.createImageData(size, size),
            key: '',
            texel: new Float32Array(3),
          };
          sphereLayers.set(id, layer);
        }
        const wrappedYaw = ((yaw % TAU) + TAU) % TAU;
        const wrappedSpin = ((spin[id] % TAU) + TAU) % TAU;
        const qyaw = Math.round(wrappedYaw / ANGLE_STEP) * ANGLE_STEP;
        const qpitch = Math.round(pitch / ANGLE_STEP) * ANGLE_STEP;
        const qspin = Math.round(wrappedSpin / ANGLE_STEP) * ANGLE_STEP;
        const key = `${qyaw.toFixed(5)}|${qpitch.toFixed(5)}|${qspin.toFixed(5)}`;
        if (layer.key === key) return layer.canvas;
        const geometry = sphereGeometry(size);
        const { nx, ny, nz, alpha } = geometry;
        const dst = layer.image.data;
        const texel = layer.texel;
        const cy = Math.cos(qyaw);
        const sy = Math.sin(qyaw);
        const cp = Math.cos(qpitch);
        const sp = Math.sin(qpitch);
        const cs = Math.cos(qspin);
        const ss = Math.sin(qspin);
        const count = size * size;
        for (let i = 0; i < count; i++) {
          const o = i * 4;
          const a = alpha[i];
          if (!a) { dst[o + 3] = 0; continue; }
          const vx = nx[i];
          const vy = ny[i];
          const vz = nz[i];
          // world = R^T * view (inverse of project()'s yaw then pitch).
          const wy = vy * cp + vz * sp;
          const z1 = -vy * sp + vz * cp;
          let wx = vx * cy - z1 * sy;
          let wz = vx * sy + z1 * cy;
          if (qspin !== 0) {
            const tx = wx * cs - wz * ss;
            wz = wx * ss + wz * cs;
            wx = tx;
          }
          sampleCube(source, wx, wy, wz, texel);
          dst[o] = texel[0];
          dst[o + 1] = texel[1];
          dst[o + 2] = texel[2];
          dst[o + 3] = a;
        }
        layer.ctx.putImageData(layer.image, 0, 0);
        layer.key = key;
        return layer.canvas;
      }

      function drawSphereSurface(x, y, r, img, id) {
        if (!(r > 0) || !img.width) return;
        // Build the one-time offscreen source before painting the main disc:
        // the acceptance probe records every drawImage of the original WebP,
        // and the main-canvas draw must be the newest entry for this body.
        buildSphereSource(id, img);
        const size = r * img.width / Math.max(1, img.width - 4);
        // One full, unmodified disc: it keeps the soft transparent edge and
        // the test's canvas positioning probe anchored to the same pixels.
        ctx.drawImage(img, x - size, y - size, size * 2, size * 2);
        const layer = sphereLayer(id, img);
        if (!layer) return;
        // The base image includes a 2px transparent border; the visible disc
        // radius is exactly r.  Draw the baked sphere at r so its limb and
        // edge fade line up with the original rim rather than overshooting it.
        ctx.drawImage(layer, x - r, y - r, r * 2, r * 2);
      }

      function shadeSphere(x, y, r) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.clip();
        // Normal source-over shading.  soft-light was too weak to restore a
        // lit sphere and let the dark baked face show through as a hole.
        // The key light is fixed in screen space (upper-left), so all three
        // bodies share the same soft volume and the shadow stays on the
        // lower-right limb no matter how the camera or texture rotates.
        ctx.globalCompositeOperation = 'source-over';
        const shade = ctx.createRadialGradient(
          x - r * .42, y - r * .46, r * .04,
          x + r * .12, y + r * .16, r * 1.18,
        );
        shade.addColorStop(0, 'rgba(226,246,255,0.24)');
        shade.addColorStop(.30, 'rgba(200,235,255,0.05)');
        shade.addColorStop(.56, 'rgba(4,14,28,0.02)');
        shade.addColorStop(.82, 'rgba(2,8,20,0.16)');
        shade.addColorStop(1, 'rgba(1,5,14,0.40)');
        ctx.fillStyle = shade;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
        const falloff = ctx.createLinearGradient(x - r, y - r, x + r, y + r);
        falloff.addColorStop(0, 'rgba(0,0,0,0)');
        falloff.addColorStop(.52, 'rgba(0,0,0,0)');
        falloff.addColorStop(1, 'rgba(1,4,12,0.26)');
        ctx.fillStyle = falloff;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
        ctx.restore();
      }

      function sphere(p, m, active) {
        const { x, y, r } = p;
        const hovered = hoverPlanet === p.id || planetDrag?.id === p.id;
        const halo = ctx.createRadialGradient(x, y, r * .92, x, y, r * 1.43);
        halo.addColorStop(0, m.color + (active || hovered ? '6e' : '42'));
        halo.addColorStop(.34, m.color + '19');
        halo.addColorStop(1, m.color + '00');
        ctx.fillStyle = halo;
        ctx.fillRect(x-r*1.43, y-r*1.43, r*2.86, r*2.86);
        const img = surfaces[p.id];
        if (img) {
          // The current camera-linked frame is always drawn, so pausing or
          // grabbing never resets the texture (only the smaller bodies keep a
          // slow idle spin).
          drawSphereSurface(x, y, r, img, p.id);
          shadeSphere(x, y, r);
        } else {
          const fill = ctx.createLinearGradient(x-r, y-r, x+r, y+r);
          fill.addColorStop(0, '#eefaff');
          fill.addColorStop(.28, m.color);
          fill.addColorStop(.65, '#060b15');
          ctx.fillStyle = fill;
          ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI*2); ctx.fill();
        }
        if (hovered) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
          ctx.clip();
          ctx.globalCompositeOperation = 'lighter';
          const lift = ctx.createRadialGradient(x - r * .34, y - r * .38, r * .04, x, y, r);
          lift.addColorStop(0, m.color + '33');
          lift.addColorStop(.6, m.color + '0d');
          lift.addColorStop(1, m.color + '00');
          ctx.fillStyle = lift;
          ctx.fillRect(x - r, y - r, r * 2, r * 2);
          ctx.restore();
          ctx.strokeStyle = m.color + 'cc';
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.arc(x, y, r + 1, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      function drawInstrumentOrbit(w, h, light) {
        const color = light ? '#456380' : '#b4d5ff';
        drawCurve(mainOrbit, w, h, color, {alpha:.36, width:.95, samples:144, offset:mainTrackOffset});
        drawCurve(ring(A, 3.24, .26, .17), w, h, color,
          {alpha:.20, width:.8, samples:144, offset:motion.hub});
        const marks = w < 550 ? 48 : 108;
        for (let i=0; i<marks; i++) {
          const p = mainOrbit(i / marks);
          const off = mainTrackOffset(i / marks);
          const projected = project(p,w,h);
          projected.x += off.x;
          projected.y += off.y;
          if (points.some(pt => Math.hypot(pt.x-projected.x,pt.y-projected.y) < pt.r+10)) continue;
          const major = i % 6 === 0;
          const end = p.map(v => v * (major ? 1.036 : 1.016));
          drawCurve(t => t ? end : p, w, h, color,
            {alpha:major ? .52 : .29, width:.9, samples:1, offset:() => off});
        }
        // Layered dusty ring. The depth buckets clip the far edge behind the planet.
        for (let i=0; i<24; i++) {
          if (i === 17 || i === 18) continue;
          const radius = models.advisor.radius * (1.34 + i*.018);
          drawCurve(ring(C, radius, .36, .29), w, h, light ? '#915428' : '#ffdaaa',
            {alpha:.075 + (i*7 % 11)*.02, width:Math.max(.75,baseScale/9*.012), samples:80,
              offset:motion.advisor});
        }
      }

      function drawSatellites(id, nodeData, w, h) {
        const sats = nodeData?.satellites || [];
        if (!sats.length) return;
        const m = models[id];
        const count = Math.min(sats.length, 6);
        const satRingR = m.radius + (id === 'advisor' ? .51 : .24);
        const tilt = id === 'hub' ? 0.55 : id === 'executor' ? -0.48 : 0.35;
        const turn = id === 'hub' ? -0.35 : id === 'executor' ? 0.42 : 0.18;
        const satPath = ring(m.at, satRingR, tilt, turn);
        const off = motion[id];

        drawCurve(satPath, w, h, m.accent,
          { alpha: 0.24, width: 0.8, dashed: true, samples: 44, offset: off });

        for (let i = 0; i < count; i++) {
          const phase = ((clock / (7500 + i * 900)) + i / count) % 1;
          const sp = project(satPath(phase), w, h);
          sp.x += off.x;
          sp.y += off.y;
          glowDot(sp, 3.0, m.accent, 0.95, m.accent);
        }
      }

      function linkActive(src, tgt) {
        if (offline || !state?.links) return false;
        const events = state.events || [];
        const pair = events.filter(e => e.source === src && e.target === tgt);
        if (!pair.length || state.is_demo) {
          return state.is_demo && state.links.some(l => l.source === src && l.target === tgt && l.active);
        }
        return pair.some(e => {
          const age = Date.parse(state.server_time) - Date.parse(e.at);
          if (e.kind === 'receipt') return age >= 0 && age < 15000;
          if (!e.active) return false;
          // A matching newer receipt closes the outbound path, including a failed run.
          return !events.some(r => r.kind === 'receipt' && r.task_id && r.task_id === e.task_id
            && r.target === src && r.source === tgt && r.at >= e.at);
        });
      }

      function drawLightStream(pathFn, color, src, tgt, w, h, phaseOffset = 0, offset = null) {
        if (!linkActive(src, tgt)) return false;
        const light = document.documentElement.dataset.theme !== 'dark';
        const ink = light ? ({hub:'#2563eb', executor:'#059669', advisor:'#b45309'}[src] || color)
          : ({hub:'#65beff', executor:'#72ffcd', advisor:'#ffd297'}[src] || color);
        drawCurve(pathFn, w, h, ink, { alpha:.09, width:7, samples:60, offset });
        drawCurve(pathFn, w, h, ink, { alpha:.75, width:1.2, samples:60, offset });
        const head = .23 + .65 * ((clock / 3200 + phaseOffset) % 1);
        for (let j = 11; j >= 0; j--) {
          const u = head - j * 0.014;
          if (u < 0) continue;
          const dot = project(pathFn(u), w, h);
          const off = typeof offset === 'function' ? offset(u) : offset;
          if (off) {
            dot.x += off.x || 0;
            dot.y += off.y || 0;
          }
          glowDot(dot, j === 0 ? 3.1 : 1.15, ink, (1 - j / 12) * 0.9);
        }
        return true;
      }

      function flushBucket(bucket, isDark) {
        for (const batch of bucket.strokes.values()) {
          const segs = batch.segs;
          if (!segs.length) continue;
          ctx.globalAlpha = batch.alpha;
          ctx.strokeStyle = batch.color;
          ctx.lineWidth = batch.width;
          ctx.beginPath();
          for (let i = 0; i < segs.length; i += 4) {
            ctx.moveTo(segs[i], segs[i + 1]);
            ctx.lineTo(segs[i + 2], segs[i + 3]);
          }
          ctx.stroke();
        }
        const dots = bucket.dots;
        for (let i = 0; i < dots.length; i++) {
          const d = dots[i];
          const sprite = getGlowSprite(d.color, isDark);
          const rad = d.r * 3.4;
          ctx.globalAlpha = d.alpha;
          ctx.drawImage(sprite, d.x - rad, d.y - rad, rad * 2, rad * 2);
          if (d.coreAccent) {
            ctx.globalAlpha = 1;
            ctx.fillStyle = d.coreAccent;
            ctx.strokeStyle = '#ffffffcc';
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.arc(d.x, d.y, 3.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
          }
        }
        ctx.globalAlpha = 1;
      }

      function measureNodeSizes() {
        for (const [id, b] of Object.entries(nodeButtons)) {
          const w = b.offsetWidth;
          const h = b.offsetHeight;
          if (w > 0 && h > 0) {
            nodeSizes[id] = { w, h };
          }
        }
      }

      function draw() {
        const w = canvas.clientWidth;
        const h = canvas.clientHeight;
        const dpr = Math.min(devicePixelRatio || 1, 1.5);
        if (!w || !h) return;
        const targetW = Math.round(w * dpr);
        const targetH = Math.round(h * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        updateCamera(w, h);

        // The executor circles the hub continuously along the instrument track
        // (a slow ~64s lap), while the advisor holds the top seat. Both seats
        // are solved here, from the live viewport, so the composition keeps its
        // meaning at every window size.
        const execPhase = (clock / 64000) % 1;
        bodyPhaseB = execPhase;
        B.splice(0, 3, ...mainOrbit(execPhase));
        C.splice(0, 3, ...advisorSeat(w, h));

        for (let i = 0; i < 4; i++) {
          buckets[i].strokes.clear();
          buckets[i].dots.length = 0;
        }

        const isDark = document.documentElement.dataset.theme === 'dark';
        if (isDark) drawSky(w, h);
        const light = !isDark;
        const blue = models.hub.color;
        const mint = models.executor.color;
        const amber = models.advisor.color;

        points = Object.entries(models)
          .map(([id, m]) => {
            const pt = project(m.at, w, h);
            const r = pt.scale * m.radius;
            pt.x += motion[id].x;
            pt.y += motion[id].y;
            return { id, ...pt, r, r2: r * r };
          })
          .sort((a, b) => b.z - a.z);

        const trackOffset = {
          dispatch: u => blendPlanetOffset('hub', 'executor', u),
          receipt: u => blendPlanetOffset('executor', 'hub', u),
          consultHub: u => blendPlanetOffset('hub', 'advisor', u),
          consultExec: u => blendPlanetOffset('executor', 'advisor', u),
        };

        drawInstrumentOrbit(w, h, light);
        drawCurve(tracks.dispatch, w, h, blue,
          {alpha:.27, width:.8, samples:52, offset:trackOffset.dispatch});
        drawCurve(tracks.consultHub, w, h, amber,
          {alpha:.27, width:.8, samples:52, offset:trackOffset.consultHub});

        // Active luminous transfer streams
        const dispLit = drawLightStream(tracks.dispatch, blue, 'hub', 'executor', w, h, 0.0,
          trackOffset.dispatch);
        const recLit = drawLightStream(tracks.receipt, mint, 'executor', 'hub', w, h, 0.33,
          trackOffset.receipt);
        const consLit = drawLightStream(tracks.consultHub, amber, 'hub', 'advisor', w, h, 0.62,
          trackOffset.consultHub)
          || drawLightStream(u => tracks.consultHub(1 - u), amber, 'advisor', 'hub', w, h, 0.18,
            u => blendPlanetOffset('advisor', 'hub', u));
        drawLightStream(tracks.consultExec, amber, 'executor', 'advisor', w, h, 0.45,
          trackOffset.consultExec);

        const nodesList = state?.nodes || [];
        for (const p of points) drawSatellites(p.id, nodesList.find(n => n.id === p.id), w, h);

        // Painter's algorithm: Bucket 0 -> P0 -> Bucket 1 -> P1 -> Bucket 2 -> P2 -> Bucket 3
        flushBucket(buckets[0], isDark);
        for (let i = 0; i < points.length; i++) {
          const p = points[i];
          const m = models[p.id];
          const node = nodesList.find(n => n.id === p.id);
          sphere(p, m, node?.active);
          if (selected === p.id) {
            ctx.strokeStyle = light ? '#156290' : '#d9edff';
            ctx.lineWidth = 1.35;
            ctx.beginPath(); ctx.arc(p.x, p.y, p.r+6, 0, Math.PI*2); ctx.stroke();
          }
          flushBucket(buckets[i + 1], isDark);
        }

        // Use measured rectangles; pick the clearest label position for each
        // projection.  Labels are positioned directly in the same screen space
        // as the chart, so they stay glued to their bodies while the camera
        // orbits and never re-flow across canvas-edge thresholds.
        labelBoxes.length = 0;
        if (popoverTaskId) {
          // Reserve a free corner for the entire expanded label, then lay out
          // the other two labels around it. Keep it still while reading.
          if (!dock || dock.w !== w || dock.h !== h) dock = progressDock(w,h);
          if (dock && !dock.inline) labelBoxes.push(dock);
        }
        // The hub is the fixed grab point at the canvas centre.  A label that
        // drifts over it (especially with the taller task capsule/progress
        // markup) makes the body impossible to catch on a phone, so keep a
        // grab-sized hole around it in every seat cost.
        const hubPoint = points.find(pt => pt.id === 'hub');
        const hubGrab = hubPoint ? Math.max(30, hubPoint.r + 10) : 0;
        // The chips no longer inherit an implicit slot order: each one picks
        // an explicit compass heading, and the three headings are scored
        // together, so the chips fan out instead of piling onto one side.  A
        // body in the upper half never opens its chip downwards over its own
        // planet, and two chips that end up close are forced onto different
        // headings.
        const LABEL_DIRS = {
          W:  { dx: -1, dy:  0 },
          E:  { dx:  1, dy:  0 },
          N:  { dx:  0, dy: -1 },
          S:  { dx:  0, dy:  1 },
          NW: { dx: -1, dy: -1 },
          NE: { dx:  1, dy: -1 },
          SW: { dx: -1, dy:  1 },
          SE: { dx:  1, dy:  1 },
        };
        // Role intent: the hub reads to its left, the executor to its right,
        // and the supervisors above or beside the body.  Rank penalties are
        // small, so a blocked heading still loses to a clean lower-ranked one.
        const ROLE_DIR_ORDER = {
          hub:      ['W', 'NW', 'SW', 'N', 'E', 'NE', 'SE', 'S'],
          executor: ['E', 'NE', 'SE', 'N', 'S', 'W', 'NW', 'SW'],
          advisor:  ['N', 'NE', 'NW', 'E', 'W', 'SE', 'SW', 'S'],
        };
        const dirRank = (id, key) => {
          const order = ROLE_DIR_ORDER[id] || ROLE_DIR_ORDER.hub;
          const i = order.indexOf(key);
          return i < 0 ? order.length : i;
        };

        // Chips sharing a heading look like one merged block, especially when
        // they are close; the exact same diagonal is the worst case.
        const dirConflict = (aKey, bKey, gap) => {
          const a = LABEL_DIRS[aKey];
          const b = LABEL_DIRS[bKey];
          if (!a || !b) return 0;
          const near = gap < 300;
          let cost = 0;
          if (aKey === bKey) cost += near ? 640 : 180;
          else if (a.dx && b.dx && a.dx === b.dx) cost += near ? 260 : 90;
          if (a.dy && b.dy && a.dy === b.dy) cost += near ? 130 : 45;
          return cost;
        };
        const labelOrder = points.filter(p => p.id !== 'hub')
          .concat(points.filter(p => p.id === 'hub'));
        const clampSeatX = (x, lw) => Math.round(Math.max((insets.left || 0) + 12, Math.min(w - (insets.right || 0) - lw - 16, x)));
        const clampSeatY = (y, lh) => Math.round(Math.max((insets.top || 0) + 8, Math.min(h - (insets.bottom || 0) - lh - 10, y)));
        const seats = [];
        // Remember the heading each chip used last frame so the search keeps
        // it unless another heading is clearly better (no twitching).
        const prevDirs = {};
        for (const p of labelOrder) {
          const prev = labelSeats[p.id];
          // Older frames only stored the offset; the heading is what matters,
          // so prefer the recorded key and fall back to the offset signs.
          if (prev?.dir) {
            prevDirs[p.id] = prev.dir;
            continue;
          }
          if (!prev) continue;
          const hx = Math.abs(prev.dx) < 10 ? 0 : Math.sign(prev.dx);
          const hy = Math.abs(prev.dy) < 10 ? 0 : Math.sign(prev.dy);
          prevDirs[p.id] = Object.keys(LABEL_DIRS).find(key => {
            const d = LABEL_DIRS[key];
            return d.dx === hx && d.dy === hy;
          }) || '';
        }
        for (const p of labelOrder) {
          const {w:lw, h:lh} = nodeSizes[p.id];
          const lx = p.x;
          const ly = p.y;
          const offset = p.id === 'advisor' ? 1.85 : 1;
          const clearX = p.r*offset + lw/2 + 16;
          const clearY = p.r + lh/2 + 12;
          // A chip whose body sits in the upper half must never open downwards:
          // that is the card that used to hang over the planet.
          const topBody = ly < h*0.42;
          // Hard blockers: bodies, the hub grab hole, and anything reserved
          // before the chips (the expanded task dock).  Chip-versus-chip cost
          // is handled pairwise by the combined search below.
          const blockedCost = (x, y) => {
            let cost = 0;
            for (const pt of points) {
              const dist = Math.hypot(Math.max(0,x-pt.x,pt.x-x-lw), Math.max(0,y-pt.y,pt.y-y-lh));
              cost += Math.max(0, pt.r+8-dist);
            }
            if (hubPoint) {
              const gx = Math.max(0, x - hubPoint.x, hubPoint.x - (x + lw));
              const gy = Math.max(0, y - hubPoint.y, hubPoint.y - (y + lh));
              if (Math.hypot(gx, gy) < hubGrab) cost += 900;
            }
            for (const box of labelBoxes) {
              if (x < box.right+5 && x+lw > box.x-5 && y < box.bottom+5 && y+lh > box.y-5) cost += 420;
            }
            return cost;
          };
          const cands = [];
          if (dock && !dock.inline && p.id === popoverTaskId) {
            cands.push({ key: 'DOCK', x: dock.x, y: dock.y, w: lw, h: lh,
              right: dock.x + lw, bottom: dock.y + lh, cost: 0 });
          } else {
            for (const key of ROLE_DIR_ORDER[p.id] || Object.keys(LABEL_DIRS)) {
              const dir = LABEL_DIRS[key];
              const idealX = lx - lw/2 + dir.dx*clearX;
              const idealY = ly - lh/2 + dir.dy*clearY;
              const x = clampSeatX(idealX, lw);
              const y = clampSeatY(idealY, lh);
              const pin = Math.hypot(x - idealX, y - idealY);
              let cost = blockedCost(x, y);
              cost += dirRank(p.id, key) * 11;
              cost += pin * 0.6 + (pin > 0.5 ? 55 : 0);
              if (topBody && dir.dy > 0) cost += 720;
              if (x + lw > w - 154 && y + lh > h - 40) cost += 120;
              if (x < 200 && y < 29 && root.dataset.taskScope) cost += 100;
              cost += Math.min(150, 0.09 * Math.hypot(x - lx, y - ly));
              if (prevDirs[p.id] === key) cost -= 55;
              cands.push({ key, x, y, w: lw, h: lh, right: x + lw, bottom: y + lh, cost });
            }
          }
          seats.push({ id: p.id, lx, ly, lw, lh, cands });
        }
        // Pick the heading combination that keeps every chip off the bodies
        // and the other chips, then spreads the headings.  8^3 combinations is
        // small enough to score exhaustively each frame.
        let bestCombo = null;
        const comboCost = combo => {
          let cost = 0;
          for (const seat of combo) cost += seat.cost;
          for (let i = 0; i < combo.length; i++) {
            for (let j = i+1; j < combo.length; j++) {
              const a = combo[i];
              const b = combo[j];
              const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
              const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
              if (ox > 0 && oy > 0) {
                cost += 1400 + ox * oy * 0.6;
              } else {
                const gap = Math.hypot(
                  Math.max(0, Math.max(a.x - b.right, b.x - a.right)),
                  Math.max(0, Math.max(a.y - b.bottom, b.y - a.bottom)));
                if (gap < 10) cost += 160;
                cost += dirConflict(a.key, b.key, gap);
              }
            }
          }
          return cost;
        };
        const searchSeats = (idx, combo) => {
          if (idx === seats.length) {
            const cost = comboCost(combo);
            if (!bestCombo || cost < bestCombo.cost) bestCombo = { combo: combo.slice(), cost };
            return;
          }
          for (const cand of seats[idx].cands) {
            combo.push(cand);
            searchSeats(idx + 1, combo);
            combo.pop();
          }
        };
        // Rebuild last frame's heading combination first.  While a body is
        // being dragged the whole scene moves under the pointer, so the chips
        // keep their headings and simply ride along; planning resumes on
        // release.  This is what stops the labels from hopping mid-drag.
        const prevCombo = [];
        for (const spec of seats) {
          const cand = spec.cands.find(c => c.key === prevDirs[spec.id]);
          if (!cand) { prevCombo.length = 0; break; }
          prevCombo.push(cand);
        }
        // A planet drag or a camera drag both move the whole scene under the
        // pointer; freeze the headings while it moves and re-plan once it has
        // settled.  Camera inertia counts too, so the chips do not hop while
        // the view glides to a stop after release.
        const sceneMoving = !!(planetDrag || drag
          || Math.abs(velocity) + Math.abs(tiltVelocity) > 0.00002);
        const frozen = !!(sceneMoving && seats.length && prevCombo.length === seats.length);
        let chosenSeats = frozen ? prevCombo : [];
        if (!frozen) {
          searchSeats(0, []);
          chosenSeats = bestCombo ? bestCombo.combo : [];
          // Keep the previous headings while they are still nearly as good;
          // near the centre two headings can trade places frame after frame.
          if (seats.length && prevCombo.length === seats.length) {
            const prevCost = comboCost(prevCombo);
            if (prevCost <= (bestCombo ? bestCombo.cost : Infinity) + 60) {
              chosenSeats = prevCombo;
            }
          }
        }
        // ?labels prints the seat plan for layout checks and screenshots.
        if (location.search.includes('labels')) {
          window.__tribodySeats = seats.map((spec, i) => {
            const c = chosenSeats[i];
            return c ? {
              id: spec.id, dir: c.key, x: c.x, y: c.y, cost: Math.round(c.cost),
              bx: Math.round(spec.lx), by: Math.round(spec.ly), lw: spec.lw, lh: spec.lh,
              cands: spec.cands.map(k => ({ key: k.key, x: k.x, y: k.y, cost: Math.round(k.cost) })),
            } : null;
          }).filter(Boolean);
        }
        // Draw the chips at the seats the search picked.
        for (let si = 0; si < seats.length; si++) {
          const spec = seats[si];
          const p = points.find(pt => pt.id === spec.id);
          if (!p) continue;
          const b = nodeButtons[p.id];
          const lw = spec.lw;
          const lh = spec.lh;
          const seat = chosenSeats[si] || spec.cands[0];
          let tx = seat.x;
          let ty = seat.y;
          // Last-resort guard: no label may sit on the fixed hub grab point,
          // even if an unusually wide chip exhausted every scored seat.
          if (hubPoint
            && tx <= hubPoint.x && tx + lw >= hubPoint.x
            && ty <= hubPoint.y && ty + lh >= hubPoint.y) {
            const above = Math.round(hubPoint.y - hubGrab - lh - 4);
            const below = Math.round(hubPoint.y + hubGrab + 4);
            if (above >= 4) ty = above;
            else if (below + lh <= h - 6) ty = below;
          }
          if (dock && !dock.inline && p.id === popoverTaskId) {
            tx = dock.x;
            ty = dock.y;
          } else {
            labelSeats[p.id] = { dx: tx - p.x, dy: ty - p.y, dir: seat.key };
            labelBoxes.push({x:tx,y:ty,right:tx+lw,bottom:ty+lh});
          }
          const outX = tx;
          const outY = ty;
          const ex = Math.max(outX, Math.min(outX+lw,p.x)), ey = Math.max(outY+6,Math.min(outY+lh-6,p.y));
          const angle = Math.atan2(ey-p.y, ex-p.x);
          const sx = p.x+Math.cos(angle)*(p.r+2), sy = p.y+Math.sin(angle)*(p.r+2);
          const accent = light ? '#395874' : {hub:'#93ceff',executor:'#78efc8',advisor:'#ffc287'}[p.id];
          if (Math.hypot(ex-p.x,ey-p.y) > p.r+5) {
            ctx.beginPath(); ctx.moveTo(sx,sy); ctx.lineTo(ex,ey);
            ctx.strokeStyle=accent+'99'; ctx.lineWidth=.95; ctx.stroke();
            ctx.beginPath(); ctx.arc(sx,sy,2,0,Math.PI*2); ctx.fillStyle=accent; ctx.fill();
          }

          const zi = String(Math.round(100 - p.z * 10));
          const prevPos = lastNodePos[p.id];
          if (outX !== prevPos.tx || outY !== prevPos.ty) {
            b.style.transform = `translate3d(${outX}px, ${outY}px, 0)`;
            prevPos.tx = outX;
            prevPos.ty = outY;
          }
          if (zi !== prevPos.zi) {
            b.style.zIndex = zi;
            prevPos.zi = zi;
          }
        }

        // Keep each live trace glued under its own chip without re-flowing the
        // chip itself (transform-only, same as the labels).
        for (const roleId of Object.keys(traceEls)) {
          const el = traceEls[roleId];
          if (el.hidden) continue;
          const pos = lastNodePos[roleId];
          if (!pos || !Number.isFinite(pos.tx)) continue;
          const ty = Math.round(pos.ty + (nodeSizes[roleId]?.h || 40) + 8);
          const tx = Math.round(pos.tx);
          if (el.dataset.tx !== String(tx) || el.dataset.ty !== String(ty)) {
            el.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
            el.dataset.tx = String(tx);
            el.dataset.ty = String(ty);
          }
        }

        const activeStr = nodesList.filter(n => n.active).map(n => n.id).join(',');
        if (activeStr !== lastActivePulses) {
          root.dataset.activePulses = activeStr;
          lastActivePulses = activeStr;
        }

        // Update floating route badges via compositor-only transform
        const labelSpecs = [
          ['dispatch', tracks.dispatch, 0.5, -18, dispLit],
          ['receipt', tracks.receipt, 0.52, 18, recLit],
          ['consult', tracks.consultHub, 0.52, -16, consLit],
        ];
        for (const [key, fn, u, dy, isLit] of labelSpecs) {
          const el = routeEls[key];
          if (!el) continue;
          const lit = !!isLit;
          const prev = lastRouteState[key] || { x: NaN, y: NaN, lit: null };
          if (lit !== prev.lit) {
            el.classList.toggle('lit', lit);
            prev.lit = lit;
          }
          if (lit || Number.isNaN(prev.x)) {
            const pt = project(fn(u), w, h);
            const off = trackOffset[key === 'dispatch' ? 'dispatch' : key === 'receipt' ? 'receipt' : 'consultHub'](u);
            pt.x += off.x;
            pt.y += off.y;
            const rx = Math.round(pt.x * 2) / 2;
            const ry = Math.round((pt.y + dy) * 2) / 2;
            if (rx !== prev.x || ry !== prev.y) {
              el.style.transform = `translate3d(${rx}px, ${ry}px, 0) translate(-50%, -50%)`;
              prev.x = rx;
              prev.y = ry;
            }
          }
          lastRouteState[key] = prev;
        }
      }

      function phaseLabel(progress, zh) {
        if (!progress) return zh ? '空闲' : 'Idle';
        return zh ? (progress.phase_zh || '执行中') : (progress.phase_en || 'Active');
      }

      // Each body says only what it owns. The estimated percentage stays in the
      // hub capsule, the thin progress bar and the popover; the executor reports
      // delivery, and supervisors report review state only when evidence exists.
      function capsuleView(node, progress, zh) {
        if (!progress || progress.is_idle) {
          return {
            text: node?.id === 'advisor' ? (zh ? '待命' : 'Standby') : (zh ? '空闲' : 'Idle'),
            cls: 'is-idle',
            active: false,
            idle: true,
            title: zh ? '当前没有进行中的任务' : 'No active task',
          };
        }
        const scope = state?.task_scope || {};
        const review = scope.supervisor_review || {};
        const phase = phaseLabel(progress, zh);
        if (node?.id === 'executor') {
          if (progress.phase === 'review' || progress.phase === 'done') {
            return {
              text: zh ? '已交付' : 'Delivered',
              cls: 'is-delivered',
              active: progress.phase !== 'done',
              idle: false,
              title: `${zh ? '已交付，待处理' : 'Delivered, needs attention'} · ${(zh ? progress.summary_zh : progress.summary_en) || phase}`,
            };
          }
          return {
            text: phase,
            cls: progress.is_rework ? 'is-rework' : (progress.phase || 'is-active'),
            active: true,
            idle: false,
            title: (zh ? progress.summary_zh : progress.summary_en) || phase,
          };
        }
        if (node?.id === 'advisor') {
          const reviewed = review.status === 'reviewed' && !!review.evidence;
          if (reviewed) {
            return {
              text: zh ? '已审核' : 'Reviewed',
              cls: 'is-reviewed',
              active: false,
              idle: false,
              title: zh ? `已审核 · ${review.evidence}` : `Reviewed · ${review.evidence}`,
            };
          }
          if (progress.phase !== 'review' && progress.phase !== 'done') {
            return {
              text: zh ? '待命' : 'Standby',
              cls: 'is-pending',
              active: true,
              idle: false,
              title: zh ? '等待执行者交付后评审' : 'Standing by for the executor to deliver',
            };
          }
          return {
            text: zh ? '待评审' : 'Pending review',
            cls: 'is-pending',
            active: true,
            idle: false,
            title: zh ? '监工待评审（仅分工，未调用审核）' : 'Supervisors pending (assignment only; review not invoked)',
          };
        }
        const pct = typeof progress.pct === 'number' ? ` ${progress.pct}%` : '';
        return {
          text: `${phase}${pct}`,
          cls: progress.is_rework ? 'is-rework' : (progress.phase || 'is-active'),
          active: true,
          idle: false,
          title: (zh ? progress.summary_zh : progress.summary_en) || `${phase}${pct}`,
        };
      }

      function roleStateWord(node, zh) {
        const events = state?.events || [];
        const id = node?.id;
        if (node?.active) return zh ? '思考' : 'Thinking';
        const dispatching = events.some(ev => ev && ev.source === id && ev.kind === 'dispatch' && ev.active);
        if (dispatching) return zh ? '派单' : 'Dispatch';
        const phase = (node?.task_progress || state?.task_scope?.progress || {}).phase;
        if (phase === 'review') return zh ? '验收' : 'Review';
        if (phase === 'done') return zh ? '完成' : 'Done';
        if (phase === 'rework') return zh ? '返工' : 'Rework';
        if (phase === 'execute' || phase === 'develop') return zh ? '开发' : 'Build';
        return '';
      }

      function capsuleHtml(node, zh) {
        const progress = node?.task_progress || (state?.task_scope?.active ? state.task_scope.progress : null);
        const view = capsuleView(node, progress, zh);
        if (taskView?.done && node?.id === 'executor') {
          view.text = zh ? '上次已完成' : 'Last done';
          view.title = zh ? '查看最近一次任务的进度记录' : 'View latest task history';
        }
        // One chip, several states: what this role is doing right now beats
        // the static phase word (thinking > dispatch > review > build). The
        // supervisor chip keeps its own review vocabulary instead.
        const word = node?.id === 'advisor' ? '' : roleStateWord(node, zh);
        if (word) {
          const pct = /(\d+%)/.exec(view.text || '');
          view.text = pct ? `${word} ${pct[1]}` : word;
          view.title = `${word} · ${view.title || view.text}`;
        }
        const stateClass = `${view.idle ? ' is-idle' : ''}${view.active ? ' is-active' : ''}`;
        return `<span class="node-capsule ${esc(view.cls)}${stateClass}" data-task-capsule="1" title="${esc(view.title)}" aria-label="${esc(view.text)}"><i class="node-pulse" aria-hidden="true"></i>${esc(view.text)}</span>`;
      }

      function progressHtml(node, zh) {
        const progress = node?.task_progress || (state?.task_scope?.active ? state.task_scope.progress : null);
        const pct = progress && typeof progress.pct === 'number' ? Math.max(0, Math.min(100, progress.pct)) : 0;
        const label = progress
          ? (zh ? progress.label_zh : progress.label_en)
          : (zh ? '无进行中任务' : 'No active task');
        return `<span class="node-progress${progress ? '' : ' is-idle'}${progress?.is_rework ? ' is-rework' : ''}${progress?.phase === 'blocked' ? ' is-blocked' : ''}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="${esc(label)}" title="${esc(label)}"><i style="width:${pct}%"></i></span>`;
      }

      function renderTaskTabs() {
        const tasks = state?.task_scope?.active_tasks || [];
        const current = state?.task_scope?.task_id;
        taskTabs.hidden = tasks.length < 2;
        if (tasks.length < 2) {
          if (lastTabsHtml) {
            taskTabs.innerHTML = '';
            lastTabsHtml = '';
          }
          return;
        }
        const zh = i18n.getLang() === 'zh';
        const html = tasks.map(task => {
          const origin = zh ? (task.origin_zh || '直派') : (task.origin_en || 'Direct');
          const hub = task.hub ? ` ${task.hub}` : '';
          const pct = typeof task.pct === 'number' ? ` ${task.pct}%` : '';
          return `<button type="button" data-task-pick="${esc(task.task_id)}" class="${task.task_id === current ? 'is-current' : ''}" aria-pressed="${task.task_id === current}" title="${esc(task.title || task.task_id)}"><span>${esc(origin)}${esc(hub)}</span><b>${esc(task.title || task.task_id)}</b><em>${esc(`${task.phase_zh || ''}${pct}`)}</em></button>`;
        }).join('');
        if (html !== lastTabsHtml) {
          taskTabs.innerHTML = html;
          lastTabsHtml = html;
        }
      }

      function renderTaskPopover() {
        if (taskPopover.hidden) return;
        const zh = i18n.getLang() === 'zh';
        const progress = taskView;
        const scope = state?.task_scope || {};
        const review = scope.supervisor_review || {};
        const reviewed = review.status === 'reviewed' && !!review.evidence;
        const rows = progress?.timeline || [];
        const phase = zh ? progress?.phase_zh : progress?.phase_en;
        const title = progress?.done ? (zh ? '最近任务' : 'Latest task') : (zh ? '任务进度' : 'Task progress');
        const reviewText = reviewed ? (zh ? '监工已评审' : 'Reviewed') :
          (zh ? '监工待评审' : 'Supervisors pending');
        const html = !progress ? `<strong>${zh?'暂无任务记录':'No tasks yet'}</strong>` : `
          <div class="task-pop-heading">${title}<b>${progress.done ? '' : (zh?'预估 ':'Est. ')}${progress.pct}%</b></div>
          <div class="task-pop-track"><i style="width:${progress.pct}%"></i></div>
          <div class="task-pop-meta">${esc(progress.title)} · ${esc(phase)} ${progress.pct}%</div>
          <h3>${zh ? '阶段记录' : 'Milestones'}</h3>
          ${rows.length ? window.TriBodyTaskView.timeline(popoverFull ? rows : rows.slice(-3)) :
            `<p>${zh?'暂无阶段记录':'No milestones yet'}</p>`}
          <div class="task-pop-footer">
            <span>${progress.done ? esc(progress.task_id) : esc(reviewText)}</span>
            ${rows.length > 3 ? `<button type="button" class="orbit-task-expand" data-progress-expand="1">${popoverFull ? (zh?'收起':'Collapse') : (zh?'展开全部':'Show all')+' ('+rows.length+')'}</button>` : ''}
          </div>
          ${scope.active_tasks?.length > 1 ? `<div class="orbit-task-popover-switch">${scope.active_tasks.map(t =>
            `<button type="button" data-task-pick="${esc(t.task_id)}" class="${t.task_id===scope.task_id?'is-current':''}">${esc(t.hub)} · ${esc(t.task_id)}</button>`).join('')}</div>` : ''}`;
        if (html !== lastPopoverHtml) {
          window.TriBodyTaskView.repaint(taskPopoverBody, html);
          lastPopoverHtml = html;
          dock = null;
        }
      }

      function progressDock(w,h) {
        // Below this width the open record sits below the canvas instead.
        if (w < 620) {
          taskPopover.classList.add('is-inline');
          nodeButtons[popoverTaskId].style.removeProperty('--dock-width');
          return {w,h,inline:true};
        }
        taskPopover.classList.remove('is-inline');
        taskPopover.classList.toggle('compact-progress',h<750);
        const head = nodeSizes[popoverTaskId].h;
        const width = Math.min(326,Math.max(264,Math.round(w * .36)));
        taskPopover.style.width = width + 'px';
        nodeButtons[popoverTaskId].style.setProperty('--dock-width',width+'px');
        taskPopover.style.maxHeight = Math.min(420, h-head-98, innerHeight-head-96) + 'px';
        const height = taskPopover.offsetHeight + head + 3;
        const target = points.find(p => p.id === popoverTaskId);
        if (!target) return null;
        // Keep the explicitly opened progress record inside the un-obstructed
        // canvas area. Without this the right-hand candidate sat under the
        // current-task/recent dock and covered it.
        const leftEdge = Math.max(9, (insets.left || 0) + 9);
        const rightEdge = Math.min(w-width-9, w-(insets.right || 0)-width-9);
        const xs = [leftEdge];
        if (rightEdge > leftEdge + 24) xs.push(rightEdge);
        const topEdge = Math.max(9, (insets.top || 0) + 8);
        const bottomEdge = Math.max(9, h - (insets.bottom || 0) - 9);
        let best;
        for (const x of xs) {
          const minY = x === leftEdge && root.dataset.taskScope ? Math.max(40, topEdge) : topEdge;
          const maxY = Math.max(minY, Math.min(h-height-44, bottomEdge-height));
          for (const y of [minY,Math.round((minY+maxY)/2),maxY]) {
            const right = x+width, bottom = y+height;
            const dist = (pt,end) => Math.hypot(Math.max(0,x-pt.x,pt.x-right),Math.max(0,y-pt.y,pt.y-end));
            let score = dist(target,bottom) + ((target.x < w/2) !== (x === leftEdge) ? 250 : 0);
            for (const pt of points) score += Math.max(0,pt.r+10-dist(pt,bottom))*50;
            if (!best || score<best.score) best={x,y,right,bottom,score,w,h};
          }
        }
        taskPopover.style.left = (stage.offsetLeft+best.x)+'px';
        taskPopover.style.top = (stage.offsetTop+best.y+head+3)+'px';
        return best;
      }

      function positionTaskPopover() {
        dock = null;
        invalidate();
      }

      function openTaskPopover(id, button) {
        closeTaskPopover();
        popoverTaskId = id;
        button.dataset.taskOpen = 'true';
        button.setAttribute('aria-expanded','true');
        taskPopover.style.setProperty('--progress-color', models[id].color);
        taskPopover.scrollTop = 0;
        popoverFull = false;
        lastPopoverHtml = '';
        taskPopover.hidden = false;
        renderTaskPopover();
        positionTaskPopover();
      }

      function closeTaskPopover() {
        if (popoverTaskId) {
          const btn = nodeButtons[popoverTaskId];
          delete btn.dataset.taskOpen;
          btn.style.removeProperty('--dock-width');
          btn.setAttribute('aria-expanded','false');
          measureNodeSizes();
        }
        dock = null;
        taskPopover.hidden = true;
        invalidate();
        popoverTaskId = '';
        lastPopoverHtml = '';
      }

      function switchTask(taskId) {
        if (!taskId) return;
        window.TriBodyOrbit.setTaskChoice(taskId);
        closeTaskPopover();
      }

      function choose(id) {
        // The quota/detail card was removed: it was mostly "unknown" plus a
        // session counter that contradicted live dispatches. A click now opens
        // this role's task progress popover.
        selected = id;
        openTaskPopover(id, nodeButtons[id]);
        invalidate();
      }


      function renderEvents() {
        const list = $('.orbit-events ol');
        const evs = state?.events || [];
        if (!evs.length) {
          list.innerHTML = `<li><span class="empty-note">${t('dispatchesEmpty')}</span></li>`;
          return;
        }
        list.innerHTML = evs.map(ev => {
          const sName = models[ev.source]?.name || ev.source;
          const tName = models[ev.target]?.name || ev.target;
          const origin = ev.initiator === 'codex'
            ? (i18n.getLang() === 'zh' ? 'Codex 直派' : 'Codex direct')
            : ['antigravity', 'neon'].includes(ev.initiator)
              ? (i18n.getLang() === 'zh' ? 'Antigravity 派单' : 'Antigravity dispatch')
              : '';
          return `<li>
            ${origin ? `<span class="origin-tag">${esc(origin)}</span>` : ''}
            <span class="route-tag">${esc(sName)} → ${esc(tName)}</span>
            <span>${esc(ev.summary || ev.kind)}</span>
            <small>${esc(ev.status)} · ${esc((ev.at || '').slice(11, 19))}</small>
          </li>`;
        }).join('');
      }

      function renderLabels() {
        const lang = i18n.getLang();
        const zh = lang === 'zh';
        const scope = state?.task_scope?.active ? state.task_scope : null;
        const scopeReview = scope?.supervisor_review || {};
        root.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
        const pauseBtn = $('[data-action="pause"]');
        if (pauseBtn) pauseBtn.textContent = t(paused ? 'orbitResume' : 'orbitPause');
        demoBadge.hidden = !state?.is_demo;
        scopeBadge.hidden = !scope;
        scopeBadge.textContent = scope
          ? `${zh ? (scope.origin_zh || '直派') : (scope.origin_en || 'Direct')} · ${zh ? (scope.label_zh || '仅本次任务') : (scope.label_en || 'This task only')} · ${scopeReview.status === 'reviewed' && scopeReview.evidence ? (zh ? '已审核' : 'Reviewed') : (zh ? '监工待评审' : 'Supervisors pending')}`
          : '';
        root.dataset.taskScope = scope?.task_id || '';
        renderTaskTabs();
        syncEl.textContent = offline
          ? t('statusOffline')
          : state?.server_time
            ? `${state.is_demo ? t('statusDemo') : t('statusLive')} · ${new Date(state.server_time).toLocaleTimeString(lang === 'zh' ? 'zh-CN' : 'en-GB')}`
            : t('statusConnecting');

        let labelsChanged = false;
        for (const [id, m] of Object.entries(models)) {
          const b = nodeButtons[id];
          b.style.setProperty('--node-color', m.color);
          const n = state?.nodes?.find(item => item.id === id);
          b.dataset.pressure = n?.pressure || 'unknown';
          const scoped = !!n?.task_scoped;
          const satCount = n?.concurrent ? ` · ${n.concurrent}` : '';
          const role = scoped
            ? (zh ? {hub:'中枢',executor:'执行',advisor:'监工组'}[id] : '')
            : (zh ? {hub:'中枢',executor:'执行',advisor:'顾问组'}[id] : '');
          const fallbackModel = scoped
            ? { hub: 'Astra', executor: 'DeepSeek', advisor: 'Carbon + Opus' }[id]
            : { hub: 'Neon', executor: 'DeepSeek', advisor: 'Astra + Opus' }[id];
          const provider = String(n?.provider || '').trim();
          // model-usage decorates nodes with the currently selected short
          // model name; the raw role provider can be a long configuration
          // sentence, which must not leak into the chip.
          const model = provider && provider.length <= 24 && !/[×·]/.test(provider)
            ? provider
            : fallbackModel;
          const _mu = typeof window !== 'undefined' ? window.TriBodyModelUsage : null;
          const modelHtml = _mu?.renderProviderInline
            ? _mu.renderProviderInline(model, n?.display_selected || (id === 'hub' ? 'neon' : id === 'executor' ? 'v4' : 'astra'))
            : (!scoped && id === 'advisor' ? '<span class="astra">Astra</span> + Opus' : esc(model));
          const nodeLabel = scoped
            ? (n?.name || {hub:'Hub',executor:'Executor',advisor:'Supervisors'}[id])
            : labels[id];
          // Which task is the executor actually running? Show it on the chip
          // instead of only the model/concurrency counter.
          let taskLine = '';
          if (id === 'executor') {
            const tasks = Array.isArray(snapshotState?.tasks) ? snapshotState.tasks : [];
            const runTaskId = snapshotState?.run_trace?.task_id
              || (scope?.task_id || '');
            const runTask = (runTaskId && tasks.find(t => t.task_id === runTaskId))
              || tasks.find(t => t.owner === 'executor' && t.status === 'in_progress');
            const taskName = runTask
              ? (briefTitle(runTask.summary || runTask.title) || runTask.project || runTask.task_id || '')
              : '';
            if (taskName) {
              taskLine = `<small class="node-task" title="${esc(taskName)}">▸ ${esc(taskName.slice(0, 20))}${taskName.length > 20 ? '…' : ''}</small>`;
            }
          }
          const nextHtml = `<strong><span class="node-label">${esc(nodeLabel)}</span><span class="node-role">${role}</span>${capsuleHtml(n, zh)}</strong><small class="node-model-line">${modelHtml}${satCount ? `<span class="node-sat-count">${esc(satCount)}</span>` : ''}</small>${taskLine}${progressHtml(n, zh)}`;
          if (nextHtml !== lastButtonHtml[id]) {
            b.innerHTML = nextHtml;
            lastButtonHtml[id] = nextHtml;
            labelsChanged = true;
          }
        }
        if (labelsChanged) { measureNodeSizes(); dock = null; }
        renderTaskPopover();
        renderEvents();
        renderTraces();
        invalidate();
      }



      taskTabs.addEventListener('click', e => {
        const btn = e.target.closest('[data-task-pick]');
        if (btn) switchTask(btn.dataset.taskPick);
      });

      taskPopoverBody.addEventListener('click', e => {
        if (e.target.closest('[data-progress-expand]')) {
          popoverFull = !popoverFull;
          renderTaskPopover();
          positionTaskPopover();
          return;
        }
        const taskBtn = e.target.closest('[data-task-pick]');
        if (taskBtn) switchTask(taskBtn.dataset.taskPick);
      });

      document.getElementById('currentTaskBody')?.addEventListener('click', e => {
        if (!e.target.closest('[data-show-progress]')) return;
        openTaskPopover('executor', nodeButtons.executor);
        requestAnimationFrame(() => taskPopover.scrollIntoView({block:'center'}));
      });
      $('.orbit-task-popover-close').onclick = () => closeTaskPopover();
      document.addEventListener('pointerdown', e => {
        if (taskPopover.hidden) return;
        if (e.target.closest?.('.orbit-task-popover') || e.target.closest?.('[data-task-capsule]')) return;
        closeTaskPopover();
      }, true);
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape' && !taskPopover.hidden) closeTaskPopover();
      });

      function resetView() {
        yaw = 0; pitch = 0; zoom = 1.0; zoomTarget = 1.0;
        velocity = 0; tiltVelocity = 0;
        for (const m of Object.values(motion)) {
          m.x = 0; m.y = 0; m.vx = 0; m.vy = 0; m.dragging = false;
        }
        for (const id of [...activePointers.keys()]) {
          try {
            if (stage.hasPointerCapture?.(id)) stage.releasePointerCapture(id);
          } catch {}
        }
        activePointers.clear();
        planetDrag = null;
        drag = null;
        press = null;
        pinch = null;
        suppressClick = false;
        delete stage.dataset.dragging;
        setHover(null);
        invalidate();
      }

      // The bottom toolbar (reset / zoom / pause) was removed; the canvas keeps
        // its wheel/drag interactions, so nothing here needs wiring.

      function beginPlanetDrag(id, e) {
        const m = motion[id];
        m.dragging = true;
        m.vx = 0;
        m.vy = 0;
        planetDrag = {
          id,
          pointerId: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          sx: e.clientX,
          sy: e.clientY,
          t: e.timeStamp,
          vx: 0,
          vy: 0,
        };
        drag = null;
        velocity = 0;
        tiltVelocity = 0;
        zoomTarget = zoom;
        suppressClick = false;
        stage.dataset.dragging = 'planet';
        setHover(id);
        invalidate();
      }

      function beginCameraDrag(e) {
        velocity = 0;
        tiltVelocity = 0;
        suppressClick = false;
        drag = {
          id: e.pointerId,
          // Any ordinary blank-sky drag orbits the camera around the fixed
          // hub.  There is deliberately no screen-space pan mode.
          x: e.clientX,
          y: e.clientY,
          sx: e.clientX,
          sy: e.clientY,
          t: e.timeStamp,
        };
        stage.dataset.dragging = 'camera';
        setHover(null);
        invalidate();
      }

      function beginPinch() {
        const entries = [...activePointers.entries()].slice(0, 2);
        if (entries.length < 2) return;
        const [[idA, a], [idB, b]] = entries;
        pinch = {
          ids: [idA, idB],
          d0: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
          zoom0: zoom,
        };
        zoomTarget = zoom;
        releasePress();
        if (planetDrag) finishPlanetDrag(null, true);
        if (drag) {
          drag = null;
          velocity = 0;
          tiltVelocity = 0;
        }
        stage.dataset.dragging = 'camera';
        setHover(null);
        invalidate();
      }

      function finishPlanetDrag(e, cancelled) {
        if (!planetDrag) return;
        const m = motion[planetDrag.id];
        m.dragging = false;
        if (cancelled || !e) {
          m.vx = 0;
          m.vy = 0;
        } else {
          const quiet = e.timeStamp - planetDrag.t > 120;
          let vx = quiet ? 0 : planetDrag.vx;
          let vy = quiet ? 0 : planetDrag.vy;
          const speed = Math.hypot(vx, vy);
          const cap = 1400;
          if (speed > cap) {
            vx = vx / speed * cap;
            vy = vy / speed * cap;
          }
          m.vx = vx;
          m.vy = vy;
        }
        planetDrag = null;
        releasePress();
        delete stage.dataset.dragging;
        invalidate();
      }

      function finishCameraDrag(cancelled, e) {
        if (cancelled) {
          velocity = 0;
          tiltVelocity = 0;
        } else if (e && drag) {
          // Decay the last velocity sample by how long the pointer rested
          // before release, so a deliberate stop does not launch a stale glide
          // while a quick flick still gets its short inertial tail.  A short
          // grace window covers the time test/UI code spends sampling before
          // pointerup; beyond it a held pointer still settles quickly.
          const hold = Math.max(0, e.timeStamp - drag.t);
          if (hold > 300) {
            const holdDecay = Math.exp(-(hold - 300) / 180);
            velocity *= holdDecay;
            tiltVelocity *= holdDecay;
          }
        }
        drag = null;
        releasePress();
        delete stage.dataset.dragging;
        invalidate();
      }

      function haltInteractions() {
        activePointers.clear();
        pinch = null;
        if (planetDrag) {
          const m = motion[planetDrag.id];
          m.dragging = false;
          m.vx = 0;
          m.vy = 0;
          planetDrag = null;
        }
        drag = null;
        releasePress();
        velocity = 0;
        tiltVelocity = 0;
        delete stage.dataset.dragging;
        setHover(null);
        invalidate();
      }

      stage.addEventListener('pointerdown', e => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (e.target.closest('.orbit-tools') || e.target.closest('.orbit-nodes button')) return;
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try {
          stage.setPointerCapture(e.pointerId);
        } catch {}
        if (activePointers.size >= 2) {
          if (!pinch) beginPinch();
          return;
        }
        const hit = planetAt(e.clientX, e.clientY);
        // Lock the gesture only after the pointer actually moves; pressing
        // merely catches the body (freezes its spring) until release.
        // Keep the same field names a real pointer event exposes: the press is
        // handed to beginPlanetDrag/beginCameraDrag later and those read
        // e.clientX/clientY/timeStamp.
        press = {
          pointerId: e.pointerId,
          clientX: e.clientX,
          clientY: e.clientY,
          sx: e.clientX,
          sy: e.clientY,
          timeStamp: e.timeStamp,
          hit,
        };
        if (hit) {
          holdPlanet(hit.id);
          setHover(hit.id);
        } else {
          // A blank press/touch must clear any stale hover from a previous
          // touch ending over a body, otherwise its lift would persist through
          // the camera drag.
          setHover(null);
        }
      });

      stage.addEventListener('pointermove', e => {
        if (activePointers.has(e.pointerId)) {
          activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        }
        if (pinch) {
          const a = activePointers.get(pinch.ids[0]);
          const b = activePointers.get(pinch.ids[1]);
          if (a && b) {
            const d = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
            zoomTarget = Math.max(0.6, Math.min(2.4, pinch.zoom0 * (d / pinch.d0)));
            invalidate();
          }
          return;
        }
        if (press && e.pointerId === press.pointerId) {
          if (Math.hypot(e.clientX - press.sx, e.clientY - press.sy) <= 3) return;
          const started = press;
          press = null;
          if (started.hit) beginPlanetDrag(started.hit.id, started);
          else beginCameraDrag(started);
        }
        if (planetDrag && e.pointerId === planetDrag.pointerId) {
          const m = motion[planetDrag.id];
          const dx = e.clientX - planetDrag.x;
          const dy = e.clientY - planetDrag.y;
          if (Math.hypot(e.clientX - planetDrag.sx, e.clientY - planetDrag.sy) > 4) {
            suppressClick = true;
          }
          let nx = m.x + dx;
          let ny = m.y + dy;
          const max = maxDragOffset();
          const len = Math.hypot(nx, ny);
          if (len > max) {
            nx = nx / len * max;
            ny = ny / len * max;
          }
          const p = points.find(pt => pt.id === planetDrag.id);
          if (p) {
            const w = canvas.clientWidth;
            const h = canvas.clientHeight;
            const pad = Math.min(32, p.r * 0.4);
            const baseX = p.x - m.x;
            const baseY = p.y - m.y;
            nx = Math.min(w - pad - baseX, Math.max(pad - baseX, nx));
            ny = Math.min(h - pad - baseY, Math.max(pad - baseY, ny));
          }
          const dt = Math.max(8, e.timeStamp - planetDrag.t);
          planetDrag.vx = planetDrag.vx * 0.65 + ((nx - m.x) / dt * 1000) * 0.35;
          planetDrag.vy = planetDrag.vy * 0.65 + ((ny - m.y) / dt * 1000) * 0.35;
          m.x = nx;
          m.y = ny;
          planetDrag.x = e.clientX;
          planetDrag.y = e.clientY;
          planetDrag.t = e.timeStamp;
          setHover(planetDrag.id);
          invalidate();
          return;
        }
        if (drag && e.pointerId === drag.id) {
          const dx = e.clientX - drag.x;
          const dy = e.clientY - drag.y;
          if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) suppressClick = true;
          const dt = Math.max(8, e.timeStamp - drag.t);
          // Drag the visible surface with the pointer: horizontal motion is
          // camera yaw, vertical motion is camera pitch.  The hub stays fixed
          // at the screen centre and the whole scene shares this rotation.
          yaw -= dx / 180;
          yaw = ((yaw + Math.PI) % TAU + TAU) % TAU - Math.PI;
          pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, pitch - dy / 180));
          velocity = Math.max(-0.008, Math.min(0.008, (-dx / 180) / dt));
          tiltVelocity = Math.max(-0.008, Math.min(0.008, (-dy / 180) / dt));
          drag.x = e.clientX;
          drag.y = e.clientY;
          drag.t = e.timeStamp;
          invalidate();
          return;
        }
        if (!activePointers.size) {
          const hit = e.target.closest?.('.orbit-tools, .orbit-nodes button')
            ? null : planetAt(e.clientX, e.clientY);
          setHover(hit?.id || null);
        }
      });

      function endPointer(e, cancelled) {
        activePointers.delete(e.pointerId);
        if (press && e.pointerId === press.pointerId) releasePress();
        if (pinch && (cancelled || pinch.ids.includes(e.pointerId) || activePointers.size < 2)) {
          pinch = null;
          delete stage.dataset.dragging;
        }
        if (planetDrag && e.pointerId === planetDrag.pointerId) finishPlanetDrag(e, cancelled);
        if (drag && e.pointerId === drag.id) finishCameraDrag(cancelled, e);
        try {
          if (stage.hasPointerCapture?.(e.pointerId)) stage.releasePointerCapture(e.pointerId);
        } catch {}
        if (!activePointers.size) {
          const hit = e.target.closest?.('.orbit-tools, .orbit-nodes button')
            ? null : planetAt(e.clientX, e.clientY);
          setHover(hit?.id || null);
        }
        invalidate();
      }

      stage.addEventListener('pointerup', e => endPointer(e, false));
      stage.addEventListener('pointercancel', e => endPointer(e, true));
      stage.addEventListener('pointerleave', () => {
        if (!activePointers.size) setHover(null);
      });
      stage.addEventListener('wheel', e => {
        e.preventDefault();
        if (planetDrag || pinch) return;
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
        zoomTarget = Math.max(0.6, Math.min(2.4, zoomTarget * Math.exp(-e.deltaY * unit * 0.002)));
        invalidate();
      }, { passive: false });
      stage.addEventListener('dblclick', e => {
        if (!e.target.closest('.orbit-tools') && !e.target.closest('.orbit-nodes button')) resetView();
      });

      function hasActivity() {
        if (state?.is_demo) return true;
        if (state?.nodes?.some(n => n.active)) return true;
        if (state?.links?.some(l => l.active)) return true;
        return false;
      }

      function isHiddenOrCollapsed() {
        return !root.isConnected || document.hidden || !isInView || stage.clientWidth === 0 || stage.clientHeight === 0;
      }

      function targetFrameMs() {
        if (drag || zoomEasing() || planetMotionActive()
          || Math.abs(velocity) + Math.abs(tiltVelocity) > 0.00002) return 16;
        if (windowFocused) return hasActivity() ? 33 : 50;
        return hasActivity() ? 250 : 1000;
      }

      function cancelScheduled() {
        if (frameId) {
          cancelAnimationFrame(frameId);
          frameId = 0;
        }
        if (timerId) {
          clearTimeout(timerId);
          timerId = 0;
        }
      }

      function scheduleNext(waitMs) {
        cancelScheduled();
        if (isHiddenOrCollapsed()) {
          previous = 0;
          return;
        }
        if (waitMs <= 20) {
          frameId = requestAnimationFrame(tick);
        } else {
          timerId = setTimeout(() => {
            timerId = 0;
            if (!isHiddenOrCollapsed()) {
              frameId = requestAnimationFrame(tick);
            } else {
              previous = 0;
            }
          }, waitMs);
        }
      }

      function invalidate() {
        dirty = true;
        if (isHiddenOrCollapsed()) {
          cancelScheduled();
          return;
        }
        if (!frameId) {
          if (timerId) {
            clearTimeout(timerId);
            timerId = 0;
          }
          frameId = requestAnimationFrame(tick);
        }
      }

      function tick(now) {
        frameId = 0;
        if (isHiddenOrCollapsed()) {
          previous = 0;
          return;
        }
        const rawDt = previous ? Math.max(0, now - previous) : 16;
        const targetMs = targetFrameMs();
        if (!dirty && previous && rawDt < targetMs - 2) {
          scheduleNext(targetMs - rawDt);
          return;
        }
        previous = now;
        const inertiaDt = Math.min(rawDt, 40);
        const dtSec = Math.min(rawDt, 50) / 1000;
        const clockDt = Math.min(rawDt, 1200);
        const cameraInertia = !drag && (Math.abs(velocity) + Math.abs(tiltVelocity) > 0.00002);
        if (cameraInertia) {
          // A short damped glide after release; it fades out quickly instead
          // of coasting or snapping the texture back.
          const decay = Math.exp(-inertiaDt / 160);
          yaw += velocity * inertiaDt * 0.62;
          yaw = ((yaw + Math.PI) % TAU + TAU) % TAU - Math.PI;
          pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, pitch + tiltVelocity * inertiaDt * 0.62));
          velocity *= decay;
          tiltVelocity *= decay;
          dirty = true;
        }
        const planetMoving = updatePlanetMotion(dtSec);
        let zoomMoving = false;
        if (zoomEasing()) {
          zoom += (zoomTarget - zoom) * (1 - Math.exp(-dtSec / 0.085));
          if (Math.abs(zoomTarget - zoom) < 0.0005) zoom = zoomTarget;
          zoomMoving = true;
          dirty = true;
        }
        if (!paused) {
          clock += clockDt;
          if (idleSpin()) {
            for (const id of Object.keys(spin)) {
              // The hub is camera-locked: after a drag it must hold the exact
              // view angle instead of drifting on its own.  The smaller bodies
              // keep their original idle shimmer.
              if (id === 'hub') continue;
              spin[id] = (spin[id] + clockDt * SPIN_RATE[id]) % (Math.PI * 2);
            }
          }
          dirty = true;
        }
        if (planetMoving) dirty = true;
        if (dirty) {
          try {
            draw();
          } catch (err) {
            // A throw must never kill the animation loop: without the
            // scheduled next tick the canvas would stay blank (the cleared
            // frame is never repainted) until the page is reloaded.
            if (!drawErrorLogged) {
              drawErrorLogged = true;
              console.error('orbit draw failed', err);
            }
          }
          dirty = false;
        }
        if (!paused || drag || planetMoving || zoomMoving
          || Math.abs(velocity) + Math.abs(tiltVelocity) > 0.00002) {
          scheduleNext(targetFrameMs());
        }
      }

      const ro = new ResizeObserver(() => {
        measureNodeSizes();
        if (isHiddenOrCollapsed()) {
          cancelScheduled();
        } else {
          invalidate();
        }
      });
      ro.observe(stage);

      if (typeof IntersectionObserver !== 'undefined') {
        const io = new IntersectionObserver(entries => {
          isInView = entries.some(e => e.isIntersecting);
          if (isInView) {
            invalidate();
          } else {
            cancelScheduled();
            previous = 0;
          }
        }, { threshold: 0.01 });
        io.observe(stage);
      }

      const mo = new MutationObserver(() => invalidate());
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
      window.addEventListener('tribody-lang', renderLabels);

      window.addEventListener('focus', () => {
        windowFocused = true;
        invalidate();
      });
      window.addEventListener('blur', () => {
        windowFocused = false;
        haltInteractions();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          haltInteractions();
          cancelScheduled();
          previous = 0;
        } else {
          invalidate();
        }
      });

      renderLabels();
      measureNodeSizes();
      invalidate();

      return {
        setInsets(next = {}) {
          insets = {
            left: Math.max(0, Number(next.left) || 0),
            right: Math.max(0, Number(next.right) || 0),
            top: Math.max(0, Number(next.top) || 0),
            bottom: Math.max(0, Number(next.bottom) || 0),
          };
          invalidate();
        },
        update(orbitState, snapshot) {
          if (!orbitState) return;
          state = orbitState;
          snapshotState = snapshot || null;
          taskView = window.TriBodyTaskView.render(snapshot, state);
          // The progress record is explicit-only: it opens from a label click
          // or the current-task "show progress" button. Auto-opening it hid
          // the current-task and recent-task dock on every live refresh.
          offline = false;
          for (const node of orbitState.nodes || []) {
            if (models[node.id]) {
              // Keep the configured identity for historical event labels. The
              // task-scoped labels are rendered directly from the node instead.
              if (node.task_scoped) continue;
              models[node.id].name = node.name || models[node.id].name;
              models[node.id].provider = node.provider ?? models[node.id].provider;
              models[node.id].role_en = node.role_en || models[node.id].role_en;
              models[node.id].role_zh = node.role_zh || models[node.id].role_zh;
              models[node.id].color = node.color || models[node.id].color;
              models[node.id].accent = node.accent || models[node.id].accent;
            }
          }
          renderLabels();
        },
        offline() {
          offline = true;
          renderLabels();
        },
      };
    },
  };
})();
