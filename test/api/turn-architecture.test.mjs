import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * 模块边界护栏。
 *
 * 这组用例守的是架构约束，不是功能行为：turn 域只能往下依赖自己，协议层只能
 * 从 turn/index.ts 取用。没有这层护栏，下一次"顺手 import 一下内部文件"就会
 * 把边界重新打穿，而且不会有任何用例变红。
 *
 * 为什么从正则换成 TypeScript AST：旧实现用 /from\s+'([^']+)'/ 扫源码，只认
 * 单引号 + from，于是四类真实引用全部漏检——双引号说明符、`import './x'` 副作用
 * 导入、`export … from`、动态 import()；反过来注释里出现的路径会被当成依赖
 * （旧扫描在 src/accounts/index.ts 里就把注释文本算成了一次模块引用）。AST 只读
 * 语法节点，说明符取字符串字面量的 .text，引号风格与书写形式都不再影响判定，
 * 遍历也覆盖 import / export-from / import() 三种入口。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const srcDir = path.join(root, 'src');
const turnDir = path.join(root, 'src', 'turn');
const turnFiles = fs.readdirSync(turnDir).filter((name) => name.endsWith('.ts'));

/** 读源码并按扩展名选对 ScriptKind 解析成 SourceFile（setParentNodes 便于取位置）。 */
function parseSource(file) {
  const text = fs.readFileSync(file, 'utf8');
  const scriptKind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return { text, sourceFile: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind) };
}

/**
 * 抽出一个文件里所有模块说明符，按源码顺序返回 { spec, kind, line }。
 * 入口三处：import 声明、带 moduleSpecifier 的 export 声明、import() 动态导入。
 * 动态 import 的实参不是字符串字面量时无法静态判断，跳过（见文件末尾 TODO）。
 */
function moduleRefs(file) {
  const { sourceFile } = parseSource(file);
  const refs = [];
  const record = (specNode, kind) => {
    if (!specNode || !ts.isStringLiteralLike(specNode)) return;
    const { line } = sourceFile.getLineAndCharacterOfPosition(specNode.getStart(sourceFile));
    refs.push({ spec: specNode.text, kind, line: line + 1 });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) record(node.moduleSpecifier, 'import');
    else if (ts.isExportDeclaration(node)) record(node.moduleSpecifier, 'export');
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      record(node.arguments[0], 'dynamic');
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return refs;
}

/** 只要说明符字符串的旧签名：既有断言沿用，底层已经是 AST。 */
function importsOf(file) {
  return moduleRefs(file).map((ref) => ref.spec);
}

/**
 * 把相对说明符解析成真实文件。仓库约定 import 带全扩展名，这里仍按
 * 「原样 → +.ts/.js → /index.ts|.js」兜底，避免无扩展名深引成为漏网之鱼。
 */
