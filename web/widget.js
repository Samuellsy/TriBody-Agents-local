(() => {
  'use strict';
  const i18n = window.TriBodyI18n;
  const usage = window.TriBodyModelUsage;
  const t = k => i18n.t(k);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const savedTheme = localStorage.getItem('tribody-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.dataset.theme = savedTheme;

  let raw = null;
  let latest = null;

  function render(data) {
    const lang = i18n.getLang();
    const roles = data.config?.roles || {};
    const pending = (data.decisions || []).filter(d => d.status === 'pending');
    const running = (data.tasks || []).filter(tk => tk.status === 'in_progress' || tk.status === 'review');

    document.getElementById('widgetStatus').textContent = pending.length
      ? t('popoverPending').replace('{n}', pending.length)
      : running.length
        ? t('popoverRunning').replace('{n}', running.length)
        : t('popoverReady');
    document.getElementById('widgetUpdated').textContent = data.server_time
      ? new Date(data.server_time).toLocaleTimeString(lang === 'zh' ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit' })
      : '';

    document.getElementById('widgetRings').innerHTML = (data.orbit?.nodes || [])
      .map(n => usage.miniQuotaHtml(n))
      .join('');

    const decEl = document.getElementById('widgetDecision');
    if (pending.length) {
      decEl.hidden = false;
      decEl.innerHTML = `<p style="margin:0;font-size:12px;font-weight:600">${esc(pending[0].question)}</p>`;
    } else {
      decEl.hidden = true;
    }

    document.getElementById('widgetTasks').innerHTML = running.length
      ? running.slice(0, 4).map(tk => {
          const color = roles[tk.owner]?.color || '#22d3ee';
          const pct = Math.max(8, Math.min(100, Number(tk.progress) || 50));
          return `<div class="popover-task-row" style="--row-color:${esc(color)}"><i class="charge-bg" style="width:${pct}%"></i><span class="popover-task-title">${esc(tk.title)}</span><b class="popover-task-pct">${pct}%</b></div>`;
        }).join('')
      : `<p class="empty-note" style="margin:0">${t('popoverNoTasks')}</p>`;

    const scope = data.task_scope?.active
      ? `${lang === 'zh' ? (data.task_scope.origin_zh || '直派') : (data.task_scope.origin_en || 'Direct')} · ${usage.taskScopeText(data)}`
      : '';
    const r = data.routing || {};
    document.getElementById('widgetRoute').textContent = scope
      || (lang === 'zh' ? r.summary_zh : r.summary_en);
    document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  }

  async function poll() {
    try {
      const res = await fetch(`/api/state?lang=${encodeURIComponent(i18n.getLang())}${window.TriBodyOrbit?.taskQuery?.() || ''}`, { cache: 'no-store' });
      raw = window.TriBodyOrbit.withTaskScope(await res.json());
      latest = usage.decorateSnapshot(raw);
      render(latest);
      const stateToken = raw;
      const metricsToken = usage.getMetrics()?.generated_at;
      usage.loadMetrics().then(() => {
        if (raw !== stateToken || document.hidden) return;
        if (usage.getMetrics()?.generated_at === metricsToken) return;
        latest = usage.decorateSnapshot(raw);
        render(latest);
      });
    } catch {
      document.getElementById('widgetRoute').textContent = t('statusOffline');
    }
  }

  document.addEventListener('tribody-model-change', () => {
    if (!raw) return;
    latest = usage.decorateSnapshot(raw);
    render(latest);
  });
  document.addEventListener('tribody-task-choice', () => {
    poll();
  });

  document.getElementById('widgetRefresh').onclick = poll;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll();
  });
  poll();
  setInterval(() => {
    if (!document.hidden) poll();
  }, 5000);
})();
