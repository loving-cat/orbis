/**
 * 任务目录里有坏文件时，只停它所属的那个任务。
 *
 * 2.1.5 用一个全局的「有没有读全」决定所有任务能不能动：放进一个坏文件或一个 notes.json，
 * 所有任务都停住，连取消和新建都会被拒绝。这里用真实目录、真实推进器走一遍完整过程。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-scan-guard-'));
Object.assign(process.env, {
  ORBIS_HOME: path.join(tmp, 'home'), ORBIS_WORKSPACE: path.join(tmp, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(tmp, 'agent'), ORBIS_TASK_WORKTREE: 'off',
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0', ORBIS_WATCH_CHANGES: '0',
});
process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
globalThis.fetch = () => { throw new Error('离线测试禁止联网'); };

const { TaskRunStore } = await import('../src/tasks/task-run-store.js');
const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
const { createChildTask, childrenOf } = await import('../src/tasks/task-subtasks.js');
const { createTaskSupervisor } = await import('../src/tasks/task-supervisor.js');
const { taskQuery } = await import('../src/tasks/task-run-query.js');
const { projectTaskRun } = await import('../src/tasks/task-transport.js');

const report = [{ id: 'report', kind: 'artifact', description: '交付文件', spec: { count: 1 } }];
let seq = 0;

/** 一套独立的任务目录与推进器。执行器每次都交付一个文件，`runs` 记录谁真的跑了。 */
function bench({ dir = fs.mkdtempSync(path.join(tmp, 'tasks-')) } = {}) {
  const taskRuns = new TaskRunStore({ dir });
  const runs = [];
  const execute = async ({ taskRun }) => {
    runs.push(taskRun.id);
    return { ok: true, stop: 'returned', appliedCompletion: true, artifacts: ['out/a.md'] };
  };
  const supervisor = createTaskSupervisor({
    taskRuns, criticMode: 'off', maxSteps: 10, maxStallRounds: 3, execute, executeMember: execute,
    access: { stat: async ref => ({ exists: ref === 'out/a.md' }), resolveRef: ref => ref, readText: async () => ({ ok: false }) },
  });
  const file = id => path.join(taskRuns.dir, id + '.json');
  return {
    taskRuns, supervisor, runs, file,
    state: id => taskRuns.read(id).taskRun?.state,
    edit: (id, fields) => taskRuns.mutate(id, { mutate: run => ({ ...run, ...fields }) }),
    /** 弄坏几个任务文件，返回修好它们的函数。 */
    damage(...ids) {
      const originals = ids.map(id => [file(id), fs.readFileSync(file(id), 'utf8')]);
      for (const [name] of originals) fs.writeFileSync(name, '{"version":99}');
      return () => { for (const [name, text] of originals) fs.writeFileSync(name, text); };
    },
    async root(id = 'tr_task' + (++seq)) {
      const built = createTaskRun({
        id, requestId: 'rq_' + id, requesterId: 'local', at: Date.now(), origin: { roomId: 'room' },
        owner: { departmentId: 'room', leadBotId: 'leader' }, budget: { maxRuns: null },
        goal: { requirement: '写报告', verification: report },
      });
      assert.ok(built.ok, built.text);
      const saved = await taskRuns.acceptRequest({
        requestId: 'rq_' + id, requesterId: 'local', fingerprint: 'fp_' + id, at: Date.now(), build: () => built.taskRun,
      });
      assert.ok(saved.ok, saved.text);
      return saved.taskRun;
    },
    async child(parent, requirement = '写一节') {
      const out = await createChildTask({
        taskRuns, parentTaskRun: taskRuns.read(parent.id).taskRun, botId: 'member', goal: { requirement, verification: report },
      });
      assert.ok(out.ok, out.text);
      return out.child;
    },
    async go(...ids) {
      for (const id of ids) supervisor.notify(id);
      await supervisor.idle();
    },
  };
}

await test('坏文件和 notes.json 只停它所属的任务，其他任务照常完成、取消和新建', async () => {
  const b = bench();
  const [good, doomed, broken] = [await b.root(), await b.root(), await b.root()];
  const original = fs.readFileSync(b.file(broken.id), 'utf8');
  fs.writeFileSync(b.file(broken.id), original.slice(0, 200));
  for (const name of ['notes.json', 'tr_task1 - 副本.json', 'sync conflict (1).json']) {
    fs.writeFileSync(path.join(b.taskRuns.dir, name), '{"todo":["买菜"]}');
  }

  await b.go(good.id);
  assert.equal(b.state(good.id), 'completed', '别的任务要照常完成');

  const cancelled = await b.supervisor.cancelTask(doomed.id, { reason: '不做了' });
  assert.equal(cancelled.ok, true, cancelled.text);
  assert.equal(b.state(doomed.id), 'cancelled');

  const added = await b.root();
  await b.go(added.id);
  assert.equal(b.state(added.id), 'completed', '新建的任务要能跑完');
  assert.equal(fs.readFileSync(b.file(broken.id), 'utf8'), original.slice(0, 200), '坏文件不能被改写');

  const view = taskQuery(b.taskRuns);
  assert.deepEqual(view.problems.map(p => p.id), [broken.id], '不是任务的文件不算问题');
  b.supervisor.dispose();
});

