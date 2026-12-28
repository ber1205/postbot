import http from 'node:http';
import fs from 'node:fs';
import nodePath from 'node:path';
import { APP_NAME, AGENT_VERSION, EXTENSION_WAIT_CAP_MS, PLATFORM_LOGIN_URLS } from './constants.js';
import { renderBootstrapPage, renderLocalPage } from './ui.js';
import { contentPublicView, coverFileFor, removeLocalContent, saveUploadedContent, serveMedia, uploadRelay, cleanupRelay } from './media.js';
import { importApexAssets, listApexCatalog, syncApexContents } from './apex.js';
import { apexAutomationStatus, startApexPrep, supplyCatalog, supplyOverview } from './apexClient.js';
import { cleanupManual, runSelfCheck, storageStatus } from './cleanup.js';
import { planRolling, prepareRollingDay, resetRolling, summarizeRolling } from './rolling.js';
import { CloudError } from './cloud.js';

const MAX_JSON_BYTES = 6 * 1024 * 1024;

function isAllowedOrigin(origin) {
  if (!origin) return '';
  if (origin === 'https://streamx.cc.cd') return origin;
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return origin;
  if (/^https:\/\/([a-z0-9-]+\.)?streamx\.cc\.cd$/.test(origin)) return origin;
  return '';
}

function isExtensionOrigin(origin) {
  return /^chrome-extension:\/\/[a-p]{32}$/.test(origin || '');
}

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  // 仅允许 StreamX 控制台、本机控制台与已安装 Chrome 扩展（扩展页面源）；不再反射任意 Origin，也不下发通配符
  const allow = isAllowedOrigin(origin) || (isExtensionOrigin(origin) ? origin : '');
  const headers = {
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS',
    'access-control-allow-headers': 'content-type, x-streamx-local, x-streamx-env-id, x-streamx-env-secret, range',
    'access-control-allow-private-network': 'true',
    'access-control-max-age': '600',
    vary: 'Origin',
  };
  if (allow) headers['access-control-allow-origin'] = allow;
  return headers;
}

function sendJson(req, res, status, data, options = {}) {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...corsHeaders(req, options.wildcard),
  };
  const body = JSON.stringify(data);
  res.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readJsonBody(req, limit = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new CloudError('请求体过大', 413, 'E_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new CloudError('请求体不是有效 JSON', 400, 'E_BAD_JSON'));
      }
    });
  });
}

function sendHtml(req, res, status, html) {
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    ...corsHeaders(req),
  };
  res.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(html) });
  res.end(html);
}

function sendError(req, res, error, wildcard = false) {
  const status = Number(error?.status) || 500;
  const code = error?.code || (status >= 500 ? 'E_INTERNAL' : 'E_REQUEST');
  const message = error?.message || '请求失败';
  sendJson(req, res, status, { ok: false, code, message }, { wildcard });
}

function envAuth(agent, req, fallbackEnvId) {
  const envId = String(req.headers['x-streamx-env-id'] || fallbackEnvId || '').trim();
  const secret = String(req.headers['x-streamx-env-secret'] || '').trim();
  if (!envId || !secret) return null;
  const env = agent.envs.getEnv(envId);
  if (!env || env.secret !== secret) return null;
  return env;
}

