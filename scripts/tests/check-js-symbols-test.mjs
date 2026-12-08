/**
 * `scripts/check-js-symbols.mjs` 自测：
 *
 *   node scripts/tests/check-js-symbols-test.mjs
 *
 * 一个静态门禁最容易写成的样子是"永远绿"（或者永远红）。所以每条判据都要
 * **红绿各跑一次**：先证明夹具写错时它真会红，再证明该绿的时候它不吵。
 *
 * 夹具全部落在临时目录，用 `--src=` 指过去 —— 不碰仓库里的 server/src。
 *
 * 依赖：需要 typescript（server 的 devDependencies）。CI 的 server job 是
 * `npm install --omit=dev`，那里没有 ts，所以这种情况**明确跳过**并单独验证
 * 「没装 ts 时的两种口径」（默认失败 / --skip-if-no-ts 跳过），而不是假装通过。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CHECKER = path.join(REPO_ROOT, 'scripts', 'check-js-symbols.mjs');
const TS_ENTRY = path.join(REPO_ROOT, 'server', 'node_modules', 'typescript', 'lib', 'typescript.js');
const HAS_TS = fs.existsSync(TS_ENTRY);

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`✗ ${name}\n  ${err?.message || err}`);
  }
}

/** 造一个只有 src 的临时根，把夹具写进去。 */
function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-symbols-'));
  const src = path.join(root, 'src');
  fs.mkdirSync(src, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(src, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, 'utf8');
  }
  return src;
}

function run(src = null, args = []) {
  const argv = [CHECKER, ...args];
  if (src) argv.push(`--src=${src}`);
  const r = spawnSync(process.execPath, argv, { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** 工具定义的最小上下文：不 import 真仓库，避免夹具跟着源码漂。 */
const TOOL_BLOCK = `
const defineTool = (t) => t;
const Type = { Object: (o) => o, String: () => 'string' };
`;

const TS_TESTS = () => {
  test('夹具基线：合法文件绿灯（含 Node 全局、无参工具、恒拒绝工具）', () => {
    const src = fixture({
      'ok.js': `${TOOL_BLOCK}
export const a = defineTool({
  name: 'two',
  description: '两参工具',
  parameters: Type.Object({ q: Type.String() }),
  execute: async (_toolCallId, params) => ({ content: [], details: { q: params.q } }),
});
export const b = defineTool({
  name: 'zero',
  description: '无参工具',
  parameters: Type.Object({}),
  execute: async () => ({ content: [], details: {} }),
});
export const c = defineTool({
  name: 'refuse',
  description: '恒拒绝',
  parameters: Type.Object({ q: Type.String() }),
  execute: async () => ({ content: [], details: {}, isError: true }),
});
export const d = [
  typeof process.pid, typeof Buffer.from('x'), typeof fetch, typeof globalThis,
  typeof setTimeout, typeof structuredClone, typeof URL,
].length;
`,
    });
    const r = run(src);
    assert.equal(r.status, 0, `应该绿：\n${r.out}`);
    assert.match(r.out, /门禁通过/);
    assert.match(r.out, /3 个工具定义/, '三个工具都要被认出来（否则 AST 那条其实没在跑）');
  });

  test('★ 漏导标识符（TS2304）必红', () => {
    const src = fixture({
      'missing.js': 'export const x = someUndefinedHelper(1);\n',
    });
    const r = run(src);
    assert.equal(r.status, 1, `应该红：\n${r.out}`);
    assert.match(r.out, /Cannot find name 'someUndefinedHelper'/);
  });

  test('Node 全局不误报（过滤 allowlist 真的生效）', () => {
    const src = fixture({
      'globals.js': 'export const a = [process.pid, Buffer.from("x"), fetch, globalThis, URL, TextEncoder, AbortController, performance, structuredClone, queueMicrotask].length;\n',
    });
    const r = run(src);
    assert.equal(r.status, 0, `不该因为没装 @types/node 就红：\n${r.out}`);
  });

  test('★ 路径写错的 import（TS2307）必红', () => {
    const src = fixture({
      'badimport.js': "import { y } from './nope-does-not-exist.js';\nexport const x = y;\n",
    });
    const r = run(src);
    assert.equal(r.status, 1, `应该红：\n${r.out}`);
    assert.match(r.out, /Cannot find module '\.\/nope-does-not-exist\.js'/);
  });

  test('★ 导入了对方没有的命名导出（TS2305）必红', () => {
    const src = fixture({
      'mod.js': 'export const real = 1;\n',
      'user.js': "import { notThere } from './mod.js';\nexport const x = notThere;\n",
    });
    const r = run(src);
    assert.equal(r.status, 1, `应该红：\n${r.out}`);
    assert.match(r.out, /has no exported member 'notThere'/);
  });

  test('★ 单参工具 execute（PITFALLS #1）必红', () => {
    const src = fixture({
      'single.js': `${TOOL_BLOCK}
export const t = defineTool({
  name: 'bad',
  description: '漏了 toolCallId',
  parameters: Type.Object({ q: Type.String() }),
  execute: async (params) => ({ content: [], details: { q: params } }),
});
`,
    });
    const r = run(src);
    assert.equal(r.status, 1, `应该红：\n${r.out}`);
    assert.match(r.out, /工具 bad 的 execute 只有 1 个形参/);
    assert.match(r.out, /拿到的是 toolCallId/);
  });

  test('★ 声明了参数却 0 形参的工具也红（参数永远读不到）', () => {
    const src = fixture({
      'zeroargs.js': `${TOOL_BLOCK}
export const t = defineTool({
  name: 'silently-ignores',
  description: '有参数但一个都不接',
  parameters: Type.Object({ q: Type.String() }),
  execute: async () => ({ content: [], details: {} }),
});
`,
    });
    const r = run(src);
    assert.equal(r.status, 1, `应该红：\n${r.out}`);
    assert.match(r.out, /声明了参数但 execute 一个形参都没有/);
  });

  test('非工具对象里的 execute(params) 不误报', () => {
    const src = fixture({
      'notatool.js': 'export const runner = {\n  execute: (params) => params,\n  run: () => 1,\n};\n',
    });
    const r = run(src);
    assert.equal(r.status, 0, `不是工具定义（没有 name/description）就不该管：\n${r.out}`);
  });

  test('空目录（0 文件）绿灯，不炸在空扫描上', () => {
    const src = fixture({});
    const r = run(src);
    assert.equal(r.status, 0, `空目录应当绿：\n${r.out}`);
    assert.match(r.out, /0 个文件/);
  });
};

const NO_TS_TESTS = () => {
  test('没装 typescript：默认失败，并说清装什么（不静默放过）', () => {
    const r = run(null, ['--src=' + fixture({})]);
    assert.equal(r.status, 1, `应该失败：\n${r.out}`);
    assert.match(r.out, /找不到 typescript/);
    assert.match(r.out, /npm install/);
  });

  test('--skip-if-no-ts 才允许显式跳过', () => {
    const r = run(null, ['--skip-if-no-ts', '--src=' + fixture({})]);
    assert.equal(r.status, 0, `显式跳过应当成功：\n${r.out}`);
    assert.match(r.out, /跳过/);
  });
};

if (HAS_TS) {
  TS_TESTS();
} else {
  console.log('⏭  本机没装 typescript（server devDependencies）→ 跳过编译期用例，只验没装时的口径');
  NO_TS_TESTS();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
