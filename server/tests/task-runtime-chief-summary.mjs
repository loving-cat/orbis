/**
 * 受管任务的终态回报 → 主控总汇总批次封口（task-runtime 的接线）。
 *   node tests/task-runtime-chief-summary.mjs
 *
 * ## 守什么
 *
 * 主控派出去的那件跑完/受阻时，`reportTerminal` 要在**主控私聊**里把它记进汇总账本，
 * 而不是刷一条 400 字 system 卡；部门内部派给成员的分工不报。这段接线用了跨模块函数
 * （`isMainChatBusy`）；漏掉 import，整段就会被 `try/catch` 吞成「任务终态回报失败」——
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

const batchesOf = (root) => store.chiefSummaries().filter((b) => b.originTurnKey === `task:${root.id}`);
/** 让宿主把这棵任务树的变化报一遍（走的就是任务变化时的那条通知路径）。 */
async function report(id) {
  const runtime = makeRuntime();
  try {
    const r = await runtime.onSetAutonomy({ taskRunId: id, autonomous: false });
    assert.equal(r.ok, true, r.text ?? '');
  } finally {
    runtime.supervisor.dispose?.();
  }
  assert.deepEqual(logs.filter((l) => l.includes('任务终态回报失败')), [], '这条路径不许被 catch 吞掉');
}

await test('★ 成员的分工受阻或完成：由部门负责人收口，不叫醒主控；受阻的在部门群里留一条', async () => {
  const root = await makeTask('A');
  const kids = [];
  for (const requirement of ['子活甲', '子活乙']) {
    const kid = await createChildTask({
      taskRuns, parentTaskRun: root, botId: member.id,
      goal: { requirement, verification: [{ id: 'v1', kind: 'expert', description: '成员确认' }] },
    });
    assert.equal(kid.ok, true, kid.text ?? '');
    kids.push(kid.child);
  }
  await forceState(kids[0].id, EVENT.blocked, { reason: '鉴权失败' });
  await taskRuns.mutate(kids[1].id, {
    mutate: (cur) => ({
      ...cur, revision: cur.revision + 1, sequence: cur.sequence + 1, state: 'completed',
      delivery: { summary: '乙干完了', artifacts: [], messageId: null }, updatedAt: Date.now(),
    }),
  });
  await report(kids[0].id);
  assert.deepEqual(batchesOf(root), [], '整件事还在做，主控这时总结只会和群里对不上');
  assert.ok(store.listMessages(dept.id, { limit: 50 }).some((m) => m.meta?.via === 'task_blocked_dept' && m.meta.taskRunId === kids[0].id));
});

await test('★ 派出去的那件受阻：进主控汇总账本，并立刻封口', async () => {
  const root = await makeTask('B');
  await forceState(root.id, EVENT.blocked, { reason: '鉴权失败' });
  await report(root.id);
  const [first, ...more] = batchesOf(root);
  assert.equal(more.length, 0, '同一件事只能有一个汇总批次');
  assert.equal(first.originRoomId, dm.id, '批次要落在主控私聊');
  assert.equal(first.dispatchOpen, false, '不封口汇总就永远发不出去');
  assert.deepEqual(first.targets.map((t) => [t.refId, t.status, t.error]), [[root.id, 'failed', '鉴权失败']]);
});

await test('★ 过一会儿自己会重试的不算受阻：不告诉主控、不收回临时授权；真停下来才报，带着原因', async () => {
  const root = await makeTask('C');
  const grant = { id: 'grant_retry', taskId: root.id };
  store.state.grants = [...(store.state.grants ?? []), grant];
  const notes = () => store.listMessages(dept.id, { limit: 50 }).filter((m) => m.meta?.via === 'task_blocked_dept' && m.meta.taskRunId === root.id);
  const set = (fields) => taskRuns.mutate(root.id, { mutate: (cur) => ({ ...cur, ...fields }) });
  await forceState(root.id, EVENT.blocked, { reason: '连不上模型接口' });

  for (const fields of [{ nextAction: { status: 'running' } }, { nextAction: null, retryAt: Date.now() + 2000 }]) {
    await set(fields);
    await report(root.id);
    assert.deepEqual([batchesOf(root).length, notes().length, grant.revokedAt], [0, 0, undefined], JSON.stringify(fields));
  }
  // 要等上几分钟的：部门群里只说一次，主控还是不用知道
  for (const attempt of [1, 2]) {
    await set({
      recoverableBlock: 'upstream', retryAt: Date.now() + 60_000, upstreamWait: { attempt },
      flags: { ...taskRuns.read(root.id).taskRun.flags, blockedAt: Date.now() + attempt },
    });
    await report(root.id);
    assert.deepEqual([batchesOf(root).length, notes().length, grant.revokedAt], [0, 1, undefined], '第 ' + attempt + ' 次');
  }

  await set({ recoverableBlock: null, retryAt: null, upstreamWait: null });
  await report(root.id);
  assert.deepEqual(batchesOf(root).flatMap((b) => b.targets.map((t) => [t.status, t.error])), [['failed', '连不上模型接口']]);
  assert.ok(grant.revokedAt);
});

await test('★ 没跑成的那一轮：要重试就把「正在重试」的气泡收掉，不再试就写明原因', async () => {
  const root = await makeTask('D');
  const bubbles = [];
  const errors = ['连不上模型接口。请检查电脑的网络', '模型请求认证失败（HTTP 401）'];
  const runtime = createTaskRuntime({
    taskRuns, emit: () => {}, log: () => {}, routeOf: () => ({ roomId: dm.id, botId: chief.id, kind: 'dm' }),
    runner: { store, isBusy: () => false, run: async (roomId, botId, prompt, options) => {
      assert.equal(options.retryManaged, true);
      const error = errors[bubbles.length];
      const bubble = store.appendMessage({
        roomId, authorType: 'bot', authorId: botId, text: '接口临时不稳定，正在重试…', status: 'retrying', meta: { retrying: true, retryPlaceholder: true },
      });
      bubbles.push(bubble.id);
      return { ok: false, stop: 'failed', error, messageId: bubble.id };
    } },
  });
  try {
    runtime.supervisor.notify(root.id);
    for (let i = 0; i < 100 && taskRuns.read(root.id).taskRun.nonRetriableBlock == null; i++) await new Promise((r) => setTimeout(r, 100));
    await runtime.supervisor.idle();
  } finally {
    runtime.supervisor.dispose?.();
  }
  assert.equal(bubbles.length, 2, '第一次失败要自己再试一次，密钥不对就不再试');
  assert.ok(!store.getMessage(dm.id, bubbles[0]), '还会再试的那条占位直接收掉');
  const last = store.getMessage(dm.id, bubbles[1]);
  assert.deepEqual([last.status, last.text, last.error], ['error', '', errors[1]]);
});

clearTimeout(store.saveTimer);

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(fixture, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
