/**
 * 2B 的服务边界。隔离数据根和回环流式模型，保留真实受理、存储、调度、工具与评审。
 * 扩展、嵌入程序和设备的身份只从可信参数传入。HTTP 与 SDK 外层另有独立回归。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { workspace, origin, leads, reviews, answer, file, content, stopModel, holdModel, setClaimedFile } from './fixtures/task-service-model.mjs';

const { store } = await import('../src/store.js');
const { createModelGroupStore } = await import('../src/model-groups.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { createTaskHost } = await import('../src/bootstrap/task-host.js');
const { deleteAttachment, pathFor } = await import('../src/attachments.js');
const { buildLeadPrompt, buildMemberPrompt } = await import('../src/tasks/task-prompts.js');
const modelGroups = createModelGroupStore({ memory: true });
const reg = modelGroups.upsert({
  name: 'fake', baseUrl: origin + '/v1', apiKey: 'fixture', api: 'openai-completions', models: ['fixture'],
});
if (reg.error) throw Error(reg.error);
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
runner.memoryAutoDisabled = true;
await runner.init();
if (!runner.model) runner.model = runner.resolveModel(reg.group.slugFor('fixture'));

const roomId = store.ensureDm(store.mainBot().id).id;
const editor = store.createBot({ name: '小编', persona: '撰稿' });
const peer = store.createBot({ name: '评估', persona: '复核' });
const dm = store.ensureDm(editor.id).id;
const group = store.createGroup({ name: '运营部', botIds: [editor.id, peer.id], leadBotId: editor.id }).id;
const host = createTaskHost({ store, runner });
const api = host.tasks;
const sdk = { requesterId: 'sdk', source: { kind: 'sdk' } };
const client = { requesterId: 'd_phone', source: { kind: 'client' } };
const ext = { requesterId: 'ext_asset', source: { kind: 'extension', id: 'asset', name: '素材库' },
  rooms: [roomId, group], maxOpen: 3, maxRuns: 30 };
const other = { ...ext, requesterId: 'ext_demo', source: { kind: 'extension', id: 'demo', name: '演示' } };
const input = { key: 'wk_52', roomId, title: '归纳两条用户反馈', detail: '只看本周',
  deliverables: [file], acceptance: ['每条有例子', '只交付一份文件'] };
const task = id => store.taskRuns.read(id).taskRun;
const own = actor => store.taskRuns.listAll().taskRuns.filter(t => t.request.requesterId === actor.requesterId);
const reject = (fn, code) => assert.rejects(async () => fn(), { code });
const idle = async () => {
  await host.runtime.idle();
  await runner.drainChiefSummaries();
};
async function finish(actor, body) {
  const { id } = await api.submit(actor, body);
  await idle();
  const view = api.get(actor, id);
  assert.equal(view.state, 'completed', JSON.stringify(view));
  assert.equal(view.phase, 'done');
  assert.equal(view.result.summary, answer);
  return view;
}

let cases = 0;
let failures = 0;
async function test(name, fn) {
  cases++;
  const timer = setTimeout(() => { console.error('✗ 超时：' + name); process.exit(1); }, 30_000);
  try {
    await fn();
    console.log('✓ ' + name);
  } catch (err) {
    failures++;
    console.error('✗ ' + name, err.stack);
  } finally { clearTimeout(timer); }
}

await test('没有 source 的三阶段负责人提示和成员提示逐字节兼容', () => {
  // 固定样本来自 2B 开工前的真实构造器，覆盖主控私聊、部门群和成员子任务。
  const raw = {
    goal: { requirement: '归纳两条用户反馈', scope: '只看本周', deliverables: ['摘要.md'],
      verification: [{ id: 'v1', kind: 'expert', description: '每条有例子' }] },
    progress: { unmet: ['少一条例子'] }, owner: { roomKind: 'dm' }, flags: {},
  };
  const prompts = [
    ...['dm', 'group'].flatMap(roomKind => ['plan', 'verify', 'deliver'].map(phase =>
      buildLeadPrompt({ phase, taskRun: { ...raw, owner: { roomKind } } }))),
    buildMemberPrompt({ childTaskRun: raw, parentTaskRun: { goal: { requirement: '整理反馈' } } }),
  ];
  const digest = createHash('sha256').update(JSON.stringify(prompts)).digest('hex');
  assert.equal(digest, '4bf9be60be4f2ee23adfb5c93519ae0c434cd352c1d5c11a050c75c1570c3ddf');
});

await test('拒绝越界或错误类型，非法字段不能被静默截断后提交', async () => {
  const before = own(sdk).length;
  const invalid = [
    { key: undefined }, { key: '合法?' }, { key: '' }, { key: 'a.b' }, { key: 'A'.repeat(81) }, { key: 1 },
    { roomId: '' }, { title: 'line1\rline2' }, { title: ' ' }, { title: 'a\nb' }, { title: '字'.repeat(201) },
    { detail: '字'.repeat(2001) }, { detail: {} }, { deliverables: 'report' },
    { deliverables: ['字'.repeat(301)] }, { deliverables: Array(21).fill('a') },
    { acceptance: Array(2) }, { acceptance: ['字'.repeat(501)] }, { acceptance: Array(21).fill('a') },
    { acceptance: [{ kind: 'test', description: '伪造' }] },
  ];
  for (const patch of invalid) {
    await reject(() => api.submit(sdk, { ...input, ...patch }), 'E_INVALID');
  }
  assert.equal(own(sdk).length, before);
});

await test('扩展只看到授权会话，不能靠请求体增加可见范围或伪造用户身份', async () => {
  assert.deepEqual(api.rooms(ext).map(r => r.roomId).sort(), [group, roomId].sort());
  assert.ok(api.rooms(sdk).some(r => r.roomId === dm));
  await reject(() => api.submit(ext, { ...input, roomId: dm, rooms: [dm], requesterId: client.requesterId,
    source: client.source, maxOpen: 100, maxRuns: 999 }), 'E_ROOM');
  await reject(() => api.submit(sdk, { ...input, roomId: 'r_gone' }), 'E_ROOM');
  await reject(() => api.submit({ ...ext, requesterId: sdk.requesterId }, input), 'E_PERMISSION');
  await reject(() => api.submit({ ...client, requesterId: ext.requesterId }, input), 'E_PERMISSION');
  assert.equal(own(ext).length, 0);
});

await test('三个身份提交同一内容，目标和交付一致，来源独立且 SDK 才有存档路径', async () => {
  const prompts = [];
  const goals = [];
  const ids = new Set();
  for (const [actor, label] of [[ext, '扩展「素材库」'], [sdk, '嵌入程序'], [client, '客户端']]) {
    const start = leads.length;
    const reviewStart = reviews.length;
    const done = await finish(actor, { ...input, requesterId: 'fake', source: other.source, maxRuns: 1 });
    assert.equal(leads.length, start + 1);
    assert.equal(reviews.length, reviewStart + 1);
    const prompt = leads[start];
    const source = '来源：' + label + '，编号 ' + input.key;
    assert.ok(prompt.includes('任务目标：' + input.title + '\n' + source), prompt);
    for (const item of [input.detail, file, ...input.acceptance, '原样交给提交方']) assert.ok(prompt.includes(item), item);
    prompts.push(prompt.replace(source, '来源'));
    const run = task(done.id);
    assert.equal(run.request.requesterId, actor.requesterId);
    assert.equal(run.key, input.key);
    assert.equal(run.request.requestId, input.key);
    assert.deepEqual(run.source, actor.source);
    assert.equal(run.origin.roomId, roomId);
    assert.equal(run.goal.scope, input.detail);
    assert.deepEqual(run.goal.deliverables, [file]);
    assert.deepEqual(run.goal.verification.map(v => [v.kind, v.description]), input.acceptance.map(d => ['expert', d]));
    assert.equal(run.attempts.length, 1);
    if (actor === ext) assert.equal(run.budget.maxRuns, 30);
    goals.push(run.goal);
    ids.add(done.id);
    assert.equal(done.key, input.key);
    assert.equal(done.title, input.title);
    assert.equal(done.result.files.length, 1);
    const [f] = done.result.files;
    assert.equal(f.name, file);
    assert.equal(f.size, Buffer.byteLength(content));
    assert.equal(f.sha256, createHash('sha256').update(content).digest('hex'));
    assert.equal(fs.readFileSync(pathFor(f.id), 'utf8'), content);
    if (actor === sdk) assert.equal(f.path, pathFor(f.id));
    else assert.equal(Object.hasOwn(f, 'path'), false);
    const list = api.list(actor);
    assert.ok(list.some(v => v.id === done.id));
    assert.ok(list.every(v => !Object.hasOwn(v, 'result')));
  }
  assert.equal(ids.size, 3);
  assert.deepEqual(goals[0], goals[1]);
  assert.deepEqual(goals[1], goals[2]);
  assert.equal(prompts[0], prompts[1]);
  assert.equal(prompts[1], prompts[2]);
});

await test('20 个并发请求只落一份、执行一次；终态重放不唤醒，改任意字段报冲突', async () => {
  const start = leads.length;
  const body = { ...input, key: 'concurrent' };
  const replies = await Promise.all(Array.from({ length: 20 }, () => api.submit(ext, body)));
  const id = replies[0].id;
  assert.ok(replies.every(r => r.id === id));
  await idle();
  assert.equal(api.get(ext, id).state, 'completed');
  await reject(() => api.submit(ext, { ...body, key: 'concurrent!' }), 'E_INVALID');
  const replay = await api.submit(ext, body);
  assert.equal(replay.id, id);
  assert.equal(replay.state, 'completed');
  for (const patch of [{ title: '新标题' }, { detail: '只看上周' }, { deliverables: ['other.py'] },
    { acceptance: ['另一项'] }, { roomId: group }]) {
    await reject(() => api.submit(ext, { ...body, ...patch }), 'E_KEY_CONFLICT');
  }
  await idle();
  assert.equal(own(ext).filter(r => r.key === body.key).length, 1);
  assert.equal(task(id).attempts.length, 1);
  assert.equal(leads.length, start + 1);
});

await test('同一私聊周期任务只有 key 变化，后一条仍发完整提示', async () => {
  for (const key of ['edition_01', 'edition_02']) {
    const start = leads.length;
    await finish(sdk, { ...input, key });
    const prompt = leads[start];
    assert.ok(prompt.includes('编号 ' + key));
    for (const value of [input.title, input.detail, ...input.acceptance, file]) {
      assert.ok(prompt.includes(value), '遗漏 ' + value);
    }
  }
});

await test('非主控私聊交给当前 Bot，部门群交给既有负责人，不新建部门', async () => {
  const rooms = store.listRooms().length;
  for (const target of [dm, group]) {
    const done = await finish(sdk, { key: 'assign_' + target, roomId: target, title: '就地执行' });
    const run = task(done.id);
    assert.equal(run.owner.leadBotId, editor.id);
    assert.equal(run.attempts[0].botId, editor.id);
    assert.equal(run.goal.verification[0].description, '已按要求交付');
    assert.equal(done.roomId, target);
  }
  assert.equal(store.listRooms().length, rooms);
});

await test('交接落盘中断后重试原 key，恢复原任务且只执行一次', async () => {
  const body = { ...input, key: 'handoff' };
  const rename = fs.renameSync;
  let failedId;
  fs.renameSync = (from, to) => {
    if (!failedId && path.dirname(to) === store.taskRuns.dir && to.endsWith('.json')) {
      const next = JSON.parse(fs.readFileSync(from, 'utf8')).taskRun;
      if (next?.key === body.key && next.admission?.status === 'done') {
        failedId = next.id;
        throw Object.assign(new Error('模拟第一次交接写盘失败'), { code: 'EIO' });
      }
    }
    return rename(from, to);
  };
  try {
    await reject(() => api.submit(sdk, body), 'E_INTERNAL');
  } finally { fs.renameSync = rename; }
  assert.ok(failedId);
  assert.equal(task(failedId).attempts.length, 0);
  const done = await finish(sdk, body);
  assert.equal(done.id, failedId);
  assert.equal(task(failedId).admission.status, 'done');
  assert.equal(task(failedId).attempts.length, 1);
  assert.equal(own(sdk).filter(t => t.key === body.key).length, 1);
});

await test('监听仅报告本人任务的阶段变化，查询、取消与列表不得越权', async () => {
  const events = [];
  const unsubscribe = api.onChange(ext, event => events.push(event));
  let done;
  try {
    done = await finish(ext, { ...input, key: 'observed' });
    await finish(other, { ...input, key: 'also_observed' });
    await reject(() => api.get(other, done.id), 'E_NOT_FOUND');
    await reject(() => api.get(sdk, done.id), 'E_NOT_FOUND');
    const revoked = { ...ext, rooms: [group] };
    await reject(() => api.get(revoked, done.id), 'E_NOT_FOUND');
    await reject(() => api.cancel(revoked, done.id), 'E_NOT_FOUND');
    assert.ok(api.list(revoked).every(v => v.id !== done.id));
    await reject(() => api.cancel(other, done.id), 'E_NOT_FOUND');
    await reject(() => api.cancel(ext, done.id), 'E_STATE');
    assert.equal(api.get(client, done.id).state, 'completed');
    assert.ok(api.list(client).some(v => v.id === done.id));
    assert.ok(api.list(sdk).every(v => v.id !== done.id));
    assert.ok(api.list(other).every(v => v.id !== done.id));
    assert.deepEqual(events, [
      { id: done.id, key: done.key, phase: 'active', state: '' },
      { id: done.id, key: done.key, phase: 'done', state: 'completed' },
    ]);
  } finally { unsubscribe(); }
  await finish(ext, { ...input, key: 'after_unsubscribe' });
  assert.equal(events.length, 2);
  const id = done.result.files[0].id;
  assert.ok(deleteAttachment(id));
  const files = api.get(ext, done.id).result.files;
  assert.equal(files.length, 1);
  assert.equal(files[0].id, id);
  assert.equal(files[0].missing, true);
});

await test('只有带说明的文件名时也固定验收选中的文件，删除后保留身份和 missing', async () => {
  const name = 'weekly-proof.md';
  setClaimedFile('交付见附件：' + name + '，请查收。', () => {
    const folder = path.join(workspace, 'reports');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, name), 'this week');
    fs.writeFileSync(path.join(folder, 'notes.md'), 'scratch');
  });
  try {
    const done = await finish(ext, { ...input, key: 'deleted', deliverables: [name] });
    const settled = task(done.id).attempts[0].result;
    assert.equal(settled.artifacts.length, 2, '执行时有两份自动采集的文件');
    assert.ok(!settled.claimedFiles?.length, '带说明的名称不会补登记别名');
    assert.deepEqual(done.result.files.map(f => f.name), [name], '只返回通过验收的那份');
    const id = done.result.files[0].id;
    assert.ok(deleteAttachment(id));
    const files = api.get(ext, done.id).result.files;
    assert.equal(files.length, 1, '不能在删除后重算并漏掉交付');
    assert.equal(files[0].id, id);
    assert.equal(files[0].missing, true);
  } finally { setClaimedFile(); }
});

await test('撤回会话授权后已有监听不再发送任务事件，排队提交也不能绕过撤销', async () => {
  const caller = { ...ext, rooms: [roomId] };
  const observed = [];
  const off = api.onChange(caller, e => observed.push(e));
  try {
    const queued = api.submit(caller, { ...input, key: 'withdrawn_pending' });
    caller.rooms = [];
    await reject(() => queued, 'E_ROOM');
    await finish(ext, { ...input, key: 'withdrawn' });
    assert.deepEqual(observed, []);
  } finally { off(); }
});

await test('只拒绝读坏的任务，同 key 不能重复创建，修复后仍可查', async () => {
  const body = { ...input, key: 'io_error' };
  const done = await finish(sdk, body);
  const target = path.join(store.taskRuns.dir, done.id + '.json');
  const bytes = fs.readFileSync(target);
  try {
    assert.equal(api.list(sdk).find(t => t.id === done.id)?.phase, 'done');
    fs.writeFileSync(target, '{');
    assert.equal(api.list(sdk, { open: true }).find(t => t.id === done.id)?.phase, 'needs_user');
    await reject(() => api.get(sdk, done.id), 'E_INTERNAL');
    await reject(() => api.get(ext, done.id), 'E_NOT_FOUND');
    await reject(() => api.cancel(ext, done.id), 'E_NOT_FOUND');
    await reject(() => api.submit(sdk, body), 'E_INTERNAL');
  } finally { fs.writeFileSync(target, bytes); }
  assert.equal(api.get(sdk, done.id).state, 'completed');
  assert.equal(own(sdk).filter(t => t.key === body.key).length, 1);
});

await test('验收已通过但交付未落盘，重试和恢复都只补交付，不重跑模型', async () => {
  const body = { ...input, key: 'finish_only' };
  const done = await finish(sdk, body);
  const before = [leads.length, reviews.length];
  const target = path.join(store.taskRuns.dir, done.id + '.json');
  const stored = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(stored.taskRun.state, 'completed');
  assert.ok(stored.taskRun.delivery);
  delete stored.taskRun.delivery;
  for (const trigger of ['重复提交', '启动恢复']) {
    fs.writeFileSync(target, JSON.stringify(stored));
    assert.equal(api.get(sdk, done.id).phase, 'active');
    if (trigger === '重复提交') {
      const duplicate = await api.submit(sdk, body);
      assert.equal(duplicate.id, done.id);
    } else {
      await host.recover();
    }
    await idle();
    assert.ok(task(done.id).delivery, trigger + '没有写回交付');
    assert.equal(task(done.id).attempts.length, 1);
    assert.deepEqual([leads.length, reviews.length], before, trigger + '重新调用了模型');
    const result = api.get(sdk, done.id);
    assert.equal(result.phase, 'done');
    assert.deepEqual(result.result, done.result);
  }
});

await test('并发提交五个 key 只受理三个，伪造配额无效，重复和取消保持幂等', async () => {
  const release = holdModel();
  const jobs = Array.from({ length: 5 }, (_, i) => ({
    ...input, key: 'limit_' + i, requesterId: 'sdk', maxOpen: 100, maxRuns: 500,
  }));
  try {
    const outcomes = await Promise.allSettled(jobs.map(body => api.submit(ext, body)));
    const refused = outcomes.filter(o => o.status === 'rejected');
    assert.deepEqual(refused.map(o => o.reason.code), ['E_LIMIT', 'E_LIMIT']);
    const open = api.list(ext, { open: true });
    assert.equal(open.length, 3);
    assert.ok(open.every(v => v.phase === 'active' && !v.state && v.key.startsWith('limit_')));
    assert.ok(open.every(v => task(v.id).budget.maxRuns === 30));
    assert.ok(open[0].createdAt >= open[1].createdAt && open[1].createdAt >= open[2].createdAt);
    const pending = open[0];
    const body = jobs.find(j => j.key === pending.key);
    const same = await api.submit(ext, body);
    assert.equal(same.id, pending.id, '查重在配额之前');
    await reject(() => api.submit(ext, { ...body, title: '冲突' }), 'E_KEY_CONFLICT');
    const reason = '本周停止运营';
    const first = await api.cancel(ext, pending.id, reason);
    const second = await api.cancel(ext, pending.id, '不覆盖原有原因');
    assert.equal(first.state, 'cancelled');
    assert.equal(first.reason, reason);
    assert.deepEqual(second, first);
    assert.equal(api.list(ext, { open: true }).length, 2);
    for (const v of open.slice(1)) await api.cancel(ext, v.id, reason);
    assert.equal(api.list(ext, { open: true }).length, 0);
  } finally {
    release();
    await idle();
  }
});

await test('扩展根预算取用户显式上限与扩展上限的较小值', async () => {
  const old = store.groupLimits().maxRuns;
  const actor = { ...other, maxRuns: 30 };
  const next = store.updateGroupLimits({ maxRuns: 4 });
  try {
    assert.ok(next.maxRuns < actor.maxRuns);
    const done = await finish(actor, { ...input, key: 'budget_min' });
    assert.equal(task(done.id).budget.maxRuns, next.maxRuns);
  } finally { store.updateGroupLimits({ maxRuns: old }); }
});

await test('扩展本次额度用尽进入 needs_user，取消后不再自动重跑', async () => {
  const actor = { ...other, maxRuns: 1 };
  setClaimedFile('missing-proof.py');
  try {
    const out = await api.submit(actor, { ...input, key: 'budget' });
    await idle();
    assert.equal(task(out.id).attempts.length, 1);
    assert.equal(task(out.id).state, 'paused_budget');
    const paused = api.get(actor, out.id);
    assert.equal(paused.phase, 'needs_user');
    assert.ok(paused.reason);
    await api.cancel(actor, out.id);
    assert.equal(api.get(actor, out.id).state, 'cancelled');
  } finally { setClaimedFile(); }
});


await test('根任务按创建时间倒序，最多五十条，子任务和无来源的同名身份不进入扩展列表', async () => {
  const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
  const actor = { ...ext, requesterId: 'ext_list', source: { kind: 'extension', id: 'list', name: '清单' } };
  const { requesterId, source } = actor;
  const fresh = async (n, fields = {}, parent = false) => {
    const id = 'tr_list_' + n;
    const requestId = 'list_' + n;
    const built = createTaskRun({ id, requesterId, requestId, at: Date.now() + n * 1000,
      origin: { roomId }, owner: { leadBotId: store.mainBot().id, departmentId: roomId },
      goal: { requirement: '历史任务 ' + n, verification: [{ kind: 'expert', description: '有摘要' }] },
      ...(parent ? { parentTaskId: 'tr_list_50', rootTaskId: 'tr_list_50' } : {}) });
    assert.ok(built.ok, built.text);
    const created = await store.taskRuns.acceptRequest({ requesterId, requestId, fingerprint: 'fixture_' + n,
      build: () => ({ ...built.taskRun, key: requestId, source, ...fields }) });
    assert.ok(created.ok, created.text);
    return id;
  };
  for (let n = 0; n <= 50; n++) await fresh(n);
  await fresh(51, {}, true);
  const anonymous = await fresh(52, { source: null });
  await reject(() => api.get(actor, anonymous), 'E_NOT_FOUND');
  assert.equal(api.get(client, anonymous).id, anonymous);
  const items = api.list(actor);
  assert.equal(items.length, 50);
  assert.deepEqual(items.map(x => x.key), Array.from({ length: 50 }, (_, i) => 'list_' + (50 - i)));
  assert.deepEqual(api.list(actor, { limit: 2 }), items.slice(0, 2));
});

await test('无凭证的升级前损坏文件不占用扩展额度，原件保留且同号重试只执行一次', async () => {
  const target = path.join(store.taskRuns.dir, 'tr_unowned_legacy.json');
  fs.writeFileSync(target, '{', { flag: 'wx' });
  try {
    const body = { ...input, key: 'after_upgrade' };
    const run = await finish(ext, body);
    assert.equal((await api.submit(ext, body)).id, run.id);
    assert.equal(task(run.id).attempts.length, 1);
    assert.equal(fs.readFileSync(target, 'utf8'), '{');
  } finally { fs.unlinkSync(target); }
});

await test('独立评审关闭时拒绝创建私聊任务，说明不能自动验收的原因', async () => {
  host.dispose();
  process.env.ORBIS_CRITIC_REVIEW = 'off';
  const disabled = createTaskHost({ store, runner });
  const before = own(sdk).length;
  try {
    await assert.rejects(async () => disabled.tasks.submit(sdk, { ...input, key: 'critic_off' }),
      err => err.code === 'E_STATE' && /评审|复核/.test(err.message));
    assert.equal(own(sdk).length, before);
  } finally {
    disabled.dispose();
    delete process.env.ORBIS_CRITIC_REVIEW;
  }
});
runner.disposeAll();
stopModel();
console.log('任务统一服务端到端 ' + (cases - failures) + '/' + cases + ' 通过');
process.exit(failures ? 1 : 0);
