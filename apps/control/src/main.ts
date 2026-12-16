/**
 * PostBot Local 控制面入口（Phase 0）
 * 监听 127.0.0.1:17890，仅本机访问。
 */
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, openDb, recoverStaleJobs } from './db.ts';
import { applyCors, sendError, sendJson } from './http.ts';
import { handleApi, recoverOrphanChecks } from './api.ts';
import { handleAgent } from './agent.ts';
import { serveMedia } from './media.ts';

const PORT = Number(process.env.POSTBOT_PORT || 17890);
const HOST = '127.0.0.1';
const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const db = openDb();

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(res: any, pathname: string) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = normalize(join(PUBLIC_DIR, rel));
  if (!target.startsWith(normalize(PUBLIC_DIR))) {
    applyCors(res);
    res.statusCode = 403;
    res.end('Forbidden');
    return;
  }
  try {
    const stat = statSync(target);
    if (!stat.isFile()) throw new Error('not file');
    applyCors(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', STATIC_MIME[extname(target)] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.end(readFileSync(target));
  } catch {
    applyCors(res);
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not Found');
  }
}

const server = createServer(async (req, res) => {
  const started = Date.now();
  (res as any).__corsOrigin = req.headers.origin;
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);

  try {
    if (req.method === 'OPTIONS') {
      applyCors(res, req.headers.origin);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (url.pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        name: 'postbot-local',
        version: '0.2.0',
        time: new Date().toISOString(),
        dataDir: DATA_DIR,
      });
      return;
    }

    if (url.pathname.startsWith('/media/')) {
      const contentId = url.pathname.split('/')[2];
      serveMedia(req, res, db, contentId, url.searchParams.get('type') || 'video');
      return;
    }

    if (url.pathname.startsWith('/api/agent/')) {
      await handleAgent(req, res, url, db);
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url, db);
      return;
    }

    serveStatic(res, url.pathname);
  } catch (error: any) {
    console.error('[control] request failed', req.method, url.pathname, error);
    if (!res.headersSent) {
      sendError(res, error?.status || 500, error?.message || 'E_INTERNAL', '服务内部错误', {
        path: url.pathname,
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    if (process.env.POSTBOT_LOG_REQUESTS !== '0') {
      console.log(`[control] ${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
    }
  }
});

function recoverAll() {
  try {
    const jobs = recoverStaleJobs(db);
    if (jobs > 0) console.warn(`[control] 回收超时/卡死任务 ${jobs} 个`);
  } catch (error) {
    console.warn('[control] recoverStaleJobs failed', error);
  }
  try {
    recoverOrphanChecks(db);
  } catch (error) {
    console.warn('[control] recoverOrphanChecks failed', error);
  }
}

// 启动时先回收一次，之后每 30 秒巡检
recoverAll();
const recoverTimer = setInterval(recoverAll, 30 * 1000);
recoverTimer.unref();

server.on('error', (error: any) => {
  if (error?.code === 'EADDRINUSE') {
    console.error(`[control] 端口 ${PORT} 已被占用。`);
    console.error(`[control] 如果 PostBot 已在运行，请直接打开 http://${HOST}:${PORT}`);
    console.error('[control] 否则请关闭占用端口的程序，或设置环境变量 POSTBOT_PORT 换端口。');
  } else {
    console.error('[control] 服务启动失败', error);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log('======================================');
  console.log(' PostBot Local 控制面已启动');
  console.log(` 地址: http://${HOST}:${PORT}`);
  console.log(` 数据: ${DATA_DIR}postbot.db`);
  console.log(' 默认 Agent Token: dev-token-A / dev-token-B');
  console.log('======================================');
});

function shutdown() {
  console.log('[control] shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
