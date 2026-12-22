/** 任务 HTTP 兼容与远程 SDK。使用真实设备认证、任务宿主、控制命令和本机流式测试模型。 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { origin, leads, answer, file, content, holdModel, stopModel, realFetch } from './fixtures/task-service-model.mjs';

const { store } = await import('../src/store.js');
const { createHttpServer } = await import('../src/http.js');
const { createTaskHost } = await import('../src/bootstrap/task-host.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { createModelGroupStore } = await import('../src/model-groups.js');
const { createOrbisClient } = await import('../src/sdk/client.js');

const modelGroups = createModelGroupStore({ memory: true });
const model = modelGroups.upsert({
  name: 'fixture', baseUrl: origin + '/v1', api: 'openai-completions', models: ['fixture'], apiKey: 'local-test',
});
assert.ok(model.group, model.error);
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
runner.memoryAutoDisabled = true;
await runner.init();
if (!runner.model) runner.model = runner.resolveModel(model.group.slugFor('fixture'));
const host = createTaskHost({ store, runner });
const server = createHttpServer({ runner });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = 'http://127.0.0.1:' + server.address().port;
const calls = [];
const fetchImpl = (url, init) => {
  assert.equal(new URL(url).origin, baseUrl);
  calls.push({ url, body: init.body && JSON.parse(init.body) });
  return realFetch(url, init);
};
const phone = store.addDevice('测试手机');
const clientFor = token => createOrbisClient({ baseUrl, token, fetchImpl });
const client = clientFor(phone.token);
const roomId = store.ensureDm(store.mainBot().id).id;
const endpoint = '/api/task-runs';
const post = body => client.request('POST', endpoint, { body });
const get = suffix => client.request('GET', endpoint + suffix);
const settle = async () => {
  await host.runtime.idle();
  await runner.drainChiefSummaries();
};
const load = id => store.taskRuns.read(id).taskRun;
const httpError = (status, code, retryable = false) => err => {
  assert.equal(err.code, 'E_HTTP');
  assert.equal(err.details.status, status);
  if (code) {
    assert.equal(err.details.serverCode, code);
    assert.equal(err.details.payload.retryable, retryable);
  }
  return true;
};

let count = 0;
let failed = 0;
const deadline = setTimeout(() => { console.error('✗ HTTP 回归超时'); process.exit(1); }, 90_000);
async function test(name, fn) {
  count++;
  try { await fn(); console.log('✓', name); }
  catch (err) { failed++; console.error('✗', name, err?.stack ?? err); }
  finally { await settle(); }
}

await test('未认证和伪造身份不能创建别人的任务，旧请求字段仍能重放', async () => {
  const legacy = { requestId: 'old_phone', roomId, title: '旧界面建单', scope: '本周', deliverables: [file] };
  const spoofed = { ...legacy, requesterId: 'sdk', source: { kind: 'extension', id: 'fake' }, maxRuns: 1, maxOpen: 0 };
  await assert.rejects(clientFor('invalid').request('POST', endpoint, { body: spoofed }), httpError(401));
  assert.equal(store.taskRuns.listAll().taskRuns.length, 0);
  const created = await post(spoofed);
  assert.ok(created.taskRunId);
  assert.equal(created.task.id, created.taskRunId);
  assert.equal(created.task.scope, '本周');
  assert.equal(created.sourceComplete, true);
  assert.equal(created.view?.id, created.taskRunId);
  assert.equal(created.view.key, legacy.requestId);
  const run = load(created.taskRunId);
  assert.equal(run.request.requesterId, phone.device.id);
  assert.deepEqual(run.source, { kind: 'client' });
  assert.notEqual(run.budget.maxRuns, 1);
  const again = await post({ roomId, key: legacy.requestId, title: legacy.title, detail: '本周', deliverables: [file] });
  assert.equal(again.taskRunId, created.taskRunId);
  await assert.rejects(post({ ...legacy, scope: '上周' }), httpError(409, 'E_KEY_CONFLICT'));
});

await test('2.1.5 已受理的旧手机请求重放时核实原目标，不能二次执行或放行改稿', async () => {
  const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
  const id = 'tr_from_215';
  const old = { requestId: 'rq_215', roomId, title: '升级前接单', scope: '旧版范围', deliverables: ['样本.md'] };
  const requesterId = phone.device.id;
  const fingerprint = 'user_' + roomId + '_' + old.title;
  const goal = { requirement: old.title, scope: old.scope, deliverables: old.deliverables,
    verification: [{ id: 'done', kind: 'expert', description: '负责人确认已按要求交付', required: true }] };
  const built = createTaskRun({ id, requesterId, requestId: old.requestId, goal, origin: { roomId }, at: Date.now() });
  assert.ok(built.ok);
  const saved = await store.taskRuns.acceptRequest({ requesterId, requestId: old.requestId, fingerprint,
    build: () => ({ ...built.taskRun, state: 'completed', admission: { mode: 'user_task', status: 'done' },
      delivery: { at: Date.now(), revision: 1, summary: '旧记录' } }) });
  assert.ok(saved.ok, saved.text);
  const bytes = JSON.stringify(load(id));
  assert.equal((await post(old)).taskRunId, id);
  for (const change of [{ scope: '变更' }, { acceptance: ['后来追加的条件'] }, { deliverables: ['别的文件'] }]) {
    await assert.rejects(post({ ...old, ...change }), httpError(409, 'E_KEY_CONFLICT'));
  }
  assert.equal(JSON.stringify(load(id)), bytes);
});

await test('无键创建保留兼容行为，空键、非法字段和不可用房间明确拒绝', async () => {
  const raw = { roomId, title: '一次性建单' };
  for (const invalid of [{ key: '' }, { key: 'bad key' }, { title: 'a\nb' }, { title: 'a'.repeat(201) },
    { detail: '文'.repeat(2001) }, { deliverables: Array(21).fill('a') }, { acceptance: [123] }]) {
    await assert.rejects(post({ ...raw, ...invalid }), httpError(400, 'E_INVALID'));
  }
  await assert.rejects(post({ ...raw, roomId: 'room_missing' }), httpError(403, 'E_ROOM'));
  const first = await post(raw);
  await settle();
  const second = await post(raw);
  assert.ok(first.view.key && second.view.key);
  assert.notEqual(first.taskRunId, second.taskRunId);
  assert.notEqual(first.view.key, second.view.key);
});

await test('远程 SDK 并发重放一次执行，普通快照不带正文，结果只给验收文件且不泄露本机路径', async () => {
  const bot = store.createBot({ name: '反馈专员', persona: '归纳用户意见' });
  const dm = store.ensureDm(bot.id).id;
  const input = {
    key: 'feedback', roomId: dm, title: '汇总本周反馈', detail: '写两条', deliverables: [file], acceptance: ['需要两条反馈'],
  };
  const start = leads.length;
  const release = holdModel();
  let id;
  try {
    const sent = await Promise.all(Array.from({ length: 20 }, () => client.tasks.submit(input)));
    id = sent[0].id;
    assert.ok(id);
    assert.ok(sent.every(item => item.id === id && item.key === input.key));
    const list = await client.tasks.list({ open: true, limit: 1 });
    assert.deepEqual(list.map(item => item.id), [id]);
    assert.equal(list[0].phase, 'active');
    assert.ok(!Object.hasOwn(list[0], 'result'));
  } finally { release(); }
  await settle();
  const run = load(id);
  assert.equal(run.owner.leadBotId, bot.id);
  assert.equal(run.attempts.length, 1);
  assert.equal(leads.length - start, 1);
  assert.match(leads.at(-1), /来源：客户端，编号 feedback/);
  assert.match(leads.at(-1), /需要两条反馈/);
  const view = await client.tasks.get(id);
  assert.equal(view.state, 'completed');
  assert.equal(view.result.summary, answer);
  assert.equal(view.result.files.length, 1);
  const [item] = view.result.files;
  assert.equal(item.name, file);
  assert.equal(item.sha256, crypto.createHash('sha256').update(content).digest('hex'));
  assert.equal(item.size, Buffer.byteLength(content));
  assert.ok(!Object.hasOwn(item, 'path'));
  assert.deepEqual(view, await get('/' + id + '?view=1'));
  assert.equal((await client.tasks.submit(input)).id, id);
  const second = clientFor(store.addDevice('第二台设备').token);
  assert.equal((await second.tasks.get(id)).id, id);
  const summary = (await client.tasks.list()).find(t => t.id === id);
  assert.ok(summary && !Object.hasOwn(summary, 'result'));
  assert.ok(!(await client.tasks.list({ open: true })).some(t => t.id === id));
  const detail = await get('/' + id);
  assert.equal(detail.taskRun.id, id);
  assert.ok(detail.taskRun.waterfall && detail.authoritative);
  assert.ok(!Object.hasOwn(detail, 'view'));
  assert.ok(!JSON.stringify(detail).includes(answer));
  const all = await get('?limit=50');
  assert.equal(all.tasks.find(t => t.id === id).leadBotId, bot.id);
  assert.ok(!JSON.stringify(all).includes(answer));
  await assert.rejects(client.tasks.cancel(id), httpError(409, 'E_STATE'));
  assert.equal(load(id).state, 'completed');
});

await test('远程取消读取实际版本并走已有控制接口，再取消只返回已有结果', async () => {
  const release = holdModel();
  try {
    const { id } = await client.tasks.submit({ roomId, key: 'stop', title: '待取消任务' });
    const revision = load(id).revision;
    const out = await client.tasks.cancel(id, '本周不再发布');
    assert.equal(out.state, 'cancelled');
    const control = () => calls.filter(c => c.url.endsWith('/' + id + '/control'));
    assert.equal(control().length, 1);
    assert.equal(control()[0].body.expectedRevision, revision);
    assert.equal(control()[0].body.type, 'cancel');
    assert.deepEqual(await client.tasks.cancel(id), out);
    assert.equal(control().length, 1);
    await assert.rejects(client.tasks.get('tr_missing'), httpError(404, 'E_NOT_FOUND'));
  } finally { release(); }
});

await test('损坏任务单条查询给出可重试的 E_INTERNAL，普通页面仍走原错误契约', async () => {
  const created = await post({ roomId, key: 'read_error', title: '任务文件读取失败' });
  await settle();
  const saved = path.join(store.taskRuns.dir, created.taskRunId + '.json');
  const original = fs.readFileSync(saved);
  fs.writeFileSync(saved, '{');
  try {
    await assert.rejects(client.tasks.get(created.taskRunId), httpError(500, 'E_INTERNAL', true));
    await assert.rejects(get('/' + created.taskRunId), err =>
      err.details.status === 503 && err.details.serverCode === 'TASK_RUN_UNREADABLE');
  } finally { fs.writeFileSync(saved, original); }
  assert.equal((await client.tasks.get(created.taskRunId)).state, 'completed');
});

await test('远程接口拒绝乱结构、错位 ID 和旧服务缺失 view 的成功响应', async () => {
  const snapshot = { id: 'tr_ok', roomId, key: 'test', phase: 'done', state: 'completed', reason: '',
    title: '测试', createdAt: 1, updatedAt: 2, result: { summary: 'ok', files: [] } };
  const malformed = payload => createOrbisClient({
    fetchImpl: async url => ({
      ok: true, text: async () => JSON.stringify(url.endsWith('?view=1&limit=1') ? { tasks: [] } : payload),
    }),
  }).tasks;
  const bad = err => err.code === 'E_HTTP';
  await assert.rejects(malformed({ taskRunId: 'tr_ok' }).submit({ roomId, title: '测试' }), bad);
  await assert.rejects(malformed({ taskRunId: 'tr_other', view: snapshot }).submit({ roomId, title: '测试' }), bad);
  await assert.rejects(malformed({ view: snapshot }).submit({ roomId, title: '测试' }), bad);
  await assert.rejects(malformed(null).cancel('tr_ok'), bad);
  await assert.rejects(malformed(snapshot).get('tr_other'), bad);
  await assert.rejects(malformed({ ...snapshot, result: { summary: 0, files: [] } }).get('tr_ok'), bad);
  await assert.rejects(malformed({ tasks: [{ ...snapshot, phase: 'unknown' }] }).list(), bad);
  await assert.rejects(malformed({ taskRun: { id: 'tr_ok', revision: '1' } }).cancel('tr_ok'), bad);
  await assert.rejects(client.tasks.get('..'), err => err.code === 'E_INVALID_ARGUMENT');
  assert.deepEqual(await malformed({ ...snapshot, debug: 'extra' }).get('tr_ok'), snapshot);
  const badPath = { ...snapshot, result: { summary: 'ok', files: [{ id: 'f', missing: true, path: 'secret-path' }] } };
  assert.deepEqual((await malformed(badPath).get('tr_ok')).result.files, [{ id: 'f', missing: true }]);
});

await test('旧端忽略 view=1，空目录和已有任务两种情况下重复提交与取消均不得发出写入', async () => {
  // 2.1.5 列表会带旧分页包，即使没有任务也照样带 scope 和 nextCursor。
  const legacy = await get('?limit=1');
  assert.ok(legacy.scope && Object.hasOwn(legacy, 'nextCursor'));
  const input = { title: '不要重复接单', roomId, key: 'legacy_replay' };
  const item = { id: 'tr_1', revision: 1, state: 'running' };
  for (const tasks of [[], [item]]) {
    const writes = [];
    const reads = [];
    const remote = createOrbisClient({ fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      if (init.method === 'GET') reads.push(url);
      else writes.push(path);
      const payload = path === endpoint ? { ...legacy, tasks } : { taskRun: item };
      return { ok: true, text: async () => JSON.stringify(payload) };
    } }).tasks;
    for (const action of [() => remote.submit(input), () => remote.submit(input), () => remote.cancel(item.id)]) {
      await assert.rejects(action, err => err.code === 'E_HTTP');
    }
    assert.deepEqual(writes, [], '旧端在报错前收到写请求即会产生副作用');
    assert.equal(reads.length, 3);
    assert.ok(reads.every(url => url.endsWith('/api/task-runs?view=1&limit=1')));
    await assert.rejects(remote.list(), err => err.code === 'E_HTTP');
  }
});

await test('只读探测须严格验证列表结构及每条任务，服务降级后不复用之前的成功结论', async () => {
  const input = { roomId, key: 'preflight', title: '在支持任务视图的服务上执行' };
  const item = { id: 'tr_known', key: input.key, roomId, title: input.title, phase: 'active', state: '',
    reason: '', createdAt: 1, updatedAt: 2 };
  let current = { tasks: [] };
  let writes = 0;
  const remote = createOrbisClient({ fetchImpl: async (url, init) => {
    if (init.method === 'POST') writes++;
    const struct = init.method === 'GET' ? current : { taskRunId: item.id, view: item };
    return { ok: true, text: async () => JSON.stringify(struct) };
  } }).tasks;
  assert.deepEqual(await remote.submit(input), item, '空目录的新版服务应接受首个任务');
  current = { tasks: [item] };
  assert.deepEqual(await remote.submit(input), item);
  for (const malformed of [
    null, {}, { tasks: [], scope: 'all' }, { tasks: [], nextCursor: null },
    { tasks: 'invalid' }, { tasks: [{}] }, { tasks: [item, item] }, { tasks: [{ ...item, result: {} }] },
    { tasks: [{ ...item, phase: 'invalid' }] },
  ]) {
    current = malformed;
    await assert.rejects(remote.submit(input), err => err.code === 'E_HTTP');
    await assert.rejects(remote.cancel(item.id), err => err.code === 'E_HTTP');
  }
  assert.equal(writes, 2);
});

await test('新版列表和条目允许追加字段，客户端只返回约定字段，写前探测仍能识别新版', async () => {
  const item = { id: 'tr_future', key: 'future', roomId, title: '预约任务',
    phase: 'active', state: '', reason: '', createdAt: 1, updatedAt: 2 };
  let writes = 0;
  const remote = createOrbisClient({ fetchImpl: async (url, init) => {
    if (init.method === 'POST') writes++;
    const data = init.method === 'GET'
      ? { tasks: [{ ...item, statusLabel: '新增说明' }], total: 1, extra: { custom: true } }
      : { taskRunId: item.id, view: { ...item, trace: '附加信息' } };
    return { ok: true, text: async () => JSON.stringify(data) };
  } }).tasks;
  assert.deepEqual(await remote.list(), [item]);
  assert.deepEqual(await remote.submit({ key: item.key, title: item.title, roomId }), item);
  assert.equal(writes, 1);
});

clearTimeout(deadline);
host.dispose();
runner.disposeAll();
server.closeAllConnections();
server.close();
stopModel();
store.dispose();
console.log('任务 HTTP 与远程 SDK：' + (count - failed) + '/' + count + ' 通过');
process.exit(failed ? 1 : 0);
