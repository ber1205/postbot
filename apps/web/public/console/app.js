/**
 * StreamX 控制台 SPA
 * 原生 ES 模块，无构建步骤；与云端 /api/* 及本机助手交互。
 */
import { DEFAULT_AGENT_BASE } from './env.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const contentEl = $('#content');
const modalHost = $('#modal-host');
const toastHost = $('#toast-host');

const PLATFORMS = ['youtube', 'x', 'tiktok', 'instagram', 'facebook'];
const LANGUAGES = [
  { code: 'ja', label: '日语' },
  { code: 'th', label: '泰语' },
  { code: 'ar', label: '阿拉伯语' },
  { code: 'es', label: '西班牙语' },
  { code: 'en', label: '英语' },
];
const LANGUAGE_LABELS = Object.fromEntries(LANGUAGES.map((l) => [l.code, l.label]));
const PLAN_STATUS_LABELS = { ACTIVE: '进行中', CANCELLED: '已取消', COMPLETED: '已完成' };
const PLAN_ITEM_STATUS_LABELS = {
  SCHEDULED: '待生成任务',
  MATERIALIZED: '等待执行',
  PENDING: '等待中',
  ASSIGNED: '已分配',
  OPENING: '打开环境',
  UPLOADING: '上传视频',
  FILLING: '填写文案',
  SUBMITTING: '提交中',
  VERIFYING: '校验结果',
  SUCCESS: '成功',
  FAILED: '失败',
  NEEDS_MANUAL: '需人工处理',
  NEEDS_LOGIN: '需重新登录',
  UNVERIFIED: '待人工核对',
  CANCELLED: '已取消',
};
const PLATFORM_LABELS = {
  youtube: 'YouTube',
  x: 'X / Twitter',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  facebook: 'Facebook',
};
const ACCOUNT_STATUS_LABELS = {
  UNKNOWN: '未知',
  CHECKING: '检测中',
  ONLINE: '在线',
  NEEDS_LOGIN: '需重新登录',
  CHECK_FAILED: '检测失败',
  OFFLINE: '离线',
};
const JOB_STATUS_LABELS = {
  PENDING: '等待中',
  ASSIGNED: '已分配',
  OPENING: '打开环境',
  UPLOADING: '上传视频',
  FILLING: '填写文案',
  SUBMITTING: '提交中',
  VERIFYING: '校验结果',
  SUCCESS: '成功',
  FAILED: '失败',
  NEEDS_MANUAL: '需人工处理',
  NEEDS_LOGIN: '需重新登录',
  UNVERIFIED: '待人工核对',
  CANCELLED: '已取消',
};
const BATCH_STATUS_LABELS = {
  QUEUED: '排队中',
  RUNNING: '执行中',
  SUCCESS: '全部成功',
  PARTIAL: '部分成功',
  NEEDS_MANUAL: '需人工处理',
  FAILED: '失败',
  CANCELLED: '已取消',
};
const BIND_STATUS_LABELS = {
  PENDING: '等待处理',
  OPENING: '正在打开登录页',
  WAITING_LOGIN: '等待登录',
  DETECTED: '已检测到身份',
  CONFIRMED: '已确认',
  CANCELLED: '已取消',
  EXPIRED: '已过期',
  FAILED: '失败',
};
const TAB_META = {
  overview: ['总览', '账号、设备与任务状态一览'],
  devices: ['设备', '管理执行设备、配对与并发参数'],
  accounts: ['账号', '绑定与维护各平台账号，绑定与发布分离'],
  contents: ['视频内容', '上传视频到本机，视频默认不经过云端'],
  plans: ['发布计划', '按语言与账号组自动交叉分散排期，到点按计划发布'],
  batches: ['发布任务', '一条视频勾选多个账号，按账号查看进度'],
  jobs: ['任务记录', '查看全部任务、日志与截图证据'],
  records: ['发布台账', '每次发布的文案、两条链接、封面与结果链接（本地视频清理后仍可查看）'],
};

const state = {
  me: null,
  realtime: false,
  tab: 'overview',
  agentBase: localStorage.getItem('streamx_agent_base') || DEFAULT_AGENT_BASE,
  overview: null,
  devices: [],
  accounts: [],
  accountsUi: { deviceId: '', platform: 'youtube', label: '', confirmLabel: {}, confirmLangs: {}, confirmTarget: {} },
  accountsFingerprint: '',
  accountsPointerDown: false,
  bindCreating: false,
  contents: [],
  batches: [],
  jobs: [],
  records: [],
  storageStatus: null,
  rollingStatus: null,
  bindSessions: [],
  plans: [],
  planCapabilities: null,
  planForm: null,
  planPreview: null,
  planPrefillDrama: '',
  apexCatalog: null,
  batchDetailId: null,
  batchDetail: null,
  ws: null,
  wsOpen: false,
  pollTimer: null,
  refreshTimer: null,
  pairCode: null,
};

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function platformLabel(id) {
  return PLATFORM_LABELS[id] || id || '-';
}

function badge(status, labels) {
  const text = (labels && labels[status]) || status || '-';
  return `<span class="badge ${esc(status)}"><i></i>${esc(text)}</span>`;
}

function toast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  toastHost.appendChild(el);
  setTimeout(() => el.remove(), type === 'error' ? 6000 : 3600);
}

async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to legacy copy */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function api(path, options = {}) {
  const opts = { credentials: 'same-origin', ...options };
  const isForm = opts.body instanceof FormData;
  opts.headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined && !isForm && typeof opts.body !== 'string') {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, opts);
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = new Error(data?.message || `请求失败 (${res.status})`);
    err.code = data?.code || `HTTP_${res.status}`;
    err.status = res.status;
    if (res.status === 401 && !path.startsWith('/api/auth/')) showLogin();
    throw err;
  }
  return data;
}

async function agentFetch(path, options = {}, timeoutMs = 60000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { 'x-streamx-local': '1', ...(options.headers || {}) };
    const init = { ...options, headers, signal: ctrl.signal };
    if (init.body !== undefined && !(init.body instanceof FormData) && typeof init.body !== 'string') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(init.body);
    }
    const res = await fetch(state.agentBase + path, init);
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      const err = new Error(data?.message || `本机助手返回 ${res.status}`);
      err.code = data?.code || `HTTP_${res.status}`;
      throw err;
    }
    return data;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('连接本机助手超时，请确认本机助手正在运行');
    if (error instanceof TypeError) throw new Error('无法连接本机助手，请确认本机助手正在运行');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Modal ---------- */
function openModal(html, wide = false) {
  modalHost.innerHTML = `<div class="modal${wide ? ' wide' : ''}">${html}</div>`;
  modalHost.classList.remove('hidden');
}

function closeModal() {
  modalHost.classList.add('hidden');
  modalHost.innerHTML = '';
}

modalHost.addEventListener('click', (event) => {
  if (event.target === modalHost) closeModal();
  const closer = event.target.closest('[data-close]');
  if (closer) closeModal();
});

modalHost.addEventListener('change', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (['plan-language', 'plan-mode', 'plan-auto-content'].includes(target.id)) {
    if (state.planForm) {
      capturePlanForm();
      renderPlanWizard();
    }
    return;
  }
  // 素材库弹窗：“选整部”联动分集复选
  if (target instanceof HTMLInputElement && target.dataset.apexDrama) {
    const checked = target.checked;
    const dramaKey = target.dataset.apexDrama;
    $$(`#apex-import-list input[name="apex-asset"][data-drama="${CSS.escape(dramaKey)}"]`).forEach((box) => {
      if (!(box instanceof HTMLInputElement) || box.disabled) return;
      box.checked = checked;
    });
  }
});

/* ---------- Auth ---------- */
async function checkAuth() {
  try {
    const data = await api('/api/auth/me');
    state.me = data.user;
    state.realtime = Boolean(data.realtime);
    showApp();
  } catch {
    showLogin();
  }
}

function showLogin() {
  closeWS();
  stopPolling();
  $('#app-view').classList.add('hidden');
  $('#login-view').classList.remove('hidden');
  setTimeout(() => $('#login-username')?.focus(), 50);
}

function showApp() {
  $('#login-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  const name = state.me?.username || 'admin';
  $('#user-name').textContent = name;
  $('#user-avatar').textContent = name.slice(0, 1).toUpperCase();
  $('#user-role').textContent = state.me?.role || 'admin';
  if (state.realtime) {
    connectWS();
  } else {
    setConnPill('online', '自动刷新中');
    startPolling();
  }
  const params = new URLSearchParams(location.search);
  const wantTab = params.get('tab');
  const prefLang = params.get('lang') || '';
  const prefDrama = params.get('drama') || '';
  if (wantTab && TAB_META[wantTab]) {
    state.tab = wantTab;
    $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === wantTab));
    const [title, subtitle] = TAB_META[wantTab];
    $('#page-title').textContent = title;
    $('#page-subtitle').textContent = subtitle;
    if (wantTab === 'plans') {
      state.planPrefillDrama = prefDrama;
      state.planForm = { ...defaultPlanForm(), language: LANGUAGE_LABELS[prefLang] ? prefLang : 'ja' };
    }
  }
  refreshCurrent(true).then(() => {
    if (wantTab === 'plans' && state.me && state.plans.length >= 0) {
      openPlanWizard();
    }
  });
}

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const errorBox = $('#login-error');
  const submit = $('#login-submit');
  errorBox.classList.add('hidden');
  submit.disabled = true;
  submit.textContent = '登录中…';
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: { username: $('#login-username').value.trim(), password: $('#login-password').value },
    });
    state.me = data.user;
    state.realtime = Boolean(data.realtime);
    $('#login-password').value = '';
    showApp();
  } catch (error) {
    errorBox.textContent = error.message || '登录失败';
    errorBox.classList.remove('hidden');
  } finally {
    submit.disabled = false;
    submit.textContent = '登录';
  }
});

$('#logout-btn').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    /* ignore */
  }
  state.me = null;
  showLogin();
});

/* ---------- Realtime ---------- */
function setConnPill(status, text) {
  const pill = $('#ws-pill');
  pill.classList.remove('online', 'offline');
  if (status) pill.classList.add(status);
  $('span', pill).textContent = text;
}

function connectWS() {
  closeWS();
  if (!state.me || !state.realtime) {
    startPolling();
    return;
  }
  try {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const SocketCtor = window['Web' + 'Socket'];
    const ws = new SocketCtor(`${proto}//${location.host}/api/ws`);
    state.ws = ws;
    ws.onopen = () => {
      state.wsOpen = true;
      setConnPill('online', '实时已连接');
      stopPolling();
    };
    ws.onmessage = (event) => {
      let msg = null;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || msg.type === 'HELLO' || msg.type === 'PONG') return;
      scheduleRefresh();
    };
    ws.onclose = () => {
      state.wsOpen = false;
      setConnPill('offline', '实时断开，重连中');
      startPolling();
      if (state.me) setTimeout(() => state.me && !state.wsOpen && connectWS(), 3500);
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  } catch {
    startPolling();
  }
}

function closeWS() {
  if (state.ws) {
    try {
      state.ws.onclose = null;
      state.ws.close();
    } catch {
      /* ignore */
    }
    state.ws = null;
  }
  state.wsOpen = false;
}

function startPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(() => {
    if (state.me && !document.hidden) refreshCurrent(true);
  }, 5000);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.me) refreshCurrent(true);
});

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function scheduleRefresh() {
  if (state.refreshTimer) clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => {
    state.refreshTimer = null;
    refreshCurrent(true);
  }, 500);
}

/* ---------- Navigation ---------- */
$('#side-nav').addEventListener('click', (event) => {
  const btn = event.target.closest('[data-tab]');
  if (!btn) return;
  switchTab(btn.dataset.tab);
});

function switchTab(tab) {
  if (!TAB_META[tab]) return;
  state.tab = tab;
  if (tab !== 'batches') {
    state.batchDetailId = null;
    state.batchDetail = null;
  }
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const [title, subtitle] = TAB_META[tab];
  $('#page-title').textContent = title;
  $('#page-subtitle').textContent = subtitle;
  if (tab === 'accounts') state.accountsFingerprint = '';
  refreshCurrent();
}

$('#refresh-btn').addEventListener('click', () => refreshCurrent());

async function refreshCurrent(silent = false) {
  try {
    if (state.tab === 'overview') await loadOverview();
    else if (state.tab === 'devices') await loadDevices();
    else if (state.tab === 'accounts') await loadAccounts(!silent);
    else if (state.tab === 'contents') await loadContents();
    else if (state.tab === 'plans') await loadPlans();
    else if (state.tab === 'batches') await loadBatches();
    else if (state.tab === 'jobs') await loadJobs();
    else if (state.tab === 'records') await loadRecords();
  } catch (error) {
    if (!silent && error.status !== 401) toast(error.message || '加载失败', 'error');
  }
  updateBadges();
}

async function updateBadges() {
  try {
    const data = await api('/api/overview');
    const ov = data.overview;
    state.overview = ov;
    const bindActive = state.bindSessions.filter((b) => b.status === 'DETECTED').length;
    const accOffline = (ov.accounts.statuses.NEEDS_LOGIN || 0) + (ov.accounts.statuses.CHECK_FAILED || 0);
    $('#badge-devices').textContent = ov.devices.total ? `${ov.devices.online}/${ov.devices.total}` : '';
    $('#badge-accounts').textContent = accOffline ? String(accOffline) : '';
    $('#badge-accounts').classList.toggle('alert', accOffline > 0);
    const active = ov.batches.active || 0;
    $('#badge-batches').textContent = bindActive ? `待确认 ${bindActive}` : active ? String(active) : '';
    $('#badge-batches').classList.toggle('alert', bindActive > 0);
  } catch {
    /* ignore */
  }
}

