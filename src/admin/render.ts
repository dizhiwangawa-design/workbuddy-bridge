/**
 * 管理页模板渲染。
 *
 * 页面本体是 `public/index.html`（原生 HTML + ES Modules），这里只做三件事：
 *   1. 按请求注入管理令牌（写进内联的 `window.__WB_ADMIN__`）；
 *   2. 注入数据目录；
 *   3. 保证模板只读一次（文件很小，但每个请求都读没有意义）。
 *
 * 令牌只出现在内存 HTML 里，不落盘、不进日志；`<` 被转成 `\u003c`，避免值里
 * 意外出现 `</script>` 提前闭合脚本标签。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

let template: string | null = null;

function loadTemplate(): string {
  if (template === null) {
    template = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  }
  return template;
}

function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c] as string));
}

export function adminPage({ home = '', token = '' }: { home?: string; token?: string } = {}): string {
  return loadTemplate()
    .replace('{{HOME}}', esc(home || '~/.workbuddy-bridge'))
    .replace('{{TOKEN_JSON}}', JSON.stringify(token || '').replace(/</g, '\\u003c'));
}
