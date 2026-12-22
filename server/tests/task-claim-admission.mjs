/** 真实账本 + 可控的执行屏障，验证不同推进入口在登记尝试之前就串行化写入。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';
import { createTaskRun } from '../src/tasks/task-run-factory.js';
import { TaskRunStore } from '../src/tasks/task-run-store.js';
import { createChildTask } from '../src/tasks/task-subtasks.js';
import { createTaskSupervisor } from '../src/tasks/task-supervisor.js';

process.env.ORBIS_TASK_WORKTREE = 'explicit';
const yielded = () => ({ ok: true, stop: 'yielded', artifacts: [] });
const goal = (requirement) => ({
  requirement, verification: [{ id: 'check', kind: 'expert', description: '负责人确认' }],
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-claims-'));
  const taskRuns = new TaskRunStore({ dir });
  const supervisors = [];
  let seq = 0;
  let now = Date.now();
  const read = (id) => taskRuns.read(id).taskRun;
  const change = async (id, fields) => {
    const out = await taskRuns.mutate(id, { mutate: (cur) => ({ ...cur, ...fields }) });
    assert.ok(out.ok, out.text ?? out.code);
  };
  async function root() {
    const id = 'tr_claim_' + ++seq;
    const requestId = 'rq_' + seq;
    const built = createTaskRun({
      id, requestId, requesterId: 'local', at: now, owner: { departmentId: 'room', leadBotId: 'lead_' + seq },
      goal: goal('父任务 ' + seq), budget: { maxRuns: 12, concurrencyLimit: 4 },
    });
    assert.ok(built.ok, built.text);
    const accepted = await taskRuns.acceptRequest({
      requesterId: 'local', requestId, fingerprint: 'claim-' + seq, at: now, build: () => built.taskRun,
    });
    assert.ok(accepted.ok, accepted.text);
    return id;
  }
  async function child(parent, file, useWorktree = false) {
    const out = await createChildTask({
      taskRuns, parentTaskRun: read(parent), botId: 'member_' + ++seq, useWorktree,
      files: file ? [file] : [], goal: goal('子任务 ' + seq),
    });
    assert.ok(out.ok, out.text);
    return out.child.id;
  }
  function supervisor(executeMember, opts = {}) {
    const sup = createTaskSupervisor({
      taskRuns, execute: async () => yielded(), executeMember, clock: () => now,
      maxSteps: 1, maxConcurrency: 4, maxPerBot: 1, ...opts,
    });
    supervisors.push(sup);
    return sup;
  }
  async function holding(id, fields = {}) {
    await change(id, { state: 'verifying', flags: { ...read(id).flags, verifyingAt: now }, ...fields });
  }
  const worktreeManager = {
    async prepareWorktree({ taskRun }) {
      const worktree = { status: 'active', worktreePath: path.join(dir, taskRun.id) };
      await change(taskRun.id, { worktree });
      return { ok: true, worktree };
    },
  };
  t.after(() => {
    for (const sup of supervisors) sup.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { taskRuns, read, change, root, child, supervisor, worktreeManager, holding, advance: () => { now += 6000; } };
}

function barrier() {
  const gate = Promise.withResolvers();
  const meter = { calls: [], active: 0, peak: 0, release: gate.resolve };
  meter.run = async ({ taskRun, workDir }) => {
    meter.calls.push({ id: taskRun.id, workDir });
    meter.peak = Math.max(meter.peak, ++meter.active);
    await gate.promise;
    meter.active -= 1;
    return yielded();
  };
  return meter;
}

for (const [label, entry, pathB, expected] of [
  ['不同根同文件', 'notify', 'src/a.js', 1],
  ['不同根目录覆盖', 'notify', 'src/**', 1],
  ['独立文件保留并发', 'notify', 'src/b.js', 2],
  ['同根直接唤醒', 'siblings', 'src', 1],
  ['两个公开入口', 'direct', 'src/./a.js', 1],
  ['内联与公开入口', 'inline', 'src', 1],
  ['恢复与直接唤醒', 'recover', 'src/a.js', 1],
  ['同一工作区两个调度器', 'shared', 'src/a.js', 1],
  ['单侧 worktree 仍互斥', 'single', 'src/a.js', 1],
  ['双侧独立 worktree 并行', 'both', 'src/a.js', 2],
]) {
  await test(label, async (t) => {
    const fx = fixture(t);
    const p = await fx.root();
    const q = entry === 'siblings' ? p : await fx.root();
    const a = await fx.child(p, 'src\\a.js', ['single', 'both'].includes(entry));
    const b = await fx.child(q, pathB, entry === 'both');
    const meter = barrier();
    const sup = fx.supervisor(meter.run, { worktreeManager: fx.worktreeManager });
    const other = entry === 'shared' ? fx.supervisor(meter.run) : sup;
    const pending = [];
    if (entry === 'recover') {
      await fx.change(a, { retryAt: 1 });
      const recovery = sup.recover();
      sup.notify(b);
      assert.ok((await recovery).resumed.includes(a));
    } else if (['inline', 'direct', 'shared'].includes(entry)) {
      pending.push(sup.runTask(entry === 'inline' ? p : a), other.runTask(b));
    } else {
      sup.notify(a);
      sup.notify(b);
    }
    // 账本事务与执行入口都只让出微任务。跨过一轮后，所有已经获准的执行都停在屏障上。
    await tick();
    const snapshot = [a, b].map(fx.read);
    const allocated = [...new Set([p, q])].flatMap((id) => Object.values(fx.read(id).attemptSlots ?? {}));
    meter.release();
    await Promise.all(pending);
    await Promise.all([sup.idle(), other.idle()]);
    assert.equal(meter.peak, expected, '执行重叠峰值');
    assert.equal(snapshot.flatMap((run) => run.attempts).length, expected, '等待时不能登记尝试');
    assert.equal(allocated.length, expected, '等待时不能预留根额度');
    if (expected === 1) {
      const waiting = snapshot.find((run) => !run.attempts.length);
      assert.ok(waiting.retryAt > 1);
      assert.equal(waiting.retry?.count ?? 0, 0);
      assert.equal(waiting.stall?.rounds ?? 0, 0);
      if (!fx.read(waiting.id).attempts.length) {
        fx.advance();
        await other.runTask(waiting.id);
      }
    }
    assert.deepEqual(meter.calls.map((c) => c.id).sort(), [a, b].sort(), '释放后各执行一次');
    if (entry === 'both') assert.equal(new Set(meter.calls.map((c) => c.workDir)).size, 2);
  });
}

await test('无声明的中间节点仍保留祖孙豁免', async (t) => {
  const fx = fixture(t);
  const parent = await fx.root();
  const middle = await fx.child(parent, null);
  const kid = await fx.child(middle, 'src/a.js');
  await fx.holding(parent, { fileClaims: ['src'] });
  const sup = fx.supervisor(async () => yielded());
  await sup.runTask(kid);
  assert.equal(fx.read(kid).attempts.length, 1);
});

await test('首个持有者可隔离也不能跳过后续主工作区持有者', async (t) => {
  const fx = fixture(t);
  const parent = await fx.root();
  const holders = [await fx.child(parent, 'src'), await fx.child(parent, 'src')];
  const kid = await fx.child(await fx.root(), 'src/a.js', true);
  const ordered = fx.taskRuns.listAll().taskRuns.filter((run) => holders.includes(run.id));
  await fx.holding(ordered[0].id, { worktree: { status: 'active', worktreePath: 'other-tree' } });
  await fx.holding(ordered[1].id);
  const sup = fx.supervisor(async () => yielded(), { worktreeManager: fx.worktreeManager });
  const result = await sup.runTask(kid);
  assert.equal(fx.read(kid).attempts.length, 0);
  assert.equal(result.blockedByFile?.taskRunId, ordered[1].id);
});

for (const [label, control] of [
  ['取消', (sup, id) => sup.cancelTask(id)],
  ['暂停', (sup, id) => sup.onControl(id, { type: 'pause' })],
  ['改版', (sup, id) => sup.bumpRevision(id, { goal: goal('更新后的目标'), deferNotify: true })],
]) {
  await test(`${label}已经落盘，执行器退出前仍持有占用`, async (t) => {
    const fx = fixture(t);
    const a = await fx.child(await fx.root(), 'src');
    const b = await fx.child(await fx.root(), 'src/a.js');
    const meter = barrier();
    const sup = fx.supervisor(meter.run);
    const first = sup.runTask(a);
    await tick();
    const changed = await control(sup, a);
    const second = sup.runTask(b);
    await tick();
    const attempts = fx.read(b).attempts.length;
    meter.release();
    await Promise.all([first, second]);
    await sup.idle();
    assert.ok(changed.ok, changed.text);
    assert.equal(attempts, 0);
    assert.equal(meter.peak, 1);
    assert.equal(fx.read(b).attempts.length, 1, '退出主动唤醒等待者');
    assert.equal(fx.read(a).retryAt ?? null, null, '旧执行不能为新目标安排重试');
  });
}

await test('执行期间改版的唤醒在旧执行退出后推进新版本一次', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src');
  const gate = Promise.withResolvers();
  const starts = [];
  const sup = fx.supervisor(async ({ revision }) => {
    starts.push(revision);
    if (revision === 1) await gate.promise;
    return yielded();
  });
  const first = sup.runTask(a);
  await tick();
  const bumped = await sup.bumpRevision(a, { goal: goal('执行第 2 版目标') });
  await tick();
  const before = starts.slice();
  gate.resolve();
  await first;
  await sup.idle();
  assert.ok(bumped.ok, bumped.text);
  assert.deepEqual(before, [1]);
  assert.deepEqual(starts, [1, 2]);
});

await test('worktree 准备期间改版，旧入口不执行新目标', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src', true);
  const b = await fx.child(await fx.root(), 'src/b.js');
  const calls = [];
  const sup = fx.supervisor(async ({ taskRun }) => { calls.push(taskRun.id); return yielded(); }, {
    worktreeManager: {
      async prepareWorktree(opts) {
        const result = await fx.worktreeManager.prepareWorktree(opts);
        const bumped = await sup.bumpRevision(a, { goal: goal('新的目标'), deferNotify: true });
        assert.ok(bumped.ok, bumped.text);
        return result;
      },
    },
  });
  await sup.runTask(a);
  await sup.runTask(b);
  assert.deepEqual(calls, [b]);
  assert.equal(fx.read(a).attempts.length, 0);
});

await test('旧版准备失败不会阻塞新版本', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src', true);
  const sup = fx.supervisor(async () => yielded(), {
    worktreeManager: { async prepareWorktree() {
      await sup.bumpRevision(a, { goal: goal('新版本'), deferNotify: true });
      throw new Error('fixture_old_revision');
    } },
  });
  sup.notify(a);
  await sup.idle();
  assert.equal(fx.read(a).revision, 2);
  assert.equal(fx.read(a).state, 'queued');
});

await test('准备阶段异常释放自己的声明，后续任务仍可进入', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src', true);
  const b = await fx.child(await fx.root(), 'src/b.js');
  const sup = fx.supervisor(async () => yielded(), {
    worktreeManager: { prepareWorktree: async () => { throw new Error('fixture_prepare'); } },
  });
  await assert.rejects(sup.runTask(a), /fixture_prepare/);
  await sup.runTask(b);
  assert.equal(fx.read(b).attempts.length, 1);
});

await test('账本读坏之前正占着文件的，别的任务照样要等；没占着的不影响别人', async (t) => {
  const fx = fixture(t);
  const [a, idle] = [await fx.child(await fx.root(), 'src'), await fx.child(await fx.root(), 'docs')];
  const [b, c] = [await fx.child(await fx.root(), 'src/b.js'), await fx.child(await fx.root(), 'docs/c.md')];
  await fx.holding(a);
  const file = path.join(fx.taskRuns.dir, a + '.json');
  const saved = fs.readFileSync(file);
  for (const id of [a, idle]) fs.writeFileSync(path.join(fx.taskRuns.dir, id + '.json'), '{');
  const sup = fx.supervisor(async () => yielded());
  await sup.runTask(c);
  assert.equal(fx.read(c).attempts.length, 1, '读坏之前还没开工的任务没有占用');
  const out = await sup.runTask(b);
  assert.equal(out.blockedByFile?.taskRunId, a);
  await sup.idle();
  assert.equal(fx.read(b).attempts.length, 0);
  assert.ok(Number.isFinite(fx.read(b).retryAt), '等占用要排期重试，不能原地空转');

  fs.writeFileSync(file, saved);
  await fx.change(a, { state: 'queued', flags: { ...fx.read(a).flags, verifyingAt: null } });
  fx.advance();
  await sup.runTask(b);
  assert.equal(fx.read(b).attempts.length, 1);
});

await test('同一账本多个入口推进与恢复，不把在途执行误判为崩溃残留', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src');
  const meter = barrier();
  const sup = fx.supervisor(meter.run);
  const other = fx.supervisor(meter.run);
  const first = sup.runTask(a);
  await tick();
  const during = await other.recover();
  const state = fx.read(a).state;
  meter.release();
  await first;
  await other.idle();
  assert.deepEqual(during.blocked, []);
  assert.equal(state, 'running');
  assert.equal(meter.calls.length, 1);
});

await test('损坏记录阻止恢复、改版和追加额度，重试不会重复增加根额度', async (t) => {
  const fx = fixture(t);
  const p = await fx.root();
  const a = await fx.child(p, 'src');
  await fx.change(p, { resumeIntent: 'reserved_released' });
  const sup = fx.supervisor(async () => yielded());
  const file = path.join(fx.taskRuns.dir, a + '.json');
  const saved = fs.readFileSync(file);
  const version = fx.read(p).storeVersion;
  fs.writeFileSync(file, '{');
  assert.deepEqual((await sup.recover()).resumed, [], '读不全的任务树不能按重启恢复往下跑');
  assert.equal((await sup.onBudgetExtended(p, { extraRuns: 1 })).code, 'scan_incomplete');
  assert.equal(fx.read(p).storeVersion, version, '拒绝恢复和扩额之前不能写入根账本');
  assert.equal((await sup.bumpRevision(p, { goal: goal('替换目标') })).code, 'scan_incomplete');
  assert.equal(fx.read(p).storeVersion, version);
  fs.writeFileSync(file, saved);
  assert.ok((await sup.onBudgetExtended(p, { extraRuns: 1 })).ok);
  await sup.idle();
  assert.equal(fx.read(p).budget.extraRuns, 1);
});

await test('准备期间新声明同样要与主工作区持有者核对', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'docs', true);
  const b = await fx.child(await fx.root(), 'src/b.js');
  await fx.holding(b);
  const sup = fx.supervisor(async () => yielded(), {
    worktreeManager: {
      async prepareWorktree(opts) {
        const prepared = await fx.worktreeManager.prepareWorktree(opts);
        await fx.change(a, { fileClaims: ['docs', 'src'] });
        return prepared;
      },
    },
  });
  const out = await sup.runTask(a);
  assert.equal(out.blockedByFile?.taskRunId, b);
  assert.equal(fx.read(a).attempts.length, 0);
});

await test('两个 active 记录指向同一 worktree 路径，仍须互斥', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src', true);
  const b = await fx.child(await fx.root(), 'src/a.js', true);
  const meter = barrier();
  const sup = fx.supervisor(meter.run, {
    worktreeManager: {
      async prepareWorktree({ taskRun }) {
        const worktree = { status: 'active', worktreePath: path.join(fx.taskRuns.dir, 'same') };
        await fx.change(taskRun.id, { worktree });
        return { ok: true, worktree };
      },
    },
  });
  const both = Promise.all([sup.runTask(a), sup.runTask(b)]);
  await tick();
  const attempts = [a, b].flatMap((id) => fx.read(id).attempts).length;
  meter.release();
  await both;
  await sup.idle();
  assert.equal(attempts, 1);
  assert.equal(meter.peak, 1);
  assert.equal(meter.calls.length, 2);
});

await test('重试收到新令牌后，旧版迟到的重复释放不影响新持有者', async () => {
  const { createClaimAdmission } = await import('../src/tasks/task-claim-admission.js');
  const admission = createClaimAdmission({ scope: {}, worktreeActive: false });
  const a = { id: 'a', revision: 1, fileClaims: ['src'] };
  const b = { id: 'b', revision: 1, fileClaims: ['src/b.js'] };
  const view = { complete: true, taskRuns: [a, b], byId: new Map([[a.id, a], [b.id, b]]) };
  const old = admission.tryAcquire(a, view);
  assert.ok(old.ok);
  await admission.release(old.token);
  const next = admission.tryAcquire({ ...a, revision: 2 }, view);
  assert.ok(next.ok);
  await admission.release(old.token);
  assert.equal(admission.tryAcquire(b, view).blocker.taskRunId, a.id);
  await admission.release(next.token);
  const resumed = admission.tryAcquire(b, view);
  assert.ok(resumed.ok);
  await admission.release(resumed.token);
});

await test('执行异常结算为未知结果后，另一任务可以接替文件占用', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src');
  const b = await fx.child(await fx.root(), 'src/a.js');
  const sup = fx.supervisor(async ({ taskRun }) => {
    if (taskRun.id === a) throw new Error('fixture_execute');
    return yielded();
  });
  await sup.runTask(a);
  await sup.runTask(b);
  assert.equal(fx.read(a).state, 'blocked');
  assert.equal(fx.read(b).attempts.length, 1);
});

await test('worktree 准备到派发之间失效，禁止沿旧目录启动', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src', true);
  let changed = null;
  const sup = fx.supervisor(async () => yielded(), {
    worktreeManager: fx.worktreeManager,
    onChanged(id) {
      if (id !== a || changed || !fx.read(id).nextAction) return;
      changed = fx.change(id, { worktree: { ...fx.read(id).worktree, status: 'cleaned' } });
    },
  });
  await sup.runTask(a);
  assert.ok(changed, '应命中准备后写入 nextAction 的窗口');
  await changed;
  assert.equal(fx.read(a).attempts.length, 0);
  assert.equal(fx.read(a).nextAction, null);
  assert.ok(fx.read(a).retryAt > 0);
  fx.advance();
  await sup.runTask(a);
  assert.equal(fx.read(a).attempts.length, 1);
});

await test('账本验收接管占用，交付后立刻唤醒同一路径的多个等待者', async (t) => {
  const fx = fixture(t);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await fx.child(await fx.root(), 'same/file'));
  const checked = Promise.withResolvers();
  const starts = [];
  const sup = fx.supervisor(async ({ taskRun }) => {
    starts.push(taskRun.id);
    return { ok: true, stop: 'returned', appliedCompletion: true, artifacts: ['out/readme.md'] };
  }, {
    maxSteps: 6,
    verify: async () => { await checked.promise; return { passed: true }; },
  });
  const first = sup.runTask(ids[0]);
  await tick();
  await Promise.all(ids.slice(1).map((id) => sup.runTask(id)));
  const during = starts.slice();
  const status = fx.read(ids[0]).state;
  checked.resolve();
  await first;
  await sup.idle();
  assert.equal(status, 'verifying');
  assert.deepEqual(during, [ids[0]], '验收时仍由持久记录占用');
  assert.deepEqual(starts.slice().sort(), ids.slice().sort(), '释放后无需等待 5 秒定时器');
  for (const id of ids) assert.equal(fx.read(id).attempts.length, 1);
});

await test('没有进程内释放通知时，到期重新检查持久声明且只计费一次', async (t) => {
  const fx = fixture(t);
  const a = await fx.child(await fx.root(), 'src');
  const parent = await fx.root();
  const b = await fx.child(parent, 'src/b.js');
  await fx.holding(a);
  const sup = fx.supervisor(async () => yielded());
  const waiting = await sup.runTask(b);
  assert.equal(waiting.blockedByFile?.taskRunId, a);
  await fx.change(a, { state: 'queued', flags: { ...fx.read(a).flags, verifyingAt: null } });
  await sup.runTask(b);
  assert.equal(fx.read(b).attempts.length, 0);
  fx.advance();
  await sup.runTask(b);
  assert.equal(fx.read(b).attempts.length, 1);
  assert.equal(Object.keys(fx.read(parent).attemptSlots).length, 1);
});

await test('验收期间子记录变坏不能收尾，修复后仍可完成', async (t) => {
  const fx = fixture(t);
  const p = await fx.root();
  const a = await fx.child(p, 'src');
  const file = path.join(fx.taskRuns.dir, a + '.json');
  let saved = null;
  const sup = fx.supervisor(async () => ({ ok: true, stop: 'returned', appliedCompletion: true, artifacts: ['a.md'] }), {
    maxSteps: 6,
    execute: async () => ({ ok: true, stop: 'returned', appliedCompletion: true, artifacts: ['root.md'] }),
    verify: async (run) => {
      if (run.id === p && !saved) {
        saved = fs.readFileSync(file);
        fs.writeFileSync(file, '{');
      }
      return { passed: true };
    },
  });
  sup.notify(p);
  await sup.idle();
  assert.ok(saved, '应经过父任务验收');
  assert.equal(fx.read(p).state, 'verifying');
  assert.ok(!fx.read(p).delivery);
  fs.writeFileSync(file, saved);
  await sup.runTask(p);
  await sup.idle();
  assert.equal(fx.read(p).state, 'completed');
  assert.ok(fx.read(p).delivery);
});