/* ================= Overview ================= */
async function loadOverview() {
  const [ovRes, bsRes, batchRes, storageRes, rollingRes] = await Promise.all([
    api('/api/overview'),
    api('/api/bind-sessions'),
    api('/api/batches?limit=8'),
    agentFetch('/local/storage/status', { method: 'GET' }, 6000).catch(() => null),
    agentFetch('/local/rolling/status', { method: 'GET' }, 6000).catch(() => null),
  ]);
  state.overview = ovRes.overview;
  state.bindSessions = bsRes.bindSessions || [];
  state.batches = batchRes.batches || [];
  state.storageStatus = storageRes || null;
  state.rollingStatus = rollingRes?.run || null;
  const ov = state.overview;
  const accStatuses = ov.accounts.statuses || {};
  const jobStatuses = ov.jobs.statuses || {};
  const onlineAccounts = accStatuses.ONLINE || 0;
  const pendingJobs = (jobStatuses.PENDING || 0) + (jobStatuses.ASSIGNED || 0);
  const runningJobs = ['OPENING', 'UPLOADING', 'FILLING', 'SUBMITTING', 'VERIFYING'].reduce(
    (sum, key) => sum + (jobStatuses[key] || 0),
    0
  );
  const needManual = jobStatuses.NEEDS_MANUAL || 0;
  const needLogin = jobStatuses.NEEDS_LOGIN || 0;
  const activeBinds = state.bindSessions.filter((b) =>
    ['PENDING', 'OPENING', 'WAITING_LOGIN', 'DETECTED'].includes(b.status)
  );

  contentEl.innerHTML = `
    <div class="stats-grid">
      <div class="stat-card">
        <div class="label">在线设备</div>
        <div class="value">${ov.devices.online} / ${ov.devices.total}</div>
        <div class="sub">90 秒内有心跳的设备</div>
      </div>
      <div class="stat-card">
        <div class="label">在线账号</div>
        <div class="value">${onlineAccounts} / ${ov.accounts.total}</div>
        <div class="sub">${accStatuses.NEEDS_LOGIN ? `需重新登录 ${accStatuses.NEEDS_LOGIN} 个` : '全部账号状态正常'}</div>
      </div>
      <div class="stat-card">
        <div class="label">进行中任务</div>
        <div class="value">${runningJobs}</div>
        <div class="sub">等待中 ${pendingJobs} 个</div>
      </div>
      <div class="stat-card">
        <div class="label">需要关注</div>
        <div class="value">${needManual + needLogin}</div>
        <div class="sub">人工处理 ${needManual} · 需登录 ${needLogin}</div>
      </div>
    </div>

    ${renderStoragePanel(state.storageStatus)}
    ${renderRollingPanel(state.rollingStatus)}

    ${
      activeBinds.length
        ? `<div class="panel">
            <div class="panel-head"><h2>进行中的绑定 / 重登会话</h2><span class="hint">系统检测到登录身份后请确认绑定</span></div>
            <div class="stack">${activeBinds.map(renderBindSessionCard).join('')}</div>
          </div>`
        : ''
    }

    <div class="panel">
      <div class="panel-head">
        <h2>最近的发布批次</h2>
        <button type="button" class="btn btn-ghost btn-sm" data-action="goto-batches">查看全部</button>
      </div>
      ${
        state.batches.length
          ? `<div class="stack">${state.batches.map(renderBatchCard).join('')}</div>`
          : `<div class="empty">还没有发布任务。先在「设备」页完成本机助手配对，再在「账号」页绑定账号。</div>`
      }
    </div>

    <div class="panel">
      <div class="panel-head"><h2>快速开始</h2></div>
      <div class="kv">
        <dt>第 1 步</dt><dd>启动本机助手，在「设备」页生成一次性配对码并输入到本机助手页面。</dd>
        <dt>第 2 步</dt><dd>在「账号」页选择设备与平台新增绑定，登录后确认身份。</dd>
        <dt>第 3 步</dt><dd>在「视频内容」页上传视频（视频仅保存在本机，不经过云端）。</dd>
        <dt>第 4 步</dt><dd>勾选若干平台若干账号创建发布批次，在此查看每个账号的进度与结果。</dd>
      </div>
    </div>`;
}

function renderStoragePanel(st) {
  if (!st) {
    return `<div class="panel">
      <div class="panel-head"><h2>本机磁盘与素材回收</h2><span class="hint">未连接本机助手</span></div>
      <div class="hint">启动本机助手后这里会显示各磁盘水位、素材占用与已回收空间。</div>
    </div>`;
  }
  const levelLabel = { ok: '正常', warn: '注意', block: '空间不足（已阻止新导入）', emergency: '紧急', unknown: '未知' }[st.level] || st.level;
  const usage = st.usage || {};
  const stats = st.cleanupStats || {};
  const health = st.health || {};
  const mem = health.memory || {};
  const orphan = health.apexOrphan || {};
  const lh = health.linkHealth || st.linkHealth || {};
  const pause = st.autoPause || { paused: false, reasons: [] };
  const lastCheck = st.lastSelfCheck || null;
  const disks = Array.isArray(st.disks) && st.disks.length ? st.disks : (st.disk ? [st.disk] : []);
  const pauseHtml = pause.paused
    ? `<div style="margin:10px 0;padding:10px 12px;border:1px solid rgba(239,68,68,.5);background:rgba(127,29,29,.25);border-radius:10px">
        <strong style="color:#fca5a5">新任务已自动暂停</strong>
        <ul style="margin:6px 0 0 18px">${(pause.reasons || []).map((r) => `<li>${esc(r.message || '')}${r.steps ? `<br><span class="hint">建议：${esc(r.steps)}</span>` : ''}</li>`).join('')}</ul>
      </div>`
    : '';
  const failedLinks = (lh.entries || []).filter((e) => !e.ok && !e.expired).slice(0, 6);
  const memText = `${fmtSize(mem.freePhysBytes || 0)} 可用物理 / ${fmtSize(mem.freeCommitBytes || 0)} 可用提交 · WUDFHost ${fmtSize(mem.wudfHostBytes || 0)}${Number(mem.wudfHostBytes || 0) > 4 * 1024 ** 3 ? '（≥4GB，建议重启系统）' : ''}`;
  const orphanText = `blob ${Number(orphan.blobFiles || 0)} 个 / ${fmtSize(orphan.blobBytes || 0)}，其中无引用 ${Number(orphan.orphanFiles || 0)} 个 / ${fmtSize(orphan.orphanBytes || 0)}；待处理释放 ${Number(orphan.pendingReleaseFiles || 0)}，待消费回执 ${Number(orphan.pendingAckFiles || 0)}，清理重试 ${Number(orphan.cleanupRetries || 0)}`;
  const linkText = `健康 ${Number(lh.ok || 0)} / 缓存 ${Number(lh.total || 0)}${failedLinks.length ? `；最近失败：${failedLinks.map((e) => `${e.source}/${e.baseId || '-'}（${e.reason || e.code}）`).join('；')}` : ''}`;
  const selfCheckText = lastCheck ? `${esc(lastCheck.status || '')} · ${fmtTime(lastCheck.at)}${lastCheck.alerts ? ` · 告警 ${lastCheck.alerts} 项` : ''}` : '尚未生成';
  const diskRows = disks.map((d) => {
    const freeGB = Number(d.freeGB || 0);
    const totalGB = Number(d.totalGB || 0);
    const usedPct = totalGB ? Math.min(100, Math.round(((totalGB - freeGB) / totalGB) * 100)) : 0;
    const barColor = d.level === 'ok' ? 'var(--ok, #22c55e)' : d.level === 'warn' ? '#f59e0b' : '#ef4444';
    return `<div style="margin-top:6px">
      <dt>${esc(d.label || '磁盘')} (${esc(d.drive || '')})</dt>
      <dd><strong>${freeGB.toFixed(2)} GB 可用</strong> / ${totalGB.toFixed(2)} GB（已用 ${usedPct}%）<span class="hint"> · ${esc(d.level || '')}</span></dd>
      <div style="height:8px;background:rgba(148,163,184,.25);border-radius:999px;overflow:hidden;margin-top:4px"><i style="display:block;height:100%;width:${usedPct}%;background:${barColor}"></i></div>
    </div>`;
  }).join('');
  return `<div class="panel">
    <div class="panel-head">
      <h2>本机磁盘与素材回收</h2>
      <div class="actions">
        <span class="badge ${st.level === 'ok' ? 'ONLINE' : st.level === 'warn' ? 'PENDING' : 'FAILED'}">${esc(levelLabel)}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-action="storage-selfcheck">运行每日自检</button>
        <button type="button" class="btn btn-ghost btn-sm" data-action="storage-cleanup">立即清理已完成素材</button>
      </div>
    </div>
    ${pauseHtml}
    <div class="kv">
      ${diskRows}
      <dt>系统内存</dt><dd>${esc(memText)}</dd>
      <dt>ApexSlide Blob / 回执</dt><dd>${esc(orphanText)}</dd>
      <dt>来源链接健康</dt><dd>${esc(linkText)}</dd>
      <dt>每日自检</dt><dd>${selfCheckText}</dd>
      <dt>导入门禁</dt><dd>可用空间低于 ${Number((st.thresholds?.blockFreeBytes || 0) / 1073741824).toFixed(0)} GB 安全水位，或本次素材导入后会低于该水位时，自动阻止新素材导入</dd>
      <dt>空间占用</dt><dd>ApexSlide 源库 ${fmtSize(usage.apex?.bytes)} · StreamX 工作副本 ${fmtSize(usage.contents?.bytes)} · 封面 ${fmtSize(usage.covers?.bytes)} · Chrome 环境 ${fmtSize(usage.chrome?.bytes)} · 证据 ${fmtSize(usage.evidence?.bytes)}</dd>
      <dt>已自动回收</dt><dd>累计清理 ${Number(stats.totalFiles || 0)} 个文件 / 实际释放 ${fmtSize(stats.totalBytes)} · 已解除工作副本 ${Number(stats.totalReleased || 0)} 条（${fmtSize(stats.totalUnlinkedBytes)}）· 最近回收 ${fmtTime(stats.lastAt)}</dd>
      <dt>ApexSlide 源文件释放</dt><dd>已收到释放回执 ${Number(stats.apexReleasedCount || 0)} 条 · 实际释放 ${fmtSize(stats.apexDiskFreedBytes)}（解除源文件 ${fmtSize(stats.apexUnlinkedBytes)}）· 最近回执 ${fmtTime(stats.lastAckAt)}</dd>
      <dt>保留策略</dt><dd>成功终态后约 3 分钟宽限期自动清理本地副本并通知 ApexSlide 删除源文件；失败/待人工素材保留约 72 小时；封面快照保留用于台账预览；实际释放字节以 ApexSlide 回执为准</dd>
    </div>
  </div>`;
}

function renderRollingPanel(run) {
  const today = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const next = run
    ? (run.schedule || []).find((d) => !d.prepared && d.date >= todayStr) || (run.schedule || []).find((d) => !d.prepared)
    : null;
  const scheduleHtml = run
    ? `<div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>日期</th><th>状态</th><th>各语种素材</th></tr></thead><tbody>
        ${(run.schedule || []).map((d) => `<tr>
          <td>${esc(d.date)} ${d.isToday ? '<span class="lang-chip">今天</span>' : ''}</td>
          <td>${d.prepared ? '<span class="lang-chip ok">已导入</span>' : '<span class="lang-chip">待准备（未下载）</span>'}</td>
          <td>${Object.entries(d.languages || {}).map(([lang, x]) => `${esc(LANGUAGE_LABELS[lang] || lang)}：${x.dramaCount} 部 / ${x.assetCount} 条`).join(' · ') || '-'}</td>
        </tr>`).join('')}
      </tbody></table></div>`
    : `<div class="hint" style="margin-top:8px">还没有多天滚动计划。选择天数后只会导入“当天”素材，未来几天仅保存选择清单，不会提前下载占用磁盘。</div>`;
  return `<div class="panel">
    <div class="panel-head">
      <h2>多天滚动准备（不预下载全部天数）</h2>
      <span class="hint">只导入今天的素材；未来日期按需逐天准备</span>
    </div>
    <div class="toolbar" style="margin-top:0">
      <label class="field">运行天数
        <select id="rolling-days">
          ${[1, 2, 3, 4, 5, 6, 7].map((n) => `<option value="${n}" ${run && Number(run.days) === n ? 'selected' : ''}>${n} 天</option>`).join('')}
        </select>
      </label>
      <label class="field">每天每语种剧数
        <input type="number" id="rolling-dramas" min="1" max="5" value="${Number(run?.rules?.dailyDramas) || 2}" style="width:80px" />
      </label>
      <label class="field">每剧素材数
        <input type="number" id="rolling-assets" min="1" max="10" value="${Number(run?.rules?.assetsPerDrama) || 5}" style="width:80px" />
      </label>
      <div class="field">语种
        ${['ja', 'th', 'ar', 'es'].map((l) => `<label class="lang-option" style="margin-right:6px"><input type="checkbox" name="rolling-lang" value="${l}" checked /> ${esc(LANGUAGE_LABELS[l] || l)}</label>`).join('')}
      </div>
      <button type="button" class="btn btn-primary btn-sm" data-action="rolling-plan">生成滚动计划（仅导入今天）</button>
      ${next ? `<button type="button" class="btn btn-ghost btn-sm" data-action="rolling-prepare-day" data-date="${esc(next.date)}">准备 ${esc(next.date)} 素材</button>` : ''}
      ${run ? `<button type="button" class="btn btn-ghost btn-sm" data-action="rolling-reset">重置滚动计划</button>` : ''}
    </div>
    ${run?.warnings?.length ? `<div class="hint" style="color:#f59e0b;margin-top:6px">${run.warnings.map(esc).join('<br/>')}</div>` : ''}
    ${scheduleHtml}
  </div>`;
}

async function handleStorageCleanup() {
  try {
    const res = await agentFetch('/local/storage/cleanup', { method: 'POST', body: {} }, 120000);
    toast(`清理完成：${res.purgedCount || 0} 条素材，释放 ${fmtSize(res.freedBytes || 0)}`, 'success');
    await loadOverview();
  } catch (error) {
    toast(error.message || '清理失败', 'error');
  }
}

async function handleStorageSelfCheck() {
  try {
    const res = await agentFetch('/local/storage/selfcheck', { method: 'POST', body: {} }, 30000);
    toast(`自检完成：${res.status === 'ok' ? '正常' : '发现告警'}${res.alerts ? `（${res.alerts} 项）` : ''}`, res.status === 'ok' ? 'success' : 'error');
    await loadOverview();
  } catch (error) {
    toast(error.message || '自检失败', 'error');
  }
}

async function handleRollingPlan() {
  const days = Number(document.getElementById('rolling-days')?.value) || 1;
  const dailyDramas = Number(document.getElementById('rolling-dramas')?.value) || 2;
  const assetsPerDrama = Number(document.getElementById('rolling-assets')?.value) || 5;
  const languages = $$('input[name="rolling-lang"]:checked').map((el) => el.value);
  if (!languages.length) return toast('至少选择一个语种', 'error');
  try {
    const res = await agentFetch('/local/rolling/plan', {
      method: 'POST',
      body: { days, dailyDramas, assetsPerDrama, languages, prepareToday: true },
    }, 300000);
    const prep = res.prepared || {};
    toast(`滚动计划已生成：共 ${days} 天；今天导入 ${prep.importedIds?.length || 0} 条，未来 ${prep.deferredDays || 0} 天仅保存清单未下载`, 'success');
    await loadOverview();
  } catch (error) {
    toast(error.message || '生成滚动计划失败', 'error');
  }
}

async function handleRollingPrepareDay(date) {
  if (!date) return;
  try {
    const res = await agentFetch('/local/rolling/prepare-day', { method: 'POST', body: { date } }, 300000);
    toast(`${date} 已导入 ${res.importedIds?.length || 0} 条素材${res.errors?.length ? `，${res.errors.length} 条失败` : ''}`, res.errors?.length ? 'error' : 'success');
    await loadOverview();
  } catch (error) {
    toast(error.message || '准备当日素材失败', 'error');
  }
}

async function handleRollingReset() {
  try {
    await agentFetch('/local/rolling/reset', { method: 'POST', body: {} });
    toast('滚动计划已重置', 'success');
    await loadOverview();
  } catch (error) {
    toast(error.message || '重置失败', 'error');
  }
}

