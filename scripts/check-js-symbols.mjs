#!/usr/bin/env node
/**
 * JS 符号与工具签名静态门禁。
 *   node scripts/check-js-symbols.mjs [--skip-if-no-ts]
 *
 * ## 为什么要它
 *
 * PITFALLS #1/#2/#4/#6 和 coding-baseline #14 说明的是同一类事故：
 * **代码能跑通到某条分支，才在运行期炸**。四个真实案例：
 *
 *   · `useEffect` 里写了 `useState` 忘了 import → 只在用户点那一下炸；
 *   · `availableThinkingLevels` 漏导 → 模型菜单 500，但没人点菜单；
 *   · `desktopInputSession` 漏导 → 被 try/catch 吞成 null，用户永远看不到诊断；
 *   · `execute: async (params) => ...` 漏掉第一个 `_toolCallId` → 工具拿到的
 *     "参数"其实是那个 id 字符串，于是 bot 全叫「新 Bot」。
 *
 * 这四件事都能在**编译期**判定，所以做成门禁，不再靠人 review。
 *
 * ## 判什么（零容忍，只看高信噪比）
 *
 * 1. TS2304 / TS2552 —— Cannot find name（漏 import、拼错标识符）
 * 2. TS2305 —— 模块没有这个导出（`import { x } from` 里 x 不存在）
 * 3. TS2307 —— 找不到模块（路径写错 / 忘了带扩展名）
 * 4. TS2614 —— 模块没有 default（`import x from` 但对方是命名导出）
 * 5. AST：工具定义对象里的 `execute` 形参个数（见下）
 *
 * Node 标准全局（process / Buffer / fetch / URL …）不算"找不到的名字"：
 * 我们不装 @types/node，也不引人家的运行时类型，只看**本仓库自己**的符号。
 *
 * ## 工具 execute 的形参规则
 *
 * pi SDK 的签名是 `execute(toolCallId, params, signal, onUpdate, ctx)`。
 * 所以：
 *
 *   · 有参数的工具有几个参数就写几个形参（`(_toolCallId, params)`）——
 *     **恰好 1 个形参一律判红**：那个形参拿到的是 toolCallId，不是参数；
 *   · 真正无参的工具（`parameters: Type.Object({})`）允许 0 个形参；
 *   · 恒拒绝的占位工具（`return { isError: true, … }`）允许 0 个形参 ——
 *     它不读参数，刻意如此。
 *
 * ## 环境
 *
 * 需要 typescript（在 server 的 devDependencies 里，CI 的 sdk-types job 装了）。
 * 没装时**默认失败**并告诉你装什么；`--skip-if-no-ts` 只是给"只想跑别的检查"的环境
 * 留的口子，CI 不用它。
 *
 * 参数：
 *   --src=<dir>        扫哪个目录（默认 server/src；单测用它指向临时夹具）
 *   --skip-if-no-ts    没装 typescript 时跳过而不是失败
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 扫哪个目录：默认 server/src，单测用 --src 指到临时夹具。 */
function srcDirOf(argv) {
  const hit = argv.find((a) => a.startsWith('--src='));
  return hit ? path.resolve(hit.slice('--src='.length)) : path.join(ROOT, 'server', 'src');
}

/** 只拦这几个码：再放宽就变成"看谁都不顺眼"，再收紧就漏掉真事故。 */
const FATAL_CODES = new Map([
  [2304, 'Cannot find name'],
  [2552, 'Cannot find name（did you mean）'],
  [2305, 'Module has no exported member'],
  [2307, 'Cannot find module'],
  [2614, 'Module has no default export'],
]);

/** Node 22 标准全局：不装 @types/node 时它们会报 2304，但不是我们的事故。 */
const NODE_GLOBALS = new Set([
  'process', 'Buffer', 'console', 'fetch', 'URL', 'URLSearchParams',
  'AbortController', 'AbortSignal', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
  'TextEncoder', 'TextDecoder', 'crypto', 'structuredClone', 'queueMicrotask',
  'performance', 'globalThis', 'Intl', 'EventTarget', 'Response', 'Request',
  'Headers', 'ReadableStream', 'FormData', 'Blob', 'File', 'WebSocket',
  // ESM 里同样拿不到的类型/构造器，出现在类型注解位置时也会报 2304
  'NodeJS', 'BufferEncoding',
]);

/** 允许"看起来没参数"的两类：真无参工具、恒拒绝的占位工具。 */
const NO_ARG_SCHEMA = /Type\.Object\(\{\}\)$|properties:\{\}/;

/** typescript 模块（main 里装配一次，下面所有 AST 判断都用它）。 */
let ts = null;

function findTypeScript() {
  const candidates = [
    path.join(ROOT, 'server', 'node_modules', 'typescript'),
    path.join(ROOT, 'node_modules', 'typescript'),
  ];
  for (const dir of candidates) {
    const entry = path.join(dir, 'lib', 'typescript.js');
    if (fs.existsSync(entry)) return entry;
  }
  return null;
}

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');

/** 诊断 → 一行可读文本（带 文件:行）。 */
function formatDiagnostic(ts, diag) {
  const file = diag.file;
  const where = file && diag.start != null
    ? `${rel(file.fileName)}:${file.getLineAndCharacterOfPosition(diag.start).line + 1}`
    : '(全局)';
  const text = ts.flattenDiagnosticMessageText(diag.messageText, ' ');
  return { where, text, code: diag.code };
}

/** 从 "Cannot find name 'X'." 里取 X；取不到就当它不豁免。 */
function missingName(text) {
  const m = /Cannot find name '([^']+)'/.exec(text);
  return m ? m[1] : '';
}