await test('子任务文件坏了：停下这个任务并在卡片上说明，修好后自动继续到完成', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const b = bench();
    const root = await b.root();
    const child = await b.child(root);
    const other = await b.root();
    const original = fs.readFileSync(b.file(child.id), 'utf8');
    fs.writeFileSync(b.file(child.id), '');

    await b.go(root.id, other.id);
    assert.equal(b.state(other.id), 'completed');
    assert.deepEqual(b.runs.filter(id => id !== other.id), [], '读不全的任务不能往下跑');
    const card = () => {
      const run = b.taskRuns.read(root.id).taskRun;
      return projectTaskRun(run, { root: run, children: childrenOf(b.taskRuns, run) });
    };
    assert.equal(card().blockedReason, '', '短暂占用不打扰用户，复查一次仍读不出来才说');

    mock.timers.tick(5_000);
    await settled();
    const stopped = card();
    assert.equal(stopped.state, 'blocked');
    assert.equal(stopped.phase, 'needs_user');
    assert.match(stopped.blockedReason, new RegExp(child.id + '\\.json'), '要说清是哪个文件');
    assert.equal(b.state(root.id), 'queued', '只是显示受阻，任务自己的状态不变');
    const version = b.taskRuns.read(root.id).taskRun.storeVersion;
    for (let i = 0; i < 3; i += 1) { mock.timers.tick(30_000); await settled(); }
    assert.equal(b.taskRuns.read(root.id).taskRun.storeVersion, version, '反复复查不能一直改写任务');
    assert.equal((await b.supervisor.onControl(root.id, { type: 'unblock' })).code, 'scan_incomplete');

    fs.writeFileSync(b.file(child.id), original);
    mock.timers.tick(30_000);
    await settled(b);
    assert.equal(b.state(child.id), 'completed');
    assert.equal(b.state(root.id), 'completed', '修好后不用人再点');
    assert.equal(card().blockedReason, '');
    b.supervisor.dispose();
  } finally { mock.timers.reset(); }
});

await test('子任务文件坏着也能取消；修好以后它跟着父任务一起取消，不会自己跑起来', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const b = bench();
    const root = await b.root();
    const [bad, fine] = [await b.child(root, '第一节'), await b.child(root, '第二节')];
    const original = fs.readFileSync(b.file(bad.id), 'utf8');
    fs.writeFileSync(b.file(bad.id), '{');
    const out = await b.supervisor.cancelTask(root.id, { reason: '不做了' });
    assert.equal(out.ok, true, out.text);
    assert.equal(b.state(root.id), 'cancelled');
    assert.equal(b.state(fine.id), 'cancelled');

    fs.writeFileSync(b.file(bad.id), original);
    mock.timers.tick(30_000);
    await settled(b);
    assert.equal(b.state(bad.id), 'cancelled');
    assert.deepEqual(b.runs, []);
    b.supervisor.dispose();
  } finally { mock.timers.reset(); }
});

await test('重启后先接着跑好的任务，坏的那棵等文件恢复；还没派出去的任务不会被误启动', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const before = bench();
    const [root, other, parked] = [await before.root(), await before.root(), await before.root()];
    const child = await before.child(root);
    // 关机时 root 和 other 正跑到一半；parked 只建了部门，按要求不派活
    for (const run of [root, other]) await before.edit(run.id, { resumeIntent: 'reserved_released' });
    await before.edit(parked.id, { admission: { status: 'handoff_failed', createOnly: true } });
    before.supervisor.dispose();
    const fix = before.damage(child.id, parked.id);

    const b = bench({ dir: before.taskRuns.dir });
    const recovered = await b.supervisor.recover();
    assert.equal(recovered.code, undefined, '有坏文件也不能放弃恢复');
    assert.ok(recovered.resumed.includes(other.id));
    await b.supervisor.idle();
    assert.equal(b.state(other.id), 'completed');
    assert.ok(!b.runs.includes(root.id));

    fix();
    mock.timers.tick(5_000);
    await settled(b);
    assert.equal(b.state(root.id), 'completed');
    assert.equal(b.state(parked.id), 'queued');
    assert.ok(!b.runs.includes(parked.id), '文件修好不等于用户要求开工');
    b.supervisor.dispose();
  } finally { mock.timers.reset(); }
});