/* ================= Devices ================= */
async function loadDevices() {
  const data = await api('/api/devices');
  state.devices = data.devices || [];
  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>本机助手与设备</h2>
        <div class="actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="pair-code">生成配对码</button>
        </div>
      </div>
      ${
        state.devices.length
          ? `<div class="stack">${state.devices.map(renderDeviceCard).join('')}</div>`
          : `<div class="empty">还没有配对设备。点击「生成配对码」，在本机助手页面输入配对码完成配对。</div>`
      }
    </div>

    <div class="panel">
      <div class="panel-head"><h2>配对与运行说明</h2></div>
      <div class="kv">
        <dt>配对流程</dt><dd>控制台生成 8 位一次性配对码 → 在本机助手页面输入配对码 → 自动连接并同步任务进度。</dd>
        <dt>并发参数</dt><dd>默认每设备 2 个并发环境、单账号串行、账号间隔 60–180 秒；可按设备调整（并发 1–4，间隔 30–600 秒）。</dd>
        <dt>运行环境</dt><dd>本机助手会自动准备运行环境，每个账号使用独立的登录环境，互不影响。</dd>
      </div>
    </div>`;
}

function renderDeviceCard(device) {
  const s = device.settings || {};
  const info = device.info || {};
  return `
    <div class="item-card">
      <div>
        <div class="title">
          ${esc(device.name)}
          ${badge(device.status, { ONLINE: '在线', OFFLINE: '离线' })}
          <span class="badge">${esc(device.platform || 'windows')}</span>
        </div>
        <div class="meta">
          账号 ${device.onlineAccounts || 0} 在线 / ${device.accounts || 0} 已绑定 ·
          并发 ${s.maxConcurrent || 2} · 账号间隔 ${s.intervalMin || 60}–${s.intervalMax || 180} 秒 ·
          助手版本 ${esc(device.agentVersion || '-')} · 组件版本 ${esc(device.extensionVersion || '-')}
          <br />
          最近在线 ${fmtTime(device.lastSeenAt)} ${info.hostname ? `· 主机 ${esc(info.hostname)}` : ''}
        </div>
      </div>
      <div class="actions">
        <button type="button" class="btn btn-ghost btn-sm" data-action="device-settings" data-id="${esc(device.id)}">参数设置</button>
        <button type="button" class="btn btn-danger btn-sm" data-action="device-delete" data-id="${esc(device.id)}">移除设备</button>
      </div>
    </div>`;
}

async function openPairingModal() {
  try {
    const data = await api('/api/devices/pairing-code', { method: 'POST', body: { expiresInSec: 600 } });
    state.pairCode = data.code;
    openModal(`
      <h2>设备配对码</h2>
      <p class="modal-sub">请在 10 分钟内把配对码输入到本机助手页面，配对码仅可使用一次。</p>
      <div class="pair-code" id="pair-code-value">${esc(data.code)}</div>
      <p class="modal-sub" style="margin-top: 12px">过期时间：${fmtTime(data.expiresAt)}</p>
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-action="copy-pair-code">复制配对码</button>
        <button type="button" class="btn btn-primary btn-sm" data-close>完成</button>
      </div>`);
  } catch (error) {
    toast(error.message || '生成配对码失败', 'error');
  }
}

function openDeviceSettingsModal(deviceId) {
  const device = state.devices.find((d) => d.id === deviceId);
  if (!device) return;
  const s = device.settings || {};
  openModal(`
    <h2>设备参数设置</h2>
    <p class="modal-sub">${esc(device.name)} · 参数会随下一次同步下发到本机助手。</p>
    <div class="form-grid">
      <label class="field">设备名称
        <input type="text" id="dev-name" value="${esc(device.name)}" maxlength="60" />
      </label>
      <div class="form-grid two">
        <label class="field">并发环境数（1–4）
          <input type="number" id="dev-max-concurrent" min="1" max="4" value="${Number(s.maxConcurrent) || 2}" />
        </label>
        <label class="field">账号间隔上限（30–600 秒）
          <input type="number" id="dev-interval-max" min="30" max="600" value="${Number(s.intervalMax) || 180}" />
        </label>
      </div>
      <label class="field">账号间隔下限（30–600 秒，且不大于上限）
        <input type="number" id="dev-interval-min" min="30" max="600" value="${Number(s.intervalMin) || 60}" />
      </label>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost btn-sm" data-close>取消</button>
      <button type="button" class="btn btn-primary btn-sm" data-action="device-settings-save" data-id="${esc(device.id)}">保存设置</button>
    </div>`);
}

/* ================= Accounts ================= */
function accountsFingerprint(accounts, devices, bindSessions) {
  return JSON.stringify({
    a: accounts.map((a) => [a.id, a.label, a.platform, a.status, a.enabled, a.targetName, a.targetId, a.languages, a.lastCheckAt, a.lastOnlineAt]),
    d: devices.map((d) => [d.id, d.name, d.online]),
    b: bindSessions.map((b) => [b.id, b.status, b.label, b.detectedId, b.detectedName, b.targets, b.error]),
  });
}

async function loadAccounts(force = false) {
  const [accRes, devRes, bsRes] = await Promise.all([
    api('/api/accounts'),
    api('/api/devices'),
    api('/api/bind-sessions'),
  ]);
  state.accounts = accRes.accounts || [];
  state.devices = devRes.devices || [];
  state.bindSessions = bsRes.bindSessions || [];
  const fingerprint = accountsFingerprint(state.accounts, state.devices, state.bindSessions);
  // 数据无变化时完全不重绘；指针按下期间或正在操作表单控件时暂缓重绘，避免点击语种时卡片被刷新打断
  const active = document.activeElement;
  const busy = Boolean(active && contentEl.contains(active) && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName));
  if (
    state.tab === 'accounts' &&
    !force &&
    (fingerprint === state.accountsFingerprint || busy || state.accountsPointerDown)
  ) {
    return;
  }
  state.accountsFingerprint = fingerprint;
  const activeBinds = state.bindSessions.filter((b) =>
    ['PENDING', 'OPENING', 'WAITING_LOGIN', 'DETECTED'].includes(b.status)
  );
  const recentDone = state.bindSessions.filter((b) => !activeBinds.includes(b)).slice(0, 5);
  const ui = state.accountsUi;
  if (!ui.deviceId || !state.devices.some((d) => d.id === ui.deviceId)) {
    ui.deviceId = state.devices[0]?.id || '';
  }
  if (!PLATFORMS.includes(ui.platform)) ui.platform = 'youtube';

  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>新增账号绑定</h2>
        <span class="hint">绑定与发布分离；每个账号使用独立的登录环境</span>
      </div>
      <div class="toolbar">
        <label class="field inline">目标设备
          <select id="bind-device">
            ${state.devices
              .map(
                (d) =>
                  `<option value="${esc(d.id)}" ${d.id === ui.deviceId ? 'selected' : ''}>${esc(d.name)}${
                    d.online ? '' : '（离线）'
                  }</option>`
              )
              .join('')}
          </select>
        </label>
        <label class="field inline">平台
          <select id="bind-platform">
            ${PLATFORMS.map(
              (p) => `<option value="${p}" ${p === ui.platform ? 'selected' : ''}>${platformLabel(p)}</option>`
            ).join('')}
          </select>
        </label>
        <label class="field grow">备注名称（可选）
          <input type="text" id="bind-label" value="${esc(ui.label || '')}" placeholder="例如：主频道 / 日常号" maxlength="60" />
        </label>
        <button type="button" class="btn btn-primary" data-action="bind-create" ${
          state.devices.length && !state.bindCreating ? '' : 'disabled'
        }>${state.bindCreating ? '创建中…' : '开始绑定'}</button>
      </div>
      ${state.devices.length ? '' : '<div class="empty" style="margin-top: 12px">请先在「设备」页完成设备配对。</div>'}
    </div>

    ${
      activeBinds.length
        ? `<div class="panel">
            <div class="panel-head"><h2>进行中的绑定 / 重登会话</h2><span class="hint">检测到身份后点击确认绑定；若已有登录窗口进行中，新会话会自动排队</span></div>
            <div class="stack">${activeBinds.map(renderBindSessionCard).join('')}</div>
          </div>`
        : ''
    }

    <div class="panel">
      <div class="panel-head">
        <h2>已绑定账号（${state.accounts.length}）</h2>
        <span class="hint">只有「在线」账号可以勾选发布</span>
      </div>
      ${
        state.accounts.length
          ? `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>平台 / 账号</th>
                    <th>语言</th>
                    <th>状态</th>
                    <th>所属设备</th>
                    <th>最近检测</th>
                    <th>最近在线</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.accounts.map(renderAccountRow).join('')}
                </tbody>
              </table>
            </div>`
          : `<div class="empty">还没有绑定账号。选择设备与平台后点击「开始绑定」，在弹出的浏览器窗口中登录即可。</div>`
      }
    </div>

    ${
      recentDone.length
        ? `<div class="panel">
            <div class="panel-head"><h2>最近结束的绑定会话</h2></div>
            <div class="stack">${recentDone.map(renderBindSessionCard).join('')}</div>
          </div>`
        : ''
    }`;
}

/* 账号页表单草稿：轮询重绘时保留用户已选设备、平台、备注与语言勾选 */
function handleAccountsFormEvent(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const ui = state.accountsUi;
  const id = target.id || '';
  if (id === 'bind-device' && target instanceof HTMLSelectElement) {
    ui.deviceId = target.value;
    return;
  }
  if (id === 'bind-platform' && target instanceof HTMLSelectElement) {
    ui.platform = target.value;
    return;
  }
  if (id === 'bind-label' && target instanceof HTMLInputElement) {
    ui.label = target.value;
    return;
  }
  if (id.startsWith('bind-confirm-label-') && target instanceof HTMLInputElement) {
    const sid = id.slice('bind-confirm-label-'.length);
    ui.confirmLabel[sid] = target.value;
    return;
  }
  if (id.startsWith('bind-target-') && target instanceof HTMLSelectElement) {
    const sid = id.slice('bind-target-'.length);
    ui.confirmTarget[sid] = target.value;
    return;
  }
  if (target instanceof HTMLInputElement && target.name.startsWith('bind-lang-')) {
    const sid = target.name.slice('bind-lang-'.length);
    ui.confirmLangs[sid] = $$(`input[name="bind-lang-${CSS.escape(sid)}"]:checked`).map((el) => el.value);
    const countEl = $(`#bind-lang-count-${CSS.escape(sid)}`);
    if (countEl) countEl.textContent = `已选 ${ui.confirmLangs[sid].length} 项`;
  }
}

contentEl.addEventListener('input', handleAccountsFormEvent);
contentEl.addEventListener('change', handleAccountsFormEvent);
contentEl.addEventListener(
  'pointerdown',
  () => {
    if (state.tab === 'accounts') state.accountsPointerDown = true;
  },
  true
);
const clearAccountsPointer = () => {
  setTimeout(() => {
    state.accountsPointerDown = false;
  }, 0);
};
window.addEventListener('pointerup', clearAccountsPointer, true);
window.addEventListener('pointercancel', clearAccountsPointer, true);

function renderBindSessionCard(session) {
  const active = ['PENDING', 'OPENING', 'WAITING_LOGIN', 'DETECTED'].includes(session.status);
  const targets = Array.isArray(session.targets) ? session.targets : [];
  const canConfirm = session.status === 'DETECTED';
  const ui = state.accountsUi;
  const draftLabel = ui.confirmLabel[session.id] !== undefined ? ui.confirmLabel[session.id] : session.label || session.detectedName || '';
  const draftLangs = Array.isArray(ui.confirmLangs[session.id]) ? ui.confirmLangs[session.id] : [];
  const draftTarget = ui.confirmTarget[session.id] || '';
  const targetOptions = targets
    .filter((t) => t && (t.id || t.name))
    .map((t) => {
      const type = String(t.type || '').toLowerCase();
      const missingId = type === 'page' && !t.id;
      return `<option value="${esc(t.id || '')}" data-name="${esc(t.name || '')}" data-type="${esc(type)}" ${
        missingId ? 'disabled' : ''
      } ${draftTarget && draftTarget === String(t.id || '') ? 'selected' : ''}>${esc(t.name || t.id || '未命名')}${
        t.id && t.name ? `（${esc(t.id)}）` : ''
      } · ${esc(targetTypeLabel(t.type))}${missingId ? '（缺少唯一 ID，请重新检测）' : ''}</option>`;
    })
    .join('');
  return `
    <div class="item-card" data-session-id="${esc(session.id)}">
      <div>
        <div class="title">
          ${platformLabel(session.platform)}
          <span class="badge">${session.kind === 'RELOGIN' ? '重新登录' : '新增绑定'}</span>
          ${badge(session.status, BIND_STATUS_LABELS)}
          ${session.label ? `<span class="hint">${esc(session.label)}</span>` : ''}
        </div>
        <div class="meta">
          设备：${esc(session.deviceName || session.deviceId)} ·
          创建：${fmtTime(session.createdAt)} · 过期：${fmtTime(session.expiresAt)}
          ${
            session.detectedName || session.detectedId
              ? `<br />检测到身份：${esc(session.detectedName || '')} ${session.detectedId ? `（${esc(session.detectedId)}）` : ''}`
              : ''
          }
          ${session.error ? `<br />错误：${esc(session.error)}` : ''}
          ${
            session.status === 'PENDING'
              ? '<br />等待本机助手领取并打开登录页（如已有登录窗口进行中，会自动排队）…'
              : ''
          }
          ${
            session.status === 'OPENING' || session.status === 'WAITING_LOGIN'
              ? '<br />请在弹出的浏览器窗口完成登录，系统会自动识别账号身份。'
              : ''
          }
        </div>
        ${
          canConfirm
            ? `<div class="toolbar" style="margin-top: 10px">
                ${
                  targets.length > 0
                    ? `<label class="field inline">确认身份（个人主页 / 公共主页）
                        <select id="bind-target-${esc(session.id)}">${targetOptions}</select>
                      </label>`
                    : ''
                }
                <label class="field inline">账号备注
                  <input type="text" id="bind-confirm-label-${esc(session.id)}" value="${esc(draftLabel)}" maxlength="60" />
                </label>
                <div class="field" style="flex-basis: 100%">发布语言（可复选，稍后也可在账号页修改）
                  <span class="hint" id="bind-lang-count-${esc(session.id)}">已选 ${draftLangs.length} 项</span>
                  <div class="lang-options" id="bind-langs-${esc(session.id)}">
                    ${LANGUAGES.map(
                      (l) =>
                        `<label class="lang-option"><input type="checkbox" name="bind-lang-${esc(session.id)}" value="${l.code}" ${
                          draftLangs.includes(l.code) ? 'checked' : ''
                        } /> ${esc(l.label)}</label>`
                    ).join('')}
                  </div>
                </div>
                <button type="button" class="btn btn-primary btn-sm" data-action="bind-confirm" data-id="${esc(session.id)}">确认绑定</button>
                <button type="button" class="btn btn-ghost btn-sm" data-action="bind-cancel" data-id="${esc(session.id)}">取消</button>
              </div>`
            : ''
        }
      </div>
      ${
        active && !canConfirm
          ? `<div class="actions">
              <button type="button" class="btn btn-ghost btn-sm" data-action="bind-cancel" data-id="${esc(session.id)}">取消会话</button>
            </div>`
          : ''
      }
    </div>`;
}

function targetTypeLabel(type) {
  const value = String(type || '').toLowerCase();
  if (value === 'page') return '公共主页';
  if (value === 'channel') return '频道';
  if (value === 'profile') return '个人资料';
  if (value === 'account') return '个人账号';
  return '账号';
}

function languagesHtml(langs) {
  const list = Array.isArray(langs) ? langs : [];
  if (!list.length) return '<span class="hint">未设置</span>';
  return list
    .map((code) => `<span class="lang-chip">${esc(LANGUAGE_LABELS[code] || code)}</span>`)
    .join(' ');
}