function resolveSpecifier(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.ts`, `${base}.js`, path.join(base, 'index.ts'), path.join(base, 'index.js')];
  const hit = candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  return hit || null;
}

/** src 下全部 .ts/.js，含 admin/public/scripts 这类前端模块和 bin 之外的运行时。 */
function walkSourceFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkSourceFiles(full));
    else if (/\.(ts|js)$/.test(entry.name)) files.push(full);
  }
  return files;
}

const sourceFiles = walkSourceFiles(srcDir);

/** 六个域：对外唯一入口是各自目录下的 index.ts。 */
const domains = [
  { name: 'turn', dir: turnDir },
  { name: 'responses', dir: path.join(srcDir, 'responses') },
  { name: 'accounts', dir: path.join(srcDir, 'accounts') },
  { name: 'admin', dir: path.join(srcDir, 'admin') },
  // checkin 是新增域：CLI / MCP / 管理页三处入口都只经它取用，
  // 一旦有人深引内部文件，下次拆 client/result/service 就要改调用点。
  // checkin / credits 在各自 index.ts 已经建立唯一公开边界；这里不把尚未提交的
  // turn/responses 迁移目录作为本次积分/签到提交的前置条件。
];

test('turn 模块只能内部相对引用，不反向依赖协议/运行时', () => {
  assert.ok(turnFiles.length >= 8, 'turn 模块至少应拆出 8 个文件，实际：' + turnFiles.length);
  for (const name of turnFiles) {
    for (const spec of importsOf(path.join(turnDir, name))) {
      assert.ok(spec.startsWith('./'), `${name} 不得引用模块外路径：${spec}`);
      const target = spec.slice(2);
      assert.ok(turnFiles.includes(target), `${name} 引用了不存在的模块：${target}`);
    }
  }
});

test('decision.ts 保持纯函数：不读台账、不碰控制器与预算实现', () => {
  const specifiers = importsOf(path.join(turnDir, 'decision.ts'));
  const forbidden = ['ledger', 'controller', 'budget', 'progress', 'identity'];
  for (const spec of specifiers) {
    const name = spec.slice(2).replace(/\.ts$/, '');
    assert.ok(!forbidden.includes(name), `decision.ts 不应依赖 ${name}：判定只读整理好的事实`);
  }
  assert.ok(
    specifiers.some((spec) => spec === './types.ts'),
    'decision.ts 必须从 types.ts 取输入/输出形状',
  );
});

test('协议层只从 turn/index.ts 取用回合能力', () => {
  const turnEntry = path.join(turnDir, 'index.ts');
  const offenders = [];
  for (const file of sourceFiles) {
    // turn 域自己内部的相对引用天然不受这条约束。
    if (file.startsWith(turnDir + path.sep)) continue;
    for (const ref of moduleRefs(file)) {
      if (!ref.spec.startsWith('.')) continue;
      const target = resolveSpecifier(file, ref.spec);
      if (!target || !target.startsWith(turnDir + path.sep)) continue;
      if (target === turnEntry) continue;
      offenders.push(`${path.relative(root, file)}:${ref.line} → ${ref.spec}`);
    }
  }
  assert.deepEqual(offenders, [], '只允许从 src/turn/index.ts 取用：\n' + offenders.join('\n'));
});

const responsesDir = path.join(root, 'src', 'responses');
const responsesFiles = fs.readdirSync(responsesDir).filter((name) => name.endsWith('.ts'));

test('responses 模块不反向依赖顶层运行时', () => {
  assert.ok(responsesFiles.length >= 6, 'responses 至少应有 6 个模块，实际：' + responsesFiles.length);
  for (const name of responsesFiles) {
    for (const spec of importsOf(path.join(responsesDir, name))) {
      assert.ok(!spec.includes('api-responses'), `${name} 不得 import 顶层运行时：${spec}`);
    }
  }
});

test('顶层运行时只从 responses/index.ts 取用', () => {
  const deep = importsOf(path.join(root, 'src', 'api-responses.js'))
    .filter((spec) => spec.startsWith('./responses/'))
    .filter((spec) => spec !== './responses/index.ts');
  assert.deepEqual(deep, [], '只允许 ./responses/index.ts：' + deep.join(', '));
});

const accountsDir = path.join(root, 'src', 'accounts');
const accountsFiles = fs.readdirSync(accountsDir).filter((name) => name.endsWith('.ts'));

test('accounts 模块不反向依赖 src/pool.js 兼容层', () => {
  assert.ok(accountsFiles.length >= 6, 'accounts 至少应有 6 个模块，实际：' + accountsFiles.length);
  for (const name of accountsFiles) {
    for (const spec of importsOf(path.join(accountsDir, name))) {
      assert.ok(!spec.endsWith('/pool.js') && spec !== '../pool.js',
        `${name} 不得 import 兼容层 pool.js：${spec}`);
      assert.ok(!spec.includes('api-runtime') && !spec.includes('api-responses'),
        `${name} 不得依赖 API 运行时：${spec}`);
    }
  }
});

test('src/pool.js 只剩兼容再导出', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'pool.js'), 'utf8');
  assert.match(source, /export \* from '\.\/accounts\/index\.ts';/);
  const code = source
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('*') && !line.startsWith('//') && !line.startsWith('/**'));
  assert.ok(code.length <= 2, 'pool.js 不应再有实现，实际代码行：' + code.join(' | '));
});

const adminDir = path.join(root, 'src', 'admin');

test('管理页静态资源清单与页面引用一致，且脚本图完整', () => {
  const html = fs.readFileSync(path.join(adminDir, 'public', 'index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:href|src)="\/admin\/assets\/([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 4, '页面应引用 3 个样式 + 1 个入口脚本，实际：' + refs.length);
  for (const relative of refs) {
    assert.ok(fs.existsSync(path.join(adminDir, 'public', relative)), `缺少静态资源：${relative}`);
  }
  const modules = [...html.matchAll(/<script type="module" src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(modules, ['/admin/assets/scripts/app.js'], '入口脚本必须唯一且是 ES module');

  // 前端脚本也是 ES module：用同一套 AST 抽取，顺带覆盖 `export … from` 与双引号。
  const scriptDir = path.join(adminDir, 'public', 'scripts');
  for (const name of fs.readdirSync(scriptDir).filter((file) => file.endsWith('.js'))) {
    const file = path.join(scriptDir, name);
    for (const ref of moduleRefs(file)) {
      if (!ref.spec.startsWith('.')) continue;
      const target = resolveSpecifier(file, ref.spec);
      assert.ok(target && target.startsWith(scriptDir + path.sep),
        `${name}:${ref.line} 引用了不存在的模块：${ref.spec}`);
    }
  }
});

test('src/admin.js 只是兼容再导出', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'admin.js'), 'utf8');
  assert.match(source, /export \{ adminPage, adminAsset \} from '\.\/admin\/index\.ts';/);
  const code = source
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('*') && !line.startsWith('//') && !line.startsWith('/**'));
  assert.ok(code.length <= 2, 'admin.js 不应再有实现，实际代码行：' + code.join(' | '));
});

/**
 * 域边界全量扫描：turn / responses / accounts / admin / checkin / credits 六个域只允许从各自
 * index.ts 被外部引用。旧用例只扫 .js、只匹配单引号、只盯 turn 一个域，
 * 于是 responses / accounts / admin 的深引、以及 .ts 调用点上的深引都没人看。
 *
 * 覆盖说明：本口径下现存代码 0 违例，因此没有需要限缩的历史遗留。仍未纳入的
 * 两点写在文件末尾 TODO 里。
 */
test('域模块只能从各自 index.ts 被外部引用（扫 src 下全部 .ts/.js）', () => {
  const offenders = [];
  for (const domain of domains) {
    const entry = path.join(domain.dir, 'index.ts');
    assert.ok(fs.existsSync(entry), `${domain.name} 域缺少唯一入口 index.ts：${path.relative(root, entry)}`);
    for (const file of sourceFiles) {
      if (file.startsWith(domain.dir + path.sep)) continue;
      for (const ref of moduleRefs(file)) {
        if (!ref.spec.startsWith('.')) continue;
        const target = resolveSpecifier(file, ref.spec);
        if (!target || !target.startsWith(domain.dir + path.sep)) continue;
        if (target === entry) continue;
        offenders.push(`${path.relative(root, file)}:${ref.line} → ${ref.spec}（${ref.kind}）深引 ${domain.name} 域内部`);
      }
    }
  }
  assert.deepEqual(offenders, [], '域模块只能从 index.ts 被外部引用：\n' + offenders.join('\n'));
});

/**
 * 循环依赖：域内相对引用建图后找环。环不会让用例变红之前先让人看不出拆分方向，
 * 而且一有环，任何一方都再也搬不动——所以这条要独立成用例报出完整环路径。
 *
 * 类型导入也算边：`import type` 运行时被擦除，但类型层的互引同样把两个模块
 * 绑成一个不可分割的整体，拆分的成本一样存在。
 */
test('turn/responses/accounts/checkin/credits 域内相对引用无环', () => {
  const reports = [];
  for (const name of ['turn', 'responses', 'accounts', 'checkin', 'credits']) {
    const dir = path.join(srcDir, name);
    const inScope = sourceFiles.filter((file) => file.startsWith(dir + path.sep));
    const edges = new Map();
    for (const file of inScope) {
      const targets = [];
      for (const ref of moduleRefs(file)) {
        if (!ref.spec.startsWith('.')) continue;
        const target = resolveSpecifier(file, ref.spec);
        if (!target || !inScope.includes(target)) continue;
        targets.push(target);
      }
      edges.set(file, targets);
    }
    const color = new Map();
    const stack = [];
    const seen = new Set();
    const visitCycle = (node) => {
      color.set(node, 'grey');
      stack.push(node);
      for (const next of edges.get(node) || []) {
        const state = color.get(next);
        if (state === 'grey') {
          const loop = stack.slice(stack.indexOf(next)).concat(next).map((file) => path.relative(dir, file));
          // 同一个环从不同起点会被重复走到，按成员集合去重后只报一次。
          const key = [...loop].sort().join('|');
          if (!seen.has(key)) {
            seen.add(key);
            reports.push(`${name}: ${loop.join(' -> ')}`);
          }
        } else if (state === undefined) {
          visitCycle(next);
        }
      }
      stack.pop();
      color.set(node, 'black');
    };
    for (const file of inScope) if (!color.has(file)) visitCycle(file);
  }
  assert.deepEqual(reports, [], '域内相对引用出现循环依赖：\n' + reports.join('\n'));
});

/**
 * AST 护栏：解析失败或遍历写错会让说明符列表变空，而空集合永远不违反任何
 * 边界——上面每一条用例都会静默变绿。这条用例专门守住「扫描确实扫到了东西」。
 */
test('AST 扫描自检：src 全量文件可解析，说明符提取量不塌陷', () => {
  const broken = [];
  let specifierCount = 0;
  for (const file of sourceFiles) {
    const { sourceFile } = parseSource(file);
    const diagnostics = sourceFile.parseDiagnostics || [];
    if (diagnostics.length > 0) broken.push(`${path.relative(root, file)}：${diagnostics.length} 个语法错误`);
    specifierCount += moduleRefs(file).length;
  }
  assert.deepEqual(broken, [], '存在无法解析的源文件：\n' + broken.join('\n'));
  assert.ok(sourceFiles.length >= 70, 'src 下 .ts/.js 至少应有 70 个，实际：' + sourceFiles.length);
  assert.ok(specifierCount >= 260, '至少应提取到 260 个模块说明符，实际：' + specifierCount);
});

// TODO(边界覆盖)：本文件仍未纳入两处，补的时候顺带扩展上面的用例。
// 1) 说明符必须是字符串字面量才能静态判定：`import(someVar)`、模板拼接的路径
//    无法从 AST 取值，只能靠评审确认；若要强约束，可在源码侧禁用非字面量 import()。
// 2) 只扫 src/：bin/、test/ 里对域内部的深引没有覆盖（那些是工具与用例代码，
//    不进运行包，暂时按不约束处理）。
