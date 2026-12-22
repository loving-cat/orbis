/** 损坏任务不能被解释成空子树，HTTP 分页、WS 快照和调度共用同一口径。 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-scan-'));
Object.assign(process.env, {
  ORBIS_HOME: path.join(tmp, 'data'), ORBIS_WORKSPACE: path.join(tmp, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(tmp, 'agent'), ORBIS_TASK_WORKTREE: 'off',
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0', ORBIS_WATCH_CHANGES: '0',
});
fs.mkdirSync(process.env.ORBIS_WORKSPACE);
globalThis.fetch = () => { throw new Error('离线测试禁止联网'); };
const { store } = await import('../src/store.js');
const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
const { createChildTask, childrenOf } = await import('../src/tasks/task-subtasks.js');
const { approveCheckpointsOf } = await import('../src/tasks/task-checkpoint.js');
const { verifyTaskRun } = await import('../src/tasks/task-verification.js');
const { createTaskRunRoutes } = await import('../src/task-routes.js');
const { taskQuery } = await import('../src/tasks/task-run-query.js');
const { createTaskRuntime } = await import('../src/tasks/task-runtime.js');
const { attachWs } = await import('../src/ws.js');
const { config } = await import('../src/config.js');
const { taskRuns } = store;
assert.ok(!taskRuns.memory && path.resolve(taskRuns.dir).startsWith(tmp + path.sep));
const runner = {
  store, taskCommands: {}, isBusy: () => false, availableModels: [], modelLabel: () => 'fixture',
  config: { ...config, staticToken: 'fixture' }, bus: new EventEmitter(),
  setRequestLifecycle(lifecycle) { this.requestLifecycle = lifecycle; },
};
const handle = createTaskRunRoutes({ store, runner, commandDir: path.join(tmp, 'commands') });
async function get(suffix) {
  const url = new URL('http://localhost/api/task-runs' + suffix);
  let result;
  await handle({ req: { method: 'GET' }, res: {}, url, pathname: url.pathname,
    send: (_, status, body) => { result = { status, ...body }; },
    fail: (_, status, code) => { result = { status, code }; },
  });
  return result;
}
// 走真实的 connection 回调，使用内存传输，无监听端口。
const wss = attachWs(new EventEmitter(), { runner });
function connect() {
  const frames = [];
  const socket = new EventEmitter();
  socket.send = (data) => { frames.push(JSON.parse(data)); };
  wss.emit('connection', socket, { url: '/ws', headers: { authorization: 'Bearer fixture' }, socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(frames[0].t, 'hello');
  return { socket, frames };
}
function hello() {
  const { socket, frames } = connect();
  socket.emit('close');
  return frames[0];
}

async function checkDuplicateAmend() {
  const room = store.createGroup({ name: '群聊补充', botIds: [] });
  const { socket, frames } = connect();
  const message = JSON.stringify({ t: 'send', text: '只处理本月', roomId: room.id, mode: 'steer',
    clientId: 'client_1', requestId: 'rq_amend', duplexMode: 'amend' });
  const send = socket.listeners('message')[0];
  let sends = 0;
  runner.send = async (roomId, text, { groupScope, mode }) => {
    sends++;
    const binding = { roomId, text, mode, attachments: [], messageId: 'm_amend', method: 'steer' };
    assert.ok(runner.requestLifecycle.beginAmend(groupScope, binding).ok);
    assert.ok(runner.requestLifecycle.moveAmend(groupScope, 'failed', '目标已退出').ok);
    return { scopeHandled: true, userMessage: { id: binding.messageId } };
  };
  await send(message);
  assert.equal(frames.at(-1).t, 'ack');
  await send(message);
  assert.equal(sends, 1);
  const ack = frames.find((frame) => frame.t === 'ack' && frame.duplicate);
  assert.ok(ack && !ack.accepted, '失败的补充重放不能宣称已接单');
  assert.equal(frames.at(-1).t, 'request.result');
  assert.equal(frames.at(-1).status, 'failed');
  assert.equal(frames.at(-1).kind, 'amend');
  socket.emit('close');
}
const events = [];
let afterUpdate;
const runtime = createTaskRuntime({ taskRuns, runner, emit: (e) => {
  events.push(e);
  afterUpdate?.(e);
}, routeOf: () => null });
const goal = { requirement: '核对', verification: [{ id: 'v1', kind: 'expert', description: '验收' }] };
try {
  const built = createTaskRun({ id: 'root', requestId: 'rq_root', requesterId: 'fixture', at: 1700000000000, goal });
  assert.ok(built.ok, built.text);
  const saved = await taskRuns.acceptRequest({ requesterId: 'fixture', requestId: 'rq_root', fingerprint: 'root', build: () => built.taskRun });
  assert.ok(saved.ok, saved.text);
  const root = saved.taskRun;
  const create = (parentTaskRun, botId) => createChildTask({ taskRuns, parentTaskRun, botId, goal });
  const first = await create(root, 'member_a');
  assert.ok(first.ok, first.text);
  const child = first.child;
  const file = path.join(taskRuns.dir, child.id + '.json');
  const original = fs.readFileSync(file, 'utf8');
  const healthy = await get('?scope=active');
  assert.equal(healthy.activeCount, 2);
  assert.equal(healthy.complete, true);
  assert.equal(hello().taskRunMeta.activeComplete, true);
  fs.writeFileSync(file, '{invalid');
  const bad = await get('?scope=active');
  const incomplete = hello();
  assert.equal(bad.status, 200);
  assert.equal(bad.complete, false, '坏文件不能被标成完整的最后一页');
  assert.equal(incomplete.taskRunMeta.activeComplete, false);
  for (const out of [bad, incomplete.taskRunMeta]) {
    assert.equal(out.sourceComplete, false);
    assert.equal(out.skipped, 1);
    assert.equal(out.hasMore, false);
    assert.equal(out.problems[0].status, 'corrupt');
    assert.ok(!JSON.stringify(out).includes('invalid'));
    assert.ok(!out.problems[0].detail);
  }
  assert.equal(bad.nextCursor, null);
  const detail = await get('/root/events?since=1');
  assert.equal(detail.sourceComplete, false);
  assert.equal(detail.authoritative, false);
  assert.equal((await get('/' + child.id)).status, 503, '读取损坏的详情不能宣称任务不存在');
  // 命令保存阶段和响应阶段都会取快照。二者必须报告相同的源完整性，只核对一次目录。
  const control = createTaskRunRoutes({ store, runner: { taskCommands: { handle({ snapshotOf }) {
    const saved = snapshotOf(root);
    assert.equal(saved.childrenComplete, false);
    return { status: 200, body: { taskRun: snapshotOf(root) } };
  } } } });
  let controlResult;
  const originalList = fs.readdirSync;
  let enumerated = 0;
  try {
    fs.readdirSync = (dir, ...args) => {
      if (dir === taskRuns.dir) enumerated++;
      return originalList(dir, ...args);
    };
    await control({ req: { method: 'POST' }, res: {}, pathname: '/api/task-runs/root/control', readBody: () => ({}),
      send: (_, status, body) => { controlResult = { status, ...body }; } });
  } finally { fs.readdirSync = originalList; }
  assert.equal(enumerated, 1);
  assert.equal(controlResult.sourceComplete, false);
  assert.equal(controlResult.skipped, 1);
  assert.equal(childrenOf(taskRuns, root).complete, false);
  const rejected = await runtime.onSetAutonomy({ taskRunId: root.id, autonomous: true });
  assert.equal(rejected.code, 'scan_incomplete');
  assert.equal(taskRuns.read(root.id).taskRun.storeVersion, root.storeVersion);
  assert.equal((await runtime.onUnblock({ taskRunId: root.id })).code, 'scan_incomplete');
  assert.equal((await create(root, 'member_b')).code, 'scan_incomplete');
  assert.equal((await approveCheckpointsOf({ taskRuns, parentTaskRunId: root.id })).code, 'scan_incomplete');
  const verified = await verifyTaskRun(root, { taskRuns });
  assert.equal(verified.passed, false);
  assert.equal(verified.code, 'scan_incomplete');
  assert.ok(verified.blocked.length);
  // 别的任务不受影响：新建、列出、放行都按各自的任务树判断
  const spare = createTaskRun({ id: 'spare', requestId: 'rq_spare', requesterId: 'fixture', at: 1700000000000, goal });
  const accepted = await taskRuns.acceptRequest({ requesterId: 'fixture', requestId: 'rq_spare', fingerprint: 'spare', build: () => spare.taskRun });
  assert.ok(accepted.ok, accepted.text);
  const mixed = await get('?scope=active');
  const cards = new Map(mixed.tasks.map((task) => [task.id, task]));
  assert.equal(cards.get('spare').childrenComplete, true, '坏文件只算在自己的任务上');
  assert.equal(cards.get('root').childrenComplete, false);
  assert.deepEqual(mixed.unreadable, [], '子任务坏了由父任务的卡片说明，不用再单独提示');
  assert.equal((await runtime.onSetAutonomy({ taskRunId: 'spare', autonomous: true })).ok, true);
  assert.equal((await runtime.onCancel({ taskRunId: 'spare' })).ok, true);
  assert.equal(taskRuns.read('spare').taskRun.state, 'cancelled');

  fs.writeFileSync(file, original);
  await checkDuplicateAmend();
  const page = await get('?scope=active&limit=1');
  assert.equal(page.sourceComplete, true);
  assert.equal(page.complete, false);
  assert.ok(page.hasMore && page.nextCursor);
  const next = await get('?scope=active&limit=1&cursor=' + page.nextCursor);
  assert.equal(next.hasMore, false);
  assert.equal(next.complete, true);
  assert.equal(next.nextCursor, null);
  assert.notEqual(page.tasks[0].id, next.tasks[0].id);
  const grand = await create(taskRuns.read(child.id).taskRun, 'member_c');
  assert.ok(grand.ok, grand.text);
  fs.writeFileSync(file, '{invalid');
  const brokenPage = await get('?scope=active&limit=1');
  assert.ok(!brokenPage.sourceComplete && !brokenPage.complete && brokenPage.hasMore && brokenPage.nextCursor);
  fs.writeFileSync(file, original);
  events.length = 0;
  const paused = await runtime.onPause({ taskRunId: grand.child.id });
  assert.ok(paused.ok, paused.text);
  assert.deepEqual(events.filter((e) => e.t === 'taskRun.updated').map((e) => e.taskRun.id), [grand.child.id, child.id, root.id]);
  assert.equal(events.find((e) => e.taskRun?.id === child.id).taskRun.childrenSummary.waiting, 1);
  const updated = events.find((e) => e.taskRun?.id === child.id);

  const readdir = fs.readdirSync;
  try {
    fs.readdirSync = (dir, ...args) => {
      if (dir === taskRuns.dir) throw Object.assign(new Error('private-location'), { code: 'EACCES' });
      return readdir(dir, ...args);
    };
    const denied = await get('');
    assert.equal(denied.complete, false);
    assert.equal(denied.problems[0].status, 'dir_read_failed');
    assert.ok(!JSON.stringify(denied).includes('private-location'));
    assert.equal(hello().taskRunMeta.activeComplete, false);
  } finally { fs.readdirSync = readdir; }
  assert.equal((await get('')).complete, true);
  const legacy = store.taskRuns;
  try {
    const runs = Array.from({ length: 201 }, (_, i) => ({ ...root, id: 'id_' + i, rootTaskId: 'id_' + i }));
    store.taskRuns = { listAll: () => runs };
    const truncated = hello();
    assert.equal(truncated.taskRuns.length, 200);
    assert.equal(truncated.taskRunMeta.activeCount, 201);
    assert.equal(truncated.taskRunMeta.activeComplete, false);
    assert.equal(truncated.taskRunMeta.sourceComplete, true);
    assert.equal(truncated.taskRunMeta.hasMore, true);
    store.taskRuns = { listAll: () => { throw new Error('private-location'); } };
    const failed = hello();
    assert.equal(failed.taskRunMeta.activeComplete, false);
    assert.ok(!JSON.stringify(failed.taskRunMeta).includes('private-location'));
  } finally { store.taskRuns = legacy; }
  // 独立暂停紧接一次完整查询时，上一请求的索引不能掩盖同一 tick 的外部损坏。
  assert.equal((await get('')).sourceComplete, true);
  fs.writeFileSync(file, '{broken');
  events.length = 0;
  assert.ok((await runtime.onPause({ taskRunId: root.id })).ok);
  assert.equal(events[0].sourceComplete, false, '独立控制通知重用过期的完整性标记');
  fs.writeFileSync(file, original);
  assert.equal((await get('')).sourceComplete, true);
  assert.equal(updated.taskRun.childrenComplete, true);
  assert.equal(bad.tasks[0].childrenComplete, false);
  assert.equal(incomplete.taskRuns[0].childrenComplete, false);
  assert.equal(detail.taskRun.childrenComplete, false);

  // 父已提交，继续取消子树之前损坏子文件。取消照样生效，读得出来的全部收口；坏的那个修好后跟着收口。
  afterUpdate = (event) => {
    if (event.taskRun?.id === root.id && event.taskRun.state === 'cancelled') {
      afterUpdate = null;
      fs.writeFileSync(file, '{broken');
    }
  };
  const commandRoute = createTaskRunRoutes({ store, runner: { taskRuntime: runtime }, commandDir: path.join(tmp, 'cancel') });
  const cancelThroughHttp = async ({ id = 'root', ...overrides } = {}) => {
    let result;
    await commandRoute({ req: { method: 'POST' }, res: {}, pathname: `/api/task-runs/${id}/control`,
      readBody: () => ({ type: 'cancel', commandId: 'cmd_cancel', expectedRevision: root.revision, ...overrides }),
      send: (_, status, body) => { result = { status, ...body }; },
      fail: (_, status, code, text) => { result = { status, code, text }; },
    });
    return result;
  };
  const partialCancel = await cancelThroughHttp();
  assert.equal(partialCancel.status, 200, '有文件坏了也要能取消');
  assert.equal(taskRuns.read(root.id).taskRun.state, 'cancelled');
  assert.equal(taskRuns.read(grand.child.id).taskRun.state, 'cancelled', '坏文件下面的子任务也要收口');
  assert.ok(runtime.supervisor.descendants(root.id).includes(child.id), '正在执行的坏子任务也要能中止');
  assert.equal(taskQuery(taskRuns).descendantsOf(root.id).length, 1, '中间一层坏了，仍能走到它下面');
  const direct = await cancelThroughHttp({ id: child.id, commandId: 'cmd_child' });
  assert.equal(direct.code, 'TASK_RUN_UNREADABLE', '文件还在，不能说成任务不存在');
  assert.match(direct.text, new RegExp(child.id + '\\.json'));
  fs.writeFileSync(file, original);
  assert.equal((await cancelThroughHttp({ reason: '另一个请求' })).code, 'COMMAND_CONFLICT');
  await runtime.supervisor.runTask(child.id);
  assert.equal(taskRuns.read(child.id).taskRun.state, 'cancelled', '修好后跟着父任务一起取消');
  assert.equal((await cancelThroughHttp()).replayed, true);
  console.log('✓ 部分扫描、分页、控制、验收、恢复、父级通知、WS 截断和回执重放');
} finally {
  runtime.supervisor.dispose();
  wss.close();
  store.dispose();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