function renderAccountRow(account) {
  const displayName = account.label || account.targetName || account.targetId || '未命名账号';
  const sub = [
    targetTypeLabel(account.targetType),
    account.targetName && account.targetName !== displayName ? account.targetName : '',
    account.targetId,
  ]
    .filter(Boolean)
    .join(' · ');
  return `
    <tr>
      <td>
        <strong>${esc(platformLabel(account.platform))}</strong> · ${esc(displayName)}
        ${sub ? `<span class="cell-sub">${esc(sub)}</span>` : ''}
        ${account.lastError ? `<span class="cell-sub" style="color: #fca5a5">${esc(account.lastError)}</span>` : ''}
      </td>
      <td>${languagesHtml(account.languages)}</td>
      <td>${badge(account.status, ACCOUNT_STATUS_LABELS)}${account.enabled ? '' : '<span class="cell-sub">已停用</span>'}</td>
      <td>${esc(account.deviceName || '-')}${account.deviceOnline ? '' : '<span class="cell-sub">设备离线</span>'}</td>
      <td>${fmtTime(account.lastCheckAt)}</td>
      <td>${fmtTime(account.lastOnlineAt)}</td>
      <td>
        <div class="actions">
          <button type="button" class="btn btn-ghost btn-sm" data-action="account-check" data-id="${esc(account.id)}">检测</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="account-relogin" data-id="${esc(account.id)}">重新登录</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="account-edit" data-id="${esc(account.id)}">编辑</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="account-toggle" data-id="${esc(account.id)}">${
            account.enabled ? '停用' : '启用'
          }</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="account-delete" data-id="${esc(account.id)}">删除</button>
        </div>
      </td>
    </tr>`;
}

function openAccountEditModal(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;
  openModal(`
    <h2>编辑账号</h2>
    <p class="modal-sub">${esc(platformLabel(acc.platform))} · ${esc(acc.targetName || acc.targetId || '')}</p>
    <div class="form-grid">
      <label class="field">账号备注
        <input type="text" id="acc-edit-label" value="${esc(acc.label || '')}" maxlength="60" />
      </label>
      <label class="field">目标身份类型
        <select id="acc-edit-target-type">
          <option value="account" ${acc.targetType === 'account' ? 'selected' : ''}>个人账号</option>
          <option value="page" ${acc.targetType === 'page' ? 'selected' : ''}>公共主页</option>
          <option value="channel" ${acc.targetType === 'channel' ? 'selected' : ''}>频道</option>
        </select>
      </label>
      <label class="field">目标身份 ID
        <input type="text" id="acc-edit-target-id" value="${esc(acc.targetId || '')}" maxlength="120" placeholder="例如公共主页用户名或 profile.php?id=123" />
      </label>
      <label class="field">目标身份名称
        <input type="text" id="acc-edit-target-name" value="${esc(acc.targetName || '')}" maxlength="120" placeholder="例如公共主页名称" />
      </label>
      <div class="field" style="grid-column: 1 / -1">发布语言（可复选）
        <div class="lang-options">
          ${LANGUAGES.map(
            (l) =>
              `<label class="lang-option"><input type="checkbox" name="acc-edit-lang" value="${l.code}" ${
                (acc.languages || []).includes(l.code) ? 'checked' : ''
              } /> ${esc(l.label)}</label>`
          ).join('')}
        </div>
      </div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost btn-sm" data-close>取消</button>
      <button type="button" class="btn btn-primary btn-sm" data-action="account-edit-save" data-id="${esc(accountId)}">保存</button>
    </div>`);
}

/* ================= Contents ================= */
async function checkAgentHealth() {
  try {
    const data = await agentFetch('/local/health', { method: 'GET' }, 2500);
    return data || { ok: false };
  } catch {
    return { ok: false };
  }
}

async function loadContents() {
  const [contentRes, devRes] = await Promise.all([api('/api/contents'), api('/api/devices')]);
  state.contents = contentRes.contents || [];
  state.devices = devRes.devices || [];
  const health = await checkAgentHealth();
  const agentOk = Boolean(health.ok);

  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>上传视频</h2>
        <div class="toolbar" style="margin: 0">
          <span class="helper-state ${agentOk ? 'ok' : ''}">
            <i></i>
            ${agentOk ? `本机助手已连接${health.agentVersion ? ` · v${esc(health.agentVersion)}` : ''}${health.paired ? ' · 已配对' : ' · 未配对'}` : '未检测到本机助手，请先启动本机助手'}
          </span>
          <button type="button" class="btn btn-ghost btn-sm" data-action="apex-open" ${agentOk && health.paired ? '' : 'disabled'}>从素材库导入</button>
        </div>
      </div>
      <div class="upload-box">
        <div class="toolbar">
          <label class="field grow">视频文件
            <input type="file" id="upload-file" accept="video/*" />
          </label>
          <label class="field grow">标题
            <input type="text" id="upload-title" placeholder="默认使用文件名" maxlength="300" />
          </label>
        </div>
        <label class="field">描述（可选）
          <textarea id="upload-desc" placeholder="将在创建发布任务时默认带入，可按批次修改" maxlength="5000"></textarea>
        </label>
        <div class="toolbar">
          <button type="button" class="btn btn-primary" data-action="upload-content" id="upload-btn" ${agentOk ? '' : 'disabled'}>上传视频</button>
          <a class="btn btn-ghost" href="${esc(state.agentBase)}/" target="_blank" rel="noreferrer">打开本机助手</a>
          <span class="hint">视频仅保存在本机，不会经过云端；单文件上限 1GB</span>
        </div>
        <div class="file-progress"><i id="upload-progress"></i></div>
        <div class="hint" id="upload-status">${agentOk ? '等待选择视频文件' : '请先启动本机助手：运行 start.bat 后刷新本页'}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2>视频内容（${state.contents.length}）</h2>
        <span class="hint">视频文件保存在所属本机，记录信息在云端</span>
      </div>
      ${
        state.contents.length
          ? `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>标题</th>
                    <th>大小</th>
                    <th>所属设备</th>
                    <th>上传时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.contents.map(renderContentRow).join('')}
                </tbody>
              </table>
            </div>`
          : `<div class="empty">还没有视频内容。启动本机助手后在上方选择视频文件上传，或直接打开本机助手上传。</div>`
      }
    </div>`;
}

function localCoverUrl(key) {
  return key ? `${state.agentBase}/local/covers/${encodeURIComponent(key)}` : '';
}

function renderContentRow(content) {
  const tags = [];
  if (content.source && content.source !== 'local') tags.push('<span class="lang-chip">素材库</span>');
  if (content.language) tags.push(`<span class="lang-chip">${esc(LANGUAGE_LABELS[content.language] || content.language)}</span>`);
  if (content.attributionReady === false) {
    tags.push('<span class="lang-chip danger">缺推广链接</span>');
  }
  if (content.storageState === 'PURGED') tags.push('<span class="lang-chip">本地视频已清理</span>');
  const cover = localCoverUrl(content.coverKey || content.id);
  return `
    <tr>
      <td>
        <div style="display:flex;gap:10px;align-items:flex-start">
          <img src="${esc(cover)}" alt="封面" style="width:48px;height:64px;object-fit:cover;border-radius:6px;background:rgba(148,163,184,.2);flex:0 0 auto" onerror="this.style.display='none'" />
          <div>
            <strong>${esc(content.title || content.filename || '未命名视频')}</strong>
            ${tags.length ? `<span class="cell-sub">${tags.join(' ')}</span>` : ''}
            ${content.description ? `<span class="cell-sub">${esc(content.description.slice(0, 80))}</span>` : ''}
            ${content.promoLandingUrl ? `<span class="cell-sub">推荐链接：${esc(content.promoLandingUrl)}</span>` : ''}
          </div>
        </div>
      </td>
      <td>${fmtSize(content.size)}</td>
      <td>${esc(content.deviceName || content.deviceId)}</td>
      <td>${fmtTime(content.createdAt)}</td>
      <td>
        <div class="actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="batch-new" data-id="${esc(content.id)}">发布</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="plan-new" data-id="${esc(content.id)}">排期</button>
          <button type="button" class="btn btn-danger btn-sm" data-action="content-delete" data-id="${esc(content.id)}">删除</button>
        </div>
      </td>
    </tr>`;
}

/* ================= 素材库导入 ================= */
async function openApexImportModal() {
  let catalog = null;
  try {
    catalog = await agentFetch('/local/apex/catalog', { method: 'GET' }, 8000);
  } catch (error) {
    openModal(
      `<h2>从素材库导入</h2>
       <p class="modal-sub">无法读取素材清单：${esc(error.message || '未知错误')}</p>
       <div class="hint">请确认素材程序已启动并完成同步，然后再试。</div>
       <div class="modal-actions"><button type="button" class="btn btn-ghost btn-sm" data-close>关闭</button></div>`,
      true
    );
    return;
  }
  state.apexCatalog = catalog;
  const dramas = catalog.dramas || [];
  const body = dramas.length
    ? dramas
        .map((drama) => {
          const langLabel = LANGUAGE_LABELS[drama.lang] || drama.lang || '未标语言';
          const promoBad = drama.promoOk
            ? '<span class="lang-chip ok">推广链接就绪</span>'
            : `<span class="lang-chip danger">推广链接校验失败：${esc((drama.promoErrors || ['缺推广链接']).join('；'))}</span>`;
          const eps = (drama.episodes || [])
            .map((ep) => {
              const disabled = !ep.exists || Boolean(ep.importedContentId);
              const cls = disabled ? 'hint' : '';
              return `<label class="lang-option ${cls}" style="display:flex;gap:6px;margin:4px 0">
                <input type="checkbox" name="apex-asset" value="${esc(ep.assetKey)}" ${
                  disabled ? 'disabled' : ''
                } data-drama="${esc(drama.dramaKey)}" data-lang="${esc(drama.lang)}" />
                <span>${esc(ep.title)} · ${fmtSize(ep.sizeBytes)} ${ep.exists ? '' : '（文件缺失）'} ${
                  ep.importedContentId ? '（已导入）' : ''
                }</span>
              </label>`;
            })
            .join('');
          return `<div class="panel" style="margin-bottom: 12px; padding: 12px 14px">
            <div class="panel-head" style="margin-bottom: 6px">
              <div>
                <strong>${esc(drama.nameCn || drama.name || drama.dramaKey)}</strong>
                <span class="hint">${esc(drama.name && drama.name !== drama.nameCn ? drama.name : '')} · ${esc(drama.dramaKey)}</span>
              </div>
              <div class="toolbar" style="margin: 0">
                <span class="lang-chip">${esc(langLabel)}</span>
                ${promoBad}
                <span class="hint">${drama.episodeCount} 集</span>
                <label class="lang-option"><input type="checkbox" data-apex-drama="${esc(drama.dramaKey)}" /> 选整部</label>
              </div>
            </div>
            <div style="max-height: 170px; overflow: auto">${eps || '<div class="hint">暂无分集文件</div>'}</div>
          </div>`;
        })
        .join('')
    : `<div class="empty">素材清单中暂无可导入的剧集。${
        catalog.manifestPath ? `清单路径：${esc(catalog.manifestPath)}` : ''
      }</div>`;
  openModal(
    `<h2>从素材库导入</h2>
     <p class="modal-sub">从素材清单选择要导入的视频（采用硬链接，不额外占用磁盘空间）；导入后可在「视频内容」与「发布计划」中使用。</p>
     <div class="hint" style="margin-bottom: 10px">清单时间：${fmtTime(catalog.generatedAt)} · 共 ${dramas.length} 部剧 · 存储目录：${esc(catalog.storageRoot || '')}</div>
     <div id="apex-import-list">${body}</div>
     <div class="modal-actions">
       <button type="button" class="btn btn-ghost btn-sm" data-close>取消</button>
       <button type="button" class="btn btn-primary btn-sm" data-action="apex-import">导入选中素材</button>
     </div>`,
    true
  );
}

async function importSelectedApex() {
  const keys = $$('#apex-import-list input[name="apex-asset"]:checked').map((el) => el.value);
  if (!keys.length) {
    toast('请先勾选要导入的素材', 'error');
    return;
  }
  try {
    toast(`正在导入 ${keys.length} 条素材…`);
    const result = await agentFetch('/local/apex/import', { method: 'POST', body: { assetKeys: keys, mode: 'hardlink' } }, 600000);
    closeModal();
    const errCount = (result.errors || []).length;
    toast(`导入完成：成功 ${result.imported} 条，跳过 ${result.skipped} 条${errCount ? `，失败 ${errCount} 条` : ''}`, errCount ? 'error' : 'success');
    if (errCount) {
      const first = result.errors[0];
      toast(`失败示例：${first.assetKey} · ${first.error}`, 'error');
    }
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '导入素材失败', 'error');
  }
}

function uploadContent() {
  const fileInput = $('#upload-file');
  const file = fileInput?.files?.[0];
  if (!file) {
    toast('请先选择视频文件', 'error');
    return;
  }
  if (file.size > 1024 * 1024 * 1024) {
    toast('视频超过 1GB 上限', 'error');
    return;
  }
  const title = ($('#upload-title')?.value || '').trim() || file.name.replace(/\.[^.]+$/, '');
  const description = ($('#upload-desc')?.value || '').trim();
  const btn = $('#upload-btn');
  const bar = $('#upload-progress');
  const statusEl = $('#upload-status');
  btn.disabled = true;
  bar.style.width = '0%';
  statusEl.textContent = '正在上传…';

  const params = new URLSearchParams({ title, description, filename: file.name, mime: file.type || 'application/octet-stream' });
  const xhr = new XMLHttpRequest();
  xhr.open('POST', `${state.agentBase}/local/contents?${params.toString()}`);
  xhr.setRequestHeader('x-streamx-local', '1');
  xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
  xhr.upload.onprogress = (event) => {
    if (!event.lengthComputable) return;
    const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
    bar.style.width = `${pct}%`;
    statusEl.textContent = `上传中 ${pct}% · ${fmtSize(event.loaded)} / ${fmtSize(event.total)}`;
  };
  xhr.onload = () => {
    let data = null;
    try {
      data = JSON.parse(xhr.responseText);
    } catch {
      data = null;
    }
    if (xhr.status >= 200 && xhr.status < 300 && data?.ok) {
      bar.style.width = '100%';
      statusEl.textContent = '上传完成';
      toast('视频已上传', 'success');
      setTimeout(() => loadContents().catch(() => undefined), 400);
    } else {
      btn.disabled = false;
      statusEl.textContent = data?.message || `上传失败（${xhr.status}）`;
      toast(data?.message || `上传失败（${xhr.status}）`, 'error');
    }
  };
  xhr.onerror = () => {
    btn.disabled = false;
    statusEl.textContent = '无法连接本机助手，请确认本机助手正在运行';
    toast('无法连接本机助手', 'error');
  };
  xhr.send(file);
}

async function deleteContent(contentId) {
  const content = state.contents.find((c) => c.id === contentId);
  if (!window.confirm(`确定删除视频「${content?.title || contentId}」吗？本地文件也会一并删除。`)) return;
  try {
    await api(`/api/contents/${encodeURIComponent(contentId)}`, { method: 'DELETE' });
    await agentFetch(`/local/contents/${encodeURIComponent(contentId)}`, { method: 'DELETE' }).catch(() => undefined);
    toast('视频已删除', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '删除失败', 'error');
  }
}

/* ================= Batch creation ================= */
async function openBatchModal(contentId) {
  try {
    const [accRes, contentRes] = await Promise.all([api('/api/accounts'), api('/api/contents')]);
    state.accounts = accRes.accounts || [];
    state.contents = contentRes.contents || [];
    if (!state.contents.length) {
      toast('请先上传一条视频', 'error');
      return;
    }
    const content = state.contents.find((c) => c.id === contentId) || state.contents[0];
    state.batchDraft = {
      contentId: content.id,
      name: '',
      title: content.title || '',
      description: content.description || '',
      tags: '',
      visibility: 'public',
      autoPublish: true,
      selected: new Set(),
    };
    state.batchIdem = `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    renderBatchModal();
  } catch (error) {
    toast(error.message || '加载失败', 'error');
  }
}

