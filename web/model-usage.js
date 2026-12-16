/* TriBody live model-usage view.
 *
 * Shared by the cockpit, standalone orbit and mini widget so that every surface
 * shows the same selected short model, source, windows, expiry and measured
 * activity. The collector-owned JSON is the only live source of quota numbers;
 * model choices are local display state and never change real dispatch routing.
 */
(function (global) {
  'use strict';

  const hasDom = typeof window !== 'undefined' && typeof document !== 'undefined';
  const STORAGE_KEY = 'tribody-model-choice-v1';

  const MODELS = Object.freeze({
    astra: {
      id: 'astra',
      label: 'Astra',
      source: 'codex',
      sourceZh: 'Codex 账户共享额度',
      sourceEn: 'Codex account shared quota',
    },
    neon: {
      id: 'neon',
      label: 'Neon',
      source: 'gemini_shared',
      sourceZh: 'Gemini 共享额度（Neon/Carbon）',
      sourceEn: 'Gemini shared quota (Neon/Carbon)',
    },
    carbon: {
      id: 'carbon',
      label: 'Carbon',
      source: 'gemini_shared',
      sourceZh: 'Gemini 共享额度（Carbon/Neon）',
      sourceEn: 'Gemini shared quota (Carbon/Neon)',
    },
    opus: {
      id: 'opus',
      label: 'Opus',
      source: 'claude',
      sourceZh: 'Claude 订阅 · Opus 独立额度',
      sourceEn: 'Claude subscription · Opus quota',
    },
    v4: {
      id: 'v4',
      label: 'DeepSeek',
      source: 'dsh',
      sourceZh: 'DeepSeek 本项目会话实测',
      sourceEn: 'DeepSeek project-session measurement',
    },
  });

  const VENDOR_SVGS = Object.freeze({
    openai: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22.28 9.82a5.98 5.98 0 0 0-.52-4.91A6.05 6.05 0 0 0 15.25 2a6.06 6.06 0 0 0-10.23 2.18 5.98 5.98 0 0 0-4 2.9 6.05 6.05 0 0 0 .74 7.1 5.98 5.98 0 0 0 .51 4.91 6.05 6.05 0 0 0 6.51 2.9A5.98 5.98 0 0 0 13.26 24a6.06 6.06 0 0 0 5.77-4.21 5.99 5.99 0 0 0 4-2.9 6.06 6.06 0 0 0-.75-7.07zM13.26 22.43a4.48 4.48 0 0 1-2.88-1.04l.14-.08 4.78-2.76a.8.8 0 0 0 .39-.68v-6.74l2.02 1.17a.07.07 0 0 1 .04.05v5.58a4.5 4.5 0 0 1-4.49 4.5zM3.6 18.3a4.47 4.47 0 0 1-.54-3.01l.14.08 4.78 2.76a.78.78 0 0 0 .78 0l5.84-3.37v2.33a.08.08 0 0 1-.03.06l-4.84 2.79a4.5 4.5 0 0 1-6.13-1.64zM2.34 7.9a4.49 4.49 0 0 1 2.37-1.97V11.6a.77.77 0 0 0 .39.68l5.81 3.35-2.02 1.17a.08.08 0 0 1-.07 0l-4.83-2.79A4.5 4.5 0 0 1 2.34 7.9zm16.6 3.85L13.1 8.36l2.02-1.16a.08.08 0 0 1 .07 0l4.83 2.79a4.49 4.49 0 0 1-.68 8.1v-5.67a.79.79 0 0 0-.4-.67zm2.01-3.02-.14-.09-4.77-2.78a.78.78 0 0 0-.79 0L9.41 9.23V6.9a.07.07 0 0 1 .03-.06l4.83-2.79a4.5 4.5 0 0 1 6.68 4.66zM8.31 12.86l-2.02-1.16a.08.08 0 0 1-.04-.06V6.07a4.5 4.5 0 0 1 7.38-3.45l-.14.08L8.7 5.46a.8.8 0 0 0-.39.68zm1.1-2.37 2.6-1.5 2.6 1.5v3l-2.6 1.5-2.6-1.5z"/></svg>',
    gemini: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" fill="#3186FF"></path><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" fill="url(#lobe-icons-gemini-0-_R_0_)"></path><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" fill="url(#lobe-icons-gemini-1-_R_0_)"></path><path d="M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z" fill="url(#lobe-icons-gemini-2-_R_0_)"></path><defs><linearGradient gradientUnits="userSpaceOnUse" id="lobe-icons-gemini-0-_R_0_" x1="7" x2="11" y1="15.5" y2="12"><stop stop-color="#08B962"></stop><stop offset="1" stop-color="#08B962" stop-opacity="0"></stop></linearGradient><linearGradient gradientUnits="userSpaceOnUse" id="lobe-icons-gemini-1-_R_0_" x1="8" x2="11.5" y1="5.5" y2="11"><stop stop-color="#F94543"></stop><stop offset="1" stop-color="#F94543" stop-opacity="0"></stop></linearGradient><linearGradient gradientUnits="userSpaceOnUse" id="lobe-icons-gemini-2-_R_0_" x1="3.5" x2="17.5" y1="13.5" y2="12"><stop stop-color="#FABC12"></stop><stop offset=".46" stop-color="#FABC12" stop-opacity="0"></stop></linearGradient></defs></svg>',
    claude: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" fill="#D97757" fill-rule="nonzero"></path></svg>',
    deepseek: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z" fill="#4D6BFE"></path></svg>',
  });

  function vendorForModel(keyOrLabel) {
    const raw = String(keyOrLabel || '').trim().toLowerCase();
    if (!raw) return '';
    if (raw.includes('astra') || raw.includes('codex') || raw.includes('openai') || raw.includes('gpt')) return 'openai';
    if (raw.includes('neon') || raw.includes('carbon') || raw.includes('gemini')) return 'gemini';
    if (raw.includes('opus') || raw.includes('claude') || raw.includes('anthropic')) return 'claude';
    if (raw === 'v4' || raw.includes('deepseek') || raw.includes('dsh')) return 'deepseek';
    return '';
  }

  function modelIconHtml(keyOrLabel, extraClass = '') {
    const vendor = vendorForModel(keyOrLabel);
    const svg = VENDOR_SVGS[vendor];
    if (!svg) return '';
    const cls = extraClass ? ` ${esc(extraClass)}` : '';
    return `<span class="model-brand-icon brand-${vendor}${cls}" aria-hidden="true">${svg}</span>`;
  }

  function renderProviderInline(text, fallbackModelId = '') {
    const raw = String(text ?? '').trim();
    if (!raw) return fallbackModelId ? modelIconHtml(fallbackModelId, 'is-sm') : '';
    const parts = raw.split(/\s*\+\s*/);
    return parts.map((part, idx) => {
      const vendor = vendorForModel(part) || (parts.length === 1 ? vendorForModel(fallbackModelId) : '');
      const icon = vendor ? modelIconHtml(vendor, 'is-sm') : '';
      const cls = vendor === 'openai' && /^astra\b/i.test(part) ? 'model-inline-token astra' : 'model-inline-token';
      return `${idx > 0 ? '<span class="model-inline-sep">+</span>' : ''}<span class="${cls}">${icon}<span>${esc(part)}</span></span>`;
    }).join('');
  }

  const OPTIONS = Object.freeze({
    daily: Object.freeze({
      hub: Object.freeze(['neon', 'astra']),
      executor: Object.freeze(['v4']),
      advisor: Object.freeze(['astra', 'opus']),
    }),
    direct: Object.freeze({
      hub: Object.freeze(['astra', 'neon']),
      executor: Object.freeze(['v4']),
      advisor: Object.freeze(['carbon', 'opus']),
    }),
    antigravity: Object.freeze({
      hub: Object.freeze(['neon']),
      executor: Object.freeze(['v4']),
      advisor: Object.freeze(['astra', 'opus']),
    }),
  });

  const DEFAULTS = Object.freeze({
    daily: Object.freeze({ hub: 'neon', executor: 'v4', advisor: 'astra' }),
    direct: Object.freeze({ hub: 'astra', executor: 'v4', advisor: 'carbon' }),
    antigravity: Object.freeze({ hub: 'neon', executor: 'v4', advisor: 'astra' }),
  });

  const ROLE_NAMES = Object.freeze({ hub: 'Hub', executor: 'Executor', advisor: 'Supervisors' });
  const ROLE_ZH = Object.freeze({ hub: '中枢', executor: '执行', advisor: '监工组' });
  const VALID_SOURCES = new Set(['codex', 'gemini_shared', 'claude', 'dsh']);
  const VALID_STATUS = new Set(['ok', 'stale', 'expired', 'unavailable', 'idle']);

  let metrics = null;
  let serverContext = null;
  let metricsFetchState = 'idle';
  let metricsFetchedAt = 0;
  let metricsRequestId = 0;
  let tickerStarted = false;
  const memoryChoices = { daily: {}, direct: {}, antigravity: {} };
  const sceneSnapshots = new WeakMap();
  const sceneObservers = new WeakMap();

  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  function getLang() {
    try {
      return global.TriBodyI18n?.getLang?.() === 'en' ? 'en' : 'zh';
    } catch {
      return 'zh';
    }
  }

  const local = (zh, en) => (getLang() === 'zh' ? zh : en);

  function finite(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value);
      if (Number.isFinite(n)) return n;
    }
    return null;
  }

  function clampPct(value) {
    const n = finite(value);
    if (n === null) return null;
    return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
  }

  function timestamp(value) {
    if (!value) return null;
    const ms = Date.parse(String(value));
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }

  function compactNumber(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    return new Intl.NumberFormat('en', {
      notation: 'compact',
      maximumFractionDigits: n >= 1000 ? 1 : 0,
    }).format(n);
  }

  function formatRuntime(ms) {
    const sec = Math.max(0, Math.floor(Number(ms) / 1000));
    if (!Number.isFinite(sec)) return '—';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
    if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${s}s`;
  }

  function formatAgo(iso, now = Date.now()) {
    if (!iso) return '—';
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return '—';
    const sec = Math.max(0, Math.floor((now - at) / 1000));
    if (sec < 60) return `${sec}s`;
    if (sec < 3600) return `${Math.floor(sec / 60)}m`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
    return `${Math.floor(sec / 86400)}d`;
  }

  function formatCountdown(iso, now = Date.now()) {
    if (!iso) return local('重置未知', 'reset unknown');
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return local('重置未知', 'reset unknown');
    const sec = Math.floor((at - now) / 1000);
    if (sec <= 0) return local('已过期', 'expired');
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
    return `${h}h ${String(m).padStart(2, '0')}m`;
  }

  function windowLabel(name) {
    if (name === '5h') return local('5 小时', '5h');
    if (name === 'weekly') return local('周', 'Weekly');
    if (name === 'balance') return local('账户余额', 'Balance');
    return local('其他', 'Other');
  }

  function statusText(status) {
    return {
      ok: local('正常', 'Live'),
      stale: local('数据过期', 'Stale'),
      expired: local('已过期', 'Expired'),
      unavailable: local('无数据', 'No data'),
      idle: local('空闲', 'Idle'),
    }[status] || local('未知', 'Unknown');
  }

  function sourceLabel(modelId) {
    const meta = MODELS[modelId] || MODELS.v4;
    return getLang() === 'zh' ? meta.sourceZh : meta.sourceEn;
  }

  function normalizeMetrics(raw) {
    if (!raw || raw.schema_version !== 1 || !raw.models || typeof raw.models !== 'object') return null;
    const generatedAt = timestamp(raw.generated_at);
    if (!generatedAt) return null;
    const staleAfter = finite(raw.stale_after_sec);
    const out = {
      schema_version: 1,
      generated_at: generatedAt,
      stale_after_sec: staleAfter === null ? 20 : Math.max(5, Math.min(300, staleAfter)),
      models: {},
    };
    for (const id of Object.keys(MODELS)) {
      const source = raw.models[id];
      if (!source || typeof source !== 'object' || !VALID_SOURCES.has(source.source)) continue;
      const windows = (Array.isArray(source.windows) ? source.windows : [])
        .map(w => {
          if (!w || typeof w !== 'object') return null;
          const remaining = clampPct(w.remaining_pct);
          if (remaining === null) return null;
          const window = ['weekly', '5h', 'balance'].includes(w.window) ? w.window : 'other';
          return {
            window,
            remaining_pct: remaining,
            resets_at: timestamp(w.resets_at),
            status: w.resets_at && Date.parse(w.resets_at) <= Date.now() ? 'expired' : 'ok',
          };
        })
        .filter(Boolean);
      const activity = normalizeActivity(source.activity);
      out.models[id] = {
        id,
        source: source.source,
        status: VALID_STATUS.has(source.status) ? source.status : 'unavailable',
        updated_at: timestamp(source.updated_at) || generatedAt,
        stale_after_sec: Math.max(5, finite(source.stale_after_sec) || 300),
        shared_with: Array.isArray(source.shared_with)
          ? source.shared_with.filter(x => id !== x && MODELS[x]).map(String)
          : [],
        windows,
        activity,
      };
    }
    return out;
  }

  function normalizeActivity(raw) {
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const key of [
      'tool_calls', 'step_end', 'tokens', 'events', 'sessions',
      'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
      'context_tokens', 'context_window',
    ]) {
      const n = finite(raw[key]);
      if (n !== null && n >= 0) out[key] = Math.round(n);
    }
    const cacheHit = finite(raw.cache_hit_pct);
    if (cacheHit !== null) out.cache_hit_pct = Math.round(Math.max(0, Math.min(100, cacheHit)) * 10) / 10;
    if (typeof raw.context_estimated === 'boolean') out.context_estimated = raw.context_estimated;
    for (const key of ['started_at', 'last_event_at']) {
      const stamp = timestamp(raw[key]);
      if (stamp) out[key] = stamp;
    }
    if (raw.state === 'running' || raw.state === 'idle' || raw.state === 'unknown') out.state = raw.state;
    return out;
  }

  function normalizeServerContext(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const sourceModels = raw.models && typeof raw.models === 'object' ? raw.models : {};
    const models = {};
    for (const id of Object.keys(MODELS)) {
      const entry = sourceModels[id]
        || (raw[id] && typeof raw[id] === 'object' ? raw[id] : null)
        || (raw.model === id ? raw : null);
      if (!entry || typeof entry !== 'object') continue;
      const clean = { available: !!entry.available };
      for (const key of [
        'context_tokens', 'context_window', 'session_cumulative_tokens',
        'cache_read_tokens', 'cache_hit_pct', 'input_tokens', 'output_tokens',
      ]) {
        const n = finite(entry[key]);
        if (n !== null && n >= 0) clean[key] = n;
      }
      if (typeof entry.context_estimated === 'boolean') clean.context_estimated = entry.context_estimated;
      if (entry.state === 'running' || entry.state === 'idle' || entry.state === 'unknown') clean.state = entry.state;
      const updated = timestamp(entry.updated_at);
      if (updated) clean.updated_at = updated;
      models[id] = clean;
    }
    return Object.keys(models).length ? { models } : null;
  }

  function setServerContext(raw) {
    serverContext = normalizeServerContext(raw);
  }

  function contextSummary(modelId = 'astra') {
    // Astra (Codex) is the primary context signal.  The resident collector may
    // be an older build that has no Codex context fields, so fall back to the
    // local backend's bounded numeric supplement in practical.context.
    const meta = MODELS[modelId] || MODELS.astra;
    const activity = metrics?.models?.[modelId]?.activity || {};
    const fallback = serverContext?.models?.[modelId] || null;
    const collectorTokens = finite(activity.context_tokens);
    const collectorWindow = finite(activity.context_window);
    const serverTokens = finite(fallback?.context_tokens);
    const serverWindow = finite(fallback?.context_window);
    const useCollector = collectorTokens !== null;
    const contextTokens = useCollector ? collectorTokens : serverTokens;
    const contextWindow = useCollector ? collectorWindow : serverWindow;
    const pct = contextTokens !== null && contextWindow
      ? Math.round(Math.min(100, (contextTokens / contextWindow) * 100) * 10) / 10
      : null;
    const collectorCacheHit = finite(activity.cache_hit_pct);
    const serverCacheHit = finite(fallback?.cache_hit_pct);
    return {
      model_id: modelId,
      label: meta.label,
      available: contextTokens !== null,
      context_tokens: contextTokens,
      context_window: contextWindow,
      context_pct: pct,
      context_estimated: useCollector
        ? !!activity.context_estimated
        : !!fallback?.context_estimated,
      context_source: useCollector ? 'collector' : (serverTokens !== null ? 'server' : 'none'),
      session_cumulative_tokens: finite(activity.tokens) ?? finite(fallback?.session_cumulative_tokens),
      cache_read_tokens: finite(activity.cache_read_tokens) ?? finite(fallback?.cache_read_tokens),
      cache_hit_pct: collectorCacheHit ?? serverCacheHit,
      input_tokens: finite(activity.input_tokens) ?? finite(fallback?.input_tokens),
      output_tokens: finite(activity.output_tokens) ?? finite(fallback?.output_tokens),
      state: activity.state || fallback?.state || 'unknown',
      updated_at: fallback?.updated_at || metrics?.models?.[modelId]?.updated_at || null,
    };
  }

  async function loadMetrics() {
    const requestId = ++metricsRequestId;
    metricsFetchState = 'loading';
    try {
      const signal = typeof global.AbortSignal?.timeout === 'function'
        ? global.AbortSignal.timeout(1500)
        : undefined;
      const res = await fetch(`/model-metrics.json?t=${Date.now()}`, { cache: 'no-store', signal });
      if (!res.ok) throw new Error('metrics_http');
      const text = (await res.text()).replace(/^\uFEFF/, '').trim();
      if (!text.startsWith('{')) throw new Error('metrics_not_json');
      const clean = normalizeMetrics(JSON.parse(text));
      if (!clean) throw new Error('metrics_schema');
      if (requestId !== metricsRequestId) return metrics;
      metrics = clean;
      metricsFetchedAt = Date.now();
      metricsFetchState = 'ok';
    } catch {
      if (requestId !== metricsRequestId) return metrics;
      metricsFetchState = 'error';
    }
    return metrics;
  }

  function metricsAgeSec(now = Date.now()) {
    if (!metrics) return null;
    return Math.max(0, Math.floor((now - Date.parse(metrics.generated_at)) / 1000));
  }

  function metricsState(now = Date.now()) {
    if (!metrics) return 'missing';
    const age = metricsAgeSec(now);
    if (metricsFetchState === 'error' || age > metrics.stale_after_sec) return 'stale';
    return 'fresh';
  }

  function sourceOf(task) {
    const raw = String(task?.initiator || '').trim().toLowerCase();
    if (raw === 'antigravity' || raw === 'neon') return 'antigravity';
    if (raw === 'codex') return 'codex';
    return '';
  }

  function scopeFor(snapshot) {
    if (!snapshot) return 'daily';
    const scoped = snapshot.task_scope?.active ? snapshot.task_scope : null;
    if (scoped) {
      const task = (snapshot.tasks || []).find(item => item.task_id === scoped.task_id);
      const source = sourceOf(scoped) || sourceOf(task);
      return source === 'antigravity' ? 'antigravity' : 'direct';
    }
    const active = (snapshot.tasks || []).find(task =>
      sourceOf(task) && task?.executor === 'dsh'
      && (task.status === 'in_progress' || task.status === 'review'));
    return active ? (sourceOf(active) === 'antigravity' ? 'antigravity' : 'direct') : 'daily';
  }

  function isDirect(snapshot) {
    return scopeFor(snapshot) !== 'daily';
  }

  function normalizeScope(value) {
    if (value === true) return 'direct';
    if (value === false || value == null) return 'daily';
    if (value === 'codex') return 'direct';
    return OPTIONS[value] ? value : (value === 'direct' ? 'direct' : 'daily');
  }

  function readChoices() {
    try {
      const raw = JSON.parse(global.localStorage?.getItem(STORAGE_KEY) || 'null');
      if (!raw || typeof raw !== 'object') return { daily: {}, direct: {}, antigravity: {} };
      return {
        daily: raw.daily && typeof raw.daily === 'object' ? raw.daily : {},
        direct: raw.direct && typeof raw.direct === 'object' ? raw.direct : {},
        antigravity: raw.antigravity && typeof raw.antigravity === 'object' ? raw.antigravity : {},
      };
    } catch {
      return { daily: {}, direct: {}, antigravity: {} };
    }
  }

  function writeChoices(choices) {
    try {
      global.localStorage?.setItem(STORAGE_KEY, JSON.stringify(choices));
    } catch {}
  }

  // The Gemini supervisor partner follows the hub model: Neon pairs with
  // Astra, Astra pairs with Carbon. Opus is always the Claude side.
  function supervisorGemini(hubModel) {
    return hubModel === 'astra' ? 'carbon' : 'astra';
  }

  function optionsFor(role, scopeValue) {
    const scope = normalizeScope(scopeValue);
    const base = OPTIONS[scope][role] || [];
    if (role !== 'advisor') return base;
    return [supervisorGemini(choice('hub', scope)), 'opus'];
  }

  function choice(role, scopeValue) {
    const scope = normalizeScope(scopeValue);
    const options = optionsFor(role, scope);
    const saved = readChoices()[scope]?.[role] ?? memoryChoices[scope]?.[role];
    if (options.includes(saved)) return saved;
    // The scope default can be out of range once the supervisor list follows
    // the hub model (direct defaults to Carbon, but Neon needs Astra).
    const fallback = DEFAULTS[scope][role];
    return options.includes(fallback) ? fallback : options[0];
  }

  function setChoice(role, model, scopeValue) {
    const scope = normalizeScope(scopeValue);
    if (!optionsFor(role, scope).includes(model)) return false;
    const choices = readChoices();
    choices[scope][role] = model;
    writeChoices(choices);
    memoryChoices[scope][role] = model;
    return true;
  }

  function modelState(id, now = Date.now()) {
    const meta = MODELS[id] || MODELS.v4;
    const raw = metrics?.models?.[id];
    if (!raw) {
      return {
        id: meta.id,
        label: meta.label,
        source: meta.source,
        status: metrics ? 'unavailable' : 'unavailable',
        windows: [],
        primaryPct: null,
        primaryWindow: null,
        primaryReset: null,
        updated_at: null,
        activity: {},
        activityOnly: false,
        shared: false,
      };
    }
    const windows = raw.windows.map(w => ({
      ...w,
      expired: !!(w.resets_at && Date.parse(w.resets_at) <= now),
      status: w.resets_at && Date.parse(w.resets_at) <= now ? 'expired' : 'ok',
    }));
    const active = windows.filter(w => !w.expired);
    const hasActivity = Object.keys(raw.activity || {}).length > 0;
    // The current resident collector still dates V4's updated_at from the last
    // session event. A fresh snapshot therefore must not turn an idle executor
    // into "stale": activity-only models are judged by the snapshot age, while
    // quota-backed models keep their own per-model stale window.
    const activityOnly = windows.length === 0 && hasActivity;
    const updatedAge = Math.max(0, (now - Date.parse(raw.updated_at)) / 1000);
    const snapshotStale = metricsState(now) === 'stale';
    const stale = snapshotStale || (!activityOnly && updatedAge > raw.stale_after_sec);
    let status;
    if (windows.length) status = active.length ? (stale ? 'stale' : 'ok') : 'expired';
    else if (hasActivity) status = snapshotStale ? 'stale' : 'ok';
    else status = snapshotStale ? 'stale' : 'unavailable';
    const primary = active[0] || windows[0] || null;
    const lowest = active.length
      ? active.reduce((worst, window) => (window.remaining_pct <= worst.remaining_pct ? window : worst))
      : null;
    return {
      id: meta.id,
      label: meta.label,
      source: meta.source,
      status,
      windows,
      primaryPct: active.length ? active[0].remaining_pct : null,
      primaryWindow: primary?.window || null,
      primaryReset: primary?.resets_at || null,
      lowestPct: lowest?.remaining_pct ?? null,
      lowestWindow: lowest?.window || null,
      alertWindow: lowest && lowest.remaining_pct <= 15 ? lowest : null,
      updated_at: raw.updated_at,
      activity: raw.activity || {},
      activityOnly,
      shared: raw.shared_with.length > 0,
      shared_with: raw.shared_with,
    };
  }

  function pressureFor(model) {
    if (model.status === 'expired') return 'expired';
    if (model.status === 'stale') return 'stale';
    if (model.status === 'unavailable') return 'unknown';
    // The 5h ring is the primary window, but a nearly-empty weekly window is
    // still an account-level stop sign. Pressure follows the tightest active
    // window so a 100%/0% split can never be labelled "normal".
    const worst = typeof model.lowestPct === 'number' ? model.lowestPct : model.primaryPct;
    if (typeof worst !== 'number') return 'normal';
    if (worst <= 15) return 'critical';
    if (worst <= 30) return 'warning';
    return 'normal';
  }

  function recentRunningSessions(role, snapshot) {
    const now = Date.now();
    return (snapshot?.sessions || [])
      .filter(session => session?.role === role && session.status === 'running')
      .filter(session => {
        const at = Date.parse(session.updated_at || session.started_at || '');
        return !Number.isFinite(at) || now - at <= 120000;
      })
      .sort((a, b) => String(b.started_at || b.updated_at || '').localeCompare(String(a.started_at || a.updated_at || '')));
  }

  function activityFor(role, model, snapshot) {
    const raw = model.activity || {};
    const tasks = (snapshot?.tasks || [])
      .filter(task => task?.owner === role && (task.status === 'in_progress' || task.status === 'review'))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    const sessions = recentRunningSessions(role, snapshot);
    const isV4 = model.id === 'v4';
    const collectorModel = isV4 || !!model.activityOnly;
    // A task that has been sitting in review is not a clock. For DeepSeek the
    // collector's current-session start is authoritative; a live session is
    // only a fallback when the collector has not published one yet.
    const start = collectorModel ? (raw.started_at || sessions[0]?.started_at || null) : null;
    const last = raw.last_event_at
      || sessions[0]?.updated_at
      || (collectorModel ? null : tasks[0]?.updated_at)
      || null;
    const lastMs = last ? Date.parse(last) : NaN;
    const eventRecent = Number.isFinite(lastMs) && Date.now() - lastMs <= 120000;
    const fresh = metricsState() === 'fresh';
    const collectorSaysRunning = raw.state === 'running' || (!raw.state && eventRecent);
    const running = collectorModel
      ? fresh && collectorSaysRunning && eventRecent
      : fresh && (sessions.length > 0 || tasks.length > 0);
    // A live snapshot with no recent event is idle, not stale and not running.
    // Keep this separate from `status` so an actually disconnected collector
    // (metricsState() === 'stale') still gets the explicit stale warning.
    const idle = !!model.activityOnly && fresh && !running;
    // Once stopped, freeze the duration at the last observed event instead of
    // letting the wall clock keep counting.
    const end = running ? null : (last || start);
    const context = contextSummary(model.id);
    return {
      start,
      end,
      running,
      idle,
      state: running ? 'running' : idle ? 'idle' : 'unknown',
      last_event_at: last,
      tool_calls: raw.tool_calls,
      step_end: raw.step_end,
      tokens: raw.tokens,
      cache_read_tokens: raw.cache_read_tokens ?? context.cache_read_tokens,
      cache_hit_pct: raw.cache_hit_pct ?? context.cache_hit_pct,
      context_tokens: context.context_tokens,
      context_window: context.context_window,
      context_pct: context.context_pct,
      context_estimated: context.context_estimated,
      events: raw.events,
      sessions: raw.sessions ?? sessions.length,
      task_count: tasks.length,
    };
  }

  function displayInfo(role, scopeValue, snapshot) {
    const scope = normalizeScope(scopeValue);
    const options = optionsFor(role, scope);
    const selected = choice(role, scope);
    const model = modelState(selected);
    const meta = MODELS[selected] || MODELS.v4;
    const companion = role === 'advisor' ? options.find(id => id !== selected) : null;
    const provider = companion
      ? `${meta.label} + ${MODELS[companion]?.label || companion}`
      : meta.label;
    const activity = activityFor(role, model, snapshot);
    return {
      role,
      scope,
      options: options.map(id => ({ id, label: MODELS[id]?.label || id })),
      selected,
      label: meta.label,
      provider,
      model,
      activity,
      pressure: activity.idle ? 'idle' : pressureFor(model),
      source: meta.source,
    };
  }

  function alertNote(model) {
    const active = model.windows
      .filter(window => !window.expired)
      .sort((a, b) => a.remaining_pct - b.remaining_pct);
    const worst = active[0];
    if (!worst || worst.remaining_pct > 15) return '';
    if (worst.remaining_pct <= 0) {
      return local(`${windowLabel(worst.window)}额度已用尽（0%），请等待重置。`, `${windowLabel(worst.window)} quota exhausted (0%); wait for reset.`);
    }
    return local(`${windowLabel(worst.window)}额度仅剩 ${worst.remaining_pct}%。`, `${windowLabel(worst.window)} quota low (${worst.remaining_pct}% left).`);
  }

  function noteFor(role, info) {
    const model = info.model;
    if (model.status === 'expired') {
      return local('额度窗口已过期，不再沿用旧百分比。', 'Quota windows expired; old percentages are not reused.');
    }
    if (model.status === 'stale') {
      return local('采集数据已过期；只显示最后时间戳。', 'Collector data is stale; timestamps only.');
    }
    if (model.status === 'unavailable') {
      // Antigravity (Hub / Supervisors) keeps its subscription quota in the
      // app itself and exposes no API, so say that instead of blaming a
      // missing collector.
      if (role === 'hub' || role === 'advisor') {
        return local('Antigravity 未提供额度接口；可手动校准或接入采集器。',
          'Antigravity exposes no quota API; calibrate manually or add a collector.');
      }
      return local('暂无采集数据，等待采集器。', 'No collector data yet; waiting for collector.');
    }
    if (info.activity?.idle) {
      return local('采集正常 · 当前空闲；显示上次活动与冻结计数。', 'Collector live · idle; showing last activity and frozen counts.');
    }
    // Normal source text is already in the header line. Only surface a
    // warning here so the three cards stay quiet.
    return alertNote(model);
  }

  function decorateSnapshot(snapshot) {
    if (!snapshot || snapshot.is_demo) return snapshot;
    setServerContext(snapshot.practical?.context);
    const scope = scopeFor(snapshot);
    const direct = scope !== 'daily';
    const roles = {};
    for (const role of ['hub', 'executor', 'advisor']) roles[role] = displayInfo(role, scope, snapshot);
    const review = snapshot.task_scope?.supervisor_review || {};
    const nodes = (snapshot.orbit?.nodes || []).map(node => {
      const info = roles[node.id];
      if (!info) return node;
      let model = info.model;
      // The optional per-model collector (model-metrics.json) is not present in
      // every install. When it has no reading, fall back to the role quota the
      // orbit snapshot already measured (e.g. the executor key-pool balance)
      // instead of telling the user there is no data.
      const fallbackPct = typeof node.remaining_pct === 'number' ? node.remaining_pct : null;
      if (typeof model.primaryPct !== 'number' && fallbackPct !== null) {
        const window = node.window || 'balance';
        model = {
          ...model,
          status: 'ok',
          windows: [{
            window,
            remaining_pct: fallbackPct,
            resets_at: node.resets_at || null,
            expired: false,
            status: 'ok',
          }],
          primaryPct: fallbackPct,
          primaryWindow: window,
          primaryReset: node.resets_at || null,
          lowestPct: fallbackPct,
          lowestWindow: window,
          alertWindow: fallbackPct <= 15 ? { window, remaining_pct: fallbackPct } : null,
          updated_at: node.synced_at || model.updated_at,
        };
      }
      const note = noteFor(node.id, { ...info, model });
      const pressure = pressureFor(model);
      return {
        ...node,
        display_name: ROLE_NAMES[node.id],
        display_provider: info.provider,
        display_models: info.options.map(option => option.id),
        display_selected: info.selected,
        display_direct: direct,
        display_scope: info.scope,
        display_status: model.status,
        display_idle: !!info.activity.idle,
        display_activity_state: info.activity.state || 'unknown',
        display_source: model.source,
        display_windows: model.windows,
        display_primary_pct: model.primaryPct,
        display_primary_window: model.primaryWindow,
        display_primary_reset: model.primaryReset,
        display_lowest_pct: model.lowestPct,
        display_lowest_window: model.lowestWindow,
        display_alert_window: model.alertWindow
          ? { window: model.alertWindow.window, remaining_pct: model.alertWindow.remaining_pct }
          : null,
        display_updated_at: model.updated_at,
        display_activity: info.activity,
        display_note_zh: note,
        display_note_en: note,
        display_pressure: pressure,
        display_metrics_state: metricsState(),
        // These are the fields orbit.js already renders for task-scoped nodes.
        // Passing them here keeps every planet/detail label consistent without
        // touching orbit.js (which another executor currently owns).
        name: ROLE_NAMES[node.id],
        provider: info.provider,
        role_zh: ROLE_ZH[node.id],
        role_en: ROLE_NAMES[node.id],
        task_scoped: direct,
        scope_label_zh: direct ? '直派' : '日常',
        scope_label_en: direct ? 'Direct' : 'Daily',
        remaining_pct: model.primaryPct,
        resets_at: model.primaryReset,
        window: model.primaryWindow || 'unknown',
        pressure,
        quota_note_zh: note,
        quota_note_en: note,
        review_status: review.status || node.review_status || 'pending',
        reviewed: review.status === 'reviewed' && !!review.evidence,
        reviewers: Array.isArray(review.reviewers) && review.reviewers.length
          ? review.reviewers
          : [roles.advisor.selected, roles.advisor.options.find(m => m.id !== roles.advisor.selected)?.label || 'Opus'].filter(Boolean),
      };
    });
    return {
      ...snapshot,
      orbit: snapshot.orbit ? { ...snapshot.orbit, nodes } : snapshot.orbit,
      model_view: {
        direct,
        scope,
        metrics_state: metricsState(),
        metrics_age_sec: metricsAgeSec(),
        roles: Object.fromEntries(Object.entries(roles).map(([id, info]) => [id, {
          selected: info.selected,
          label: info.label,
          provider: info.provider,
          source: info.source,
          status: info.model.status,
          idle: !!info.activity.idle,
          running: !!info.activity.running,
        }])),
      },
    };
  }

  function taskScopeText(snapshot) {
    const roles = snapshot?.model_view?.roles;
    if (!roles) return '';
    const zh = getLang() === 'zh';
    return `${zh ? 'Hub 中枢' : 'Hub'} ${roles.hub.label} · ${zh ? 'Executor 执行' : 'Executor'} ${roles.executor.label} · ${zh ? '监工组' : 'Supervisors'} ${roles.advisor.provider}`;
  }

  function applySceneMeta(root, snapshot) {
    if (!root) return;
    root.dataset.modelScope = snapshot?.model_view?.direct ? 'direct' : 'daily';
    root.dataset.modelMetrics = snapshot?.model_view?.metrics_state || 'missing';
    sceneSnapshots.set(root, snapshot);
    if (hasDom && typeof MutationObserver === 'function' && !sceneObservers.has(root)) {
      const target = root.querySelector('.orbit-card-content') || root;
      const observer = new MutationObserver(() => enhanceOrbitDetail(root));
      observer.observe(target, { childList: true });
      sceneObservers.set(root, observer);
    }
    enhanceOrbitDetail(root);
  }

  // orbit.js renders one fixed quota block. For DeepSeek (and any role without a
  // percentage) append measured activity to its detail card without editing
  // orbit.js or pretending that duration is a progress percentage.
  function enhanceOrbitDetail(root) {
    const snapshot = sceneSnapshots.get(root);
    if (!snapshot || snapshot.is_demo) return;
    const content = root.querySelector('.orbit-card-content');
    if (!content) return;
    const selected = root.querySelector('.orbit-nodes button[aria-pressed="true"]')?.dataset.node;
    const node = (snapshot.orbit?.nodes || []).find(n => n.id === selected);
    if (!node) return;
    const barHtml = modelSwitch(node, 'detail');
    let bar = content.querySelector('.orbit-model-detail');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'orbit-model-detail';
      content.append(bar);
    }
    if (bar.dataset.render !== barHtml) {
      bar.dataset.render = barHtml;
      bar.innerHTML = barHtml;
    }
    const hasPct = typeof node.display_primary_pct === 'number' && node.display_status !== 'expired';
    if (hasPct) {
      content.querySelector('.orbit-measured')?.remove();
      return;
    }
    const html = activityStats(node);
    let block = content.querySelector('.orbit-measured');
    if (!block) {
      block = document.createElement('div');
      block.className = 'orbit-measured';
      content.append(block);
    }
    if (block.dataset.render !== html) {
      block.dataset.render = html;
      block.innerHTML = `<h3>${local('实测活动', 'Measured activity')}</h3>${html}`;
    }
  }

  // Demo snapshots intentionally bypass the live collector. Hydrate their
  // existing demo numbers for the same card shell without touching metrics.
  function hydrateNode(node) {
    if (node.display_models) return node;
    const pct = typeof node.remaining_pct === 'number' ? node.remaining_pct : null;
    const selected = node.id === 'hub' ? 'neon' : node.id === 'advisor' ? 'astra' : 'v4';
    return {
      ...node,
      display_name: node.name || ROLE_NAMES[node.id] || node.id,
      display_provider: node.provider || (node.id === 'advisor' ? 'Astra + Opus' : MODELS[selected]?.label || ''),
      display_models: [],
      display_selected: selected,
      display_direct: !!node.task_scoped,
      display_scope: node.task_scoped ? 'direct' : 'daily',
      display_status: pct === null ? 'unavailable' : 'ok',
      display_idle: false,
      display_activity_state: 'unknown',
      display_source: MODELS[selected]?.source || 'dsh',
      display_windows: pct === null ? [] : [{
        window: node.window === 'weekly' || node.window === 'balance' ? node.window : '5h',
        remaining_pct: pct,
        resets_at: node.resets_at || null,
        expired: false,
        status: 'ok',
      }],
      display_primary_pct: pct,
      display_primary_window: node.window || null,
      display_primary_reset: node.resets_at || null,
      display_updated_at: node.synced_at || null,
      display_activity: { sessions: node.concurrent || 0 },
      display_note_zh: '',
      display_note_en: '',
      display_pressure: node.pressure || 'unknown',
      display_metrics_state: 'missing',
    };
  }

  function modelSwitch(node, size) {
    // Callers may pass option objects ({id,label}) or plain ids. Normalising
    // here keeps the fixed model name and both supervisor buttons visible.
    const models = (node.display_models || [])
      .map(entry => {
        const id = typeof entry === 'string' ? entry : entry?.id;
        const meta = MODELS[id];
        return meta ? { ...meta, label: entry?.label || meta.label } : null;
      })
      .filter(Boolean);
    if (!models.length) return '';
    const role = node.id || '';
    const kicker = role === 'advisor'
      ? local('监工额度', 'Supervisor quota')
      : role === 'executor'
        ? local('执行模型', 'Executor model')
        : local('模型', 'Model');
    const withKicker = !size || size === 'detail';
    const group = `class="model-switch ${size || ''}" data-role="${esc(role)}" role="group" aria-label="${esc(local('模型额度', 'Model quota'))}"`;
    const kickerHtml = withKicker ? `<span class="model-switch-kicker">${esc(kicker)}</span>` : '';
    if (models.length < 2) {
      const vendor = vendorForModel(models[0].id);
      return `<div ${group}>${kickerHtml}<span${vendor ? ` data-brand="${esc(vendor)}"` : ''} class="model-fixed">${esc(models[0].label)}</span></div>`;
    }
    return `<div ${group}>${kickerHtml}
      ${models.map(m => `<button type="button" data-model-pick="${esc(role)}:${esc(m.id)}" data-model-scope="${esc(node.display_scope || (node.display_direct ? 'direct' : 'daily'))}" aria-pressed="${m.id === node.display_selected}">${modelIconHtml(m.id, 'is-sm')}<span>${esc(m.label)}</span></button>`).join('')}
    </div>`;
  }

  function statusTag(node) {
    const status = node.display_status || 'unavailable';
    const pressure = node.display_pressure || 'unknown';
    const idle = status === 'ok' && !!node.display_idle;
    let label = idle ? local('空闲', 'Idle') : statusText(status);
    if (status === 'ok' && !idle) {
      const alert = node.display_alert_window;
      if (pressure === 'critical' && alert) {
        label = alert.remaining_pct <= 0
          ? local(`${windowLabel(alert.window)}额度用尽`, `${windowLabel(alert.window)} exhausted`)
          : `${windowLabel(alert.window)} ${alert.remaining_pct}%`;
      } else if (pressure === 'critical') {
        label = local('额度告警', 'Quota alert');
      } else if (pressure === 'warning') {
        label = local('额度偏低', 'Low quota');
      } else if (typeof node.display_primary_pct !== 'number') {
        label = local('实测', 'Measured');
      }
    }
    return `<span class="pressure-tag" data-pressure="${esc(idle ? 'idle' : pressure)}"${idle ? ' data-activity="idle"' : ''}>${esc(label)}</span>`;
  }

  function ringHtml(node, compact) {
    const pct = node.display_primary_pct;
    const has = typeof pct === 'number' && Number.isFinite(pct) && node.display_status !== 'expired';
    const val = has ? Math.max(0, Math.min(100, pct)) : 0;
    return `<div class="ring-box ${compact ? 'ring-box-sm' : ''} ${has ? '' : 'ring-empty'}" style="--card-accent:${esc(node.color || '#22d3ee')}">
      <svg viewBox="0 0 72 72" aria-hidden="true">
        <circle class="ring-track" cx="36" cy="36" r="30"></circle>
        <circle class="ring-arc" data-pressure="${esc(node.display_pressure || 'unknown')}" cx="36" cy="36" r="30" pathLength="100" style="stroke-dashoffset:${(100 - val).toFixed(1)};opacity:${has ? 1 : 0.12}"></circle>
      </svg>
      <span class="ring-center">${has ? `${Math.round(val)}%` : '—'}</span>
    </div>`;
  }

  function activityDial(node, compact) {
    const activity = node.display_activity || {};
    let big = '—';
    let label = local('等待实测', 'no live metric');
    let runtimeHtml = '';
    if (activity.start) {
      const end = activity.end || (!activity.running ? (activity.last_event_at || activity.start) : null);
      const elapsed = (end ? Date.parse(end) : Date.now()) - Date.parse(activity.start);
      runtimeHtml = `<span data-runtime-start="${esc(activity.start)}"${end ? ` data-runtime-end="${esc(end)}"` : ''}>${formatRuntime(elapsed)}</span>`;
      big = runtimeHtml;
      label = activity.running
        ? local('当前运行', 'current run')
        : activity.idle ? local('空闲', 'idle') : local('已停止', 'stopped');
    } else if (typeof activity.tool_calls === 'number') {
      big = String(activity.tool_calls);
      label = local('工具调用', 'tool calls');
    } else if (typeof activity.tokens === 'number') {
      big = compactNumber(activity.tokens);
      label = node.display_selected === 'astra' ? local('累计 Token', 'cumulative tokens') : 'Token';
    } else if (activity.last_event_at) {
      big = `<span data-ago-at="${esc(activity.last_event_at)}">${formatAgo(activity.last_event_at)}</span>`;
      label = local('最后活动', 'last activity');
    }
    if (activity.idle && !label.includes(local('空闲', 'idle'))) {
      label = `${local('空闲', 'Idle')} · ${label}`;
    }
    const extra = [];
    if (typeof activity.tool_calls === 'number') extra.push(`${local('工具', 'tools')} ${activity.tool_calls}`);
    if (typeof activity.step_end === 'number') extra.push(`${local('步骤', 'steps')} ${activity.step_end}`);
    if (typeof activity.tokens === 'number') {
      const cumulative = node.display_selected === 'astra' ? `${local('累计', 'cum')} ` : '';
      extra.push(`${cumulative}${compactNumber(activity.tokens)} tok`);
    }
    return `<div class="metric-dial ${compact ? 'metric-dial-sm' : ''}">
      <b class="metric-big">${big}</b>
      <small>${label}</small>
      ${extra.length ? `<span class="metric-extra">${esc(extra.join(' · '))}</span>` : ''}
    </div>`;
  }

  function quotaVisual(node, compact) {
    return typeof node.display_primary_pct === 'number' && node.display_status !== 'expired'
      ? ringHtml(node, compact)
      : activityDial(node, compact);
  }

  function windowsHtml(node) {
    const windows = Array.isArray(node.display_windows) ? node.display_windows : [];
    if (!windows.length) return '';
    return `<div class="quota-windows">${windows.map(w => {
      const expired = w.expired || w.status === 'expired';
      const exhausted = !expired && w.remaining_pct <= 0;
      const low = !expired && !exhausted && w.remaining_pct <= 15;
      const reset = w.resets_at
        ? `${local('重置', 'reset')} <time data-countdown="${esc(w.resets_at)}">${formatCountdown(w.resets_at)}</time>`
        : local('重置未知', 'reset unknown');
      return `<div class="quota-window ${expired ? 'is-expired' : ''} ${low ? 'is-low' : ''} ${exhausted ? 'is-exhausted' : ''}" data-window-reset="${esc(w.resets_at || '')}">
        <span>${windowLabel(w.window)}</span>
        <b data-window-pct>${expired ? local('已过期', 'expired') : `${w.remaining_pct}%`}</b>
        <small>${expired
          ? local('已过期', 'expired')
          : exhausted
            ? `${local('已用尽', 'exhausted')} · ${reset}`
            : reset}</small>
      </div>`;
    }).join('')}</div>`;
  }

  function activityStats(node, options = {}) {
    const activity = node.display_activity || {};
    const bits = [];
    const stateLine = activity.idle
      ? `<p class="quota-activity-state" data-activity="idle">${local('空闲 · 采集正常，当前无任务活动', 'Idle · collector live, no active task')}</p>`
      : '';
    if (activity.start && !options.skipRuntime) {
      const end = activity.end || (!activity.running ? (activity.last_event_at || activity.start) : null);
      const elapsed = (end ? Date.parse(end) : Date.now()) - Date.parse(activity.start);
      bits.push(`<div>${activity.running ? local('当前运行', 'Current run') : local('上次运行', 'Last run')}<b><span data-runtime-start="${esc(activity.start)}"${end ? ` data-runtime-end="${esc(end)}"` : ''}>${formatRuntime(elapsed)}</span></b></div>`);
    }
    if (typeof activity.tool_calls === 'number') bits.push(`<div>${local('工具调用', 'Tool calls')}<b>${activity.tool_calls}</b></div>`);
    if (typeof activity.step_end === 'number') bits.push(`<div>${local('步骤完成', 'Steps')}<b>${activity.step_end}</b></div>`);
    if (typeof activity.tokens === 'number') {
      const label = node.display_selected === 'astra'
        ? local('累计 Token', 'Cumulative tokens')
        : local('Token', 'Tokens');
      bits.push(`<div>${label}<b>${compactNumber(activity.tokens)}</b></div>`);
    }
    if (typeof activity.context_pct === 'number') {
      bits.push(`<div>${local('上下文', 'Context')}${activity.context_estimated ? local('（估算）', ' (est.)') : ''}<b>${activity.context_pct}%</b></div>`);
    }
    if (typeof activity.cache_hit_pct === 'number') {
      bits.push(`<div>${local('缓存命中', 'Cache hit')}<b>${activity.cache_hit_pct}%</b></div>`);
    }
    if (node.display_selected === 'v4' && typeof activity.sessions === 'number') {
      bits.push(`<div>${local('项目累计会话', 'Project sessions')}<b>${activity.sessions}</b></div>`);
    }
    if (activity.last_event_at) bits.push(`<div>${local('上次活动', 'Last active')}<b><span data-ago-at="${esc(activity.last_event_at)}">${formatAgo(activity.last_event_at)}</span></b></div>`);
    const stats = bits.length
      ? `<div class="quota-stats quota-measured">${bits.join('')}</div>`
      : (typeof node.display_primary_pct === 'number'
        ? ''
        : `<p class="empty-note quota-measured-empty">${local('暂无实测活动数据，等待采集器。', 'No measured activity yet; waiting for collector.')}</p>`);
    return stateLine + stats;
  }

  function noteHtml(node) {
    const note = getLang() === 'zh' ? node.display_note_zh : node.display_note_en;
    return note ? `<p class="empty-note quota-note">${esc(note)}</p>` : '';
  }

  function quotaCardHtml(node, options = {}) {
    node = hydrateNode(node);
    const compact = !!options.compact;
    const top = !!options.top;
    const body = `
      <div class="quota-head">
        <div class="quota-name">
          <span class="role-orb"></span>
          <strong>${esc(node.display_name || ROLE_NAMES[node.id] || node.id)}</strong>
          <small class="model-inline-row">${modelIconHtml(node.display_selected, 'is-sm')}<span>${esc(getLang() === 'zh' ? ROLE_ZH[node.id] || '' : ROLE_NAMES[node.id] || '')} · ${esc(sourceLabel(node.display_selected))}</span></small>
        </div>
        ${statusTag(node)}
      </div>
      ${modelSwitch(node)}
      <div class="quota-ring-layout">
        ${quotaVisual(node, compact)}
        <div class="quota-details">
          ${windowsHtml(node)}
          ${activityStats(node, { skipRuntime: !!node.display_activity?.start })}
        </div>
      </div>
      ${noteHtml(node)}
      ${options.footer || ''}`;
    return `<article class="quota-card model-quota ${compact ? 'quota-card-compact' : ''}${top ? ' top-model-card' : ''}${top && options.open ? ' is-open' : ''} status-${esc(node.display_status || 'unavailable')}${node.display_idle ? ' is-idle' : ''}" data-activity="${esc(node.display_idle ? 'idle' : node.display_activity_state || 'unknown')}" data-model-card="${esc(node.id)}" style="--card-accent:${esc(node.color || '#22d3ee')}">
      ${top ? (options.summary || '') : ''}
      ${top ? `<div class="quota-card-body">${body}</div>` : body}
    </article>`;
  }

  function miniQuotaHtml(node) {
    node = hydrateNode(node);
    const windows = (node.display_windows || [])
      .map(w => `${w.window === 'weekly' ? local('周', 'W') : w.window === 'balance' ? local('余额', 'Bal') : w.window === '5h' ? '5h' : local('其他', 'O')} ${w.expired ? local('过期', 'expired') : `${w.remaining_pct}%`}`)
      .join(' · ');
    const activity = node.display_activity || {};
    const activityBits = [];
    if (node.display_idle) activityBits.push(local('空闲', 'Idle'));
    else if (activity.running) activityBits.push(local('运行中', 'Running'));
    else if (node.display_status && node.display_status !== 'ok') activityBits.push(statusText(node.display_status));
    if ((node.display_idle || activity.running) && activity.last_event_at) {
      activityBits.push(`${local('上次活动', 'last active')} ${formatAgo(activity.last_event_at)}`);
    }
    if ((node.display_idle || activity.running) && activity.start) {
      const end = activity.end || (!activity.running ? (activity.last_event_at || activity.start) : null);
      const elapsed = (end ? Date.parse(end) : Date.now()) - Date.parse(activity.start);
      activityBits.push(`${local('时长', 'duration')} ${formatRuntime(elapsed)}`);
    }
    if ((node.display_idle || activity.running) && typeof activity.tool_calls === 'number') {
      activityBits.push(`${local('工具', 'tools')} ${activity.tool_calls}`);
    }
    if ((node.display_idle || activity.running) && typeof activity.step_end === 'number') {
      activityBits.push(`${local('步骤', 'steps')} ${activity.step_end}`);
    }
    const activityLine = activityBits.length
      ? `<span class="mini-activity" data-activity="${esc(node.display_idle ? 'idle' : activity.running ? 'running' : node.display_status || 'unknown')}">${esc(activityBits.join(' · '))}</span>`
      : '';
    return `<div class="popover-ring-item model-mini status-${esc(node.display_status || 'unavailable')}${node.display_idle ? ' is-idle' : ''}" data-activity="${esc(node.display_idle ? 'idle' : node.display_activity_state || 'unknown')}">
      ${quotaVisual(node, true)}
      <strong>${esc(node.display_name || ROLE_NAMES[node.id] || node.id)}</strong>
      <small class="model-inline-row">${renderProviderInline(node.display_provider || '', node.display_selected)}</small>
      ${windows ? `<span class="mini-windows">${esc(windows)}</span>` : ''}
      ${activityLine}
      ${modelSwitch(node, 'mini')}
    </div>`;
  }

  function miniDot(node) {
    node = hydrateNode(node);
    const alert = node.display_alert_window;
    const activity = node.display_activity || {};
    const idle = node.display_status === 'ok' && !!node.display_idle;
    const pct = alert && (typeof node.display_primary_pct !== 'number' || alert.remaining_pct < node.display_primary_pct)
      ? `${windowLabel(alert.window)} ${Math.round(alert.remaining_pct)}%`
      : typeof node.display_primary_pct === 'number' && node.display_status !== 'expired'
        ? `${Math.round(node.display_primary_pct)}%`
        : idle
          ? local('空闲', 'idle')
          : activity.running
            ? local('运行中', 'running')
            : node.display_status === 'ok'
          ? local('实测', 'live')
          : statusText(node.display_status).slice(0, 4);
    const label = MODELS[node.display_selected]?.label || node.display_provider || node.display_name;
    const titleState = idle ? local('空闲', 'Idle')
      : activity.running ? local('运行中', 'Running')
        : statusText(node.display_status);
    const titleBits = [node.display_name, node.display_provider, titleState];
    if (activity.last_event_at) titleBits.push(`${local('上次活动', 'last active')} ${formatAgo(activity.last_event_at)}`);
    if ((idle || activity.running) && activity.start) {
      const end = activity.end || (!activity.running ? (activity.last_event_at || activity.start) : null);
      const elapsed = (end ? Date.parse(end) : Date.now()) - Date.parse(activity.start);
      titleBits.push(`${local('时长', 'duration')} ${formatRuntime(elapsed)}`);
    }
    if (typeof activity.tool_calls === 'number') titleBits.push(`${local('工具', 'tools')} ${activity.tool_calls}`);
    if (typeof activity.step_end === 'number') titleBits.push(`${local('步骤', 'steps')} ${activity.step_end}`);
    return `<span class="menubar-mini-dot" data-activity="${esc(idle ? 'idle' : activity.running ? 'running' : node.display_status || 'unknown')}" title="${esc(titleBits.join(' · '))}"><i style="background:${esc(node.color || '#22d3ee')}"></i>${esc(label)} ${esc(pct)}</span>`;
  }

  function updateTimers(root = document) {
    const now = Date.now();
    root.querySelectorAll('[data-runtime-start]').forEach(el => {
      const at = Date.parse(el.dataset.runtimeStart);
      if (!Number.isFinite(at)) return;
      const end = Date.parse(el.dataset.runtimeEnd || '');
      el.textContent = formatRuntime((Number.isFinite(end) ? end : now) - at);
    });
    root.querySelectorAll('[data-ago-at]').forEach(el => {
      el.textContent = formatAgo(el.dataset.agoAt, now);
    });
    root.querySelectorAll('[data-countdown]').forEach(el => {
      const at = Date.parse(el.dataset.countdown);
      if (!Number.isFinite(at)) return;
      el.textContent = formatCountdown(el.dataset.countdown, now);
      const box = el.closest('.quota-window');
      if (box && at <= now) {
        box.classList.add('is-expired');
        const pct = box.querySelector('[data-window-pct]');
        if (pct) pct.textContent = local('已过期', 'expired');
      }
    });
  }

  function startTicker() {
    if (!hasDom || tickerStarted) return;
    tickerStarted = true;
    setInterval(() => updateTimers(document), 1000);
  }

  function bindDom() {
    if (!hasDom) return;
    document.addEventListener('click', e => {
      const button = e.target.closest?.('[data-model-pick]');
      if (!button) return;
      const [role, model] = String(button.dataset.modelPick || '').split(':');
      const scope = button.dataset.modelScope || 'daily';
      if (!role || !model || !setChoice(role, model, scope)) return;
      // Let this click finish bubbling before the page re-renders the card
      // that contains the button (topbar popover click-away depends on it).
      setTimeout(() => {
        document.dispatchEvent(new CustomEvent('tribody-model-change', {
          detail: { role, model, direct: scope !== 'daily', scope },
        }));
      }, 0);
    });
    startTicker();
  }

  const api = {
    MODELS,
    OPTIONS,
    DEFAULTS,
    formatAgo,
    formatCountdown,
    formatRuntime,
    getMetrics: () => metrics,
    getMetricsState: metricsState,
    isDirect,
    scopeFor,
    loadMetrics,
    normalizeMetrics,
    contextSummary,
    quotaCardHtml,
    miniQuotaHtml,
    miniDot,
    modelSwitch,
    taskScopeText,
    applySceneMeta,
    decorateSnapshot,
    setServerContext,
    setChoice,
    getChoice: choice,
    sourceLabel,
    statusText,
    modelIconHtml,
    renderProviderInline,
    updateTimers,
    // Test seam: inject a normalized snapshot without touching localStorage.
    _setMetricsForTest(value) {
      metrics = normalizeMetrics(value);
      metricsFetchedAt = Date.now();
      metricsFetchState = metrics ? 'ok' : 'error';
    },
    _modelStateForTest: modelState,
  };

  global.TriBodyModelUsage = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  bindDom();
})(typeof globalThis !== 'undefined' ? globalThis : this);
