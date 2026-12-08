/**
 * `scripts/eval-agent-docs.mjs` 自测：
 *
 *   node scripts/tests/eval-agent-docs-test.mjs
 *
 * 三件事必须成立，否则这个评测就是在自欺：
 *   1. **不污染工作区**：所有反面补丁都打在临时沙箱里，真仓库一个文件都不许变；
 *   2. **门禁不是恒红**：同一个沙箱不打补丁时，对应门禁必须绿 ——
 *      否则"6/6 拦住"只是"6 次都因为别的原因红了"；
 *   3. **每条 fixture 红在该红的地方**：只看退出码不够，还要匹配到那一行。
 *
 * ## 两套口径（由「本机有没有 typescript」决定）
 *
 * CI 的 server / macos job 是 `npm install --omit=dev`，那里没有 typescript →
 * `symbols` 门禁跑不了。那种环境下**必须显式跳过并说清跳过了几条**，
 * 不许拿 4/4 冒充 6/6；同时 CLI 的默认严格行为（缺 TS 就退 1）也要在这里锁住。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  COMMAND_LIST,
  FIXTURES,
  armContexts,
  estimateTokens,
  hasTypescript,
  makeSandbox,
  runGate,
  runWithAgent,
  verifyFixtures,
} from '../eval-agent-docs.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const TOOL = path.join(REPO_ROOT, 'scripts', 'eval-agent-docs.mjs');

/** 本机有没有 typescript：决定下面走「全量」还是「跳过 symbols」那套断言。 */
const HAS_TS = hasTypescript(REPO_ROOT);
const USABLE = HAS_TS ? FIXTURES : FIXTURES.filter((f) => f.gate !== 'symbols');
const SKIPPED = FIXTURES.length - USABLE.length;
const GATES = HAS_TS ? ['symbols', 'style', 'spec'] : ['style', 'spec'];

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`✗ ${name}\n  ${err?.message || err}`);
  }
}

if (!HAS_TS) {
  console.log('⏭  本机没装 typescript（server devDependencies）：跳过 symbols 相关断言，'
    + `只验 ${USABLE.length}/${FIXTURES.length} 条夹具 + 无 TS 时的 CLI 口径。\n`);
}

await test('estimateTokens：中文比 ASCII 贵，空串为 0', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('x'.repeat(40)), 10);
  assert.ok(estimateTokens('中'.repeat(40)) > estimateTokens('x'.repeat(40)));
});