function renderBatchModal() {
  const d = state.batchDraft;
  const content = state.contents.find((c) => c.id === d.contentId) || state.contents[0];
  const sorted = [...state.accounts].sort((a, b) => {
    const ka = `${a.platform}:${a.label || a.targetName || ''}`;
    const kb = `${b.platform}:${b.label || b.targetName || ''}`;
    return ka.localeCompare(kb);
  });
  const picks = sorted
    .map((acc) => {
      const crossDevice = content && acc.deviceId !== content.deviceId;
      const online = acc.status === 'ONLINE' && acc.enabled;
      const disabled = !online || crossDevice;
      const reason = !online
        ? `状态：${ACCOUNT_STATUS_LABELS[acc.status] || acc.status}${acc.enabled ? '' : '（已停用）'}`
        : crossDevice
          ? '视频保存在其他电脑上，请在同一台电脑上传后发布'
          : '本机设备';
      const checked = d.selected.has(acc.id) && !disabled;
      return `
        <label class="account-pick ${disabled ? 'disabled' : ''}" title="${esc(reason)}">
          <input type="checkbox" class="acc-pick-input" data-account-id="${esc(acc.id)}" ${checked ? 'checked' : ''} ${
            disabled ? 'disabled' : ''
          } />
          <strong>${esc(platformLabel(acc.platform))}</strong>
          <span>${esc(acc.label || acc.targetName || acc.targetId || '未命名')}</span>
          <span class="spacer"></span>
          <span class="cell-sub">${esc(acc.deviceName || '')} · ${esc(reason)}</span>
        </label>`;
    })
    .join('');

  openModal(
    `
    <h2>创建发布任务</h2>
    <p class="modal-sub">一条视频勾选若干平台若干账号，系统按账号拆分任务；同一账号串行、账号间默认间隔 60–180 秒。</p>
    <div class="form-grid">
      <label class="field">视频内容
        <select id="batch-content">
          ${state.contents
            .map(
              (c) =>
                `<option value="${esc(c.id)}" ${c.id === d.contentId ? 'selected' : ''}>${esc(c.title || c.filename || c.id)} · ${fmtSize(
                  c.size
                )} · ${esc(c.deviceName || c.deviceId)}</option>`
            )
            .join('')}
        </select>
      </label>
      <label class="field">批次名称（可选）
        <input type="text" id="batch-name" value="${esc(d.name)}" placeholder="例如：新品发布 12-16" maxlength="120" />
      </label>
      <div class="form-grid two">
        <label class="field">发布标题（所有平台共用）
          <input type="text" id="batch-title" value="${esc(d.title)}" maxlength="300" />
        </label>
        <label class="field">可见性
          <select id="batch-visibility">
            ${[
              ['public', '公开'],
              ['unlisted', '不公开'],
              ['private', '私密'],
            ]
              .map(([v, label]) => `<option value="${v}" ${d.visibility === v ? 'selected' : ''}>${label}</option>`)
              .join('')}
          </select>
        </label>
      </div>
      <label class="field">描述
        <textarea id="batch-desc" maxlength="10000">${esc(d.description)}</textarea>
      </label>
      <label class="field">标签（逗号或空格分隔）
        <input type="text" id="batch-tags" value="${esc(d.tags)}" placeholder="streamx, 视频发布" />
      </label>
      <label class="account-pick" style="cursor: default">
        <input type="checkbox" id="batch-auto-publish" ${d.autoPublish ? 'checked' : ''} />
        <span>自动发布（关闭后仅保存草稿，取决于平台是否支持）</span>
      </label>
      <div>
        <div class="panel-head" style="margin-bottom: 8px">
          <h3>选择目标账号（已选 <span id="batch-selected-count">${d.selected.size}</span>）</h3>
          <span class="hint">仅在线账号可选</span>
        </div>
        <div class="account-pick-list">
          ${picks || '<div class="empty">还没有已绑定的账号，请先在「账号」页完成绑定。</div>'}
        </div>
      </div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost btn-sm" data-close>取消</button>
      <button type="button" class="btn btn-primary btn-sm" data-action="batch-submit">创建并开始发布</button>
    </div>`,
    true
  );
}

async function submitBatch() {
  const d = state.batchDraft;
  if (!d) return;
  const accountIds = [...d.selected];
  if (!accountIds.length) {
    toast('请至少选择一个在线账号', 'error');
    return;
  }
  const content = state.contents.find((c) => c.id === d.contentId);
  try {
    const res = await api('/api/batches', {
      method: 'POST',
      body: {
        contentId: d.contentId,
        targets: accountIds.map((accountId) => ({ accountId })),
        name: d.name.trim() || content?.title || '未命名发布',
        options: {
          title: d.title.trim(),
          description: d.description.trim(),
          tags: d.tags,
          visibility: d.visibility,
          autoPublish: d.autoPublish,
        },
        idempotencyKey: state.batchIdem,
      },
    });
    closeModal();
    state.batchDraft = null;
    state.batchIdem = null;
    toast(res.duplicate ? '已存在相同批次，已为你打开' : '发布任务已创建', 'success');
    state.tab = 'batches';
    state.batchDetailId = res.batch.id;
    $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'batches'));
    $('#page-title').textContent = TAB_META.batches[0];
    $('#page-subtitle').textContent = TAB_META.batches[1];
    await loadBatches();
    updateBadges();
  } catch (error) {
    toast(error.message || '创建失败', 'error');
  }
}

/* Modal form bindings */
modalHost.addEventListener('change', (event) => {
  const target = event.target;
  if (!state.batchDraft) return;
  const d = state.batchDraft;
  if (target.id === 'batch-content') {
    d.contentId = target.value;
    const content = state.contents.find((c) => c.id === d.contentId);
    if (content && !d.title.trim()) d.title = content.title || '';
    if (content && !d.description.trim()) d.description = content.description || '';
    renderBatchModal();
    return;
  }
  if (target.classList.contains('acc-pick-input')) {
    const id = target.dataset.accountId;
    if (target.checked) d.selected.add(id);
    else d.selected.delete(id);
    const counter = $('#batch-selected-count');
    if (counter) counter.textContent = String(d.selected.size);
    return;
  }
  if (target.id === 'batch-auto-publish') d.autoPublish = target.checked;
  if (target.id === 'batch-visibility') d.visibility = target.value;
});

modalHost.addEventListener('input', (event) => {
  if (!state.batchDraft) return;
  const target = event.target;
  const d = state.batchDraft;
  if (target.id === 'batch-name') d.name = target.value;
  if (target.id === 'batch-title') d.title = target.value;
  if (target.id === 'batch-desc') d.description = target.value;
  if (target.id === 'batch-tags') d.tags = target.value;
});

/* ================= Batches ================= */
function batchProgress(batch) {
  const total = Number(batch.totalJobs) || 0;
  const success = Number(batch.successJobs) || 0;
  const failed = Number(batch.failedJobs) || 0;
  const manual = Number(batch.needsManualJobs) || 0;
  const pct = total ? Math.round((success / total) * 100) : 0;
  return { total, success, failed, manual, pct };
}

function renderBatchCard(b) {
  const p = batchProgress(b);
  return `
    <div class="item-card">
      <div>
        <div class="title">
          ${esc(b.name || b.contentTitle || '发布批次')}
          ${badge(b.status, BATCH_STATUS_LABELS)}
          <span class="hint">${esc(b.contentTitle || '')} · ${fmtSize(b.contentSize)}</span>
        </div>
        <div class="meta">
          共 ${p.total} 个账号 · 成功 ${p.success} · 失败 ${p.failed} · 待处理/待核对 ${p.manual} · 创建 ${fmtTime(b.createdAt)}
          ${b.finishedAt ? ` · 完成 ${fmtTime(b.finishedAt)}` : ''}
        </div>
        <div class="progress ${b.status === 'SUCCESS' ? 'done' : p.manual ? 'warn' : ''}" style="margin-top: 8px; max-width: 360px">
          <i style="width: ${p.pct}%"></i>
        </div>
      </div>
      <div class="actions">
        <button type="button" class="btn btn-ghost btn-sm" data-action="batch-open" data-id="${esc(b.id)}">查看进度</button>
      </div>
    </div>`;
}

async function loadBatches() {
  if (state.batchDetailId) {
    await loadBatchDetail(state.batchDetailId);
    return;
  }
  const data = await api('/api/batches?limit=50');
  state.batches = data.batches || [];
  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>发布批次（${state.batches.length}）</h2>
        <div class="actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="batch-pick-new">新建发布任务</button>
        </div>
      </div>
      ${
        state.batches.length
          ? `<div class="stack">${state.batches.map(renderBatchCard).join('')}</div>`
          : `<div class="empty">还没有发布任务。先在「视频内容」页上传视频，再点击「新建发布任务」勾选目标账号。</div>`
      }
    </div>`;
}

async function loadBatchDetail(batchId) {
  try {
    const data = await api(`/api/batches/${encodeURIComponent(batchId)}`);
    const batch = data.batch;
    const jobs = data.jobs || [];
    state.batchDetail = { batch, jobs };
    const p = batchProgress(batch);
    contentEl.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <h2>${esc(batch.name || '发布批次')} ${badge(batch.status, BATCH_STATUS_LABELS)}</h2>
          <div class="actions">
            <button type="button" class="btn btn-ghost btn-sm" data-action="batch-back">返回列表</button>
            <button type="button" class="btn btn-danger btn-sm" data-action="batch-cancel" data-id="${esc(batch.id)}">取消等待中任务</button>
          </div>
        </div>
        <div class="kv">
          <dt>视频内容</dt><dd>${esc(batch.contentTitle || batch.contentId)} · ${fmtSize(batch.contentSize)}</dd>
          <dt>发布标题</dt><dd>${esc(batch.options?.title || '-')}</dd>
          <dt>可见性</dt><dd>${esc(batch.options?.visibility || 'public')} · ${batch.options?.autoPublish === false ? '仅草稿' : '自动发布'}</dd>
          <dt>进度</dt><dd>${p.success} / ${p.total} 成功 · 失败 ${p.failed} · 待处理/待核对 ${p.manual}</dd>
          <dt>创建时间</dt><dd>${fmtTime(batch.createdAt)}${batch.finishedAt ? ` · 完成 ${fmtTime(batch.finishedAt)}` : ''}</dd>
        </div>
        <div class="progress ${batch.status === 'SUCCESS' ? 'done' : p.manual ? 'warn' : ''}" style="margin-top: 14px">
          <i style="width: ${p.pct}%"></i>
        </div>
      </div>
      <div class="panel">
        <div class="panel-head">
          <h2>各账号任务</h2>
          <span class="hint">同一账号串行执行，账号间隔按设备设置</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>平台 / 账号</th>
                <th>状态</th>
                <th>进度</th>
                <th>步骤</th>
                <th>尝试</th>
                <th>更新时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              ${jobs.map(renderBatchJobRow).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
  } catch (error) {
    if (error.status === 404) {
      state.batchDetailId = null;
      state.batchDetail = null;
      return loadBatches();
    }
    throw error;
  }
}

function renderBatchJobRow(job) {
  const canRetry = ['FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED'].includes(job.status);
  const canCancel = job.status === 'PENDING';
  return `
    <tr>
      <td>
        <strong>${esc(platformLabel(job.platform))}</strong> · ${esc(job.accountLabel || job.accountTargetId || job.accountId || '-')}
        ${
          job.errorMessage
            ? `<span class="cell-sub" style="color: #fca5a5">${esc(job.errorMessage)}</span>`
            : job.message
              ? `<span class="cell-sub">${esc(job.message)}</span>`
              : ''
        }
      </td>
      <td>${badge(job.status, JOB_STATUS_LABELS)}</td>
      <td>
        <div class="progress ${job.status === 'SUCCESS' ? 'done' : job.status === 'FAILED' ? 'warn' : ''}">
          <i style="width: ${Math.max(0, Math.min(100, Number(job.progress) || 0))}%"></i>
        </div>
      </td>
      <td>${esc(job.step || '-')}</td>
      <td>${Number(job.attempt) || 0}</td>
      <td>${fmtTime(job.updatedAt || job.createdAt)}</td>
      <td>
        <div class="actions">
          <button type="button" class="btn btn-ghost btn-sm" data-action="job-detail" data-id="${esc(job.id)}">详情</button>
          ${
            canRetry
              ? `<button type="button" class="btn btn-primary btn-sm" data-action="job-retry" data-id="${esc(job.id)}" data-status="${esc(job.status)}">重试</button>`
              : ''
          }
          ${canCancel ? `<button type="button" class="btn btn-danger btn-sm" data-action="job-cancel" data-id="${esc(job.id)}">取消</button>` : ''}
        </div>
      </td>
    </tr>`;
}

async function cancelBatch(batchId) {
  if (!window.confirm('确定取消该批次中所有等待中的任务吗？执行中的任务不受影响。')) return;
  try {
    await api(`/api/batches/${encodeURIComponent(batchId)}/cancel`, { method: 'POST' });
    toast('已取消等待中的任务', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '取消失败', 'error');
  }
}

/* ================= Jobs ================= */
async function loadJobs() {
  const filter = state.jobFilter || '';
  const qs = new URLSearchParams({ limit: '100' });
  if (filter) qs.set('status', filter);
  const data = await api(`/api/jobs?${qs.toString()}`);
  state.jobs = data.jobs || [];
  const statuses = Object.keys(JOB_STATUS_LABELS);
  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>任务记录（${state.jobs.length}）</h2>
        <label class="field inline">状态筛选
          <select id="job-filter">
            <option value="">全部状态</option>
            ${statuses.map((s) => `<option value="${s}" ${filter === s ? 'selected' : ''}>${JOB_STATUS_LABELS[s]}</option>`).join('')}
          </select>
        </label>
      </div>
      ${
        state.jobs.length
          ? `<div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>平台 / 账号</th>
                    <th>视频</th>
                    <th>状态</th>
                    <th>进度 / 步骤</th>
                    <th>更新时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.jobs.map(renderJobRow).join('')}
                </tbody>
              </table>
            </div>`
          : `<div class="empty">${filter ? '该状态下没有任务' : '还没有任务记录'}</div>`
      }
    </div>`;
}

