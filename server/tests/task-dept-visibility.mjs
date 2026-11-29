/**
 * 任务在「别的组执行」时的可见性（P0-3）。
 *   node tests/task-dept-visibility.mjs
 *
 * 守两件事：
 *   1. projectTaskRun 透出 departmentId —— 客户端才能在执行部门群里也列出这个任务；
 *   2. 来源是 mainbot 私聊、执行在某部门的任务受阻时，部门群里要留一条
 *      带 taskRunId 的简短提示，且按 blockedAt/revision 幂等去重。
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { projectTaskRun } = await import(src('tasks/task-transport.js'));
const { noteBlockedTaskInDepartment } = await import(src('tasks/task-runtime.js'));

const T = 1_700_000_000_000;
const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

function run(extra = {}) {
  return {
    id: 'tr_dept_1',
    rootTaskId: 'tr_dept_1',
    parentTaskId: null,
    revision: 2,
    sequence: 5,
    storeVersion: 1,
    state: 'blocked',
    goal: { requirement: '把 ERP 的对接做完', scope: '', deliverables: [], verification: [] },
    flags: { blockedAt: T, blockedReason: '等账号密码' },
    origin: { roomId: 'room_main_dm' },
    owner: { departmentId: 'room_dept', leadBotId: 'b_lead' },
    budget: {},
    openGates: [],
    ...extra,
  };
}

test('★ projectTaskRun 保留 roomId，同时透出 departmentId', () => {
  const out = projectTaskRun(run());
  assert.equal(out.roomId, 'room_main_dm');
  assert.equal(out.departmentId, 'room_dept');
});

test('没有部门的任务 departmentId 为 null（客户端不用猜）', () => {
  const out = projectTaskRun(run({ owner: {} }));
  assert.equal(out.departmentId, null);
});

/** 只实现 noteBlockedTaskInDepartment 需要的最小 store。 */
function makeStore() {
  const messages = [];
  return {
    messages,
    getRoom: (id) => (id === 'room_dept' ? { id, name: 'ERP 开发组' } : null),
    listMessages: () => messages.slice(-50),
    appendMessage: (m) => {
      const msg = { id: 'm' + messages.length, meta: m.meta, text: m.text, ...m };
      messages.push(msg);
      return msg;
    },
  };
}

test('★ mainbot 私聊发起的部门任务受阻 → 部门群留一条（带 taskRunId 与原因）', () => {
  const store = makeStore();
  assert.equal(noteBlockedTaskInDepartment({ store, run: run() }), true);
  assert.equal(store.messages.length, 1);
  const msg = store.messages[0];
  assert.equal(msg.roomId, 'room_dept');
  assert.equal(msg.meta.via, 'task_blocked_dept');
  assert.equal(msg.meta.taskRunId, 'tr_dept_1');
  assert.match(msg.text, /ERP|把 ERP 的对接做完/);
  assert.match(msg.text, /等账号密码/);
  assert.match(msg.text, /解除阻塞/);
});

test('★ 同一次受阻重复上报 → 幂等去重（不刷屏）', () => {
  const store = makeStore();
  noteBlockedTaskInDepartment({ store, run: run() });
  assert.equal(noteBlockedTaskInDepartment({ store, run: run() }), false);
  assert.equal(store.messages.length, 1);
  // 版本/受阻时间推进后是新的受阻事实 → 允许再来一条
  assert.equal(noteBlockedTaskInDepartment({ store, run: run({ revision: 3, flags: { blockedAt: T + 1, blockedReason: '又缺权限' } }) }), true);
  assert.equal(store.messages.length, 2);
});

test('来源本来就是部门群 / 非受阻 / 没有部门 → 不重复留提示', () => {
  const store = makeStore();
  assert.equal(noteBlockedTaskInDepartment({ store, run: run({ origin: { roomId: 'room_dept' } }) }), false);
  assert.equal(noteBlockedTaskInDepartment({ store, run: run({ state: 'running' }) }), false);
  assert.equal(noteBlockedTaskInDepartment({ store, run: run({ owner: {} }) }), false);
  assert.equal(store.messages.length, 0);
});

for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`task-dept-visibility：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
