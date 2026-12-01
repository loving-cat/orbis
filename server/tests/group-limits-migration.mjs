/**
 * 群聊轮次预算的迁移与上界。
 *   node tests/group-limits-migration.mjs
 *
 * 这块的历史坑（真实发生过，不是假设）：
 *   · 老 state 里躺着一批**改默认值也挪不动**的数（`maxSteps: 1500`、`maxRuns: 100`），
 *     因为迁移靠一个一次性布尔 `groupLimitsMigrated`，它早就 true 了；
 *   · App 的「部门预算」面板每次保存都把五个字段整表提交，所以历史上点过一次
 *     "保存"，五个数就全被钉成当时的显示值；
 *   · `positiveIntOrDefault` 只有下界没有上界，1500 这种值能一路进到会话预算里。
 *
 * 这里钉住四条：
 *   ① 值等于某代历史默认 → 升到当前默认（且不吃掉用户真改过的）；
 *   ② 越界值 → clamp 到上界，并把原值记进 groupLimitsUnknown；
 *   ③ 迁移是幂等的：连调两次 groupLimits() 不再改动任何字节；
 *   ④ 写入口（updateGroupLimits / App 面板 / 主控 set_limits）也 clamp。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const HOME = path.join(os.tmpdir(), `orbis-group-limits-${process.pid}-${Date.now()}`);
process.env.ORBIS_HOME = HOME;
fs.rmSync(HOME, { recursive: true, force: true });
fs.mkdirSync(path.join(HOME, 'rooms'), { recursive: true });

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

// 用「先写 state.json 再 import」的方式模拟老用户的现场。
// store 是模块级单例，所以每个场景要开一个新目录 + 新进程太贵 ——
// 这里直接改 state 后重新调 groupLimits()，走的是同一条迁移路径。
fs.writeFileSync(
  path.join(HOME, 'state.json'),
  JSON.stringify({
    version: 2,
    bots: {},
    rooms: {},
    devices: {},
    sessions: {},
    // 现场快照：来历不明的 100 / 1500，flag 早就是 true
    groupLimits: {
      leadTurns: 15,
      memberTurns: 15,
      maxRuns: 100,
      maxSteps: 1500,
      turnMaxMs: 600_000,
    },
    groupLimitsMigrated: true,
  }),
);

const { GROUP_LIMITS_DEFAULT, store } = await import('../src/store.js');

await test('① 老 state 的「历史默认值」被迁到当前默认，不受一次性 flag 阻挡', () => {
  // groupLimitsMigrated 是 true（老代码拆的雷），新逻辑不该认它
  assert.equal(store.state.groupLimitsMigrated, true, '前提：老 flag 还在');
  const l = store.groupLimits();
  assert.equal(l.maxRuns, GROUP_LIMITS_DEFAULT.maxRuns, 'maxRuns=100 是历史默认值，应迁到当前默认');
  assert.notEqual(store.state.groupLimitsSchema, undefined, '迁移后应该写下 schema 版本');
});

await test('② 越界值被 clamp 到上界，原值留痕在 groupLimitsUnknown', () => {
  const l = store.groupLimits();
  assert.ok(l.maxSteps <= 120, `maxSteps 必须被 clamp 到 120 以内，实际 ${l.maxSteps}`);
  assert.equal(store.state.groupLimitsUnknown.maxSteps, 1500, '原始越界值要留痕，方便排查「谁写进来的」');
});

await test('③ 迁移幂等：连调两次 groupLimits() 一个字节都不变', () => {
  const first = JSON.stringify(store.groupLimits());
  store.groupLimits();
  store.groupLimits();
  const again = JSON.stringify(store.groupLimits());
  assert.equal(again, first, '迁移必须只发生一次，不能每次读都改 state');
});

await test('④ 用户显式改过的值不被迁移覆盖（哪怕他改成的正好是旧默认）', () => {
  // 用户明确把 maxRuns 设成 20（正好是上一代默认值）
  store.updateGroupLimits({ maxRuns: 20 });
  assert.equal(store.state.groupLimitsExplicit.maxRuns, true, '应该是显式设置');
  const l = store.groupLimits();
  assert.equal(l.maxRuns, 20, '用户显式设过 20，就不能被当成「旧默认」迁走');
  // 收尾：还原，别影响后面的用例
  store.updateGroupLimits({ maxRuns: GROUP_LIMITS_DEFAULT.maxRuns });
});

await test('⑤ 写入口也 clamp：面板/主控传 5000 不会原样落盘', () => {
  const l = store.updateGroupLimits({ maxSteps: 5000, maxRuns: 999, leadTurns: 999 });
  assert.ok(l.maxSteps <= 120, `maxSteps 应被 clamp，实际 ${l.maxSteps}`);
  assert.ok(l.maxRuns <= 50, `maxRuns 应被 clamp，实际 ${l.maxRuns}`);
  assert.ok(l.leadTurns <= 50, `leadTurns 应被 clamp，实际 ${l.leadTurns}`);
  // 收尾
  store.updateGroupLimits({
    leadTurns: GROUP_LIMITS_DEFAULT.leadTurns,
    maxRuns: GROUP_LIMITS_DEFAULT.maxRuns,
    maxSteps: GROUP_LIMITS_DEFAULT.maxSteps,
  });
});

await test('⑥ 整表提交但不改值：五个数一个字节不变（面板每次保存都会这么干）', () => {
  const before = JSON.stringify(store.state.groupLimits);
  const marks = JSON.stringify(store.state.groupLimitsExplicit ?? {});
  store.updateGroupLimits({ ...store.groupLimits() });
  store.updateGroupLimits({ ...store.groupLimits() });
  assert.equal(JSON.stringify(store.state.groupLimits), before, '值没变就不该改 state');
  assert.equal(
    JSON.stringify(store.state.groupLimitsExplicit ?? {}),
    marks,
    '值没变也不该把「显式设置」标脏',
  );
});

await test('⑦ 下界仍然有效：0/负数/NaN 保持原值（不能把群锁死）', () => {
  const before = store.groupLimits();
  for (const bad of [0, -1, 'abc', null, undefined]) {
    store.updateGroupLimits({ leadTurns: bad });
    assert.equal(store.groupLimits().leadTurns, before.leadTurns, `填 ${String(bad)} 应保持原值`);
  }
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : `\n     ${r.err}`}`);
  if (!r.ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
fs.rmSync(HOME, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
