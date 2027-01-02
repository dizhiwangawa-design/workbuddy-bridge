/**
 * 管理页静态资源路由。
 *
 * 只暴露 `public/` 下的文件：路径先 decode，再拒绝 `..`、绝对路径与空字节，
 * 最后用 resolve 后的前缀做二次校验（防 `%2e%2e` 之类的编码绕过）。
 * 资源不含秘密，因此不要求管理令牌；页面本身仍然要令牌。
 *
 * 前端脚本以 `.ts` 编写：源码直跑时由 Node 原生 stripTypeScriptTypes 剥掉类型后
 * 下发给浏览器；发布构建（dist）里 tsc 会把 public/scripts/*.ts 编译成同名 .js。
 * 两种形态共用同一套 import 说明符：请求的扩展名找不到对应文件时，自动回退到
 * 同名的另一种（.js ↔ .ts），源码与发布包都不会因扩展名差异 404。
 */

import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PREFIX = '/admin/assets/';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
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

function readInsidePublic(file: string): { body: Buffer; ext: string } | null {
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return null;
  try {
    if (!fs.statSync(file).isFile()) return null;
    return { body: fs.readFileSync(file), ext: path.extname(file).toLowerCase() };
  } catch {
    return null;
  }
}

function toAsset(found: { body: Buffer; ext: string }): AdminAsset {
  if (found.ext === '.ts') {
    return {
      body: Buffer.from(stripTypeScriptTypes(found.body.toString('utf8'), { mode: 'strip' }), 'utf8'),
      type: TYPES['.ts'],
    };
  }
  return { body: found.body, type: TYPES[found.ext] || 'application/octet-stream' };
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
  const ext = path.extname(file).toLowerCase();
  if (ext !== '.ts' && ext !== '.js') {
    const found = readInsidePublic(file);
    return found ? toAsset(found) : null;
  }

  const direct = readInsidePublic(file);
  if (direct) return toAsset(direct);
  const alternate = file.slice(0, -ext.length) + (ext === '.js' ? '.ts' : '.js');
  const fallback = readInsidePublic(alternate);
  return fallback ? toAsset(fallback) : null;
}
