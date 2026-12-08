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
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  COMMAND_LIST,
  FIXTURES,
  armContexts,
  estimateTokens,
  makeSandbox,
  runGate,
  runWithAgent,
  verifyFixtures,
} from '../eval-agent-docs.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const TOOL = path.join(REPO_ROOT, 'scripts', 'eval-agent-docs.mjs');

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

await test('estimateTokens：中文比 ASCII 贵，空串为 0', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('x'.repeat(40)), 10);
  assert.ok(estimateTokens('中'.repeat(40)) > estimateTokens('x'.repeat(40)));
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

await test('★ 门禁不是恒红：干净的沙箱里每条门禁都是绿的', () => {
  // 只测一类沙箱就够：三套门禁里 check-style 最"吵"，它绿了另两个才有意义。
  const sb = makeSandbox({ withDocs: true });
  try {
    for (const gate of ['symbols', 'style', 'spec']) {
      const r = runGate(sb, gate);
      assert.equal(r.status, 0, `干净沙箱里 ${gate} 门禁应当绿：\n${r.out.slice(0, 800)}`);
    }
  } finally {
    fs.rmSync(sb, { recursive: true, force: true });
  }
});

await test('★ 六类反面补丁全部被对应门禁拦住（红在该红的那一行）', () => {
  const rows = verifyFixtures();
  assert.equal(rows.length, FIXTURES.length);
  const missed = rows.filter((r) => !r.blocked);
  assert.deepEqual(missed, [], `没拦住：${missed.map((m) => `${m.id}(status=${m.status})`).join(', ')}`);
  for (const r of rows) {
    assert.notEqual(r.status, 0, `${r.id} 应当红`);
    assert.equal(r.hit, true, `${r.id} 红在别处（输出没命中预期关键行）`);
  }
});

await test('★ 不污染工作区：补丁路径在真仓库里都不存在', () => {
  for (const fixture of FIXTURES) {
    // 每条 fixture 打的补丁都必须落在沙箱里，真仓库不许出现这些文件
    const probes = [
      'server/src/__eval_bad_symbol.js',
      'server/src/__eval_bad_tool.js',
      'app/lib/__eval_bad_icon.dart',
      'app/lib/__eval_big.dart',
      'server/tests/__eval_fake.mjs',
    ];
    for (const rel of probes) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), false, `真仓库里不该有 ${rel}`);
    }
    assert.equal(fixture.apply.length, 1);
  }
  // docs 那条 fixture 往 PITFALLS 里追加了内容 —— 真仓库里不该出现那行
  const pitfalls = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'PITFALLS.md'), 'utf8');
  assert.equal(pitfalls.includes('scripts/nope-does-not-exist.mjs'), false, '真仓库的 PITFALLS 被写脏了');
});

await test('★ CLI --dry-run：退出码 0，矩阵打出 6/6 与三臂成本', () => {
  const run = spawnSync(process.execPath, [TOOL, '--dry-run'], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(run.status, 0, `应当成功：\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /Arm A/);
  assert.match(run.stdout, /Arm C/);
  assert.match(run.stdout, /拦截率：6\/6（100%）/);
});

await test('CLI --dry-run --json：机器可读且拦截率为 1', () => {
  const run = spawnSync(process.execPath, [TOOL, '--dry-run', '--json'], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(run.status, 0);
  const json = JSON.parse(run.stdout);
  assert.equal(json.arms.length, 3);
  assert.equal(json.fixtures.length, FIXTURES.length);
  assert.equal(json.interceptRate, 1);
  assert.ok(json.arms[2].tokens > json.arms[0].tokens, 'Arm C 必须比 Arm A 贵');
});

await test('★ --run-cmd 契约：外部 agent 什么都不做时，门禁仍然是红（Pass=0）', async () => {
  // 只跑一条 fixture × 三臂，避免复制 18 份沙箱；命令用一个必然成功但什么都不改的进程。
  const arms = armContexts({ root: REPO_ROOT });
  const one = [FIXTURES[0]];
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
console.log(`\neval-agent-docs：${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
