/**
 * StreamX 每日自动运行脚本（S4）
 *   --morning   确保本机助手运行 → 按语言规则自动生成当日发布计划 → 触发物化任务
 *   --evening   生成当日运行日报（异常分类与汇总）→ 可选写入回执 → 可选休眠
 * 配置：%LOCALAPPDATA%\StreamX\ops-config.json（或 STREAMX_OPS_CONFIG 指定路径）
 * 说明：账号需已绑定并标记语言标签；未登录账号会被预检拦截并记录在日报中。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = new Set(process.argv.slice(2));
const mode = args.has('--evening') ? 'evening' : args.has('--report') ? 'report' : 'morning';
const doMorning = mode === 'morning' || args.has('--all');
const doEvening = mode === 'evening' || mode === 'report' || args.has('--all');

const LANG_LABELS = { ja: '日语', th: '泰语', ar: '阿拉伯语', es: '西班牙语', en: '英语' };
const PRIORITY = ['ja', 'th', 'ar', 'es', 'en'];

function expandEnv(value) {
  return String(value || '').replace(/%([^%]+)%/g, (_, name) => process.env[name] || '');
}

const defaultConfigPath = path.join(process.env.LOCALAPPDATA || os.homedir(), 'StreamX', 'ops-config.json');
const configPath = process.env.STREAMX_OPS_CONFIG || defaultConfigPath;

function ensureConfig() {
  if (fs.existsSync(configPath)) {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
  const template = {
    baseUrl: 'https://streamx.cc.cd',
    username: '',
    password: '',
    timezone: 'Asia/Shanghai',
    generatePlans: true,
    materialize: true,
    minGapMinutes: 90,
    minPerDay: 3,
    maxPerDay: 5,
    languages: PRIORITY.filter((c) => c !== 'en').map((code) => ({
      code,
      enabled: code === 'ja',
      mode: 'full_matrix',
      dailyDramas: 2,
      assetsPerDrama: 5,
      copiesPerContent: 2,
      platforms: ['tiktok', 'instagram', 'facebook', 'youtube'],
    })),
    reportDir: path.join(process.env.LOCALAPPDATA || os.homedir(), 'StreamX', 'ops', 'reports'),
    statePath: path.join(process.env.LOCALAPPDATA || os.homedir(), 'StreamX', 'ops', 'state.json'),
    notifyWebhook: '',
    hibernateAfterReport: false,
  };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(template, null, 2), 'utf8');
  console.error(`[ops] 已生成配置模板：${configPath}，请填写控制台账号密码后重试。`);
  return template;
}

const config = ensureConfig();
// 如配置了本地代理且尚未通过环境代理启动，则带代理环境重新执行本脚本（Node 需 NODE_USE_ENV_PROXY=1）
if (config.proxy && process.env.NODE_USE_ENV_PROXY !== '1') {
  const env = {
    ...process.env,
    HTTPS_PROXY: config.proxy,
    HTTP_PROXY: config.proxy,
    NO_PROXY: '127.0.0.1,localhost',
    NODE_USE_ENV_PROXY: '1',
  };
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit', env });
  process.exit(child.status ?? 1);
}
config.baseUrl = String(config.baseUrl || 'https://streamx.cc.cd').replace(/\/+$/, '');
config.reportDir = expandEnv(config.reportDir || path.join(process.env.LOCALAPPDATA || os.homedir(), 'StreamX', 'ops', 'reports'));
config.statePath = expandEnv(config.statePath || path.join(process.env.LOCALAPPDATA || os.homedir(), 'StreamX', 'ops', 'state.json'));
config.timezone = config.timezone || 'Asia/Shanghai';

const log = (msg) => console.log(`[ops ${new Date().toISOString()}] ${msg}`);

function todayInTz(tz) {
  try {
    const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    const parts = {};
    for (const p of dtf.formatToParts(new Date())) parts[p.type] = p.value;
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/* ---------- 本机助手 ---------- */