function renderJobRow(job) {
  const canRetry = ['FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED'].includes(job.status);
  const canCancel = job.status === 'PENDING';
  return `
    <tr>
      <td>
        <strong>${esc(platformLabel(job.platform))}</strong> · ${esc(job.accountLabel || job.accountTargetId || job.accountId || '-')}
        ${job.errorMessage ? `<span class="cell-sub" style="color: #fca5a5">${esc(job.errorMessage)}</span>` : ''}
      </td>
      <td>${esc(job.contentTitle || job.contentId)}</td>
      <td>${badge(job.status, JOB_STATUS_LABELS)}</td>
      <td>
        <div class="progress ${job.status === 'SUCCESS' ? 'done' : job.status === 'FAILED' ? 'warn' : ''}">
          <i style="width: ${Math.max(0, Math.min(100, Number(job.progress) || 0))}%"></i>
        </div>
        <span class="cell-sub">${esc(job.step || '-')}</span>
      </td>
      <td>${fmtTime(job.updatedAt || job.createdAt)}</td>
      <td>
        <div class="actions">
          <button type="button" class="btn btn-ghost btn-sm" data-action="job-detail" data-id="${esc(job.id)}">详情</button>
          ${
            canRetry
              ? `<button type="button" class="btn btn-primary btn-sm" data-action="job-retry" data-id="${esc(job.id)}" data-status="${esc(job.status)}">重试</button>`
              : ''
          }
          ${canCancel ? `<button type="button" class="btn btn-danger btn-sm" data-action="job-cancel" data-id="${esc(job.id)}">取消</button>` : ''}
        </div>
      </td>
    </tr>`;
}

async function fetchLocalEvidence(jobId) {
  try {
    const res = await fetch(`${state.agentBase}/local/evidence?jobId=${encodeURIComponent(jobId)}`, {
      headers: { 'x-streamx-local': '1' },
      signal: AbortSignal.timeout ? AbortSignal.timeout(2500) : undefined,
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.items) ? data.items : [];
  } catch {
    return [];
  }
}

async function openJobDetail(jobId) {
  try {
    const data = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    const job = data.job;
    const events = data.events || [];
    const evidence = data.evidence || [];
    const localEvidence = await fetchLocalEvidence(jobId);
    const evidenceTotal = localEvidence.length + evidence.length;
    const evidenceHtml = [
      ...localEvidence.map(
        (ev) =>
          `<a href="${esc(state.agentBase + ev.url)}" target="_blank" rel="noreferrer"><img src="${esc(
            state.agentBase + ev.url
          )}" alt="${esc(ev.type || 'evidence')}" loading="lazy" /></a>`
      ),
      ...evidence.map(
        (ev) =>
          `<a href="/api/evidence/${encodeURIComponent(ev.id)}" target="_blank" rel="noreferrer"><img src="/api/evidence/${encodeURIComponent(
            ev.id
          )}" alt="${esc(ev.type || 'evidence')}" loading="lazy" /></a>`
      ),
    ].join('');
    const canRetry = ['FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED'].includes(job.status);
    const canCancel = job.status === 'PENDING';
    openModal(
      `
      <h2>任务详情 ${badge(job.status, JOB_STATUS_LABELS)}</h2>
      <p class="modal-sub mono">${esc(job.id)}</p>
      <div class="kv">
        <dt>平台 / 账号</dt><dd>${esc(platformLabel(job.platform))} · ${esc(job.accountLabel || job.accountTargetId || job.accountId)}</dd>
        <dt>视频内容</dt><dd>${esc(job.contentTitle || job.contentId)}</dd>
        <dt>进度</dt><dd>${Number(job.progress) || 0}% · ${esc(job.step || '-')}</dd>
        ${job.message ? `<dt>信息</dt><dd>${esc(job.message)}</dd>` : ''}
        ${
          job.errorCode || job.errorMessage
            ? `<dt>错误</dt><dd><strong>${esc(job.errorCode || '')}</strong> ${esc(job.errorMessage || '')}</dd>`
            : ''
        }
        ${job.resultUrl ? `<dt>结果链接</dt><dd><a href="${esc(job.resultUrl)}" target="_blank" rel="noreferrer">${esc(job.resultUrl)}</a></dd>` : ''}
        <dt>尝试次数</dt><dd>${Number(job.attempt) || 0}</dd>
        <dt>创建时间</dt><dd>${fmtTime(job.createdAt)}</dd>
        <dt>更新时间</dt><dd>${fmtTime(job.updatedAt)}</dd>
      </div>
      <div style="margin-top: 18px">
        <div class="panel-head"><h3>执行日志（${events.length}）</h3></div>
        <div class="event-list">
          ${
            events.length
              ? events
                  .map(
                    (ev) =>
                      `<div class="event-row"><span class="t">${fmtTime(ev.created_at)}</span><span class="lv ${esc(
                        ev.level || ''
                      )}">${esc(ev.level || 'info')}</span><span>${esc(ev.step ? `[${ev.step}] ` : '')}${esc(
                        ev.message || ''
                      )}</span></div>`
                  )
                  .join('')
              : '<div class="hint">暂无日志</div>'
          }
        </div>
      </div>
      ${
        evidenceTotal
          ? `<div style="margin-top: 18px">
              <div class="panel-head"><h3>截图证据（${evidenceTotal}）</h3><span class="hint">截图保存在执行任务的电脑上</span></div>
              <div class="evidence-grid">${evidenceHtml}</div>
            </div>`
          : `<div style="margin-top: 18px">
              <div class="panel-head"><h3>截图证据</h3></div>
              <div class="hint">截图保存在执行任务的电脑上；当前未连接到该电脑或暂无截图。</div>
            </div>`
      }
      <div class="modal-actions">
        ${
          canRetry
            ? `<button type="button" class="btn btn-primary btn-sm" data-action="job-retry" data-id="${esc(job.id)}" data-status="${esc(
                job.status
              )}">重试任务</button>`
            : ''
        }
        ${canCancel ? `<button type="button" class="btn btn-danger btn-sm" data-action="job-cancel" data-id="${esc(job.id)}">取消任务</button>` : ''}
        <button type="button" class="btn btn-ghost btn-sm" data-close>关闭</button>
      </div>`,
      true
    );
  } catch (error) {
    toast(error.message || '加载任务详情失败', 'error');
  }
}

async function retryJob(jobId, status) {
  const body = {};
  if (status === 'NEEDS_MANUAL' || status === 'UNVERIFIED') {
    const ok = window.confirm(
      '该任务可能已提交到平台。请先到平台人工确认未发布，避免重复发布。\n\n确认已核对并重新排队执行该任务吗？'
    );
    if (!ok) return;
    body.confirm = true;
  } else if (!window.confirm('确定重新排队执行该任务吗？')) {
    return;
  }
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST', body });
    toast('任务已重新排队', 'success');
    closeModal();
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '重试失败', 'error');
  }
}

async function cancelJob(jobId) {
  if (!window.confirm('确定取消该等待中的任务吗？')) return;
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
    toast('任务已取消', 'success');
    closeModal();
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '取消失败', 'error');
  }
}

/* ================= 发布计划 ================= */
function defaultPlanForm() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  return {
    name: '',
    language: 'ja',
    mode: 'full_matrix',
    startDate: today,
    days: '',
    minPerDay: 3,
    maxPerDay: 5,
    minGapMinutes: 90,
    startTime: '09:00',
    endTime: '22:30',
    leadMinutes: 90,
    dailyDramas: 2,
    assetsPerDrama: 5,
    copiesPerContent: 2,
    autoContent: true,
    accountIds: [],
    contentIds: [],
  };
}

function accountCompatible(account, language) {
  const langs = Array.isArray(account.languages) ? account.languages : [];
  return langs.includes(language);
}

async function loadPlans() {
  const [plansRes, capRes] = await Promise.all([api('/api/plans'), api('/api/plans/capabilities')]);
  state.plans = plansRes.plans || [];
  state.planCapabilities = capRes;
  const nativePlatforms = (capRes.nativePlatforms || []).map((p) => platformLabel(p)).join('、') || '无';
  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <div>
          <h2>发布计划（${state.plans.length}）</h2>
          <span class="hint">按语言归类账号，自动生成跨平台、交叉分散的发布时间表；同账号最小间隔 90 分钟、每日 3–5 条、标题与封面微调。</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-action="plan-wizard-open">新建发布计划</button>
      </div>
      <div class="hint" style="margin-bottom: 12px">
        原生定时支持：${esc(nativePlatforms)}（可提前上传并设置平台排期，之后可关机）；其余平台按计划发布时间执行（需要电脑在线）。
        语言优先级：日语 &gt; 泰语 &gt; 阿拉伯语 &gt; 西班牙语；泰语保持现有筛选，不做配音实测要求。
      </div>
      ${
        state.plans.length
          ? `<div class="stack">${state.plans.map(renderPlanCard).join('')}</div>`
          : `<div class="empty">还没有发布计划。点击右上角「新建发布计划」按语言与账号生成排期。</div>`
      }
    </div>`;
}

function planCountChips(counts) {
  const entries = Object.entries(counts || {}).filter(([, n]) => Number(n) > 0);
  if (!entries.length) return '<span class="hint">暂无任务</span>';
  return entries
    .map(([status, n]) => `<span class="badge ${esc(status)}"><i></i>${esc(PLAN_ITEM_STATUS_LABELS[status] || status)} ${Number(n)}</span>`)
    .join(' ');
}

function renderPlanCard(plan) {
  const st = plan.stats || {};
  const modeLabel = plan.mode === 'cross' ? '交叉分发' : '全矩阵';
  return `
    <div class="item-card">
      <div>
        <div class="title">
          ${esc(plan.name)}
          <span class="lang-chip">${esc(plan.languageLabel || plan.language)}</span>
          <span class="lang-chip">${esc(modeLabel)}</span>
          ${badge(plan.status, PLAN_STATUS_LABELS)}
        </div>
        <div class="meta">
          ${esc(plan.startDate)} 起 · ${plan.days} 天 ·
          素材 ${st.contentCount ?? '-'} 条 × 账号 ${st.accountCount ?? '-'} 个 = 任务 ${st.taskCount ?? '-'} 条
          ${st.nativeTasks ? ` · 原生定时 ${st.nativeTasks} 条` : ''}
          ${st.atTimeTasks ? ` · 按点执行 ${st.atTimeTasks} 条` : ''}
          <br />${planCountChips(plan.counts)}
        </div>
      </div>
      <div class="actions">
        <button type="button" class="btn btn-primary btn-sm" data-action="plan-open" data-id="${esc(plan.id)}">查看计划</button>
        ${
          plan.status === 'ACTIVE'
            ? `<button type="button" class="btn btn-ghost btn-sm" data-action="plan-materialize" data-id="${esc(plan.id)}">立即生成任务</button>
               <button type="button" class="btn btn-danger btn-sm" data-action="plan-cancel" data-id="${esc(plan.id)}">取消计划</button>`
            : ''
        }
      </div>
    </div>`;
}

async function openPlanDetail(planId) {
  try {
    const data = await api(`/api/plans/${encodeURIComponent(planId)}`);
    const plan = data.plan;
    const items = data.items || [];
    const st = plan.stats || {};
    const perDay = (st.perDay || [])
      .map((d) => `<span class="lang-chip">${esc(d.date)} · ${d.count} 条</span>`)
      .join(' ');
    const itemRows = items
      .slice(0, 300)
      .map(
        (it) => `
        <tr>
          <td>${fmtTime(it.publishAt)}${it.nativeSchedule ? '<span class="cell-sub">原生定时</span>' : '<span class="cell-sub">按点执行</span>'}</td>
          <td>${esc(platformLabel(it.platform))} · ${esc(it.accountLabel || it.accountId)}</td>
          <td>${esc(it.contentTitle || it.contentId)}${it.title ? `<span class="cell-sub">${esc(it.title)}</span>` : ''}</td>
          <td>${badge(it.status, PLAN_ITEM_STATUS_LABELS)}${it.errorMessage ? `<span class="cell-sub" style="color:#fca5a5">${esc(it.errorMessage)}</span>` : ''}</td>
          <td>${it.jobId ? `<button type="button" class="btn btn-ghost btn-sm" data-action="job-detail" data-id="${esc(it.jobId)}">任务详情</button>` : '-'}</td>
        </tr>`
      )
      .join('');
    openModal(
      `<h2>${esc(plan.name)}</h2>
       <p class="modal-sub">
         ${esc(plan.languageLabel || plan.language)} · ${plan.mode === 'cross' ? '交叉分发' : '全矩阵'} ·
         ${esc(plan.startDate)} 起 ${plan.days} 天 · ${badge(plan.status, PLAN_STATUS_LABELS)}
       </p>
       <div class="kv" style="margin-bottom: 10px">
         <span><strong>任务总数：</strong>${st.taskCount ?? items.length}</span>
         <span><strong>素材：</strong>${st.contentCount ?? '-'}</span>
         <span><strong>账号：</strong>${st.accountCount ?? '-'}</span>
         <span><strong>最小间隔：</strong>${st.minGapMinutes ?? '-'} 分钟</span>
         <span><strong>每账号每日：</strong>${st.minPerDay ?? '-'}–${st.maxPerDay ?? '-'} 条</span>
         <span><strong>时区：</strong>${esc(st.timezone || '')}</span>
       </div>
       <div style="margin-bottom: 10px"><strong style="font-size:12px;color:var(--muted)">每日任务量：</strong> ${perDay || '-'}</div>
       <div style="margin-bottom: 10px">${planCountChips(plan.counts)}</div>
       <div class="table-wrap" style="max-height: 360px; overflow: auto">
         <table>
           <thead><tr><th>计划发布时间</th><th>账号</th><th>素材 / 标题</th><th>状态</th><th>任务</th></tr></thead>
           <tbody>${itemRows || '<tr><td colspan="5" class="hint">暂无排期项</td></tr>'}</tbody>
         </table>
       </div>
       <div class="modal-actions">
         ${plan.status === 'ACTIVE' ? `<button type="button" class="btn btn-ghost btn-sm" data-action="plan-materialize" data-id="${esc(plan.id)}">立即生成任务</button>
         <button type="button" class="btn btn-danger btn-sm" data-action="plan-cancel" data-id="${esc(plan.id)}">取消计划</button>` : ''}
         <button type="button" class="btn btn-primary btn-sm" data-close>关闭</button>
       </div>`,
      true
    );
  } catch (error) {
    toast(error.message || '加载计划详情失败', 'error');
  }
}

