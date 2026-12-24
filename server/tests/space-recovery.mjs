/** 强杀和数据损坏之后的恢复：不重复建，不建空白空间，坏一个只停一个。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { addModel, addSpace, client, dataDir, serve, sleep, stateOf, waitState } from './fixtures/space-lab.mjs';

const registryFile = path.join(dataDir, 'spaces', 'registry.json');
const stateFile = (space) => path.join(space.dir, 'data', 'state.json');

let server = await serve();
let me = client(server);
const model = await addModel(me);
const [dev, ops] = await Promise.all([addSpace(me, '开发', model.slug), addSpace(me, '运营', model.slug)]);

async function restart(during = () => {}) {
  await server.kill();
  await during();
  server = await serve();
  me = client(server);
}

test('S2 同一操作号重发，随机时刻强杀，只有一个空间一个主控', async () => {
  const known = new Set((await me.call('GET', '/api/spaces')).body.spaces.map((space) => space.id));
  for (const [round, delay] of [0, 150, 700].entries()) {
    const body = { opId: 'kill-round-' + round, name: '强杀' + round, defaultModel: model.slug };
    const [one, two] = await Promise.all([me.admin('POST', '/api/spaces', body), me.admin('POST', '/api/spaces', body)]);
    assert.equal(one.body.space.id, two.body.space.id);
    await sleep(delay);
    await restart();
    const again = await me.admin('POST', '/api/spaces', body);
    assert.equal(again.body.space.id, one.body.space.id);
    await waitState(me, again.body.space.id, 'running');
    const rows = (await me.call('GET', '/api/spaces')).body.spaces.filter((space) => !known.has(space.id));
    assert.equal(rows.length, round + 1);
    const { bots } = (await me.call('GET', `/s/${again.body.space.id}/api/state`)).body;
    assert.equal(bots.filter((bot) => bot.role === 'main').length, 1);
    await me.admin('POST', `/api/spaces/${again.body.space.id}/stop`);
    await waitState(me, again.body.space.id, 'stopped');
  }
});

test('S5 一个空间的数据坏了，只停它，用备份恢复后自己接着跑', async () => {
  await me.admin('POST', `/api/spaces/${ops.id}/stop`);
  await waitState(me, ops.id, 'stopped');
  fs.writeFileSync(stateFile(ops), '{"version":2,');
  await me.admin('POST', `/api/spaces/${ops.id}/start`);
  await waitState(me, ops.id, 'problem');
  const row = await stateOf(me, ops.id);
  assert.match(row.reason, /坏了/);
  assert.ok(row.backupAt, '有可用的备份');
  assert.equal((await me.call('GET', ops.at + '/api/state')).body.code, 'SPACE_PROBLEM');
  assert.equal((await stateOf(me, dev.id)).state, 'running');
  assert.equal(fs.readFileSync(stateFile(ops), 'utf8'), '{"version":2,', '坏文件没有被盖掉');
  assert.equal((await me.admin('POST', `/api/spaces/${ops.id}/restore`)).status, 200);
  await waitState(me, ops.id, 'running');
});

test('S5 整个数据目录不见了，不建空白空间；放回来就好', async () => {
  await me.admin('POST', `/api/spaces/${ops.id}/stop`);
  await waitState(me, ops.id, 'stopped');
  const data = path.join(ops.dir, 'data');
  fs.renameSync(data, data + '-moved');
  await me.admin('POST', `/api/spaces/${ops.id}/start`);
  await waitState(me, ops.id, 'problem');
  assert.match((await stateOf(me, ops.id)).reason, /放回原处/);
  assert.equal(fs.existsSync(data), false, '没有建出空白数据');
  fs.renameSync(data + '-moved', data);
  await me.admin('POST', `/api/spaces/${ops.id}/start`);
  await waitState(me, ops.id, 'running');
});

test('S5 登记表坏了：个人照常，空间全停，恢复后停用的仍停用', async () => {
  await me.admin('POST', `/api/spaces/${ops.id}/stop`);
  await waitState(me, ops.id, 'stopped');
  await restart(() => fs.writeFileSync(registryFile, '{"version":1,"spaces":'));
  assert.equal((await me.call('GET', '/api/state')).status, 200);
  const broken = (await me.call('GET', '/api/spaces')).body;
  assert.deepEqual([broken.problem.code, broken.problem.canRestore, broken.spaces.length], ['damaged', true, 1]);
  assert.equal((await me.call('GET', dev.at + '/api/state')).body.code, 'SPACE_REGISTRY');
  assert.equal((await me.admin('POST', '/api/spaces', { opId: 'while-broken', name: '新的', defaultModel: model.slug })).body.code, 'SPACE_REGISTRY');
  assert.equal((await me.admin('POST', '/api/spaces/restore')).body.problem, null);
  await waitState(me, dev.id, 'running');
  assert.equal((await stateOf(me, ops.id)).state, 'stopped');
});