async function agentHealthy() {
  try {
    const res = await fetch('http://127.0.0.1:17892/local/health', { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureAgent() {
  if (await agentHealthy()) return { ok: true, started: false };
  log('本机助手未运行，尝试启动计划任务 StreamX Agent…');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', "Start-ScheduledTask -TaskName 'StreamX Agent'"], { timeout: 15000 });
  } catch (error) {
    log(`启动计划任务失败：${error.message}`);
  }
  for (let i = 0; i < 12; i += 1) {
    await new Promise((r) => setTimeout(r, 1500));
    if (await agentHealthy()) return { ok: true, started: true };
  }
  return { ok: false, started: true };
}

/* ---------- 控制台 API ---------- */

let cookie = '';

async function login() {
  if (!config.username || !config.password) {
    throw new Error(`请在 ${configPath} 填写 username 与 password`);
  }
  const res = await fetch(`${config.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: config.username, password: config.password }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`控制台登录失败：${data?.message || res.status}`);
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  cookie = raw.map((c) => String(c).split(';')[0]).join('; ');
  if (!cookie) throw new Error('控制台登录成功但未返回会话 Cookie');
}

async function api(pathname, options = {}) {
  const res = await fetch(`${config.baseUrl}${pathname}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      cookie,
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const error = new Error(data?.message || `请求失败 (${res.status})`);
    error.code = data?.code || `HTTP_${res.status}`;
    error.status = res.status;
    throw error;
  }
  return data;
}

/* ---------- 早间：规则驱动生成计划 ---------- */

function pickAccounts(accounts, langRule) {
  const platforms = Array.isArray(langRule.platforms) && langRule.platforms.length ? langRule.platforms : null;
  return accounts.filter(
    (a) =>
      Number(a.enabled) !== 0 &&
      a.status === 'ONLINE' &&
      Array.isArray(a.languages) &&
      a.languages.includes(langRule.code) &&
      (!platforms || platforms.includes(a.platform))
  );
}

async function morningRun() {
  const date = todayInTz(config.timezone);
  const outcome = { date, agent: null, plans: [], materialized: 0, errors: [] };
  outcome.agent = await ensureAgent();
  log(`早间任务 ${date}：本机助手 ${outcome.agent.ok ? (outcome.agent.started ? '已唤醒' : '在线') : '未就绪'}`);
  await login();

  if (config.generatePlans !== false) {
    const [accRes, contentRes, sessionRes] = await Promise.all([api('/api/accounts'), api('/api/contents'), api('/api/sessions')]);
    const accounts = accRes.accounts || [];
    const contents = contentRes.contents || [];
    const existingSessions = sessionRes.sessions || [];
    const rules = [...(config.languages || [])].sort(
      (a, b) => PRIORITY.indexOf(a.code) - PRIORITY.indexOf(b.code)
    );
    const activeSessionStatuses = ['PREVIEWED', 'APPROVED', 'RUNNING', 'PAUSED'];
    for (const rule of rules) {
      if (rule.enabled === false) continue;
      const lang = rule.code;
      const eligible = pickAccounts(accounts, rule);
      const record = { language: lang, label: LANG_LABELS[lang] || lang, accounts: eligible.map((a) => a.label || a.id), status: '', sessionId: '', tasks: 0, materialized: 0, message: '' };
      try {
        const dup = existingSessions.find(
          (s) =>
            activeSessionStatuses.includes(String(s.status || '')) &&
            s.request &&
            s.request.startDate === date &&
            Array.isArray(s.request.languages) &&
            s.request.languages.some((l) => (typeof l === 'string' ? l : l?.code) === lang)
        );
        if (dup) {
          record.status = 'EXISTS';
          record.sessionId = dup.id || '';
          record.message = `当日该语种已有进行中的发布会话（${dup.status}）`;
          outcome.plans.push(record);
          log(`  ${lang}：已存在会话 ${record.sessionId}（${dup.status}），跳过`);
          continue;
        }
        // v1.4：统一走发布会话流程（preview 只读预演 → create → approve → launch 物化）
        const body = {
          startDate: date,
          planDays: 1,
          dramasPerDay: Number(rule.dailyDramas || config.dailyDramas || 2),
          languages: [lang],
          makeupDramas: 0,
        };
        const preview = await api('/api/sessions/preview', { method: 'POST', body });
        const blockers = preview.blockers || [];
        record.tasks = preview.plan?.items?.length || 0;
        if (blockers.length) {
          record.status = 'BLOCKED';
          record.message = blockers.map((b) => `${b.code || ''} ${b.message || ''}`.trim()).join('；');
          outcome.errors.push({ language: lang, message: record.message });
        } else if (config.materialize === false) {
          record.status = 'PREVIEWED';
        } else {
          const created = await api('/api/sessions', { method: 'POST', body: { ...body, previewHash: preview.previewHash } });
          record.sessionId = created.session?.id || '';
          record.tasks = created.session?.preview?.plan?.items?.length || preview.plan?.items?.length || 0;
          await api(`/api/sessions/${encodeURIComponent(record.sessionId)}/approve`, { method: 'POST', body: { makeupDramas: 0 } });
          const launched = await api(`/api/sessions/${encodeURIComponent(record.sessionId)}/launch`, { method: 'POST', body: {} });
          record.materialized = Number(launched.materializedJobs || 0);
          outcome.materialized += record.materialized;
          record.status = 'CREATED';
        }
      } catch (error) {
        record.status = 'BLOCKED';
        record.message = `${error.code || ''} ${error.message || error}`.trim();
        outcome.errors.push({ language: lang, message: record.message });
      }
      outcome.plans.push(record);
      log(`  ${lang}：${record.status} ${record.sessionId || ''} 任务 ${record.tasks} ${record.materialized ? `已物化 ${record.materialized} ` : ''}${record.message ? '· ' + record.message : ''}`);
    }
    if (!contents.length) log('提示：控制台暂无素材，请先导入或上传视频');
  }
  await writeReceipt({ kind: 'morning', ...outcome });
  return outcome;
}

/* ---------- 晚间：日报 + 异常分类 + 可选休眠 ---------- */

function classifyJob(job) {
  const code = String(job.errorCode || job.error_code || '');
  const msg = String(job.errorMessage || job.error_message || job.message || '');
  const status = String(job.status || '');
  if (status === 'NEEDS_LOGIN' || /E_ACCOUNT_OFFLINE/i.test(code) || /登录|login/i.test(msg)) return '登录失效';
  if (/E_CAPTCHA|验证码|verify|unusual traffic/i.test(`${code} ${msg}`)) return '验证码/风控';
  if (/E_SELECTOR|选择器|页面结构|未能选择|未找到/i.test(`${code} ${msg}`)) return '页面结构变化';
  if (/E_MEDIA_MISSING|E_VIDEO_FETCH|视频|media/i.test(`${code} ${msg}`)) return '素材/媒体异常';
  if (/E_NETWORK|timeout|超时|网络|ECONN|fetch failed/i.test(`${code} ${msg}`)) return '网络异常';
  if (/E_PROMO_MISSING|E_NO_CONTENTS|推广链接/i.test(`${code} ${msg}`)) return '内容/推广链接缺失';
  if (/E_SCHEDULE|排期|定时/i.test(`${code} ${msg}`)) return '原生定时设置失败';
  if (status === 'NEEDS_MANUAL') return '需人工处理';
  if (status === 'UNVERIFIED') return '结果待核对';
  if (status === 'CANCELLED') return '已取消';
  return '其他';
}

async function eveningRun() {
  const date = todayInTz(config.timezone);
  const report = {
    kind: 'evening',
    date,
    generatedAt: new Date().toISOString(),
    timezone: config.timezone,
    agent: await ensureAgent(),
    overview: null,
    accounts: { total: 0, online: 0, needsLogin: 0, offline: [], items: [] },
    jobs: { total: 0, byStatus: {}, failed: [], anomalies: {} },
    plans: [],
    summary: '',
    notify: { webhook: Boolean(config.notifyWebhook) },
    hibernate: { requested: Boolean(config.hibernateAfterReport), done: false, reason: '' },
  };
  await login();
  const [ovRes, jobsRes, plansRes, accRes] = await Promise.all([
    api('/api/overview'),
    api('/api/jobs?limit=200'),
    api('/api/plans'),
    api('/api/accounts'),
  ]);
  report.overview = ovRes.overview || null;
  const jobs = jobsRes.jobs || [];
  const accounts = accRes.accounts || [];
  report.accounts.total = accounts.length;
  report.accounts.online = accounts.filter((a) => a.status === 'ONLINE').length;
  report.accounts.needsLogin = accounts.filter((a) => a.status === 'NEEDS_LOGIN').length;
  report.accounts.offline = accounts.filter((a) => a.status === 'OFFLINE').map((a) => a.label || a.id);
  report.accounts.items = accounts.map((a) => ({
    id: a.id,
    platform: a.platform,
    label: a.label || a.targetName || a.id,
    languages: a.languages || [],
    status: a.status,
    enabled: Boolean(a.enabled),
  }));
  for (const job of jobs) {
    report.jobs.total += 1;
    report.jobs.byStatus[job.status] = (report.jobs.byStatus[job.status] || 0) + 1;
    if (['FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED'].includes(job.status)) {
      const category = classifyJob(job);
      report.jobs.anomalies[category] = (report.jobs.anomalies[category] || 0) + 1;
      report.jobs.failed.push({
        id: job.id,
        platform: job.platform,
        accountId: job.accountId,
        contentId: job.contentId,
        batchId: job.batchId,
        status: job.status,
        errorCode: job.errorCode || job.error_code || '',
        errorMessage: job.errorMessage || job.error_message || job.message || '',
        category,
        publishAt: job.publishAt || null,
        createdAt: job.createdAt,
      });
    }
  }
  report.plans = (plansRes.plans || []).map((p) => ({
    id: p.id,
    name: p.name,
    language: p.language,
    status: p.status,
    days: p.days,
    counts: p.counts || {},
  }));
  const anomaliesText = Object.entries(report.jobs.anomalies)
    .map(([k, v]) => `${k} ${v}`)
    .join('、');
  report.summary =
    `${date}：账号在线 ${report.accounts.online}/${report.accounts.total}` +
    `（需登录 ${report.accounts.needsLogin}），任务 ${report.jobs.total} 条` +
    `（成功 ${report.jobs.byStatus.SUCCESS || 0}，等待 ${report.jobs.byStatus.PENDING || 0}）` +
    `${anomaliesText ? `；异常：${anomaliesText}` : '；无异常'}`;

  // 写日报
  fs.mkdirSync(config.reportDir, { recursive: true });
  const jsonPath = path.join(config.reportDir, `daily-${date}.json`);
  const mdPath = path.join(config.reportDir, `daily-${date}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  const lines = [];
  lines.push(`# StreamX 运行日报 ${date}`);
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 本机助手：${report.agent.ok ? '在线' : '未就绪'}`);
  lines.push(`- 账号：在线 ${report.accounts.online}/${report.accounts.total}，需重新登录 ${report.accounts.needsLogin}`);
  if (report.accounts.offline.length) lines.push(`- 离线账号：${report.accounts.offline.join('、')}`);
  lines.push(`- 任务状态：${Object.entries(report.jobs.byStatus).map(([k, v]) => `${k} ${v}`).join('、') || '无'}`);
  lines.push(`- 异常分类：${anomaliesText || '无'}`);
  lines.push('');
  lines.push('## 发布计划');
  if (report.plans.length) {
    for (const p of report.plans) {
      const counts = Object.entries(p.counts).map(([k, v]) => `${k} ${v}`).join('，');
      lines.push(`- ${p.name}（${p.language}，${p.status}，${p.days} 天）：${counts || '暂无任务'}`);
    }
  } else {
    lines.push('- 暂无计划');
  }
  lines.push('');
  lines.push('## 需关注任务');
  if (report.jobs.failed.length) {
    for (const j of report.jobs.failed.slice(0, 40)) {
      lines.push(`- [${j.category}] ${j.platform} ${j.accountId} ${j.status} ${j.errorCode} ${j.errorMessage}`.trim());
    }
  } else {
    lines.push('- 无');
  }
  lines.push('');
  fs.writeFileSync(mdPath, lines.join('\n'), 'utf8');

  // 可选通知
  if (config.notifyWebhook) {
    try {
      await fetch(config.notifyWebhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: report.summary, report: jsonPath }),
        signal: AbortSignal.timeout(8000),
      });
      report.notify.sent = true;
    } catch (error) {
      report.notify.sent = false;
      report.notify.error = error.message;
    }
  }

  // 可选休眠：仅当当前没有运行中的任务，且 10 分钟内没有即将执行的等待任务
  if (config.hibernateAfterReport) {
    const now = Date.now();
    const running = jobs.filter((j) => ['OPENING', 'UPLOADING', 'FILLING', 'SUBMITTING', 'VERIFYING', 'ASSIGNED'].includes(j.status));
    const dueSoon = jobs.filter(
      (j) => j.status === 'PENDING' && j.publishAt && Date.parse(j.publishAt) - now <= 10 * 60 * 1000
    );
    if (running.length || dueSoon.length) {
      report.hibernate.reason = `仍有 ${running.length} 个执行中任务、${dueSoon.length} 个 10 分钟内即将执行的任务，不休眠`;
    } else if (process.platform !== 'win32') {
      report.hibernate.reason = '非 Windows 平台，跳过休眠';
    } else if (args.has('--no-hibernate')) {
      report.hibernate.reason = '已指定 --no-hibernate';
    } else {
      report.hibernate.reason = '无进行中任务，执行休眠';
      report.hibernate.done = true;
      try {
        execFileSync('shutdown.exe', ['/h'], { timeout: 10000 });
      } catch (error) {
        report.hibernate.done = false;
        report.hibernate.reason = `休眠命令失败：${error.message}`;
      }
    }
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  }

  await writeReceipt({ kind: 'evening', date, summary: report.summary, reportPath: jsonPath, mdPath, anomalies: report.jobs.anomalies, hibernate: report.hibernate });
  log(report.summary);
  log(`日报已写入：${mdPath}`);
  return report;
}

/* ---------- 回执（可选写 state） ---------- */

async function writeReceipt(receipt) {
  try {
    fs.mkdirSync(path.dirname(config.statePath), { recursive: true });
    let state = {};
    if (fs.existsSync(config.statePath)) {
      try {
        state = JSON.parse(fs.readFileSync(config.statePath, 'utf8'));
      } catch {
        state = {};
      }
    }
    const entry = { ...receipt, at: new Date().toISOString() };
    state.last = entry;
    state.history = Array.isArray(state.history) ? state.history.slice(-30) : [];
    state.history.push({ kind: entry.kind, at: entry.at, summary: entry.summary || '', date: entry.date || '' });
    fs.writeFileSync(config.statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (error) {
    log(`写回执失败：${error.message}`);
  }
}

try {
  if (doMorning) await morningRun();
  if (doEvening) await eveningRun();
} catch (error) {
  console.error(`[ops] 运行失败：${error.code ? error.code + ' ' : ''}${error.message || error}`);
  await writeReceipt({ kind: mode, error: String(error.message || error), code: error.code || '' });
  process.exitCode = 1;
}
