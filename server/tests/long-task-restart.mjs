/**
 * 重启后「执行结果未知」的自动续跑判定（T4.3）。
 *   node tests/long-task-restart.mjs
 *
 * 以前一条尝试没留下结果记录（服务重启）就一律 `unresolved` →
 * 任务被钉在「执行结果未知，需人工确认」，用户点解除也一样，只能手动改数据。
 *
 * 现在按授权审计判断：**只要证明不了「这段没做不可逆的事」，就维持人工确认**
 * （fail-closed）。下列情况各有断言：
 *   ① 只是只读/可逆动作，或不可逆动作被拒 → 结算成「让出」，自动续跑；
 *   ② 放行过不可逆动作（含老记录没 roomId 的）→ 保持 unresolved 等人工确认；
 *   ③ 拿不到 startedAt → 保守阻塞（分不清哪些审计属于这一段）；
 *   ④ 执行期内记录可能被清理 → 只有已经结算或留有结果才可跳过审计。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-longtask-restart-'));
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
const { createOutcomeInspector } = await import(src('tasks/task-runtime.js'));
const { ATTEMPT_SLOT, slotKey } = await import(src('tasks/task-run-store.js'));
const { isIrreversible: isIrreversibleForTest } = await import(src('capabilities.js'));
const { PiRunner } = await import(src('pi-runner.js'));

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
const room = store.createGroup({ name: '重启测试组', botIds: [chief.id], leadBotId: chief.id });
const taskRuns = store.taskRuns;
const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };

let seq = 0;
/** 造一个任务 + 一条「已登记但未结算」的尝试（模拟服务重启那一刻）。 */
async function makeRestartScene({ startedAt = Date.now() - 60_000 } = {}) {
  seq += 1;
  const id = 'tr_rs' + seq;
  const requestId = 'rq_rs' + seq;
  const built = createTaskRun({
    id,
    requestId,
    requesterId: 'local',
    at: Date.now(),
    origin: { roomId: room.id },
    owner: { departmentId: room.id, leadBotId: chief.id },
    budget: { maxRuns: null },
    goal: {
      requirement: '重启后要能自己接着做的活 ' + seq,
      verification: [{ id: 'c1', kind: 'artifact', description: '交一份文件', spec: { count: 100 } }],
    },
    autonomous: true,
    autonomyReason: '测试',
  });
  assert.equal(built.ok, true, built.text ?? '');
  const accepted = await taskRuns.acceptRequest({
    requesterId: 'local', requestId, fingerprint: 'fp-rs-' + seq, build: () => built.taskRun, at: Date.now(),
  });
  assert.equal(accepted.ok, true, accepted.text ?? '');

  const attemptId = 'a_' + id + '_1';
  const run = taskRuns.read(id).taskRun;
  // 占位先到 started（存储层会校验：账本里能写 registered 的前提是根已 started）
  const startedOk = Number.isFinite(startedAt) ? startedAt : undefined;
  await taskRuns.mutate(id, {
    mutate: (cur) => ({
      ...cur,
      attemptSlots: {
        ...(cur.attemptSlots ?? {}),
        [slotKey(id, attemptId)]: {
          taskRunId: id,
          attemptId,
          botId: chief.id,
          revision: cur.revision,
          phase: ATTEMPT_SLOT.started,
          startedAt: startedOk,
        },
      },
    }),
  });
  const wrote = await taskRuns.mutate(id, {
    mutate: (cur) => ({
      ...cur,
      state: 'running',
      attempts: [...(cur.attempts ?? []), {
        attemptId,
        taskRunId: id,
        state: 'registered',
        botId: chief.id,
        revision: cur.revision,
        startedAt: startedOk,
      }],
    }),
  });
  assert.equal(wrote.ok, true, '写入 registered 尝试应成功：' + (wrote.text ?? wrote.code ?? ''));
  assert.ok(run);
  return { id, attemptId };
}

/** 直接拿到核验器（不启动调度器）—— 与运行时内部装配的是同一个函数。 */
function inspectOf() {
  const runner = new PiRunner();
  runner.model = model;
  runner.store = store;
  return createOutcomeInspector({
    taskRuns,
    runner,
    routeOf: () => ({ roomId: room.id, botId: chief.id }),
  });
}

