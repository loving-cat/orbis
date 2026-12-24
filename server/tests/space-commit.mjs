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
