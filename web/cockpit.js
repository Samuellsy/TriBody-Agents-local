/* TriBody Web App Cockpit controller:
 * Full-page Three-Body supervision + Web-App Menu-Bar Dropdown + iPad LAN modal + ⌘K palette.
 * Deliberately excludes per-agent direct-chat steering so supervision stays crisp and uncluttered.
 */
(() => {
  'use strict';

  const i18n = window.TriBodyI18n;
  const t = k => i18n.t(k);
  const modelUsage = window.TriBodyModelUsage;
  const $ = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const compact = n => Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 }).format(n || 0);

  let state = null;
  let rawState = null;
  let tokenDays = 7;
  let filterStatus = 'all';
  let filterRole = '';
  let filterQuery = '';
  let filterProject = '';
  let activeTab = 'overview';
  let railCat = 'overview';
  let railOpen = false;
  let dockOpen = true;
  let openModelId = '';
  let recentShowAll = false;
  let recentDetailId = null;
  let recentScroll = 0;
  let lastRailHtml = '';
  let lastRecentHtml = '';
  let pollTimer = 0;
  let toastTimer = 0;
  let inspectedTask = null;
  let cmdItems = [];
  let lastAdvice = null;
  let adviceTimer = 0;

  try {
    railOpen = localStorage.getItem('tribody-rail-open') === '1';
    const savedDock = localStorage.getItem('tribody-dock-open');
    dockOpen = savedDock === null ? window.innerWidth > 980 : savedDock === '1';
  } catch {
    railOpen = false;
    dockOpen = window.innerWidth > 980;
  }

  const savedTheme = localStorage.getItem('tribody-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.dataset.theme = savedTheme;
  }

  const orbitScene = window.TriBodyOrbit.mount($('orbitMount'), { standalone: false });

  function cameraInsets() {
    const w = window.innerWidth;
    if (w <= 700) return { left: 16, right: 16, top: 66, bottom: 50 };
    // Reserve the right dock's width plus its toggle gutter on desktop.
    // These are fixed worst-case values: rail and dock toggles only show/hide
    // overlays, so the camera fit and its centre never move when they open.
    if (w <= 980) return { left: 64, right: 76, top: 70, bottom: 56 };
    // Fixed worst-case chrome widths: toggling either rail or dock must not
    // change the camera fit, so the planet keeps the exact same screen size.
    return { left: 64, right: 408, top: 74, bottom: 56 };
  }
  function syncCameraInset() {
    orbitScene.setInsets?.(cameraInsets());
  }
  syncCameraInset();
  window.addEventListener('resize', syncCameraInset, { passive: true });

  const STATUS_LABEL = {
    ok: () => local('在线', 'Live'),
    stale: () => local('数据过期', 'Stale'),
    expired: () => local('已过期', 'Expired'),
    unavailable: () => local('无数据', 'No data'),
    idle: () => local('空闲', 'Idle'),
  };
  const statusText = status => (STATUS_LABEL[status] || (() => local('未知', 'Unknown')))();

  function setTip(el, key) {
    if (!el) return;
    const text = t(key);
    el.dataset.tip = text;
    el.setAttribute('title', text);
    if (el.closest('#rail')) { el.setAttribute('aria-label', text); el.removeAttribute('title'); }
  }

  function applyChromeState() {
    const rail = $('rail');
    if (!rail) return;
    const detail = railOpen && railCat !== 'overview';
    rail.dataset.page = detail ? railCat : 'overview';
    $('railNav').hidden = detail;
    $('railDetail').hidden = !detail;
    $('railBack').hidden = !detail;
    rail.querySelector('.rail-bottom').hidden = detail;
    rail.classList.toggle('is-open', railOpen);
    document.body.classList.toggle('rail-open', railOpen);
    document.querySelectorAll('[data-rail]').forEach(el => {
      el.setAttribute('aria-pressed', String(el.dataset.rail === railCat));
    });
    $('railToggle')?.setAttribute('aria-expanded', String(railOpen));
    document.body.classList.toggle('dock-collapsed', !dockOpen);
    $('rightDock').classList.toggle('is-collapsed', !dockOpen);
    $('dockToggle').setAttribute('aria-expanded', String(dockOpen));
    setTip($('dockToggle'), dockOpen ? 'dockCollapse' : 'dockExpand');
  }
  applyChromeState();

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      cache: 'no-store',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function formatAgo(iso) {
    if (!iso) return '—';
    const sec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
    if (!Number.isFinite(sec)) return '—';
    if (sec < 60) return `${sec}s`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m`;
    return `${Math.floor(sec / 3600)}h`;
  }

  function fmtNum(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return new Intl.NumberFormat(i18n.getLang() === 'zh' ? 'zh-CN' : 'en', { maximumFractionDigits: 0 }).format(n);
  }

  function fmtDuration(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
    const min = Math.floor(ms / 60000);
    if (min < 60) return `${min}m`;
    const h = Math.floor(min / 60);
    return `${h}h ${String(min % 60).padStart(2, '0')}m`;
  }

  const statusLabel = s => ({
    in_progress: t('statusInProgress'),
    review: t('statusReview'),
    done: t('statusDone'),
    blocked: t('statusBlocked'),
  }[s] || s || '—');

  const stageLabel = s => ({
    intake: t('stageIntake'),
    plan: t('stagePlan'),
    execute: t('stageExecute'),
    review: t('stageReview'),
    done: t('stageDone'),
  }[s] || s || '—');

  const practical = () => state?.practical || {};
  const taskReport = id => practical()?.cost?.by_task?.[id] || null;
  const statusRank = { high: 0, medium: 1, low: 2 };

  function anomalyHtml(rows, limit = 20) {
    const list = (rows || []).slice(0, limit);
    if (!list.length) return `<p class="empty-note">${local('当前没有可处理异常。', 'No actionable alerts right now.')}</p>`;
    return `<div class="anomaly-list">${list.map(a => `
      <article class="anomaly-row" data-severity="${esc(a.severity || 'medium')}">
        <div class="anomaly-main">
          <span class="anomaly-kind">${esc(a.kind)}</span>
          <strong>${esc(a.title || a.task_id || '')}</strong>
          <p>${esc(i18n.getLang() === 'zh' ? a.reason_zh : a.reason_en)}</p>
          <small>${esc(i18n.getLang() === 'zh' ? a.suggestion_zh : a.suggestion_en)}</small>
        </div>
        <div class="anomaly-actions">
          ${a.task_id ? `<button type="button" data-inspect-task="${esc(a.task_id)}">${t('inspectBtn')}</button>` : ''}
          <button type="button" data-anomaly-ack="${esc(a.id)}">${local('确认', 'Acknowledge')}</button>
          <button type="button" data-anomaly-ignore="${esc(a.id)}">${local('暂时忽略', 'Ignore 30m')}</button>
        </div>
      </article>
    `).join('')}</div>`;
  }

  function renderOverviewPanels() {
    const anomalies = practical()?.anomalies || [];
    $('anomalyCount').textContent = `${anomalies.length}`;
    $('overviewAnomalies').innerHTML = anomalyHtml(anomalies, 6);
    $('automationAnomalies').innerHTML = anomalyHtml(anomalies, 40);

    const attentionTasks = (state?.tasks || []).filter(task => task.status === 'review' || task.status === 'blocked');
    $('acceptanceList').innerHTML = attentionTasks.length
      ? `<div class="table-wrap"><table class="task-table"><thead><tr><th>Task</th><th>Project</th><th>Source</th><th>${local('原因', 'Why')}</th><th>Updated</th><th></th></tr></thead><tbody>
        ${attentionTasks.map(task => `<tr>
          <td><strong>${esc(task.title)}</strong><small>${esc(task.task_id)}</small></td>
          <td>${esc(task.project)}</td>
          <td>${esc(isDirectTask(task) ? sourceLabel(task) : task.owner)}</td>
          <td>${esc(taskAttentionReason(task))}</td>
          <td>${formatAgo(task.updated_at)}</td>
          <td><button type="button" data-inspect-task="${esc(task.task_id)}">${t('inspectBtn')}</button></td>
        </tr>`).join('')}
      </tbody></table></div>`
      : `<p class="empty-note">${local('没有需要处理的任务。', 'Nothing needs your attention.')}</p>`;

    const recent = (state?.tasks || []).slice()
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      .slice(0, 10);
    $('recentTasks').innerHTML = recent.length
      ? `<div class="table-wrap"><table class="task-table"><thead><tr><th>Task</th><th>Project</th><th>Status</th><th>Progress</th><th>Cost</th><th>Updated</th><th></th></tr></thead><tbody>
        ${recent.map(task => {
          const report = taskReport(task.task_id);
          const pct = report?.progress?.pct ?? task.progress;
          const tokens = report?.cost?.available ? fmtNum(report.cost.tokens.total) : '—';
          return `<tr>
            <td><strong>${esc(task.title)}</strong><small>${esc(task.task_id)}</small></td>
            <td>${esc(task.project)}</td>
            <td><span class="badge" data-status="${esc(task.status)}">${esc(statusLabel(task.status))}</span></td>
            <td>${esc(String(pct ?? '—'))}%</td>
            <td>${tokens}</td>
            <td>${formatAgo(task.updated_at)}</td>
            <td><button type="button" data-inspect-task="${esc(task.task_id)}">${t('inspectBtn')}</button></td>
          </tr>`;
        }).join('')}
      </tbody></table></div>`
      : `<p class="empty-note">${t('tasksEmpty')}</p>`;
  }

  function contextTrend() {
    const key = 'tribody-context-samples-v1';
    let rows = [];
    try { rows = JSON.parse(localStorage.getItem(key) || '[]'); } catch { rows = []; }
    rows = Array.isArray(rows) ? rows.filter(row => row && Number.isFinite(row.at)) : [];
    const astra = modelUsage.contextSummary?.('astra') || {};
    const v4 = modelUsage.contextSummary?.('v4') || {};
    const now = Date.now();
    const last = rows[rows.length - 1];
    if (!last || now - last.at >= 30000) {
      rows.push({
        at: now,
        astra_pct: typeof astra.context_pct === 'number' ? astra.context_pct : null,
        v4_pct: typeof v4.context_pct === 'number' ? v4.context_pct : null,
        hub_pct: (state?.orbit?.nodes || []).find(n => n.id === 'hub')?.display_primary_pct ?? null,
        advisor_pct: (state?.orbit?.nodes || []).find(n => n.id === 'advisor')?.display_primary_pct ?? null,
      });
    }
    rows = rows.filter(row => now - row.at <= 3600000).slice(-120);
    try { localStorage.setItem(key, JSON.stringify(rows)); } catch {}
    const recent = rows.filter(row => now - row.at <= 3600000);
    const first = recent[0];
    const lastRow = recent[recent.length - 1];
    const spanMin = first && lastRow ? Math.max(0, (lastRow.at - first.at) / 60000) : 0;
    const sufficient = recent.length >= 4 && spanMin >= 10;
    const delta = (keyName) => {
      if (!sufficient) return null;
      const a = first?.[keyName];
      const b = lastRow?.[keyName];
      return typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)
        ? Math.round((a - b) * 10) / 10 : null;
    };
    const contextKey = astra.available ? 'astra_pct' : (v4.available ? 'v4_pct' : null);
    const contextDelta = (keyName) => {
      if (!sufficient || !keyName) return null;
      const a = first?.[keyName];
      const b = lastRow?.[keyName];
      return typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)
        ? Math.round((b - a) * 10) / 10 : null;
    };
    return {
      samples: recent.length,
      span_min: Math.round(spanMin),
      sufficient,
      quota_delta: { hub: delta('hub_pct'), advisor: delta('advisor_pct') },
      context_delta: contextDelta(contextKey),
      context_delta_model: contextKey,
    };
  }

  function contextViewModel() {
    const summary = modelUsage.contextSummary?.('astra') || { available: false };
    const v4 = modelUsage.contextSummary?.('v4') || { available: false };
    const trend = contextTrend();
    const threshold = practical()?.settings?.thresholds?.context_alert_pct ?? 85;
    // Astra is primary; if it has no context at all, a present DeepSeek value
    // still drives the warning instead of hiding a real pressure signal.
    const pressureContext = typeof summary.context_pct === 'number' ? summary : v4;
    const contextHigh = typeof pressureContext.context_pct === 'number' && pressureContext.context_pct >= threshold;
    const quotaRising = trend.sufficient && ((trend.quota_delta.hub || 0) >= 10 || (trend.quota_delta.advisor || 0) >= 10);
    const contextRising = trend.sufficient && typeof trend.context_delta === 'number' && trend.context_delta >= 5;
    return { summary, v4, trend, threshold, warn: contextHigh || quotaRising || contextRising, contextRising, quotaRising };
  }

  function renderContextPanels() {
    const vm = contextViewModel();
    const { summary, v4, trend } = vm;
    const contextSource = summary.context_source === 'server'
      ? local('本机只读数值补充', 'local read-only numeric supplement')
      : summary.context_source === 'collector'
        ? local('采集器', 'collector')
        : local('未提供', 'unavailable');
    const trendDelta = trend.sufficient && typeof trend.context_delta === 'number'
      ? ` · ${trend.context_delta >= 0 ? '+' : ''}${trend.context_delta}%`
      : '';
    const v4Context = typeof v4.context_pct === 'number' || typeof v4.context_tokens === 'number';
    const html = `
      <div class="context-grid">
        <div><span>${local('Astra 最近上下文', 'Astra recent context')}</span><b>${typeof summary.context_pct === 'number' ? `${summary.context_pct}%${trendDelta}` : local('未知', 'Unknown')}</b><small>${typeof summary.context_pct === 'number' ? `${fmtNum(summary.context_tokens)} / ${fmtNum(summary.context_window)}${summary.context_estimated ? local(' · 估算', ' · estimated') : ''} · ${contextSource}` : local('Astra last_token_usage/model_context_window 未提供', 'Astra last_token_usage/model_context_window unavailable')}</small></div>
        ${v4Context ? `<div><span>${local('DeepSeek 上下文', 'DeepSeek context')}</span><b>${typeof v4.context_pct === 'number' ? `${v4.context_pct}%` : local('未知', 'Unknown')}</b><small>${typeof v4.context_tokens === 'number' ? `${fmtNum(v4.context_tokens)} / ${fmtNum(v4.context_window)}${v4.context_estimated ? local(' · 估算', ' · estimated') : ''}` : local('有数据但缺窗口', 'data without window')}</small></div>` : ''}
        <div><span>${local('Astra 会话累计', 'Astra session cumulative')}</span><b>${fmtNum(summary.session_cumulative_tokens)}</b><small>${local('累计不等于当前窗口占用', 'Cumulative is not window usage')}</small></div>
        <div><span>${local('Astra 缓存命中', 'Astra cache hit')}</span><b>${typeof summary.cache_hit_pct === 'number' ? `${summary.cache_hit_pct}%` : '—'}</b><small>${fmtNum(summary.cache_read_tokens)} ${local('缓存读取', 'cache read')}</small></div>
        <div><span>${local('近一小时额度消耗', 'Last-hour quota delta')}</span><b>${trend.sufficient ? `${trend.quota_delta.hub ?? '—'}% / ${trend.quota_delta.advisor ?? '—'}%` : local('样本不足', 'Not enough samples')}</b><small>${trend.samples} ${local('个样本', 'samples')} · ${trend.span_min}m</small></div>
      </div>
      ${vm.warn ? `<div class="context-warn-inline">${local('成本或上下文正在收紧。建议开新会话，并用当前任务的一键交接摘要带入已验证结论。', 'Cost or context is tightening. Start a new session and carry over the current task handoff.')}<button type="button" data-open-handoff="1">${local('打开当前任务交接', 'Open current handoff')}</button></div>` : ''}
      <p class="empty-note">${local('Astra 优先：token_count 的 last_token_usage 对 model_context_window 为估算占用；旧采集器缺字段时由本机只读数值补充。额度趋势只在样本充足时显示，不拿累计冒充窗口。', 'Astra first: last_token_usage over model_context_window is estimated occupancy; when the resident collector is old, a local read-only numeric supplement fills the gap. Cumulative is never shown as window usage.')}</p>
    `;
    $('contextPanel').innerHTML = html;
    $('modelContextPanel').innerHTML = html;
    $('contextWarn').hidden = !vm.warn;
    $('contextWarn').innerHTML = vm.warn
      ? `<strong>${local('上下文/成本预警', 'Context / cost warning')}</strong><span>${local('建议开新会话并交接当前任务；不会自动中断任何执行。', 'Start a new session and hand off the current task; nothing is interrupted.')}</span><button type="button" data-open-handoff="1">${local('交接当前任务', 'Hand off current task')}</button>`
      : '';
  }

  function showBrief(host, task, full = false) {
    const allowed = state && !state.is_demo && !state.read_only_client;
    return window.TriBodyBrief.show($(host), allowed ? task : null, api, full);
  }

  function showCostBrief() {
    const task = state?.tasks?.find(item => item.task_id === $('costTaskSelect').value);
    showBrief('costBrief',task,true);
  }

  function renderCosts() {
    const reports = practical()?.cost?.reports || [];
    const projects = Array.from(new Set((state?.tasks || []).map(task => task.project || 'default'))).sort();
    const selectedProject = $('costProjectSelect').value || '';
    const filtered = selectedProject ? reports.filter(row => row.project === selectedProject) : reports;
    const selectedTask = $('costTaskSelect').value || filtered[0]?.task_id || '';
    const report = filtered.find(row => row.task_id === selectedTask) || filtered[0] || null;
    $('costProjectSelect').innerHTML = `<option value="">${local('全部项目', 'All projects')}</option>${projects.map(p => `<option value="${esc(p)}" ${p === selectedProject ? 'selected' : ''}>${esc(p)}</option>`).join('')}`;
    $('costTaskSelect').innerHTML = filtered.length
      ? filtered.map(row => `<option value="${esc(row.task_id)}" ${row.task_id === selectedTask ? 'selected' : ''}>${esc(row.task_id)} · ${esc(row.title)}</option>`).join('')
      : `<option value="">${local('暂无任务', 'No task')}</option>`;
    const form = $('costRecordForm');
    if (form) {
      form.elements.task_id.innerHTML = (state?.tasks || []).map(task => `<option value="${esc(task.task_id)}">${esc(task.task_id)} · ${esc(task.title)}</option>`).join('') || `<option value="">—</option>`;
    }
    $('costEmpty').hidden = !!report;
    if (!report) {
      $('costEmpty').textContent = local('还没有可展示的任务成本。先从任务中心创建任务，或通过 CLI/API 补录实测用量。费率入口：data/config.json → pricing（currency + unit + rates）。', 'No task cost yet. Create a task or supplement measured usage via CLI/API. Rate setup: data/config.json → pricing (currency + unit + rates).');
      $('costSummaryCards').innerHTML = '';
      $('costRoleTable').innerHTML = '';
      $('costHistory').innerHTML = '';
      $('costExecutorTable').innerHTML = '';
      return;
    }
    const c = report.cost;
    const fee = c.fee;
    const feeText = fee.available ? `${fee.amount} ${fee.currency || ''}` : local('未配置费率', 'No rate configured');
    const codexSession = c.codex_session || {};
    const codexSessionText = codexSession.available
      ? `${fmtNum(codexSession.delta_tokens)} tokens`
      : local('未知', 'Unknown');
    const codexSessionNote = codexSession.available
      ? local('会话估算 · 并发/切换/重置未知', 'session estimate · concurrency/switch/reset unknown')
      : local('无成对 Codex 数字，不伪造', 'no paired Codex numbers; not fabricated');
    $('costSummaryCards').innerHTML = `
      <div><span>${local('任务实测', 'Task measured')}</span><b>${c.available ? fmtNum(c.tokens.total) : local('未知', 'Unknown')}</b><small>${esc(c.quality)}</small></div>
      <div><span>${local('会话累计', 'Session cumulative')}</span><b>${fmtNum(c.session_cumulative_tokens)}</b><small>${local('不等于本任务实测', 'not the same as task measurement')}</small></div>
      <div><span>${local('Astra 会话差值', 'Astra session delta')}</span><b>${codexSessionText}</b><small>${esc(codexSessionNote)}</small></div>
      <div><span>${local('费用', 'Fee')}</span><b>${esc(feeText)}</b><small>${esc(fee.unit || '')} · ${local('缓存不重复计费', 'cache read is not double-billed')}</small></div>
      <div><span>${local('耗时 / 等待', 'Exec / wait')}</span><b>${fmtDuration(report.durations.exec_ms)} / ${fmtDuration(report.durations.wait_ms)}</b><small>${esc(report.durations.quality)}</small></div>
      <div><span>${local('返工 / 介入', 'Rework / interventions')}</span><b>${esc(String(report.rework_count))} / ${esc(String(report.interventions))}</b><small>${esc(report.first_acceptance.label_zh)}</small></div>
    `;
    const tokenRow = (label, row) => `<tr><td>${esc(label)}</td><td>${fmtNum(row.tokens.input)}</td><td>${fmtNum(row.tokens.cache_read)}</td><td>${fmtNum(row.tokens.non_cached)}</td><td>${fmtNum(row.tokens.output)}</td><td><strong>${fmtNum(row.tokens.total)}</strong></td><td>${row.records}</td></tr>`;
    $('costRoleTable').innerHTML = `
      <table class="task-table"><thead><tr><th>${local('角色/阶段', 'Role/phase')}</th><th>${local('输入', 'Input')}</th><th>${local('缓存读取', 'Cache read')}</th><th>${local('非缓存', 'Non-cached')}</th><th>${local('输出', 'Output')}</th><th>${local('总量', 'Total')}</th><th>${local('记录', 'Records')}</th></tr></thead><tbody>
        ${Object.entries(c.by_role).map(([role, row]) => tokenRow(role, row)).join('')}
        ${Object.entries(c.by_phase).map(([phase, row]) => tokenRow(`${local('阶段', 'Phase')} · ${phase}`, row)).join('')}
      </tbody></table>
      <p class="empty-note">${local('额度', 'Quota')}: ${esc(c.quota.source)} ${c.quota.exact ? local('（任务上报）', '(reported)') : local('（账户差值估算，不作精确值）', '(account delta, estimate only)')} ${esc(JSON.stringify(c.quota.delta_pct || {}))}</p>`;
    $('costHistory').innerHTML = reports.length
      ? `<table class="task-table"><thead><tr><th>Task</th><th>Project</th><th>${local('总量', 'Total')}</th><th>${local('耗时', 'Duration')}</th><th>R</th><th>${local('首次验收', 'First review')}</th></tr></thead><tbody>
        ${reports.map(row => `<tr><td><button type="button" class="link-btn" data-cost-task="${esc(row.task_id)}">${esc(row.task_id)}</button><small>${esc(row.title)}</small></td><td>${esc(row.project)}</td><td>${row.cost.available ? fmtNum(row.cost.tokens.total) : '—'}</td><td>${fmtDuration(row.durations.total_ms)}</td><td>${row.rework_count}</td><td>${esc(row.first_acceptance.label_zh)}</td></tr>`).join('')}
      </tbody></table>
      ${(practical()?.cost?.projects || []).map(p => `<p class="empty-note">${esc(p.project)} · ${p.tasks} ${local('任务', 'tasks')} · ${p.done} ${local('完成', 'done')} · ${p.rework} R · ${fmtNum(p.measured_tokens)} tokens · ${fmtDuration(p.measured_duration_ms)}</p>`).join('')}`
      : `<p class="empty-note">${local('暂无历史。', 'No history yet.')}</p>`;
    const execRows = {};
    for (const row of filtered) {
      const key = row.executor || 'unknown';
      const agg = execRows[key] || (execRows[key] = { executor: key, tasks: 0, done: 0, rework: 0, duration: 0, tokens: 0, unmeasured: 0 });
      agg.tasks += 1;
      if (row.status === 'done') agg.done += 1;
      agg.rework += Number(row.rework_count || 0);
      if (row.durations?.quality === 'measured' && row.durations?.total_ms) agg.duration += row.durations.total_ms;
      else agg.unmeasured += 1;
      if (row.cost?.available) agg.tokens += Number(row.cost.tokens?.total || 0);
    }
    $('costExecutorTable').innerHTML = `<table class="task-table"><thead><tr><th>Executor</th><th>${local('任务', 'Tasks')}</th><th>${local('完成', 'Done')}</th><th>R</th><th>${local('实测耗时', 'Measured duration')}</th><th>${local('实测总量', 'Measured tokens')}</th><th>${local('未测', 'Unmeasured')}</th></tr></thead><tbody>
      ${Object.values(execRows).sort((a, b) => (b.done - a.done) || (a.executor.localeCompare(b.executor))).map(row => `<tr><td>${esc(row.executor)}</td><td>${row.tasks}</td><td>${row.done}</td><td>${row.rework}</td><td>${fmtDuration(row.duration)}</td><td>${fmtNum(row.tokens)}</td><td>${row.unmeasured}</td></tr>`).join('') || `<tr><td colspan="7">—</td></tr>`}
    </tbody></table>
    <p class="empty-note">${local('费率设置入口：data/config.json → pricing（currency + unit + rates，按每百万 token）。示例 {"pricing":{"currency":"USD","unit":"per_1m_tokens","rates":{"executor":{"input":1,"cache_read":0.1,"output":2}}}}；未配置时费用保持未知，不生成价格。', 'Rate setup: data/config.json → pricing (currency + unit + rates per 1M tokens). Example {"pricing":{"currency":"USD","unit":"per_1m_tokens","rates":{"executor":{"input":1,"cache_read":0.1,"output":2}}}}; without it the fee stays unknown and no price is invented.')}</p>`;
  }

  function renderModels() {
    const nodes = state?.orbit?.nodes || [];
    $('modelDetailGrid').innerHTML = nodes.map(node => {
      const activity = node.display_activity || {};
      const context = modelUsage.contextSummary?.(node.display_selected || 'v4');
      const contextText = typeof context?.context_pct === 'number'
        ? `${context.context_pct}%${context.context_estimated ? local(' 估算', ' est.') : ''}`
        : '—';
      const footer = `<div class="model-detail-foot">
        <span>${local('会话累计', 'Session')} ${fmtNum(activity.tokens)}</span>
        <span>${local('缓存', 'Cache')} ${fmtNum(activity.cache_read_tokens)}</span>
        <span>${local('上下文', 'Context')} ${contextText}</span>
      </div>`;
      return modelUsage.quotaCardHtml(node, { footer });
    }).join('');
  }

  function renderAutomationSettings() {
    const automation = practical()?.settings?.automation || {};
    const form = $('automationForm');
    if (!form) return;
    if (!form.contains(document.activeElement)) {
      form.elements.auto_accept.checked = !!automation.auto_accept;
      form.elements.auto_rework.checked = !!automation.auto_rework;
      form.elements.max_retries.value = automation.max_retries ?? 2;
    }
    const thresholds = practical()?.settings?.thresholds || {};
    const thresholdForm = $('thresholdForm');
    if (thresholdForm && !thresholdForm.contains(document.activeElement)) {
      for (const key of ['idle_minutes', 'repeat_failure_count', 'consecutive_rework', 'duration_over_estimate', 'low_quota_pct', 'context_alert_pct']) {
        if (thresholdForm.elements[key]) thresholdForm.elements[key].value = thresholds[key] ?? '';
      }
    }
  }

  function applyI18nStatic() {
    const lang = i18n.getLang();
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach(el => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll('[data-i18n-ph]').forEach(el => {
      el.placeholder = t(el.dataset.i18nPh);
    });
    document.querySelectorAll('[data-set-lang]').forEach(b => {
      b.setAttribute('aria-pressed', String(b.dataset.setLang === lang));
    });
    document.querySelectorAll('[data-tip-i18n]').forEach(el => setTip(el, el.dataset.tipI18n));
    applyChromeState();
    lastRailHtml = '';
    lastRecentHtml = '';
    if ($('logDialog')?.open) renderLogDialog();
    $('starterPromptBox').value = t('starterPrompt');
    if (rawState) {
      state = modelUsage.decorateSnapshot(rawState);
      renderAll();
    } else if (state) {
      renderAll();
    }
  }

  function renderRouting() {
    const lang = i18n.getLang();
    const routing = state?.routing || {};
    $('routingText').textContent = lang === 'zh' ? (routing.summary_zh || '') : (routing.summary_en || '');
    $('routingTier').textContent = (routing.tier || 'standard').replace(/_/g, ' ');
  }

  const taskForm = $('newTaskForm');
  const jointTag = '[Astra 6.3 + Opus 5.5]';
  const jointPending = task => task.owner === 'advisor' && task.notes?.startsWith(jointTag);
  const local = (zh, en) => i18n.getLang() === 'zh' ? zh : en;
  const activeScope = () => state?.task_scope?.active ? state.task_scope : null;
  const isDirectTask = task => ['codex', 'antigravity', 'neon'].includes(task?.initiator) && task?.executor === 'dsh';
  const sourceLabel = (task, zh = i18n.getLang() === 'zh') => {
    const source = task?.initiator === 'antigravity' || task?.initiator === 'neon' ? 'antigravity' : 'codex';
    return zh ? (source === 'codex' ? 'Codex 直派' : 'Antigravity 派单') : (source === 'codex' ? 'Codex direct' : 'Antigravity dispatch');
  };
  const reviewText = (review, zh) => review?.status === 'reviewed' && review?.evidence
    ? (zh ? '已审核' : 'Reviewed')
    : (zh ? '待评审' : 'Pending review');

  function renderTaskScope() {
    const el = $('taskScopeBanner');
    if (!el) return;
    const scope = activeScope();
    if (!scope) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    const zh = i18n.getLang() === 'zh';
    const review = scope.supervisor_review || {};
    // One compact chain instead of three prose lines: origin · roles · id.
    // Follow the live model selection (Hub Neon pairs with Astra + Opus), not
    // the static dispatch default.
    const mvRoles = state?.model_view?.roles;
    const chain = [
      mvRoles?.hub?.label || scope.roles?.hub?.provider || 'Astra',
      mvRoles?.executor?.label || scope.roles?.executor?.provider || 'DeepSeek',
      mvRoles?.advisor?.provider || scope.roles?.advisor?.provider || 'Carbon + Opus',
    ].join(' → ');
    const reviewed = review?.status === 'reviewed' && !!review?.evidence;
    el.hidden = false;
    el.title = chain;
    el.innerHTML = `
      <span class="task-scope-kicker">${esc(zh ? (scope.origin_zh || '直派') : (scope.origin_en || 'Task scope'))}</span>
      <span class="task-scope-task">${esc(scope.task_id)}</span>
      <span class="task-scope-state" data-state="${reviewed ? 'ok' : 'pending'}">${esc(reviewText(review, zh))}</span>
    `;
  }

  function syncAdvisor() {
    const joint = taskForm.elements.owner.value === 'advisor';
    $('advisorField').hidden = !joint;
    for (const key of ['track', 'stage']) taskForm.elements[key].disabled = joint;
  }
  taskForm.elements.owner.addEventListener('change', () => {
    const joint = taskForm.elements.owner.value === 'advisor';
    taskForm.elements.track.value = joint ? 'gate' : 'track2';
    taskForm.elements.stage.value = joint ? 'plan' : 'execute';
    syncAdvisor();
  });
  $('quotaGrid').addEventListener('click', e => {
    const btn = e.target.closest('[data-consult]');
    if (!btn || state?.read_only_client) return;
    taskForm.elements.owner.value = 'advisor';
    taskForm.elements.owner.dispatchEvent(new Event('change'));
    $('newTaskDialog').showModal();
  });

  function topSummaryHtml(node) {
    const zh = i18n.getLang() === 'zh';
    const windows = Array.isArray(node.display_windows) ? node.display_windows : [];
    const winHtml = windows.length
      ? windows.map(w => {
          const expired = w.expired || w.status === 'expired';
          const low = !expired && Number(w.remaining_pct) <= 15;
          const empty = !expired && Number(w.remaining_pct) <= 0;
          const label = w.window === 'weekly' ? (zh ? '周' : 'W') : w.window === 'balance' ? (zh ? '余额' : 'Bal') : w.window === '5h' ? '5h' : (w.window || '—');
          return `<span class="${expired ? 'is-empty' : empty ? 'is-empty' : low ? 'is-low' : ''}">${esc(label)} <b>${expired ? (zh ? '过期' : 'expired') : `${esc(String(w.remaining_pct))}%`}</b></span>`;
        }).join('')
      : `<span>${local('额度未知', 'quota unknown')}</span>`;
    const activity = node.display_activity || {};
    const status = node.display_status || 'unavailable';
    let activityText = node.display_idle
      ? local('空闲', 'Idle')
      : activity.running
        ? local('运行中', 'Running')
        : status === 'ok' ? local('待命', 'Standby') : statusText(status);
    if ((activity.running || node.display_idle) && activity.start) {
      const end = activity.end || (!activity.running ? (activity.last_event_at || activity.start) : null);
      const elapsed = Math.max(0, (end ? Date.parse(end) : Date.now()) - Date.parse(activity.start));
      const mins = Math.floor(elapsed / 60000);
      activityText += ` ${mins >= 60 ? `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}` : `${mins}m`}`;
    } else if (activity.last_event_at && (node.display_idle || status !== 'ok')) {
      activityText += ` ${formatAgo(activity.last_event_at)}`;
    }
    const alert = node.display_alert_window;
    let tone = 'ok';
    if (alert && Number(alert.remaining_pct) <= 0) tone = 'bad';
    else if (alert && Number(alert.remaining_pct) <= 15) tone = 'warn';
    else if (status === 'expired' || status === 'unavailable' || status === 'stale') tone = 'warn';
    const alertText = alert
      ? `${alert.window === 'weekly' ? (zh ? '周额度' : 'Weekly') : '5h'} ${esc(String(alert.remaining_pct))}%`
      : '';
    const selected = node.display_provider || node.display_name || node.id;
    const modelLine = selected;
    const modelHtml = modelUsage.renderProviderInline
      ? modelUsage.renderProviderInline(modelLine, node.display_selected)
      : esc(modelLine);
    const shortRole = zh
      ? ({ hub: '中枢', executor: '执行', advisor: '监工' }[node.id] || node.display_name || node.id)
      : ({ hub: 'Hub', executor: 'Exec', advisor: 'Sup' }[node.id] || node.display_name || node.id);
    return `<button type="button" class="top-model-summary" data-model-card-toggle="${esc(node.id)}" aria-expanded="${openModelId === node.id ? 'true' : 'false'}" aria-label="${esc(`${node.display_name || node.id} · ${winHtml.replace(/<[^>]+>/g, ' ')}`)}">
      <span class="tms-id"><i class="tms-orb"></i><span class="tms-name"><span class="tms-role">${esc(shortRole)}</span><small class="tms-model-line">${modelHtml}</small></span></span>
      <span class="tms-windows">${winHtml}</span>
      <span class="tms-side">
        <span class="tms-status" data-tone="${tone}">${esc(node.display_idle ? local('空闲', 'Idle') : statusText(status))}</span>
        <span class="tms-activity" data-activity="${esc(node.display_idle ? 'idle' : activity.running ? 'running' : status)}">${esc(activityText)}</span>
        ${alertText ? `<span class="tms-alert">${alertText}</span>` : ''}
      </span>
    </button>`;
  }

  function syncTopCards() {
    document.querySelectorAll('#quotaGrid .quota-card').forEach(card => {
      const open = card.dataset.modelCard === openModelId;
      card.classList.toggle('is-open', open);
      const toggle = card.querySelector('[data-model-card-toggle]');
      if (toggle) toggle.setAttribute('aria-expanded', String(open));
    });
  }

  function renderQuotas() {
    const nodes = state?.orbit?.nodes || [];
    const lang = i18n.getLang();
    const ro = !!state?.read_only_client;
    const zh = lang === 'zh';
    const openBody = document.querySelector('#quotaGrid .quota-card.is-open .quota-card-body');
    const openScroll = openBody?.scrollTop || 0;
    $('advisorField').textContent = local('Astra 6.3 与 Opus 5.5 共同监督。双方确认方案后，由 Astra 指挥。请手动转交简报。', 'Astra 6.3 and Opus 5.5 jointly supervise. Astra leads after agreement. Forward briefs manually.');
    taskForm.elements.owner.querySelector('[value=advisor]').textContent = local('Advisors · 监工组', 'Advisors');
    syncAdvisor();
    $('quotaGrid').innerHTML = nodes.map(n => {
      const review = state?.task_scope?.supervisor_review || {};
      const scopeReview = { status: n.review_status, evidence: n.reviewed ? 'backend' : null };
      const advisorExtra = n.id === 'advisor'
        ? (n.display_direct
          ? `<div class="role-caption task-scope-review">${esc(local('监工组', 'Supervisors'))} ${modelUsage.renderProviderInline ? modelUsage.renderProviderInline(n.display_provider || '', n.display_selected) : esc(n.display_provider || '')} · ${reviewText(scopeReview, zh)}</div>`
          : `<button class="consult-pair" type="button" data-consult ${ro ? 'disabled' : ''}>
              <span>${esc(n.display_provider || 'Astra + Opus')} ${zh ? '共同监督' : 'joint review'}</span>
              <span class="astra">→ Astra ${zh ? '指挥' : 'leads'} ↗</span>
            </button>`)
        : `<div class="role-caption">${esc(zh ? (n.id === 'hub' ? '中枢' : '执行') : (n.id === 'hub' ? 'Hub' : 'Executor'))}</div>`;
      const primaryWindow = n.display_primary_window === 'balance'
        ? local('账户余额', 'Balance')
        : n.display_primary_window === 'weekly'
          ? local('周', 'Weekly')
          : n.display_primary_window === '5h'
            ? local('5 小时', '5h')
            : (n.display_primary_window || '—');
      const footer = `${advisorExtra}
        <div class="quota-foot">
          <span>${esc(primaryWindow)}</span>
          ${ro ? '' : `<button type="button" class="ghost" style="padding:3px 7px" data-edit-quota="${esc(n.id)}">${t('calibrateBtn')}</button>`}
        </div>`;
      return modelUsage.quotaCardHtml(n, {
        footer,
        top: true,
        open: openModelId === n.id,
        summary: topSummaryHtml(n),
      });
    }).join('');
    if (openScroll) {
      const nextBody = document.querySelector('#quotaGrid .quota-card.is-open .quota-card-body');
      if (nextBody) nextBody.scrollTop = openScroll;
    }
  }

  function renderMenuBarPopover() {
    const nodes = state?.orbit?.nodes || [];
    const pending = (state?.decisions || []).filter(d => d.status === 'pending');
    const running = (state?.tasks || []).filter(tk => tk.status === 'in_progress' || tk.status === 'review');
    const roles = state?.config?.roles || {};
    const ro = !!state?.read_only_client;

    // Compact 3-dot pill in the topbar
    $('menuBarSummary').innerHTML = nodes.map(n => modelUsage.miniDot(n)).join('');

    // Popover header
    $('popoverStatus').textContent = pending.length
      ? t('popoverPending').replace('{n}', pending.length)
      : running.length
        ? t('popoverRunning').replace('{n}', running.length)
        : t('popoverReady');
    $('popoverUpdated').textContent = state?.server_time
      ? new Date(state.server_time).toLocaleTimeString(i18n.getLang() === 'zh' ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit' })
      : '';

    // 3 mini model cards: selectable short names + independent windows.
    $('popoverRings').innerHTML = nodes.map(n => modelUsage.miniQuotaHtml(n)).join('');

    // Top pending decision inside popover
    const decEl = $('popoverDecision');
    if (pending.length) {
      const top = pending[0];
      decEl.hidden = false;
      decEl.innerHTML = `
        <p style="margin:0 0 8px;font-size:12px;font-weight:600">${esc(top.question)}</p>
        <div class="decision-options">
          ${(top.options || []).slice(0, 3).map(opt => `
            <button type="button" ${ro || state.is_demo ? 'disabled' : ''} data-resolve-decision="${esc(top.decision_id)}" data-choice="${esc(opt)}" style="font-size:11px;padding:4px 8px">${esc(opt)}</button>
          `).join('')}
        </div>
      `;
    } else {
      decEl.hidden = true;
    }

    // Active running tasks with charge-bar background
    $('popoverTasks').innerHTML = running.length
      ? running.slice(0, 5).map(tk => {
          const color = roles[tk.owner]?.color || '#22d3ee';
          const pct = Math.max(8, Math.min(100, Number(tk.progress) || 50));
          return `
            <button type="button" class="popover-task-row" style="--row-color:${esc(color)}" data-inspect-task="${esc(tk.task_id)}">
              <i class="charge-bg" style="width:${pct}%"></i>
              <span class="popover-task-title" title="${esc(tk.title)}">${esc(tk.summary || tk.title)}</span>
              <b class="popover-task-pct">${pct}%</b>
            </button>
          `;
        }).join('')
      : `<p class="empty-note" style="margin:0">${t('popoverNoTasks')}</p>`;
  }

  function renderDecisions() {
    const list = (state?.decisions || []).filter(d => d.status === 'pending');
    const ro = !!state?.read_only_client;
    if (!list.length) {
      $('decisionsList').innerHTML = `<p class="empty-note">${t('decisionsEmpty')}</p>`;
      return;
    }
    $('decisionsList').innerHTML = list.map(d => `
      <div class="decision-card">
        <p>${esc(d.question)}</p>
        <div class="decision-options">
          ${(d.options || []).map(opt => {
            const isRec = opt === d.recommended;
            return `<button type="button" ${ro || state.is_demo ? 'disabled' : ''} class="${isRec ? 'rec' : ''}" data-resolve-decision="${esc(d.decision_id)}" data-choice="${esc(opt)}">${esc(opt)}${isRec ? ` · ${t('recommended')}` : ''}</button>`;
          }).join('')}
        </div>
      </div>
    `).join('');
  }

  function renderFilters() {
    const tasks = state?.tasks || [];
    const counts = {
      all: tasks.length,
      in_progress: tasks.filter(x => x.status === 'in_progress').length,
      review: tasks.filter(x => x.status === 'review').length,
      done: tasks.filter(x => x.status === 'done').length,
    };
    const statusSpecs = [
      ['all', `${t('filterAll')} ${counts.all}`],
      ['in_progress', `${t('filterRunning')} ${counts.in_progress}`],
      ['review', `${t('filterReview')} ${counts.review}`],
      ['done', `${t('filterDone')} ${counts.done}`],
    ];
    $('statusFilters').innerHTML = statusSpecs.map(([val, lbl]) =>
      `<button type="button" data-status-chip="${val}" aria-pressed="${filterStatus === val}">${esc(lbl)}</button>`
    ).join('');

    const nodes = state?.orbit?.nodes || [];
    $('roleFilters').innerHTML = [
      `<button type="button" data-filter-chip="" aria-pressed="${filterRole === ''}">${t('filterAll')}</button>`,
      ...nodes.map(n => `<button type="button" data-filter-chip="${esc(n.id)}" aria-pressed="${filterRole === n.id}">${esc(n.name)}</button>`),
    ].join('');
    const projects = Array.from(new Set(tasks.map(task => task.project || 'default'))).sort();
    const select = $('projectFilter');
    if (select) {
      select.innerHTML = `<option value="">${local('全部项目', 'All projects')}</option>${projects.map(p => `<option value="${esc(p)}" ${p === filterProject ? 'selected' : ''}>${esc(p)}</option>`).join('')}`;
    }
  }

  function renderTasks() {
    const roles = state?.config?.roles || {};
    const q = filterQuery.trim().toLowerCase();
    const ro = !!state?.read_only_client;
    const tasks = (state?.tasks || []).filter(task => {
      if (filterStatus !== 'all' && task.status !== filterStatus) return false;
      if (filterRole && task.owner !== filterRole) return false;
      if (filterProject && (task.project || 'default') !== filterProject) return false;
      if (q && !`${task.title} ${task.project} ${task.notes} ${task.task_id}`.toLowerCase().includes(q)) return false;
      return true;
    });
    $('taskCount').textContent = `${tasks.length}`;
    if ($('taskCountCenter')) $('taskCountCenter').textContent = `${tasks.length}`;
    if (!tasks.length) {
      $('tasksList').innerHTML = `<p class="empty-note">${t('tasksEmpty')}</p>`;
      return;
    }

    $('tasksList').innerHTML = tasks.map(task => {
      const rInfo = roles[task.owner] || {};
      const color = rInfo.color || '#22d3ee';
      const pct = Math.max(0, Math.min(100, Number(task.progress) || 50));
      const canMutate = !ro && !state.is_demo && task.status !== 'done';
      const direct = isDirectTask(task);
      return `
        <article class="task-row" style="--task-color:${esc(color)}">
          <div class="task-charge-strip" style="width:${pct}%"></div>
          <div class="task-top">
            <div class="task-title-wrap">
              <span class="task-dot"></span>
              <span class="task-title">${esc(task.summary || task.title)}</span>
            </div>
            <span class="badge" data-status="${esc(task.status)}">${esc(statusLabel(task.status))} · ${pct}%</span>
          </div>
          <div class="task-meta">
            <span>${esc(task.task_id)}</span>
            <span>${esc(rInfo.name || task.owner)}</span>
            <span>${esc(task.project)}</span>
            <span>${esc(task.track)}</span>
            <span>${esc(stageLabel(task.stage))}</span>
            <span>${formatAgo(task.updated_at)}</span>
            ${direct ? `<span class="origin-tag">${esc(sourceLabel(task))}</span>` : ''}
            ${direct && task.status === 'review' && !(task.supervisor_review?.status === 'reviewed' && task.supervisor_review?.evidence) ? `<span class="review-tag">${local('监工待评审', 'Supervisors pending')}</span>` : ''}
            ${task.rework_count ? `<span>R${task.rework_count}</span>` : ''}
            ${task.receipt_verified === true ? '<span>SHA-256 ✓</span>' : ''}
          </div>
          ${task.notes ? `<p class="task-notes">${esc(task.notes)}</p>` : ''}
          <div class="task-actions">
            <button type="button" data-inspect-task="${esc(task.task_id)}">${t('inspectBtn')}</button>
            ${canMutate && jointPending(task) ? `<button class="primary" data-handoff="${esc(task.task_id)}">${local('确认方案 → Astra 指挥', 'Agree plan → Astra leads')}</button>` : ''}
            ${canMutate && !jointPending(task) && task.status !== 'review' ? `<button type="button" data-task-status="${esc(task.task_id)}" data-next="review">${t('markReview')}</button>` : ''}
            ${canMutate ? `<button type="button" data-task-rework="${esc(task.task_id)}">${t('markRework')}</button>` : ''}
            ${canMutate && !jointPending(task) ? `<button type="button" data-task-status="${esc(task.task_id)}" data-next="done">${t('markDone')}</button>` : ''}
          </div>
        </article>
      `;
    }).join('');
  }

  function taskDetailHtml(task) {
    if (!task) return '';
    const roles = state?.config?.roles || {};
    const direct = isDirectTask(task);
    const scope = state?.task_scope?.task_id === task.task_id ? state.task_scope : null;
    const review = task.supervisor_review || {};
    const reviewState = review.status === 'reviewed' && review.evidence ? 'reviewed' : 'pending';
    const report = taskReport(task.task_id);
    const timeline = window.TriBodyTaskView.merged(state,task.task_id,report?.timeline || []);
    const evHtml = timeline.length
      ? `<ol class="current-timeline">${timeline.slice().reverse().map(ev => `<li><time>${window.TriBodyTaskView.time(ev.at)}</time>${window.TriBodyTaskView.message(ev)}<em>${ev.phase === 'commentary' ? '' : esc(ev.role || '')}</em></li>`).join('')}</ol>`
      : '<p class="empty-note">—</p>';
    const cost = report?.cost;
    const anomalies = report?.anomalies || [];
    const auto = task.auto_accept;
    return `
      <div class="task-meta" style="margin-bottom:10px">
        <span>${esc(roles[task.owner]?.name || task.owner)}</span>
        <span>${esc(task.project)}</span>
        <span>${esc(task.track)}</span>
        <span>${task.progress ?? 0}%</span>
        <span>${esc(report?.first_acceptance?.label_zh || '')}</span>
      </div>
      ${task.notes ? `<p style="font-size:13px;line-height:1.5;margin:0 0 12px">${esc(task.notes)}</p>` : ''}
      ${direct ? `<div class="task-origin-card">
        <div><strong>${local('任务级来源', 'Task-level origin')}</strong><span>${esc(sourceLabel(task))} · Hub ${esc(scope?.hub_model || (task.initiator === 'codex' ? 'Astra' : 'Neon'))} → DeepSeek</span></div>
        <div><strong>${local('监工组', 'Supervisors')}</strong><span>${esc(review.reviewers?.join(' + ') || state?.model_view?.roles?.advisor?.provider || 'Carbon + Opus')} · ${reviewText({ ...review, status: reviewState }, i18n.getLang() === 'zh')}</span></div>
        <p class="empty-note">${local('仅本次任务；配置与各模型额度未被改写。', 'This task only; configuration and model quotas are untouched.')}</p>
      </div>` : ''}
      <div class="task-detail-grid">
        <div><span>${local('真实阶段', 'Real phase')}</span><b>${esc(report?.progress?.label_zh || `${task.progress || 0}%`)}</b></div>
        <div><span>${local('有效执行 / 等待', 'Exec / wait')}</span><b>${fmtDuration(report?.durations?.exec_ms)} / ${fmtDuration(report?.durations?.wait_ms)}</b><small>${esc(report?.durations?.quality || 'unknown')}</small></div>
        <div><span>${local('返工耗时', 'Rework time')}</span><b>${fmtDuration(report?.durations?.rework_ms)}</b></div>
        <div><span>${local('本任务实测', 'Task measured')}</span><b>${cost?.available ? `${fmtNum(cost.tokens.total)} tokens` : local('未知', 'Unknown')}</b><small>${esc(cost?.quality || '')}</small></div>
        <div><span>${local('程序验收', 'Programmatic check')}</span><b>${auto ? esc(auto.status) : '—'}</b><small>${local('非监工评审', 'not supervisor review')}</small></div>
      </div>
      ${anomalies.length ? `<div class="task-detail-alerts">${anomalies.map(a => `<p>${esc(i18n.getLang() === 'zh' ? a.reason_zh : a.reason_en)}</p>`).join('')}</div>` : ''}
      <h3 style="font-size:12px;color:var(--ink-3);margin:0 0 8px">${t('detailEvents')}</h3>
      ${evHtml}
    `;
  }

  function openTaskDetail(taskId) {
    const task = (state?.tasks || []).find(x => x.task_id === taskId);
    if (!task) return;
    inspectedTask = task;
    $('detailHeading').textContent = `${task.task_id} · ${task.title}`;
    $('taskDetailBody').innerHTML = taskDetailHtml(task);
    showBrief('taskBrief',task);
    $('taskDetailDialog').showModal();
  }

  function handoffSummary() {
    const task = inspectedTask;
    if (!task) return '';
    const report = taskReport(task.task_id);
    const zh = i18n.getLang() === 'zh';
    const review = task.supervisor_review;
    const verified = [];
    if (task.receipt_verified === true) verified.push(zh ? '回执校验通过（执行者自证）' : 'Receipt verified (executor evidence)');
    if (task.auto_accept?.status === 'passed') verified.push(zh ? '本地允许清单检查通过（非监工评审）' : 'Allowlisted local check passed (not a supervisor review)');
    if (review?.status === 'reviewed' && review.evidence) verified.push(`${zh ? '监工结论' : 'Supervisor'}: ${review.evidence}`);
    if (Array.isArray(task.checks) && task.checks.length) verified.push(zh ? `已配置 ${task.checks.length} 项允许清单检查` : `${task.checks.length} allowlisted checks configured`);
    const next = task.status === 'done'
      ? (zh ? '无需继续执行；如需扩展请新建任务。' : 'No further execution needed; create a new task for follow-up.')
      : task.status === 'review'
        ? (zh ? '需要处理：自动验收未通过或无可用检查；查看回执/检查结果后决定通过或返工。' : 'Needs attention: auto verification failed or had no checks; review the receipt and decide whether to accept or return it.')
        : task.status === 'blocked'
          ? (zh ? '先处理阻塞原因，再恢复执行。' : 'Resolve the blocker before resuming.')
          : (zh ? '继续执行并上报公开阶段结论。' : 'Continue execution and publish the next public phase outcome.');
    const limits = [
      task.notes ? `${zh ? '任务备注' : 'Task notes'}: ${String(task.notes).slice(0, 500)}` : '',
      report?.durations?.quality !== 'measured' ? (zh ? '部分时长缺少活动证据，只显示公开事件推算值。' : 'Some durations lack activity evidence and are derived from public events only.') : '',
      report?.cost?.quality !== 'measured' ? (zh ? 'Token/额度可能是未知或估算，不能当作精确账单。' : 'Tokens/quota may be unknown or estimated, not an exact bill.') : '',
    ].filter(Boolean);
    const timeline = (report?.timeline || []).slice(-6).map(row =>
      `- ${(row.at || '').slice(0, 16).replace('T', ' ')} · ${row.role} · ${row.text}`
    );
    const astraContext = modelUsage.contextSummary?.('astra') || {};
    const v4Context = modelUsage.contextSummary?.('v4') || {};
    const contextBits = [];
    if (typeof astraContext.context_pct === 'number') {
      contextBits.push(`Astra ${astraContext.context_pct}%${astraContext.context_estimated ? (zh ? '（估算）' : ' (estimated)') : ''}`);
    }
    if (typeof v4Context.context_pct === 'number') {
      contextBits.push(`DeepSeek ${v4Context.context_pct}%${v4Context.context_estimated ? (zh ? '（估算）' : ' (estimated)') : ''}`);
    }
    return [
      `# ${zh ? '交接摘要' : 'Handoff summary'} · ${task.task_id}`,
      '',
      `${zh ? '项目' : 'Project'}: ${task.project || 'default'}`,
      `${zh ? '目标' : 'Goal'}: ${task.title}`,
      `${zh ? '进展' : 'Progress'}: ${report?.progress?.label_zh || `${task.progress || 0}%`} · ${statusLabel(task.status)} · ${stageLabel(task.stage)}`,
      `${zh ? '返工次数' : 'Rework'}: ${task.rework_count || 0}`,
      `${zh ? '任务实测' : 'Measured usage'}: ${report?.cost?.available ? `${report.cost.tokens.total} tokens (${report.cost.quality})` : (zh ? '未知' : 'unknown')}`,
      `${zh ? '上下文占用' : 'Context occupancy'}: ${contextBits.length ? contextBits.join(' · ') : (zh ? '未知' : 'unknown')}`,
      '',
      `${zh ? '已验证结论' : 'Verified conclusions'}:`,
      ...(verified.length ? verified.map(v => `- ${v}`) : [`- ${zh ? '暂无公开验证结论。' : 'No public verification conclusion yet.'}`]),
      '',
      `${zh ? '限制' : 'Limitations'}:`,
      ...(limits.length ? limits.map(v => `- ${v}`) : [`- ${zh ? '无额外限制记录。' : 'No additional limitation recorded.'}`]),
      '',
      `${zh ? '下一步' : 'Next step'}: ${next}`,
      '',
      `${zh ? '最近公开时间线' : 'Recent public timeline'}:`,
      ...(timeline.length ? timeline : [`- ${zh ? '暂无公开事件' : 'No public events'}`]),
    ].join('\n');
  }

  function renderFeeds() {
    const roles = state?.config?.roles || {};
    const dispatches = state?.dispatches || [];
    $('dispatchesFeed').innerHTML = dispatches.length
      ? dispatches.slice(0, 10).map(ev => `
          <li>
            <div class="feed-meta">
              <span>${esc(roles[ev.source]?.name || ev.source)} → ${esc(roles[ev.target]?.name || ev.target)} · ${esc(ev.kind)}</span>
              ${['codex', 'antigravity', 'neon'].includes(ev.initiator) ? `<span class="origin-tag">${esc(sourceLabel({ initiator: ev.initiator }))}</span>` : ''}
              <span>${esc((ev.at || '').slice(11, 19))}</span>
            </div>
            <p>${esc(ev.summary)}</p>
          </li>
        `).join('')
      : `<li class="empty-note">${t('dispatchesEmpty')}</li>`;

    const budget = state?.routing?.gate_budget || { remaining: 0, limit: 3 };
    $('gatesBudget').textContent = `${t('gatesBudget')}: ${budget.remaining}/${budget.limit}`;
    const gates = state?.gates || [];
    $('gatesFeed').innerHTML = gates.length
      ? gates.slice(0, 8).map(g => `
          <li>
            <div class="feed-meta">
              <span>${esc(g.gate)}</span>
              <span>${esc((g.at || '').slice(11, 19))}</span>
            </div>
            <p>${esc(g.reason || g.event_id)}</p>
          </li>
        `).join('')
      : `<li class="empty-note">${t('gatesEmpty')}</li>`;
  }

  function renderRoleCustomizer() {
    const roles = state?.config?.roles || {};
    const form = $('rolesForm');
    if (form.dataset.bound === '1' && document.activeElement?.closest('#rolesForm')) return;
    form.innerHTML = ['hub', 'executor', 'advisor'].map(id => {
      const r = roles[id] || {};
      return `
        <div class="role-edit-card">
          <div class="quota-name">
            <span class="role-orb" style="background:${esc(r.color || '#3B82F6')}"></span>
            <strong>${id.toUpperCase()}</strong>
          </div>
          <label>${t('fieldName')}<input name="${id}_name" value="${esc(r.name || id)}"></label>
          <label>${t('fieldProvider')}<input name="${id}_provider" value="${esc(r.provider || '')}"></label>
        </div>
      `;
    }).join('');
    form.dataset.bound = '1';
  }

  function renderStatusBar() {
    const pill = $('statusPill');
    const demoBtn = $('demoToggle');
    const isDemo = !!state?.is_demo;
    const ro = !!state?.read_only_client;
    pill.dataset.mode = isDemo ? 'demo' : 'live';
    $('statusText').textContent = isDemo ? t('statusDemo') : t('statusLive');
    $('readOnlyPill').hidden = !ro;
    $('newTaskBtn').hidden = ro;
    demoBtn.disabled = ro;
    demoBtn.setAttribute('aria-pressed', String(isDemo));
    demoBtn.textContent = isDemo ? t('btnDemoOn') : t('btnDemoOff');
  }

  function updateRailBadges() {
    const anomalies = practical()?.anomalies || [];
    const acceptance = (state?.tasks || []).filter(task => task.status === 'review' || task.status === 'blocked');
    const decisions = (state?.decisions || []).filter(d => d.status === 'pending');
    const counts = {
      anomalies: anomalies.length,
      acceptance: acceptance.length,
      decisions: decisions.length,
      context: contextViewModel().warn ? 1 : 0,
    };
    document.querySelectorAll('[data-badge]').forEach(el => {
      const count = counts[el.dataset.badge] || 0;
      el.hidden = count <= 0;
      el.textContent = count > 99 ? '99+' : String(count);
      const button = el.closest('button');
      if (button) button.setAttribute('aria-label', t(button.dataset.tipI18n) + (count ? ' '+el.textContent : ''));
    });
  }

  function currentTaskId() {
    const scope = state?.task_scope?.active ? state.task_scope : state.orbit?.task_scope?.active ? state.orbit.task_scope : null;
    if (scope?.task_id) return scope.task_id;
    const tasks = state?.tasks || [];
    const latest = list => list.slice().sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
    return latest(tasks.filter(tk => ['review', 'in_progress', 'blocked'].includes(tk.status)))?.task_id
      || latest(tasks.filter(tk => tk.status === 'done'))?.task_id
      || '';
  }

  function taskAttentionReason(task) {
    const zh = i18n.getLang() === 'zh';
    const auto = task.auto_accept && typeof task.auto_accept === 'object' ? task.auto_accept : null;
    const acceptance = task.acceptance && typeof task.acceptance === 'object' ? task.acceptance : null;
    if (auto?.status === 'failed' || acceptance?.status === 'failed') {
      const retries = Number(auto?.retry_count) || 0;
      return zh
        ? `自动验收未通过${retries ? ` · 已重试 ${retries} 次` : ''}`
        : `Auto verification failed${retries ? ` · ${retries} retries` : ''}`;
    }
    if (task.status === 'blocked') {
      const events = Array.isArray(task.events) ? task.events : [];
      const last = [...events].reverse().find(ev => ev && (ev.text || ev.detail));
      const raw = String(last?.text || last?.detail || '').replace(/\s+/g, ' ').trim();
      const reason = /timeout/i.test(raw)
        ? (zh ? '执行超时' : 'Execution timed out')
        : /failed/i.test(raw)
          ? (zh ? '执行失败' : 'Execution failed')
          : raw.slice(0, 40);
      return zh ? `已阻塞 · ${reason || '需要你决定'}` : `Blocked · ${reason || 'needs your decision'}`;
    }
    if (task.status === 'review') return zh ? '等待处理' : 'Waiting for you';
    return '';
  }

  function taskRowHtml(task, extra = '') {
    return `<button type="button" class="rail-task" data-inspect-task="${esc(task.task_id)}">
      <strong>${esc(task.summary || task.title || task.task_id)}</strong>
      <span class="rail-task-meta">
        <span class="badge" data-status="${esc(task.status)}">${esc(statusLabel(task.status))}</span>
        <span>${esc(task.task_id)}</span>
        <span>${esc(task.project || 'default')}</span>
        <span>${formatAgo(task.updated_at)}</span>
      </span>
      ${extra}
    </button>`;
  }

  function railDetailHtml() {
    const zh = i18n.getLang() === 'zh';
    const tasks = (state?.tasks || []).slice().sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    const anomalies = practical()?.anomalies || [];
    const decisions = (state?.decisions || []).filter(d => d.status === 'pending');
    const attentionTasks = tasks.filter(task => task.status === 'review' || task.status === 'blocked');
    const latest = tasks.slice(0, 4);
    const fullBtn = tab => `<button type="button" class="rail-open-full" data-open-workspace="${tab}">${t('openFullPanel')}</button>`;
    const empty = text => `<p class="rail-empty">${esc(text)}</p>`;
    if (!state) return `<p class="rail-empty">${t('statusConnecting')}</p>`;

    if (railCat === 'tasks') {
      return `<div class="rail-section">
        <div class="rail-section-title"><span>${t('tabTasks')}</span><span>${tasks.length}</span></div>
        ${latest.length ? latest.map(task => taskRowHtml(task)).join('') : empty(t('tasksEmpty'))}
        ${fullBtn('tasks')}
      </div>`;
    }
    if (railCat === 'anomalies') {
      return `<div class="rail-section">
        <div class="rail-section-title"><span>${t('railAnomalies')}</span><span>${anomalies.length}</span></div>
        ${anomalies.length ? anomalies.map(a => `<div class="rail-card rail-anomaly" data-severity="${esc(a.severity || 'medium')}">
          <span class="anomaly-kind">${esc(a.kind)}</span>
          <strong>${esc(a.title || a.task_id || '')}</strong>
          <p>${esc(zh ? a.reason_zh : a.reason_en)}</p>
          <small>${esc(zh ? a.suggestion_zh : a.suggestion_en)}</small>
          <div class="rail-anomaly-actions">
            ${a.task_id ? `<button type="button" data-inspect-task="${esc(a.task_id)}">${t('inspectBtn')}</button>` : ''}
            <button type="button" data-anomaly-ack="${esc(a.id)}">${local('确认', 'Acknowledge')}</button>
            <button type="button" data-anomaly-ignore="${esc(a.id)}">${local('忽略30分', 'Ignore 30m')}</button>
          </div>
        </div>`).join('') : empty(t('anomaliesHeading') + ' · ' + t('railEmpty'))}
        ${fullBtn('overview')}
      </div>`;
    }
    if (railCat === 'acceptance') {
      return `<div class="rail-section">
        <div class="rail-section-title"><span>${t('railAcceptance')}</span><span>${attentionTasks.length}</span></div>
        ${attentionTasks.length ? attentionTasks.map(task => taskRowHtml(task, `<small>${esc(taskAttentionReason(task))}</small>`)).join('') : empty(local('没有需要处理的任务。', 'Nothing needs your attention.'))}
        ${fullBtn('overview')}
      </div>`;
    }
    if (railCat === 'decisions') {
      return `<div class="rail-section">
        <div class="rail-section-title"><span>${t('railDecisions')}</span><span>${decisions.length}</span></div>
        ${decisions.length ? decisions.map(d => `<div class="rail-card">
          <strong>${esc(d.question)}</strong>
          <div class="rail-decision-options">
            ${(d.options || []).map(opt => `<button type="button" class="${opt === d.recommended ? 'rec' : ''}" ${state.read_only_client || state.is_demo ? 'disabled' : ''} data-resolve-decision="${esc(d.decision_id)}" data-choice="${esc(opt)}">${esc(opt)}${opt === d.recommended ? ` · ${t('recommended')}` : ''}</button>`).join('')}
          </div>
        </div>`).join('') : empty(t('decisionsEmpty'))}
        ${fullBtn('overview')}
      </div>`;
    }
    if (railCat === 'context') {
      const summary = modelUsage.contextSummary?.('astra') || {};
      const v4 = modelUsage.contextSummary?.('v4') || {};
      const trend = contextTrend();
      const threshold = practical()?.settings?.thresholds?.context_alert_pct ?? 85;
      const contextHigh = typeof summary.context_pct === 'number' && summary.context_pct >= threshold;
      return `<div class="rail-section">
        <div class="rail-section-title"><span>${t('railContext')}</span></div>
        <div class="rail-card"><div class="rail-row"><span>Astra ${local('上下文', 'context')}</span><b>${typeof summary.context_pct === 'number' ? `${summary.context_pct}%` : '—'}</b></div>
          <div class="rail-row"><span>DeepSeek ${local('上下文', 'context')}</span><b>${typeof v4.context_pct === 'number' ? `${v4.context_pct}%` : '—'}</b></div>
          <div class="rail-row"><span>${local('近一小时额度', '1h quota delta')}</span><b>${trend.sufficient ? `${trend.quota_delta.hub ?? '—'}% / ${trend.quota_delta.advisor ?? '—'}%` : local('样本不足', 'not enough')}</b></div>
          <div class="rail-row"><span>${local('上限阈值', 'Warning at')}</span><b>${threshold}%</b></div>
          ${contextHigh ? `<p style="color:var(--warn);margin-top:5px">${local('上下文接近上限，建议开新会话并交接。', 'Context is near the limit; start a new session and hand off.')}</p>` : ''}
        </div>
        <button type="button" class="rail-open-full" data-open-handoff="1">${local('交接当前任务', 'Hand off current task')}</button>
        <button type="button" class="rail-open-full" data-open-workspace="models">${t('tabModels')}</button>
        <button type="button" class="rail-open-full" data-open-workspace="overview">${local('上下文与预警','Context & alerts')}</button>
      </div>`;
    }
    if (railCat === 'automation') {
      const automation = practical()?.settings?.automation || {};
      return `<div class="rail-section">
        <div class="rail-section-title"><span>${t('tabAutomation')}</span></div>
        <div class="rail-card"><div class="rail-row"><span>${local('自动验收', 'Auto accept')}</span><b>${automation.auto_accept ? local('开', 'On') : local('关', 'Off')}</b></div>
          <div class="rail-row"><span>${local('失败自动返工', 'Auto rework')}</span><b>${automation.auto_rework ? local('开', 'On') : local('关', 'Off')}</b></div>
          <div class="rail-row"><span>${local('重试上限', 'Max retries')}</span><b>${esc(String(automation.max_retries ?? 2))}</b></div>
        </div>
        <button type="button" class="rail-open-full" data-rail-run-automation="1">${t('runAutomation')}</button>
        ${fullBtn('automation')}
      </div>`;
    }
    if (railCat === 'usage') {
      const reports = practical()?.cost?.reports || [];
      const measured = reports.reduce((sum, row) => sum + (row.cost?.available ? Number(row.cost.tokens?.total || 0) : 0), 0);
      return `<div class="rail-section">
        <div class="rail-section-title"><span>${t('tabUsage')}</span></div>
        <div class="rail-card"><div class="rail-row"><span>${local('已测任务', 'Measured tasks')}</span><b>${reports.filter(r => r.cost?.available).length} / ${reports.length}</b></div>
          <div class="rail-row"><span>${local('实测总量', 'Measured tokens')}</span><b>${fmtNum(measured)}</b></div>
        </div>
        ${fullBtn('usage')}
      </div>`;
    }
    if (railCat === 'settings') return fullBtn('setup');
    return '';
  }

  function renderRailDetail() {
    const host = $('railDetailBody');
    if (!host || !railOpen || railCat === 'overview') return;
    const html = railDetailHtml();
    if (html === lastRailHtml) return;
    const scroller = $('railDetail');
    const top = scroller?.scrollTop || 0;
    host.innerHTML = html;
    lastRailHtml = html;
    if (scroller) scroller.scrollTop = top;
  }

  function renderRecentDock() {
    const host = $('recentDockBody');
    if (!host) return;
    const current = currentTaskId();
    const others = (state?.tasks || [])
      .filter(task => task.task_id !== current)
      .slice()
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    if (recentDetailId) {
      const task = others.find(x => x.task_id === recentDetailId);
      if (task) {
        const html = `<div class="recent-detail">
          <div class="recent-detail-head"><button type="button" class="recent-back" data-recent-back="1">← ${t('recentBack')}</button><strong>${esc(task.task_id)}</strong></div>
          ${taskDetailHtml(task)}
        </div>`;
        if (html !== lastRecentHtml) { window.TriBodyTaskView.repaint(host, html); lastRecentHtml = html; }
        const more = $('recentMoreBtn');
        if (more) more.hidden = true;
        return;
      }
      recentDetailId = null;
    }
    const shown = recentShowAll ? others : others.slice(0, 6);
    const html = shown.length
      ? shown.map(task => `<button type="button" class="recent-row" data-recent-task="${esc(task.task_id)}">
          <strong>${esc(task.summary || task.title || task.task_id)}</strong>
          <span class="badge" data-status="${esc(task.status)}">${esc(statusLabel(task.status))}</span>
          <small><span>${esc(task.task_id)}</span><span>${esc(task.project || 'default')}</span><span>${formatAgo(task.updated_at)}</span><span>${esc(String(task.progress ?? 0))}%</span></small>
        </button>`).join('')
      : `<p class="recent-empty">${t('recentEmpty')}</p>`;
    if (html !== lastRecentHtml) { host.innerHTML = html; lastRecentHtml = html; }
    const more = $('recentMoreBtn');
    if (more) {
      const canMore = others.length > 6;
      more.hidden = !canMore;
      more.textContent = recentShowAll ? t('recentLess') : t('recentMore');
    }
  }

  function renderLogDialog() {
    const body = $('logBody');
    if (!body) return;
    const events = state?.events?.length ? state.events : (state?.orbit?.events || []);
    const dispatches = state?.dispatches || [];
    const gates = state?.gates || [];
    const eventHtml = events.length
      ? `<ul class="log-list">${events.slice().reverse().slice(0, 60).map(ev => `<li>
          <div class="log-meta"><span>${esc((ev.at || '').slice(0, 19).replace('T', ' '))}</span><span>${esc(ev.source || '')} → ${esc(ev.target || '')}</span><span>${esc(ev.kind || '')}</span></div>
          <p>${esc(ev.summary || ev.task_id || '')}</p>
        </li>`).join('')}</ul>`
      : `<p class="empty-note">${t('logEmpty')}</p>`;
    const dispatchHtml = dispatches.length
      ? `<ul class="log-list">${dispatches.slice(0, 30).map(ev => `<li>
          <div class="log-meta"><span>${esc((ev.at || '').slice(0, 19).replace('T', ' '))}</span><span>${esc(ev.source || '')} → ${esc(ev.target || '')}</span><span>${esc(ev.kind || '')}</span></div>
          <p>${esc(ev.summary || '')}</p>
        </li>`).join('')}</ul>`
      : `<p class="empty-note">${t('logEmpty')}</p>`;
    const gateHtml = gates.length
      ? `<ul class="log-list">${gates.slice(0, 30).map(g => `<li>
          <div class="log-meta"><span>${esc((g.at || '').slice(0, 19).replace('T', ' '))}</span><span>${esc(g.gate || '')}</span></div>
          <p>${esc(g.reason || g.event_id || '')}</p>
        </li>`).join('')}</ul>`
      : `<p class="empty-note">${t('gatesEmpty')}</p>`;
    body.innerHTML = `<section class="log-section"><h3>${t('orbitActiveLog')}</h3>${eventHtml}</section>
      <section class="log-section"><h3>${t('logDispatches')}</h3>${dispatchHtml}</section>
      <section class="log-section"><h3>${t('logGates')}</h3>${gateHtml}</section>`;
  }

  function openWorkspaceTab(tab = 'overview') {
    activeTab = tab;
    document.querySelectorAll('.workspace-tab').forEach(el => { el.hidden = el.id !== `tab-${tab}`; });
    const titles = {
      overview: t('tabOverview'),
      tasks: t('tabTasks'),
      usage: t('tabUsage'),
      models: t('tabModels'),
      automation: t('tabAutomation'),
      setup: t('tabSetup'),
    };
    $('workspaceTitle').textContent = titles[tab] || tab;
    const dialog = $('workspaceDialog');
    if (!dialog.open) dialog.showModal();
    if (tab === 'usage') { loadTokens(); showCostBrief(); }
    if (tab === 'models' || tab === 'overview') renderContextPanels();
  }

  function renderAll() {
    renderStatusBar();
    renderRouting();
    renderTaskScope();
    renderQuotas();
    renderMenuBarPopover();
    renderDecisions();
    renderFilters();
    renderTasks();
    renderFeeds();
    renderRoleCustomizer();
    renderOverviewPanels();
    renderCosts();
    renderModels();
    renderAutomationSettings();
    renderContextPanels();
    orbitScene.update(state?.orbit, state);
    modelUsage.applySceneMeta($('orbitMount'), state);
    renderRailDetail();
    renderRecentDock();
    updateRailBadges();
    if ($('logDialog')?.open) renderLogDialog();
  }

  async function loadTokens() {
    try {
      const data = await api(`/api/tokens?days=${tokenDays}`);
      const hasData = (data.series || []).length > 0 && (data.totals?.total || 0) > 0;
      $('usageEmpty').hidden = hasData;
      $('usageCharts').hidden = !hasData;
      if (!hasData) return;

      const roles = state?.config?.roles || {};
      const ids = ['hub', 'executor', 'advisor'];
      const colors = {
        hub: roles.hub?.color || '#3B82F6',
        executor: roles.executor?.color || '#10A37F',
        advisor: roles.advisor?.color || '#D97757',
      };
      const names = {
        hub: roles.hub?.name || 'Hub',
        executor: roles.executor?.name || 'Executor',
        advisor: roles.advisor?.name || 'Advisor',
      };

      let angle = -Math.PI / 2;
      const arcs = ids.map(id => {
        const sweep = 2 * Math.PI * (data.shares[id] || 0);
        const start = angle;
        angle += sweep;
        if (sweep < 0.01) return '';
        const trim = Math.min(sweep * 0.4, 0.05);
        const a0 = start + trim;
        const a1 = angle - trim;
        const pt = a => `${(100 + 80 * Math.cos(a)).toFixed(2)} ${(100 + 80 * Math.sin(a)).toFixed(2)}`;
        return `<path d="M ${pt(a0)} A 80 80 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${pt(a1)}" fill="none" stroke="${colors[id]}" stroke-width="18" stroke-linecap="round"/>`;
      }).join('');

      $('donutWrap').innerHTML = `
        <h3>${t('usageShare')}</h3>
        <svg viewBox="0 0 200 200" width="200" height="200">
          ${arcs}
          <text x="100" y="96" class="sum">${compact(data.totals.total)}</text>
          <text x="100" y="118" class="sub">${data.days}d ${t('totalLabel')}</text>
        </svg>
        <div class="legend-list">
          ${ids.map(id => `
            <div class="legend-row">
              <span><i style="background:${colors[id]}"></i>${esc(names[id])}</span>
              <b>${compact(data.totals[id])} (${((data.shares[id] || 0) * 100).toFixed(1)}%)</b>
            </div>
          `).join('')}
        </div>
      `;

      const series = data.series || [];
      const w = Math.max(480, series.length * 36 + 60);
      const left = 48;
      const step = (w - left - 12) / Math.max(1, series.length);
      const maxVal = Math.max(1, ...series.map(r => r.total || 0));
      const grid = [0, 0.5, 1].map(f => `<path d="M ${left} ${190 - f * 170} H ${w - 10}"/><text x="4" y="${194 - f * 170}">${compact(maxVal * f)}</text>`).join('');
      const bars = series.map((r, idx) => {
        const x = left + (idx + 0.5) * step;
        const bw = Math.min(26, step * 0.58);
        let y = 190;
        const segs = ids.map(id => {
          const h = 170 * (r[id] || 0) / maxVal;
          y -= h;
          return h > 0.5 ? `<rect x="${(x - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, h - 1).toFixed(1)}" rx="2" fill="${colors[id]}"/>` : '';
        }).join('');
        return `<g>${segs}<text x="${x.toFixed(1)}" y="208" text-anchor="middle">${esc(r.label)}</text></g>`;
      }).join('');

      $('barsWrap').innerHTML = `
        <h3>${t('usageDaily')}</h3>
        <svg viewBox="0 0 ${w} 220" width="100%" height="220">
          <g class="grid">${grid}</g>
          ${bars}
        </svg>
      `;
    } catch {}
  }

  async function openLanModal() {
    $('lanBody').innerHTML = `<p class="empty-note">${t('statusConnecting')}</p>`;
    $('lanDialog').showModal();
    try {
      const info = await api('/api/remote-info');
      if (!info.lan_enabled) {
        $('lanBody').innerHTML = `
          <p style="font-size:13px;margin:8px 0">${t('lanLocalOnly')}</p>
          <code class="code-snippet">bash scripts/start.sh --lan --read-only-lan</code>
          <p class="empty-note">${t('lanFirewall')}</p>
          <code class="code-snippet">scripts\\start.cmd -Lan -ReadOnlyLan -Open</code>
        `;
        return;
      }
      const rows = [
        ...info.urls.map(u => ({ label: 'Cockpit', url: u })),
      ];
      $('lanBody').innerHTML = `
        <p style="font-size:13px;margin:8px 0">${t('lanActiveNote')}</p>
        <p class="empty-note">${t('lanFirewall')}</p>
        ${rows.map(r => `
          <div class="lan-url-row">
            <span><strong>${r.label}</strong> · ${esc(r.url)}</span>
            <button type="button" data-copy-text="${esc(r.url)}">${t('lanCopy')}</button>
          </div>
        `).join('')}
        <p class="empty-note" style="margin-top:10px">${info.read_only_lan ? t('lanReadOnlyOn') : t('lanReadOnlyOff')}</p>
      `;
    } catch (e) {
      $('lanBody').innerHTML = `<p class="empty-note">${esc(e.message)}</p>`;
    }
  }

  function renderCmdResults() {
    const raw = $('cmdQuery').value.trim().toLowerCase();
    const isAction = raw.startsWith('>');
    const needle = (isAction ? raw.slice(1) : raw).trim();
    const actions = [
      ['> Toggle Menu-Bar HUD (M)', () => toggleMenuBar()],
      ['> Toggle Demo / Live Mode (D)', () => $('demoToggle').click()],
      ['> Switch Theme (T)', () => $('themeBtn').click()],
      ['> Open iPad / LAN Supervision', () => openLanModal()],
      ['> Calibrate Role Quota', () => $('quotaDialog').showModal()],
      ['> New Task (N)', () => $('newTaskBtn').click()],
    ];
    const tasks = (state?.tasks || []).map(tk => [`${tk.task_id} · ${tk.title}`, () => openTaskDetail(tk.task_id)]);
    const pool = isAction ? actions : [...tasks, ...actions];
    cmdItems = pool.filter(([label]) => !needle || label.toLowerCase().includes(needle)).slice(0, 12);
    $('cmdResults').innerHTML = cmdItems.length
      ? cmdItems.map(([label], idx) => `<button type="button" data-cmd-idx="${idx}">${esc(label)}</button>`).join('')
      : `<p class="empty-note">${t('cmdNoMatch')}</p>`;
  }

  function toggleMenuBar(force) {
    const pop = $('menuBarPopover');
    const open = force !== undefined ? force : pop.hidden;
    pop.hidden = !open;
    $('menuBarBtn').setAttribute('aria-expanded', String(open));
  }

  async function refresh() {
    clearTimeout(pollTimer);
    if (document.hidden) return;
    try {
      rawState = await api(`/api/state?lang=${encodeURIComponent(i18n.getLang())}${window.TriBodyOrbit?.taskQuery?.() || ''}`);
      rawState = window.TriBodyOrbit.withTaskScope(rawState);
      state = modelUsage.decorateSnapshot(rawState);
      renderAll();
      const stateToken = rawState;
      const metricsToken = modelUsage.getMetrics()?.generated_at;
      modelUsage.loadMetrics().then(() => {
        if (rawState !== stateToken || document.hidden) return;
        if (modelUsage.getMetrics()?.generated_at === metricsToken) return;
        state = modelUsage.decorateSnapshot(rawState);
        renderAll();
      });
      if (activeTab === 'usage') loadTokens();
    } catch {
      $('statusPill').dataset.mode = 'offline';
      $('statusText').textContent = t('statusOffline');
      orbitScene.offline();
    } finally {
      if (!document.hidden) {
        pollTimer = setTimeout(refresh, 5000);
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(pollTimer);
    } else {
      refresh();
    }
  });

  // Event bindings
  $('menuBarBtn').onclick = e => { e.stopPropagation(); toggleMenuBar(); };
  document.addEventListener('click', e => {
    if (!$('menuBarPopover').hidden && e.target.isConnected && !e.target.closest('.menubar-wrap')) toggleMenuBar(false);
  });
  $('popoverRefresh').onclick = () => { refresh(); showToast(t('statusLive')); };
  $('popoverCalibrate').onclick = () => { toggleMenuBar(false); $('quotaDialog').showModal(); };

  $('lanBtn').onclick = openLanModal;
  $('cmdBtn').onclick = () => { $('cmdQuery').value = ''; renderCmdResults(); $('cmdDialog').showModal(); $('cmdQuery').focus(); };
  $('cmdQuery').oninput = renderCmdResults;
  $('cmdResults').onclick = e => {
    const b = e.target.closest('[data-cmd-idx]');
    if (!b) return;
    $('cmdDialog').close();
    cmdItems[Number(b.dataset.cmdIdx)]?.[1]?.();
  };

  document.querySelectorAll('[data-set-lang]').forEach(btn => { btn.onclick = () => { i18n.setLang(btn.dataset.setLang); refresh(); }; });
  window.addEventListener('tribody-lang', applyI18nStatic);
  document.addEventListener('tribody-model-change', () => {
    if (!rawState) return;
    state = modelUsage.decorateSnapshot(rawState);
    renderAll();
  });
  document.addEventListener('tribody-task-choice', () => {
    refresh();
  });

  $('themeBtn').onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('tribody-theme', next);
  };
  $('refreshBtn').onclick = () => refresh();
  $('demoToggle').onclick = async () => {
    try {
      await api('/api/demo/toggle', { method: 'POST', body: JSON.stringify({ enabled: !state?.is_demo }) });
      await refresh();
    } catch (e) { showToast(e.message); }
  };

  function railPage(page, expand = true) {
    const previous = railCat;
    railOpen = expand;
    railCat = page;
    applyChromeState();
    renderRailDetail();
    $('railDetail').scrollTop = 0;
    if (!expand) $('railBrand').focus({preventScroll:true});
    else if (page !== 'overview') $('railBack').focus({preventScroll:true});
    else document.querySelector('[data-rail="'+previous+'"]')?.focus({preventScroll:true});
  }

  document.querySelectorAll('[data-rail]').forEach(btn => {
    btn.onclick = () => railPage(btn.dataset.rail);
  });
  $('railBack').onclick = () => railPage('overview');
  $('railBrand').onclick = e => { e.preventDefault(); railPage('overview', !railOpen || railCat !== 'overview'); };
  $('dockToggle').onclick = () => {
    dockOpen = !dockOpen;
    applyChromeState();
    try { localStorage.setItem('tribody-dock-open', dockOpen ? '1' : '0'); } catch {}
  };
  $('recentMoreBtn').onclick = () => {
    recentShowAll = !recentShowAll;
    lastRecentHtml = '';
    renderRecentDock();
  };
  $('logBtn').onclick = () => {
    renderLogDialog();
    const dialog = $('logDialog');
    if (!dialog.open) dialog.showModal();
  };
  document.querySelector('[data-close-workspace]').onclick = () => $('workspaceDialog').close();
  document.querySelector('[data-close-log]').onclick = () => $('logDialog').close();
  $('workspaceDialog').addEventListener('click', e => {
    if (e.target === $('workspaceDialog')) $('workspaceDialog').close();
  });
  $('logDialog').addEventListener('click', e => {
    if (e.target === $('logDialog')) $('logDialog').close();
  });
  // The bottom quota cards open on hover: the panel is anchored above the
  // card, and a short close delay lets the pointer cross the 8px gap into the
  // panel without it disappearing.  Touch screens keep tap-to-toggle.
  const quotaHoverCapable = window.matchMedia?.('(hover: hover)').matches ?? true;
  let quotaHoverTimer = 0;
  const openQuotaCard = id => {
    clearTimeout(quotaHoverTimer);
    quotaHoverTimer = 0;
    if (!id || openModelId === id) return;
    openModelId = id;
    syncTopCards();
  };
  const closeQuotaCardSoon = () => {
    clearTimeout(quotaHoverTimer);
    quotaHoverTimer = setTimeout(() => {
      quotaHoverTimer = 0;
      if (!openModelId) return;
      openModelId = '';
      syncTopCards();
    }, 180);
  };
  $('quotaGrid').addEventListener('pointerover', e => {
    if (!quotaHoverCapable || e.pointerType === 'touch') return;
    const card = e.target.closest('#quotaGrid .quota-card');
    if (!card || card.contains(e.relatedTarget)) return;
    openQuotaCard(card.dataset.modelCard);
  });
  $('quotaGrid').addEventListener('pointerout', e => {
    if (!quotaHoverCapable || e.pointerType === 'touch') return;
    const card = e.target.closest('#quotaGrid .quota-card');
    if (!card || card.contains(e.relatedTarget)) return;
    closeQuotaCardSoon();
  });
  // Keyboard users get the same panel: focus opens it, leaving the grid (or
  // tabbing out of the card) closes it.
  $('quotaGrid').addEventListener('focusin', e => {
    const card = e.target.closest('#quotaGrid .quota-card');
    if (card) openQuotaCard(card.dataset.modelCard);
  });
  $('quotaGrid').addEventListener('focusout', e => {
    const card = e.target.closest('#quotaGrid .quota-card');
    if (!card || card.contains(e.relatedTarget)) return;
    closeQuotaCardSoon();
  });
  $('quotaGrid').addEventListener('click', e => {
    if (quotaHoverCapable) return;
    const toggle = e.target.closest('[data-model-card-toggle]');
    if (!toggle) return;
    e.stopPropagation();
    openModelId = openModelId === toggle.dataset.modelCardToggle ? '' : toggle.dataset.modelCardToggle;
    syncTopCards();
  });

  document.addEventListener('click', e => {
    // Click anywhere outside the opened rail folds it back to the icon strip.
    if (railOpen && !e.target.closest('#rail')) {
      railOpen = false;
      applyChromeState();
      renderRailDetail();
      try { localStorage.setItem('tribody-rail-open', '0'); } catch {}
    }
    if (openModelId && !e.target.closest('#quotaGrid') && !e.target.closest('#quotaDialog')) {
      openModelId = '';
      syncTopCards();
    }
    const recent = e.target.closest('[data-recent-task]');
    if (recent) {
      recentScroll = $('recentDockBody').scrollTop;
      recentDetailId = recent.dataset.recentTask;
      lastRecentHtml = '';
      renderRecentDock();
      $('recentDockBody').scrollTop = 0;
      return;
    }
    const back = e.target.closest('[data-recent-back]');
    if (back) {
      recentDetailId = null;
      lastRecentHtml = '';
      renderRecentDock();
      $('recentDockBody').scrollTop = recentScroll;
      return;
    }
    const openWs = e.target.closest('[data-open-workspace]');
    if (openWs) {
      openWorkspaceTab(openWs.dataset.openWorkspace);
      return;
    }
    const runAuto = e.target.closest('[data-rail-run-automation]');
    if (runAuto) {
      $('automationRunBtn').click();
      openWorkspaceTab('automation');
      return;
    }
  });

  $('usageRangeGroup').onclick = e => {
    const b = e.target.closest('[data-days]');
    if (!b) return;
    tokenDays = Number(b.dataset.days);
    $('usageRangeGroup').querySelectorAll('[data-days]').forEach(el => el.setAttribute('aria-pressed', String(el === b)));
    loadTokens();
  };

  $('statusFilters').onclick = e => {
    const b = e.target.closest('[data-status-chip]');
    if (!b) return;
    filterStatus = b.dataset.statusChip;
    renderFilters();
    renderTasks();
  };
  $('roleFilters').onclick = e => {
    const b = e.target.closest('[data-filter-chip]');
    if (!b) return;
    filterRole = b.dataset.filterChip;
    renderFilters();
    renderTasks();
  };
  $('projectFilter').onchange = e => { filterProject = e.target.value; renderFilters(); renderTasks(); };
  window.addEventListener('tribody-filter-role', e => { filterRole = e.detail || ''; renderFilters(); renderTasks(); });
  $('taskSearch').oninput = e => { filterQuery = e.target.value; renderTasks(); };

  document.addEventListener('click', async e => {
    const copyBtn = e.target.closest('[data-copy-text]');
    if (copyBtn) {
      try { await navigator.clipboard.writeText(copyBtn.dataset.copyText); showToast(t('copied')); } catch {}
      return;
    }
    const choiceBtn = e.target.closest('[data-task-choice]');
    if (choiceBtn) {
      window.TriBodyOrbit?.setTaskChoice?.(choiceBtn.dataset.taskChoice);
      return;
    }
    const ackBtn = e.target.closest('[data-anomaly-ack], [data-anomaly-ignore]');
    if (ackBtn && !state?.is_demo && !state?.read_only_client) {
      const id = ackBtn.dataset.anomalyAck || ackBtn.dataset.anomalyIgnore;
      await api('/api/anomalies/ack', {
        method: 'POST',
        body: JSON.stringify({ anomaly_id: id, action: ackBtn.dataset.anomalyAck ? 'ack' : 'ignore', minutes: 30 }),
      });
      await refresh();
      return;
    }
    const costChoice = e.target.closest('[data-cost-task]');
    if (costChoice) {
      $('costTaskSelect').value = costChoice.dataset.costTask;
      renderCosts();
      showCostBrief();
      return;
    }
    const handoffOpen = e.target.closest('[data-open-handoff]');
    if (handoffOpen) {
      const scope = activeScope();
      if (scope) openTaskDetail(scope.task_id);
      else showToast(local('当前没有进行中的任务', 'No active task'));
      return;
    }
    const inspectBtn = e.target.closest('[data-inspect-task]');
    if (inspectBtn) {
      toggleMenuBar(false);
      openTaskDetail(inspectBtn.dataset.inspectTask);
      return;
    }
    const handoff = e.target.closest('[data-handoff]');
    if (handoff && !state?.is_demo && !state?.read_only_client) {
      const form = $('commandForm');
      form.reset();
      form.dataset.taskId = handoff.dataset.handoff;
      $('commandTitle').textContent = local('Astra 接管指挥', 'Astra takes command');
      $('commandPrompt').textContent = local('填写 Astra 和 Opus 已确认的方案。保存后请复制简报，手动转交 Astra。', 'Enter the plan agreed by Astra and Opus. Copy the saved brief and forward it to Astra manually.');
      $('commandSubmit').textContent = local('确认并生成简报', 'Confirm and prepare brief');
      $('commandDialog').showModal();
      return;
    }
    const decBtn = e.target.closest('[data-resolve-decision]');
    if (decBtn && !state?.is_demo && !state?.read_only_client) {
      await api('/api/decisions/resolve', { method: 'POST', body: JSON.stringify({ decision_id: decBtn.dataset.resolveDecision, chosen: decBtn.dataset.choice }) });
      await refresh();
      return;
    }
    const stBtn = e.target.closest('[data-task-status]');
    if (stBtn && !state?.is_demo && !state?.read_only_client) {
      await api('/api/tasks/update', { method: 'POST', body: JSON.stringify({ task_id: stBtn.dataset.taskStatus, status: stBtn.dataset.next }) });
      await refresh();
      return;
    }
    const rwBtn = e.target.closest('[data-task-rework]');
    if (rwBtn && !state?.is_demo && !state?.read_only_client) {
      const tk = (state?.tasks || []).find(x => x.task_id === rwBtn.dataset.taskRework);
      await api('/api/tasks/update', { method: 'POST', body: JSON.stringify({ task_id: rwBtn.dataset.taskRework, status: 'in_progress', rework_count: (tk?.rework_count || 0) + 1 }) });
      await refresh();
      return;
    }
    const editQ = e.target.closest('[data-edit-quota]');
    if (editQ) {
      $('quotaForm').role.value = editQ.dataset.editQuota;
      $('quotaDialog').showModal();
    }
  });

  $('copyHandoffBtn').onclick = async () => {
    const text = handoffSummary();
    if (!text) return;
    try { await navigator.clipboard.writeText(text); showToast(t('copied')); } catch { showToast(local('复制失败，请手动选择', 'Copy failed')); }
  };
  $('downloadHandoffBtn').onclick = () => {
    const text = handoffSummary();
    if (!text) return;
    const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${inspectedTask?.task_id || 'handoff'}-handoff.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };

  $('costProjectSelect').onchange = $('costTaskSelect').onchange = () => { renderCosts(); showCostBrief(); };
  $('costRefreshBtn').onclick = async () => { await refresh(); showCostBrief(); };
  $('costRecordForm').onsubmit = async e => {
    e.preventDefault();
    if (state?.is_demo) await api('/api/demo/toggle', { method: 'POST', body: JSON.stringify({ enabled: false }) });
    const fd = new FormData(e.target);
    const values = {};
    for (const key of ['input_tokens', 'cache_read_tokens', 'output_tokens', 'total_tokens', 'quota_pct']) {
      if (fd.get(key) !== '') values[key] = Number(fd.get(key));
    }
    try {
      await api('/api/costs/record', {
        method: 'POST',
        body: JSON.stringify({
          task_id: fd.get('task_id'),
          role: fd.get('role'),
          phase: fd.get('phase'),
          session_id: fd.get('session_id') || '',
          values,
        }),
      });
      showToast(t('saved'));
      await refresh();
    } catch (err) { showToast(err.message); }
  };

  $('thresholdForm').onsubmit = async e => e.preventDefault();
  $('saveThresholdsBtn').onclick = async () => {
    if (state?.is_demo) await api('/api/demo/toggle', { method: 'POST', body: JSON.stringify({ enabled: false }) });
    const fd = new FormData($('thresholdForm'));
    const thresholds = {};
    for (const [key, value] of fd.entries()) thresholds[key] = Number(value);
    try {
      await api('/api/settings', { method: 'POST', body: JSON.stringify({ thresholds }) });
      showToast(t('saved'));
      await refresh();
    } catch (err) { showToast(err.message); }
  };
  $('automationForm').onsubmit = async e => {
    e.preventDefault();
    if (state?.is_demo) await api('/api/demo/toggle', { method: 'POST', body: JSON.stringify({ enabled: false }) });
    const form = e.target;
    try {
      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify({
          automation: {
            auto_accept: form.elements.auto_accept.checked,
            auto_rework: form.elements.auto_rework.checked,
            max_retries: Number(form.elements.max_retries.value || 0),
          },
        }),
      });
      showToast(t('saved'));
      await refresh();
    } catch (err) { showToast(err.message); }
  };
  $('automationRunBtn').onclick = async () => {
    if (state?.is_demo) await api('/api/demo/toggle', { method: 'POST', body: JSON.stringify({ enabled: false }) });
    const task = inspectedTask && (state?.tasks || []).some(x => x.task_id === inspectedTask.task_id) ? inspectedTask.task_id : null;
    try {
      const out = await api('/api/automation/run', { method: 'POST', body: JSON.stringify({ task_id: task }) });
      $('automationResults').textContent = out.enabled
        ? local(`已处理 ${out.changed} 个任务；重复调用会幂等返回。`, `${out.changed} task(s) processed; repeated calls are idempotent.`)
        : local('自动验收未启用；没有改变任何任务。', 'Automation is disabled; no task changed.');
      await refresh();
    } catch (err) { showToast(err.message); }
  };

  $('commandForm').onsubmit = async e => {
    e.preventDefault();
    const form = e.target;
    const task = state?.tasks.find(tk => tk.task_id === form.dataset.taskId);
    const plan = form.elements.plan.value.trim();
    if (!plan || !task || !jointPending(task) || state.is_demo || state.read_only_client || task.status === 'done') return;
    $('commandSubmit').disabled = true;
    try {
      const notes = '[Astra 6.3] ' + local('Astra 指挥，Opus 与 Astra 共同监督。双方确认的方案', 'Astra leads with joint Opus and Astra oversight. Agreed plan') + '\n' + plan + '\n' + task.notes.split('\n').slice(1).join('\n');
      await api('/api/tasks/update', {method:'POST', body:JSON.stringify({task_id:task.task_id, stage:'execute', status:'in_progress', progress:50, notes:notes.trimEnd()})});
      $('commandDialog').close();
      await refresh();
      openTaskDetail(task.task_id);
    } catch (err) { showToast(err.message); }
    finally { $('commandSubmit').disabled = false; }
  };

  $('copyBriefBtn').onclick = async () => {
    if (!inspectedTask) return;
    const text = `[${inspectedTask.task_id}] ${inspectedTask.title}\nProject: ${inspectedTask.project} | Owner: ${inspectedTask.owner} | Stage: ${inspectedTask.stage}\n${inspectedTask.notes || ''}`;
    try { await navigator.clipboard.writeText(text); showToast(t('copied')); } catch {}
  };

  let adviceSequence = 0;
  async function refreshAdvice() {
    const sequence = ++adviceSequence;
    const form = $('newTaskForm');
    if (!form) return;
    const payload = {
      title: form.elements.title.value,
      notes: form.elements.notes.value,
      track: form.elements.track.value,
      files: Number(form.elements.files.value || 0),
      risk: form.elements.risk.value,
    };
    try {
      const query = new URLSearchParams({files:payload.files,risk:payload.risk,track:payload.track});
      const category = $('adviceCategory').value;
      if (category) query.set('category',category);
      // Avoid sending the user's full task prompt in a URL or server access log.
      else if (/前端|界面|页面|样式|侧栏|交互|布局|视觉|css|html|frontend/i.test(payload.title)) query.set('category','frontend');
      else if (/批量|迁移|转换|batch|migration/i.test(payload.title)) query.set('category','batch');
      else if (/后端|接口|数据库|backend|api\b/i.test(payload.title)) query.set('category','backend');
      else query.set('category','general');
      const [out, analysis] = await Promise.all([
        api('/api/recommend', { method: 'POST', body: JSON.stringify(payload) }),
        state?.is_demo || state?.read_only_client ? null : api('/api/supervision?'+query).catch(()=>null)
      ]);
      if (sequence !== adviceSequence || !$('newTaskDialog').open) return;
      lastAdvice = out.recommendation || null;
      const rec = analysis?.recommendation;
      if (lastAdvice && rec && ['codex','dsh'].includes(rec.executor) && form.elements.owner.value !== 'advisor' && !['advisor','gate'].includes(lastAdvice.owner)) {
        const direct = rec.executor === 'codex';
        lastAdvice = {...lastAdvice, smart:rec, source:direct ? 'codex-direct-edit' : 'codex',
          owner:direct ? 'hub' : 'executor', reasons_zh:[rec.reason], reasons_en:[rec.reason]};
      }
      renderAdvice();
    } catch {}
  }

  function renderAdvice() {
    const box = $('dispatchAdvice');
    if (!box || !lastAdvice) return;
    const zh = i18n.getLang() === 'zh';
    const advice = lastAdvice;
    box.hidden = false;
    box.innerHTML = `
      ${advice.smart ? window.TriBodyBrief.advice(advice.smart) : `<strong>${local('本地规则建议', 'Local rule advice')} · ${esc(zh ? advice.label_zh : advice.label_en)}</strong>
      <p>${esc((zh ? advice.reasons_zh : advice.reasons_en).join(' · '))}</p>`}
      <small>${local('预估', 'Estimate')} ${esc(String(advice.estimate_minutes))}m · ${local('中枢', 'Hub')} ${esc(advice.hub)} · ${local('手动确认后只记录选择，不会启动外部客户端', 'manual confirmation only records the choice; no external client starts')}</small>
      <small>${local('可用额度', 'Available quota')} · Hub ${advice.quota?.hub_remaining_pct ?? '—'}% · ${local('监工', 'Supervisor')} ${advice.quota?.advisor_remaining_pct ?? '—'}%</small>
      ${advice.wait ? `<p class="advice-wait">${local('当前额度偏低，建议等待或确认后再派。', 'Quota is low; wait or confirm before dispatch.')}</p>` : ''}
      <div class="dialog-actions"><button type="button" data-use-advice="1">${local('采用建议', 'Use advice')}</button></div>
    `;
  }

  $('newTaskDialog').addEventListener('close', () => { ++adviceSequence; clearTimeout(adviceTimer); lastAdvice = null; $('dispatchAdvice').hidden=true; });
  $('newTaskBtn').onclick = () => { $('newTaskDialog').showModal(); refreshAdvice(); };
  $('newTaskDialog').addEventListener('click', e => {
    if (e.target.closest('[data-use-advice]') && lastAdvice) {
      const form = $('newTaskForm');
      form.elements.dispatch_source.value = lastAdvice.source;
      form.elements.estimate_minutes.value = lastAdvice.estimate_minutes;
      if (lastAdvice.owner) {
        form.elements.owner.value = lastAdvice.owner;
        if (lastAdvice.owner === 'advisor') form.elements.owner.dispatchEvent(new Event('change'));
      }
      renderAdvice();
    }
  });
  $('newTaskForm').addEventListener('input', e => {
    if (!e.target.closest('[name="title"],[name="notes"],[name="files"],[name="risk"],[name="track"],[name="owner"],#adviceCategory')) return;
    ++adviceSequence;
    lastAdvice = null;
    $('dispatchAdvice').hidden = true;
    clearTimeout(adviceTimer);
    adviceTimer = setTimeout(refreshAdvice, 450);
  });
  document.querySelectorAll('[data-close-modal]').forEach(btn => { btn.onclick = () => btn.closest('dialog').close(); });

  $('newTaskForm').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    if (fd.get('owner') === 'advisor') {
      fd.set('track', 'gate');
      fd.set('stage', 'plan');
      const rule = local('共同监督，双方确认方案后由 Astra 指挥。', 'Joint oversight. Astra leads after both agree.');
      fd.set('notes', `${jointTag} ${rule}\n${fd.get('notes') || ''}`.trimEnd());
      fd.set('dispatch_source', 'manual');
      fd.delete('initiator');
      fd.delete('executor');
    } else {
      const source = String(fd.get('dispatch_source') || 'manual');
      if (source === 'codex' || source === 'antigravity') {
        fd.set('initiator', source);
        fd.set('executor', 'dsh');
        fd.set('owner', 'executor');
      } else if (source === 'codex-direct-edit') {
        fd.set('executor', 'codex');
        fd.set('owner', 'hub');
        fd.delete('initiator');
      } else {
        fd.delete('initiator');
        fd.delete('executor');
      }
      const chosen = String(fd.get('dispatch_source') || 'manual');
      window.__tribodyDecision = {
        chosen,
        recommended: lastAdvice?.source || '',
        reason: (lastAdvice?.reasons_zh || []).join(' · '),
        source: 'user',
      };
    }
    fd.delete('dispatch_source');
    fd.delete('files');
    fd.delete('risk');
    if (!fd.get('estimate_minutes') && lastAdvice?.estimate_minutes) fd.set('estimate_minutes', lastAdvice.estimate_minutes);
    if (state?.is_demo) await api('/api/demo/toggle', { method: 'POST', body: JSON.stringify({ enabled: false }) });
    const payload = Object.fromEntries(fd.entries());
    if (window.__tribodyDecision) {
      payload.dispatch_decision = window.__tribodyDecision;
      delete window.__tribodyDecision;
    }
    await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
    e.target.reset();
    lastAdvice = null;
    $('dispatchAdvice').hidden = true;
    $('newTaskDialog').close();
    await refresh();
  };

  $('quotaForm').onsubmit = async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const resetLocal = fd.get('resets_at');
    const payload = {
      role: fd.get('role'),
      remaining_pct: Number(fd.get('remaining_pct')),
      burn_rate_pct_per_h: fd.get('burn_rate_pct_per_h') ? Number(fd.get('burn_rate_pct_per_h')) : null,
      window_label: fd.get('window_label') || '5h window',
      resets_at: resetLocal ? new Date(String(resetLocal)).toISOString() : null,
      source: 'manual',
    };
    if (state?.is_demo) await api('/api/demo/toggle', { method: 'POST', body: JSON.stringify({ enabled: false }) });
    await api('/api/quotas', { method: 'POST', body: JSON.stringify(payload) });
    $('quotaDialog').close();
    await refresh();
  };

  $('copyPromptBtn').onclick = async () => {
    try {
      await navigator.clipboard.writeText($('starterPromptBox').value);
      $('copyPromptBtn').textContent = t('copied');
      setTimeout(() => { $('copyPromptBtn').textContent = t('copyPrompt'); }, 1800);
    } catch {}
  };

  $('saveRolesBtn').onclick = async () => {
    const fd = new FormData($('rolesForm'));
    const roles = {};
    for (const id of ['hub', 'executor', 'advisor']) {
      roles[id] = { name: String(fd.get(`${id}_name`) || id).trim(), provider: String(fd.get(`${id}_provider`) || '').trim() };
    }
    await api('/api/config', { method: 'POST', body: JSON.stringify({ roles }) });
    showToast(t('saved'));
    await refresh();
  };

  // Keyboard shortcuts
  document.addEventListener('keydown', e => {
    if (e.isComposing) return;
    const key = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && key === 'k') {
      e.preventDefault();
      if (e.repeat) return;
      if ($('cmdDialog').open) $('cmdDialog').close();
      else $('cmdBtn').click();
      return;
    }
    if (key === 'escape') {
      if (document.querySelector('dialog[open]')) return;
      if (openModelId) { openModelId = ''; syncTopCards(); return; }
      if (!$('menuBarPopover').hidden) { toggleMenuBar(false); return; }
      if (railOpen && railCat !== 'overview') railPage('overview');
      return;
    }
    if (document.querySelector('dialog[open]') || e.target.closest('input,textarea,select')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (key === 'm') { e.preventDefault(); toggleMenuBar(); }
    else if (key === '1') openWorkspaceTab('overview');
    else if (key === '2') openWorkspaceTab('tasks');
    else if (key === '3') openWorkspaceTab('usage');
    else if (key === '4') openWorkspaceTab('models');
    else if (key === '5') openWorkspaceTab('automation');
    else if (key === '6') openWorkspaceTab('setup');
    else if (key === 'r') refresh();
    else if (key === 't') $('themeBtn').click();
    else if (key === 'd' && !$('demoToggle').disabled) $('demoToggle').click();
    else if (key === 'n' && !$('newTaskBtn').hidden) $('newTaskBtn').click();
    else if (key === '/') { e.preventDefault(); document.querySelector('[data-tab="overview"]').click(); $('taskSearch').focus(); }
    else if (e.key === '?') $('helpDialog').showModal();
  });

  applyI18nStatic();
  refresh();
})();
