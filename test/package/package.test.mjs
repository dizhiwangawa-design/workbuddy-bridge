/**
 * 发布门禁：npm 包解包到 node_modules 下必须能真的启动。
 *
 * 这条用例只按「用户装包后看到的形态」验证——不 import 仓库里的 dist，
 * 而是现场 npm pack、解包到 test/tmp/pkg-<随机>/node_modules/、再用 node 跑。
 * 背景：Node 在 node_modules 下禁止剥 .ts 类型
 * （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），所以发布物里混进 .ts 就必失败。
 *
 * 临时目录必须留在仓库内：Node 会沿父目录找到仓库的 node_modules，
 * 因此不需要 npm install，也不联网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// 全局 npm 缓存是只读的，所有 npm 命令必须显式指向仓库内缓存。
const NPM_CACHE = path.join(ROOT, 'test', 'tmp', 'npmcache');

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
}

function assertOk(result, label) {
  assert.equal(
    result.status,
    0,
    `${label} 失败（status=${result.status}, signal=${result.signal}）\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
  );
  return result;
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...walk(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test('npm 包解包到 node_modules 下可启动', (t) => {
  const tmp = path.join(ROOT, 'test', 'tmp', `pkg-${randomUUID()}`);
  const pkgDir = path.join(tmp, 'node_modules', 'workbuddy-bridge');
  const bridgeHome = path.join(tmp, 'home');
  fs.mkdirSync(tmp, { recursive: true });
  fs.mkdirSync(bridgeHome, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. 现场打包（prepack 会先跑 npm run build，所以 dist 是最新的）
  const pack = run(NPM, ['pack', '--cache', NPM_CACHE, '--pack-destination', tmp], { cwd: ROOT });
  assertOk(pack, 'npm pack');
  const tgzs = fs.readdirSync(tmp).filter((file) => file.endsWith('.tgz'));
  assert.equal(tgzs.length, 1, `npm pack 应产出一个 .tgz，实际：${tgzs.join(', ')}`);

  // 2. 解包到 node_modules/workbuddy-bridge；--strip-components 去掉 tar 的 package/ 前缀
  fs.mkdirSync(pkgDir, { recursive: true });
  assertOk(
    run('tar', ['-xzf', path.join(tmp, tgzs[0]), '-C', pkgDir, '--strip-components=1']),
    'tar 解包',
  );

  // 3. 包里不能有 .ts：否则 Node 在 node_modules 下直接拒绝运行
  const tsFiles = walk(pkgDir).filter((file) => /\.(ts|mts|cts|tsx)$/.test(file));
  assert.deepEqual(tsFiles, [], '发布包里不允许出现 .ts 文件');

  // 4. bin 产物存在且带 shebang（npm 装的 bin 靠它被直接执行）
  const cliPath = path.join(pkgDir, 'dist', 'bin', 'wb.js');
  assert.ok(fs.existsSync(cliPath), '缺少 dist/bin/wb.js');
  assert.equal(fs.readFileSync(cliPath, 'utf8').split('\n')[0], '#!/usr/bin/env node');

  // 5. 页面引用的每个 /admin/assets/* 都要在包里（静态资源不经过 tsc，最容易漏）
  const publicDir = path.join(pkgDir, 'dist', 'src', 'admin', 'public');
  const indexHtml = path.join(publicDir, 'index.html');
  assert.ok(fs.existsSync(indexHtml), '缺少 dist/src/admin/public/index.html');
  const refs = new Set(
    fs.readFileSync(indexHtml, 'utf8').match(/\/admin\/assets\/[^"'\s)]+/g) ?? [],
  );
  assert.ok(refs.size > 0, 'index.html 里没有 /admin/assets/* 引用，用例需要更新');
  const missing = [...refs].filter(
    (ref) => !fs.existsSync(path.join(publicDir, ref.slice('/admin/assets/'.length))),
  );
  assert.deepEqual(missing, [], 'index.html 引用的静态资源缺失');

  // 6. CLI 真的能跑：cwd 在临时目录里，验证的是 node_modules 下的那份包
  const version = assertOk(
    run(process.execPath, [path.join('node_modules', 'workbuddy-bridge', 'dist', 'bin', 'wb.js'), '--version'], {
      cwd: tmp,
      env: { ...process.env, WB_BRIDGE_HOME: bridgeHome },
    }),
    'node dist/bin/wb.js --version',
  );
  assert.notEqual(version.stdout.trim(), '', '--version 没有输出');

  // 7. dist 可真实 import：这一条正是 P0 的复现点（以前这里抛 type stripping 错）
  const probe = [
    "const mod = await import('./node_modules/workbuddy-bridge/dist/src/pool.js');",
    "if (typeof mod.acquire !== 'function') {",
    "  console.error('acquire 不是函数: ' + Object.keys(mod).join(','));",
    '  process.exit(1);',
    '}',
    "console.log('acquire ok');",
  ].join('\n');
  const imported = assertOk(
    run(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: tmp,
      env: { ...process.env, WB_BRIDGE_HOME: bridgeHome },
    }),
    'import dist/src/pool.js',
  );
  assert.match(imported.stdout, /acquire ok/);
});