await test('任务自己的文件坏了：期间的唤醒不丢，修好后接着跑', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const b = bench();
    const root = await b.root();
    const fix = b.damage(root.id);
    await b.go(root.id);
    assert.equal((await b.supervisor.runTask(root.id)).code, 'scan_incomplete', '读不出来不等于任务不存在');
    assert.equal((await b.supervisor.runTask('tr_gone')).status, 'missing');

    fix();
    mock.timers.tick(5_000);
    await settled(b);
    assert.equal(b.state(root.id), 'completed');
    b.supervisor.dispose();
  } finally { mock.timers.reset(); }
});

await test('同一个请求的任务文件坏了，不能当成没受理过再建一份；也不能盖掉坏文件', async () => {
  const b = bench();
  const root = await b.root();
  const original = fs.readFileSync(b.file(root.id), 'utf8');
  fs.writeFileSync(b.file(root.id), original.slice(0, -40));
  const again = taskRuns => taskRuns.acceptRequest({
    requestId: 'rq_' + root.id, requesterId: 'local', fingerprint: 'fp', at: Date.now(), build: () => ({ ...root, id: 'tr_again' }),
  });
  assert.equal((await again(b.taskRuns)).code, 'lookup_indeterminate', '本进程读到过它');
  assert.equal((await again(new TaskRunStore({ dir: b.taskRuns.dir }))).code, 'lookup_indeterminate', '重启后靠残留内容认出来');
  assert.ok(!fs.existsSync(b.file('tr_again')));

  const clash = await b.taskRuns.acceptRequest({
    requestId: 'rq_other', requesterId: 'local', fingerprint: 'fp', at: Date.now(), build: () => ({ ...root, requestId: 'rq_other' }),
  });
  assert.equal(clash.ok, false);
  assert.equal(fs.readFileSync(b.file(root.id), 'utf8'), original.slice(0, -40), '坏文件原样保留');
  b.supervisor.dispose();
});

for (const mode of ['truncated', 'EACCES', 'tail']) {
  await test(`冷启动后不可读的任务不能重复建单，同一编号的不同调用者照常受理（${mode}）`, async () => {
    const b = bench();
    const root = await b.root();
    b.supervisor.dispose();
    const original = fs.readFileSync(b.file(root.id), 'utf8');
    const { requesterId, requestId, fingerprint } = root.request;
    const submit = (store, id, caller = requesterId, key = requestId) => store.acceptRequest({
      requesterId: caller, requestId: key, fingerprint, build: () => ({
        ...root, id, rootTaskId: id, requestId: key, origin: { ...root.origin, requesterId: caller },
      }),
    });
    const read = fs.readFileSync;
    const lock = mode === 'EACCES' ? mock.method(fs, 'readFileSync', (file, ...args) => {
      if (file === b.file(root.id)) throw Object.assign(new Error('locked'), { code: 'EACCES' });
      return read(file, ...args);
    }) : null;
    try {
      if (!lock) fs.writeFileSync(b.file(root.id), mode === 'tail' ? original.slice(0, -40) : '{');
      const cold = new TaskRunStore({ dir: b.taskRuns.dir });
      const retry = await submit(cold, 'tr_again');
      assert.equal(retry.code, 'lookup_indeterminate', '不能把归属不明的任务判为没有接过');
      assert.equal(fs.existsSync(b.file('tr_again')), false);
      assert.equal((await submit(cold, 'tr_else', requesterId, 'other')).created, true);
      assert.equal((await submit(cold, 'tr_another', 'other')).created, true);
    } finally {
      if (lock) lock.mock.restore();
      else fs.writeFileSync(b.file(root.id), original);
    }
    const restored = new TaskRunStore({ dir: b.taskRuns.dir });
    const again = await submit(restored, 'tr_again');
    assert.equal(again.created, false);
    assert.equal(again.taskRun.id, root.id);
    assert.equal(restored.listAll().taskRuns.filter(t =>
      t.request.requestId === requestId && t.request.requesterId === requesterId).length, 1);
  });
}

