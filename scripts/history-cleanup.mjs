/**
 * StreamX 历史归档清理脚本（v1.4 FIX-14）
 *   node scripts/history-cleanup.mjs                     默认 dry-run，仅统计不改数据
 *   node scripts/history-cleanup.mjs --execute           真正执行归档/清理
 *   可选：--archive-days 14 --cancelled-delete-days 30 --cron-retention-days 7 --out <path>
 * 说明：只处理非 SUCCESS 终态任务与终态会话的 archived_at；SUCCESS 行永不改动；账本仅做去重检查。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const optValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '';
};

function expandEnv(value) {
  return String(value || '').replace(/%([^%]+)%/g, (_, name) => process.env[name] || '');
}

const defaultConfigPath = path.join(process.env.LOCALAPPDATA || os.homedir(), 'StreamX', 'ops-config.json');
const configPath = process.env.STREAMX_OPS_CONFIG || defaultConfigPath;

function loadConfig() {
  if (!fs.existsSync(configPath)) {
    console.error(`[cleanup] 未找到配置文件：${configPath}（需要 baseUrl / username / password）`);
    process.exit(2);
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

const config = loadConfig();
if (config.proxy && process.env.NODE_USE_ENV_PROXY !== '1') {
  const env = {
    ...process.env,
    HTTPS_PROXY: config.proxy,
    HTTP_PROXY: config.proxy,
    NO_PROXY: '127.0.0.1,localhost',
    NODE_USE_ENV_PROXY: '1',
  };
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...argv], { stdio: 'inherit', env });
  process.exit(child.status ?? 1);
}
const baseUrl = String(config.baseUrl || 'https://streamx.cc.cd').replace(/\/+$/, '');
const reportDir = expandEnv(config.reportDir || path.join(process.env.LOCALAPPDATA || os.homedir(), 'StreamX', 'ops', 'reports'));

let cookie = '';
async function login() {
  if (!config.username || !config.password) {
    throw new Error(`请在 ${configPath} 填写 username 与 password`);
  }
  let lastErr = '';
  for (let i = 0; i < 4; i += 1) {
    try {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: config.username, password: config.password }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        lastErr = `控制台登录失败：${data?.message || res.status}`;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      const raw =
        typeof res.headers.getSetCookie === 'function'
          ? res.headers.getSetCookie()
          : [res.headers.get('set-cookie')].filter(Boolean);
      cookie = raw.map((c) => String(c).split(';')[0]).join('; ');
      if (!cookie) throw new Error('控制台登录成功但未返回会话 Cookie');
      return;
    } catch (error) {
      lastErr = String(error?.message || error);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  throw new Error(lastErr || '控制台登录失败');
}

async function api(pathname, options = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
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

async function main() {
  const execute = hasFlag('--execute');
  const body = {
    dryRun: !execute,
    archiveDays: Number(optValue('--archive-days') || 14),
    cancelledDeleteDays: Number(optValue('--cancelled-delete-days') || 30),
    cronRetentionDays: Number(optValue('--cron-retention-days') || 7),
  };
  await login();
  const data = await api('/api/maintenance/cleanup', { method: 'POST', body });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const out =
    expandEnv(optValue('--out')) ||
    path.join(reportDir, `cleanup-${execute ? 'execute' : 'dryrun'}-${ts}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ request: body, response: data }, null, 2), 'utf8');
  console.log(JSON.stringify({ dryRun: data.dryRun, at: data.at, policy: data.policy, counts: data.counts, executed: data.executed, report: out }, null, 2));
}

main().catch((error) => {
  console.error(`[cleanup] 失败：${error.code || ''} ${error.message || error}`);
  process.exitCode = 1;
});