store.state.grantAudit = [];

// ---------------------------------------------------------------------------

await test('① 只有只读 allow → 结算成「让出」并说明是重启中断', async () => {
  const { id, attemptId } = await makeRestartScene();
  store.state.grantAudit = [
    { at: Date.now() - 30_000, roomId: room.id, botId: chief.id, action: 'file.read', result: 'allow' },
  ];
  const found = await inspectOf()({ taskRun: { id }, attemptId });

  assert.equal(found.resolved, true, '只读动作不该拦住自动续跑：' + (found.reason ?? ''));
  assert.equal(isIrreversibleForTest('file.read'), false, '前置：file.read 是可逆动作');
  assert.equal(found.restarted, true);
  const attempt = found.attemptEvent.attempt ?? found.attemptEvent;
  assert.equal(attempt.stop, 'yielded', '「让出」不是失败 —— 推进器会按续段接着做');
  assert.match(String(attempt.reason ?? ''), /重启/);
});

await test('① b 不可逆动作被**拒**了 → 照样自动续跑', async () => {
  const { id, attemptId } = await makeRestartScene();
  store.state.grantAudit = [
    { at: Date.now() - 30_000, roomId: room.id, botId: chief.id, action: 'file.delete', result: 'deny' },
  ];
  const found = await inspectOf()({ taskRun: { id }, attemptId });
  assert.equal(found.resolved, true, '被拒的动作没有产生副作用');
  assert.equal((found.attemptEvent.attempt ?? found.attemptEvent).stop, 'yielded');
});

await test('主控宿主豁免后，旧版仅有 adminAudit 放行也不能自动重放', async () => {
  const startedAt = Date.now() - 1000;
  const {id, attemptId} = await makeRestartScene({startedAt});
  const inspect = () => inspectOf()({taskRun:{id},attemptId});
  const bypass = {at:startedAt+100,method:'TOOL',deviceId:chief.id,action:'desktop.input',
    path:'desktop_input',label:'主控宿主执行：desktop_input'};
  store.state.grantAudit = [{at:bypass.at,botId:chief.id,roomId:room.id,action:bypass.action,result:'deny'}];
  const original = store.state.adminAudit;
  try {
    for(const patch of [{deviceId:'other'}, {at:startedAt-1}, {action:'file.read'}, {method:'PATCH'}]){
      store.state.adminAudit = [{...bypass,...patch}];
      assert.equal((await inspect()).resolved,true);
    }
    store.state.adminAudit = [bypass];
    assert.equal((await inspect()).resolved,false);
    store.state.adminAudit = Array.from({length:300},(_,i)=>({at:startedAt+200+i,method:'PATCH'}));
    assert.equal((await inspect()).resolved,false,'旧版宿主豁免可能已被裁掉');
    store.state.grantAudit[0].roomId = 'another';
    assert.equal((await inspect()).resolved,true,'另一个房间的拒绝不影响本轮');
  } finally {store.state.adminAudit=original;}
});

await test('② 放行过不可逆动作 → 保持 unresolved，等人工确认', async () => {
  const { id, attemptId } = await makeRestartScene();
  store.state.grantAudit = [
    { at: Date.now() - 30_000, roomId: room.id, botId: chief.id, action: 'file.delete', result: 'allow' },
  ];
  const found = await inspectOf()({ taskRun: { id }, attemptId });
  assert.equal(found.resolved, false, '删过东西就不能自动重放');
  assert.match(String(found.reason ?? ''), /不可逆/);
});

await test('② b 老审计记录没有 roomId → 保守当成命中', async () => {
  const { id, attemptId } = await makeRestartScene();
  store.state.grantAudit = [
    { at: Date.now() - 30_000, roomId: null, botId: chief.id, action: 'git_destructive', result: 'allow' },
  ];
  const found = await inspectOf()({ taskRun: { id }, attemptId });
  assert.equal(found.resolved, false, '分不清是哪个房间的记录，按可能命中算');
});

