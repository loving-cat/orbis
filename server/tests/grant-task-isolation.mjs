/**
 * 任务级授权不能跨任务借：普通聊天（没有任务上下文）**不许**命中别的任务批的授权。
 *   node tests/grant-task-isolation.mjs
 *
 * 回归的是一个真实越权：`candidatesFor` 以前写成
 *   .filter((g) => !taskId || !g.taskId || g.taskId === taskId)
 * 于是 taskId 为 null（普通聊天）时第一个 `!taskId` 就短路为真 ——
 * 任何任务级授权全部放行。用户在任务 A 里批准过"写盘 + 联网"，
 * 之后随便开个聊天窗，那个 bot 就能直接拿着 task A 的票写盘。
 *
 * 守四条：
 *   ① 全局授权（没有 taskId）任何上下文都能用 —— 别把它一起锁死；
 *   ② 带 taskId 的授权，只有**同一个非空 taskId** 能命中；
 *   ③ 别的任务、以及没有任务的普通聊天，一律拿不到；
 *   ④ 显式 grantId 指名道姓时要照旧放行（那是用户在界面上点的"就用这张"）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-grant-isolation-'));
Object.assign(process.env, {
  ORBIS_HOME: path.join(root, 'data'),
  ORBIS_WORKSPACE: path.join(root, 'workspace'),
  ORBIS_PROBE: '0',
});
fs.mkdirSync(process.env.ORBIS_WORKSPACE, { recursive: true });

const { createGrantGate } = await import('../src/grant-gate.js');

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

// expiresAt 用「从现在往后推」，否则写死的时间戳一旦过了就变成 expired
const NOW = Date.now();

/** 直接往 store 里塞授权记录（跳过 create 的审批流程）。 */
function gateWith(records) {
  // store 的形状跟真的一致：授权读的是 `store.state.grants`（见 grant-gate.js:88）
  const store = { state: { grants: records, grantAudit: [] }, scheduleSave: () => {} };
  return createGrantGate({
    store,
    // 必须和记录里的 policyRevision 同形态（字符串），否则一路 policy_changed
    currentPolicyRevision: () => '1',
    currentGeneration: () => '1',
    bus: null,
    log: () => {},
  });
}

function grant(over = {}) {
  return {
    id: over.id ?? 'g1',
    // normalizeGrant 只认 user / savedRule / legacyPolicy 这几种来源
    source: 'user',
    subject: { botId: 'b1' },
    actions: over.actions ?? ['file.write'],
    // 资源形状是 { kind, ref }（不是 {type, value}）
    resources: over.resources ?? [{ kind: 'path', ref: '/work/proj' }],
    mode: 'project',
    createdAt: NOW - 1000,
    expiresAt: Date.now() + 3600_000,
    maxUses: over.maxUses ?? null,
    usedUses: 0,
    createdByGeneration: '1',
    policyRevision: '1',
    ...(over.taskId !== undefined ? { taskId: over.taskId } : {}),
  };
}

/** 走 check()：它内部就是 candidatesFor + verdictFor 那条真实链路。 */
function canUse(gate, { taskId = null, grantId = null } = {}) {
  const res = gate.check({
    subject: { botId: 'b1' },
    action: 'file.write',
    targets: [{ kind: 'path', ref: '/work/proj/a.txt' }],
    taskId,
    grantId,
  });
  return { ok: res.ok === true, code: res.code ?? null };
}

const subject = 'b1';

test('① 全局授权（无 taskId）：普通聊天、任务里、别的任务里都能用', () => {
  for (const taskId of [null, 'task-A', 'task-B']) {
    const r = canUse(gateWith([grant({ taskId: undefined })]), { taskId });
    assert.equal(r.ok, true, `taskId=${taskId} 应该能用全局授权，实际 ${r.code}`);
  }
});

test('★★ ② 任务级授权：只有同一个非空 taskId 能命中', () => {
  const r = canUse(gateWith([grant({ taskId: 'task-A' })]), { taskId: 'task-A' });
  assert.equal(r.ok, true, `本任务应该能用，实际 ${r.code}`);
});

test('★★ ③ 普通聊天（taskId 为空）拿不到别的任务的授权', () => {
  const r = canUse(gateWith([grant({ taskId: 'task-A' })]), { taskId: null });
  assert.equal(r.ok, false, '这是越权：修复前 !taskId 短路，会直接放行');
  assert.equal(r.code, 'no_grant', `应报没有授权，实际 ${r.code}`);
});

test('★★ ④ 别的任务也拿不到（同一条授权只归它自己那个任务）', () => {
  const r = canUse(gateWith([grant({ taskId: 'task-A' })]), { taskId: 'task-B' });
  assert.equal(r.ok, false, 'task-B 不该借到 task-A 的票');
  assert.equal(r.code, 'no_grant');
});

test('⑤ 同时存在全局与任务级授权时：普通聊天走全局那条，不借任务级', () => {
  const records = [
    grant({ id: 'g-global', taskId: undefined, resources: [{ kind: 'path', ref: '/work/proj' }] }),
    grant({ id: 'g-taskA', taskId: 'task-A', resources: [{ kind: 'path', ref: '/work/other' }] }),
  ];
  // 要一个只有任务级那条才覆盖的目标：普通聊天必须被拒
  const g = gateWith(records);
  const res = g.check({
    subject: { botId: subject },
    action: 'file.write',
    targets: [{ kind: 'path', ref: '/work/other/x.txt' }],
    taskId: null,
  });
  assert.equal(res.ok, false, '任务级那条的范围不该被普通聊天借到');
});

test('⑥ 显式 grantId 指名道姓时要照旧放行（用户在界面上点的「就用这张」）', () => {
  const g = gateWith([grant({ id: 'g-named', taskId: 'task-A' })]);
  const res = g.check({
    subject: { botId: subject },
    action: 'file.write',
    targets: [{ kind: 'path', ref: '/work/proj/a.txt' }],
    taskId: null,
    grantId: 'g-named',
  });
  assert.equal(res.ok, true, `显式指定 grantId 应该放行，实际 ${res.code}`);
});

let failed = 0;
console.log('\n================ 任务级授权隔离 ================');
for (const r of results) {
  if (r.ok) console.log(`✓ ${r.name}`);
  else {
    failed++;
    console.log(`✗ ${r.name}\n     ${r.err}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
