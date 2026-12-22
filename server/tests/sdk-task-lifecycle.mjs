/** 嵌入 SDK 的任务生命周期。真实存储、真实 SDK 和受控本机流式模型。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const childMode = process.argv[2] === 'worker';
const root = childMode ? process.argv[3] : fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-sdk-tasks-'));
if (!childMode) process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_HOME: path.join(root, 'home'),
  ORBIS_WORKSPACE: path.join(root, 'workspace'), ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0',
});
const { createOrbisRuntime, createStore, createBus, createModelGroupStore } = await import('../src/sdk/index.js');
const asText = m => typeof m.content === 'string' ? m.content : m.content.map(c => c.text ?? '').join('');
const success = JSON.stringify({ verdict: 'passed', summary: '已复核正文', defects: [] });
const summary = '交付一份只执行一次的日报';
const input = { key: 'daily', title: '用一句话交付日报', acceptance: ['只交付一句话'] };
const wireFetch = globalThis.fetch;
let allowedOrigin;
globalThis.fetch = (input, opts) => {
  if (!allowedOrigin || new URL(input?.url ?? input).origin !== allowedOrigin) throw Error('禁止访问测试模型之外的网络');
  return wireFetch(input, opts);
};

async function createRuntime(dir, origin, store = null, sessionApi = null) {
  allowedOrigin = origin;
  const workspace = path.join(dir, 'work');
  fs.mkdirSync(workspace, { recursive: true });
  const modelGroupStore = createModelGroupStore({ memory: true });
  const model = modelGroupStore.seedBuiltin({
    id: 'mg_fixture', name: 'local', baseUrl: origin + '/v1', apiKey: 'fixture',
    api: 'openai-completions', models: ['fixture'],
  });
  const rt = await createOrbisRuntime({
    dataDir: path.join(dir, 'data'), taskIntake: true, workspace, modelGroupStore, sessionApi,
    defaultModel: model.slugFor('fixture'), ...(store ? { store } : {}),
  });
  rt.runner.memoryAutoDisabled = true;
  return rt;
}

async function start(rt) {
  const roomId = rt.store.ensureDm(rt.store.mainBot().id).id;
  // 不提前 flush，真实的首次提交必须能在延迟保存触发前中断恢复。
  return rt.tasks.submit({ ...input, roomId });
}

async function bounded(promise, label, ms = 30_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error(label + ' 超时')), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

if (childMode) {
  const rt = await createRuntime(root, process.argv[4]);
  const task = await start(rt);
  process.send({ id: task.id });
  // 父进程在收到模型请求后会直接杀掉子进程，绝不主动走 dispose。
  setInterval(() => {}, 60_000);
} else {

await test('taskIntake 未启用时明确提示，dispose 后所有入口统一 E_DISPOSED', async () => {
  const rt = await createOrbisRuntime({ memory: true });
  try {
    assert.throws(() => rt.tasks.rooms(), { code: 'E_CONFIG_INVALID', message: /taskIntake/ });
    await assert.rejects(rt.tasks.submit({}), { code: 'E_CONFIG_INVALID' });
    await assert.rejects(rt.tasks.recover(), { code: 'E_CONFIG_INVALID' });
  } finally { await rt.dispose(); }
  assert.throws(() => rt.tasks.list(), { code: 'E_DISPOSED' });
  await assert.rejects(rt.tasks.submit({}), { code: 'E_DISPOSED' });
});

await test('事务开始后才关闭，挂起的归约不能写回宿主的任务账本', async () => {
  const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
  const store = createStore({ memory: true, bus: createBus() });
  const runs = store.taskRuns;
  const identity = { requesterId: 'sdk', requestId: 'during', fingerprint: 'fp' };
  const seed = createTaskRun({
    ...identity, id: 'tr_pending', at: 1000, origin: { roomId: 'dm_chief' }, owner: { leadBotId: 'chief' },
    goal: { requirement: '交付一句话', verification: [{ id: 'vc1', kind: 'expert', description: '准确' }] },
  });
  assert.equal(seed.ok, true);
  const { taskRun } = await runs.acceptRequest({ ...identity, build: () => seed.taskRun });
  const release = Promise.withResolvers(), started = Promise.withResolvers(), controller = new AbortController();
  const pending = runs.mutate(taskRun.id, {
    signal: controller.signal, mutate: async t => {
      started.resolve();
      await release.promise;
      return { ...t, updatedAt: t.updatedAt + 1 };
    },
  });
  await bounded(started.promise, '进入事务');
  controller.abort();
  release.resolve();
  assert.equal((await pending).ok, false);
  assert.deepEqual(runs.read(taskRun.id).taskRun, taskRun);
  store.dispose();
});

await test('共享注入 Store 的旧运行时停写，迟到写文件工具被中止，原任务可继续', async () => {
  const dir = path.join(root, 'shared');
  const store = createStore({ dataDir: path.join(dir, 'data'), bus: createBus() });
  const old = await openFixture();
  const rt = await createRuntime(dir, old.origin, store);
  try {
    const events = [];
    rt.tasks.onChange(ev => events.push(ev));
    const task = await start(rt);
    await bounded(old.started, '第一次模型请求');
    const before = snapshot(dir);
    assert.equal(rt.store, store);
    assert.ok(rt.tasks.rooms().some(r => r.roomId === task.roomId && r.leadBotId === store.mainBot().id));
    assert.throws(() => rt.tasks.get('tr_missing'), { code: 'E_NOT_FOUND' });
    assert.throws(() => rt.tasks.list({ limit: -1 }), { code: 'E_INVALID_ARGUMENT' });
    await assert.rejects(rt.tasks.submit({ ...input, roomId: task.roomId, title: '' }), { code: 'E_INVALID_ARGUMENT' });
    await assert.rejects(rt.tasks.submit({ ...input, roomId: task.roomId, detail: '另一件事' }), { code: 'E_KEY_CONFLICT' });
    assert.equal(events.length, 1);
    assert.equal(events[0].id, task.id);
    const closed = await rt.dispose();
    assert.equal(closed.ok, true);
    const seen = events.length;
    old.resume('write');
    await bounded(rt.runner.taskRuntime.idle(), '中断后排空');
    assert.equal(old.released, true);
    assert.deepEqual(snapshot(dir), before, '关闭不能记失败、结算占位或响应迟到写入');
    assert.equal(seen, events.length, '关闭后不再转发别的运行时的通知');
    assert.equal(store.taskRuns.read(task.id).taskRun.state, 'running');
    // 宿主持有的原始实例仍能正常写入。
    const update = await store.taskRuns.mutate(task.id, { mutate: t => ({ ...t, updatedAt: t.updatedAt + 1 }) });
    assert.ok(update.ok && update.changed);
    const fresh = await createRuntime(dir, old.origin, store);
    try {
      assert.equal(fresh.tasks.list().length, 1);
      await fresh.tasks.recover();
      await complete(fresh, task.id);
      await assert.rejects(fresh.tasks.cancel(task.id), { code: 'E_STATE' });
      assert.equal(seen, events.length);
    } finally { await fresh.dispose(); }
  } finally {
    old.resume();
    await rt.dispose();
    store.dispose();
    old.close();
  }
});

await test('受管黑板工具进入事务后关闭，不能绕过实例的关闭信号写回注入 Store', async () => {
  const dir = path.join(root, 'board');
  const store = createStore({ dataDir: path.join(dir, 'data'), bus: createBus() });
  const fixture = await openFixture({ blackboard: true });
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const original = store.taskRuns.mutate.bind(store.taskRuns);
  store.taskRuns.mutate = (id, op) => original(id, {
    ...op, mutate: async (before, ctx) => {
      const next = await op.mutate(before, ctx);
      if (next?.blackboard?.entries?.some(item => item.text === '核验写入令牌')) {
        ready.resolve();
        await release.promise;
      }
      return next;
    },
  });
  const rt = await createRuntime(dir, fixture.origin, store);
  try {
    fixture.resume();
    const { id } = await start(rt);
    await bounded(ready.promise, '黑板工具进入事务', 10_000);
    const before = store.taskRuns.read(id);
    await rt.dispose();
    release.resolve();
    await bounded(rt.runner.taskRuntime.idle(), '等待已停止的事务退出');
    await store.taskRuns.txChain;
    assert.deepEqual(store.taskRuns.read(id), before, '已关闭运行时的黑板事务不得落盘');
  } finally {
    fixture.resume();
    release.resolve();
    await rt.dispose();
    store.dispose();
    fixture.close();
  }
});

await test('SDK 关闭时还在建造的会话不能重新进入会话池或发起模型请求', async () => {
  const pi = await import('@earendil-works/pi-coding-agent');
  const dir = path.join(root, 'building');
  const fixture = await openFixture();
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const rt = await createRuntime(dir, fixture.origin, null, {
    ...pi, async createAgentSession(opts) {
      const session = await pi.createAgentSession(opts);
      ready.resolve();
      await release.promise;
      return session;
    },
  });
  try {
    await start(rt);
    await bounded(ready.promise, '构建会话');
    const before = snapshot(dir);
    await rt.dispose();
    fixture.resume('write');
    release.resolve();
    await bounded(rt.runner.taskRuntime.idle(), '构建结束后排空');
    assert.equal(fixture.calls, 0, '迟到会话不应向模型发送输入');
    assert.equal(rt.runner.sessions.size, 0);
    assert.deepEqual(snapshot(dir), before);
  } finally { release.resolve(); fixture.resume(); await rt.dispose(); fixture.close(); }
});

await test('关闭会中止未入池的独立评审，不能在后台写结论', async () => {
  const dir = path.join(root, 'review');
  const fixture = await openFixture({ holdReview: true });
  const rt = await createRuntime(dir, fixture.origin);
  try {
    const { id } = await start(rt);
    await bounded(fixture.started, '独立评审开始');
    const before = snapshot(dir);
    await rt.dispose();
    await bounded(fixture.disconnected, '评审连接关闭', 3000);
    fixture.resume();
    await bounded(rt.runner.taskRuntime.idle(), '评审结束');
    assert.deepEqual(snapshot(dir), before);
    const fresh = await createRuntime(dir, fixture.origin);
    try {
      assert.equal(fresh.store.taskRuns.read(id).taskRun.state, 'verifying');
      const recovery = await fresh.tasks.recover();
      await complete(fresh, id);
      assert.equal(fixture.leads, 1, '评审中断恢复不能再派负责人');
      assert.equal(fixture.reviews, 2, '只重启被中断的评审');
      assert.deepEqual(recovery, { ok: true, already: false });
    } finally { await fresh.dispose(); }
  } finally { fixture.resume(); await rt.dispose(); fixture.close(); }
});

function retryableRecovery(err) {
  assert.equal(err.code, 'E_INTERNAL');
  assert.equal(err.details.retryable, true);
  assert.doesNotMatch(err.message, /tr_self|secret-id|taskruns/);
  return true;
}

await test('任务目录暂不可读时不报告恢复成功，修好后允许同一宿主重试', async () => {
  const rt = await createOrbisRuntime({ taskIntake: true, dataDir: path.join(root, 'invalid-dir') });
  const dir = rt.store.taskRuns.dir;
  try {
    if (fs.existsSync(dir)) fs.rmdirSync(dir);
    fs.writeFileSync(dir, 'secret-id');
    await assert.rejects(rt.tasks.recover(), retryableRecovery);
    fs.unlinkSync(dir);
    fs.mkdirSync(dir);
    assert.deepEqual(await rt.tasks.recover(), { ok: true, already: false });
  } finally { await rt.dispose(); }
});

await test('共享存储恢复只认 SDK 根任务，扩展、历史聊天和身份不匹配者保持原状', async () => {
  const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
  const dir = path.join(root, 'mixed');
  const fixture = await openFixture();
  fixture.resume();
  const store = createStore({ dataDir: path.join(dir, 'data'), bus: createBus() });
  const roomId = store.ensureDm(store.mainBot().id).id;
  const runs = store.taskRuns;
  const pending = [];
  async function seed(id, requesterId, kind, status) {
    const identity = { requesterId, requestId: 'rq_' + id, fingerprint: 'fp_' + id };
    const built = createTaskRun({
      ...identity, id, at: Date.now(), origin: { roomId, requesterId },
      goal: { requirement: '待恢复的' + id, verification: [{ id: 'vc', kind: 'expert', description: '交付一句话' }] },
    });
    assert.equal(built.ok, true);
    const admission = {
      ...identity, status, roomId, revision: 1, operationId: 'op_' + id, route: 'direct',
      routeSpec: { route: 'direct', execute: true, createOnly: false }, execute: true, createOnly: false,
      mode: 'user_task', at: Date.now(),
    };
    const accepted = await runs.acceptRequest({ ...identity, build: () => ({
      ...built.taskRun, admission, ...(kind ? { source: { kind }, key: identity.requestId } : {}),
      ...(status === 'done' ? { owner: {
        departmentId: roomId, leadBotId: store.mainBot().id, roomKind: 'dm', reportToBotId: null,
      } } : {}),
    }) });
    assert.ok(accepted.ok, accepted.text);
    return accepted.taskRun;
  }
  try {
    pending.push(await seed('tr_other', 'ext_media', 'extension', 'pending_handoff'));
    pending.push(await seed('tr_legacy', 'local', null, 'done'));
    pending.push(await seed('tr_false', 'ext_foreign', 'sdk', 'done'));
    pending.push(await seed('tr_wrong', 'sdk', 'extension', 'handoff_failed'));
    const own = await seed('tr_self', 'sdk', 'sdk', 'pending_handoff');
    const rt = await createRuntime(dir, fixture.origin, store);
    try {
      const mutate = runs.mutate.bind(runs);
      let once = true;
      runs.mutate = async (id, options) => {
        if (once && id === own.id) {
          once = false;
          return { ok: false, code: 'write_failed', text: 'secret-id' };
        }
        return mutate(id, options);
      };
      await assert.rejects(rt.tasks.recover(), retryableRecovery);
      assert.equal(fixture.calls, 0, '交接未落盘不能执行');
      const first = await rt.tasks.recover();
      await complete(rt, own.id);
      await bounded(rt.runner.taskRuntime.idle(), '恢复队列');
      for (const t of pending) assert.deepEqual(runs.read(t.id).taskRun, t, '不可推进 ' + t.id);
      assert.equal(fixture.leads, 1, '不可唤醒其他来源');
      assert.deepEqual(first, { ok: true, already: false });
      assert.deepEqual(await rt.tasks.recover(), { ok: true, already: true });
    } finally { await rt.dispose(); }
  } finally { store.dispose(); fixture.close(); }
});

await test('执行中 SIGKILL 后重建：未调用 recover 不运行，恢复一次只交付一份', async () => {
  const dir = path.join(root, 'crash');
  const fixture = await openFixture();
  const worker = spawn(process.execPath, [import.meta.filename, 'worker', dir, fixture.origin], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, env: process.env,
  });
  let errors = '';
  worker.stderr.on('data', chunk => { errors += chunk; });
  const exited = once(worker, 'exit');
  try {
    const [message] = await bounded(Promise.race([
      Promise.all([once(worker, 'message').then(([m]) => m), fixture.started]),
      exited.then(() => { throw Error('子进程未就绪：' + errors); }),
    ]), '等待子进程执行任务');
    assert.ok(worker.kill('SIGKILL'));
    const [exit, signal] = await exited;
    assert.ok(signal === 'SIGKILL' || exit !== 0);
    fixture.resume();
    const before = snapshot(dir);
    const rt = await createRuntime(dir, fixture.origin);
    try {
      await rt.runner.taskRuntime.idle();
      assert.equal(fixture.calls, 1, '创建实例时不能自动跑旧任务');
      assert.deepEqual(snapshot(dir), before);
      assert.equal(rt.tasks.get(message.id).phase, 'active');
      const [first, second] = await Promise.all([rt.tasks.recover(), rt.tasks.recover()]);
      assert.ok(!first.already && second.already);
      await complete(rt, message.id);
      assert.ok((await rt.tasks.recover()).already);
      assert.equal(fixture.leads, 2, '崩溃前、恢复后各派发一次');
    } finally { await rt.dispose(); }
  } finally {
    fixture.resume();
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    await exited;
    fixture.close();
  }
});
}

function snapshot(dir) {
  const files = {};
  for (const relative of ['data/taskruns', 'work']) {
    const folder = path.join(dir, relative);
    for (const file of fs.readdirSync(folder, { recursive: true })) {
      const target = path.join(folder, file);
      if (fs.statSync(target).isFile()) files[relative + '/' + file] = fs.readFileSync(target, 'utf8');
    }
  }
  return files;
}

async function complete(rt, id) {
  for (let i = 0; i < 100; i++) {
    await bounded(rt.runner.taskRuntime.idle(), '等待恢复完成');
    if (rt.tasks.get(id).phase !== 'active') break;
    await sleep(50);
  }
  const task = rt.tasks.get(id);
  assert.equal(task.state, 'completed', JSON.stringify(task));
  assert.equal(task.result.summary, summary);
  assert.equal(rt.tasks.list().length, 1);
  const persisted = rt.store.taskRuns.read(id).taskRun;
  assert.equal(persisted.attempts.filter(a => a.result?.phaseKind === 'apply_completion').length, 1);
  assert.equal(persisted.delivery?.at > 0, true);
}

/** 首次模型调用由测试主动释放。后续调用正常报完成并接受独立审核。 */
async function openFixture({ holdReview = false, blackboard = false } = {}) {
  const started = Promise.withResolvers(), disconnected = Promise.withResolvers();
  const hold = Promise.withResolvers();
  let calls = 0, leads = 0, reviews = 0, released = false;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const { model, messages } = JSON.parse(raw);
    const id = 'chatcmpl-' + (++calls);
    const isSummary = messages.some(m => m.role === 'user' && asText(m).includes('【主控汇总轮】'));
    const review = messages.some(m => ['system', 'developer'].includes(m.role) && asText(m).includes('独立评审（Critic）通道规则'));
    const report = messages.at(-1).role === 'tool';
    if (!review && !report && !isSummary) leads++;
    if (review) reviews++;
    let late = false;
    if (holdReview ? review : calls === 1) {
      res.once('close', () => disconnected.resolve());
      started.resolve();
      late = (await hold.promise) === 'write';
      released = true;
    }
    const send = (delta, reason) => res.write('data: ' + JSON.stringify({
      id, model, created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: reason ?? null }],
    }) + '\n\n');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (review || report || isSummary) {
      send({ role: 'assistant', content: review ? success : summary });
      send({}, 'stop');
    } else {
      const name = late ? 'write' : blackboard ? 'task_blackboard' : 'task_report';
      const args = late ? { path: 'late.txt', content: '迟到的写文件' }
        : blackboard ? { kind: 'fact', text: '核验写入令牌' } : { phase: 'apply_completion' };
      send({ role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: 'call-' + calls,
        function: { name, arguments: JSON.stringify(args) } }] });
      send({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: 'http://127.0.0.1:' + server.address().port, started: started.promise, resume: hold.resolve,
    disconnected: disconnected.promise,
    get reviews() { return reviews; }, get calls() { return calls; }, get released() { return released; }, get leads() { return leads; },
    close() { server.closeAllConnections(); server.close(); },
  };
}
