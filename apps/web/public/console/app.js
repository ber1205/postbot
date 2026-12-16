/**
 * StreamX 控制台 SPA
 * 原生 ES 模块，无构建步骤；与云端 /api/* 及本机 Agent http://127.0.0.1:17892 交互。
 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const contentEl = $('#content');
const modalHost = $('#modal-host');
const toastHost = $('#toast-host');

const PLATFORMS = ['youtube', 'x', 'tiktok', 'instagram', 'facebook'];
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
  PENDING: '等待 Agent',
  OPENING: '正在打开环境',
  WAITING_LOGIN: '等待登录',
  DETECTED: '已检测到身份',
  CONFIRMED: '已确认',
  CANCELLED: '已取消',
  EXPIRED: '已过期',
  FAILED: '失败',
};
const TAB_META = {
  overview: ['总览', '账号、设备与任务状态一览'],
  devices: ['设备', '管理本地 Agent 设备、配对码与并发参数'],
  accounts: ['账号', '绑定与维护各平台账号，绑定与发布分离'],
  contents: ['视频内容', '上传到本机 Agent，视频默认不经过云端'],
  batches: ['发布任务', '一条视频勾选多个账号，按账号查看进度'],
  jobs: ['任务记录', '查看全部任务、日志与截图证据'],
};

const state = {
  me: null,
  tab: 'overview',
  agentBase: localStorage.getItem('streamx_agent_base') || 'http://127.0.0.1:17892',
  overview: null,
  devices: [],
  accounts: [],
  contents: [],
  batches: [],
  jobs: [],
  bindSessions: [],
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
      const err = new Error(data?.message || `本地 Agent 返回 ${res.status}`);
      err.code = data?.code || `HTTP_${res.status}`;
      throw err;
    }
    return data;
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('连接本地 Agent 超时，请确认 Agent 正在运行');
    if (error instanceof TypeError) throw new Error('无法连接本地 Agent，请确认已启动 127.0.0.1:17892');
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

/* ---------- Auth ---------- */
async function checkAuth() {
  try {
    const data = await api('/api/auth/me');
    state.me = data.user;
    showApp();
  } catch {
    showLogin();
  }
}

