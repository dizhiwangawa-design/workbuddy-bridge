#!/usr/bin/env node
/**
 * 发布构建：把 src/ 与 bin/ 编译到 dist/，再补上 tsc 不会处理的静态资源。
 *
 * 为什么必须有这一步：npm 包一旦装进 node_modules，Node 就禁止再剥 .ts 类型
 * （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），所以发布物里不能出现 .ts。
 * tsc 的 rewriteRelativeImportExtensions 会把 `./x.ts` 引用改写成 `./x.js`，
 * 解包后即可直接用 node 运行，不需要额外 loader。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const TSC = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const PUBLIC_SRC = path.join(ROOT, 'src', 'admin', 'public');
const PUBLIC_DIST = path.join(DIST, 'src', 'admin', 'public');
// 浏览器的脚本/样式原样搬运：它们不参与 Node 的模块解析，
// 经过 tsc 语义改写只会把单引号、格式改掉，收益为零。
const ASSET_EXTENSIONS = new Set(['.html', '.css', '.js']);

function fail(message) {
  console.error('✗ ' + message);
  process.exitCode = 1;
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function compile() {
  if (!fs.existsSync(TSC)) {
    console.error('找不到本地 typescript：' + TSC + '（不联网，不能用 npx 现装）');
    process.exit(1);
  }
  const result = spawnSync(process.execPath, [TSC, '-p', 'tsconfig.build.json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    console.error((result.stdout || '') + (result.stderr || ''));
    console.error('✗ tsc 编译失败');
    process.exit(1);
  }
}

function copyAssets() {
  const files = walk(PUBLIC_SRC).filter((file) => ASSET_EXTENSIONS.has(path.extname(file)));
  for (const file of files) {
    const target = path.join(PUBLIC_DIST, path.relative(PUBLIC_SRC, file));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
  }
  return files.length;
}

function selfCheck() {
  const files = walk(DIST);
  const leftTs = files.filter((file) => /\.(ts|mts|cts|tsx)$/.test(file));
  if (leftTs.length > 0) {
    fail('dist 里仍有 .ts 文件：' + leftTs.slice(0, 5).join(', '));
  }
  const cliPath = path.join(DIST, 'bin', 'wb.js');
  if (!fs.existsSync(cliPath)) {
    fail('缺少 ' + cliPath);
  } else if (fs.readFileSync(cliPath, 'utf8').split('\n')[0] !== '#!/usr/bin/env node') {
    fail('dist/bin/wb.js 缺少 shebang，装进全局 bin 后无法直接执行');
  }
  const indexPath = path.join(PUBLIC_DIST, 'index.html');
  if (!fs.existsSync(indexPath)) fail('缺少 ' + indexPath);
  return files.length;
}

fs.rmSync(DIST, { recursive: true, force: true });
compile();
const assets = copyAssets();
const total = selfCheck();
if (process.exitCode) process.exit(process.exitCode);
console.log(`✓ dist 构建完成：${total} 个文件（其中静态资源 ${assets} 个）`);