async function openPlanWizard() {
  try {
    const [accRes, contentRes] = await Promise.all([api('/api/accounts'), api('/api/contents')]);
    state.accounts = accRes.accounts || [];
    state.contents = contentRes.contents || [];
    if (!state.planCapabilities) state.planCapabilities = await api('/api/plans/capabilities');
  } catch (error) {
    toast(error.message || '加载账号与素材失败', 'error');
    return;
  }
  state.planForm = state.planForm || defaultPlanForm();
  state.planPreview = null;
  state.planIdem = `plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // 若从素材库跳转带 ?drama=source:base_id，优先勾选该剧相关素材
  if (state.planPrefillDrama) {
    const matched = state.contents.filter((c) => c.dramaKey === state.planPrefillDrama).map((c) => c.id);
    if (matched.length) {
      state.planForm.autoContent = false;
      state.planForm.contentIds = matched;
    }
    state.planPrefillDrama = '';
  }
  renderPlanWizard();
}

function capturePlanForm() {
  const f = state.planForm || defaultPlanForm();
  const val = (id, fallback = '') => ($(id) ? $(id).value : fallback);
  f.name = val('#plan-name', f.name).trim();
  f.language = val('#plan-language', f.language);
  f.mode = val('#plan-mode', f.mode);
  f.startDate = val('#plan-start-date', f.startDate);
  f.days = val('#plan-days', f.days);
  f.minPerDay = Number(val('#plan-min-per-day', f.minPerDay)) || f.minPerDay;
  f.maxPerDay = Number(val('#plan-max-per-day', f.maxPerDay)) || f.maxPerDay;
  f.minGapMinutes = Number(val('#plan-min-gap', f.minGapMinutes)) || f.minGapMinutes;
  f.startTime = val('#plan-start-time', f.startTime);
  f.endTime = val('#plan-end-time', f.endTime);
  f.leadMinutes = Number(val('#plan-lead', f.leadMinutes));
  f.dailyDramas = Number(val('#plan-daily-dramas', f.dailyDramas)) || f.dailyDramas;
  f.assetsPerDrama = Number(val('#plan-assets-per-drama', f.assetsPerDrama)) || f.assetsPerDrama;
  f.copiesPerContent = Number(val('#plan-copies', f.copiesPerContent)) || f.copiesPerContent;
  f.autoContent = Boolean($('#plan-auto-content')?.checked);
  f.accountIds = $$('input[name="plan-account"]:checked').map((el) => el.value);
  f.contentIds = $$('input[name="plan-content"]:checked').map((el) => el.value);
  state.planForm = f;
  return f;
}

function renderPlanWizard() {
  const f = state.planForm;
  const langOptions = LANGUAGES.map(
    (l) => `<option value="${l.code}" ${f.language === l.code ? 'selected' : ''}>${esc(l.label)}</option>`
  ).join('');
  const sortedAccounts = [...state.accounts].sort((a, b) => {
    const ka = `${PLATFORMS.indexOf(a.platform)}:${a.label || a.targetName || ''}`;
    const kb = `${PLATFORMS.indexOf(b.platform)}:${b.label || b.targetName || ''}`;
    return ka.localeCompare(kb);
  });
  const accountRows = sortedAccounts
    .map((acc) => {
      const online = acc.status === 'ONLINE' && acc.enabled;
      const compat = accountCompatible(acc, f.language);
      const disabled = !online || !compat;
      const checked = f.accountIds.includes(acc.id) && !disabled;
      const reason = !online
        ? `状态：${ACCOUNT_STATUS_LABELS[acc.status] || acc.status}${acc.enabled ? '' : '（停用）'}`
        : !compat
          ? `未标记「${LANGUAGE_LABELS[f.language] || f.language}」`
          : '可选';
      return `<label class="lang-option" style="display:flex; gap:8px; padding:4px 0; ${disabled ? 'opacity:.55' : ''}">
        <input type="checkbox" name="plan-account" value="${esc(acc.id)}" ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''} />
        <span><strong>${esc(platformLabel(acc.platform))}</strong> · ${esc(acc.label || acc.targetName || acc.id)}
          ${languagesHtml(acc.languages)} <span class="hint">${esc(reason)}</span></span>
      </label>`;
    })
    .join('');
  const contentList = state.contents
    .map((c) => {
      const checked = f.contentIds.includes(c.id);
      const lang = c.language || '';
      const promoBad = c.attributionReady === false;
      return `<label class="lang-option ${promoBad ? 'text-danger' : ''}" style="display:flex; gap:8px; padding:4px 0">
        <input type="checkbox" name="plan-content" value="${esc(c.id)}" ${checked ? 'checked' : ''} />
        <span>${esc(c.title || c.filename || c.id)}
          ${lang ? `<span class="lang-chip">${esc(LANGUAGE_LABELS[lang] || lang)}</span>` : ''}
          ${c.dramaKey ? `<span class="hint">${esc(c.dramaKey)}</span>` : ''}
          ${promoBad ? '<span class="lang-chip danger">缺推广链接</span>' : ''}
        </span>
      </label>`;
    })
    .join('');
  openModal(
    `<h2>新建发布计划</h2>
     <p class="modal-sub">选择语言与账号，系统按规则自动生成跨平台、交叉分散的排期；生成前可先预览确认任务数量与时间分布。</p>
     <div class="form-grid">
       <label class="field">计划名称
         <input type="text" id="plan-name" value="${esc(f.name)}" placeholder="例如：日语 2 部 × 5 素材 × (TK3+IG2+FB2)" maxlength="120" />
       </label>
       <label class="field">内容语言（优先级 日语 &gt; 泰语 &gt; 阿拉伯语 &gt; 西班牙语）
         <select id="plan-language">${langOptions}</select>
       </label>
       <label class="field">分发模式
         <select id="plan-mode">
           <option value="full_matrix" ${f.mode === 'full_matrix' ? 'selected' : ''}>全矩阵（每个账号都发每条素材，超过每日上限自动跨天）</option>
           <option value="cross" ${f.mode === 'cross' ? 'selected' : ''}>交叉分发（同一素材由多平台多账号错开分散发布）</option>
         </select>
       </label>
       <label class="field">开始日期
         <input type="date" id="plan-start-date" value="${esc(f.startDate)}" />
       </label>
       <label class="field">天数（留空自动计算）
         <input type="number" id="plan-days" min="1" max="31" value="${esc(f.days)}" placeholder="自动" />
       </label>
       <label class="field">每账号每日最少条数
         <input type="number" id="plan-min-per-day" min="1" max="9" value="${esc(f.minPerDay)}" />
       </label>
       <label class="field">每账号每日最多条数
         <input type="number" id="plan-max-per-day" min="1" max="12" value="${esc(f.maxPerDay)}" />
       </label>
       <label class="field">同账号最小间隔（分钟）
         <input type="number" id="plan-min-gap" min="30" max="720" value="${esc(f.minGapMinutes)}" />
       </label>
       <label class="field">每日发布时间窗口（开始）
         <input type="time" id="plan-start-time" value="${esc(f.startTime)}" />
       </label>
       <label class="field">每日发布时间窗口（结束）
         <input type="time" id="plan-end-time" value="${esc(f.endTime)}" />
       </label>
       <label class="field">原生定时提前上传（分钟）
         <input type="number" id="plan-lead" min="0" max="720" value="${esc(f.leadMinutes)}" />
       </label>
       <label class="field">每日剧数（自动选素材用）
         <input type="number" id="plan-daily-dramas" min="1" max="6" value="${esc(f.dailyDramas)}" />
       </label>
       <label class="field">每剧素材数（自动选素材用）
         <input type="number" id="plan-assets-per-drama" min="1" max="12" value="${esc(f.assetsPerDrama)}" />
       </label>
       <label class="field">每条素材发布账号数（交叉模式）
         <input type="number" id="plan-copies" min="1" max="12" value="${esc(f.copiesPerContent)}" />
       </label>
     </div>
     <div class="field" style="margin-top: 10px">
       <div class="toolbar" style="margin: 0 0 6px">
         <strong style="font-size:13px">发布账号（可复选；仅在线且已标记当前语言的账号可选）</strong>
         <button type="button" class="btn btn-ghost btn-sm" data-action="plan-pick-accounts">选中本语言在线账号</button>
       </div>
       <div style="max-height: 170px; overflow: auto; border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px">
         ${accountRows || '<div class="hint">还没有绑定账号，请先到「账号」页绑定。</div>'}
       </div>
     </div>
     <div class="field" style="margin-top: 10px">
       <div class="toolbar" style="margin: 0 0 6px">
         <label class="lang-option"><input type="checkbox" id="plan-auto-content" ${f.autoContent ? 'checked' : ''} /> 自动按语言挑选素材（每日剧数 × 每剧素材数）</label>
         <span class="hint">共 ${state.contents.length} 条素材</span>
       </div>
       <div style="max-height: 150px; overflow: auto; border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; ${f.autoContent ? 'display:none' : ''}" id="plan-content-list">
         ${contentList || '<div class="hint">还没有素材，请先上传或从素材库导入。</div>'}
       </div>
     </div>
     <div id="plan-preview" style="margin-top: 12px"></div>
     <div class="modal-actions">
       <button type="button" class="btn btn-ghost btn-sm" data-action="plan-example">示例：日语 2 部 × 5 素材 × (TK3+IG2+FB2)</button>
       <button type="button" class="btn btn-ghost btn-sm" data-close>取消</button>
       <button type="button" class="btn btn-ghost btn-sm" data-action="plan-preview">预览排期</button>
       <button type="button" class="btn btn-primary btn-sm" data-action="plan-create">生成计划</button>
     </div>`,
    true
  );
}

function planPayloadFromForm(f) {
  return {
    name: String(f.name || '').trim() || `${LANGUAGE_LABELS[f.language] || f.language}发布计划 ${f.startDate}`,
    language: f.language,
    mode: f.mode,
    startDate: f.startDate,
    days: f.days ? Number(f.days) : undefined,
    minPerDay: Number(f.minPerDay),
    maxPerDay: Number(f.maxPerDay),
    minGapMinutes: Number(f.minGapMinutes),
    startTime: f.startTime,
    endTime: f.endTime,
    leadMinutes: Number.isFinite(Number(f.leadMinutes)) ? Number(f.leadMinutes) : 90,
    dailyDramas: Number(f.dailyDramas),
    assetsPerDrama: Number(f.assetsPerDrama),
    copiesPerContent: Number(f.copiesPerContent),
    timezone: 'Asia/Shanghai',
    accountIds: f.accountIds || [],
    contentIds: f.autoContent ? [] : f.contentIds || [],
    autoSelect: Boolean(f.autoContent),
    allowMissingPromo: false,
  };
}

function renderPlanPreviewHtml(preview) {
  const s = preview.summary || {};
  const items = preview.items || [];
  const perAcc = s.perAccountDay || {};
  const accSummary = Object.entries(perAcc)
    .map(([accId, days]) => {
      const acc = state.accounts.find((a) => a.id === accId);
      const counts = Object.values(days || {});
      const min = Math.min(...counts);
      const max = Math.max(...counts);
      return `${esc(acc ? acc.label || acc.targetName : accId)}：每日 ${min === max ? min : `${min}–${max}`} 条`;
    })
    .join('；');
  const sampleRows = items
    .slice(0, 60)
    .map(
      (it) => `<tr>
        <td>${fmtTime(it.publishAt)}</td>
        <td>${esc(platformLabel(it.platform))} · ${esc(it.accountLabel)}</td>
        <td>${esc(it.contentTitle)}${it.title && it.title !== it.contentTitle ? `<span class="cell-sub">${esc(it.title)}</span>` : ''}</td>
        <td>${it.nativeSchedule ? '<span class="lang-chip">原生定时</span>' : '<span class="lang-chip">按点执行</span>'}</td>
      </tr>`
    )
    .join('');
  return `
    <div class="panel" style="padding: 12px 14px; margin-bottom: 8px">
      <div class="kv" style="margin-bottom: 8px">
        <span><strong>任务总数：</strong>${s.taskCount ?? items.length}</span>
        <span><strong>素材：</strong>${s.contentCount ?? '-'}</span>
        <span><strong>账号：</strong>${s.accountCount ?? '-'}</span>
        <span><strong>天数：</strong>${s.days ?? '-'}（${esc(s.startDate || '')} → ${esc(s.endDate || '')}）</span>
        <span><strong>原生定时：</strong>${s.nativeTasks ?? 0}</span>
        <span><strong>按点执行：</strong>${s.atTimeTasks ?? 0}</span>
      </div>
      <div class="hint" style="margin-bottom: 6px">每日分布：${(s.perDay || []).map((d) => `${esc(d.date)} · ${d.count} 条`).join('；')}</div>
      <div class="hint" style="margin-bottom: 6px">各账号每日：${esc(accSummary || '-')}</div>
      ${(preview.warnings || []).length ? `<div class="hint" style="color: var(--warning, #f59e0b)">提示：${esc(preview.warnings.join('；'))}</div>` : ''}
    </div>
    <div class="table-wrap" style="max-height: 220px; overflow: auto">
      <table>
        <thead><tr><th>计划发布时间</th><th>账号</th><th>素材 / 标题</th><th>发布模式</th></tr></thead>
        <tbody>${sampleRows}</tbody>
      </table>
    </div>
    <div class="hint" style="margin-top: 4px">仅展示前 ${Math.min(60, items.length)} 条，共 ${s.taskCount ?? items.length} 条任务。</div>`;
}

async function previewPlan() {
  const f = capturePlanForm();
  const payload = planPayloadFromForm(f);
  const host = $('#plan-preview');
  if (host) host.innerHTML = '<div class="hint">正在计算排期…</div>';
  try {
    const data = await api('/api/plans/preview', { method: 'POST', body: payload });
    state.planPreview = { payload, preview: data.preview };
    if (host) host.innerHTML = renderPlanPreviewHtml(data.preview);
  } catch (error) {
    state.planPreview = null;
    if (host) host.innerHTML = `<div class="hint" style="color: #fca5a5">预检未通过：${esc(error.message || '未知错误')}</div>`;
    toast(error.message || '预览失败', 'error');
  }
}

async function createPlanFromWizard() {
  const f = capturePlanForm();
  const payload = planPayloadFromForm(f);
  const host = $('#plan-preview');
  try {
    if (!state.planPreview || JSON.stringify(state.planPreview.payload) !== JSON.stringify(payload)) {
      if (host) host.innerHTML = '<div class="hint">正在生成计划…</div>';
    } else if (host) {
      host.insertAdjacentHTML('afterbegin', '<div class="hint">正在生成计划…</div>');
    }
    const data = await api('/api/plans', {
      method: 'POST',
      body: { ...payload, idempotencyKey: state.planIdem || `plan-${Date.now()}` },
    });
    closeModal();
    state.planPreview = null;
    state.planForm = null;
    if (state.tab !== 'plans') switchTab('plans');
    else refreshCurrent();
    toast(data.duplicate ? '计划已存在（幂等返回）' : `计划已生成：共 ${data.plan?.stats?.taskCount ?? data.items?.length ?? 0} 条任务`, 'success');
  } catch (error) {
    if (host) host.innerHTML = `<div class="hint" style="color: #fca5a5">生成失败：${esc(error.message || '未知错误')}</div>`;
    toast(error.message || '生成计划失败', 'error');
  }
}

function fillPlanExample() {
  const f = capturePlanForm();
  f.language = 'ja';
  f.mode = 'full_matrix';
  f.name = '日语 2 部 × 5 素材 × (TK3+IG2+FB2)';
  f.days = '';
  f.minPerDay = 3;
  f.maxPerDay = 5;
  f.minGapMinutes = 90;
  f.startTime = '09:00';
  f.endTime = '22:30';
  f.leadMinutes = 90;
  f.dailyDramas = 2;
  f.assetsPerDrama = 5;
  f.copiesPerContent = 2;
  f.autoContent = true;
  const targetPlatforms = ['tiktok', 'instagram', 'facebook'];
  f.accountIds = state.accounts
    .filter(
      (a) =>
        a.status === 'ONLINE' &&
        a.enabled &&
        accountCompatible(a, 'ja') &&
        targetPlatforms.includes(a.platform)
    )
    .map((a) => a.id);
  state.planForm = f;
  state.planPreview = null;
  renderPlanWizard();
  if (!f.accountIds.length) {
    toast('已填入示例参数；当前没有在线且标记「日语」的账号，请先在账号页登录并勾选语言', 'error');
  } else {
    toast('已填入示例参数，请点击「预览排期」查看任务数量');
  }
}

async function materializePlan(planId) {
  try {
    const data = await api(`/api/plans/${encodeURIComponent(planId)}/materialize`, { method: 'POST' });
    toast(`已生成 ${data.materialized || 0} 条任务（需账号在线）`, 'success');
    closeModal();
    if (state.tab === 'plans') refreshCurrent();
  } catch (error) {
    toast(error.message || '生成任务失败', 'error');
  }
}

async function cancelPlan(planId) {
  if (!window.confirm('确定取消该发布计划吗？计划中尚未执行的排期项与等待任务会一并取消。')) return;
  try {
    await api(`/api/plans/${encodeURIComponent(planId)}/cancel`, { method: 'POST' });
    closeModal();
    toast('计划已取消', 'success');
    if (state.tab === 'plans') refreshCurrent();
  } catch (error) {
    toast(error.message || '取消计划失败', 'error');
  }
}

/* ================= Bind / Account / Device / Content actions ================= */
async function createBind() {
  if (state.bindCreating) return;
  const deviceId = $('#bind-device')?.value || state.accountsUi.deviceId || '';
  const platform = $('#bind-platform')?.value || state.accountsUi.platform || '';
  const label = ($('#bind-label')?.value || '').trim();
  if (!deviceId) {
    toast('请先在「设备」页配对设备', 'error');
    return;
  }
  if (!platform) {
    toast('请选择要绑定的平台', 'error');
    return;
  }
  state.bindCreating = true;
  state.accountsUi.platform = platform;
  state.accountsFingerprint = '';
  refreshCurrent();
  try {
    const res = await api('/api/accounts/bind', { method: 'POST', body: { deviceId, platform, kind: 'BIND', label } });
    state.accountsUi.label = '';
    toast(`已创建 ${platformLabel(res?.bindSession?.platform || platform)} 绑定会话，请在弹出的浏览器窗口完成登录`, 'success');
  } catch (error) {
    toast(error.message || '创建绑定会话失败', 'error');
  } finally {
    state.bindCreating = false;
    state.accountsFingerprint = '';
    refreshCurrent();
  }
}

async function confirmBind(sessionId) {
  const session = state.bindSessions.find((b) => b.id === sessionId);
  const select = $(`#bind-target-${sessionId}`);
  let targetId = '';
  let targetName = '';
  let targetType = '';
  if (select) {
    targetId = select.value || '';
    targetName = select.selectedOptions?.[0]?.dataset?.name || '';
    targetType = select.selectedOptions?.[0]?.dataset?.type || '';
  }
  const sessionTargets = Array.isArray(session?.targets) ? session.targets : [];
  const matchedTarget = sessionTargets.find(
    (t) => String(t?.id || '') === targetId && (targetId || String(t?.name || '') === targetName)
  );
  if (!targetId && !targetName) {
    targetId = session?.detectedId || sessionTargets[0]?.id || '';
    targetName = session?.detectedName || sessionTargets[0]?.name || '';
  }
  if (!targetType) targetType = matchedTarget?.type || sessionTargets[0]?.type || '';
  // 公共主页必须有唯一 ID；任何身份 ID 都不允许是显示名/带空格文本
  if (String(targetType).toLowerCase() === 'page' && !targetId) {
    toast('公共主页缺少唯一 ID，请重新检测账号后选择带唯一 ID 的公共主页', 'error');
    return;
  }
  if (targetId && !/^(profile\.php\?id=\d+|\d+|[A-Za-z0-9._-]{2,80})$/.test(targetId)) {
    toast('目标身份 ID 不合法，请重新检测账号后再选择', 'error');
    return;
  }
  const label = ($(`#bind-confirm-label-${sessionId}`)?.value || '').trim();
  const languages = $$(`input[name="bind-lang-${sessionId}"]:checked`).map((el) => el.value);
  try {
    await api(`/api/bind-sessions/${encodeURIComponent(sessionId)}/confirm`, {
      method: 'POST',
      body: { targetId, targetName, targetType, label, languages },
    });
    delete state.accountsUi.confirmLabel[sessionId];
    delete state.accountsUi.confirmLangs[sessionId];
    delete state.accountsUi.confirmTarget[sessionId];
    state.accountsFingerprint = '';
    toast('账号已确认绑定并上线', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '确认绑定失败', 'error');
  }
}

