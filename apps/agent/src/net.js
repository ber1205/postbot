import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

let proxyCache = { at: 0, ready: false, value: null };

function parseProxy(raw) {
  let text = String(raw || '').trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let u;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  if (!host) return null;
  let auth = '';
  if (u.username || u.password) {
    const user = decodeURIComponent(u.username);
    const pass = decodeURIComponent(u.password);
    auth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  }
  return { host, port, auth };
}

function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const r = spawnSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 }
    );
    if (r.status !== 0 || !r.stdout) return '';
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(r.stdout)) return '';
    const m = r.stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (!m) return '';
    const raw = m[1].trim();
    if (!raw.includes('=')) return raw;
    let httpServer = '';
    let httpsServer = '';
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i <= 0) continue;
      const key = part.slice(0, i).trim().toLowerCase();
      const value = part.slice(i + 1).trim();
      if (key === 'https') httpsServer = value;
      if (key === 'http') httpServer = value;
    }
    // 本地代理（Clash/v2ray 等）的 http 与 https 通常是同一个 mixed 端口
    return httpsServer || httpServer || '';
  } catch {
    return '';
  }
}

export function detectProxy({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && proxyCache.ready && now - proxyCache.at < 15000) return proxyCache.value;
  let raw = '';
  const explicit = process.env.STREAMX_PROXY;
  if (explicit !== undefined) {
    const cleaned = explicit.trim().toLowerCase();
    if (!cleaned || ['direct', 'none', 'off'].includes(cleaned)) {
      proxyCache = { at: now, ready: true, value: null };
      return null;
    }
    raw = explicit;
  } else {
    raw =
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      readWindowsSystemProxy();
  }
  const value = parseProxy(raw);
  proxyCache = { at: now, ready: true, value };
  return value;
}

function connectViaProxy(proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const headers = { host: `${host}:${port}` };
    if (proxy.auth) headers['proxy-authorization'] = proxy.auth;
    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers,
      timeout: Math.min(timeoutMs || 30000, 20000),
    });
    req.on('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(reject, new Error(`代理 CONNECT 返回 HTTP ${res.statusCode}`));
        return;
      }
      if (head && head.length) socket.unshift(head);
      const tlsSocket = tls.connect({ socket, servername: host });
      tlsSocket.once('secureConnect', () => finish(resolve, tlsSocket));
      tlsSocket.once('error', (err) => finish(reject, err));
    });
    req.on('error', (err) => finish(reject, err));
    req.on('timeout', () => req.destroy(new Error('代理连接超时')));
    req.end();
  });
}

function buildTarget(urlStr, body) {
  const u = new URL(urlStr);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error(`不支持的协议：${u.protocol}`);
  }
  const isHttps = u.protocol === 'https:';
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = Number(u.port) || (isHttps ? 443 : 80);
  const path = `${u.pathname || '/'}${u.search || ''}`;
  let payload = null;
  if (body !== undefined && body !== null) {
    if (Buffer.isBuffer(body)) payload = body;
    else if (body instanceof ArrayBuffer) payload = Buffer.from(body);
    else if (ArrayBuffer.isView(body)) payload = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    else payload = Buffer.from(String(body), 'utf8');
  }
  return { isHttps, host, port, path, hostHeader: u.host, payload };
}

