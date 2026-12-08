/**
 * 受管任务的终态回报 → 主控总汇总批次封口（task-runtime 的接线）。
 *   node tests/task-runtime-chief-summary.mjs
 *
 * ## 守什么
 *
 * 部门子任务跑完/受阻时，`reportTerminal` 要在**主控私聊**里把它记进汇总账本，
 * 而不是刷一条 400 字 system 卡。这段接线用了两个跨模块函数
 * （`shouldSealTaskRunBatch` / `isMainChatBusy`）；漏掉任何一个 import，
 * 整段就会被 `try/catch` 吞成「任务终态回报失败」——
 * 用户那边表现为：任务明明结束了，主控却永远不给汇总。
 *
 * 这条路径只在「部门任务 + 来源是主控私聊」时才走到，所以从没被点过。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-taskterm-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_TASK_INTAKE: '0',
  ORBIS_LESSON_REFLECT: '0',
});
for (const d of [process.env.ORBIS_HOME, process.env.ORBIS_WORKSPACE, process.env.PI_CODING_AGENT_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}
globalThis.fetch = () => {
  throw new Error('测试期间不允许联网');
};

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { createTaskRun } = await import(src('tasks/task-run-factory.js'));
const { createChildTask } = await import(src('tasks/task-subtasks.js'));
const { reduceTaskRun } = await import(src('tasks/task-reduce.js'));
const { EVENT } = await import(src('tasks/task-contract.js'));
const { createTaskRuntime } = await import(src('tasks/task-runtime.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const chief = store.mainBot();
const member = store.createBot({ name: '汇总成员', persona: '干活的' });
const dept = store.createGroup({ name: '汇总部门', botIds: [chief.id, member.id], leadBotId: chief.id });
const dm = store.ensureDm(chief.id);
const taskRuns = store.taskRuns;

/** 一条「从主控私聊派给部门」的受管任务。 */
async function makeTask(idSuffix) {
  const id = 'tr_term' + idSuffix;
  const requestId = 'rq_term' + idSuffix;
  const built = createTaskRun({
    id,
    requestId,
    requesterId: 'local',
    at: Date.now(),
    // ★ 来源是主控私聊 —— 这是整段汇总接线的唯一入口条件
    origin: { roomId: dm.id },
    owner: { departmentId: dept.id, leadBotId: chief.id },
    budget: { maxRuns: null },
    goal: {
      requirement: '让部门交一份东西 ' + idSuffix,
      verification: [{ id: 'v1', kind: 'expert', description: '负责人确认' }],
    },
  });
  assert.equal(built.ok, true, '建任务应成功：' + (built.text ?? ''));
  const accepted = await taskRuns.acceptRequest({
    requesterId: 'local', requestId, fingerprint: 'fp-term-' + idSuffix, build: () => built.taskRun, at: Date.now(),
  });
  assert.equal(accepted.ok, true, '接单应成功：' + (accepted.text ?? ''));
  return taskRuns.read(id).taskRun;
}

/** 把一条任务推到指定终态（走真实归约器，不手改 JSON）。 */
async function forceState(id, type, extra = {}) {
  await taskRuns.mutate(id, {
    mutate: (cur) => reduceTaskRun(cur, {
      type, revision: cur.revision, at: Date.now(), sequence: cur.sequence + 1, ...extra,
    }).taskRun,
  });
}

const logs = [];
function makeRuntime() {
  return createTaskRuntime({
    taskRuns,
    runner: { store, isBusy: () => false },
    routeOf: () => ({ roomId: dm.id, botId: chief.id, kind: 'dm' }),
    emit: () => {},
    log: (...args) => logs.push(args.map(String).join(' ')),
  });
}

await test('★ 部门子任务受阻 → 进主控汇总账本（不再因漏导 throws 而静默失败）', async () => {
  const root = await makeTask('A');
  const kid = await createChildTask({
    taskRuns,
    parentTaskRun: root,
    botId: member.id,
    goal: { requirement: '子活', verification: [{ id: 'v1', kind: 'expert', description: '成员确认' }] },
  });
  assert.equal(kid.ok, true, kid.text ?? '');
  await forceState(kid.child.id, EVENT.blocked, { reason: '鉴权失败' });

  const runtime = makeRuntime();
  try {
    // 根任务还没结束 → onSetAutonomy 会走一遍整棵树的 notifyTaskChanged，
    // 其中就包含刚受阻的子任务（这就是要测的那条终态回报路径）。
    const r = await runtime.onSetAutonomy({ taskRunId: kid.child.id, autonomous: false });
    assert.equal(r.ok, true, r.text ?? '');

    const batches = store.chiefSummaries().filter((b) => b.originTurnKey === `task:${root.id}`);
    assert.equal(batches.length, 1, '同一根任务只能有一个汇总批次');
    const batch = batches[0];
    assert.equal(batch.originRoomId, dm.id, '批次要落在主控私聊');
    const target = (batch.targets ?? []).find((t) => t.refId === kid.child.id);
    assert.ok(target, '受阻的子任务必须是这条批次里的一个目标');
    assert.equal(target.status, 'failed', '受阻 = failed');
    assert.equal(target.error, '鉴权失败', '失败原因要带过去');
    // 快速失败：没有兄弟在跑 → 立刻封口
    assert.equal(batch.dispatchOpen, false, '没有兄弟在跑时必须立刻封口，否则汇总永远发不出去');
  } finally {
    runtime.supervisor.dispose?.();
  }
  assert.equal(
    logs.some((l) => l.includes('任务终态回报失败')), false,
    '这条路径不许被 catch 吞掉：' + logs.filter((l) => l.includes('任务终态回报失败')).join(' | '),
  );
});

await test('已有兄弟在跑时不封口（等它们回来，不把批次催熟）', async () => {
  const root = await makeTask('B');
  const kidA = await createChildTask({
    taskRuns, parentTaskRun: root, botId: member.id,
    goal: { requirement: '子活A', verification: [{ id: 'v1', kind: 'expert', description: '确认' }] },
  });
  const kidB = await createChildTask({
    taskRuns, parentTaskRun: root, botId: member.id,
    goal: { requirement: '子活B', verification: [{ id: 'v1', kind: 'expert', description: '确认' }] },
  });
  assert.equal(kidA.ok, true, kidA.text ?? '');
  assert.equal(kidB.ok, true, kidB.text ?? '');
  // A 完成（带交付），B 还在 queued → 批次要等 B
  await taskRuns.mutate(kidA.child.id, {
    mutate: (cur) => ({
      ...cur,
      revision: cur.revision + 1,
      sequence: cur.sequence + 1,
      state: 'completed',
      delivery: { summary: 'A 干完了', artifacts: [], messageId: null },
      updatedAt: Date.now(),
    }),
  });

  const runtime = makeRuntime();
  try {
    const r = await runtime.onSetAutonomy({ taskRunId: kidA.child.id, autonomous: false });
    assert.equal(r.ok, true, r.text ?? '');
    const batch = store.chiefSummaries().find((b) => b.originTurnKey === `task:${root.id}`);
    assert.ok(batch, 'A 报过一次之后批次就该存在');
    assert.equal(batch.dispatchOpen, true, 'B 还在 queued，这批不能封口');
  } finally {
    runtime.supervisor.dispose?.();
  }
});

clearTimeout(store.saveTimer);

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(fixture, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
