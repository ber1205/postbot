/**
 * PostBot Local 控制面入口（Phase 0）
 * 监听 127.0.0.1:17890，仅本机访问。
 */
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, openDb } from './db.ts';
import { applyCors, sendError } from './http.ts';
import { handleApi } from './api.ts';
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
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);

  try {
    if (req.method === 'OPTIONS') {
      applyCors(res);
      res.statusCode = 204;
      res.end();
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
