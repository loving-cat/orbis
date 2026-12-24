/** 空间启停和登记持久性：故障注入仅触碰本次隔离服务自己的目录。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { addModel, addSpace, client, dataDir, serve, stateOf, until, waitState } from './fixtures/space-lab.mjs';

const server = await serve();
const owner = client(server);
const model = await addModel(owner);
const control = (id, action) => owner.admin('POST', '/api/spaces/' + id + '/' + action);
const make = (opId) => owner.admin('POST', '/api/spaces', { name: opId, defaultModel: model.slug, opId });
const file = (which = '') => path.join(dataDir, 'spaces', 'registry' + which + '.json');
const rows = (which) => JSON.parse(fs.readFileSync(file(which), 'utf8')).spaces;
const data = (id) => path.join(dataDir, 'spaces', id, 'data');
const startup = (id) => until(async () => {
  const r = await stateOf(owner, id);
  return ['running', 'problem', 'failed'].includes(r.state) && r;
}, '启动或明确报错');

function block(which) {
  const marker = file(which) + '.tmp-' + server.child.pid;
  fs.mkdirSync(marker);
  return () => fs.rmdirSync(marker);
}

const healthy = await addSpace(owner, '健康对照', model.slug);

test('R3 首次就绪前登记写失败，不能继续提供可写空间，恢复后可重试', async () => {
  const created = await make('init-write-fail');
  const id = created.body.space.id;
  const release = block('');
  try {
    const item = await startup(id);
    assert.notEqual(item.state, 'running', '持久化前不能对外开放');
    assert.ok(item.reason);
    assert.equal((await owner.call('GET', '/s/' + id + '/api/state')).status, 503);
    assert.equal(rows().find((r) => r.id === id).initialized, false);
    assert.equal((await owner.call('GET', healthy.at + '/api/state')).status, 200);
  } finally { release(); }
  assert.equal((await control(id, 'start')).status, 200);
  await waitState(owner, id, 'running');
  for (const copy of ['', '.backup']) assert.equal(rows(copy).find(r => r.id === id).initialized, true);
  assert.match(await owner.talk('/s/' + id, 'dm_chief', '登记重试'), /登记重试/);
  await control(id, 'stop');
  await waitState(owner, id, 'stopped');
  const here = data(id);
  fs.renameSync(here, here + '-moved');
  await control(id, 'start');
  await waitState(owner, id, 'problem');
  assert.equal(fs.existsSync(here), false);
});

test('R4 备份写失败后同一操作号可以重试，一份登记和一个实际进程', async () => {
  const release = block('.backup');
  try {
    assert.equal((await make('create-repeat')).status, 503);
    assert.ok(!rows().some(r => r.op.id === 'create-repeat'));
  } finally { release(); }
  const retry = await make('create-repeat');
  assert.equal(retry.status, 200);
  const id = retry.body.space.id;
  await waitState(owner, id, 'running');
  assert.equal((await make('create-repeat')).body.space.id, id);
  assert.equal(rows().filter(r => r.op.id === 'create-repeat').length, 1);
  assert.deepEqual(rows(), rows('.backup'));
  const busy = block('.backup');
  try {
    assert.equal((await control(id, 'stop')).status, 503);
    assert.equal(rows().find(r => r.id === id).enabled, true);
    assert.equal((await owner.call('GET', '/s/' + id + '/api/state')).status, 200);
    assert.deepEqual(rows(), rows('.backup'));
  } finally { busy(); }
  assert.equal((await control(id, 'stop')).status, 200);
  await waitState(owner, id, 'stopped');
  assert.equal(rows().find(r => r.id === id).enabled, false);
  assert.deepEqual(rows(), rows('.backup'));
});

test('R4 空间改开关，未提交不换进程，重试成功后一定重载', async () => {
  const toggle = () => owner.admin('PATCH', '/api/spaces/' + healthy.id, { commands: true });
  const pid = async () => (await owner.call('GET', healthy.at + '/health')).body.pid;
  const previous = await pid();
  const release = block('.backup');
  try {
    assert.equal((await toggle()).status, 503);
    assert.equal((await stateOf(owner, healthy.id)).commands, false);
    assert.equal(await pid(), previous);
  } finally { release(); }
  assert.equal((await toggle()).status, 200);
  await until(async () => { const next = await pid(); return next && next !== previous; }, '新的进程');
  assert.deepEqual(rows(), rows('.backup'));
  assert.equal((await stateOf(owner, healthy.id)).commands, true);
});

test('恢复一个原本停用的空间不改变用户的停用选择', async () => {
  const { id, at } = await addSpace(owner, '备份空间', model.slug);
  await control(id, 'stop');
  await waitState(owner, id, 'stopped');
  const target = path.join(data(id), 'state.json');
  fs.writeFileSync(target, '{"invalid":');
  const restored = await control(id, 'restore');
  assert.equal(restored.status, 200);
  assert.ok(JSON.parse(fs.readFileSync(target, 'utf8')).bots);
  assert.equal(rows().find((r) => r.id === id).enabled, false);
  assert.equal((await stateOf(owner, id)).state, 'stopped');
  assert.equal((await owner.call('GET', at + '/api/state')).status, 503);
});

test('恢复与实际执行互斥，不能在运行中改写状态文件', async () => {
  const item = await addSpace(owner, '恢复互斥', model.slug);
  const target = path.join(data(item.id), 'state.json');
  const current = fs.readFileSync(target);
  const restore = await control(item.id, 'restore');
  assert.equal(restore.status, 409);
  assert.equal(restore.body.code, 'SPACE_BUSY');
  assert.ok(fs.readFileSync(target).equals(current));
  assert.equal((await stateOf(owner, item.id)).state, 'running');
});

test('回收进程树后仍未退出，不允许标记停用或启动第二代', async () => {
  const { createSpaceManager } = await import('../src/spaces/manager.js');
  const { createSpaceRegistry } = await import('../src/spaces/registry.js');
  const registry = createSpaceRegistry({
    dataDir: path.join(dataDir, 'stop-fixture'), workspace: path.join(dataDir, 'personal'), hasModel: () => true,
  });
  const { id } = registry.create({ name: '收尾', opId: 'stop-retry', defaultModel: 'fixture/one' });
  let launches = 0;
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, connected: true, send() {} });
  const manager = createSpaceManager({
    registry, runner: { config: {}, modelGroups: { list: () => [] }, bus: new EventEmitter(),
      store: { state: { rooms: {} }, pendingConfirmationIds: () => [] } },
    forkProcess() { launches++; return child; },
    stopMs: 5, kill: async () => {},
  });
  try {
    await manager.start(id);
    assert.equal(launches, 1);
    await manager.stop(id);
    assert.equal(manager.list()[1].state, 'failed');
    assert.equal(manager.target(id).status, 503);
    await manager.start(id);
    assert.equal(launches, 1, '旧进程没有确认退出时不能另起进程');
  } finally {
    child.exitCode = 0;
    child.emit('exit', 0);
    await manager.close();
  }
});
