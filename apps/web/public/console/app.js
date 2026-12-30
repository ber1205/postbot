/* StreamX 控制台 v1.4（FIX-13/14）：6 项导航 IA，全部数据来自真实后端/本机 Agent；无假数据、无死按钮。 */
import { DEFAULT_AGENT_BASE } from './env.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const TABS = {
  workbench: { title: '工作台', subtitle: '今日健康、四语种产线、额度与运行概况' },
  materials: { title: '内容供应', subtitle: '四类配音库存 / 链接就绪 / 下载 / 导入 / 发布覆盖' },
  plan: { title: '发布任务', subtitle: '定时 / 当天 / 余额：预演 → 确认 → 启动' },
  quota: { title: '余额', subtitle: '历史剩余 / 今日未使用存量 / 账号容量' },
  reports: { title: '执行', subtitle: '运行 / 待处理 / 结果 / 覆盖 / 清理' },
  system: { title: '系统', subtitle: '设备 / 账号与矩阵 / 平台策略 / 系统健康' },
};

const LANG_LABELS = { th: '泰语', ja: '日语', es: '西语', ar: '阿语', en: '英语' };
const PLATFORM_LABELS = { tiktok: 'TikTok', youtube: 'YouTube', facebook: 'Facebook', instagram: 'Instagram', x: 'X' };
const STATUS_LABELS = {
  ONLINE: '在线', OFFLINE: '离线', NEEDS_LOGIN: '需登录', NEEDS_MANUAL: '需人工', UNVERIFIED: '未验证',
  ACTIVE: '正常', UNBOUND: '未绑定', PENDING_REVIEW: '待审核', CHECK_FAILED: '校验失败',
  PREVIEWED: '已预演', APPROVED: '已确认', WAITING_QUOTA_DECISION: '待额度决定', RUNNING: '运行中',
  PAUSED: '已暂停', STOPPED: '已停止', DRAFT: '草稿',
  QUEUED: '排队中', ASSIGNED: '已分配', OPENING: '打开中', UPLOADING: '上传中', FILLING: '填写中',
  SUBMITTING: '提交中', VERIFYING: '校验中', SUCCESS: '成功', FAILED: '失败', CANCELLED: '已取消', EXPIRED: '已过期',
  PARTIAL: '部分成功', SCHEDULED: '已排期', PUBLISHED: '已发布', PUBLISHING: '发布中',
  READY: '就绪', STALE: '已失效', PURGED: '已清理', UPLOADED: '已上传', IMPORTED: '已导入', PENDING: '待处理',
  REQUESTED: '待处理', DOWNLOADING: '下载中', LOCAL_READY: '本机可用', PLANNED: '已排期',
  CLEANUP_PENDING: '待清理', CLEANED: '已清理', BLOCKED: '已阻断',
  OK: '正常', ERROR: '异常', UNKNOWN: '未知', DISABLED: '停用',
};

const state = {
  me: null,
  tab: 'workbench',
  agentBase: localStorage.getItem('streamx.agentBase') || DEFAULT_AGENT_BASE,
  pollTimer: null,
  tickBusy: false,
  overview: null,
  matrix: null,
  accounts: null,
  devices: null,
  policies: null,
  quota: null,
  quotaLang: 'th',
  topupChoice: 0,
  topupBusy: false,
  sessions: null,
  activeSessionId: null,
  sessionDetail: null,
  sessionSchedule: null,
  materials: null,
  catalog: null,
  localHealth: null,
  storage: null,
  rolling: null,
  supply: null,
  supplyCloud: null,
  jobs: null,
  records: null,
  reportTab: 'jobs',
  jobDetail: null,
  jobDetailLoading: false,
  planForm: { name: '', startDate: '', planDays: 1, dramasPerDay: 1, languages: ['th'] },
  planFocusDrama: '',
  planPreview: null,
  planPreviewBody: null,
  planBusy: false,
  planNow: false,
  makeupChoice: 0,
  startBusy: false,
  lastStartResult: null,
  systemSection: 'devices',
};

/* ---------- 基础工具 ---------- */
function esc(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeArr(value) {
  return Array.isArray(value) ? value : [];
}

function fmtSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, hourCycle: 'h23',
  }).format(d);
}

function fmtInTz(iso, tz = 'Asia/Shanghai') {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz, month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false, hourCycle: 'h23',
    }).format(d);
  } catch {
    return fmtTime(iso);
  }
}

function tzOffsetMs(date, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(date);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const asUtc = Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day), Number(map.hour), Number(map.minute), Number(map.second));
    return asUtc - date.getTime();
  } catch {
    return 0;
  }
}

/** 目标本地日期+时分 → UTC ISO（用于展示「目标本地 → 北京时间」） */
function zonedToUtcIso(dateStr, hhmm, tz) {
  const [y, m, d] = String(dateStr || '').split('-').map(Number);
  const [hh, mm] = String(hhmm || '00:00').split(':').map(Number);
  if (!y || !m || !d || !Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  const off = tzOffsetMs(new Date(guess), tz);
  return new Date(guess - off).toISOString();
}

function langLabel(code) {
  return LANG_LABELS[String(code || '').toLowerCase()] || code || '-';
}

function platformLabel(code) {
  return PLATFORM_LABELS[String(code || '').toLowerCase()] || code || '-';
}

function statusLabel(status) {
  return STATUS_LABELS[String(status || '').toUpperCase()] || status || '-';
}

function badge(status) {
  const raw = String(status || '-');
  return `<span class="badge ${esc(raw)}"><i></i>${esc(statusLabel(raw))}</span>`;
}

function localTodayShanghai() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function toast(message, kind = '') {
  const host = $('#toast-host');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = String(message || '');
  host.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function openModal(html, wide = false) {
  const host = $('#modal-host');
  host.innerHTML = `<div class="modal ${wide ? 'wide' : ''}">${html}</div>`;
  host.classList.remove('hidden');
}

function closeModal() {
  const host = $('#modal-host');
  host.classList.add('hidden');
  host.innerHTML = '';
}

/* ---------- API 封装 ---------- */
async function withTimeout(promiseFactory, ms = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await promiseFactory(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function api(path, options = {}) {
  const { method = 'GET', body, timeout = 45000 } = options;
  const init = { method, credentials: 'same-origin', headers: {}, signal: undefined };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await withTimeout(
      (signal) => fetch(path, { ...init, signal }),
      timeout
    );
  } catch (error) {
    const err = new Error(error?.name === 'AbortError' ? '请求超时，请稍后重试' : '网络异常，无法连接云端');
    err.code = 'E_NETWORK';
    throw err;
  }
  let data = null;
  const text = await response.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok || (data && data.ok === false)) {
    const err = new Error(data?.message || `请求失败（${response.status}）`);
    err.status = response.status;
    err.code = data?.code || `HTTP_${response.status}`;
    err.details = data?.details || null;
    if (response.status === 401 && state.me && path !== '/api/auth/login') {
      state.me = null;
      showLogin();
    }
    throw err;
  }
  return data || { ok: true };
}

async function agentFetch(path, options = {}, timeout = 8000) {
  const { method = 'GET', body } = options;
  const init = {
    method,
    headers: { 'x-streamx-local': '1' },
    signal: undefined,
  };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await withTimeout((signal) => fetch(`${state.agentBase}${path}`, { ...init, signal }), timeout);
  } catch (error) {
    const err = new Error(error?.name === 'AbortError' ? '本机助手请求超时' : '无法连接本机助手（确认 Agent 已启动）');
    err.code = 'E_AGENT_OFFLINE';
    throw err;
  }
  let data = null;
  const text = await response.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok || (data && data.ok === false)) {
    const err = new Error(data?.message || `本机助手返回错误（${response.status}）`);
    err.status = response.status;
    err.code = data?.code || `AGENT_${response.status}`;
    err.details = data?.details || null;
    throw err;
  }
  return data || { ok: true };
}

/* ---------- 登录 / 路由 ---------- */
function showLogin() {
  stopPolling();
  $('#app-view')?.classList.add('hidden');
  $('#login-view')?.classList.remove('hidden');
  setTimeout(() => $('#login-username')?.focus(), 60);
}

function showApp() {
  $('#login-view')?.classList.add('hidden');
  $('#app-view')?.classList.remove('hidden');
  const name = state.me?.username || 'admin';
  const userName = $('#user-name');
  if (userName) userName.textContent = name;
  const avatar = $('#user-avatar');
  if (avatar) avatar.textContent = String(name).slice(0, 1).toUpperCase();
  const role = $('#user-role');
  if (role) role.textContent = state.me?.role || 'admin';
  const params = new URLSearchParams(location.search);
  const tab = params.get('tab');
  const langParam = String(params.get('lang') || '').trim().toLowerCase();
  const dramaParam = String(params.get('drama') || '').trim();
  if (langParam && ['ja', 'th', 'ar', 'es', 'en'].includes(langParam)) {
    state.planForm.languages = [langParam];
    state.quotaLang = langParam;
  }
  if (dramaParam) state.planFocusDrama = dramaParam.slice(0, 200);
  if (dramaParam && !state.planForm.name) state.planForm.name = `ApexSlide ${dramaParam}`.slice(0, 120);
  setTab(tab && TABS[tab] ? tab : state.tab || 'workbench');
  startPolling();
}

function updateNav() {
  $$('#side-nav .nav-item').forEach((el) => el.classList.toggle('active', el.dataset.tab === state.tab));
  const meta = TABS[state.tab] || TABS.workbench;
  const title = $('#page-title');
  const sub = $('#page-subtitle');
  if (title) title.textContent = meta.title;
  if (sub) sub.textContent = meta.subtitle;
}

function setStatusPill() {
  const pill = $('#ws-pill');
  if (!pill) return;
  const online = Boolean(state.me);
  pill.classList.toggle('online', online);
  pill.classList.toggle('offline', !online);
  const label = pill.querySelector('span');
  if (label) label.textContent = online ? '云端已连接' : '未连接';
}

function updateBadges() {
  const health = state.overview?.health;
  const workbenchBadge = $('#badge-workbench');
  if (workbenchBadge) {
    const bad = Boolean(health && (health.fbInvalidTargets > 0 || health.unboundSeats > 0 || health.pendingReviewSeats > 0 || health.checkFailedSeats > 0 || health.cronStatus === 'ERROR'));
    workbenchBadge.textContent = bad ? '!' : '';
    workbenchBadge.style.display = bad ? '' : 'none';
  }
  const systemBadge = $('#badge-system');
  if (systemBadge) {
    const bad = Boolean(health && (health.fbInvalidTargets > 0 || health.unboundSeats > 0 || health.pendingReviewSeats > 0 || health.checkFailedSeats > 0));
    systemBadge.textContent = bad ? '!' : '';
    systemBadge.style.display = bad ? '' : 'none';
  }
  const quotaBadge = $('#badge-quota');
  if (quotaBadge) {
    const count = state.quota?.totals?.baselineTasks || 0;
    quotaBadge.textContent = count > 0 ? `${count}` : '';
    quotaBadge.style.display = count > 0 ? '' : 'none';
  }
}

async function setTab(tab) {
  if (!TABS[tab]) return;
  state.tab = tab;
  state.error = null;
  updateNav();
  setStatusPill();
  const content = $('#content');
  if (content) content.innerHTML = '<div class="empty">正在加载…</div>';
  try {
    await loadTab(tab);
  } catch (error) {
    if (error?.status === 401 || !state.me) return;
    if (content) {
      content.innerHTML = `<div class="panel"><div class="empty">加载失败：${esc(error.message || '未知错误')}<br/><button type="button" class="btn btn-ghost btn-sm" data-action="refresh" style="margin-top:10px">重试</button></div></div>`;
    }
  }
}

