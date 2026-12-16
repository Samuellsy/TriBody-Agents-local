// Local, read-only briefing. Do not copy prompts, logs, or command strings.
window.TriBodyBrief = (() => {
  const local = (zh,en) => window.TriBodyI18n.getLang() === 'zh' ? zh : en;
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const number = n => Number.isFinite(n) ? n.toLocaleString('en-US') : '—';
  const status = value => ({
    passed:local('通过','Passed'), failed:local('未通过','Failed'),
    blocked:local('受阻','Blocked'), skipped:local('未执行','Skipped'),
    pending:local('等待检查','Pending'), running:local('检查中','Running'),
    partial:local('部分完成','Partial'), unverified:local('未验证','Unverified'),
    not_run:local('未执行','Not run'),unknown:local('未知','Unknown'),error:local('检查出错','Error')
  })[value] || value || local('未验证','Unverified');
  const values = v => (Array.isArray(v) ? v : [v]).map(x =>
    typeof x === 'string' ? x : x?.label || x?.name || x?.reason || x?.summary).filter(Boolean);
  const categoryName = key => ({
    frontend:local('前端交互','Frontend'), backend:local('后端逻辑','Backend'),
    general:local('未细分','General'), batch:local('批量处理','Batch')
  })[key] || key;
  const warning = key => ({
    edge_cleanup_timeout:local('Edge 清理超时，请核对残留进程','Edge cleanup timed out'),
    usage_missing:local('尚无可归属的用量','Usage not attributed'),
    verification_not_run:local('尚无程序验收结果','No check results yet'),
    no_verification_configured:local('未配置检查','No checks configured'),
    workspace_outside_allowed_roots:local('工作区不在允许范围','Workspace not allowed'),
    verification_failed:local('程序验收未通过','Checks failed'),
    verification_blocked:local('程序验收受阻','Checks blocked')
  })[key] || key;
  function brief(task, row) {
    const c = row?.checks || {};
    const verified = task.supervisor_review?.status === 'reviewed' && task.supervisor_review?.evidence;
    const issues = [...values(c.failures), ...values(c.unverified), ...values(row?.warnings)];
    const evidence = [...values(c.evidence?.artifacts), ...values(c.evidence)];
    const browser = c.evidence?.browser;
    if (browser) {
      issues.push(...values(browser.warnings));
      evidence.push(local('浏览器检查','Browser checks')+' · '+number(browser.viewports)+local(' 个视口',' viewports')+' · '+number(browser.screenshots)+local(' 张截图',' screenshots'));
    }
    for (const check of c.evidence?.checks || []) {
      if (browser && check.status === 'passed' && check.ok !== false) continue;
      const description = [check.id, check.summary || check.reason || status(check.status)].filter(Boolean).join(' · ');
      if (check.ok === false || check.status === 'failed') issues.push(description);
      else evidence.push(description);
    }
    if (c.reason) issues.push(c.reason);
    const lines = [
      `${task.task_id} · ${local('程序验收','Checks')} ${status(c.status)}`,
      `${local('通过','Passed')} ${number(c.passed)} · ${local('失败','Failed')} ${number(c.failed)} · ${local('跳过','Skipped')} ${number(c.skipped)}`,
      `${local('自主修复','Self-repairs')} ${number(row?.repairs)} · ${local('退回','Returns')} ${number(task.rework_count)} · ${verified ? local('有顾问评审记录','Review recorded') : local('无顾问评审记录','No review recorded')}`
    ];
    if (browser) lines[1] += local(' ｜ 浏览器通过 ',' | Browser passed ')+number(browser.passed)+local('，失败 ', ', failed ')+number(browser.failed)+local('，跳过 ', ', skipped ')+number(browser.skipped);
    if (!c.status) issues.push(local('没有可核对的程序验收结果','No check results available'));
    return {lines, issues:[...new Set(issues.map(warning))], evidence};
  }
  function usageTable(row) {
    const usage = row?.usage || {};
    const columns = [local('模型','Model'), local('未缓存输入','Uncached input'),local('缓存读','Cache read'),local('输出','Output'),local('调用','Calls')];
    columns.push(local('费用','Fee'));
    const rows = [['Codex',usage.codex],['DSH',usage.dsh]].map(([name,u])=>{
      const fee = u?.fee?.available && Number.isFinite(u.fee.amount) ? u.fee.amount+' '+(u.fee.currency || '') : '—';
      const quality = u?.available ? (u.quality === 'measured' ? local('实测','Measured') : u.quality) : local('未归属','Unattributed');
      return `<tr><th>${name} <small>${esc(quality)}</small></th>${[u?.input,u?.cached,u?.output,u?.calls].map(n=>`<td>${number(n)}</td>`).join('')}<td>${esc(fee)}</td></tr>`;
    });
    return `<div class="table-wrap"><table><thead><tr>${columns.map(v=>`<th>${v}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>
      <small>${local('按任务会话归属。缺少记录或费率时显示 —，缓存读取单独统计。','Session attribution. Missing usage or rates show —. Cache reads are separate.')}</small>`;
  }
  function historyTable(history) {
    if (!Array.isArray(history) || !history.length) return '';
    return `<details class="brief-history"><summary>${local('按类型查看首次验收','First review by category')}</summary>
      <div class="table-wrap"><table><thead><tr><th>${local('类型','Type')}</th><th>${local('明确首验','Reviewed')}</th><th>${local('通过','Passed')}</th><th>${local('退回','Returned')}</th><th>${local('首验通过率','First pass')}</th></tr></thead>
      <tbody>${history.map(h=>{
        const n = Number.isFinite(h.passed) && Number.isFinite(h.returned) ? h.passed+h.returned : null;
        return `<tr><td>${esc(categoryName(h.category))}</td><td>${number(n)}</td><td>${number(h.passed)}</td><td>${number(h.returned)}</td><td>${n ? (100*h.passed/n).toFixed(1)+'%' : '—'}${h.low_sample ? local(' · 小样本',' · limited') : ''}</td></tr>`;
      }).join('')}</tbody></table></div>
      <small>${local('只统计结果明确的首次验收。直接完成、待评审和单独的程序通过不计入。','Only explicit first reviews count. Automated passes alone are excluded.')}</small></details>`;
  }
  const requests = new WeakMap();
  async function show(host, task, api, full=false) {
    if (!host) return;
    const ticket = {};
    requests.set(host,ticket);
    host.hidden = !task;
    host.textContent = '';
    if (!task) return;
    host.textContent = local('正在核对验收记录…','Loading check results…');
    try {
      const data = await api('/api/supervision?task='+encodeURIComponent(task.task_id));
      if (requests.get(host) !== ticket) return;
      const row = data.tasks?.[task.task_id];
      const {lines,issues,evidence} = brief(task,row);
      const pointers = evidence.slice(0,4).join(' · ');
      const text = [...lines,...issues.slice(0,4),pointers].filter(Boolean).join('\n');
      host.innerHTML = `<div class="brief-head"><strong>${esc(lines[0])}</strong><button type="button" data-copy-checks>${local('复制简报','Copy brief')}</button></div>
        <div>${esc(lines[1])}</div><small>${esc(lines[2])}</small>
        ${issues.length ? `<p class="brief-warn">${esc(issues.slice(0,3).join(' · '))}</p>` : ''}
        ${evidence.length || issues.length>3 ? `<details><summary>${local('检查证据与其他说明','Evidence and notes')}</summary>${[...issues.slice(3),...evidence].map(v=>`<p>${esc(v)}</p>`).join('')}</details>` : ''}
        ${full ? usageTable(row)+historyTable(data.history) : ''}`;
      const copy = host.querySelector('[data-copy-checks]');
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(text); copy.textContent=local('已复制','Copied'); }
        catch { copy.textContent=local('复制失败','Copy failed'); }
      };
    } catch {
      if (requests.get(host) === ticket) host.textContent = local('暂时无法读取本机验收记录','Local verification records unavailable');
    }
  }
  function advice(r) {
    if (!r) return '';
    const modes = r.comparison?.modes || {};
    const label = {insufficient:local('样本不足','Insufficient data'),low:local('低','Low'),medium:local('中','Medium'),high:local('高','High')}[r.confidence];
    const rows = [['direct','Codex'],['dsh','DSH']].map(([key,name])=>{
      const item = modes[key] || {};
      const minutes = Number.isFinite(item.avg_duration_ms) ? Math.round(item.avg_duration_ms/60000)+' min' : '—';
      return `<tr><th>${name}</th><td>${number(item.first_samples)}</td><td>${minutes}</td><td>${number(item.avg_codex_new_tokens)}</td><td>${number(item.avg_dsh_tokens)}</td><td>${esc(item.avg_fee ?? '—')}</td></tr>`;
    });
    return `<strong>${esc(categoryName(r.category))} · ${local('建议','Suggested')} ${r.executor === 'codex' ? 'Codex' : esc(String(r.executor || '—').toUpperCase())}</strong>
      <p>${esc(r.reason)}</p>
      <small>${local('同类样本','Samples')} ${number(r.samples)} · ${local('置信度','Confidence')} ${esc(label || r.confidence || '—')}</small>
      ${r.comparison?.available ? `<details><summary>${local('同类平均消耗','Category averages')}</summary><div class="table-wrap"><table><thead><tr>${[local('执行者','Mode'),local('首验','N'),local('耗时','Time'),'Codex Token','DSH Token',local('费用','Fee')].map(c=>'<th>'+c+'</th>').join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div></details>` : `<small>${local('暂无可靠成本对照','No reliable cost comparison')}</small>`}`;
  }
  return {show,brief,historyTable,usageTable,advice};
})();
