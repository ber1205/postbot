/**
 * 控制面 HTTP 工具：JSON 响应、请求体读取、CORS、multipart 解析。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

export const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS, HEAD',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Agent-Token, X-Agent-Instance, X-Profile-Id, Idempotency-Key, Range',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Accept-Ranges, ETag, X-Trace-Id',
  'Access-Control-Max-Age': '600',
  // Chrome 私有网络访问（公网页面/扩展访问 127.0.0.1）预检需要
  'Access-Control-Allow-Private-Network': 'true',
};

/** 仅允许本机页面与浏览器扩展携带跨域凭据访问控制面 API */
export function isAllowedOrigin(origin: string): boolean {
  return (
    /^chrome-extension:\/\//i.test(origin) ||
    /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)
  );
}

export function applyCors(res: ServerResponse, origin?: string) {
  const requestOrigin = origin ?? (res as any).__corsOrigin;
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
  if (!requestOrigin) {
    // 非浏览器请求（curl / 本地脚本）无需 CORS 头
    return;
  }
  if (isAllowedOrigin(requestOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    res.setHeader('Vary', 'Origin');
  }
}

export function sendJson(res: ServerResponse, status: number, body: any, traceId?: string) {
  if (res.writableEnded) return;
  applyCors(res);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (traceId) res.setHeader('X-Trace-Id', traceId);
  res.end(JSON.stringify(body));
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  details?: any,
  traceId?: string
) {
  sendJson(res, status, { code, message, details: details ?? null, traceId: traceId ?? null }, traceId);
}

export function sendNoContent(res: ServerResponse) {
  if (res.writableEnded) return;
  applyCors(res);
  res.statusCode = 204;
  res.end();
}

export function readBody(req: IncomingMessage, limit = 256 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('E_BODY_TOO_LARGE'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req: IncomingMessage): Promise<any> {
  const raw = await readBody(req, 2 * 1024 * 1024);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw Object.assign(new Error('E_BAD_JSON'), { status: 400 });
  }
}

export interface MultipartFile {
  name: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface MultipartResult {
  fields: Record<string, string>;
  files: MultipartFile[];
}

/** 简化版 multipart 解析（Phase 0 只用于小体积视频/封面上传） */
export function parseMultipart(body: Buffer, contentType: string): MultipartResult {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) throw Object.assign(new Error('E_NO_BOUNDARY'), { status: 400 });
  const boundary = (match[1] || match[2]).trim();
  const delimiter = Buffer.from(`--${boundary}`);
  const result: MultipartResult = { fields: {}, files: [] };

  let cursor = body.indexOf(delimiter);
  while (cursor !== -1) {
    let start = cursor + delimiter.length;
    if (body.subarray(start, start + 2).toString('latin1') === '--') break;
    if (body.subarray(start, start + 2).toString('latin1') === '\r\n') start += 2;

    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd === -1) break;
    const next = body.indexOf(delimiter, headerEnd + 4);
    if (next === -1) break;

    const headerText = body.subarray(start, headerEnd).toString('utf8');
    const data = body.subarray(headerEnd + 4, Math.max(headerEnd + 4, next - 2));

    const disposition = /name="([^"]*)"(?:;\s*filename="([^"]*)")?/i.exec(headerText);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);
    if (disposition) {
      const fieldName = disposition[1];
      const filename = disposition[2];
      if (filename !== undefined) {
        result.files.push({
          name: fieldName,
          filename,
          contentType: typeMatch ? typeMatch[1].trim() : 'application/octet-stream',
          data: Buffer.from(data),
        });
      } else {
        result.fields[fieldName] = data.toString('utf8');
      }
    }
    cursor = next;
  }
  return result;
}

export function pathParts(pathname: string): string[] {
  return pathname.split('/').filter(Boolean);
}

export function queryInt(url: URL, key: string, fallback: number) {
  const raw = url.searchParams.get(key);
  const value = raw === null ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
}