export function createServer(agent) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${agent.port}`);
    const path = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const origin = req.headers.origin || '';
    if (origin && !isAllowedOrigin(origin) && !isExtensionOrigin(origin)) {
      if (method === 'OPTIONS') {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', vary: 'Origin' });
        res.end(JSON.stringify({ ok: false, code: 'E_ORIGIN_DENIED', message: '来源不被本地 Agent 允许' }));
        return;
      }
      sendJson(req, res, 403, { ok: false, code: 'E_ORIGIN_DENIED', message: '来源不被本地 Agent 允许' });
      return;
    }

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    const segments = path.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    const wildcardCors =
      path.startsWith('/local/media/') || path.startsWith('/local/extension/') || path.startsWith('/local/evidence') ||
      path.startsWith('/local/apex/') || path.startsWith('/local/covers/') || path.startsWith('/local/storage') ||
      path.startsWith('/local/rolling');

    try {
      if (method === 'GET' && path === '/') {
        sendHtml(req, res, 200, renderLocalPage());
        return;
      }
      if (method === 'GET' && path === '/local/bootstrap') {
        sendHtml(req, res, 200, renderBootstrapPage());
        return;
      }

      if (path.startsWith('/local/media/') && (method === 'GET' || method === 'HEAD')) {
        serveMedia(req, res, agent.store, segments[2] || '');
        return;
      }

      // 发布记录封面快照（本地视频清理后仍可预览）
      if (method === 'GET' && segments[0] === 'local' && segments[1] === 'covers' && segments[2] && segments.length === 3) {
        const id = String(segments[2]).replace(/[^A-Za-z0-9_-]/g, '');
        const filePath = coverFileFor(agent.store, id);
        if (!filePath || !fs.existsSync(filePath)) {
          sendJson(req, res, 404, { ok: false, code: 'E_NOT_FOUND', message: '封面不存在' }, { wildcard: true });
          return;
        }
        const lower = filePath.toLowerCase();
        const mime = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        const buf = fs.readFileSync(filePath);
        res.writeHead(200, {
          'content-type': mime,
          'cache-control': 'private, max-age=3600',
          'content-length': buf.length,
          ...corsHeaders(req, true),
        });
        res.end(buf);
        return;
      }

      // 磁盘水位与清理状态
      if (method === 'GET' && path === '/local/storage/status') {
        const status = await storageStatus(agent);
        sendJson(req, res, 200, status, { wildcard: true });
        return;
      }
      if (method === 'GET' && path === '/local/rolling/status') {
        sendJson(req, res, 200, { ok: true, run: summarizeRolling(agent) }, { wildcard: true });
        return;
      }

      // ApexSlide 素材清单（manifest v1）：目录与导入
      if (method === 'GET' && path === '/local/apex/catalog') {
        const catalog = listApexCatalog(agent);
        sendJson(req, res, 200, catalog, { wildcard: true });
        return;
      }
      if (method === 'POST' && path === '/local/apex/import') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' });
          return;
        }
        const body = await readJsonBody(req);
        const result = await importApexAssets(agent, body);
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }
      if (method === 'POST' && path === '/local/apex/sync') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' });
          return;
        }
        const result = await syncApexContents(agent);
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }
      // v1.9 内容供应总览（只读）：四类库存、链接就绪、本机完整度、导入数
      if (method === 'GET' && path === '/local/apex/supply/overview') {
        const overview = await supplyOverview(agent);
        sendJson(req, res, 200, overview, { wildcard: true });
        return;
      }
      if (method === 'GET' && path === '/local/apex/supply/catalog') {
        const category = String(url.searchParams.get('category') || 'ja').toLowerCase();
        const page = Number(url.searchParams.get('page') || 1) || 1;
        const catalog = await supplyCatalog(agent, category, page);
        sendJson(req, res, 200, catalog, { wildcard: true });
        return;
      }
      if (method === 'POST' && path === '/local/apex/supply/prep') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' });
          return;
        }
        const body = await readJsonBody(req);
        const category = String(body.category || body.language || '').toLowerCase();
        const result = startApexPrep(agent, {
          ...body,
          language: category,
          category,
          sectionsPerDrama: body.sectionsPerDrama === undefined ? 0 : body.sectionsPerDrama,
          allowClaimNew: body.allowClaimNew !== false,
          wait: false,
        });
        sendJson(req, res, result.started ? 202 : 200, result, { wildcard: true });
        return;
      }
      // ApexSlide 自动化备料桥（7 步）：未配置令牌时自动关闭
      if (method === 'GET' && path === '/local/apex/automation') {
        sendJson(req, res, 200, apexAutomationStatus(agent), { wildcard: true });
        return;
      }
      if (method === 'GET' && path === '/local/apex/prep/status') {
        sendJson(req, res, 200, apexAutomationStatus(agent), { wildcard: true });
        return;
      }
      if (method === 'POST' && path === '/local/apex/prep') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' });
          return;
        }
        const body = await readJsonBody(req);
        const result = startApexPrep(agent, body);
        sendJson(req, res, result.started ? 202 : 200, result, { wildcard: true });
        return;
      }

      // 本机证据截图：列表与文件读取（仅允许 evidence 目录下的图片文件）
      if (method === 'GET' && path === '/local/evidence') {
        const jobId = url.searchParams.get('jobId') || '';
        const items = agent.listLocalEvidence(jobId);
        sendJson(req, res, 200, { ok: true, items }, { wildcard: true });
        return;
      }
      if (method === 'GET' && segments[0] === 'local' && segments[1] === 'evidence' && segments[2] === 'file' && segments[3]) {
        if (segments.length !== 4) {
          sendJson(req, res, 404, { ok: false, code: 'E_NOT_FOUND', message: '证据不存在' }, { wildcard: true });
          return;
        }
        const name = String(segments[3]);
        if (!/^[A-Za-z0-9_.-]+$/.test(name) || /\.\.|[/\\]/.test(name) || !/\.(jpg|jpeg|png|webp)$/i.test(name)) {
          sendJson(req, res, 400, { ok: false, code: 'E_VALIDATION', message: '证据文件名不合法' }, { wildcard: true });
          return;
        }
        const filePath = nodePath.resolve(agent.store.evidenceDir, name);
        const baseDir = nodePath.resolve(agent.store.evidenceDir);
        if (!filePath.startsWith(baseDir + nodePath.sep) || !fs.existsSync(filePath)) {
          sendJson(req, res, 404, { ok: false, code: 'E_NOT_FOUND', message: '证据不存在' }, { wildcard: true });
          return;
        }
        const lower = name.toLowerCase();
        const mime = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        const buf = fs.readFileSync(filePath);
        const headers = {
          'content-type': mime,
          'cache-control': 'private, max-age=300',
          'content-length': buf.length,
          ...corsHeaders(req, true),
        };
        res.writeHead(200, headers);
        res.end(buf);
        return;
      }

      // 防 CSRF：除扩展接口与媒体 GET 外，本地写操作必须带自定义头（触发预检）
      const isExtensionApi = path.startsWith('/local/extension/');
      if (!isExtensionApi && method !== 'GET' && method !== 'HEAD') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' });
          return;
        }
      }

      if (method === 'GET' && path === '/local/health') {
        sendJson(req, res, 200, agent.healthPayload());
        return;
      }
      if (method === 'GET' && path === '/local/status') {
        sendJson(req, res, 200, agent.statusPayload());
        return;
      }
      if (method === 'POST' && path === '/local/pair') {
        const body = await readJsonBody(req);
        const result = await agent.pair(body.code, body.name, body.cloudUrl);
        sendJson(req, res, 200, result);
        return;
      }
      if (method === 'POST' && path === '/local/unpair') {
        agent.unpair();
        sendJson(req, res, 200, { ok: true });
        return;
      }
      if (method === 'POST' && path === '/local/storage/cleanup') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' }, { wildcard: true });
          return;
        }
        const result = await cleanupManual(agent);
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }
      if (method === 'POST' && path === '/local/storage/selfcheck') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' }, { wildcard: true });
          return;
        }
        const result = await runSelfCheck(agent, { force: true });
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }
      if (method === 'POST' && path === '/local/rolling/plan') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' }, { wildcard: true });
          return;
        }
        const body = await readJsonBody(req);
        const result = await planRolling(agent, body);
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }
      if (method === 'POST' && path === '/local/rolling/prepare-day') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' }, { wildcard: true });
          return;
        }
        const body = await readJsonBody(req);
        const result = await prepareRollingDay(agent, body.date || '');
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }
      if (method === 'POST' && path === '/local/rolling/reset') {
        if (req.headers['x-streamx-local'] !== '1') {
          sendJson(req, res, 403, { ok: false, code: 'E_CSRF', message: '缺少本地请求校验头' }, { wildcard: true });
          return;
        }
        const result = await resetRolling(agent);
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }
      if (method === 'GET' && path === '/local/contents') {
        const contents = Object.values(agent.store.state.contents)
          .map((c) => contentPublicView(c))
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        sendJson(req, res, 200, { ok: true, contents });
        return;
      }
      if (method === 'POST' && path === '/local/contents') {
        const content = await saveUploadedContent(agent, req, url);
        sendJson(req, res, 201, { ok: true, content: contentPublicView(content) });
        return;
      }
      if (segments[0] === 'local' && segments[1] === 'contents' && segments[2]) {
        const contentId = segments[2];
        if (method === 'DELETE' && segments.length === 3) {
          const result = await removeLocalContent(agent, contentId);
          sendJson(req, res, 200, { ok: true, ...result });
          return;
        }
        if (method === 'POST' && segments[3] === 'relay' && segments.length === 4) {
          const result = await uploadRelay(agent, contentId);
          sendJson(req, res, 200, result);
          return;
        }
        if (method === 'POST' && segments[3] === 'relay' && segments[4] === 'cleanup' && segments.length === 5) {
          const result = await cleanupRelay(agent, contentId);
          sendJson(req, res, 200, result);
          return;
        }
      }
      if (method === 'POST' && path === '/local/install/chrome') {
        agent.triggerChromeInstall();
        sendJson(req, res, 200, { ok: true, started: true });
        return;
      }
      if (method === 'POST' && path === '/local/install/extension') {
        agent.triggerExtensionInstall();
        sendJson(req, res, 200, { ok: true, started: true });
        return;
      }

      // ===== 扩展本地协议 =====
      if (path === '/local/extension/hello' && method === 'POST') {
        const body = await readJsonBody(req);
        const env = envAuth(agent, req, body.envId);
        if (!env) {
          sendJson(req, res, 401, { ok: false, code: 'E_ENV_AUTH', message: '环境凭证无效' }, { wildcard: true });
          return;
        }
        agent.envs.markExtensionConnected(env.envId, body);
        sendJson(
          req,
          res,
          200,
          {
            ok: true,
            envId: env.envId,
            platform: env.platform || '',
            loginUrl: PLATFORM_LOGIN_URLS[env.platform] || '',
            cloudUrl: agent.store.cloudUrl,
            heartbeatSeconds: 20,
          },
          { wildcard: true }
        );
        return;
      }

      if (path === '/local/extension/heartbeat' && method === 'POST') {
        const body = await readJsonBody(req);
        const env = envAuth(agent, req, body.envId);
        if (!env) {
          sendJson(req, res, 401, { ok: false, code: 'E_ENV_AUTH', message: '环境凭证无效' }, { wildcard: true });
          return;
        }
        agent.envs.markExtensionConnected(env.envId, body);
        sendJson(req, res, 200, { ok: true }, { wildcard: true });
        return;
      }

      if (path === '/local/extension/next' && method === 'GET') {
        const env = envAuth(agent, req, url.searchParams.get('envId'));
        if (!env) {
          sendJson(req, res, 401, { ok: false, code: 'E_ENV_AUTH', message: '环境凭证无效' }, { wildcard: true });
          return;
        }
        const waitMs = Math.min(EXTENSION_WAIT_CAP_MS, Math.max(0, Number(url.searchParams.get('wait') || 20) * 1000));
        const command = await agent.envs.nextCommand(env.envId, waitMs);
        env.lastSeenAt = new Date().toISOString();
        sendJson(req, res, 200, { ok: true, command: command || null, serverTime: new Date().toISOString() }, { wildcard: true });
        return;
      }

      if (segments[0] === 'local' && segments[1] === 'extension' && segments[2] === 'jobs' && segments[3] && segments[4]) {
        const jobId = segments[3];
        const action = segments[4];
        const body = await readJsonBody(req);
        const env = envAuth(agent, req, body.envId);
        if (!env) {
          sendJson(req, res, 401, { ok: false, code: 'E_ENV_AUTH', message: '环境凭证无效' }, { wildcard: true });
          return;
        }
        if (action === 'status' && method === 'POST') {
          const result = await agent.handleExtensionJobStatus(env, jobId, body);
          sendJson(req, res, 200, result, { wildcard: true });
          return;
        }
        if (action === 'log' && method === 'POST') {
          const result = await agent.handleExtensionJobLog(env, jobId, body);
          sendJson(req, res, 200, result, { wildcard: true });
          return;
        }
        if (action === 'evidence' && method === 'POST') {
          const result = await agent.handleExtensionJobEvidence(env, jobId, body);
          sendJson(req, res, 200, result, { wildcard: true });
          return;
        }
      }

      if (segments[0] === 'local' && segments[1] === 'extension' && segments[2] === 'checks' && segments[3] && segments[4] === 'result' && method === 'POST') {
        const body = await readJsonBody(req);
        const env = envAuth(agent, req, body.envId);
        if (!env) {
          sendJson(req, res, 401, { ok: false, code: 'E_ENV_AUTH', message: '环境凭证无效' }, { wildcard: true });
          return;
        }
        const result = await agent.handleExtensionCheckResult(env, segments[3], body);
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }

      if (path === '/local/extension/bind/result' && method === 'POST') {
        const body = await readJsonBody(req);
        const env = envAuth(agent, req, body.envId);
        if (!env) {
          sendJson(req, res, 401, { ok: false, code: 'E_ENV_AUTH', message: '环境凭证无效' }, { wildcard: true });
          return;
        }
        const result = await agent.handleExtensionBindResult(env, body);
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }

      if (segments[0] === 'local' && segments[1] === 'extension' && segments[2] === 'bind' && segments[3] && method === 'GET') {
        const env = envAuth(agent, req, url.searchParams.get('envId'));
        if (!env) {
          sendJson(req, res, 401, { ok: false, code: 'E_ENV_AUTH', message: '环境凭证无效' }, { wildcard: true });
          return;
        }
        const result = await agent.handleExtensionBindGet(env, segments[3]);
        sendJson(req, res, 200, result, { wildcard: true });
        return;
      }

      sendJson(req, res, 404, { ok: false, code: 'E_NOT_FOUND', message: '接口不存在' }, { wildcard: wildcardCors });
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!(error instanceof CloudError) && !(error && error.status)) {
        agent.log(`本地接口错误 ${method} ${path}: ${error?.stack || error}`);
      }
      sendError(req, res, error, wildcardCors);
    }
  });

  server.on('clientError', (err, socket) => {
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {
      /* ignore */
    }
  });

  return server;
}