/** 工具定义对象的 execute 形参检查（AST，不用正则）。 */
function scanToolSignatures(files) {
  const bad = [];
  let tools = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const props = new Map();
        for (const p of node.properties) {
          if (!p.name) continue;
          const key = ts.isIdentifier(p.name) ? p.name.text
            : ts.isStringLiteral(p.name) ? p.name.text : '';
          if (key) props.set(key, p);
        }
        // 工具定义 = 同时有 name + execute + (description | parameters)
        if (props.has('execute') && props.has('name')
          && (props.has('description') || props.has('parameters'))) {
          tools += 1;
          const exec = props.get('execute');
          const fn = ts.isMethodDeclaration(exec) ? exec
            : ts.isPropertyAssignment(exec)
              && (ts.isArrowFunction(exec.initializer) || ts.isFunctionExpression(exec.initializer))
              ? exec.initializer
              : null;
          if (fn) checkExec(fn, exec, props, sf, file, bad);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { bad, tools };
}

function checkExec(fn, execProp, props, sf, file, bad) {
  const arity = fn.parameters.length;
  const line = sf.getLineAndCharacterOfPosition(execProp.getStart(sf)).line + 1;
  const nameProp = props.get('name');
  const toolName = ts.isPropertyAssignment(nameProp) && ts.isStringLiteral(nameProp.initializer)
    ? nameProp.initializer.text
    : '(动态名字)';

  if (arity >= 2) return;
  // 恰好 1 个形参：这就是 PITFALLS #1，那个形参拿到的是 toolCallId。
  if (arity === 1) {
    bad.push({
      where: `${rel(file)}:${line}`,
      text: `工具 ${toolName} 的 execute 只有 1 个形参 —— 它拿到的是 toolCallId 而不是参数，`
        + '必须写成 execute: async (_toolCallId, params) => …',
    });
    return;
  }
  // 0 个形参：无参工具 / 恒拒绝的占位工具都合法，其余等于"声明了参数却永远读不到"。
  if (isNoArgSchema(ts, props.get('parameters')) || isRefusalStub(ts, fn)) return;
  bad.push({
    where: `${rel(file)}:${line}`,
    text: `工具 ${toolName} 声明了参数但 execute 一个形参都没有 —— 至少要 (_toolCallId, params)`,
  });
}

function isNoArgSchema(ts, paramProp) {
  if (!paramProp || !ts.isPropertyAssignment(paramProp)) return false;
  return NO_ARG_SCHEMA.test(paramProp.initializer.getText().replace(/\s+/g, ''));
}

/** 恒拒绝的占位工具：函数体只有一个 `return { …, isError: true, … }`（箭头简写也算）。 */
function isRefusalStub(ts, fn) {
  const body = fn.body;
  if (!body) return false;
  let expr = body;
  if (ts.isBlock(body)) {
    if (body.statements.length !== 1) return false;
    const stmt = body.statements[0];
    if (!ts.isReturnStatement(stmt) || !stmt.expression) return false;
    expr = stmt.expression;
  }
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!ts.isObjectLiteralExpression(expr)) return false;
  return expr.properties.some((p) => ts.isPropertyAssignment(p)
    && ts.isIdentifier(p.name) && p.name.text === 'isError'
    && p.initializer.kind === ts.SyntaxKind.TrueKeyword);
}

function main() {
  const skipIfNoTs = process.argv.includes('--skip-if-no-ts');
  const srcDir = srcDirOf(process.argv.slice(2));
  const tsEntry = findTypeScript();
  if (!tsEntry) {
    if (skipIfNoTs) {
      console.log('⏭  未安装 typescript（跳过符号门禁；CI 的 sdk-types job 会真跑）');
      return 0;
    }
    console.error('✗ 找不到 typescript —— 符号门禁需要编译期类型表。');
    console.error('   先在 server/ 装 devDependencies：cd server && npm install');
    console.error('   （只装了 --omit=dev 的环境用 --skip-if-no-ts 显式跳过，别默认放过）');
    return 1;
  }

  try {
    // typescript 是 CJS 包：从 ESM 里用 createRequire 直接 require 最稳
    ts = createRequire(import.meta.url)(tsEntry);
  } catch (err) {
    console.error(`✗ 加载 typescript 失败：${err?.message ?? err}`);
    return 1;
  }

  const files = listJsFiles(srcDir);
  const started = Date.now();
  const program = ts.createProgram(files, {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    skipLibCheck: true,
    types: [],
  });

  const problems = [];
  for (const diag of ts.getPreEmitDiagnostics(program)) {
    if (!FATAL_CODES.has(diag.code)) continue;
    const item = formatDiagnostic(ts, diag);
    if ((diag.code === 2304 || diag.code === 2552)
      && NODE_GLOBALS.has(missingName(item.text))) continue;
    problems.push(item);
  }

  const { bad, tools } = scanToolSignatures(files);
  problems.push(...bad);

  const ms = Date.now() - started;
  if (!problems.length) {
    console.log(`✓ JS 符号门禁通过（${files.length} 个文件 / ${tools} 个工具定义 / ${ms} ms）`);
    return 0;
  }
  console.error(`✗ JS 符号门禁失败：${problems.length} 处`);
  for (const p of problems) console.error(`  ${p.where}  ${p.text}`);
  console.error('\n这些都必须在编译期修掉：漏导就补 import，参数不对就按 SDK 签名写。');
  console.error('（PITFALLS #1/#2/#4/#6 讲的就是这几种；别用 try/catch 把它们藏起来）');
  return 1;
}

process.exitCode = (() => {
  try {
    return main();
  } catch (err) {
    console.error(`✗ 符号门禁自身出错：${err?.stack ?? err}`);
    return 1;
  }
})();
