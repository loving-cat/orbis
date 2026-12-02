/**
 * 排期唤醒不许被墙钟回拨吞掉（回归：2026-12-02 v2.1.1 的 ubuntu CI 红）。
 *
 * 现象：负责人这一轮只登记了分工计划 → 调度器 `patch(retryAt = now + 1s)` +
 * `setTimer` 排一次续推。定时器到点烧掉了，但回调里是
 * `if (run.retryAt <= clock()) notify(run.id)` —— **系统时钟往后跳**时
 * （NTP 校正、虚拟机休眠恢复、WSL 时间同步，实测回拨 127 秒），这句永远不成立，
 * 于是这个已经到点的任务再没人唤醒：`state=queued`、`next=null`、`retryAt` 停在
 * 过去，界面上就是「任务一直卡住」——正好是这套防静死兜底要防的那件事。
 *
 * 守的不变量：**定时器烧掉 ⇒ 该任务被唤醒**，与墙钟是否回拨无关。
 * 用真实 store + 真实定时器，只把 clock 换成可回拨的假钟。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-clockstep-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
});
globalThis.fetch = () => {
  throw new Error('测试期间不允许联网');
};

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { createTaskRun } = await import(src('tasks/task-run-factory.js'));
const { createTaskSupervisor } = await import(src('tasks/task-supervisor.js'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 单调等待：墙钟会被回拨，不能拿它当截止时间。 */
async function waitUntil(predicate, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return true;
    await sleep(40);
  }
  return predicate();
}

const taskRuns = store.taskRuns;
const chief = store.mainBot();
const room = store.createGroup({ name: '回调回拨组', botIds: [chief.id], leadBotId: chief.id });

// ★ 可回拨的假钟：起点仍是真实时间（定时器算 delay 要用它），随时能整体往回拨。
let clockOffset = 0;
const clock = () => Date.now() + clockOffset;

const id = 'tr_clockstep';
const built = createTaskRun({
  id,
  requestId: 'rq_clockstep',
  requesterId: 'local',
  at: clock(),
  origin: { roomId: room.id },
  owner: { departmentId: room.id, leadBotId: chief.id },
  budget: { maxRuns: null },
  goal: { requirement: '先列计划再派活', verification: [{ id: 'c1', kind: 'expert', description: '负责人确认' }] },
  autonomous: true,
  autonomyReason: '测试',
});
assert.equal(built.ok, true, built.text ?? '');
await taskRuns.acceptRequest({
  requesterId: 'local',
  requestId: 'rq_clockstep',
  fingerprint: 'fp-clockstep',
  build: () => built.taskRun,
  at: clock(),
});

let executions = 0;
const logs = [];
const sup = createTaskSupervisor({
  taskRuns,
  maxSteps: 3,
  execute: async () => {
    executions += 1;
    if (executions === 1) {
      // 负责人这一轮只写了计划（真实链路由 task_plan 落库）
      await taskRuns.mutate(id, {
        mutate: (cur) => ({ ...cur, plan: { steps: [{ task: '第一步' }], at: clock() } }),
      });
      return { ok: true, text: '计划如下…', ms: 1, messageId: '' };
    }
    return { ok: true, text: '已完成', ms: 1, messageId: '' };
  },
  executeMember: null,
  verify: async () => ({ passed: false, unmet: ['还没好'], needsReview: [], blocked: [] }),
  access: { stat: async () => ({ ok: false }), readText: async () => ({ ok: false }), resolveRef: () => null },
  clock,
  log: (...args) => logs.push(args.map((a) => String(a)).join(' ')),
  botNameOf: (bid) => store.getBot(bid)?.name ?? '',
});

sup.notify(id);
const firstRun = await waitUntil(() => executions >= 1, 8000);
assert.equal(firstRun, true, '第一轮都没跑起来：环境问题，先看 store/权限');

// ★ 关键：在「续推定时器（1 秒）烧掉之前」把墙钟整体回拨 5 分钟。
//   定时器照常在 1 秒后烧掉，但此刻 `clock()` 比 `retryAt` 早了 5 分钟。
clockOffset = -300_000;

const resumed = await waitUntil(() => executions >= 2, 8000);
const left = taskRuns.read(id)?.taskRun;
sup.dispose();

assert.equal(
  resumed,
  true,
  [
    `墙钟回拨后续推必须照常唤醒（实际执行 ${executions} 次）`,
    `state=${left?.state}`,
    `retryAt=${left?.retryAt ?? null}（相对现在 ${left?.retryAt ? left.retryAt - clock() : 'null'}ms）`,
    `next=${JSON.stringify(left?.nextAction ?? null)}`,
    `日志尾部=${logs.slice(-6).join(' | ') || '（无）'}`,
  ].join(' / '),
);

console.log('钟回拨后续推唤醒：1/1 通过');
