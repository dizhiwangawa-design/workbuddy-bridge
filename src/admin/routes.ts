/**
 * 管理页静态资源路由。
 *
 * 只暴露 `public/` 下的文件：路径先 decode，再拒绝 `..`、绝对路径与空字节，
 * 最后用 resolve 后的前缀做二次校验（防 `%2e%2e` 之类的编码绕过）。
 * 资源不含秘密，因此不要求管理令牌；页面本身仍然要令牌。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PREFIX = '/admin/assets/';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

export interface AdminAsset {
  body: Buffer;
  type: string;
}

export function adminAsset(urlPath: string): AdminAsset | null {
  if (!urlPath.startsWith(PREFIX)) return null;
  let relative: string;
  try {
    relative = decodeURIComponent(urlPath.slice(PREFIX.length));
  } catch {
    return null;
  }
  if (!relative || relative.includes('\0') || relative.includes('..') || relative.includes('\\')) return null;
  if (relative.startsWith('/')) return null;

  const file = path.resolve(PUBLIC_DIR, relative);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return null;

  let body: Buffer;
  try {
    body = fs.readFileSync(file);
  } catch {
    return null;
  }
  return {
    body,
    type: TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
  };
}
