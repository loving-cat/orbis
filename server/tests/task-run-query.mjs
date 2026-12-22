/** 真实磁盘上的查询成本、索引一致性及事务失败回归。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-run-query-'));
Object.assign(process.env, {
  ORBIS_HOME: path.join(tmp, 'data'), ORBIS_WORKSPACE: path.join(tmp, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(tmp, 'agent'), ORBIS_TASK_WORKTREE: 'off',
  ORBIS_WATCH_CHANGES: '0', ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0',
});
fs.mkdirSync(process.env.ORBIS_WORKSPACE);
globalThis.fetch = () => { throw new Error('离线测试禁止联网'); };
const { store } = await import('../src/store.js');
const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
const { TaskRunStore } = await import('../src/tasks/task-run-store.js');
const { createChildTask, childrenOf, allChildrenOf } = await import('../src/tasks/task-subtasks.js');
const { createTaskRuntime } = await import('../src/tasks/task-runtime.js');
const { descendants } = await import('../src/tasks/task-controls.js');
const { taskRuns } = store;
assert.ok(!taskRuns.memory && path.resolve(taskRuns.dir).startsWith(tmp + path.sep));
const lead = store.mainBot();
const member = store.createBot({ name: '乙', persona: '开发' });
const room = store.createGroup({ name: '测试', botIds: [lead.id, member.id], leadBotId: lead.id });
const goal = { requirement: '任务', verification: [{ id: 'c1', kind: 'expert', description: '核对' }] };
function build(id) {
  const out = createTaskRun({ id, requestId: 'rq_' + id, requesterId: 'fixture', at: 1700000000000,
    origin: { roomId: room.id }, owner: { departmentId: room.id, leadBotId: lead.id },
    budget: { maxRuns: null, concurrencyLimit: 4 }, goal });
  assert.ok(out.ok, out.text);
  return { ...out.taskRun, request: { requesterId: 'fixture', requestId: 'rq_' + id, fingerprint: id } };
}
async function save(db, id) {
  const saved = await db.save(build(id));
  assert.ok(saved.ok, saved.text);
  return saved.taskRun;
}
const file = (id) => path.join(taskRuns.dir, id + '.json');

// 直接数目录、任务文件读取和解析，避免仅仅改掉 listAll 的入口让测量失真。
async function measure(label, run) {
  const original = { readdirSync: fs.readdirSync, readFileSync: fs.readFileSync, statSync: fs.statSync };
  const parse = JSON.parse;
  const stats = { directories: 0, stats: 0, reads: 0, parses: 0, unrelated: 0 };
  const isTask = (f) => typeof f === 'string' && path.dirname(f) === taskRuns.dir && f.endsWith('.json');
  fs.readdirSync = function (dir, ...args) {
    if (dir === taskRuns.dir) stats.directories++;
    return original.readdirSync(dir, ...args);
  };
  fs.statSync = function (f, ...args) {
    if (isTask(f)) stats.stats++;
    return original.statSync(f, ...args);
  };
  fs.readFileSync = function (f, ...args) {
    if (isTask(f)) {
      stats.reads++;
      if (path.basename(f).startsWith('unrelated_')) stats.unrelated++;
    }
    return original.readFileSync(f, ...args);
  };
  JSON.parse = function (raw, ...args) {
    if (typeof raw === 'string' && raw.includes('"taskRun": {')) stats.parses++;
    return parse(raw, ...args);
  };
  const started = performance.now();
  const nextTurn = new Promise((resolve) => setImmediate(() => resolve(performance.now() - started)));
  try {
    await run();
    console.log(label, JSON.stringify(stats), 'nextTurnMs', (await nextTurn).toFixed(2));
    return stats;
  } finally {
    Object.assign(fs, original);
    JSON.parse = parse;
  }
}

// 同进程多个宿主可显式配置工作区。数据目录和进程默认目录都不能代替实际执行目录。
async function checkWorkspaceScopes(shared) {
  const envWorkspace = process.env.ORBIS_WORKSPACE;
  const runtimes = [], jobs = [], entered = [];
  const gate = Promise.withResolvers();
  try {
    if (shared) delete process.env.ORBIS_WORKSPACE;
    for (const suffix of ['first', 'second']) {
      const db = new TaskRunStore({ dir: path.join(tmp, 'claims-' + shared + suffix) });
      const parent = await save(db, 'root_' + suffix);
      const child = await createChildTask({ taskRuns: db, parentTaskRun: parent, botId: member.id, goal, files: ['src/a.js'] });
      assert.ok(child.ok, child.text);
      const workspace = shared ? envWorkspace : path.join(tmp, suffix);
      const current = createTaskRuntime({ taskRuns: db, runner: {
        store, config: { workspace }, isBusy: () => false,
        async runRound(_room, { managedContext }) {
          entered.push(managedContext.taskRunId);
          await gate.promise;
          return { ok: false, stop: 'failed', error: 'fixture', code: 'FAIL' };
        },
      }, routeOf: (run) => ({ roomId: room.id, botId: run.owner.leadBotId, kind: 'group' }), emit: () => {} });
      runtimes.push(current);
      jobs.push(current.supervisor.runTask(child.child.id));
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(entered.length, shared ? 1 : 2, shared ? '相同工作区必须互斥' : '独立工作区应能并行');
  } finally {
    gate.resolve();
    process.env.ORBIS_WORKSPACE = envWorkspace;
    await Promise.all(jobs);
    for (const current of runtimes) {
      await current.supervisor.idle();
      current.supervisor.dispose();
    }
  }
}

let runtime;
try {
  const root = await save(taskRuns, 'root');
  const created = await createChildTask({ taskRuns, parentTaskRun: root, botId: member.id, goal, files: ['src/a.js'] });
  assert.ok(created.ok, created.text);
  const kid = created.child;
  let attempts = 0;
  runtime = createTaskRuntime({ taskRuns, runner: { store, isBusy: () => false, runRound: async () => {
    attempts++;
    return { ok: false, stop: 'failed', error: 'fixture', code: 'FAIL' };
  } }, routeOf: (r) => ({ roomId: room.id, botId: r.owner.leadBotId, kind: 'group' }), emit: () => {} });
  const toggles = [];
  let count = 2;
  for (const target of [2, 22, 102]) {
    while (count < target) await save(taskRuns, 'unrelated_' + (++count));
    toggles.push(await measure(`toggle ${target}`, async () => {
      const out = await runtime.onSetAutonomy({ taskRunId: root.id, autonomous: target === 2 });
      assert.ok(out.ok, out.text);
    }));
  }
  const failed = await measure('failed 102', async () => {
    runtime.supervisor.notify(kid.id);
    await runtime.supervisor.idle();
  });
  runtime.supervisor.dispose();
  assert.equal(attempts, 1);
  for (const stats of toggles) {
    assert.ok(stats.directories <= 1, '切换自主与父子通知应共用一轮目录枚举');
    assert.equal(stats.unrelated, 0, '切换固定任务树不得重读无关历史');
    assert.ok(stats.reads <= 10 && stats.parses <= 10);
  }
  assert.ok(failed.directories <= 8 && failed.stats <= 900, '失败时应复用本轮查询');
  assert.equal(failed.unrelated, 0, '失败时不得重读历史任务');
  assert.ok(failed.reads < 418 && failed.parses < 418);

  const initial = taskRuns.queryView();
  assert.equal(initial.complete, true);
  assert.equal(initial.byId.size, 102);
  assert.throws(() => { initial.byId.get(kid.id).fileClaims.push('leak'); }, TypeError);
  assert.throws(() => { initial.byId.delete(kid.id); }, TypeError, '消费方不能破坏共享的任务索引');
  assert.equal(initial.byRoot.get(root.id).length, 2);
  assert.equal(initial.byDepartment.get(room.id).length, 102);
  assert.equal(initial.byClaim.get('src/a.js')[0].id, kid.id);
  assert.deepEqual(initial.childrenOf(root).map((r) => r.id), [kid.id]);
  assert.deepEqual(initial.childrenOf({ ...root, revision: 2 }), []);
  assert.equal(allChildrenOf(taskRuns, { ...root, revision: 2 })[0].id, kid.id);
  assert.deepEqual(descendants(taskRuns, root.id), [kid.id]);
  assert.equal(childrenOf(taskRuns, root).complete, true);

  const probe = 'unrelated_3';
  const before = fs.readFileSync(file(probe), 'utf8');
  const stamp = fs.statSync(file(probe));
  const rewritten = before.replace('任务', '改写');
  assert.notEqual(before, rewritten);
  assert.equal(Buffer.byteLength(before), Buffer.byteLength(rewritten));
  fs.writeFileSync(file(probe), rewritten);
  fs.utimesSync(file(probe), stamp.atime, stamp.mtime);
  assert.equal(taskRuns.queryView().byId.get(probe).goal.requirement, '改写');
  const alt = file(probe) + '.replacement';
  fs.writeFileSync(alt, before);
  fs.renameSync(alt, file(probe));
  assert.equal(taskRuns.queryView().byId.get(probe).goal.requirement, '任务');
  fs.writeFileSync(file(probe), '{broken');
  const damaged = taskRuns.queryView();
  assert.equal(damaged.complete, false);
  assert.equal(damaged.skipped, 1);
  assert.equal(damaged.problems[0].status, 'corrupt');
  assert.ok(!damaged.byId.has(probe));
  assert.equal(taskRuns.listAll().complete, false);
  assert.equal(taskRuns.findByRequest('fixture', 'new_id').status, 'absent', '坏的是别人的任务，新请求照常受理');
  const itself = JSON.parse(before).taskRun.request;
  assert.equal(taskRuns.findByRequest(itself.requesterId, itself.requestId).status, 'indeterminate', '坏的可能就是它，不能当成没受理过');
  assert.equal((await taskRuns.save(build(probe))).code, 'corrupt');
  fs.writeFileSync(file(probe), before);
  assert.equal(taskRuns.queryView().complete, true);
  fs.unlinkSync(file(probe));
  assert.ok(!taskRuns.queryView().byId.has(probe));
  const restarted = new TaskRunStore({ dir: taskRuns.dir });
  assert.equal(restarted.queryView().taskRuns.length, 101);
  await save(restarted, probe);
  assert.equal(taskRuns.queryView().taskRuns.length, 102);

  const rename = fs.renameSync;
  const version = taskRuns.queryView().byId.get(probe).storeVersion;
  try {
    fs.renameSync = (from, to) => {
      if (to === file(probe)) throw new Error('模拟提交失败');
      return rename(from, to);
    };
    const out = await taskRuns.mutate(probe, { mutate: (r) => ({ ...r, fileClaims: ['leak'] }) });
    assert.equal(out.code, 'write_failed');
  } finally { fs.renameSync = rename; }
  assert.equal(taskRuns.queryView().byId.get(probe).storeVersion, version);
  assert.ok(!taskRuns.queryView().byClaim.has('leak'));
  const stale = await taskRuns.mutate(probe, { expectSequence: 900, mutate: () => assert.fail('过期不能写') });
  assert.equal(stale.code, 'stale_write');
  const committed = await taskRuns.mutate(probe, { mutate: (r) => ({ ...r, fileClaims: ['src/b.js'] }) });
  assert.ok(committed.ok);
  assert.equal(initial.byId.get(probe).storeVersion, committed.taskRun.storeVersion, '同一视图应立即看到已成功的写入');
  committed.taskRun.fileClaims.push('leak');
  assert.deepEqual(taskRuns.queryView().byId.get(probe).fileClaims, ['src/b.js']);
  assert.equal(taskRuns.queryView().byClaim.get('src/b.js')[0].id, probe);

  const memory = new TaskRunStore({ dir: path.join(tmp, 'mem'), memory: true });
  const saved = await save(memory, 'memory');
  saved.goal.requirement = '不应污染';
  assert.equal(memory.queryView().byId.get('memory').goal.requirement, '任务');
  assert.equal(memory.read('memory').taskRun.goal.requirement, '任务');
  assert.equal(memory.listAll().complete, true);
  await save(memory, 'other');
  const inRoom = () => memory.queryView().byDepartment.get(room.id).map((r) => r.id);
  const order = inRoom();
  assert.ok((await memory.mutate('memory', { mutate: (r) => ({ ...r, fileClaims: ['src/a'] }) })).ok);
  assert.deepEqual(inRoom(), order, '普通写入不能改变分桶顺序');
  assert.ok((await memory.mutate('memory', { mutate: (r) => ({ ...r, fileClaims: [], state: 'cancelled' }) })).ok);
  assert.equal(memory.queryView().byClaim.has('src/a'), false);
  assert.deepEqual(memory.queryView().activeDepartments.get(room.id).map((r) => r.id), ['other']);
  assert.ok(!fs.existsSync(memory.dir));
  await checkWorkspaceScopes(true);
  await checkWorkspaceScopes(false);
  console.log('✓ 磁盘查询、版本索引、外部更改、恢复、内存、回滚及跨账本工作区占用');
} finally {
  runtime?.supervisor.dispose();
  store.dispose();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