async function refreshActive(silent = false) {
  if (!state.me || state.tickBusy) return;
  state.tickBusy = true;
  try {
    if (!silent && $('#content')) $('#content').innerHTML = '<div class="empty">正在刷新…</div>';
    await loadTab(state.tab);
  } catch (error) {
    if (!silent) toast(error.message || '刷新失败', 'error');
  } finally {
    state.tickBusy = false;
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => {
    if (document.hidden || !state.me) return;
    if (state.tab === 'plan' || state.tab === 'materials') return;
    if (!$('#modal-host')?.classList.contains('hidden')) return;
    refreshActive(true).catch(() => undefined);
  }, 20000);
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

async function loadTab(tab) {
  if (tab === 'workbench') return loadWorkbench();
  if (tab === 'materials') return loadMaterials();
  if (tab === 'plan') return loadPlan();
  if (tab === 'quota') return loadQuota();
  if (tab === 'reports') return loadReports();
  if (tab === 'system') return loadSystem();
}

async function checkAuth() {
  try {
    const data = await api('/api/auth/me');
    state.me = data.user || { username: 'admin' };
    showApp();
  } catch {
    showLogin();
  }
}

async function safeAgent(path, timeout = 4000) {
  try {
    return await agentFetch(path, { method: 'GET' }, timeout);
  } catch {
    return null;
  }
}

/* ================= 工作台 ================= */
async function loadWorkbench() {
  const results = await Promise.allSettled([
    api('/api/overview'),
    api('/api/account-matrix'),
    api(`/api/quota/today?language=${encodeURIComponent(state.quotaLang)}`),
    api('/api/sessions?limit=30'),
    api('/api/platform-schedule-policy'),
    api('/api/publish-records?limit=8'),
    safeAgent('/local/health'),
    safeAgent('/local/storage/status'),
  ]);
  const [ov, mx, qt, ss, po, rec, lh, st] = results;
  if (ov.status === 'fulfilled') state.overview = ov.value.overview || ov.value;
  if (mx.status === 'fulfilled') state.matrix = mx.value;
  if (qt.status === 'fulfilled') state.quota = qt.value.quota || qt.value;
  if (ss.status === 'fulfilled') state.sessions = ss.value.sessions || [];
  if (po.status === 'fulfilled') state.policies = po.value;
  if (rec.status === 'fulfilled') state.records = rec.value.records || [];
  state.localHealth = lh.status === 'fulfilled' ? lh.value : null;
  state.storage = st.status === 'fulfilled' ? st.value : null;
  if (ov.status === 'rejected') throw ov.reason;
  updateBadges();
  renderWorkbench();
}

function healthChecks() {
  const h = state.overview?.health || {};
  const lh = state.localHealth;
  const st = state.storage;
  const checks = [];
  const push = (key, label, level, value, extra = {}) => checks.push({ key, label, level, value, ...extra });

  const matrixBad = Number(h.unboundSeats || 0) + Number(h.pendingReviewSeats || 0) + Number(h.checkFailedSeats || 0);
  if (h.matrixSeats === undefined) push('matrix', '账号矩阵', 'warn', '暂无数据');
  else if (matrixBad > 0) push('matrix', '账号矩阵', 'bad', `ACTIVE ${h.matrixActiveSeats}/${h.matrixSeats} · UNBOUND ${h.unboundSeats} · 待审 ${h.pendingReviewSeats} · 校验失败 ${h.checkFailedSeats}`, { goto: 'system' });
  else push('matrix', '账号矩阵', 'ok', `ACTIVE ${h.matrixActiveSeats}/${h.matrixSeats}`);

  if (Number(h.fbInvalidTargets || 0) > 0) push('fb', 'FB 目标', 'bad', `${h.fbInvalidTargets} 个非法目标（需 page/…）`, { goto: 'system' });
  else push('fb', 'FB 目标', 'ok', '全部合法');

  const minExt = h.minExtensionVersion || '2.2.10';
  const extVersion = lh?.extension?.version || h.latestExtensionVersion || '';
  if (!lh) push('extension', '扩展版本', 'warn', `本机助手未连接（要求 ≥${minExt}）`, { goto: 'system' });
  else if (extVersion && String(extVersion).localeCompare(minExt, undefined, { numeric: true }) < 0) push('extension', '扩展版本', 'bad', `${extVersion}（要求 ≥${minExt}）`, { goto: 'system' });
  else push('extension', '扩展版本', extVersion ? 'ok' : 'warn', extVersion || '未安装');

  if (!lh) push('agent', '本机 Agent', 'warn', '17892 不可达', { goto: 'system' });
  else push('agent', '本机 Agent', 'ok', `v${lh.agentVersion || '-'}`);

  if (h.cronStatus === 'OK' && h.cronLastRun) {
    const age = Date.now() - new Date(h.cronLastRun).getTime();
    if (age > 180000) push('cron', 'cron 心跳', 'warn', `最近 ${fmtTime(h.cronLastRun)}（>3 分钟）`, { goto: 'system' });
    else push('cron', 'cron 心跳', 'ok', `最近 ${fmtTime(h.cronLastRun)} · 物化 ${h.lastMaterialized ?? 0}`);
  } else if (h.cronStatus === 'ERROR') {
    push('cron', 'cron 心跳', 'bad', `错误：${h.cronError || '未知'}`, { goto: 'system' });
  } else if (h.cronStatus && h.cronStatus !== 'UNKNOWN') {
    push('cron', 'cron 心跳', 'warn', h.cronLastRun ? `最近 ${fmtTime(h.cronLastRun)} · ${h.cronStatus}` : h.cronStatus, { goto: 'system' });
  } else {
    push('cron', 'cron 心跳', 'warn', '暂无记录（等待下一分钟 tick）', { goto: 'system' });
  }

  if (Number(h.deviceOnline || 0) <= 0) push('devices', '设备在线', 'bad', '0 台在线', { goto: 'system' });
  else push('devices', '设备在线', 'ok', `${h.deviceOnline}/${state.overview?.devices?.total ?? '-'} 在线`);

  push('sessions', '运行中会话', Number(h.activeSessions || 0) > 0 ? 'warn' : 'ok', `${Number(h.activeSessions || 0)} 个 RUNNING`);

  if (st) {
    const mem = st.health?.memory || {};
    const freeCommitGB = Number(mem.freeCommitBytes || 0) / 1024 ** 3;
    const freePhysGB = Number(mem.freePhysBytes || 0) / 1024 ** 3;
    const paused = Boolean(st.autoPause?.paused);
    if (paused) push('memory', '内存 / 自动暂停', 'bad', `自动暂停中：${safeArr(st.autoPause?.reasons).map((r) => r.code || r.message).join(', ')}`, { goto: 'system' });
    else if ((mem.freeCommitBytes > 0 && freeCommitGB < 2) || freePhysGB < 1) push('memory', '内存', 'warn', `可用物理 ${freePhysGB.toFixed(1)}GB${mem.freeCommitBytes > 0 ? ` · 提交 ${freeCommitGB.toFixed(1)}GB` : ''}`, { goto: 'system' });
    else push('memory', '内存 / 自动暂停', 'ok', `可用物理 ${freePhysGB.toFixed(1)}GB · 未暂停`, { goto: 'system' });
    const disks = safeArr(st.disks);
    const worst = disks.find((d) => d.level === 'emergency' || d.level === 'critical');
    if (worst) push('disk', '磁盘', 'bad', `${worst.drive || ''} 可用 ${(Number(worst.free || 0) / 1024 ** 3).toFixed(2)}GB（${worst.level}）`, { goto: 'system' });
    else if (disks[0]) push('disk', '磁盘', 'ok', `${disks[0].drive || ''} 可用 ${(Number(disks[0].free || 0) / 1024 ** 3).toFixed(2)}GB`, { goto: 'system' });
  } else if (h.autoPausePaused) {
    push('memory', '自动暂停', 'bad', `自动暂停中（云端上报 ${h.autoPauseDevice || 'Agent'}）：${safeArr(h.autoPauseReasons).map((r) => r.code || r.message).join(', ')}`, { goto: 'system' });
  } else {
    push('memory', '内存 / 磁盘', 'warn', '本机助手未连接，无法读取');
  }

  const keep = lh?.keepAwake;
  if (!lh) push('keepawake', '防休眠', 'warn', '未知');
  else push('keepawake', '防休眠', keep?.active || keep?.enabled ? 'ok' : 'warn', keep?.active || keep?.enabled ? '已开启' : '未开启');

  const yt = safeArr(state.policies?.policies).find((p) => p.platform === 'youtube');
  if (!yt) push('youtube', 'YouTube 原生排程', 'warn', '策略未加载');
  else if (yt.measured && yt.verifiedAt) push('youtube', 'YouTube 原生排程', 'ok', `已实测（${fmtTime(yt.verifiedAt)}）`);
  else push('youtube', 'YouTube 原生排程', 'warn', `未实测（保守 ≤${yt.maxHorizonDays ?? 14} 天 · 提前 ${yt.minLeadMinutes ?? '-'} 分钟）`);

  return checks;
}

function healthBannerHtml(checks, withDetails = true) {
  const bad = checks.filter((c) => c.level === 'bad').length;
  const warn = checks.filter((c) => c.level === 'warn').length;
  const level = bad ? 'bad' : warn ? 'warn' : 'good';
  const title = bad ? `系统健康：${bad} 项异常` : warn ? `系统健康：${warn} 项需关注` : '系统健康：全部正常';
  return `<div class="health-banner ${level}">
    <div class="health-title">
      <span>${esc(title)}</span>
      <button type="button" class="btn btn-ghost btn-sm" data-goto="system">查看系统详情</button>
    </div>
    <div class="health-items">
      ${checks
        .map(
          (c) => `<span class="health-item ${c.level}" ${c.goto ? `data-goto="${esc(c.goto)}"` : ''} style="cursor:${c.goto ? 'pointer' : 'default'}" title="${esc(c.key)}">
            ${c.level === 'ok' ? '✓' : c.level === 'warn' ? '!' : '✕'} ${esc(c.label)}：${esc(c.value)}
          </span>`
        )
        .join('')}
    </div>
    ${withDetails && bad ? `<div class="hint" style="margin-top:8px">异常项可点击跳转到对应页面处理；系统页提供矩阵对账与 FB 重绑指引。</div>` : ''}
  </div>`;
}

function quotaCardHtml(q, compact) {
  if (!q) return `<div class="panel"><div class="empty">余额数据不可用</div></div>`;
  const totals = q.totals || {};
  const tz = q.timezone || 'Asia/Shanghai';
  const options = safeArr(q.topupOptions);
  const baseline = Number(totals.baselineTasks || 0);
  const accounts = safeArr(q.accounts);
  return `<div class="panel">
    <div class="panel-head">
      <div>
        <h2>余额 · ${esc(langLabel(q.language))} · ${esc(q.date || '-')}</h2>
        <span class="hint">时区 ${esc(tz)} · 基准 ${baseline} 任务 · 剩余 ${totals.remainingClips ?? 0} 条</span>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-goto="plan">${compact ? '余额发布' : '刷新'}</button>
    </div>
    ${baseline === 0 ? `<div class="warn-item" style="margin-bottom:10px">今天还没有已排计划（基准 0 任务）。可独立使用「余额发布」消耗今日未使用存量；也可先创建定时/当天计划。</div>` : ''}
    <div class="grid grid-4" style="margin-bottom:12px">
      <div class="kpi ${baseline > 0 ? 'good' : 'warn'}"><div class="kpi-label">今日基准任务</div><div class="kpi-value">${baseline}</div><div class="kpi-sub">已发 ${totals.usedClips ?? totals.usedDramas ?? 0} · 待发 ${totals.pendingClips ?? 0}</div></div>
      <div class="kpi"><div class="kpi-label">已占条数 / 部数</div><div class="kpi-value">${totals.occupiedClips ?? 0} <span class="muted small">/ ${totals.occupiedDramas ?? 0} 部</span></div><div class="kpi-sub">失败 ${totals.failedClips ?? 0} 条</div></div>
      <div class="kpi"><div class="kpi-label">剩余条数</div><div class="kpi-value">${totals.remainingClips ?? 0}</div><div class="kpi-sub">每账号每天上限 ${totals.maxDramasPerAccount ?? 4} 部</div></div>
      <div class="kpi"><div class="kpi-label">参与账号</div><div class="kpi-value">${totals.accountCount ?? accounts.length}</div><div class="kpi-sub">每账号普通/FB/IG/TT/YT 2 条、X 1 条</div></div>
    </div>
    ${compact ? '' : renderQuotaAccountsTable(accounts, tz)}
    <div class="grid grid-2" style="margin-top:12px">
      ${options
        .map((opt) => {
          const blockers = safeArr(opt.blockers);
          return `<div class="option-card ${opt.available ? '' : 'disabled'} ${state.topupChoice === opt.extraDramas ? 'selected' : ''}">
            <div class="chip-row">
              <strong>${esc(opt.label || `每账号加发 ${opt.extraDramas} 部`)}</strong>
              ${opt.available ? '<span class="lang-chip ok">可用</span>' : '<span class="lang-chip danger">不可用</span>'}
            </div>
            <div class="small muted">每账号 +${opt.extraDramas} 部 → 总任务 +${opt.totalExtraTasks ?? 0}（+${opt.totalExtraClips ?? 0} 条）· 加发后今日共 ${opt.afterTotals?.tasks ?? 0} 任务</div>
            ${blockers.length ? `<div class="small" style="color:#fecaca">${blockers.map((b) => esc(b.message || b.code)).join('；')}</div>` : ''}
            ${compact ? '' : `<div class="chip-row" style="margin-top:4px">
              <button type="button" class="btn btn-primary btn-sm" data-action="apply-topup" data-choice="${opt.extraDramas}" ${opt.available && !state.topupBusy ? '' : 'disabled'}>按此方案加发</button>
              <span class="hint">来源：今日未使用存量剧 + 剩余时段</span>
            </div>`}
          </div>`;
        })
        .join('')}
    </div>
    ${safeArr(q.notes).length ? `<div class="hint" style="margin-top:8px">${safeArr(q.notes).map((n) => esc(n)).join('；')}</div>` : ''}
  </div>`;
}

function renderQuotaAccountsTable(accounts, tz) {
  if (!accounts.length) return '<div class="empty">暂无账号额度数据</div>';
  return `<div class="scroll-x"><table class="queue-table">
    <thead><tr>
      <th>账号</th><th>平台 / 矩阵</th><th>目标</th><th>每剧条数</th><th>基准/上限</th>
      <th>已占（部/条）</th><th>剩余（部/条）</th><th>空闲时段</th>
    </tr></thead>
    <tbody>
      ${accounts
        .map((a) => `<tr>
          <td><strong>${esc(a.accountLabel || a.accountId)}</strong><div class="hint mono">${esc(a.accountId)}</div></td>
          <td>${esc(platformLabel(a.platform))}<div class="hint">${esc(a.matrixLabel || '')}</div></td>
          <td class="small">${esc(a.targetType || '')}/${esc(a.targetName || a.targetId || '-')}</td>
          <td>${a.cpa ?? '-'}</td>
          <td>${a.baseDramas ?? '-'} / ${a.maxDramas ?? '-'}</td>
          <td>${a.occupiedDramas ?? 0} 部 / ${a.occupiedClips ?? 0} 条<div class="hint">已发 ${a.usedClips ?? 0} · 待发 ${a.pendingClips ?? 0} · 失败 ${a.failedClips ?? 0}</div></td>
          <td>${a.remainingDramas ?? 0} 部 / ${a.remainingClips ?? 0} 条</td>
          <td class="small">${safeArr(a.freeSlots).slice(0, 6).map((t) => esc(t)).join(' ') || '-'}<div class="hint">${safeArr(a.freeSlots).length} 个（${esc(tz)}）</div></td>
        </tr>`)
        .join('')}
    </tbody>
  </table></div>`;
}

function renderWorkbench() {
  const content = $('#content');
  const checks = healthChecks();
  const q = state.quota;
  const sessions = safeArr(state.sessions);
  const active = sessions.filter((s) => ['RUNNING', 'PAUSED'].includes(String(s.status)));
  const running = sessions.filter((s) => String(s.status) === 'RUNNING');
  const records = safeArr(state.records).slice(0, 6);
  const lh = state.localHealth;
  const st = state.storage;
  content.innerHTML = `
    ${healthBannerHtml(checks)}
    <div class="grid grid-2" style="margin-bottom:16px">
      ${quotaCardHtml(q, true)}
      <div class="panel">
        <div class="panel-head">
          <div><h2>本机助手（${esc(state.agentBase)}）</h2><span class="hint">Agent / Chrome / 扩展 / 内存 / 防休眠</span></div>
          <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-local">刷新本机</button>
        </div>
        ${
          lh
            ? `<dl class="kv">
                <dt>Agent 版本</dt><dd>${esc(lh.agentVersion || '-')} · 配对 ${lh.paired ? '已配对' : '未配对'} · 设备 ${esc(lh.deviceName || lh.deviceId || '-')}</dd>
                <dt>扩展</dt><dd>${lh.extension?.installed ? `已安装 v${esc(lh.extension.version || '-')}` : '未安装'} <span class="hint">${esc(lh.extension?.path || '')}</span></dd>
                <dt>Chrome</dt><dd>${esc(lh.chrome?.version || lh.chrome?.channel || '-')} ${lh.chrome?.running ? '<span class="lang-chip ok">运行中</span>' : '<span class="lang-chip">未运行</span>'}</dd>
                <dt>防休眠</dt><dd>${lh.keepAwake?.active || lh.keepAwake?.enabled ? '已开启' : '未开启'} ${lh.offline ? '· 云端离线' : ''}</dd>
                <dt>内存 / 磁盘</dt><dd>${st ? `内存可用 ${(Number(st.health?.memory?.freePhysBytes || 0) / 1024 ** 3).toFixed(1)} GB · 磁盘 ${safeArr(st.disks).map((d) => `${esc(d.drive || '')} ${(Number(d.free || 0) / 1024 ** 3).toFixed(2)}GB`).join(' / ') || '-'}` : '未读取'}</dd>
                <dt>自动暂停</dt><dd>${st ? (st.autoPause?.paused ? `<span style="color:#fecaca">暂停中：${esc(safeArr(st.autoPause?.reasons).map((r) => r.message || r.code).join('；'))}</span>` : '未触发') : '-'}</dd>
                <dt>数据目录</dt><dd class="mono small">${esc(lh.dataDir || '-')}</dd>
              </dl>`
            : `<div class="empty">无法连接本机助手（${esc(state.agentBase)}）。请确认 Agent 已启动；不影响云端浏览与只读检查。</div>`
        }
      </div>
    </div>
    <div class="grid grid-3">
      <div class="panel">
        <div class="panel-head"><div><h2>运行中的会话</h2><span class="hint">RUNNING / PAUSED · 共 ${active.length} 个</span></div><button type="button" class="btn btn-ghost btn-sm" data-goto="plan">发布任务</button></div>
        ${
          active.length
            ? active.map((s) => `<div class="day-card">
                <div class="day-head"><strong>${esc(s.name || s.id)}</strong>${badge(s.status)}</div>
                <div class="hint">${esc(s.id)} · 更新 ${fmtTime(s.updatedAt || s.updated_at)}</div>
                <div style="margin-top:6px"><button type="button" class="btn btn-ghost btn-sm" data-action="open-session" data-id="${esc(s.id)}">查看会话详情</button></div>
              </div>`).join('')
            : `<div class="empty">当前没有运行中的会话（0 个 RUNNING）。</div>`
        }
      </div>
      <div class="panel">
        <div class="panel-head"><div><h2>最近发布回读</h2><span class="hint">来自 /api/publish-records</span></div><button type="button" class="btn btn-ghost btn-sm" data-goto="reports">执行</button></div>
        ${
          records.length
            ? `<div class="scroll-x"><table class="queue-table"><thead><tr><th>时间</th><th>账号</th><th>平台</th><th>状态</th></tr></thead><tbody>
                ${records.map((r) => `<tr><td class="small">${fmtTime(r.finishedAt || r.publishAt || r.createdAt)}</td><td class="small">${esc(r.accountLabel || r.accountId || '-')}</td><td>${esc(platformLabel(r.platform))}</td><td>${badge(r.status)}</td></tr>`).join('')}
              </tbody></table></div>`
            : `<div class="empty">暂无发布记录。</div>`
        }
      </div>
      <div class="panel">
        <div class="panel-head"><div><h2>今日操作指引</h2><span class="hint">前端仅依赖后端真实数据</span></div></div>
        <ol class="small" style="margin:0;padding-left:18px;line-height:1.9">
          <li><button type="button" class="link-btn" data-goto="materials">内容供应</button>：看四类配音库存/链接就绪，按缺口补货；不再手工在两个站点间搬运。</li>
          <li><button type="button" class="link-btn" data-goto="plan">发布任务</button>：定时 / 当天 / 余额三种入口；系统检查内容缺口并可自动补货。</li>
          <li><button type="button" class="link-btn" data-goto="reports">执行</button>：查看运行、待处理、发布覆盖与清理；异常动作承接 v1.8。</li>
          <li><button type="button" class="link-btn" data-goto="materials">生产 owner</button>：统一使用 op_001；不再手工 hardlink admin 目录。</li>
        </ol>
        <div class="hint" style="margin-top:8px">运行中会话 ${running.length} 个；扩展要求 ≥ ${esc(state.overview?.health?.minExtensionVersion || '2.2.10')}。</div>
      </div>
    </div>`;
}

/* ================= 素材准备 ================= */
async function loadMaterials() {
  const [mr, lh, cat, roll, contents, sup, supCloud] = await Promise.allSettled([
    api('/api/materials/readiness'),
    safeAgent('/local/health'),
    safeAgent('/local/apex/catalog', 8000),
    safeAgent('/local/rolling/status'),
    api('/api/contents'),
    safeAgent('/local/apex/supply/overview', 8000),
    api('/api/supply'),
  ]);
  if (mr.status === 'rejected') throw mr.reason;
  state.materials = mr.value;
  state.localHealth = lh.status === 'fulfilled' ? lh.value : null;
  state.catalog = cat.status === 'fulfilled' ? cat.value : null;
  state.rolling = roll.status === 'fulfilled' ? roll.value : null;
  state.contents = contents.status === 'fulfilled' ? contents.value.contents || [] : [];
  state.supply = sup.status === 'fulfilled' ? sup.value : null;
  state.supplyCloud = supCloud.status === 'fulfilled' ? supCloud.value : null;
  renderMaterials();
}

function catalogDramasForLang(lang) {
  return safeArr(state.catalog?.dramas).filter((d) => String(d.lang || '').toLowerCase() === lang);
}

function pendingAssetKeysForLang(lang, dramaKey) {
  const keys = [];
  for (const d of catalogDramasForLang(lang)) {
    if (dramaKey && String(d.dramaKey) !== String(dramaKey)) continue;
    for (const ep of safeArr(d.episodes)) {
      if (ep.exists && !ep.importedContentId) keys.push(String(ep.assetKey));
    }
  }
  return keys;
}

function renderMaterials() {
  const content = $('#content');
  const data = state.materials || {};
  const totals = data.totals || {};
  const languages = safeArr(data.languages);
  const lh = state.localHealth;
  const cat = state.catalog;
  const rollRun = state.rolling?.run || null;

  const langHtml = languages
    .map((lang) => {
      const code = String(lang.language || '').toLowerCase();
      const dramas = safeArr(lang.dramas);
      const pendingKeys = pendingAssetKeysForLang(code);
      const catalogDramas = catalogDramasForLang(code);
      const catalogByKey = new Map(catalogDramas.map((d) => [String(d.dramaKey), d]));
      const cards = dramas.length
        ? dramas
            .map((drama) => {
              const local = catalogByKey.get(String(drama.dramaKey));
              const localEps = safeArr(local?.episodes);
              const localReadyCount = localEps.filter((e) => e.exists).length;
              const localImportedCount = localEps.filter((e) => e.importedContentId).length;
              const pending = pendingAssetKeysForLang(code, drama.dramaKey);
              const readyNums = safeArr(drama.episodeNumbers);
              return `<div class="day-card">
                <div class="day-head">
                  <div>
                    <strong>${esc(drama.dramaKey)}</strong>
                    ${drama.readyForPlan ? `<span class="lang-chip ok">就绪 ${esc(drama.acceptedVariant || '')}</span>` : `<span class="lang-chip danger">素材不足</span>`}
                  </div>
                  <div class="chip-row">
                    <span class="hint">READY ${drama.readyCount} 条 / 每账号每剧需 ≥${drama.minRequired} 条（泰语 5 集版 ≥5）</span>
                    <button type="button" class="btn btn-primary btn-sm" data-action="materials-import-drama" data-lang="${esc(code)}" data-drama="${esc(drama.dramaKey)}" ${pending.length && lh ? '' : 'disabled'}>
                      ${pending.length ? `导入全部可用集（${pending.length}）` : '本地无待导入'}
                    </button>
                  </div>
                </div>
                <div class="chip-row" style="margin-bottom:6px">
                  ${readyNums.map((n) => `<span class="ep-chip">EP${n}</span>`).join('')}
                  ${safeArr(drama.purgedEpisodes).map((n) => `<span class="ep-chip purged">EP${n} 已 PURGED</span>`).join('')}
                  ${safeArr(drama.missingEpisodes).map((n) => `<span class="ep-chip missing">EP${n} 缺失</span>`).join('')}
                  ${!readyNums.length && !safeArr(drama.episodes).length ? '<span class="hint">暂无 READY 分集</span>' : ''}
                </div>
                <div class="hint">READY 资产：${safeArr(drama.clips).slice(0, 12).map((c) => `EP${c.episode ?? '?'} ${c.title || c.contentId}`).join(' · ') || '-'}</div>
                <div class="hint">本机素材库：${local ? `${localEps.length} 集文件（存在 ${localReadyCount} · 已导入 ${localImportedCount}）` : '未在目录中找到该剧'}</div>
                ${safeArr(drama.warnings).length ? `<div class="warn-list" style="margin-top:6px">${safeArr(drama.warnings).map((w) => `<div class="warn-item">${esc(w)}</div>`).join('')}</div>` : ''}
              </div>`;
            })
            .join('')
        : `<div class="empty">该语种暂无 READY 素材。${
            pendingKeys.length
              ? `本机素材库有 ${pendingKeys.length} 个可导入文件，点击右上角一键导入全部可用集。`
              : catalogDramas.length
              ? '本机素材库已有文件但尚未导入为 READY，请点击右上角导入。'
              : '本机素材库暂无该语种可用文件；请先在素材程序完成下载/同步。'
          }</div>`;
      return `<div class="panel" style="margin-bottom:16px">
        <div class="panel-head">
          <div>
            <h2>${esc(lang.languageLabel || langLabel(code))}（${esc(code)}）</h2>
            <span class="hint">时区 ${esc(lang.timezone || '-')} · 可用席位 ${lang.seats?.usable ?? 0}/${lang.seats?.total ?? 0} · READY 剧 ${lang.readyDramas ?? 0}/${lang.totalDramas ?? 0}</span>
          </div>
          <div class="chip-row">
            <button type="button" class="btn btn-ghost btn-sm" data-action="refresh">刷新</button>
            <button type="button" class="btn btn-primary btn-sm" data-action="materials-import-lang" data-lang="${esc(code)}" ${pendingKeys.length && lh ? '' : 'disabled'}>
              导入/下载全部可用集（${pendingKeys.length}）
            </button>
          </div>
        </div>
        <div class="hint" style="margin-bottom:10px">素材清单来源：GET /api/materials/readiness + 本机 /local/apex/catalog；每账号每剧按规则发 2 条（X 1 条），系统会全量均衡使用全部 READY 素材（不设每剧素材数上限）。</div>
        ${cards}
      </div>`;
    })
    .join('');

  const sup = state.supply;
  const supCats = safeArr(sup?.categories);
  const cov = safeArr(state.supplyCloud?.coverage);
  const cleanup = safeArr(state.supplyCloud?.cleanup).slice(0, 10);
  const supplyHtml = supCats.length
    ? `<div class="panel" style="margin-bottom:16px">
        <div class="panel-head">
          <div><h2>内容供应 · 四类配音</h2><span class="hint">生产 owner ${esc(sup?.productionOwner || 'op_001')} · 库存与链接就绪来自 ApexSlide · 本机/导入来自本地 Agent · 覆盖来自 StreamX</span></div>
          <div class="chip-row"><button type="button" class="btn btn-ghost btn-sm" data-action="apex-sync">同步 Apex 归属/失效</button><button type="button" class="btn btn-ghost btn-sm" data-action="refresh">刷新</button></div>
        </div>
        <div class="grid grid-4">
          ${supCats.map((c) => {
            const code = String(c.code || '');
            const coverage = cov.filter((r) => String(r.language || '').toLowerCase() === code).length;
            const conf = c.confidence === 'platform' ? '<span class="lang-chip warn">平台标签</span>' : '<span class="lang-chip ok">实测</span>';
            return `<div class="option-card">
              <div class="chip-row"><strong>${esc(c.label || langLabel(code))}</strong>${conf}</div>
              <div class="kpi-value" style="margin:6px 0 2px">${esc(c.total ?? 0)} <span class="muted small">部</span></div>
              <div class="hint">direct ${esc(c.direct ?? 0)} · 可领 ${esc(c.claimable ?? 0)} · App ${esc(c.app ?? 0)}</div>
              <div class="hint" style="margin-top:5px">本机 ${esc(c.localDramas ?? 0)} 部 / 完整 ${esc(c.completeDramas ?? 0)} 部 / 导入 ${esc(c.importedContents ?? 0)} 条</div>
              <div class="hint">已发覆盖 ${coverage} 条</div>
              <div class="chip-row" style="margin-top:7px">
                <button type="button" class="btn btn-primary btn-sm" data-action="supply-prep" data-cat="${esc(code)}">补货</button>
                <button type="button" class="btn btn-ghost btn-sm" data-action="supply-catalog" data-cat="${esc(code)}">看素材</button>
              </div>
            </div>`;
          }).join('')}
        </div>
        <div class="hint" style="margin-top:8px">“补货”只下载缺口，按整剧下载；默认使用生产 owner，不再需要手工 hardlink。当前默认允许 generic App-only（按策略放行并向文案标记 app-only），平台标签（泰语）允许并显示标记。</div>
        <div class="hint" style="margin-top:4px">补货桥：${sup?.prep?.running ? '运行中' : (sup?.prep?.last?.status ? `上次 ${esc(sup.prep.last.status)} · ${esc(sup.prep.last.message || '')}` : '空闲')}${sup?.automationEnabled ? '' : ' · 未授权'}</div>
        ${cleanup.length ? `<div style="margin-top:10px"><h3>最近清理</h3><div class="scroll-x"><table class="queue-table"><thead><tr><th>时间</th><th>内容</th><th>状态</th><th>原因</th><th>释放</th></tr></thead><tbody>
          ${cleanup.map((r) => `<tr><td class="small nowrap">${fmtTime(r.createdAt)}</td><td>${esc(r.contentId || r.episodeKey || '-')}</td><td>${badge(r.state)}</td><td>${esc(r.reason || '-')}</td><td>${esc(fmtSize(r.diskFreedBytes))}</td></tr>`).join('')}
        </tbody></table></div></div>` : ''}
      </div>`
    : '';
  content.innerHTML = `
    ${supplyHtml}
    <div class="panel" style="margin-bottom:16px">
      <div class="panel-head">
        <div><h2>素材下载清单（仅备料，不会发布）</h2><span class="hint">本机 Agent：${lh ? `已连接 v${esc(lh.agentVersion || '-')} · 扩展 ${esc(lh.extension?.version || '未安装')}` : '未连接（导入按钮不可用）'}${cat ? ` · 素材清单 ${safeArr(cat.dramas).length} 部 / ${esc(cat.storageRoot || '')}` : ''}</span></div>
        <div class="chip-row">
          <button type="button" class="btn btn-ghost btn-sm" data-action="refresh-local">刷新本机清单</button>
        </div>
      </div>
      <div class="grid grid-4">
        <div class="kpi"><div class="kpi-label">READY 素材</div><div class="kpi-value">${totals.readyContents ?? 0}</div><div class="kpi-sub">未归组 ${totals.ungroupedContents ?? 0}</div></div>
        <div class="kpi"><div class="kpi-label">READY 剧（可排）</div><div class="kpi-value">${totals.readyDramas ?? 0} <span class="muted small">/ ${totals.dramas ?? 0}</span></div><div class="kpi-sub">PURGED ${totals.purgedContents ?? 0} · 非 READY ${totals.nonReadyContents ?? 0}</div></div>
        <div class="kpi"><div class="kpi-label">本机素材库</div><div class="kpi-value">${cat ? safeArr(cat.dramas).length : '-'} <span class="muted small">部</span></div><div class="kpi-sub">${cat ? `分集文件 ${safeArr(cat.dramas).reduce((n, d) => n + safeArr(d.episodes).filter((e) => e.exists).length, 0)} 个` : '未连接 Agent'}</div></div>
        <div class="kpi"><div class="kpi-label">旧滚动备料（只读）</div><div class="kpi-value">${rollRun ? esc(rollRun.status || '存在') : '无'}</div><div class="kpi-sub">旧批次已归档，不再创建任务</div></div>
      </div>
      ${safeArr(data.warnings).length ? `<div class="warn-list" style="margin-top:10px">${safeArr(data.warnings).map((w) => `<div class="warn-item">${esc(w)}</div>`).join('')}</div>` : ''}
      ${cat ? `<div class="hint" style="margin-top:8px">本机清单：${safeArr(cat.dramas).map((d) => `${esc(d.nameCn || d.name || d.dramaKey)}[${esc(langLabel(d.lang))} ${safeArr(d.episodes).filter((e) => e.exists).length} 集]`).join('　') || '空'}</div>` : ''}
    </div>
    ${langHtml || '<div class="panel"><div class="empty">后端未返回语种素材数据</div></div>'}`;
}

/* ================= 发布计划 ================= */
async function loadPlan() {
  const lang = state.planForm.languages?.[0] || state.quotaLang || 'th';
  const results = await Promise.allSettled([
    api('/api/materials/readiness'),
    api(`/api/quota/today?language=${encodeURIComponent(lang)}`),
    api('/api/platform-schedule-policy'),
    safeAgent('/local/health'),
    api('/api/sessions?limit=30'),
  ]);
  const [mr, qt, po, lh, ss] = results;
  if (mr.status === 'fulfilled') state.materials = mr.value;
  if (qt.status === 'fulfilled') state.quota = qt.value.quota || qt.value;
  if (po.status === 'fulfilled') state.policies = po.value;
  state.localHealth = lh.status === 'fulfilled' ? lh.value : null;
  if (ss.status === 'fulfilled') state.sessions = ss.value.sessions || [];
  if (!state.planForm.startDate) state.planForm.startDate = state.quota?.date || localTodayShanghai();
  const availLangs = safeArr(state.materials?.languages).map((l) => String(l.language));
  if (!state.planForm.languages?.length || !state.planForm.languages.every((l) => availLangs.includes(l))) {
    const preferred = ['th', 'ja', 'es', 'ar'].filter((l) => availLangs.includes(l));
    state.planForm.languages = preferred.length ? ['th'].filter((l) => preferred.includes(l)) : preferred.slice(0, 1);
    if (!state.planForm.languages.length) state.planForm.languages = preferred.slice(0, 1);
  }
  if (state.activeSessionId) await loadPlanSessionExtras(state.activeSessionId);
  renderPlan();
}

async function loadPlanSessionExtras(sessionId) {
  try {
    const [detail, schedule] = await Promise.all([
      api(`/api/sessions/${encodeURIComponent(sessionId)}`),
      api(`/api/sessions/${encodeURIComponent(sessionId)}/schedule`),
    ]);
    state.sessionDetail = detail;
    state.sessionSchedule = schedule;
  } catch {
    state.sessionDetail = null;
    state.sessionSchedule = null;
  }
}

function currentPlanBody(includeMakeup = false) {
  const f = state.planForm;
  const body = {
    name: String(f.name || '').trim() || undefined,
    startDate: f.startDate,
    planDays: Number(f.planDays) || 1,
    dramasPerDay: Number(f.dramasPerDay) || 1,
    languages: safeArr(f.languages).slice(),
  };
  if (includeMakeup) body.makeupDramas = Number(state.makeupChoice) || 0;
  return body;
}

function planModeCardsHtml() {
  const today = state.quota?.date || localTodayShanghai();
  return `<div class="grid grid-4" style="margin-bottom:14px">
    <div class="option-card"><div class="chip-row"><strong>定时发布</strong><span class="lang-chip">未来</span></div><div class="hint" style="margin:6px 0">排未来日期/时段。YouTube 可原生；TikTok/IG/FB/X 到点需电脑在线。</div><button type="button" class="btn btn-ghost btn-sm" data-action="plan-mode" data-mode="schedule">用这张任务单</button></div>
    <div class="option-card"><div class="chip-row"><strong>今天发布</strong><span class="lang-chip ok">尽快</span></div><div class="hint" style="margin:6px 0">使用今天最早空闲时段；不排已经过去的时段。</div><button type="button" class="btn btn-ghost btn-sm" data-action="plan-mode" data-mode="today">设为今天</button></div>
    <div class="option-card"><div class="chip-row"><strong>立即发布</strong><span class="lang-chip bad">现在</span></div><div class="hint" style="margin:6px 0">启动后立即把本次 PENDING 任务转为立即队列，按账号错峰，不等待 09:00 槽位。</div><button type="button" class="btn btn-primary btn-sm" data-action="plan-now">立即发布</button></div>
    <div class="option-card"><div class="chip-row"><strong>余额发布</strong><span class="lang-chip warn">独立</span></div><div class="hint" style="margin:6px 0">使用历史剩余 / 今日未使用存量；不需要先创建今日基准计划。</div><button type="button" class="btn btn-ghost btn-sm" data-action="balance-open">打开余额</button></div>
  </div>`;
}

function renderPlan() {
  const content = $('#content');
  const data = state.materials;
  const languages = safeArr(data?.languages);
  const f = state.planForm;
  const dayOptions = Array.from({ length: 14 }, (_, i) => i + 1)
    .map((n) => `<option value="${n}" ${Number(f.planDays) === n ? 'selected' : ''}>${n} 天</option>`)
    .join('');
  content.innerHTML = `
    ${planModeCardsHtml()}
    <div class="panel" style="margin-bottom:16px">
      <div class="panel-head">
        <div><h2>发布任务参数</h2><span class="hint">定时 / 当天 / 余额共用一张任务单。修改任意参数后必须重新预演；预演只读。</span>${state.planFocusDrama ? `<div class="hint" style="margin-top:4px">来自 ApexSlide 的剧目：<span class="mono">${esc(state.planFocusDrama)}</span>（语言已预选；具体剧集仍由当前 READY 素材与预演决定）</div>` : ''}</div>
        <button type="button" class="btn btn-ghost btn-sm" data-action="refresh">刷新数据</button>
      </div>
      <div class="form-grid">
        <label class="field">任务单名称（可选）<input id="pl-name" type="text" value="${esc(f.name || '')}" placeholder="留空由后端生成" /></label>
        <label class="field">开始日期（运营日 Asia/Shanghai）<input id="pl-start" type="date" value="${esc(f.startDate || '')}" /></label>
        <label class="field">发布天数（1-14）<select id="pl-days">${dayOptions}</select></label>
        <label class="field">每天每语种剧数（1-2）<select id="pl-perday">
          <option value="1" ${Number(f.dramasPerDay) === 1 ? 'selected' : ''}>每天 1 部</option>
          <option value="2" ${Number(f.dramasPerDay) === 2 ? 'selected' : ''}>每天 2 部</option>
        </select></label>
      </div>
      <div style="margin-top:12px">
        <div class="hint" style="margin-bottom:6px">发布语种（时区由后端按语种固定：泰 Asia/Bangkok · 日 Asia/Tokyo · 西 Europe/Madrid · 阿 Asia/Dubai）</div>
        <div class="check-row" id="plan-langs">
          ${
            languages.length
              ? languages
                  .map((l) => {
                    const code = String(l.language);
                    const checked = safeArr(f.languages).includes(code);
                    return `<label class="check-chip">
                      <input type="checkbox" name="pl-lang" value="${esc(code)}" ${checked ? 'checked' : ''} />
                      ${esc(l.languageLabel || langLabel(code))}（可用 ${l.readyDramas ?? 0} 部 READY · 时区 ${esc(l.timezone || '-')}）
                    </label>`;
                  })
                  .join('')
              : '<span class="hint">无法读取素材就绪数据，请先到内容供应页刷新</span>'
          }
        </div>
      </div>
      <div class="toolbar" style="margin-top:14px">
        <button type="button" class="btn btn-primary" data-action="preview-plan" ${state.planBusy ? 'disabled' : ''}>${state.planBusy ? '预演中…' : '预演（只读）'}</button>
        <button type="button" class="btn btn-ghost" data-action="reset-plan">重置预演</button>
        <span class="hint">每账号每剧固定：普通/FB/IG/TikTok/YT 2 条、X 1 条；总需求 = 天数 × 每天剧数（同剧计划内只排一次）；素材全量均衡分配。</span>
      </div>
    </div>
    <div id="plan-preview">${renderPlanPreviewHtml()}</div>
    <div id="plan-session">${renderPlanSessionHtml()}</div>`;
}

function renderPlanPreviewArea() {
  const box = $('#plan-preview');
  if (box) box.innerHTML = renderPlanPreviewHtml();
}

function renderPlanPreviewHtml() {
  const p = state.planPreview;
  if (!p) {
    return `<div class="panel"><div class="ok-note">尚未预演。填写参数后点击「预演（只读）」；不会写入任何生产数据。</div></div>`;
  }
  const blockers = safeArr(p.blockers);
  const warnings = safeArr(p.warnings);
  const requirements = safeArr(p.requirements);
  const dayPlans = safeArr(p.dayPlans);
  const allocStats = safeArr(p.allocationStats);
  const conflicts = safeArr(p.conflicts);
  const makeup = p.makeup || null;
  const fresh = Boolean(state.planPreview && state.planPreviewBody && JSON.stringify(currentPlanBody(false)) === JSON.stringify(state.planPreviewBody.body) && Number(state.makeupChoice) === Number(state.planPreviewBody.makeup));
  const canStart = fresh && !blockers.length && dayPlans.length > 0 && !state.startBusy;

  const blockerJump = (code) => {
    if (['E_NO_MATERIALS', 'E_INSUFFICIENT_DRAMAS'].includes(code)) return 'materials';
    if (['E_SEAT_NOT_ACTIVE', 'E_MISSING_LANGUAGE', 'E_FB_INVALID_TARGET', 'E_NO_BOUND_ACCOUNT', 'E_ACCOUNT_OFFLINE'].includes(code)) return 'system';
    return '';
  };
  const reqHtml = requirements.length
    ? `<div class="grid grid-2" style="margin-bottom:12px">${requirements
        .map(
          (r) => `<div class="kpi ${r.enough ? 'good' : 'bad'}">
            <div class="kpi-label">${esc(r.label || langLabel(r.language))} · ${esc(r.timezone || '')}</div>
            <div class="kpi-value">${r.enough ? '满足' : '不足'} <span class="muted small">需求 ${r.required} 部 / 可用 ${r.available} 部</span></div>
            <div class="kpi-sub">每账号每剧至少 ${r.minClipsRequired} 条；可用剧：${safeArr(r.usableDramas).map((d) => esc(d.dramaKey || d)).join('、') || '-'}</div>
            ${r.suggestion ? `<div class="small" style="margin-top:4px;color:#fde68a">${esc(r.suggestion)}</div>` : ''}
            ${!r.enough ? `<div style="margin-top:6px"><button type="button" class="btn btn-primary btn-sm" data-action="supply-prep" data-cat="${esc(r.language || '')}" data-need="${Math.max(1, Number(r.required || 0) - Number(r.available || 0))}">立即补货</button> <button type="button" class="btn btn-ghost btn-sm" data-goto="${r.available <= 0 ? 'materials' : 'plan'}">${r.available <= 0 ? '去内容供应' : '调整天数/剧数'}</button></div>` : ''}
          </div>`
        )
        .join('')}</div>`
    : '';

  const dayHtml = dayPlans.length
    ? dayPlans
        .map((dp) => {
          const tz = dp.timezone || 'Asia/Shanghai';
          const clips = safeArr(dp.clips);
          const assignments = safeArr(dp.assignments);
          const dayItems = safeArr(p.itemsPreview).filter((it) => it.slotDate === dp.date && String(it.language || '') === String(dp.language || ''));
          return `<div class="day-card">
            <div class="day-head">
              <div><strong>${esc(dp.date)} · ${esc(langLabel(dp.language))} · ${esc(dp.title || dp.dramaKey)}</strong> <span class="hint">${esc(dp.dramaKey)}</span></div>
              <div class="chip-row"><span class="lang-chip">${esc(tz)}</span><span class="chip-row"><span class="ep-chip">素材 ${dp.clipCount} 条</span><span class="ep-chip">任务 ${dayItems.length || dp.taskCount || 0}</span></span></div>
            </div>
            <div style="margin-bottom:8px">${clips.map((c) => `<span class="ep-chip">EP${esc(c.episode ?? '?')} ${esc(c.title || c.contentId)}</span>`).join('')}</div>
            <div class="scroll-x"><table class="queue-table">
              <thead><tr><th>账号</th><th>平台 / 矩阵</th><th>发布素材</th><th>时段（${esc(tz)} → 北京时间）</th></tr></thead>
              <tbody>
                ${assignments
                  .map((a) => {
                    const times = safeArr(a.slotTimes);
                    const timesHtml = times
                      .map((t) => {
                        const iso = zonedToUtcIso(dp.date, t, tz);
                        return `<span class="ep-chip">${esc(t)}${iso ? ` → 北京 ${fmtInTz(iso, 'Asia/Shanghai')}` : ''}</span>`;
                      })
                      .join(' ');
                    return `<tr>
                      <td><strong>${esc(a.accountLabel || a.accountId)}</strong></td>
                      <td>${esc(platformLabel(a.platform))}<div class="hint">${esc(a.matrixLabel || '')}</div></td>
                      <td class="small">${safeArr(a.clips).map((c) => `EP${esc(c.episode ?? '?')}`).join(' + ')}</td>
                      <td>${timesHtml || '-'}</td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table></div>
          </div>`;
        })
        .join('')
    : `<div class="empty">没有可排的日计划（可能被阻断或素材不足）。</div>`;

  const allocHtml = allocStats.length
    ? `<div class="grid grid-2" style="margin-bottom:12px">${allocStats
        .map(
          (s) => `<div class="kpi">
            <div class="kpi-label">素材分配 · ${esc(langLabel(s.language))}</div>
            <div class="kpi-value">${s.totalAssignments ?? 0} <span class="muted small">次</span></div>
            <div class="kpi-sub">素材 ${s.clipCount} 条 · 覆盖 ${s.coveredCount}/${s.clipCount}${s.allCovered ? '（全覆盖）' : ''} · 极差 ${s.spread} · 使用次数 ${safeArr(s.usageCounts).join('/') || '-'} · 唯一配对 ${s.uniquePairs ?? 0}${s.pairReuseCount ? ` · 配对复用 ${s.pairReuseCount}` : ''}</div>
          </div>`
        )
        .join('')}</div>`
    : '';

  const makeupHtml = makeup
    ? `<div class="panel" style="margin-bottom:12px">
        <div class="panel-head"><div><h2>今日剩余额度补发（可选）</h2><span class="hint">${esc(makeup.note || '')}</span></div></div>
        ${
          makeup.required
            ? `<div class="grid grid-2">
                <label class="option-card ${Number(state.makeupChoice) === 0 ? 'selected' : ''}">
                  <div class="chip-row"><input type="radio" name="pl-makeup" value="0" ${Number(state.makeupChoice) === 0 ? 'checked' : ''} /><strong>不补发（0 部）</strong></div>
                  <div class="hint">严格按今日基准执行，不追加历史剩余额度。</div>
                </label>
                ${safeArr(makeup.options)
                  .map(
                    (o) => `<label class="option-card ${o.disabled ? 'disabled' : ''} ${Number(state.makeupChoice) === Number(o.choice) ? 'selected' : ''}">
                      <div class="chip-row">
                        <input type="radio" name="pl-makeup" value="${esc(o.choice)}" ${o.disabled ? 'disabled' : ''} ${Number(state.makeupChoice) === Number(o.choice) ? 'checked' : ''} />
                        <strong>补发选项 ${esc(o.choice)}：${esc(o.label || `补发 ${o.choice} 部`)}</strong>
                      </div>
                      <div class="hint">${esc(o.description || `额外 +${o.extraDramas} 部 / +${o.extraClips} 条`)}</div>
                      ${o.disabled ? `<div class="small" style="color:#fde68a">${esc(o.disabledReason || '已自动禁用')}</div>` : ''}
                    </label>`
                  )
                  .join('')}
              </div>
              <div class="hint" style="margin-top:6px">修改补发选择会自动重新预演（previewHash 随补发选项变化）。</div>`
            : `<div class="ok-note">当前没有历史/今日剩余欠账，补发为 0 部。</div>`
        }
      </div>`
    : '';

  return `
    <div class="panel" style="margin-bottom:16px">
      <div class="panel-head">
        <div>
          <h2>预演结果 ${blockers.length ? badge('FAILED') : badge('SUCCESS')}</h2>
          <span class="hint">${fresh ? '预览与当前表单一致' : '表单已变化或已过期，需重新预演'} · previewHash <span class="mono">${esc(p.previewHash || '-')}</span> · 计划 ${esc(p.plan?.planDays ?? state.planForm.planDays)} 天 × 每天 ${esc(p.plan?.dramasPerDay ?? state.planForm.dramasPerDay)} 部 · 今日 ${esc(p.today || '-')}</span>
        </div>
        <div class="chip-row">
          <span class="lang-chip">${esc(Object.values(p.timezonesByLanguage || {}).join(' / ') || p.timezone || '-')}</span>
          <span class="ep-chip">${safeArr(p.itemsPreview).length} 条任务</span>
          ${p.estimate ? `<span class="lang-chip">预计 ${esc(p.estimate.totalMinutes)} 分钟（单 Agent 串行）</span>` : ''}
        </div>
      </div>
      ${p.estimate ? `<div class="hint" style="margin-bottom:8px">${esc(p.estimate.note || '按最近成功任务耗时估算；实际以平台处理/回读为准')} · 按平台：${Object.entries(p.estimate.byPlatform || {}).map(([k, v]) => `${esc(platformLabel(k))} ${esc(v.avgMinutes)}m`).join(' / ')}</div>` : ''}
      ${!fresh ? '<div class="warn-item" style="margin-bottom:10px">当前参数与预演时不一致，请重新点击「预演（只读）」。修改后启动按钮保持禁用。</div>' : ''}
      ${
        blockers.length
          ? `<div class="blocker-list" style="margin-bottom:12px">${blockers
              .map((b) => {
                const code = String(b.code || 'BLOCKER');
                const jump = blockerJump(code);
                const details = b.details && typeof b.details === 'object' ? b.details : null;
                return `<div class="blocker">
                  <span class="blocker-code">${esc(code)}</span>${esc(b.message || '')}
                  ${b.language ? `<span class="hint">（${esc(langLabel(b.language))}）</span>` : ''}
                  ${details?.suggestion ? `<div class="small" style="margin-top:4px">建议：${esc(details.suggestion)}</div>` : ''}
                  ${jump ? `<div style="margin-top:6px"><button type="button" class="btn btn-ghost btn-sm" data-goto="${jump}">去处理</button></div>` : ''}
                </div>`;
              })
              .join('')}</div>`
          : `<div class="ok-note" style="margin-bottom:12px">无阻断项（blockers = []），可确认启动。</div>`
      }
      ${warnings.length ? `<div class="warn-list" style="margin-bottom:12px">${warnings.map((w) => `<div class="warn-item">${esc(w)}</div>`).join('')}</div>` : ''}
      ${conflicts.length ? `<div class="blocker-list" style="margin-bottom:12px">${conflicts.map((c) => `<div class="blocker"><span class="blocker-code">E_SLOT_CONFLICT</span>${esc(c.accountLabel || c.accountId)} ${esc(c.slotDate)} 时段 #${esc(c.slotIndex)} 已被会话 ${esc(c.existingSessionId || '-')}（${esc(c.existingStatus || '-')}）占用</div>`).join('')}</div>` : ''}
      ${reqHtml}
      ${allocHtml}
      ${makeupHtml}
      ${dayHtml}
      <div class="panel" style="background:rgba(7,11,20,0.35);margin-top:4px">
        <div class="panel-head" style="margin-bottom:8px">
          <div><h3>确认启动</h3><span class="hint">启动会创建会话（POST /api/sessions）→ 确认（approve）→ 启动（launch）并物化真实任务；不会跳过任何阻断项。</span></div>
          <div class="chip-row">
            <button type="button" class="btn btn-primary" data-action="start-plan" ${canStart ? '' : 'disabled'}>${state.startBusy ? '正在启动…' : '确认并启动…'}</button>
          </div>
        </div>
        ${!canStart ? `<div class="hint">${blockers.length ? '存在阻断项，无法启动' : !fresh ? '请先重新预演' : '暂无可执行任务'}</div>` : `<div class="hint">开始日期 ${esc(state.planForm.startDate)} · ${state.planForm.planDays} 天 × 每天 ${state.planForm.dramasPerDay} 部 · 补发 ${state.makeupChoice} 部 · 语种 ${esc(safeArr(state.planForm.languages).map(langLabel).join('、'))}</div>`}
      </div>
    </div>`;
}

function renderPlanSessionHtml() {
  const r = state.lastStartResult;
  if (!r) return '';
  const detail = r.detail || state.sessionDetail;
  const session = detail?.session || {};
  const sid = r.sessionId || session.id || '';
  const active = ['PREVIEWED', 'APPROVED', 'PAUSED', 'RUNNING'].includes(String(session.status || ''));
  const stopRes = state.lastStopResult && state.lastStopResult.sessionId === sid ? state.lastStopResult : null;
  const inFlight = safeArr(detail?.inFlight);
  const schedule = state.sessionSchedule;
  const accounts = safeArr(schedule?.accounts);
  return `<div class="panel" style="margin-bottom:16px">
    <div class="panel-head">
      <div>
        <h2>已启动会话与排期时间线</h2>
        <span class="hint">会话 ${esc(sid || '-')} · 真实物化任务 <strong>${esc(r.materializedJobs ?? 0)}</strong> 个 · ${esc(session.name || '')}</span>
      </div>
      <div class="chip-row">
        ${session.status ? badge(session.status) : ''}
        ${sid && String(session.status || '') === 'RUNNING' ? `<button type="button" class="btn btn-primary btn-sm" data-action="run-session-now" data-id="${esc(sid)}">立即执行</button>` : ''}
        ${sid && active ? `<button type="button" class="btn btn-ghost btn-sm" data-action="stop-session" data-id="${esc(sid)}">停止会话</button>` : ''}
        <button type="button" class="btn btn-ghost btn-sm" data-goto="plan">余额发布</button>
        <button type="button" class="btn btn-ghost btn-sm" data-goto="reports">执行</button>
      </div>
    </div>
    ${r.error ? `<div class="blocker" style="margin-bottom:8px"><span class="blocker-code">${esc(r.error.code || 'ERROR')}</span>${esc(r.error.message || '启动失败')}</div>` : ''}
    ${stopRes ? `<div class="ok-note" style="margin-bottom:8px">已请求停止：等待中任务立即取消 ${esc(stopRes.stopSummary?.pendingCancelled ?? 0)} 条；上传中任务标记「完成当前上传后停止」${esc(stopRes.stopSummary?.inFlightMarked ?? 0)} 条${inFlight.length ? `（${inFlight.map((j) => `<span class="mono">${esc(j.id)}</span> ${esc(j.status)}`).join('、')}）` : ''}</div>` : ''}
    ${inFlight.length ? `<div class="warn-item" style="margin-bottom:8px">停止中 / 上传中任务 ${inFlight.length} 条（不会中途打断已开始的上传，完成当前上传后停止后续）：${inFlight.map((j) => `<div class="small"><span class="mono">${esc(j.id)}</span> · ${esc(j.accountLabel || j.accountId || '')} · ${esc(j.status)} · ${esc(j.step || '')}${j.cancelRequested ? ' · 已标记停止' : ''}</div>`).join('')}</div>` : ''}
    ${
      accounts.length
        ? `<div class="scroll-x"><table class="queue-table">
            <thead><tr><th>账号</th><th>平台</th><th>日期</th><th>时段</th><th>目标本地 / 北京</th><th>状态</th><th>素材</th><th>任务</th></tr></thead>
            <tbody>
              ${accounts
                .flatMap((acc) =>
                  Object.entries(acc.byDate || {}).flatMap(([date, slots]) =>
                    safeArr(slots).map((slot) => `<tr>
                      <td>${esc(acc.accountLabel || acc.accountId)}</td>
                      <td>${esc(platformLabel(acc.platform))}</td>
                      <td>${esc(date)}</td>
                      <td>${esc(slot.slotTime || fmtInTz(slot.publishAt, session.timezone || 'Asia/Shanghai'))}</td>
                      <td class="small">${esc(session.timezone || '')} ${esc(slot.slotTime || '')} → 北京 ${esc(fmtTime(slot.publishAt))}</td>
                      <td>${badge(slot.status || 'PLANNED')}<div class="hint">${esc(slot.error || '')}</div></td>
                      <td class="small">EP${esc(slot.contentTitle || slot.contentId || '-')}</td>
                      <td class="mono small">${esc(slot.jobId || '-')}</td>
                    </tr>`)
                  )
                )
                .join('')}
            </tbody>
          </table></div>`
        : `<div class="empty">排期数据暂不可用（${esc(r.materializedJobs !== undefined ? '任务已物化，可稍后刷新查看时间线' : '')}）。</div>`
    }
  </div>`;
}

/* ================= 今日额度 ================= */
async function loadQuota() {
  const results = await Promise.allSettled([
    api(`/api/quota/today?language=${encodeURIComponent(state.quotaLang)}`),
    api('/api/sessions?limit=30'),
  ]);
  const [qt, ss] = results;
  if (ss.status === 'fulfilled') state.sessions = ss.value.sessions || [];
  if (qt.status === 'fulfilled') {
    state.quota = qt.value.quota || qt.value;
  } else {
    state.quota = null;
    renderQuota(qt.reason);
    return;
  }
  updateBadges();
  renderQuota();
}

function renderQuota(loadError = null) {
  const content = $('#content');
  if (loadError) {
    content.innerHTML = `<div class="panel"><div class="empty">加载余额失败：${esc(loadError.message || '未知错误')}<br/><button type="button" class="btn btn-ghost btn-sm" data-action="refresh" style="margin-top:10px">重试</button></div></div>`;
    return;
  }
  const q = state.quota;
  const notes = safeArr(q?.notes);
  const sessions = safeArr(state.sessions).filter((s) => String(s.status) === 'RUNNING');
  content.innerHTML = `
    <div class="panel" style="margin-bottom:16px">
      <div class="panel-head">
        <div><h2>余额（实时计算）</h2><span class="hint">数据来源：GET /api/quota/today?language=…（实时读取 jobs/plan_items/schedule_slots/contents，不依赖旧投影）；运营日 ${esc(q?.date || localTodayShanghai())}（Asia/Shanghai）</span></div>
        <div class="chip-row">
          ${['th', 'ja', 'es', 'ar']
            .map((code) => `<button type="button" class="section-tab ${state.quotaLang === code ? 'active' : ''}" data-action="quota-lang" data-lang="${code}">${esc(langLabel(code))}</button>`)
            .join('')}
          <button type="button" class="btn btn-ghost btn-sm" data-action="refresh">刷新</button>
        </div>
      </div>
      <div class="hint">规则：每账号每剧每日普通/FB/IG/TikTok/YT 2 条、X 1 条；每账号每天最多 4 部；加发 1/2 部仅使用「今日未使用存量」并占据剩余时段，不覆盖/移动已排计划。</div>
      ${
        sessions.length
          ? `<div class="ok-note" style="margin-top:8px">当前运行中会话：${sessions.map((s) => `<span class="mono">${esc(s.id)}</span>（${esc(s.name || '')}）`).join('、')} <button type="button" class="link-btn" data-goto="plan">查看计划</button></div>`
          : `<div class="warn-item" style="margin-top:8px">当前没有运行中的发布会话；仍可使用「余额发布」消耗今日未使用存量，无需先创建基准计划。</div>`
      }
    </div>
    ${quotaCardHtml(q, false)}
    ${
      state.lastTopup
        ? `<div class="panel" style="margin-top:16px"><div class="panel-head"><div><h2>最近一次加发结果</h2><span class="hint">${esc(fmtTime(state.lastTopup.at))}</span></div></div>
            <div class="ok-note">已为 ${esc(langLabel(state.lastTopup.language))} 加发 ${esc(state.lastTopup.choice)} 部（今日 ${esc(state.lastTopup.date)}）。${state.lastTopup.idempotent ? '（幂等命中，未重复加发）' : ''} 新增任务 ${esc(state.lastTopup.result?.topup?.totalExtraTasks ?? state.lastTopup.result?.totalExtraTasks ?? '-')} 个。</div>
          </div>`
        : ''
    }
    ${notes.length ? `<div class="panel" style="margin-top:16px"><div class="panel-head"><div><h2>说明</h2></div></div><ul class="small" style="margin:0;padding-left:18px;line-height:1.9">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : ''}`;
}

/* ================= 检查报告 ================= */
async function loadReports() {
  const sessionId = state.reportFilter?.sessionId || '';
  const qs = sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : '';
  const results = await Promise.allSettled([
    api(`/api/jobs?limit=200${qs}`),
    api(`/api/publish-records?limit=200${qs}`),
    api('/api/sessions?limit=50'),
    api('/api/batches?limit=20'),
    api('/api/supply'),
  ]);
  const [jb, rc, ss, bs, sup] = results;
  if (jb.status === 'rejected' && rc.status === 'rejected') throw jb.reason;
  state.jobs = jb.status === 'fulfilled' ? jb.value.jobs || [] : [];
  state.records = rc.status === 'fulfilled' ? rc.value.records || [] : [];
  state.sessions = ss.status === 'fulfilled' ? ss.value.sessions || [] : state.sessions || [];
  state.batches = bs.status === 'fulfilled' ? bs.value.batches || [] : [];
  state.supplyCloud = sup.status === 'fulfilled' ? sup.value : state.supplyCloud;
  renderReports();
}

function reportFiltered(list, isRecord) {
  const f = state.reportFilter || {};
  const sessionId = f.sessionId || '';
  const date = f.date || '';
  const language = f.language || '';
  const platform = f.platform || '';
  const account = String(f.account || '').trim().toLowerCase();
  const status = f.status || '';
  const sessionPlanIds = isRecord && sessionId ? new Set(safeArr(state.jobs).map((j) => j.planId).filter(Boolean)) : null;
  return safeArr(list).filter((row) => {
    if (sessionId) {
      if (isRecord) {
        if (!sessionPlanIds.has(row.planId)) return false;
      } else if (String(row.sessionId || '') !== sessionId) return false;
    }
    if (date) {
      const hay = `${row.publishAt || ''} ${row.finishedAt || ''} ${row.createdAt || ''} ${row.updatedAt || ''}`;
      if (!hay.includes(date)) return false;
    }
    if (language && String(row.language || '').toLowerCase() !== language) return false;
    if (platform && String(row.platform || '').toLowerCase() !== platform) return false;
    if (account) {
      const hay = `${row.accountId || ''} ${row.accountLabel || ''}`.toLowerCase();
      if (!hay.includes(account)) return false;
    }
    if (status && String(row.status || '') !== status) return false;
    return true;
  });
}

function renderReports() {
  const content = $('#content');
  const f = state.reportFilter || {};
  const jobs = reportFiltered(state.jobs, false);
  const records = reportFiltered(state.records, true);
  const sessions = safeArr(state.sessions);
  const tab = state.reportTab || 'jobs';

  const jobsRows = jobs.length
    ? jobs
        .map(
          (j) => `<tr>
            <td class="small nowrap">${fmtTime(j.createdAt)}</td>
            <td class="small mono">${esc(j.sessionId || '-')}</td>
            <td class="small"><strong>${esc(j.accountLabel || j.accountId || '-')}</strong><div class="hint mono">${esc(j.accountId || '')}</div></td>
            <td>${esc(platformLabel(j.platform))}<div class="hint">${esc(langLabel(j.language))}</div></td>
            <td class="small">${esc(j.dramaKey || '-')}${j.contentEpisode !== null && j.contentEpisode !== undefined ? ` / EP${esc(j.contentEpisode)}` : ''}<div class="hint">${esc(j.contentTitle || j.contentId || '')}</div></td>
            <td>${badge(j.status)}<div class="hint">${esc(j.step || j.message || '')}</div></td>
            <td class="small nowrap">${fmtInTz(j.publishAt, 'Asia/Shanghai')}<div class="hint">${esc(j.visibility || '')}${j.nativeSchedule ? ' · 原生排程' : ''}</div></td>
            <td class="small">${j.errorCode ? `<div style="color:#fecaca">${esc(j.errorCode)}：${esc(j.errorMessage || '')}</div>` : '<span class="hint">-</span>'}</td>
            <td class="nowrap"><button type="button" class="btn btn-ghost btn-sm" data-action="open-job" data-job="${esc(j.id)}">详情</button></td>
          </tr>`
        )
        .join('')
    : '';
  const recordsRows = records.length
    ? records
        .map(
          (r) => `<tr>
            <td class="small nowrap">${fmtTime(r.finishedAt || r.publishAt || r.createdAt)}</td>
            <td class="small"><strong>${esc(r.accountLabel || r.accountId || '-')}</strong><div class="hint mono">${esc(r.accountId || '')}</div></td>
            <td>${esc(platformLabel(r.platform))}<div class="hint">${esc(langLabel(r.language))}</div></td>
            <td class="small">${esc(r.dramaKey || '-')}<div class="hint">${esc(r.title || '')}</div></td>
            <td>${badge(r.status)}<div class="hint">${esc(r.errorCode ? `${r.errorCode}：${r.errorMessage || ''}` : '')}</div></td>
            <td class="small">可见性：${esc(r.visibility || '-')}<div class="hint">scheduleVerified：${r.scheduleVerified ? 'true' : 'false'}${r.verifiedAt ? ` · ${fmtTime(r.verifiedAt)}` : ''}${r.slotStatus ? ` · ${esc(r.slotStatus)}` : ''}</div></td>
            <td class="small">${r.resultUrl ? `<a href="${esc(r.resultUrl)}" target="_blank" rel="noopener noreferrer">打开结果</a>` : '-'}</td>
            <td class="nowrap">${r.jobId ? `<button type="button" class="btn btn-ghost btn-sm" data-action="open-job" data-job="${esc(r.jobId)}">任务详情</button>` : '-'}</td>
          </tr>`
        )
        .join('')
    : '';
  const batches = safeArr(state.batches);
  const coverage = safeArr(state.supplyCloud?.coverage).slice(0, 30);

  content.innerHTML = `
    <div class="panel" style="margin-bottom:16px">
      <div class="panel-head">
        <div><h2>发布覆盖</h2><span class="hint">episode × account 的已发布账本；同一集不同账号是覆盖，不是重复。</span></div>
      </div>
      ${coverage.length ? `<div class="scroll-x"><table class="queue-table"><thead><tr><th>时间</th><th>内容</th><th>账号</th><th>平台</th><th>状态</th></tr></thead><tbody>
        ${coverage.map((r) => `<tr><td class="small nowrap">${fmtTime(r.publishedAt)}</td><td>${esc(r.title || r.episodeKey || '-')}<div class="hint mono">${esc(r.episodeKey || '')}</div></td><td>${esc(r.accountLabel || r.accountId || '-')}</td><td>${esc(platformLabel(r.platform))}</td><td>${badge(r.status)}</td></tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">暂无发布覆盖；完成一次发布后自动记录。</div>'}
    </div>
    <div class="panel" style="margin-bottom:16px">
      <div class="panel-head">
        <div><h2>执行（运行 / 待处理 / 覆盖）</h2><span class="hint">数据来源：GET /api/jobs、GET /api/publish-records、GET /api/sessions、GET /api/batches；旧批次/旧向导仅保留只读归档，不可再创建。</span></div>
        <div class="chip-row">
          <button type="button" class="section-tab ${tab === 'jobs' ? 'active' : ''}" data-action="report-tab" data-report-tab="jobs">任务记录（${jobs.length}/${safeArr(state.jobs).length}）</button>
          <button type="button" class="section-tab ${tab === 'records' ? 'active' : ''}" data-action="report-tab" data-report-tab="records">发布回读（${records.length}/${safeArr(state.records).length}）</button>
          <button type="button" class="btn btn-ghost btn-sm" data-action="refresh">刷新</button>
        </div>
      </div>
      <div class="form-grid" style="align-items:end">
        <label class="field">会话<select id="rf-session">
          <option value="">全部会话</option>
          ${sessions.map((s) => `<option value="${esc(s.id)}" ${f.sessionId === s.id ? 'selected' : ''}>${esc(s.name || s.id)}（${esc(statusLabel(s.status))}）</option>`).join('')}
        </select></label>
        <label class="field">日期<input id="rf-date" type="date" value="${esc(f.date || '')}" /></label>
        <label class="field">语种<select id="rf-language">
          <option value="">全部</option>
          ${['th', 'ja', 'es', 'ar'].map((c) => `<option value="${c}" ${f.language === c ? 'selected' : ''}>${esc(langLabel(c))}</option>`).join('')}
        </select></label>
        <label class="field">平台<select id="rf-platform">
          <option value="">全部</option>
          ${['tiktok', 'youtube', 'facebook', 'instagram', 'x'].map((c) => `<option value="${c}" ${f.platform === c ? 'selected' : ''}>${esc(platformLabel(c))}</option>`).join('')}
        </select></label>
        <label class="field">账号（ID/名称）<input id="rf-account" type="text" value="${esc(f.account || '')}" placeholder="模糊匹配" /></label>
        <label class="field">状态<select id="rf-status">
          <option value="">全部</option>
          ${['SUCCESS', 'PUBLISHED', 'SCHEDULED', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED', 'PENDING', 'RUNNING'].map((c) => `<option value="${c}" ${f.status === c ? 'selected' : ''}>${esc(statusLabel(c))}</option>`).join('')}
        </select></label>
        <div class="chip-row"><button type="button" class="btn btn-ghost" data-action="report-reset">重置筛选</button></div>
      </div>
    </div>
    <div class="panel" style="margin-bottom:16px">
      ${
        tab === 'jobs'
          ? jobsRows
            ? `<div class="scroll-x"><table class="queue-table"><thead><tr><th>创建时间</th><th>会话</th><th>账号</th><th>平台/语种</th><th>素材</th><th>状态/步骤</th><th>发布时刻（北京）</th><th>失败原因</th><th></th></tr></thead><tbody>${jobsRows}</tbody></table></div>`
            : `<div class="empty">没有符合条件的任务记录。</div>`
          : recordsRows
          ? `<div class="scroll-x"><table class="queue-table"><thead><tr><th>完成时间</th><th>账号</th><th>平台/语种</th><th>素材</th><th>状态/失败原因</th><th>回读字段</th><th>结果</th><th></th></tr></thead><tbody>${recordsRows}</tbody></table></div>`
          : `<div class="empty">没有符合条件的发布记录。</div>`
      }
    </div>
    <div class="panel">
      <div class="panel-head"><div><h2>旧批次归档（只读）</h2><span class="hint">v1.4 起旧滚动/旧向导/旧批次不再提供创建入口；仅保留查看。</span></div></div>
      ${
        batches.length
          ? `<div class="scroll-x"><table class="queue-table"><thead><tr><th>批次</th><th>状态</th><th>创建时间</th><th>说明</th></tr></thead><tbody>
              ${batches.map((b) => `<tr><td class="mono small">${esc(b.id)}</td><td>${badge(b.status)}</td><td class="small">${fmtTime(b.createdAt || b.created_at)}</td><td class="small">${esc(b.contentTitle || b.title || '旧批次（只读）')}</td></tr>`).join('')}
            </tbody></table></div>`
          : `<div class="empty">暂无旧批次记录。</div>`
      }
    </div>`;
}

/* ================= 系统 ================= */
async function loadSystem() {
  const results = await Promise.allSettled([
    api('/api/overview'),
    api('/api/account-matrix'),
    api('/api/accounts'),
    api('/api/devices'),
    api('/api/platform-schedule-policy'),
    safeAgent('/local/health'),
    safeAgent('/local/storage/status'),
  ]);
  const [ov, mx, acc, dev, po, lh, st] = results;
  if (ov.status === 'fulfilled') state.overview = ov.value.overview || ov.value;
  if (mx.status === 'fulfilled') state.matrix = mx.value;
  if (acc.status === 'fulfilled') state.accounts = acc.value.accounts || [];
  if (dev.status === 'fulfilled') state.devices = dev.value.devices || [];
  if (po.status === 'fulfilled') state.policies = po.value;
  state.localHealth = lh.status === 'fulfilled' ? lh.value : null;
  state.storage = st.status === 'fulfilled' ? st.value : null;
  if (ov.status === 'rejected') throw ov.reason;
  updateBadges();
  renderSystem();
}

function renderSystem() {
  const content = $('#content');
  const sections = [
    ['devices', '设备'],
    ['matrix', '账号与矩阵'],
    ['policies', '平台策略'],
    ['health', '系统健康'],
  ];
  const active = state.systemSection || 'devices';
  content.innerHTML = `
    <div class="section-tabs">
      ${sections.map(([key, label]) => `<button type="button" class="section-tab ${active === key ? 'active' : ''}" data-action="system-section" data-section="${key}">${esc(label)}</button>`).join('')}
      <button type="button" class="btn btn-ghost btn-sm" data-action="refresh">刷新</button>
      ${active === 'matrix' ? `<button type="button" class="btn btn-primary btn-sm" data-action="system-reconcile">矩阵对账（reconcile）</button>` : ''}
    </div>
    <div id="system-body">${renderSystemBody(active)}</div>`;
}

function renderSystemBody(section) {
  if (section === 'devices') {
    const devices = safeArr(state.devices);
    return `<div class="panel">
      <div class="panel-head"><div><h2>设备 / 本机 Agent</h2><span class="hint">数据来源：GET /api/devices 与 /local/health</span></div></div>
      ${
        devices.length
          ? `<div class="scroll-x"><table class="queue-table"><thead><tr><th>设备</th><th>平台</th><th>状态</th><th>自动暂停</th><th>扩展版本</th><th>最近心跳</th><th>创建时间</th></tr></thead><tbody>
              ${devices.map((d) => {
                const ap = d.info?.autoPause;
                return `<tr>
                <td><strong>${esc(d.name || d.deviceId || d.id)}</strong><div class="hint mono">${esc(d.deviceId || d.id || '')}</div></td>
                <td>${esc(d.platform || '-')}</td>
                <td>${badge(d.status)}</td>
                <td class="small">${ap ? (ap.paused ? `<span style="color:#fecaca">暂停中：${esc(safeArr(ap.reasons).map((r) => r.code || r.message).join(', '))}</span><div class="hint">${fmtTime(ap.at)}</div>` : `未触发<div class="hint">${fmtTime(ap.at)}</div>`) : '-'}</td>
                <td>${esc(d.extensionVersion || d.extension_version || '-')}</td>
                <td class="small">${fmtTime(d.lastSeenAt || d.last_seen_at)}</td>
                <td class="small">${fmtTime(d.createdAt || d.created_at)}</td>
              </tr>`;
              }).join('')}
            </tbody></table></div>`
          : `<div class="empty">暂无设备上报记录。</div>`
      }
      <div class="hint" style="margin-top:8px">本机助手：${state.localHealth ? `Agent v${esc(state.localHealth.agentVersion || '-')} · 扩展 ${esc(state.localHealth.extension?.version || '未安装')} · Chrome ${esc(state.localHealth.chrome?.version || state.localHealth.chrome?.channel || '-')}` : '未连接（17892 不可达）'}</div>
    </div>`;
  }
  if (section === 'matrix') {
    const mx = state.matrix || {};
    const states = mx.states || {};
    const slots = safeArr(mx.slots);
    const accounts = safeArr(state.accounts);
    const langs = ['th', 'ja', 'es', 'ar'].filter((c) => slots.some((s) => s.language === c));
    const accountIds = new Set(accounts.map((a) => a.id));
    const seatAccountIds = new Set(slots.map((s) => s.accountId).filter(Boolean));
    const missingSeat = accounts.filter((a) => !seatAccountIds.has(a.id));
    return `${healthBannerHtml(healthChecks().filter((c) => ['matrix', 'fb', 'devices'].includes(c.key)) || [], false)}
    <div class="panel" style="margin-bottom:16px">
      <div class="panel-head">
        <div><h2>账号矩阵（${slots.length} 席位）与线上账号（${accounts.length}）对账</h2><span class="hint">GET /api/account-matrix（含目标信息）· POST /api/account-matrix/reconcile</span></div>
        <div class="chip-row">
          <button type="button" class="btn btn-ghost btn-sm" data-action="rebind-guide">重绑指引</button>
        </div>
      </div>
      <div class="grid grid-4">
        <div class="kpi ${Number(states.ACTIVE || 0) === slots.length && slots.length ? 'good' : 'warn'}"><div class="kpi-label">ACTIVE</div><div class="kpi-value">${Number(states.ACTIVE || 0)}</div><div class="kpi-sub">总席位 ${slots.length} · 唯一账号 ${mx.matrix?.uniqueAccounts ?? '-'}</div></div>
        <div class="kpi ${Number(states.UNBOUND || 0) > 0 ? 'bad' : 'good'}"><div class="kpi-label">UNBOUND 未绑定</div><div class="kpi-value">${Number(states.UNBOUND || 0)}</div></div>
        <div class="kpi ${Number(states.PENDING_REVIEW || 0) > 0 ? 'bad' : 'good'}"><div class="kpi-label">PENDING_REVIEW 待审核</div><div class="kpi-value">${Number(states.PENDING_REVIEW || 0)}</div></div>
        <div class="kpi ${Number(states.CHECK_FAILED || 0) > 0 ? 'bad' : 'good'}"><div class="kpi-label">CHECK_FAILED 校验失败</div><div class="kpi-value">${Number(states.CHECK_FAILED || 0)}</div></div>
      </div>
      ${state.reconcileResult ? `<div class="ok-note" style="margin-top:10px">最近对账结果：${esc(JSON.stringify(state.reconcileResult))}</div>` : ''}
      ${missingSeat.length ? `<div class="warn-item" style="margin-top:10px">线上有 ${missingSeat.length} 个账号未占用任何矩阵席位：${missingSeat.map((a) => esc(a.label || a.id)).join('、')}</div>` : ''}
    </div>
    ${langs
      .map((lang) => {
        const seats = slots.filter((s) => s.language === lang);
        return `<div class="panel" style="margin-bottom:14px">
          <div class="panel-head"><div><h2>${esc(langLabel(lang))}（${esc(lang)}）· ${seats.length} 席位</h2><span class="hint">${seats.filter((s) => s.state === 'ACTIVE').length} ACTIVE · ${seats.filter((s) => s.platform === 'facebook').map((s) => `${esc(s.matrixLabel)}→${esc(s.targetType)}/${esc(s.targetId)}`).join('；') || '无 FB 席位'}</span></div></div>
          <div class="grid grid-3">
            ${seats
              .map((s) => {
                const level = s.state !== 'ACTIVE' ? 'bad' : s.platform === 'facebook' && s.fbTargetValid === false ? 'bad' : 'ok';
                return `<div class="matrix-seat ${level === 'bad' ? 'bad' : ''}">
                  <div class="chip-row">${badge(s.state)}<strong>${esc(s.matrixLabel || s.accountKey || '-')}</strong><span class="hint">${esc(platformLabel(s.platform))} · 每剧 ${s.clipsPerDrama ?? '-'} 条</span></div>
                  <div class="small">账号：${s.accountLabel ? esc(s.accountLabel) : '<span class="muted">未绑定</span>'} ${s.accountId ? `<span class="mono muted">${esc(s.accountId)}</span>` : ''}</div>
                  <div class="small">线上状态：${s.accountStatus ? badge(s.accountStatus) : '-'}${s.platform === 'facebook' ? ` · FB 目标：${esc(s.targetType || '')}/${esc(s.targetId || '-')}${s.fbTargetValid === false ? ' <span style="color:#fecaca">非法（必须 page/数字ID）</span>' : s.fbTargetValid === true ? ' <span style="color:#bbf7d0">合法</span>' : ''}` : ''}</div>
                  ${s.reviewNote ? `<div class="hint">备注：${esc(s.reviewNote)}</div>` : ''}
                </div>`;
              })
              .join('')}
          </div>
        </div>`;
      })
      .join('')}
    <div class="panel">
      <div class="panel-head"><div><h2>线上账号（${accounts.length}）</h2><span class="hint">GET /api/accounts · 与矩阵席位对账</span></div></div>
      <div class="scroll-x"><table class="queue-table"><thead><tr><th>账号</th><th>平台</th><th>状态</th><th>目标</th><th>语种</th><th>最近心跳</th></tr></thead><tbody>
        ${accounts
          .map((a) => `<tr>
            <td><strong>${esc(a.label || a.targetName || a.id)}</strong><div class="hint mono">${esc(a.id)}</div></td>
            <td>${esc(platformLabel(a.platform))}</td>
            <td>${badge(a.status)}${a.quotaLimitedUntil ? `<div class="hint" style="color:#fbbf24">平台限额至 ${fmtTime(a.quotaLimitedUntil)}<br>${esc(a.quotaReason || '')}</div>` : ''}</td>
            <td class="small">${esc(a.targetType || '')}/${esc(a.targetId || '-')}<div class="hint">${esc(a.targetName || '')}</div></td>
            <td class="small">${safeArr(a.languages || a.languages_json || []).join(' / ') || '-'}</td>
            <td class="small">${fmtTime(a.lastSeenAt || a.last_seen_at || a.updatedAt)}</td>
          </tr>`)
          .join('')}
      </tbody></table></div>
    </div>`;
  }
  if (section === 'policies') {
    const policies = safeArr(state.policies?.policies);
    return `<div class="panel">
      <div class="panel-head"><div><h2>平台排程策略</h2><span class="hint">GET /api/platform-schedule-policy${state.policies?.today ? ` · today ${esc(state.policies.today)}` : ''}</span></div></div>
      ${
        policies.length
          ? `<div class="grid grid-2">${policies
              .map(
                (p) => `<div class="option-card">
                  <div class="chip-row"><strong>${esc(p.platformLabel || platformLabel(p.platform))}</strong><span class="lang-chip ${p.supportsNativeSchedule ? 'ok' : ''}">${p.supportsNativeSchedule ? '原生提前排程' : 'at_time 到点发布'}</span>${p.measured && p.verifiedAt ? '<span class="lang-chip ok">已实测</span>' : '<span class="lang-chip">未实测</span>'}</div>
                  <dl class="kv">
                    <dt>提前量/宽限</dt><dd>minLeadMinutes ${esc(p.minLeadMinutes ?? '-')} · at_time 宽限 ${esc(p.atTimeGraceMinutes ?? '-')} 分钟</dd>
                    <dt>原生窗口</dt><dd>maxHorizonDays ${esc(p.maxHorizonDays ?? '-')} · safetyMarginDays ${esc(p.safetyMarginDays ?? '-')} · effectiveHorizonDays ${esc(p.effectiveHorizonDays ?? '-')}</dd>
                    <dt>实测回填</dt><dd>${p.measured ? `measured=${esc(JSON.stringify(p.measured))}` : '未实测'}${p.verifiedAt ? ` · verifiedAt ${fmtTime(p.verifiedAt)}` : ''}</dd>
                    <dt>最近回读</dt><dd class="small">${esc(JSON.stringify(safeArr(p.recentReadback).slice(0, 2)))}</dd>
                  </dl>
                </div>`
              )
              .join('')}</div>`
          : `<div class="empty">暂无平台策略数据。</div>`
      }
      <div class="hint" style="margin-top:8px">以上数值均来自 GET /api/platform-schedule-policy 实时返回；未实测平台使用保守默认值，实测完成后自动回填 measured/verifiedAt。</div>
    </div>`;
  }
  if (section === 'health') {
    const checks = healthChecks();
    const h = state.overview?.health || {};
    const lh = state.localHealth;
    const st = state.storage;
    return `
      ${healthBannerHtml(checks)}
      <div class="grid grid-2">
        <div class="panel">
          <div class="panel-head"><div><h2>云端健康（overview.health）</h2><span class="hint">GET /api/overview</span></div><button type="button" class="btn btn-ghost btn-sm" data-action="refresh">刷新</button></div>
          <dl class="kv">
            <dt>cron 最近运行</dt><dd>${esc(fmtTime(h.cronLastRun))} → ${esc(fmtTime(h.cronFinishedAt))} · 状态 ${badge(h.cronStatus)} · 物化 ${esc(h.lastMaterialized ?? 0)}${h.cronError ? `<div class="small" style="color:#fecaca">${esc(h.cronError)}</div>` : ''}</dd>
            <dt>cron 要求</dt><dd>每分钟 tick；>&gt;3 分钟无心跳需检查 Worker cron</dd>
            <dt>成本护栏</dt><dd>${h.costGuard ? `${h.costGuard.heavyMaintenanceEnabled ? '重任务开' : '<span style="color:#fecaca">重任务关</span>'} · 清理 ${h.costGuard.cleanupEnabled ? '开' : '关'} · 批次对账 ${h.costGuard.batchReconcileEnabled ? '开' : '关'} · 账号补检 ${h.costGuard.accountChecksEnabled ? '开' : '关'} · 清理批 ${esc(h.costGuard.maxCleanupRows)} · 批次 ${esc(h.costGuard.maxActiveBatches)}` : '默认护栏'}</dd>
            <dt>运行中会话</dt><dd>${esc(h.activeSessions ?? 0)} 个 RUNNING</dd>
            <dt>设备在线</dt><dd>${esc(h.deviceOnline ?? 0)} / ${esc(state.overview?.devices?.total ?? '-')}</dd>
            <dt>矩阵席位</dt><dd>ACTIVE ${esc(h.matrixActiveSeats ?? '-')} / 总 ${esc(h.matrixSeats ?? '-')} · UNBOUND ${esc(h.unboundSeats ?? 0)} · 待审 ${esc(h.pendingReviewSeats ?? 0)} · 校验失败 ${esc(h.checkFailedSeats ?? 0)}</dd>
            <dt>FB 非法目标</dt><dd>${Number(h.fbInvalidTargets || 0) > 0 ? `<span style="color:#fecaca">${h.fbInvalidTargets} 个</span>` : '0 个'}</dd>
            <dt>扩展版本</dt><dd>云端最近上报 ${esc(h.latestExtensionVersion || '无')} · 要求 ≥ ${esc(h.minExtensionVersion || '2.2.10')}</dd>
            <dt>自动暂停（Agent 上报）</dt><dd>${h.autoPausePaused ? `<span style="color:#fecaca">暂停中（${esc(h.autoPauseDevice || '-')}）：${esc(safeArr(h.autoPauseReasons).map((r) => r.message || r.code).join('；'))}</span>` : '未触发'}${h.autoPauseAt ? `<div class="hint">上报时间 ${fmtTime(h.autoPauseAt)}</div>` : ''}</dd>
          </dl>
        </div>
        <div class="panel">
          <div class="panel-head"><div><h2>本机 / 存储健康</h2><span class="hint">/local/health + /local/storage/status</span></div><button type="button" class="btn btn-ghost btn-sm" data-action="refresh-local">刷新本机</button></div>
          ${
            lh
              ? `<dl class="kv">
                  <dt>Agent / 扩展</dt><dd>Agent v${esc(lh.agentVersion || '-')} · 扩展 v${esc(lh.extension?.version || '未安装')} · ${lh.extension?.installed ? '已安装' : '未安装'}</dd>
                  <dt>Chrome</dt><dd>${esc(lh.chrome?.version || lh.chrome?.channel || '-')} ${lh.chrome?.running ? '运行中' : '未运行'}</dd>
                  <dt>内存</dt><dd>${st ? `可用物理 ${(Number(st.health?.memory?.freePhysBytes || 0) / 1024 ** 3).toFixed(2)} GB · 提交 ${(Number(st.health?.memory?.freeCommitBytes || 0) / 1024 ** 3).toFixed(2)} GB · 已用 ${esc(st.health?.memory?.usedPercent ?? '-')}%` : '未读取'}</dd>
                  <dt>磁盘</dt><dd>${st ? safeArr(st.disks).map((d) => `${esc(d.drive || '')} 可用 ${(Number(d.free || 0) / 1024 ** 3).toFixed(2)}GB（${esc(d.level || '-')}）`).join('；') || '-' : '未读取'}</dd>
                  <dt>自动暂停</dt><dd>${st ? (st.autoPause?.paused ? `<span style="color:#fecaca">暂停中：${esc(safeArr(st.autoPause?.reasons).map((r) => r.message || r.code).join('；'))}</span>` : '未触发') : '-'}</dd>
                  <dt>防休眠</dt><dd>${lh.keepAwake?.active || lh.keepAwake?.enabled ? '已开启' : '未开启'}</dd>
                  <dt>数据目录</dt><dd class="mono small">${esc(lh.dataDir || '-')}</dd>
                </dl>`
              : `<div class="empty">本机助手未连接（${esc(state.agentBase)}），无法读取扩展/内存/磁盘信息。</div>`
          }
        </div>
      </div>`;
  }
  return '';
}

/* ================= 计划预演与启动 ================= */
function readPlanFormFromDom() {
  const name = $('#pl-name')?.value?.trim() || '';
  const startDate = $('#pl-start')?.value || state.planForm.startDate || '';
  const planDays = Math.min(14, Math.max(1, Number($('#pl-days')?.value || state.planForm.planDays || 1)));
  const dramasPerDay = Math.min(2, Math.max(1, Number($('#pl-perday')?.value || state.planForm.dramasPerDay || 1)));
  const languages = $$('#plan-langs input[name="pl-lang"]:checked').map((el) => String(el.value));
  return { name, startDate, planDays, dramasPerDay, languages };
}

function invalidatePlanPreview() {
  // 保留旧预演结果用于展示「已失效」，但表单已变化 → fresh=false → 启动按钮禁用，必须重新预演
  state.makeupChoice = 0;
  state.planSeq = (state.planSeq || 0) + 1;
  state.planBusy = false;
  renderPlanPreviewArea();
}

function onPlanFormMutated() {
  const next = readPlanFormFromDom();
  if (JSON.stringify(next) === JSON.stringify(state.planForm)) return;
  state.planForm = next;
  invalidatePlanPreview();
}

function validatePlanForm() {
  const f = state.planForm;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f.startDate || ''))) return '请选择有效的开始日期';
  if (!(Number(f.planDays) >= 1 && Number(f.planDays) <= 14)) return '发布天数需为 1-14';
  if (!(Number(f.dramasPerDay) >= 1 && Number(f.dramasPerDay) <= 2)) return '每天每语种剧数需为 1-2';
  if (!safeArr(f.languages).length) return '请至少选择一个语种';
  return null;
}

async function runPlanPreview(keepChoice = false) {
  const invalid = validatePlanForm();
  if (invalid) {
    toast(invalid, 'error');
    return;
  }
  if (!keepChoice) state.makeupChoice = 0;
  const body = currentPlanBody(true);
  const seq = (state.planSeq = (state.planSeq || 0) + 1);
  state.planBusy = true;
  const btn = $('[data-action="preview-plan"]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '预演中…';
  }
  try {
    const data = await api('/api/sessions/preview', { method: 'POST', body });
    if (seq !== state.planSeq) return;
    const result = data.preview || data;
    state.planPreview = result;
    state.planPreviewBody = { body: currentPlanBody(false), makeup: Number(state.makeupChoice) || 0 };
    state.planBusy = false;
    renderPlanPreviewArea();
    toast('预演完成（只读，未写入任何生产数据）', 'success');
  } catch (error) {
    if (seq !== state.planSeq) return;
    state.planBusy = false;
    state.planPreview = {
      blockers: [{ code: error.code || 'E_PREVIEW_FAILED', message: error.message || '预演失败', details: error.details || null }],
      warnings: [],
      requirements: [],
      dayPlans: [],
      allocationStats: [],
      previewHash: '',
    };
    state.planPreviewBody = { body: currentPlanBody(false), makeup: Number(state.makeupChoice) || 0 };
    renderPlanPreviewArea();
    toast(error.message || '预演失败', 'error');
  } finally {
    state.planBusy = false;
    const b = $('[data-action="preview-plan"]');
    if (b) {
      b.disabled = false;
      b.textContent = '预演（只读）';
    }
  }
}

function planIsFresh() {
  const p = state.planPreview;
  const meta = state.planPreviewBody;
  if (!p || !meta || !p.previewHash) return false;
  return JSON.stringify(currentPlanBody(false)) === JSON.stringify(meta.body) && Number(state.makeupChoice) === Number(meta.makeup);
}

function openStartPlanConfirm() {
  const p = state.planPreview;
  if (!p || !planIsFresh() || safeArr(p.blockers).length || !safeArr(p.dayPlans).length) {
    toast('预演已过期或存在阻断项，请重新预演', 'error');
    return;
  }
  const f = state.planForm;
  openModal(`<div class="modal-head"><div><div class="modal-title">确认启动发布任务</div><div class="modal-subtitle">将写入真实计划/任务；启动后按排期自动发布，请确认无误。</div></div><button type="button" class="modal-close" data-close>×</button></div>
    <div class="modal-body">
      <dl class="kv">
        <dt>开始日期</dt><dd>${esc(f.startDate)}</dd>
        <dt>计划</dt><dd>${esc(f.planDays)} 天 × 每天 ${esc(f.dramasPerDay)} 部 · 语种 ${esc(safeArr(f.languages).map(langLabel).join('、'))}</dd>
        <dt>补发</dt><dd>${esc(state.makeupChoice)} 部（额外）</dd>
        <dt>时区</dt><dd>${esc(Object.values(p.timezonesByLanguage || {}).join(' / ') || '-')}</dd>
        ${state.planNow ? '<dt>发布方式</dt><dd><strong>立即发布</strong>：启动后把 PENDING 任务转入立即队列，按账号 3 分钟错峰，不再等待 09:00 槽位</dd>' : ''}
        <dt>预演任务</dt><dd>${safeArr(p.itemsPreview).length} 条任务 · 阻断项 0</dd>
        ${p.estimate ? `<dt>预计耗时</dt><dd>${esc(p.estimate.totalMinutes)} 分钟（单 Agent 串行；4h immediate 仅为异常宽限）</dd>` : ''}
        <dt>previewHash</dt><dd class="mono">${esc(p.previewHash)}</dd>
      </dl>
      <div class="warn-item" style="margin-top:10px">点击确认后将依次调用：创建会话 → 确认 → 启动并物化真实任务。</div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" data-close>取消</button>
      <button type="button" class="btn btn-primary" data-action="confirm-start">确认并启动</button>
    </div>`, true);
}

async function confirmStartPlan() {
  const p = state.planPreview;
  if (!p || !planIsFresh()) {
    closeModal();
    toast('预演已过期，请重新预演', 'error');
    return;
  }
  closeModal();
  const immediate = Boolean(state.planNow);
  state.startBusy = true;
  renderPlanPreviewArea();
  const body = { ...currentPlanBody(false), makeupDramas: Number(state.makeupChoice) || 0, previewHash: p.previewHash };
  let sessionId = null;
  try {
    const created = await api('/api/sessions', { method: 'POST', body, timeout: 90000 });
    sessionId = created.session?.id || created.id;
    if (!sessionId) throw new Error('创建会话未返回 sessionId');
    await api(`/api/sessions/${encodeURIComponent(sessionId)}/approve`, {
      method: 'POST',
      body: { makeupChoice: Number(state.makeupChoice) || 0, previewHash: p.previewHash },
      timeout: 90000,
    });
    const launched = await api(`/api/sessions/${encodeURIComponent(sessionId)}/launch`, { method: 'POST', body: {}, timeout: 90000 });
    let immediateResult = null;
    if (immediate) {
      try {
        immediateResult = await api(`/api/sessions/${encodeURIComponent(sessionId)}/run-now`, { method: 'POST', body: {}, timeout: 90000 });
      } catch (error) {
        toast(`已启动，但转立即执行失败：${error.message || '未知错误'}`, 'error');
      }
    }
    state.lastStartResult = {
      sessionId,
      materializedJobs: Number(launched.materializedJobs || 0),
      immediate: immediateResult,
      detail: launched,
      at: new Date().toISOString(),
    };
    state.activeSessionId = sessionId;
    state.planPreview = null;
    state.planPreviewBody = null;
    state.planNow = false;
    state.makeupChoice = 0;
    state.startBusy = false;
    toast(`已启动：真实物化任务 ${state.lastStartResult.materializedJobs} 个${immediateResult ? `，已转立即队列 ${immediateResult.shifted} 条` : ''}`, 'success');
    renderPlanPreviewArea();
    try {
      await loadPlanSessionExtras(sessionId);
    } catch {
      /* 排期读取失败不覆盖已成功的启动结果 */
    }
    const box = $('#plan-session');
    if (box) box.innerHTML = renderPlanSessionHtml();
    try {
      await loadPlan();
    } catch {
      /* 列表刷新失败不覆盖已成功的启动结果 */
    }
  } catch (error) {
    state.startBusy = false;
    state.lastStartResult = {
      sessionId,
      error: { code: error.code || 'ERROR', message: error.message || '启动失败' },
      at: new Date().toISOString(),
    };
    if (sessionId) state.activeSessionId = sessionId;
    renderPlanPreviewArea();
    const box = $('#plan-session');
    if (box) box.innerHTML = renderPlanSessionHtml();
    toast(error.message || '启动失败', 'error');
  }
}

/* ================= 余额发布 ================= */
function openBalanceChooser() {
  const q = state.quota;
  if (!q) {
    toast('余额数据尚未加载，请先刷新发布任务页', 'error');
    return;
  }
  const options = safeArr(q.topupOptions);
  openModal(`<div class="modal-head"><div><div class="modal-title">余额发布 · ${esc(langLabel(q.language))}</div><div class="modal-subtitle">历史剩余 / 今日未使用存量 / 账号容量；不要求今日基准计划</div></div><button type="button" class="modal-close" data-close>×</button></div>
    <div class="modal-body">
      <div class="hint" style="margin-bottom:8px">账号 ${esc(q.accounts?.length ?? 0)} 个 · 可用存量 ${esc(q.stock?.dramaCount ?? 0)} 部 · 今日已占 ${esc(q.totals?.occupiedClips ?? 0)} 条</div>
      <div class="grid grid-2">
        ${options.map((opt) => `<div class="option-card ${opt.available ? '' : 'disabled'}">
          <div class="chip-row"><strong>${esc(opt.label || `每账号加发 ${opt.extraDramas} 部`)}</strong>${opt.available ? '<span class="lang-chip ok">可执行</span>' : '<span class="lang-chip danger">不可用</span>'}</div>
          <div class="hint" style="margin:5px 0">新增任务 ${esc(opt.totalExtraTasks ?? 0)} 个 / ${esc(opt.totalExtraClips ?? 0)} 条</div>
          ${safeArr(opt.blockers).length ? `<div class="warn-item">${esc(safeArr(opt.blockers).map((b) => b.message || b.code).join('；'))}</div>` : ''}
          <button type="button" class="btn ${opt.available ? 'btn-primary' : 'btn-ghost'} btn-sm" data-action="apply-topup" data-choice="${esc(opt.extraDramas)}" ${opt.available ? '' : 'disabled'}>选择</button>
        </div>`).join('') || '<div class="empty">暂无可用余额方案</div>'}
      </div>
      <div class="hint" style="margin-top:8px">余额发布是独立批次：不伪造今日基准，也不移动已有计划。</div>
    </div>
    <div class="modal-foot"><button type="button" class="btn btn-ghost" data-close>关闭</button></div>`, true);
}

/* ================= 今日额度加发 ================= */
function openTopupConfirm(choice) {
  const q = state.quota;
  const opt = safeArr(q?.topupOptions).find((o) => Number(o.extraDramas) === Number(choice));
  if (!q || !opt) {
    toast('当前额度数据不可用', 'error');
    return;
  }
  if (!opt.available) {
    toast(safeArr(opt.blockers).map((b) => b.message || b.code).join('；') || '该方案不可用', 'error');
    return;
  }
  openModal(`<div class="modal-head"><div><div class="modal-title">确认加发 ${esc(opt.extraDramas)} 部（仅用今日未使用存量）</div><div class="modal-subtitle">${esc(langLabel(q.language))} · ${esc(q.date)} · 不会移动/覆盖已有计划</div></div><button type="button" class="modal-close" data-close>×</button></div>
    <div class="modal-body">
      <dl class="kv">
        <dt>加发方案</dt><dd>${esc(opt.label || `每账号加发 ${opt.extraDramas} 部`)}</dd>
        <dt>新增任务</dt><dd>${esc(opt.totalExtraTasks ?? 0)} 个（${esc(opt.totalExtraClips ?? 0)} 条）</dd>
        <dt>加发后今日</dt><dd>${esc(opt.afterTotals?.tasks ?? 0)} 任务 / ${esc(opt.afterTotals?.occupiedClips ?? 0)} 条</dd>
        <dt>存量来源</dt><dd>${safeArr(q.stock?.dramas).slice(0, opt.extraDramas).map((d) => `${esc(d.dramaKey || d.title || d)}（${esc(d.clips ?? d.clipCount ?? '')} 条）`).join('、') || '今日未使用存量剧'}</dd>
        <dt>optionHash</dt><dd class="mono">${esc(opt.optionHash || '（旧数据无 hash）')}</dd>
      </dl>
      <div class="warn-item" style="margin-top:10px">加发会写入真实计划/任务并占据今日剩余时段；如与当前额度变化冲突，后端将返回 E_PREVIEW_STALE 并拒绝。</div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" data-close>取消</button>
      <button type="button" class="btn btn-primary" data-action="confirm-topup" data-choice="${esc(opt.extraDramas)}" data-hash="${esc(opt.optionHash || '')}">确认加发</button>
    </div>`, true);
}

async function confirmTopup(choice, optionHash) {
  const q = state.quota;
  if (!q || state.topupBusy) return;
  closeModal();
  state.topupBusy = true;
  try {
    const idempotencyKey = `topup-${q.date}-${q.language}-${choice}-${(crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`)}`;
    const data = await api('/api/quota/today/topup', {
      method: 'POST',
      body: {
        date: q.date,
        language: q.language,
        languages: [q.language],
        extraDramas: Number(choice),
        choice: Number(choice),
        previewHash: optionHash,
        idempotencyKey,
      },
    });
    state.lastTopup = {
      at: new Date().toISOString(),
      date: q.date,
      language: q.language,
      choice: Number(choice),
      result: data,
      idempotent: Boolean(data.idempotent),
    };
    toast(data.idempotent ? '幂等命中：本次未重复加发' : `已加发 ${choice} 部`, 'success');
    if (state.tab === 'plan') await loadPlan();
    else await loadQuota();
  } catch (error) {
    toast(error.message || '加发失败', 'error');
    if (String(error.code || '').includes('STALE')) {
      await loadQuota().catch(() => undefined);
    }
  } finally {
    state.topupBusy = false;
  }
}

/* ================= 素材导入 ================= */
async function syncApexOwnership() {
  if (!state.localHealth) {
    toast('本机助手未连接，无法同步 Apex 清单', 'error');
    return;
  }
  try {
    toast('正在按当前 Apex manifest 同步归属/推广状态…', '');
    const res = await agentFetch('/local/apex/sync', { method: 'POST', body: {} }, 120000);
    toast(`同步完成：${res.total || 0} 条；READY ${res.ready || 0}，STALE ${res.stale || 0}`, 'success');
    await loadMaterials();
  } catch (error) {
    toast(error.message || '同步失败', 'error');
  }
}

async function importMaterialKeys(lang, dramaKey, label) {
  const keys = pendingAssetKeysForLang(lang, dramaKey);
  if (!keys.length) {
    toast('没有待导入的可用分集文件', '');
    return;
  }
  if (!state.localHealth) {
    toast('本机助手未连接，无法导入', 'error');
    return;
  }
  try {
    toast(`正在导入 ${label || langLabel(lang)} ${keys.length} 个文件…`, '');
    const res = await agentFetch('/local/apex/import', { method: 'POST', body: { assetKeys: keys } }, 120000);
    const count = safeArr(res.imported).length || safeArr(res.items).length || keys.length;
    toast(`导入完成：${count} 个文件（仅备料，未发布）`, 'success');
    await loadMaterials();
  } catch (error) {
    toast(error.message || '导入失败', 'error');
  }
}

/* ================= 会话 / 任务详情 / 重绑指引 ================= */
function renderSessionDetailModal(detail, schedule) {
  const session = detail?.session || {};
  const report = detail?.report || session.report || {};
  const events = safeArr(detail?.events);
  const accounts = safeArr(schedule?.accounts);
  const plans = safeArr(detail?.plans);
  const inFlight = safeArr(detail?.inFlight);
  const active = ['PREVIEWED', 'APPROVED', 'PAUSED', 'RUNNING'].includes(String(session.status || ''));
  const res = session.result || {};
  return `<div class="modal-head">
      <div><div class="modal-title">会话详情 · ${esc(session.name || session.id || '')}</div><div class="modal-subtitle"><span class="mono">${esc(session.id || '')}</span> · ${esc(session.timezone || '')}</div></div>
      <button type="button" class="modal-close" data-close>×</button>
    </div>
    <div class="modal-body">
      <dl class="kv">
        <dt>状态</dt><dd>${badge(session.status)}</dd>
        <dt>计划</dt><dd>${esc(session.request?.planDays ?? session.days ?? session.plan_days ?? '-')} 天 × 每天 ${esc(session.request?.dramasPerDay ?? session.dramas_per_day ?? '-')} 部 · 补发 ${esc(session.makeupChoice ?? session.makeup_choice ?? 0)} 部</dd>
        <dt>创建/启动</dt><dd>${fmtTime(session.createdAt || session.created_at)} / ${fmtTime(session.startedAt || session.started_at)}</dd>
        <dt>预演哈希</dt><dd class="mono">${esc(session.preview?.previewHash || session.preview_hash || session.previewHash || '-')}</dd>
        <dt>物化任务</dt><dd>${esc(res.materializedJobs ?? session.totals?.matrixTasksScheduled ?? session.materialized_jobs ?? '-')}${session.stopReason || session.stop_reason ? ` · 停止原因 ${esc(session.stopReason || session.stop_reason)}` : ''}</dd>
        <dt>错误</dt><dd>${session.error?.code || session.error?.message || session.error_code || session.error_message ? `<span style="color:#fecaca">${esc(session.error?.code || session.error_code || '')} ${esc(session.error?.message || session.error_message || '')}</span>` : '-'}</dd>
      </dl>
      ${plans.length ? `<div class="hint" style="margin-top:8px">关联计划记录：${plans.map((p) => `<span class="mono">${esc(p.id || p)}</span>`).join('、')}</div>` : ''}
      ${inFlight.length ? `<div class="warn-item" style="margin-top:10px"><strong>停止中 / 上传中任务 ${inFlight.length} 条</strong><div class="hint">正在上传的任务会完成当前上传后停止后续，不会中途打断提交。</div>${inFlight.map((j) => `<div class="small"><span class="mono">${esc(j.id)}</span> · ${esc(j.accountLabel || j.accountId || '')} · ${esc(j.status)} · ${esc(j.step || '')}${j.cancelRequested ? ' · 已标记停止' : ''}</div>`).join('')}</div>` : ''}
      <h3 style="margin:14px 0 6px">报告摘要（真实数据）</h3>
      <pre class="mono" style="max-height:180px;overflow:auto;background:rgba(7,11,20,0.55);padding:10px;border-radius:10px">${esc(JSON.stringify({ totals: session.report?.totals, reportTotals: report.totals, byLanguage: session.report?.byLanguage || report.byLanguage, byDate: session.report?.byDate || report.byDate, byAccount: session.report?.byAccount || report.byAccount }, null, 1))}</pre>
      <h3 style="margin:14px 0 6px">排期时间线（${accounts.length} 账号）</h3>
      ${
        accounts.length
          ? `<div class="scroll-x" style="max-height:280px;overflow:auto"><table class="queue-table"><thead><tr><th>账号</th><th>平台/矩阵</th><th>日期</th><th>时段/北京</th><th>状态</th><th>素材</th><th>任务</th></tr></thead><tbody>
              ${accounts
                .flatMap((acc) =>
                  Object.entries(acc.byDate || {}).flatMap(([date, slots]) =>
                    safeArr(slots).slice(0, 40).map((slot) => `<tr>
                      <td class="small">${esc(acc.accountLabel || acc.accountId)}</td>
                      <td class="small">${esc(platformLabel(acc.platform))}<div class="hint">${esc(slot.matrixLabel || '')}</div></td>
                      <td class="small">${esc(date)}</td>
                      <td class="small">${esc(slot.slotTime || fmtInTz(slot.publishAt, session.timezone || 'Asia/Shanghai'))} → 北京 ${fmtInTz(slot.publishAt, 'Asia/Shanghai')}</td>
                      <td>${badge(slot.status)}</td>
                      <td class="small">${esc(slot.contentTitle || slot.contentId || '-')}</td>
                      <td class="mono small">${esc(slot.jobId || '-')}</td>
                    </tr>`)
                  )
                )
                .join('')}
            </tbody></table></div>`
          : `<div class="empty">无排期记录。</div>`
      }
      <h3 style="margin:14px 0 6px">事件（${events.length}）</h3>
      ${
        events.length
          ? `<div class="scroll-x" style="max-height:160px;overflow:auto"><table class="queue-table"><thead><tr><th>时间</th><th>级别</th><th>步骤</th><th>消息</th></tr></thead><tbody>
              ${events.slice(-60).map((ev) => `<tr><td class="small">${fmtTime(ev.created_at || ev.createdAt)}</td><td>${esc(ev.level || '')}</td><td>${esc(ev.step || '')}</td><td class="small">${esc(ev.message || '')}</td></tr>`).join('')}
            </tbody></table></div>`
          : `<div class="empty">暂无事件。</div>`
      }
    </div>
    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" data-close>关闭</button>
      ${active && session.id ? `<button type="button" class="btn btn-ghost" data-action="stop-session" data-id="${esc(session.id)}">停止会话</button>` : ''}
      <button type="button" class="btn btn-primary" data-goto="reports">去执行</button>
    </div>`;
}

function openStopConfirm(sessionId) {
  if (!sessionId) return;
  openModal(`<div class="modal-head"><div><div class="modal-title">确认停止会话</div><div class="modal-subtitle mono">${esc(sessionId)}</div></div><button type="button" class="modal-close" data-close>×</button></div>
    <div class="modal-body">
      <div class="warn-item">停止后：<strong>等待中</strong>任务将立即取消；<strong>正在上传</strong>的任务会完成当前上传后停止后续，不会中途打断已开始的提交。</div>
      <div class="hint" style="margin-top:8px">停止不会删除历史记录与执行记录；如需重新发布请重新预演并创建会话。</div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn btn-ghost" data-close>取消</button>
      <button type="button" class="btn btn-primary" data-action="confirm-stop" data-id="${esc(sessionId)}">确认停止</button>
    </div>`, true);
}

async function executeSessionNow(sessionId) {
  if (!sessionId) return;
  toast('正在把本次 PENDING 任务转入立即队列…', '');
  const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/run-now`, {
    method: 'POST',
    body: {},
    timeout: 90000,
  });
  toast(`已转立即队列：${data.shifted || 0} 条，按 ${data.staggerMinutes || 3} 分钟/账号错峰`, 'success');
  await loadPlan();
}

async function stopSessionFlow(sessionId) {
  if (!sessionId) return;
  closeModal();
  toast('正在请求停止会话…', '');
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST', body: {}, timeout: 60000 });
    state.lastStopResult = { sessionId, stopSummary: data.stopSummary || {}, detail: data, at: new Date().toISOString() };
    if (state.lastStartResult && state.lastStartResult.sessionId === sessionId) {
      state.lastStartResult = { ...state.lastStartResult, detail: data };
    } else {
      state.lastStartResult = { sessionId, materializedJobs: state.lastStartResult?.materializedJobs ?? 0, detail: data, at: new Date().toISOString() };
    }
    if (state.activeSessionId === sessionId) state.activeSessionId = null;
    const s = data.stopSummary || {};
    toast(`已停止：等待中取消 ${s.pendingCancelled ?? 0} 条，上传中标记停止 ${s.inFlightMarked ?? 0} 条`, 'success');
    if (state.tab === 'plan') {
      try {
        await loadPlanSessionExtras(sessionId);
      } catch {
        /* ignore */
      }
      renderPlanPreviewArea();
      const box = $('#plan-session');
      if (box) box.innerHTML = renderPlanSessionHtml();
      await loadPlan().catch(() => undefined);
    } else if (state.tab === 'reports') {
      await loadReports();
    } else {
      await refreshActive(false);
    }
  } catch (error) {
    toast(error.message || '停止会话失败', 'error');
  }
}

async function openSessionDetail(sessionId) {
  openModal(`<div class="modal-head"><div><div class="modal-title">会话详情</div><div class="modal-subtitle">加载中…</div></div><button type="button" class="modal-close" data-close>×</button></div><div class="modal-body"><div class="empty">正在读取 /api/sessions/${esc(sessionId)}…</div></div>`, true);
  try {
    const [detail, schedule] = await Promise.all([
      api(`/api/sessions/${encodeURIComponent(sessionId)}`),
      api(`/api/sessions/${encodeURIComponent(sessionId)}/schedule`).catch(() => null),
    ]);
    openModal(renderSessionDetailModal(detail, schedule), true);
  } catch (error) {
    openModal(`<div class="modal-head"><div><div class="modal-title">会话详情</div></div><button type="button" class="modal-close" data-close>×</button></div><div class="modal-body"><div class="empty">加载失败：${esc(error.message || '未知错误')}</div></div><div class="modal-foot"><button type="button" class="btn btn-ghost" data-close>关闭</button></div>`, true);
  }
}

async function openJobDetail(jobId) {
  openModal(`<div class="modal-head"><div><div class="modal-title">任务详情</div><div class="modal-subtitle mono">${esc(jobId)}</div></div><button type="button" class="modal-close" data-close>×</button></div><div class="modal-body"><div class="empty">正在读取任务与事件…</div></div>`, true);
  try {
    const data = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
    const j = data.job || {};
    const events = safeArr(data.events);
    const evidence = safeArr(data.evidence);
    const submissions = safeArr(data.submissions);
    const attempts = Math.max(Number(j.attempt || 0), submissions.length);
    const canConfirm = ['NEEDS_MANUAL', 'UNVERIFIED'].includes(String(j.status || ''));
    openModal(`<div class="modal-head">
        <div><div class="modal-title">任务详情 · ${esc(j.id)}</div><div class="modal-subtitle">${esc(j.accountLabel || j.accountId || '')} · ${esc(platformLabel(j.platform))} · ${badge(j.status)}</div></div>
        <button type="button" class="modal-close" data-close>×</button>
      </div>
      <div class="modal-body">
        <dl class="kv">
          <dt>状态/步骤</dt><dd>${badge(j.status)} ${esc(j.step || '')} ${j.progress ? `· ${j.progress}%` : ''}</dd>
          <dt>素材</dt><dd>${esc(j.dramaKey || '-')} · EP${esc(j.contentEpisode ?? '?')} · ${esc(j.contentTitle || j.contentId || '-')}</dd>
          <dt>账号/目标</dt><dd>${esc(j.accountLabel || j.accountId || '-')} ${j.accountTargetId ? `<span class="hint">(${esc(j.accountTargetId)})</span>` : ''}</dd>
          <dt>会话/计划</dt><dd><span class="mono">${esc(j.sessionId || '-')}</span> / <span class="mono">${esc(j.planId || '-')}</span></dd>
          <dt>可见性/排程</dt><dd>${esc(j.visibility || '-')} · 原生排程 ${j.nativeSchedule ? '是' : '否'} · 时段 ${esc(j.slotTime || '-')}</dd>
          <dt>时间</dt><dd>创建 ${fmtTime(j.createdAt)} · 开始 ${fmtTime(j.startedAt)} · 完成 ${fmtTime(j.finishedAt)} · 发布时刻 ${fmtTime(j.publishAt)}</dd>
          <dt>重试/结果</dt><dd>attempt ${esc(j.attempt ?? 0)} · ${j.resultUrl ? `<a href="${esc(j.resultUrl)}" target="_blank" rel="noopener noreferrer">${esc(j.resultUrl)}</a>` : '无结果链接'}</dd>
          <dt>失败原因</dt><dd>${j.errorCode || j.errorMessage ? `<span style="color:#fecaca">${esc(j.errorCode || '')}：${esc(j.errorMessage || '')}</span>` : '-'}</dd>
          <dt>消息</dt><dd class="small">${esc(j.message || '-')}</dd>
          <dt>提交/幂等</dt><dd>attempt ${esc(j.attempt ?? 0)} · 提交次数 ${esc(submissions.length)} · lastSubmitAt ${fmtTime(j.lastSubmitAt)}${j.platformPostId ? ` · postId <span class="mono">${esc(j.platformPostId)}</span>` : ''}</dd>
          <dt>媒体/裁剪</dt><dd>${j.media ? `<pre class="mono small" style="white-space:pre-wrap;background:rgba(7,11,20,.35);padding:8px;border-radius:8px">${esc(JSON.stringify(j.media, null, 1))}</pre>` : '未记录'}</dd>
          <dt>回读/确认</dt><dd>${j.readback ? `<pre class="mono small" style="white-space:pre-wrap;background:rgba(7,11,20,.35);padding:8px;border-radius:8px">${esc(JSON.stringify(j.readback, null, 1))}</pre>` : '未记录'}${j.confirmedAt ? `<div class="hint">人工确认：${fmtTime(j.confirmedAt)} / ${esc(j.confirmedBy || '')} / ${esc(j.confirmNote || '')}</div>` : ''}</dd>
          <dt>等待时间</dt><dd>queueWait ${esc(Math.round(Number(j.queueWaitMs || 0) / 60000))}m · platformWait ${esc(Math.round(Number(j.platformWaitMs || 0) / 60000))}m</dd>
        </dl>
        ${attempts > 1 ? `<div class="badbox">重复提交告警：该任务尝试 ${attempts} 次（平台提交记录 ${submissions.length} 条）。未核对已发/删除重复帖前，不要再次重试。</div>` : ''}
        ${submissions.length ? `<h3 style="margin:14px 0 6px">平台提交记录（${submissions.length}）</h3><div class="scroll-x" style="max-height:200px;overflow:auto"><table class="queue-table"><thead><tr><th>attempt</th><th>状态</th><th>链接/postId</th><th>提交时间</th><th>完成</th><th>错误</th></tr></thead><tbody>${submissions.map((s) => `<tr><td>${esc(s.attempt)}</td><td>${badge(s.status)}</td><td class="small">${s.result_url ? `<a href="${esc(s.result_url)}" target="_blank" rel="noopener noreferrer">${esc(s.result_url)}</a>` : '-'}${s.platform_post_id ? `<div class="mono hint">${esc(s.platform_post_id)}</div>` : ''}</td><td class="small">${fmtTime(s.submitted_at)}</td><td class="small">${fmtTime(s.finished_at)}</td><td class="small">${esc(s.error_code || '')}</td></tr>`).join('')}</tbody></table></div>` : ''}
        <h3 style="margin:14px 0 6px">事件记录（${events.length}）</h3>
        ${
          events.length
            ? `<div class="scroll-x" style="max-height:200px;overflow:auto"><table class="queue-table"><thead><tr><th>时间</th><th>级别</th><th>步骤</th><th>消息</th></tr></thead><tbody>
                ${events.map((ev) => `<tr><td class="small">${fmtTime(ev.created_at || ev.createdAt)}</td><td>${esc(ev.level || '')}</td><td>${esc(ev.step || '')}</td><td class="small">${esc(ev.message || '')}</td></tr>`).join('')}
              </tbody></table></div>`
            : `<div class="empty">暂无事件。</div>`
        }
        <h3 style="margin:14px 0 6px">证据（${evidence.length}）</h3>
        ${evidence.length ? `<div class="small">${evidence.map((e) => `<span class="ep-chip">${esc(e.type || '')} ${fmtSize(e.size)} ${fmtTime(e.created_at || e.createdAt)}</span>`).join('')}</div>` : `<div class="hint">暂无证据文件。</div>`}
      </div>
      <div class="modal-foot">
        ${canConfirm ? `<button type="button" class="btn btn-primary" data-action="confirm-published" data-job="${esc(j.id)}">确认已发布</button>
        <button type="button" class="btn btn-ghost" data-action="confirm-not-published" data-job="${esc(j.id)}">确认未发布/可重试</button>` : ''}
        ${['FAILED','NEEDS_MANUAL','NEEDS_LOGIN','UNVERIFIED'].includes(String(j.status || '')) ? `<button type="button" class="btn btn-ghost" data-action="retry-job" data-job="${esc(j.id)}">重试（幂等检查）</button>` : ''}
        <button type="button" class="btn btn-ghost" data-close>关闭</button>
      </div>`, true);
  } catch (error) {
    openModal(`<div class="modal-head"><div><div class="modal-title">任务详情</div><div class="modal-subtitle mono">${esc(jobId)}</div></div><button type="button" class="modal-close" data-close>×</button></div><div class="modal-body"><div class="empty">加载失败：${esc(error.message || '未知错误')}</div></div><div class="modal-foot"><button type="button" class="btn btn-ghost" data-close>关闭</button></div>`, true);
  }
}

async function retryJobIdempotent(jobId) {
  if (!jobId) return;
  const reason = window.prompt('重试原因（系统会先检查已发/覆盖/postId，禁止重复上传）', '运营重试') || '';
  if (!reason) return;
  if (!window.confirm('重试会重新提交到平台；系统只会在未发现已发记录时执行。确认继续？')) return;
  try {
    const res = await api(`/api/jobs/${encodeURIComponent(jobId)}/retry`, {
      method: 'POST',
      body: { confirm: true, reason, operator: state.me?.username || 'admin' },
      timeout: 60000,
    });
    toast(`已进入重试队列${res.sessionRestored ? '（会话已恢复 RUNNING）' : ''}`, 'success');
    await openJobDetail(jobId);
  } catch (error) {
    toast(error.message || '重试失败', 'error');
  }
}

async function confirmJobPublished(jobId) {
  if (!jobId) return;
  const url = window.prompt('请输入该平台真实帖子/视频链接（不能是主页链接）');
  if (!url) return;
  const note = window.prompt('确认备注（例如人工核对到的帖子/负责人）', '人工确认已发布') || '';
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}/confirm-published`, { method: 'POST', body: { url, note, operator: state.me?.username || 'admin' }, timeout: 60000 });
    toast('已确认发布：job→SUCCESS、覆盖已写入、清理将按规则解锁', 'success');
    await openJobDetail(jobId);
  } catch (error) {
    toast(error.message || '确认发布失败', 'error');
  }
}

async function confirmJobNotPublished(jobId) {
  if (!jobId) return;
  const note = window.prompt('确认未发布备注', '人工核对未发布，可重新尝试') || '';
  if (!note) return;
  if (!window.confirm('确认未发布？该动作会把任务置为 FAILED，之后可走官方重试；不会删除任何平台内容。')) return;
  try {
    await api(`/api/jobs/${encodeURIComponent(jobId)}/confirm-not-published`, { method: 'POST', body: { note, operator: state.me?.username || 'admin' }, timeout: 60000 });
    toast('已标记未发布；现在可以重试（会自动检查重复）', 'success');
    await openJobDetail(jobId);
  } catch (error) {
    toast(error.message || '标记失败', 'error');
  }
}

function openRebindGuide() {
  openModal(`<div class="modal-head"><div><div class="modal-title">矩阵告警重绑指引（PENDING_REVIEW / UNBOUND / FB 目标非法）</div><div class="modal-subtitle">操作后由云端 reconcile 重新判定席位状态</div></div><button type="button" class="modal-close" data-close>×</button></div>
    <div class="modal-body">
      <ol class="small" style="margin:0;padding-left:18px;line-height:2">
        <li><strong>PENDING_REVIEW / UNBOUND</strong>：在本机 Chrome 打开对应平台账号，通过扩展重新登录/绑定目标账号。</li>
        <li><strong>FB 非法目标</strong>：Facebook 席位必须绑定公共主页 <span class="mono">page/&lt;数字ID&gt;</span>，不能是个人号、me、photo、reel 等保留路径。扩展 v2.2.10 已强制页面 ID 读取。</li>
        <li><strong>X / Instagram 改名</strong>：X 席位 LIKEUdrama 与账号名一致；Instagram 为 LIKEU_es 同一账号。</li>
        <li>绑定完成后，在「系统 → 账号与矩阵」点击 <strong>矩阵对账（reconcile）</strong>，确认 ACTIVE 席位 = 总席位、UNBOUND / PENDING_REVIEW / CHECK_FAILED 均为 0。</li>
        <li>扩展要求版本 ≥ 2.2.10；本机 17892 /local/health 可查看实际版本。</li>
      </ol>
    </div>
    <div class="modal-foot"><button type="button" class="btn btn-ghost" data-close>关闭</button><button type="button" class="btn btn-primary" data-goto="system">去账号与矩阵</button></div>`, true);
}

async function reconcileMatrix() {
  try {
    toast('正在对账…', '');
    const data = await api('/api/account-matrix/reconcile', { method: 'POST', body: {} });
    state.reconcileResult = data.result || data.reconcile || data || {};
    toast(`对账完成：ACTIVE ${state.reconcileResult.states?.ACTIVE ?? state.reconcileResult.ACTIVE ?? '-'}`, 'success');
    await loadSystem();
  } catch (error) {
    toast(error.message || '对账失败', 'error');
  }
}

async function refreshLocalOnly() {
  const [lh, st] = await Promise.all([safeAgent('/local/health'), safeAgent('/local/storage/status')]);
  state.localHealth = lh;
  state.storage = st;
  if (state.tab === 'materials') {
    state.catalog = await safeAgent('/local/apex/catalog', 8000);
    state.supply = await safeAgent('/local/apex/supply/overview', 8000);
    state.supplyCloud = await api('/api/supply').catch(() => state.supplyCloud);
  }
  if (state.tab === 'workbench') renderWorkbench();
  else if (state.tab === 'system') renderSystem();
  else if (state.tab === 'materials') renderMaterials();
  toast(lh ? '本机数据已刷新' : '本机助手未连接', lh ? 'success' : 'error');
}

async function startSupplyPrep(category, defaultCount = 1) {
  const cat = String(category || '').toLowerCase();
  const label = langLabel(cat);
  const raw = window.prompt(`给${label}线补多少部？（建议 1–5 部，按整剧下载，最多 50 部）`, String(Math.max(1, Number(defaultCount) || 1)));
  if (raw === null) return;
  const dramas = Math.max(1, Math.min(50, Math.trunc(Number(raw) || 1)));
  toast(`正在为${label}补 ${dramas} 部（生产 owner op_001）…`, '');
  const result = await agentFetch('/local/apex/supply/prep', {
    method: 'POST',
    body: {
      category: cat,
      language: cat,
      dramas,
      sectionsPerDrama: 0,
      allowClaimNew: true,
      maxImport: 200,
    },
  }, 30000);
  toast(result.started ? `已提交补货：${label} ${dramas} 部` : (result.state?.message || '补货任务已在运行'), result.started ? 'success' : '');
  if (state.tab === 'materials') await loadMaterials();
  else await loadTab(state.tab);
}

async function showSupplyCatalog(category) {
  const cat = String(category || '').toLowerCase();
  openModal(`<div class="modal-head"><div><div class="modal-title">${esc(langLabel(cat))} · 可下载素材</div><div class="modal-subtitle">ApexSlide 目录（只读）</div></div><button type="button" class="modal-close" data-close>×</button></div><div class="modal-body"><div class="empty">正在读取…</div></div>`, true);
  try {
    const data = await agentFetch(`/local/apex/supply/catalog?category=${encodeURIComponent(cat)}&page=1`, {}, 20000);
    const items = safeArr(data.items);
    openModal(`<div class="modal-head"><div><div class="modal-title">${esc(langLabel(cat))} · 可下载素材</div><div class="modal-subtitle">共 ${esc(data.total ?? items.length)} 部 · 第 ${esc(data.page || 1)} 页</div></div><button type="button" class="modal-close" data-close>×</button></div>
      <div class="modal-body"><div class="scroll-x"><table class="queue-table"><thead><tr><th>剧名</th><th>平台</th><th>源</th><th>分集</th></tr></thead><tbody>
      ${items.map((it) => `<tr><td><strong>${esc(it.name || it.name_cn || it.base_id)}</strong><div class="hint">${esc(it.base_id || '')}</div></td><td>${esc(it.source || '')}</td><td>${esc(it.lang || '')}</td><td>${esc(it.sections_total ?? it.sections_ready ?? '-')}</td></tr>`).join('') || '<tr><td colspan="4"><div class="empty">暂无</div></td></tr>'}
      </tbody></table></div></div>
      <div class="modal-foot"><button type="button" class="btn btn-ghost" data-close>关闭</button></div>`, true);
  } catch (error) {
    openModal(`<div class="modal-head"><div class="modal-title">读取失败</div></div><div class="modal-body"><div class="empty">${esc(error.message || '未知错误')}</div></div>`, true);
  }
}

/* ================= 动作与事件 ================= */
async function handleAction(action, ds, el) {
  try {
    switch (action) {
      case 'refresh':
        if (el && el.tagName === 'BUTTON') el.disabled = true;
        await refreshActive(false);
        return;
      case 'refresh-local':
        await refreshLocalOnly();
        return;
      case 'apex-sync':
        await syncApexOwnership();
        return;
      case 'preview-plan':
        onPlanFormMutated();
        await runPlanPreview(false);
        return;
      case 'reset-plan':
        state.planPreview = null;
        state.planPreviewBody = null;
        state.makeupChoice = 0;
        state.planSeq = (state.planSeq || 0) + 1;
        renderPlanPreviewArea();
        return;
      case 'start-plan':
        openStartPlanConfirm();
        return;
      case 'confirm-start':
        await confirmStartPlan();
        return;
      case 'quota-lang':
        state.quotaLang = ds.lang || 'th';
        state.topupChoice = 0;
        state.lastTopup = null;
        const contentQ = $('#content');
        if (contentQ) contentQ.innerHTML = '<div class="empty">正在加载余额…</div>';
        await loadQuota();
        return;
      case 'balance-open':
        openBalanceChooser();
        return;
      case 'plan-mode': {
        const mode = String(ds.mode || 'schedule');
        state.planNow = false;
        if (mode === 'today') {
          state.planForm.startDate = state.quota?.date || localTodayShanghai();
          state.planForm.planDays = 1;
          state.planSeq = (state.planSeq || 0) + 1;
          renderPlan();
          toast('已设为今天发布（使用今天最早空闲时段）', 'success');
        } else {
          toast('当前任务单按未来定时处理；可在参数区选择开始日期', '');
        }
        return;
      }
      case 'plan-now': {
        state.planNow = true;
        state.planForm.startDate = state.quota?.date || localTodayShanghai();
        state.planForm.planDays = 1;
        state.planPreview = null;
        state.planPreviewBody = null;
        state.planSeq = (state.planSeq || 0) + 1;
        renderPlan();
        toast('已选择立即发布：预演 → 启动后将自动按账号错峰立即执行', 'success');
        return;
      }
      case 'run-session-now':
        await executeSessionNow(ds.id);
        return;
      case 'apply-topup':
        openTopupConfirm(Number(ds.choice));
        return;
      case 'confirm-topup':
        await confirmTopup(Number(ds.choice), ds.hash || '');
        return;
      case 'materials-import-lang':
        await importMaterialKeys(ds.lang, '', langLabel(ds.lang));
        return;
      case 'materials-import-drama':
        await importMaterialKeys(ds.lang, ds.drama, `${langLabel(ds.lang)} ${ds.drama}`);
        return;
      case 'supply-prep':
        await startSupplyPrep(ds.cat, ds.need);
        return;
      case 'supply-catalog':
        await showSupplyCatalog(ds.cat);
        return;
      case 'open-session':
        await openSessionDetail(ds.id);
        return;
      case 'stop-session':
        openStopConfirm(ds.id);
        return;
      case 'confirm-stop':
        await stopSessionFlow(ds.id);
        return;
      case 'open-job':
        await openJobDetail(ds.job);
        return;
      case 'confirm-published':
        await confirmJobPublished(ds.job);
        return;
      case 'confirm-not-published':
        await confirmJobNotPublished(ds.job);
        return;
      case 'retry-job':
        await retryJobIdempotent(ds.job);
        return;
      case 'report-tab':
        state.reportTab = ds.reportTab || 'jobs';
        renderReports();
        return;
      case 'report-reset':
        state.reportFilter = { sessionId: '', date: '', language: '', platform: '', account: '', status: '' };
        await loadReports();
        return;
      case 'system-section':
        state.systemSection = ds.section || 'devices';
        renderSystem();
        return;
      case 'system-reconcile':
        await reconcileMatrix();
        return;
      case 'rebind-guide':
        openRebindGuide();
        return;
      default:
        return;
    }
  } catch (error) {
    toast(error.message || '操作失败', 'error');
  } finally {
    if (el && el.tagName === 'BUTTON' && action === 'refresh') el.disabled = false;
  }
}

async function onReportFilterChange() {
  const f = {
    sessionId: $('#rf-session')?.value || '',
    date: $('#rf-date')?.value || '',
    language: $('#rf-language')?.value || '',
    platform: $('#rf-platform')?.value || '',
    account: $('#rf-account')?.value || '',
    status: $('#rf-status')?.value || '',
  };
  const sessionChanged = (state.reportFilter?.sessionId || '') !== f.sessionId;
  state.reportFilter = f;
  if (sessionChanged) {
    await loadReports();
  } else {
    renderReports();
  }
}

function bindContentEvents() {
  const content = $('#content');
  if (!content) return;
  const onPlanMutate = (e) => {
    if (e.target.closest('#pl-name,#pl-start,#pl-days,#pl-perday,#plan-langs')) onPlanFormMutated();
  };
  content.addEventListener('input', onPlanMutate);
  content.addEventListener('change', async (e) => {
    if (e.target.matches('input[name="pl-makeup"]')) {
      if (e.target.disabled) return;
      state.makeupChoice = Number(e.target.value) || 0;
      state.planSeq = (state.planSeq || 0) + 1;
      await runPlanPreview(true);
      return;
    }
    if (e.target.closest('#pl-name,#pl-start,#pl-days,#pl-perday,#plan-langs')) {
      onPlanFormMutated();
      return;
    }
    if (e.target.id && ['rf-session', 'rf-date', 'rf-language', 'rf-platform', 'rf-account', 'rf-status'].includes(e.target.id)) {
      await onReportFilterChange();
    }
  });
}

async function doLogin(event) {
  event.preventDefault();
  const username = $('#login-username')?.value?.trim() || '';
  const password = $('#login-password')?.value || '';
  const errBox = $('#login-error');
  const btn = $('#login-submit');
  if (errBox) {
    errBox.textContent = '';
    errBox.classList.add('hidden');
  }
  if (!username || !password) {
    if (errBox) {
      errBox.textContent = '请输入用户名和密码';
      errBox.classList.remove('hidden');
    }
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const data = await api('/api/auth/login', { method: 'POST', body: { username, password } });
    state.me = data.user || { username };
    if ($('#login-password')) $('#login-password').value = '';
    showApp();
  } catch (error) {
    if (errBox) {
      errBox.textContent = error.message || '登录失败';
      errBox.classList.remove('hidden');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function doLogout() {
  try {
    await api('/api/auth/logout', { method: 'POST', body: {} });
  } catch {
    /* 忽略注销网络错误 */
  }
  state.me = null;
  stopPolling();
  closeModal();
  showLogin();
}

function bindGlobalEvents() {
  document.addEventListener('click', async (e) => {
    const nav = e.target.closest('#side-nav .nav-item');
    if (nav) {
      await setTab(nav.dataset.tab);
      return;
    }
    const goto = e.target.closest('[data-goto]');
    if (goto) {
      const host = $('#modal-host');
      if (host && !host.classList.contains('hidden')) closeModal();
      await setTab(goto.dataset.goto);
      return;
    }
    if (e.target.closest('[data-close]')) {
      closeModal();
      return;
    }
    const act = e.target.closest('[data-action]');
    if (act) {
      if (act.tagName === 'BUTTON' && act.disabled) return;
      await handleAction(act.dataset.action, act.dataset, act);
      return;
    }
    if (e.target.id === 'modal-host') closeModal();
  });
  const loginForm = $('#login-form');
  if (loginForm) loginForm.addEventListener('submit', doLogin);
  const logout = $('#logout-btn');
  if (logout) logout.addEventListener('click', doLogout);
  const help = $('#help-btn');
  if (help) {
    help.addEventListener('click', () => {
      openModal(`<div class="modal-head"><div><div class="modal-title">操作流程（v1.9）</div><div class="modal-subtitle">内容供应 → 发布任务（定时/当天/余额）→ 执行 → 系统</div></div><button type="button" class="modal-close" data-close>×</button></div>
        <div class="modal-body"><ol class="small" style="margin:0;padding-left:18px;line-height:2">
          <li>内容供应：四类配音库存/链接就绪/本机/导入/覆盖；按缺口补货，不再手工搬运。</li>
          <li>发布任务：定时 / 当天 / 余额三种入口；预演、审阅、启动；缺口可自动补货。</li>
          <li>执行：运行、待处理、发布覆盖、清理；异常动作由服务端动作描述符驱动。</li>
          <li>系统：设备、账号矩阵、FB 目标、平台策略、生产 owner、存储与 cron/扩展健康。</li>
          <li>生产 owner 统一 op_001；admin 仅内部；不再手工 hardlink。</li>
        </ol></div>
        <div class="modal-foot"><button type="button" class="btn btn-primary" data-close>知道了</button></div>`, true);
    });
  }
}

async function init() {
  bindGlobalEvents();
  bindContentEvents();
  await checkAuth();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