async function cancelBind(sessionId) {
  if (!window.confirm('确定取消该绑定 / 重登会话吗？')) return;
  try {
    await api(`/api/bind-sessions/${encodeURIComponent(sessionId)}/cancel`, { method: 'POST' });
    delete state.accountsUi.confirmLabel[sessionId];
    delete state.accountsUi.confirmLangs[sessionId];
    delete state.accountsUi.confirmTarget[sessionId];
    state.accountsFingerprint = '';
    toast('会话已取消', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '取消失败', 'error');
  }
}

async function saveDeviceSettings(deviceId) {
  const name = ($('#dev-name')?.value || '').trim();
  const maxConcurrent = Number($('#dev-max-concurrent')?.value) || 2;
  const intervalMin = Number($('#dev-interval-min')?.value) || 60;
  const intervalMax = Number($('#dev-interval-max')?.value) || 180;
  try {
    await api(`/api/devices/${encodeURIComponent(deviceId)}`, {
      method: 'PATCH',
      body: { name, settings: { maxConcurrent, intervalMin, intervalMax } },
    });
    closeModal();
    toast('设备参数已保存', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '保存设备参数失败', 'error');
  }
}

async function deleteDevice(deviceId) {
  const device = state.devices.find((d) => d.id === deviceId);
  if (!window.confirm(`确定移除设备「${device?.name || deviceId}」吗？该设备上的账号绑定也会一并删除。`)) return;
  try {
    await api(`/api/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
    toast('设备已移除', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '移除设备失败', 'error');
  }
}

async function checkAccount(accountId) {
  try {
    await api(`/api/accounts/${encodeURIComponent(accountId)}/check`, { method: 'POST' });
    toast('已下发账号检测任务，稍后查看状态', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '发起检测失败', 'error');
  }
}

async function reloginAccount(accountId) {
  try {
    await api(`/api/accounts/${encodeURIComponent(accountId)}/relogin`, { method: 'POST' });
    toast('已创建重新登录会话，请在弹出的浏览器窗口重新登录', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '创建重新登录会话失败', 'error');
  }
}

async function saveAccountEdit(accountId) {
  const label = ($('#acc-edit-label')?.value || '').trim();
  const targetType = $('#acc-edit-target-type')?.value || '';
  const targetId = ($('#acc-edit-target-id')?.value || '').trim();
  const targetName = ($('#acc-edit-target-name')?.value || '').trim();
  const languages = $$('input[name="acc-edit-lang"]:checked').map((el) => el.value);
  try {
    await api(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      body: { label, targetType, targetId, targetName, languages },
    });
    closeModal();
    toast('账号已更新', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '更新账号失败', 'error');
  }
}

async function toggleAccount(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;
  try {
    await api(`/api/accounts/${encodeURIComponent(accountId)}`, { method: 'PATCH', body: { enabled: !acc.enabled } });
    toast(acc.enabled ? '账号已停用' : '账号已启用', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '操作失败', 'error');
  }
}

async function deleteAccount(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!window.confirm(`确定删除账号「${acc?.label || acc?.targetName || accountId}」吗？`)) return;
  try {
    await api(`/api/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
    toast('账号已删除', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '删除账号失败', 'error');
  }
}

/* ================= 发布台账 ================= */
async function loadRecords() {
  const data = await api('/api/publish-records?limit=150');
  state.records = data.records || [];
  const rows = state.records;
  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>发布台账（最近 ${rows.length} 条）</h2>
        <span class="hint">保留发布时的文案快照（恰好两条链接）、封面与结果链接；本地视频清理后仍可查看</span>
      </div>
      ${
        rows.length
          ? `<div class="stack">${rows.map(renderRecordCard).join('')}</div>`
          : `<div class="empty">暂无发布记录。完成一次发布任务后，这里会保存发布文案、两条链接、封面与结果链接。</div>`
      }
    </div>`;
}

function renderRecordCard(r) {
  const cover = localCoverUrl(r.coverKey || r.contentId);
  const links = [];
  if (r.promoGoUrl) links.push(`<a href="${esc(r.promoGoUrl)}" target="_blank" rel="noreferrer">${esc(r.promoGoUrl)}</a>`);
  if (r.promoLandingUrl) links.push(`<a href="${esc(r.promoLandingUrl)}" target="_blank" rel="noreferrer">${esc(r.promoLandingUrl)}</a>`);
  return `<div class="item-card">
    <div style="display:flex;gap:12px;align-items:flex-start;width:100%">
      <img src="${esc(cover)}" alt="封面" style="width:64px;height:86px;object-fit:cover;border-radius:8px;background:rgba(148,163,184,.2);flex:0 0 auto" onerror="this.style.display='none'" />
      <div style="min-width:0;flex:1">
        <div class="title">
          ${esc(r.title || r.contentId || '未命名内容')}
          ${badge(r.status, { SUCCESS: '成功', FAILED: '失败', NEEDS_MANUAL: '需人工', NEEDS_LOGIN: '需登录', UNVERIFIED: '待确认' })}
          <span class="badge">${esc(platformLabel(r.platform))}</span>
          ${r.language ? `<span class="lang-chip">${esc(LANGUAGE_LABELS[r.language] || r.language)}</span>` : ''}
        </div>
        <div class="meta">
          账号：${esc(r.accountLabel || r.accountId || '-')} · 完成时间：${fmtTime(r.finishedAt)}
          ${r.resultUrl ? ` · <a href="${esc(r.resultUrl)}" target="_blank" rel="noreferrer">查看发布结果</a>` : ''}
          ${r.errorMessage ? ` · <span style="color:#ef4444">${esc(r.errorCode || '')} ${esc(r.errorMessage)}</span>` : ''}
        </div>
        ${r.copyText ? `<pre style="white-space:pre-wrap;word-break:break-word;background:rgba(15,23,42,.35);border-radius:8px;padding:8px 10px;margin:8px 0;font-size:12px;line-height:1.55">${esc(r.copyText)}</pre>` : ''}
        ${links.length ? `<div class="meta">链接（${links.length} 条）：${links.map((x, i) => `${i + 1}. ${x}`).join(' &nbsp; ')}</div>` : ''}
      </div>
    </div>
  </div>`;
}

/* ================= Action dispatch ================= */
async function handleAction(action, el) {
  const id = el.dataset.id || '';
  const status = el.dataset.status || '';
  switch (action) {
    case 'goto-batches':
      switchTab('batches');
      break;
    case 'goto-records':
      switchTab('records');
      break;
    case 'storage-cleanup':
      await handleStorageCleanup();
      break;
    case 'storage-selfcheck':
      await handleStorageSelfCheck();
      break;
    case 'rolling-plan':
      await handleRollingPlan();
      break;
    case 'rolling-prepare-day':
      await handleRollingPrepareDay(el.dataset.date || '');
      break;
    case 'rolling-reset':
      await handleRollingReset();
      break;
    case 'batch-pick-new':
      await openBatchModal();
      break;
    case 'batch-new':
      await openBatchModal(id);
      break;
    case 'batch-submit':
      await submitBatch();
      break;
    case 'batch-open':
      state.batchDetailId = id;
      switchTab('batches');
      break;
    case 'batch-back':
      state.batchDetailId = null;
      state.batchDetail = null;
      await loadBatches();
      break;
    case 'batch-cancel':
      await cancelBatch(id);
      break;
    case 'bind-create':
      await createBind();
      break;
    case 'bind-confirm':
      await confirmBind(id);
      break;
    case 'bind-cancel':
      await cancelBind(id);
      break;
    case 'pair-code':
      await openPairingModal();
      break;
    case 'copy-pair-code': {
      const code = state.pairCode || '';
      const ok = await copyText(code);
      if (ok) {
        toast('已复制到剪贴板，可直接粘贴到本机助手页面', 'success');
        el.textContent = '已复制 ✓';
        el.disabled = true;
        setTimeout(() => {
          if (el.isConnected) {
            el.disabled = false;
            el.textContent = '复制配对码';
          }
        }, 2000);
      } else {
        const codeEl = document.getElementById('pair-code-value');
        if (codeEl) {
          const range = document.createRange();
          range.selectNodeContents(codeEl);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
        }
        toast('浏览器未允许自动复制，已选中配对码，请按 Ctrl+C 手动复制', 'error');
      }
      break;
    }
    case 'device-settings':
      openDeviceSettingsModal(id);
      break;
    case 'device-settings-save':
      await saveDeviceSettings(id);
      break;
    case 'device-delete':
      await deleteDevice(id);
      break;
    case 'account-check':
      await checkAccount(id);
      break;
    case 'account-relogin':
      await reloginAccount(id);
      break;
    case 'account-edit':
      openAccountEditModal(id);
      break;
    case 'account-edit-save':
      await saveAccountEdit(id);
      break;
    case 'account-toggle':
      await toggleAccount(id);
      break;
    case 'account-delete':
      await deleteAccount(id);
      break;
    case 'upload-content':
      uploadContent();
      break;
    case 'content-delete':
      await deleteContent(id);
      break;
    case 'apex-open':
      await openApexImportModal();
      break;
    case 'apex-import':
      await importSelectedApex();
      break;
    case 'plan-wizard-open':
      await openPlanWizard();
      break;
    case 'plan-new': {
      const content = state.contents.find((c) => c.id === id);
      state.planForm = {
        ...defaultPlanForm(),
        language: content?.language && LANGUAGE_LABELS[content.language] ? content.language : 'ja',
        autoContent: false,
        contentIds: content ? [content.id] : [],
      };
      await openPlanWizard();
      break;
    }
    case 'plan-example':
      fillPlanExample();
      break;
    case 'plan-pick-accounts': {
      const f = capturePlanForm();
      f.accountIds = state.accounts
        .filter((a) => a.status === 'ONLINE' && a.enabled && accountCompatible(a, f.language))
        .map((a) => a.id);
      state.planForm = f;
      renderPlanWizard();
      break;
    }
    case 'plan-preview':
      await previewPlan();
      break;
    case 'plan-create':
      await createPlanFromWizard();
      break;
    case 'plan-open':
      await openPlanDetail(id);
      break;
    case 'plan-materialize':
      await materializePlan(id);
      break;
    case 'plan-cancel':
      await cancelPlan(id);
      break;
    case 'job-detail':
      await openJobDetail(id);
      break;
    case 'job-retry':
      await retryJob(id, status);
      break;
    case 'job-cancel':
      await cancelJob(id);
      break;
    default:
      break;
  }
}

document.addEventListener('click', async (event) => {
  if (!(event.target instanceof Element)) return;
  const el = event.target.closest('[data-action]');
  if (!el || el.disabled) return;
  event.preventDefault();
  try {
    await handleAction(el.dataset.action || '', el);
  } catch (error) {
    if (error.status !== 401) toast(error.message || '操作失败', 'error');
  }
});

contentEl.addEventListener('change', (event) => {
  const target = event.target;
  if (target instanceof HTMLElement && target.id === 'job-filter') {
    state.jobFilter = target.value;
    loadJobs().catch((error) => toast(error.message || '加载失败', 'error'));
  }
});

async function init() {
  await checkAuth();
  if (state.me) updateBadges();
}

init();