function showLogin() {
  closeWS();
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
  connectWS();
  refreshCurrent();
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
  if (!state.me) return;
  try {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/ws`);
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
  }, 6000);
}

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
  refreshCurrent();
}

$('#refresh-btn').addEventListener('click', () => refreshCurrent());

async function refreshCurrent(silent = false) {
  try {
    if (state.tab === 'overview') await loadOverview();
    else if (state.tab === 'devices') await loadDevices();
    else if (state.tab === 'accounts') await loadAccounts();
    else if (state.tab === 'contents') await loadContents();
    else if (state.tab === 'batches') await loadBatches();
    else if (state.tab === 'jobs') await loadJobs();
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
  const [ovRes, bsRes, batchRes] = await Promise.all([
    api('/api/overview'),
    api('/api/bind-sessions'),
    api('/api/batches?limit=8'),
  ]);
  state.overview = ovRes.overview;
  state.bindSessions = bsRes.bindSessions || [];
  state.batches = batchRes.batches || [];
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

    ${
      activeBinds.length
        ? `<div class="panel">
            <div class="panel-head"><h2>进行中的绑定 / 重登会话</h2><span class="hint">扩展检测到登录身份后请确认绑定</span></div>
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
          : `<div class="empty">还没有发布任务。先在「设备」页配对本地 Agent，再在「账号」页绑定账号。</div>`
      }
    </div>

    <div class="panel">
      <div class="panel-head"><h2>快速开始</h2></div>
      <div class="kv">
        <dt>第 1 步</dt><dd>启动本地 Agent，在「设备」页生成一次性配对码并输入到 Agent 页面。</dd>
        <dt>第 2 步</dt><dd>在「账号」页选择设备与平台新增绑定，登录后确认身份。</dd>
        <dt>第 3 步</dt><dd>在「视频内容」页上传视频到本机 Agent（视频不经过云端）。</dd>
        <dt>第 4 步</dt><dd>勾选若干平台若干账号创建发布批次，在此查看每个账号的进度与结果。</dd>
      </div>
    </div>`;
}

/* ================= Devices ================= */
async function loadDevices() {
  const data = await api('/api/devices');
  state.devices = data.devices || [];
  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>本地 Agent 设备</h2>
        <div class="actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="pair-code">生成配对码</button>
        </div>
      </div>
      ${
        state.devices.length
          ? `<div class="stack">${state.devices.map(renderDeviceCard).join('')}</div>`
          : `<div class="empty">还没有配对设备。点击「生成配对码」，在本地 Agent 页面（http://127.0.0.1:17892/）输入配对码完成配对。</div>`
      }
    </div>

    <div class="panel">
      <div class="panel-head"><h2>配对与运行说明</h2></div>
      <div class="kv">
        <dt>本地地址</dt><dd><span class="mono">http://127.0.0.1:17892/</span>（仅本机可访问）</dd>
        <dt>配对流程</dt><dd>控制台生成 8 位一次性配对码 → 在 Agent 本地页面输入配对码 → Agent 保存设备令牌并开始心跳与任务长轮询。</dd>
        <dt>并发参数</dt><dd>默认每设备 2 个并发环境、单账号串行、账号间隔 60–180 秒；可按设备调整（并发 1–4，间隔 30–600 秒）。</dd>
        <dt>运行环境</dt><dd>Agent 首次启动会自动下载固定版本 Chrome for Testing 与扩展；每个账号使用独立的 Chrome user-data-dir。</dd>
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
          Agent ${esc(device.agentVersion || '-')} · 扩展 ${esc(device.extensionVersion || '-')}
          <br />
          最近心跳 ${fmtTime(device.lastSeenAt)} ${info.hostname ? `· 主机 ${esc(info.hostname)}` : ''}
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
      <p class="modal-sub">请在 10 分钟内把配对码输入到本地 Agent 页面（<span class="mono">http://127.0.0.1:17892/</span>），配对码仅可使用一次。</p>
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
    <p class="modal-sub">${esc(device.name)} · 参数会随下一次心跳/长轮询下发给 Agent。</p>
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
async function loadAccounts() {
  const [accRes, devRes, bsRes] = await Promise.all([
    api('/api/accounts'),
    api('/api/devices'),
    api('/api/bind-sessions'),
  ]);
  state.accounts = accRes.accounts || [];
  state.devices = devRes.devices || [];
  state.bindSessions = bsRes.bindSessions || [];
  const activeBinds = state.bindSessions.filter((b) =>
    ['PENDING', 'OPENING', 'WAITING_LOGIN', 'DETECTED'].includes(b.status)
  );
  const recentDone = state.bindSessions.filter((b) => !activeBinds.includes(b)).slice(0, 5);

  contentEl.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <h2>新增账号绑定</h2>
        <span class="hint">绑定与发布分离；Agent 会为每个账号创建独立 Chrome 环境</span>
      </div>
      <div class="toolbar">
        <label class="field inline">目标设备
          <select id="bind-device">
            ${state.devices.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}${d.online ? '' : '（离线）'}</option>`).join('')}
          </select>
        </label>
        <label class="field inline">平台
          <select id="bind-platform">
            ${PLATFORMS.map((p) => `<option value="${p}">${platformLabel(p)}</option>`).join('')}
          </select>
        </label>
        <label class="field grow">备注名称（可选）
          <input type="text" id="bind-label" placeholder="例如：主频道 / 日常号" maxlength="60" />
        </label>
        <button type="button" class="btn btn-primary" data-action="bind-create" ${state.devices.length ? '' : 'disabled'}>开始绑定</button>
      </div>
      ${state.devices.length ? '' : '<div class="empty" style="margin-top: 12px">请先在「设备」页完成设备配对。</div>'}
    </div>

    ${
      activeBinds.length
        ? `<div class="panel">
            <div class="panel-head"><h2>进行中的绑定 / 重登会话</h2><span class="hint">检测到身份后点击确认绑定</span></div>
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
          : `<div class="empty">还没有绑定账号。选择设备与平台后点击「开始绑定」，在打开的 Chrome 窗口中登录即可。</div>`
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

function renderBindSessionCard(session) {
  const active = ['PENDING', 'OPENING', 'WAITING_LOGIN', 'DETECTED'].includes(session.status);
  const targets = Array.isArray(session.targets) ? session.targets : [];
  const canConfirm = session.status === 'DETECTED';
  const targetOptions = targets
    .filter((t) => t && (t.id || t.name))
    .map(
      (t) =>
        `<option value="${esc(t.id || '')}" data-name="${esc(t.name || '')}" data-type="${esc(
          String(t.type || '').toLowerCase()
        )}">${esc(t.name || t.id || '未命名')}${t.id && t.name ? `（${esc(t.id)}）` : ''} · ${esc(
          targetTypeLabel(t.type)
        )}</option>`
    )
    .join('');
  return `
    <div class="item-card">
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
          ${session.status === 'PENDING' ? '<br />等待本地 Agent 领取并打开登录页…' : ''}
          ${session.status === 'OPENING' || session.status === 'WAITING_LOGIN' ? '<br />请在本地 Chrome 窗口完成登录，扩展会自动检测身份。' : ''}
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
                  <input type="text" id="bind-confirm-label-${esc(session.id)}" value="${esc(
                    session.label || session.detectedName || ''
                  )}" maxlength="60" />
                </label>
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
        <h2>上传视频到本地 Agent</h2>
        <span class="agent-state ${agentOk ? 'ok' : ''}">
          <i></i>
          ${agentOk ? `本机 Agent 已连接${health.agentVersion ? ` · v${esc(health.agentVersion)}` : ''}${health.paired ? ' · 已配对' : ' · 未配对'}` : '未检测到本机 Agent（127.0.0.1:17892）'}
        </span>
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
          <button type="button" class="btn btn-primary" data-action="upload-content" id="upload-btn" ${agentOk ? '' : 'disabled'}>上传到本地 Agent</button>
          <a class="btn btn-ghost" href="${esc(state.agentBase)}/" target="_blank" rel="noreferrer">打开本地 Agent 页面</a>
          <span class="hint">视频只发送到 127.0.0.1，不会经过云端；单文件上限 1GB</span>
        </div>
        <div class="file-progress"><i id="upload-progress"></i></div>
        <div class="hint" id="upload-status">${agentOk ? '等待选择视频文件' : '请先启动本地 Agent：运行 start.bat 后刷新本页'}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2>视频内容（${state.contents.length}）</h2>
        <span class="hint">元数据在云端，视频文件保存在所属设备的本地 Agent</span>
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
                    <th>云端中转</th>
                    <th>上传时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.contents.map(renderContentRow).join('')}
                </tbody>
              </table>
            </div>`
          : `<div class="empty">还没有视频内容。启动本地 Agent 后在上方选择视频文件上传，或直接打开本地 Agent 页面上传。</div>`
      }
    </div>`;
}

function renderContentRow(content) {
  const relay = content.relayStatus || 'NONE';
  const relayText =
    relay === 'READY'
      ? `就绪（${content.relayChunks || 0} 片）`
      : relay === 'UPLOADING'
        ? '上传中'
        : relay === 'DELETED'
          ? '已清理'
          : relay === 'FAILED'
            ? '失败'
            : '未上传';
  return `
    <tr>
      <td>
        <strong>${esc(content.title || content.filename || '未命名视频')}</strong>
        ${content.description ? `<span class="cell-sub">${esc(content.description.slice(0, 80))}</span>` : ''}
      </td>
      <td>${fmtSize(content.size)}</td>
      <td>${esc(content.deviceName || content.deviceId)}</td>
      <td>${esc(relayText)}${relay === 'READY' ? '<span class="cell-sub">仅跨设备发布需要</span>' : ''}</td>
      <td>${fmtTime(content.createdAt)}</td>
      <td>
        <div class="actions">
          <button type="button" class="btn btn-primary btn-sm" data-action="batch-new" data-id="${esc(content.id)}">发布</button>
          ${
            relay === 'READY' || relay === 'UPLOADING'
              ? `<button type="button" class="btn btn-ghost btn-sm" data-action="content-relay-cleanup" data-id="${esc(content.id)}">清理中转</button>`
              : `<button type="button" class="btn btn-ghost btn-sm" data-action="content-relay" data-id="${esc(content.id)}">上传云端中转</button>`
          }
          <button type="button" class="btn btn-danger btn-sm" data-action="content-delete" data-id="${esc(content.id)}">删除</button>
        </div>
      </td>
    </tr>`;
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
  statusEl.textContent = '正在上传到本地 Agent…';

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
      statusEl.textContent = '上传完成，已登记到云端';
      toast('视频已上传到本地 Agent 并登记到云端', 'success');
      setTimeout(() => loadContents().catch(() => undefined), 400);
    } else {
      btn.disabled = false;
      statusEl.textContent = data?.message || `上传失败（${xhr.status}）`;
      toast(data?.message || `上传失败（${xhr.status}）`, 'error');
    }
  };
  xhr.onerror = () => {
    btn.disabled = false;
    statusEl.textContent = '无法连接本地 Agent，请确认 Agent 正在运行';
    toast('无法连接本地 Agent', 'error');
  };
  xhr.send(file);
}

async function relayContent(contentId, cleanup = false) {
  try {
    const data = await agentFetch(
      `/local/contents/${encodeURIComponent(contentId)}/${cleanup ? 'relay/cleanup' : 'relay'}`,
      { method: 'POST' },
      10000
    );
    toast(cleanup ? '云端中转已清理' : '已开始上传云端中转', 'success');
    if (data?.message) toast(data.message);
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || (cleanup ? '清理中转失败' : '上传云端中转失败'), 'error');
  }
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
  const relayReady = content?.relayStatus === 'READY';
  const sorted = [...state.accounts].sort((a, b) => {
    const ka = `${a.platform}:${a.label || a.targetName || ''}`;
    const kb = `${b.platform}:${b.label || b.targetName || ''}`;
    return ka.localeCompare(kb);
  });
  const picks = sorted
    .map((acc) => {
      const crossDevice = content && acc.deviceId !== content.deviceId;
      const blockedCross = crossDevice && !relayReady;
      const online = acc.status === 'ONLINE' && acc.enabled;
      const disabled = !online || blockedCross;
      const reason = !online
        ? `状态：${ACCOUNT_STATUS_LABELS[acc.status] || acc.status}${acc.enabled ? '' : '（已停用）'}`
        : blockedCross
          ? '跨设备，需先上传云端中转'
          : crossDevice
            ? '跨设备（走云端中转）'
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
    <p class="modal-sub">一条视频勾选若干平台若干账号，云端按账号拆分任务；同一账号串行、账号间默认间隔 60–180 秒。</p>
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
          <span class="hint">仅在线账号可选${
            content && content.relayStatus !== 'READY' ? '；跨设备发布需先将视频上传云端中转' : ''
          }</span>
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

async function openJobDetail(jobId) {
  try {
    const data = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    const job = data.job;
    const events = data.events || [];
    const evidence = data.evidence || [];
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
        evidence.length
          ? `<div style="margin-top: 18px">
              <div class="panel-head"><h3>截图证据（${evidence.length}）</h3></div>
              <div class="evidence-grid">
                ${evidence
                  .map(
                    (ev) =>
                      `<a href="/api/evidence/${encodeURIComponent(ev.id)}" target="_blank" rel="noreferrer"><img src="/api/evidence/${encodeURIComponent(
                        ev.id
                      )}" alt="${esc(ev.type || 'evidence')}" loading="lazy" /></a>`
                  )
                  .join('')}
              </div>
            </div>`
          : ''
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

/* ================= Bind / Account / Device / Content actions ================= */
async function createBind() {
  const deviceId = $('#bind-device')?.value || '';
  const platform = $('#bind-platform')?.value || '';
  const label = ($('#bind-label')?.value || '').trim();
  if (!deviceId) {
    toast('请先在「设备」页配对本地 Agent', 'error');
    return;
  }
  try {
    await api('/api/accounts/bind', { method: 'POST', body: { deviceId, platform, kind: 'BIND', label } });
    toast('已创建绑定会话，请在本地 Chrome 窗口完成登录', 'success');
    refreshCurrent(true);
  } catch (error) {
    toast(error.message || '创建绑定会话失败', 'error');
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
  const label = ($(`#bind-confirm-label-${sessionId}`)?.value || '').trim();
  try {
    await api(`/api/bind-sessions/${encodeURIComponent(sessionId)}/confirm`, {
      method: 'POST',
      body: { targetId, targetName, targetType, label },
    });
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
    toast('已创建重新登录会话，请在本地 Chrome 窗口重新登录', 'success');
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
  try {
    await api(`/api/accounts/${encodeURIComponent(accountId)}`, {
      method: 'PATCH',
      body: { label, targetType, targetId, targetName },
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

/* ================= Action dispatch ================= */
async function handleAction(action, el) {
  const id = el.dataset.id || '';
  const status = el.dataset.status || '';
  switch (action) {
    case 'goto-batches':
      switchTab('batches');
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
        toast('已复制到剪贴板，可直接粘贴到本地 Agent 页面', 'success');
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
    case 'content-relay':
      await relayContent(id, false);
      break;
    case 'content-relay-cleanup':
      await relayContent(id, true);
      break;
    case 'content-delete':
      await deleteContent(id);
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
