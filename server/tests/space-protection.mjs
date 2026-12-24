/** 创建时只从个人空间带入三项保护偏好，后续各自独立。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { addModel, client, modelCalls, serve, waitState } from './fixtures/space-lab.mjs';

const server = await serve();
const owner = client(server);
const model = await addModel(owner);
const strict = { privacyMasking: true, privacyPersonal: true, allowLocalApproval: false };
const open = { privacyMasking: false, privacyPersonal: false, allowLocalApproval: true };
const prefs = '/api/desktop-settings';
const save = async (at, body) => assert.equal((await owner.admin('PATCH', prefs, body, { at })).status, 200);
const read = async (at) => {
  const { settings } = (await owner.call('GET', at + prefs)).body;
  return Object.fromEntries(Object.keys(strict).map((key) => [key, settings[key]]));
};

test('首启、重试建单和再次启用：只在创建时继承，不从客户端请求体或其他空间取值', async () => {
  await save('', strict);
  const body = { name: '客户服务', defaultModel: model.slug, opId: 'pref-seed-001', protection: open };
  const made = await owner.admin('POST', '/api/spaces', body);
  assert.equal(made.status, 200);
  const { id } = made.body.space, at = '/s/' + id;
  await save('', open);
  await waitState(owner, id, 'running');
  assert.deepEqual(await read(at), strict);
  assert.deepEqual(await read(''), open);
  await owner.talk(at, 'dm_chief', '请确认邮箱 example42@example.org');
  assert.equal(modelCalls.at(-1).raw.includes('example42@example.org'), false);
  const edited = { ...strict, privacyPersonal: false };
  await save(at, edited);
  await owner.admin('POST', '/api/spaces/' + id + '/stop');
  await waitState(owner, id, 'stopped');
  const repeat = await owner.admin('POST', '/api/spaces', body);
  assert.equal(repeat.body.space.id, id);
  assert.equal(repeat.body.space.state, 'stopped');
  await owner.admin('POST', '/api/spaces/' + id + '/start');
  await waitState(owner, id, 'running');
  assert.deepEqual(await read(at), edited);
  const second = await owner.admin('POST', '/api/spaces', { ...body, name: '另一空间', opId: 'pref-seed-002' });
  const next = second.body.space.id;
  await waitState(owner, next, 'running');
  assert.deepEqual(await read('/s/' + next), open);
  assert.deepEqual(await read(at), edited);
});
