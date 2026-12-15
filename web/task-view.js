// A single presentation of active work and completed history for both orbit pages.
window.TriBodyTaskView = (() => {
  const $ = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const local = (zh, en) => window.TriBodyI18n.getLang() === 'zh' ? zh : en;
  function time(at) {
    const d = new Date(at);
    return Number.isFinite(d.getTime()) ? d.toLocaleTimeString('en-GB', {hour:'2-digit',minute:'2-digit'}) : '—';
  }
  function merged(snapshot, id, rows) {
    const notes = snapshot?.codex_progress?.[id];
    if (!notes?.length) return rows;
    return [...rows, ...notes].sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
  }
  function fmtCompactTokens(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num < 0) return local('未记录', 'Unavailable');
    if (num >= 1e6) return (num / 1e6).toFixed(1) + 'M tok';
    if (num >= 1e3) return (num / 1e3).toFixed(1) + 'k tok';
    return Math.round(num) + ' tok';
  }
  function fmtCompactDuration(ms) {
    const num = Number(ms);
    if (!Number.isFinite(num) || num < 0) return '—';
    const sec = Math.round(num / 1000);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }
  function cleanMilestoneText(raw) {
    const text = String(raw ?? '');
    if (window.TriBodyI18n.getLang() !== 'zh') return text;
    return text.replace(/\s*·\s*no_verification_configured\b/g, '');
  }
  function message(row) {
    const text = cleanMilestoneText(row.text ?? '');
    const note = row.phase === 'commentary';
    const label = note ? '<b class="progress-author">Codex</b>' : '';
    if (text.length <= 38 && !text.includes('\n')) return `<span>${label}${esc(text)}</span>`;
    const key = esc([row.at,row.phase,text.slice(0,24)].join('|'));
    return `<details class="progress-note" data-note="${key}"><summary>${label}<span>${esc(text)}</span><small class="read-more">${local('展开全文','Read more')} ﹀</small><small class="read-less">${local('收起','Collapse')} ︿</small></summary></details>`;
  }
  // Live snapshots can replace a panel just to update its timer.
  function repaint(host, html) {
    const open = new Set(Array.from(host.querySelectorAll('details[data-note][open]'), el => el.dataset.note));
    const top = host.scrollTop;
    const listTop = host.querySelector('.current-timeline,.orbit-task-timeline')?.scrollTop;
    host.innerHTML = html;
    for (const el of host.querySelectorAll('details[data-note]')) el.open = open.has(el.dataset.note);
    const list = host.querySelector('.current-timeline,.orbit-task-timeline');
    if (list && listTop) list.scrollTop = listTop;
    host.scrollTop = top;
  }
  function timeline(rows) {
    return '<ol class="orbit-task-timeline">' + rows.slice().reverse().map(row =>
      `<li data-phase="${esc(row.phase)}"><time>${time(row.at)}</time>${message(row)}</li>`
    ).join('') + '</ol>';
  }
  const toggle = $('currentTaskToggle');
  const body = $('currentTaskBody');
  const key = 'tribody-task-panel-fold-v2';
  function fold(closed) {
    body.hidden = closed;
    toggle.textContent = closed ? '+' : '−';
    toggle.setAttribute('aria-expanded', String(!closed));
    toggle.setAttribute('aria-label', closed ? local('展开任务','Expand task') : local('收起任务','Collapse task'));
    $('currentTaskPanel').classList.toggle('is-folded',closed);
  }
  if (toggle) {
    try { fold(localStorage.getItem(key) === '1'); } catch { fold(false); }
    toggle.onclick = () => {
      fold(!body.hidden);
      try { localStorage.setItem(key, body.hidden ? '1' : '0'); } catch {}
    };
    body.addEventListener('click', e => {
      const choice = e.target.closest('[data-panel-choice]');
      if (choice) window.TriBodyOrbit.setTaskChoice(choice.dataset.panelChoice);
    });
  }
  let lastHtml, panelId, showAll = false, latest;
  body?.addEventListener('click', e => {
    if (!e.target.closest('[data-panel-history]') || !latest) return;
    showAll = !showAll;
    render(...latest);
    body.querySelector('[data-panel-history]')?.focus({preventScroll:true});
  });
  function render(snapshot, orbit) {
    if (!body || !snapshot) return null;
    const scope = snapshot.task_scope?.active ? snapshot.task_scope : orbit.task_scope?.active ? orbit.task_scope : null;
    const tasks = snapshot.tasks || [];
    const recent = list => list.sort((a,b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
    const task = scope ? tasks.find(t => t.task_id === scope.task_id) || scope :
      recent(tasks.filter(t => ['review','in_progress','blocked'].includes(t.status))) ||
      recent(tasks.filter(t => t.status === 'done'));
    const done = task?.status === 'done';
    const heading = done ? local('最近任务','Latest task') : local('当前任务','Current task');
    $('taskPanelHeading').textContent = heading;
    fold(body.hidden);
    if (!task) {
      lastHtml = '';
      body.innerHTML = '<p class="empty-note">'+local('暂无任务。派单后，这里会显示进度和阶段记录。','Progress will appear after the first dispatch.')+'</p>';
      return null;
    }
    const id = task.task_id;
    const report = snapshot.practical?.cost?.by_task?.[id];
    const p = scope?.progress || {};
    latest = [snapshot, orbit];
    if (id !== panelId) { panelId = id; showAll = false; }
    const rows = merged(snapshot, id, p.timeline?.length ? p.timeline : report?.timeline || []);
    const pct = done ? 100 : Math.min(99,Math.max(0,Number(p.pct ?? task.progress) || 0));
    const phase = done ? local('已完成','Completed') : local(p.phase_zh,p.phase_en) ||
      ({blocked:local('阻塞','Blocked'), review:local('待处理','Needs attention')})[task.status] || local('进行中','Active');
    const origin = local(scope?.origin_zh, scope?.origin_en) ||
      ({codex:'Codex',antigravity:'Antigravity',neon:'Neon'})[task.initiator];
    const title = task.title || p.title || id;
    // The list/card shows the one-line name; the raw brief stays one click away.
    const summary = String(task.summary || '').trim() || title;
    const briefExpanded = summary !== title;
    const executor = task.executor === 'dsh' || scope ? 'DeepSeek' : task.executor || (snapshot.codex_progress?.[id]?.length ? 'Codex' : '');
    const cost = report?.cost;
    const estimate = cost?.codex_session;
    const exactUsage = cost?.available && Number.isFinite(cost.tokens?.total)
      ? cost.tokens.total.toLocaleString() + ' tokens'
      : estimate?.available && estimate.exclusive_interval && Number.isFinite(estimate.delta_tokens)
        ? local('会话估算 ', 'Session est. ') + estimate.delta_tokens.toLocaleString() + ' tokens'
        : local('未记录', 'Unavailable');
    const usage = cost?.available && Number.isFinite(cost.tokens?.total)
      ? fmtCompactTokens(cost.tokens.total)
      : estimate?.available && estimate.exclusive_interval && Number.isFinite(estimate.delta_tokens)
        ? '~' + fmtCompactTokens(estimate.delta_tokens)
        : local('未记录', 'N/A');
    const ms = report?.durations?.total_ms;
    const seconds = Math.round(ms/1000);
    const exactDuration = Number.isFinite(ms) ? Math.floor(seconds/60)+'m '+seconds%60+'s' : '—';
    const duration = fmtCompactDuration(ms);
    const alerts = report?.anomalies || snapshot.practical?.anomalies?.filter(a => a.task_id === id) || [];
    const choices = scope?.active_tasks || [];
    const html = `
      ${choices.length>1 ? '<div class="current-task-switch">'+choices.map(t => {
        const raw = String(t.summary || t.title || t.task_id || '');
        const label = raw.length > 12 ? raw.slice(0, 12) + '…' : raw;
        return `<button type="button" data-panel-choice="${esc(t.task_id)}" class="${t.task_id===id?'is-current':''}" title="${esc(raw)}">${esc(label)}</button>`;
      }).join('')+'</div>':''}
      ${briefExpanded
        ? `<details class="current-task-brief"><summary><p class="current-task-title">${esc(summary)}</p><small class="read-more">${local('展开原文','Show brief')}</small></summary><p class="current-task-original">${esc(title)}</p></details>`
        : `<p class="current-task-title">${esc(title)}</p>`}
      <div class="current-progress"><div><span>${esc(phase)}</span><b>${done?'':local('预估 ','Est. ')}${pct}%</b></div><i><u style="width:${pct}%"></u></i></div>
      <h3 class="progress-heading">${local('阶段记录','Milestones')}
        ${rows.length > 2 ? `<button type="button" data-panel-history aria-expanded="${showAll}">${showAll ? local('收起','Collapse') : local('全部','All')+' ('+rows.length+')'}</button>` : ''}
      </h3>
      ${rows.length ? timeline(showAll ? rows : rows.slice(-2)) : '<p class="empty-note">'+local('暂无阶段记录','No milestones yet')+'</p>'}
      <div class="current-task-cost">
        <div title="${esc(exactUsage)}"><span>${local('消耗','Usage')}</span><b>${esc(usage)}</b></div>
        <div title="${esc(exactDuration)}"><span>${local('耗时','Duration')}</span><b>${esc(duration)}</b></div>
        <div><span>${local('返工','Rework')}</span><b>${esc(task.rework_count || 0)}</b></div>
      </div>
      ${alerts.length ? '<p class="current-task-alert">'+esc(local(alerts[0].reason_zh,alerts[0].reason_en))+'</p>' : ''}
      <div class="task-panel-buttons">
        <button type="button" data-show-progress>${local('查看进度记录','View progress')}</button>
        ${$('orbitMount') ? `<button type="button" data-inspect-task="${esc(id)}">${local('详情与交接','Details & handoff')}</button>` : ''}
      </div>`;
    if (html !== lastHtml) { repaint(body, html); lastHtml = html; }
    return {...p,task_id:id,title,pct,timeline:rows,phase_zh:phase,phase_en:phase,done,origin,auto:!!scope && !done};
  }
  return {render,timeline,time,merged,message,repaint};
})();
