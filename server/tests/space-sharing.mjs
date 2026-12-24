/** 几个空间共用的东西：模型设置改了马上生效、密钥不落到空间里、别的空间有事能知道。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { addModel, addSpace, client, dataDir, modelCalls, serve, stateOf, until } from './fixtures/space-lab.mjs';

const HOST_KEY = 'host-secret-key';
const server = await serve({ extra: { OPENAI_API_KEY: HOST_KEY } });
const me = client(server);
const model = await addModel(me, { apiKey: 'key-one' });
const [dev, ops] = await Promise.all([addSpace(me, '开发', model.slug), addSpace(me, '运营', model.slug)]);

const pidOf = async (space) => (await me.call('GET', space.at + '/health')).body.pid;
const groupsIn = async (space) => (await me.call('GET', space.at + '/api/state')).body.modelGroups;
const pids = [await pidOf(dev), await pidOf(ops)];

test('S11 换密钥、删模型组不用重启就生效', async () => {
  await me.talk(dev.at, 'dm_chief', '第一句');
  assert.equal(modelCalls.at(-1).key, 'Bearer key-one');
  const changed = await me.admin('PATCH', '/api/model-groups/' + model.id, { apiKey: 'key-two' });
  const masked = changed.body.group.keyMasked;
  for (const space of [dev, ops]) {
    await until(async () => (await groupsIn(space))[0].keyMasked === masked, '空间收到新的密钥');
    await me.talk(space.at, 'dm_chief', '换了密钥再说');
    assert.equal(modelCalls.at(-1).key, 'Bearer key-two');
  }
  const extra = await addModel(me, { name: '临时组', apiKey: 'key-three' });
  await until(async () => (await groupsIn(dev)).length === 2, '新加的组传到空间');
  assert.equal((await me.admin('DELETE', '/api/model-groups/' + extra.id, undefined)).status, 200);
  await until(async () => (await groupsIn(dev)).length === 1, '删掉的组从空间消失');
  assert.deepEqual([await pidOf(dev), await pidOf(ops)], pids, '没有重启');
});

test('S11 空间的磁盘上没有密钥，也不会用上电脑里别的账号', async () => {
  const secrets = ['key-one', 'key-two', 'key-three', HOST_KEY, server.token];
  for (const entry of fs.readdirSync(path.join(dataDir, 'spaces'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const text = fs.readFileSync(file, 'latin1');
    for (const secret of secrets) assert.equal(text.includes(secret), false, `${file} 里有密钥`);
    assert.notEqual(entry.name, 'model-groups.json');
  }
  const providers = async (at) => [...new Set((await me.call('GET', at + '/api/models')).body.models.map((item) => item.provider))];
  assert.ok((await providers('')).includes('openai'), '个人空间照旧能用电脑上的账号');
  assert.deepEqual(await providers(dev.at), [model.id], '空间只有设置里加的模型');
});

test('别的空间有新消息、有设备要配对，正在用的空间都能知道', async () => {
  const readAll = async () => assert.equal((await me.call('POST', dev.at + '/api/rooms/dm_chief/read', {})).status, 200);
  await readAll();
  await until(async () => (await stateOf(me, dev.id)).unread === 0, '先读完');
  const screens = [me.socket(ops.at + '/ws'), me.socket('/ws')];
  for (const ws of screens) await ws.wait((frame) => frame.t === 'hello', 'hello');
  const unread = (count) => (frame) => frame.t === 'spaces.changed' && frame.spaces.find((space) => space.id === dev.id).unread === count;
  await me.talk(dev.at, 'dm_chief', '开发这边有动静');
  for (const ws of screens) {
    const frame = await ws.wait(unread(1), '开发有一条未读');
    assert.equal(JSON.stringify(frame).includes('开发这边有动静'), false, '只有数字，不带正文');
    ws.frames.length = 0;
  }
  await readAll();
  for (const ws of screens) await ws.wait(unread(0), '读完清零');

  const asked = await fetch(`http://127.0.0.1:${server.port}/api/pair/request`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-orbis-client': 'test' }, body: JSON.stringify({ device: '新手机' }),
  });
  assert.equal(asked.status, 200, await asked.text());
  for (const ws of screens) {
    await ws.wait((item) => item.t === 'pair.request', '配对请求');
    ws.close();
  }
});