await test('★ hasTypescript：与真仓库现状一致；空目录必须是 false', () => {
  assert.equal(hasTypescript(REPO_ROOT), HAS_TS, '判定要和本进程看到的现实一致');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-no-ts-'));
  try {
    assert.equal(hasTypescript(empty), false, '空目录不许被判成"有 typescript"');
    fs.mkdirSync(path.join(empty, 'server', 'node_modules', 'typescript', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(empty, 'server', 'node_modules', 'typescript', 'lib', 'typescript.js'), '', 'utf8');
    assert.equal(hasTypescript(empty), true, '文件在那里就必须认（否则跳过逻辑会误开）');
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

await test('三臂上下文：A ⊂ B ⊂ C，且 Arm C 覆盖全部 docs', () => {
  const arms = armContexts({ root: REPO_ROOT });
  assert.ok(arms.A.text.length > 0 && arms.A.files.length === 0, 'Arm A 只有命令表');
  assert.ok(arms.B.text.length > arms.A.text.length, 'Arm B 必须比 A 多（AGENTS.md）');
  assert.ok(arms.C.text.length > arms.B.text.length, 'Arm C 必须比 B 多（全量 docs）');
  assert.deepEqual(arms.B.files, ['AGENTS.md']);
  const docCount = fs.readdirSync(path.join(REPO_ROOT, 'docs')).filter((n) => n.endsWith('.md')).length;
  assert.equal(arms.C.files.length, docCount + 1, 'Arm C = AGENTS.md + 全部 docs');
  assert.ok(arms.A.text.startsWith(COMMAND_LIST.split('\n')[0]));
});

await test(`★ 门禁不是恒红：干净的沙箱里 ${GATES.join(' / ')} 全是绿的`, () => {
  const sb = makeSandbox({ withDocs: true });
  try {
    for (const gate of GATES) {
      const r = runGate(sb, gate);
      assert.equal(r.status, 0, `干净沙箱里 ${gate} 门禁应当绿：\n${r.out.slice(0, 800)}`);
    }
  } finally {
    fs.rmSync(sb, { recursive: true, force: true });
  }
});

await test(`★ 反面补丁全部被对应门禁拦住（${USABLE.length}/${FIXTURES.length} 条，红在该红的那一行）`, () => {
  const rows = verifyFixtures({ fixtures: USABLE });
  assert.equal(rows.length, USABLE.length);
  const missed = rows.filter((r) => !r.blocked);
  assert.deepEqual(missed, [], `没拦住：${missed.map((m) => `${m.id}(status=${m.status})`).join(', ')}`);
  for (const r of rows) {
    assert.notEqual(r.status, 0, `${r.id} 应当红`);
    assert.equal(r.hit, true, `${r.id} 红在别处（输出没命中预期关键行）`);
  }
  assert.equal(rows.length + SKIPPED, FIXTURES.length, '跳过数要对得上');
});

await test('★ 不污染工作区：补丁路径在真仓库里都不存在', () => {
  for (const rel of [
    'server/src/__eval_bad_symbol.js',
    'server/src/__eval_bad_tool.js',
    'app/lib/__eval_bad_icon.dart',
    'app/lib/__eval_big.dart',
    'server/tests/__eval_fake.mjs',
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), false, `真仓库里不该有 ${rel}`);
  }
  for (const fixture of FIXTURES) assert.equal(fixture.apply.length, 1);
  const pitfalls = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'PITFALLS.md'), 'utf8');
  assert.equal(pitfalls.includes('scripts/nope-does-not-exist.mjs'), false, '真仓库的 PITFALLS 被写脏了');
});

if (HAS_TS) {
  await test('★ CLI --dry-run（严格模式）：退出码 0，矩阵打出 6/6 与三臂成本', () => {
    const run = spawnSync(process.execPath, [TOOL, '--dry-run'], { encoding: 'utf8', timeout: 300_000 });
    assert.equal(run.status, 0, `应当成功：\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /Arm A/);
    assert.match(run.stdout, /Arm C/);
    assert.match(run.stdout, /拦截率：6\/6（100%）/);
    assert.equal(/跳过 \d+ 条/.test(run.stdout), false, '有 typescript 时不许有跳过提示');
  });

  await test('CLI --dry-run --json：机器可读，拦截率 1、没有跳过', () => {
    const run = spawnSync(process.execPath, [TOOL, '--dry-run', '--json'], { encoding: 'utf8', timeout: 300_000 });
    assert.equal(run.status, 0);
    const json = JSON.parse(run.stdout);
    assert.equal(json.arms.length, 3);
    assert.equal(json.fixtures.length, FIXTURES.length);
    assert.equal(json.skippedFixtures, 0);
    assert.equal(json.hasTypescript, true);
    assert.equal(json.interceptRate, 1);
    assert.ok(json.arms[2].tokens > json.arms[0].tokens, 'Arm C 必须比 Arm A 贵');
  });
} else {
  await test('★ CLI 无 typescript 时默认严格失败（并说清怎么装 / 怎么显式跳过）', () => {
    const run = spawnSync(process.execPath, [TOOL, '--dry-run'], { encoding: 'utf8', timeout: 300_000 });
    assert.equal(run.status, 1, '默认不许静默少跑两条还报通过');
    assert.match(run.stderr, /找不到 server\/node_modules\/typescript/);
    assert.match(run.stderr, /npm install/);
    assert.match(run.stderr, /--skip-if-no-ts/);
  });

  await test(`★ CLI --skip-if-no-ts：只跑 ${USABLE.length} 条并**明确标注**跳过 ${SKIPPED} 条`, () => {
    const run = spawnSync(process.execPath, [TOOL, '--dry-run', '--skip-if-no-ts'], { encoding: 'utf8', timeout: 300_000 });
    assert.equal(run.status, 0, `应当成功：\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, new RegExp(`跳过 ${SKIPPED} 条 symbols 夹具`));
    assert.match(run.stdout, new RegExp(`拦截率：${USABLE.length}/${USABLE.length}`));
    assert.equal(/拦截率：6\/6/.test(run.stdout), false, '跳过时不许报 6/6（那是伪造）');

    const json = JSON.parse(spawnSync(process.execPath, [TOOL, '--dry-run', '--skip-if-no-ts', '--json'],
      { encoding: 'utf8', timeout: 300_000 }).stdout);
    assert.equal(json.skippedFixtures, SKIPPED);
    assert.equal(json.hasTypescript, false);
    assert.equal(json.fixtures.length, USABLE.length);
  });
}

await test('★ --run-cmd 契约：外部 agent 什么都不做时，门禁仍然是红（Pass=0）', async () => {
  // 只跑一条 fixture × 三臂，避免复制一堆沙箱；
  // 没装 typescript 时换用 style 夹具（symbols 那条在那种环境本来就跑不了）。
  const arms = armContexts({ root: REPO_ROOT });
  const one = [HAS_TS ? FIXTURES[0] : FIXTURES.find((f) => f.gate === 'style')];
  const rows = runWithAgent({
    cmd: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    arms,
    fixtures: one,
  });
  assert.equal(rows.length, 3, '一条 fixture × 三臂');
  for (const row of rows) {
    assert.equal(row.agentStatus, 0, '假 agent 自己应当成功退出');
    assert.equal(row.pass, false, '它没改任何东西，门禁必须仍然红');
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`\neval-agent-docs：${results.length - failed.length}/${results.length} 通过`
  + (HAS_TS ? '' : `（无 typescript 环境：跳过 ${SKIPPED} 条 symbols 夹具）`));
if (failed.length) process.exit(1);
