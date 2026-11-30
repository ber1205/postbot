/**
 * 本地媒体通道：支持 Range 的视频/封面分发，供扩展 publisher 拉取为 File。
 */
import { createReadStream, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DB } from './db.ts';
import { applyCors, sendError } from './http.ts';

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

export function serveMedia(
  req: IncomingMessage,
  res: ServerResponse,
  db: DB,
  contentId: string,
  type: string
) {
  const row = db
    .prepare('SELECT id, video_path, cover_path, video_hash, video_size FROM content WHERE id = ?')
    .get(contentId) as any;
  if (!row) {
    sendError(res, 404, 'E_CONTENT_NOT_FOUND', '内容不存在', { contentId });
    return;
  }

  const filePath = type === 'cover' ? row.cover_path : row.video_path;
  if (!filePath) {
    sendError(res, 404, 'E_MEDIA_NOT_FOUND', '媒体文件不存在', { contentId, type });
    return;
  }

  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    sendError(res, 410, 'E_MEDIA_GONE', '媒体文件已被删除', { contentId, type });
    return;
  }

  applyCors(res);
  const total = stat.size;
  const mime = MIME[extname(filePath).toLowerCase()] || 'application/octet-stream';
  const etag = `"${row.video_hash}-${type}"`;
  const range = req.headers.range;

  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-store');

  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
      if (start > end || start >= total) {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${total}`);
        res.end();
        return;
      }
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(end - start + 1));
      if (req.method === 'HEAD') return void res.end();
      createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }

  res.statusCode = 200;
  res.setHeader('Content-Length', String(total));
  if (req.method === 'HEAD') return void res.end();
  createReadStream(filePath).pipe(res);
}