await test('② c 审计里别的 bot / 更早的时间点不算', async () => {
  const startedAt = Date.now() - 60_000;
  const { id, attemptId } = await makeRestartScene({ startedAt });
  store.state.grantAudit = [
    // 别的 bot 干的
    { at: Date.now() - 30_000, roomId: room.id, botId: 'b_someone_else', action: 'file.delete', result: 'allow' },
    // 这次执行之前就结束了
    { at: startedAt - 1, roomId: room.id, botId: chief.id, action: 'file.delete', result: 'allow' },
    // 别的房间
    { at: Date.now() - 30_000, roomId: 'r_other', botId: chief.id, action: 'file.delete', result: 'allow' },
  ];
  const found = await inspectOf()({ taskRun: { id }, attemptId });
  assert.equal(found.resolved, true, '这三条都不属于这一段，不该拦住续跑：' + (found.reason ?? ''));
});

await test('③ 拿不到 startedAt → 保守阻塞', async () => {
  const { id, attemptId } = await makeRestartScene({ startedAt: NaN });
  store.state.grantAudit = [];
  const found = await inspectOf()({ taskRun: { id }, attemptId });
  assert.equal(found.resolved, false, '分不清时间范围就必须人工确认');
  assert.match(String(found.reason ?? ''), /时间起点/);
});

await test('④ 清理时刻与执行区间重叠或同毫秒，记录全空也不能自动续跑', async () => {
  const through = Date.now() - 7 * 86_400_000;
  store.state.grantAudit = [];
  store.state.grantAuditPrunedThrough = through;
  for (const startedAt of [through - 1, through]) {
    const { id, attemptId } = await makeRestartScene({ startedAt });
    const found = await inspectOf()({ taskRun: { id }, attemptId });
    assert.equal(found.resolved, false, '缺失的审计可能含已执行的不可逆动作');
    assert.equal(found.attemptEvent, undefined);
    assert.match(found.reason, /审计.*人工确认/);
  }
});

await test('④ b 只裁剪执行开始之前的记录，仍按本次执行的审计判断', async () => {
  const startedAt = Date.now() - 60_000;
  const { id, attemptId } = await makeRestartScene({ startedAt });
  store.state.grantAudit = [];
  for (const through of [0, startedAt - 1]) {
    store.state.grantAuditPrunedThrough = through;
    const found = await inspectOf()({ taskRun: { id }, attemptId });
    assert.equal(found.restarted, true, '清理没有覆盖执行区间，不应误拦');
  }
  store.state.grantAudit.push({ at: startedAt, action: 'file.delete', result: 'allow' });
  const blocked = await inspectOf()({ taskRun: { id }, attemptId });
  assert.equal(blocked.resolved, false);
  assert.match(blocked.reason, /不可逆/);
});

await test('④ c 清理时间损坏时不把它当作从未清理', async () => {
  const { id, attemptId } = await makeRestartScene();
  store.state.grantAudit = [];
  for (const invalid of [null, 'bad', [], -1, 1.5, NaN]) {
    store.state.grantAuditPrunedThrough = invalid;
    const found = await inspectOf()({ taskRun: { id }, attemptId });
    assert.equal(found.resolved, false, '无法验证清理时间，需人工确认');
    assert.match(found.reason, /审计/);
  }
});

await test('④ d 审计清理不影响已结算或已有执行结果的尝试', async () => {
  store.state.grantAudit = [];
  store.state.grantAuditPrunedThrough = Date.now();
  // 当前账本只允许 settled 记录带结果。用只读快照覆盖核验器兼容的旧记录。
  const { id, attemptId } = await makeRestartScene();
  const taskRun = taskRuns.read(id).taskRun;
  const check = (state) => {
    const record = { ...taskRun.attempts[0], state, result: { stop: 'returned' } };
    const inspect = createOutcomeInspector({
      runner: { store },
      taskRuns: { read: () => ({ status: 'found', taskRun: { ...taskRun, attempts: [record] } }) },
    });
    return inspect({ taskRun, attemptId });
  };
  const done = await check('settled');
  assert.equal(done.alreadySettled, true);
  const result = await check('registered');
  assert.equal(result.resolved, true);
  assert.equal(result.attemptEvent.attempt.stop, 'returned');
  assert.equal(result.restarted, undefined);
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : '\n    ' + r.err}`);
  if (!r.ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
if (failed) process.exit(1);