await test('升级前就坏掉的无凭证任务只隔离自己，不挡新请求，修复后重新参与查重', async () => {
  const b = bench();
  const root = await b.root('tr_legacy');
  b.supervisor.dispose();
  const legacy = fs.mkdtempSync(path.join(tmp, 'legacy-'));
  const original = fs.readFileSync(b.file(root.id), 'utf8');
  const file = path.join(legacy, root.id + '.json');
  const { requesterId, requestId } = root.request;
  fs.writeFileSync(file, '{');
  const upgraded = bench({ dir: legacy });
  try {
    assert.deepEqual(upgraded.taskRuns.listAll().problems.map(p => p.id), [root.id]);
    const added = await upgraded.root('tr_new');
    await upgraded.go(added.id);
    assert.equal(upgraded.state(added.id), 'completed');
    assert.equal(fs.readFileSync(file, 'utf8'), '{', '创建新任务不能覆盖旧文件');
    assert.deepEqual(upgraded.runs, ['tr_new']);
    fs.writeFileSync(file, original);
    const cold = new TaskRunStore({ dir: legacy });
    assert.equal(cold.findByRequest(requesterId, requestId).taskRun?.id, root.id);
    assert.equal(cold.findByRequest(requesterId, added.request.requestId).taskRun?.id, added.id);
    assert.equal(cold.listAll().complete, true);
  } finally { upgraded.supervisor.dispose(); }
});

await test('旧任务残片仅拦命中的完整请求号，多个或截断的字段不扩大到无关请求', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'partial-'));
  const file = path.join(dir, 'tr_partial.json');
  const lookup = key => new TaskRunStore({ dir }).findByRequest('local', key).status;
  fs.writeFileSync(file, '{"requestId":"original","request":{"requestId":"other","requestId":"unfinished');
  assert.equal(lookup('original'), 'indeterminate');
  assert.equal(lookup('other'), 'indeterminate');
  assert.equal(lookup('unrelated'), 'absent');
  fs.writeFileSync(file, '{"requestId":"interrupted');
  assert.equal(lookup('fresh'), 'absent');
});

await test('升级前遗留的单个文件无法读取时仍可新建，整个目录读失败时拒绝接单', async () => {
  const b = bench();
  const old = b.file('tr_pre_upgrade');
  fs.writeFileSync(old, '{');
  const read = fs.readFileSync;
  const denied = () => { throw Object.assign(new Error('模拟无权读取'), { code: 'EACCES' }); };
  const lock = mock.method(fs, 'readFileSync', (file, ...args) => file === old ? denied() : read(file, ...args));
  try {
    const added = await b.root('tr_healthy');
    assert.equal(b.taskRuns.findByRequest('local', added.request.requestId).status, 'found');
    const list = fs.readdirSync;
    const badDirectory = mock.method(fs, 'readdirSync', (dir, ...args) => dir === b.taskRuns.dir ? denied() : list(dir, ...args));
    try {
      assert.equal(b.taskRuns.findByRequest('local', 'rq_any').status, 'indeterminate');
      await assert.rejects(b.root('tr_reject'), /无法确认|可能已经受理过/);
      assert.equal(fs.existsSync(b.file('tr_reject')), false);
    } finally { badDirectory.mock.restore(); }
  } finally { lock.mock.restore(); b.supervisor.dispose(); }
});

await test('接单阶段断在归属记录和任务写盘之间，重启不会把孤立记录当作已经受理', async () => {
  const b = bench();
  const actualRename = fs.renameSync;
  const id = 'tr_interrupted';
  const failure = mock.method(fs, 'renameSync', (from, to) => {
    if (to === b.file(id)) throw Object.assign(new Error('simulate interruption'), { code: 'EIO' });
    return actualRename(from, to);
  });
  try { await assert.rejects(b.root(id), /写盘失败/); }
  finally { failure.mock.restore(); b.supervisor.dispose(); }
  const cold = bench({ dir: b.taskRuns.dir });
  assert.equal((await cold.root(id)).id, id);
  assert.equal(cold.taskRuns.listAll().taskRuns.length, 1);
  cold.supervisor.dispose();
});

await test('旧任务完整读取后可重建归属，随后失去原文件内容仍放行别的请求', async () => {
  const b = bench();
  const root = await b.root('tr_upgrade');
  b.supervisor.dispose();
  const { requesterId, requestId } = root.request;
  const dir = fs.mkdtempSync(path.join(tmp, 'upgrade-'));
  const file = path.join(dir, root.id + '.json');
  const original = fs.readFileSync(b.file(root.id), 'utf8');
  fs.writeFileSync(file, original);
  assert.equal(new TaskRunStore({ dir }).read(root.id).status, 'found');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  fs.writeFileSync(file, '{');
  const cold = new TaskRunStore({ dir });
  assert.equal(cold.findByRequest(requesterId, requestId).status, 'indeterminate');
  assert.equal(cold.findByRequest(requesterId, 'some_other_id').status, 'absent');
});

/** 让微任务和文件写入跑完；给了推进器就一直等到它停下来。 */
async function settled(target = null) {
  for (let i = 0; i < 20; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
    await target?.supervisor.idle();
  }
}