async function openStream(urlStr, opts = {}) {
  const { method = 'GET', headers = {}, body, timeoutMs = 30000 } = opts;
  const t = buildTarget(urlStr, body);
  const reqHeaders = { ...headers };
  if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'host')) {
    reqHeaders.host = t.hostHeader;
  }
  if (t.payload) reqHeaders['content-length'] = String(t.payload.length);
  const proxy = t.isHttps && !LOCAL_HOSTS.has(t.host) ? detectProxy() : null;
  let socket = null;
  if (proxy) {
    try {
      socket = await connectViaProxy(proxy, t.host, t.port, timeoutMs);
    } catch (error) {
      throw new Error(`无法通过代理 ${proxy.host}:${proxy.port} 连接（${error?.message || '网络错误'}）`);
    }
  }
  return new Promise((resolve, reject) => {
    const reqOpts = {
      method,
      path: t.path,
      headers: reqHeaders,
      timeout: timeoutMs,
    };
    let req;
    if (proxy) {
      req = http.request({ ...reqOpts, host: t.host, port: t.port, createConnection: () => socket });
    } else if (t.isHttps) {
      req = https.request({ ...reqOpts, host: t.host, port: t.port, servername: t.host, agent: false });
    } else {
      req = http.request({ ...reqOpts, host: t.host, port: t.port, agent: false });
    }
    req.on('response', (res) => resolve({ req, res }));
    req.on('error', (error) => {
      if (socket) socket.destroy();
      reject(error);
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    if (t.payload) req.write(t.payload);
    req.end();
  });
}

export async function request(urlStr, opts = {}) {
  const { res } = await openStream(urlStr, opts);
  const chunks = [];
  let received = 0;
  const total = Number(res.headers['content-length'] || 0);
  await new Promise((resolve, reject) => {
    res.on('data', (chunk) => {
      chunks.push(chunk);
      received += chunk.length;
      if (opts.onProgress) opts.onProgress(received, total);
    });
    res.on('end', resolve);
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('连接已中断')));
  });
  const buf = Buffer.concat(chunks);
  const rawHeaders = {};
  for (const [k, v] of Object.entries(res.headers)) rawHeaders[k.toLowerCase()] = v;
  const status = res.statusCode || 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const v = rawHeaders[String(name).toLowerCase()];
        if (v === undefined) return null;
        return Array.isArray(v) ? v.join(', ') : String(v);
      },
      raw: rawHeaders,
    },
    buffer: () => buf,
    arrayBuffer: () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length),
    text: () => buf.toString('utf8'),
    json: () => JSON.parse(buf.toString('utf8')),
  };
}

export function downloadFile(url, dest, options = {}) {
  const { onProgress, headers = {}, timeoutMs = 180000, maxRedirects = 5 } = options;
  return new Promise((resolve, reject) => {
    const fail = (error) => reject(error);
    const go = async (target, count) => {
      let socket = null;
      try {
        const t = buildTarget(target, null);
        const reqHeaders = { host: t.hostHeader, 'user-agent': 'StreamX-Agent', accept: '*/*', ...headers };
        const proxy = t.isHttps && !LOCAL_HOSTS.has(t.host) ? detectProxy() : null;
        if (proxy) {
          try {
            socket = await connectViaProxy(proxy, t.host, t.port, timeoutMs);
          } catch (error) {
            return fail(new Error(`无法通过代理 ${proxy.host}:${proxy.port} 连接（${error?.message || '网络错误'}）`));
          }
        }
        const reqOpts = { method: 'GET', path: t.path, headers: reqHeaders, timeout: timeoutMs };
        let req;
        if (proxy) {
          req = http.request({ ...reqOpts, host: t.host, port: t.port, createConnection: () => socket });
        } else if (t.isHttps) {
          req = https.request({ ...reqOpts, host: t.host, port: t.port, servername: t.host, agent: false });
        } else {
          req = http.request({ ...reqOpts, host: t.host, port: t.port, agent: false });
        }
        req.on('response', (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            if (count >= maxRedirects) return fail(new Error('下载重定向过多'));
            go(new URL(res.headers.location, target).toString(), count + 1);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            return fail(new Error(`下载失败（HTTP ${res.statusCode}）`));
          }
          const total = Number(res.headers['content-length'] || 0);
          let received = 0;
          const out = fs.createWriteStream(dest);
          res.on('data', (chunk) => {
            received += chunk.length;
            if (onProgress) onProgress(received, total);
          });
          res.pipe(out);
          out.on('finish', () => out.close(() => resolve({ size: received, total })));
          out.on('error', fail);
          res.on('error', fail);
        });
        req.on('error', (error) => {
          if (socket) socket.destroy();
          fail(error);
        });
        req.on('timeout', () => req.destroy(new Error('下载超时')));
        req.end();
      } catch (error) {
        fail(error);
      }
    };
    go(url, 0);
  });
}
