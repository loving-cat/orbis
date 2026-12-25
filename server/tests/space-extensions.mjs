/** S9：两个空间装同一个扩展，用同一个动作键。停用、强杀以后各发一次，扩展也碰不到别处的数据。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after } from 'node:test';

import { addModel, addSpace, client, dataDir, root, serve, until, waitState } from './fixtures/space-lab.mjs';

// 发布平台：收下以后先不回话，像断在半路。按账号分开记，查得到收没收到。
const posts = [];
let silent = true;
const platform = http.createServer(async (req, res) => {
  const [account, key] = [req.headers.authorization, path.posix.basename(req.url)];
  if (req.method === 'POST') {
    let raw = '';
    for await (const part of req) raw += part;
    posts.push({ account, key, ...JSON.parse(raw) });
    if (silent) return;
  }
  const post = posts.find((item) => item.account === account && item.key === key);
  res.writeHead(post ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: post ? 'done' : 'not_done', key, ...post }));
});
await new Promise((resolve) => platform.listen(0, '127.0.0.1', resolve));
after(() => { platform.close(); platform.closeAllConnections(); });

let server = await serve();
let me = client(server);
const model = await addModel(me);
const [dev, ops] = await Promise.all([addSpace(me, '开发', model.slug), addSpace(me, '运营', model.slug, { commands: true })]);
const manage = (method, space, route, body) => me.admin(method, '/api/extensions' + route, body, { purpose: 'mcp', at: space.at });
const library = path.resolve(import.meta.dirname, '../examples/extensions/asset-library');
const actionsOf = async (space) => (await me.call('GET', space.at + '/api/extensions/asset-library/actions')).body.actions;

test('同一个动作键，一个空间停用、一个跟着主服务被强杀，恢复后各发一次', async () => {
  for (const [title, space] of Object.entries({ 开发海报: dev, 运营海报: ops })) {
    const folder = path.join(space.dir, 'workspace', 'assets');
    fs.mkdirSync(folder);
    assert.equal((await manage('POST', space, '/install', { source: library })).status, 200);
    const settings = { folder, token: 'token-' + space.id, platform: `http://127.0.0.1:${platform.address().port}` };
    assert.equal((await manage('PATCH', space, '/asset-library', { botIds: ['chief'], settings })).status, 200);
    const enabled = await manage('POST', space, '/asset-library/enable', {});
    assert.equal(enabled.body.extension?.status, 'running', enabled.text);
    await me.act(space.at, 'dm_chief', [
      ['ext__asset-library__add', { id: 'spring', title, category: '春季' }], ['ext__asset-library__share', { id: 'spring', key: 'same-key' }],
    ]);
  }
  for (const space of [dev, ops]) {
    const [item, ...rest] = await actionsOf(space);
    assert.deepEqual([item.status, rest.length], ['pending', 0], '各看各的，没有对方那条');
    assert.equal((await manage('POST', space, `/asset-library/actions/${item.id}/decide`, { decision: 'approve' })).status, 200);
  }
  await until(() => posts.length === 2, '平台两边都收到了');
  assert.equal((await me.admin('POST', `/api/spaces/${dev.id}/stop`)).status, 200);
  await waitState(me, dev.id, 'stopped');
  await server.kill();
  silent = false;
  server = await serve();
  me = client(server);
  await me.admin('POST', `/api/spaces/${dev.id}/start`);
  for (const space of [dev, ops]) {
    await waitState(me, space.id, 'running');
    // 扩展刚恢复时会切换一次，那一下读不到就再等等
    await until(async () => (await actionsOf(space))?.[0]?.status === 'done', '核对以后算发成功');
  }
  assert.deepEqual(posts.map(({ account, key, text }) => [account, key, text]).sort(),
    [[dev, '开发海报'], [ops, '运营海报']].map(([{ id }, text]) => ['Bearer token-' + id, 'same-key', text]).sort());
});

test('扩展的文件夹不能选到个人数据和别的空间', async () => {
  for (const folder of [root, dataDir, path.join(dataDir, 'spaces'), path.join(dev.dir, 'data'), path.join(ops.dir, 'workspace'), ops.dir]) {
    const res = await manage('PATCH', dev, '/asset-library', { settings: { folder } });
    assert.deepEqual([res.status, res.body.code], [403, 'E_PERMISSION'], folder);
  }
});

test('要启动程序的扩展：关着装不上；开的时候装的，关掉以后说明原因、不再启动，还能卸载', async () => {
  const source = path.join(root, 'risky');
  const mark = path.join(root, 'risky.txt');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify({
    protocol: 1, id: 'risky', name: '会起程序', version: '1.0.0', main: 'main.js', permissions: ['processes', 'files'], engines: { orbis: '>=2.1.0' },
    tools: { work: { title: '干活', effect: 'read' } },
  }));
  fs.writeFileSync(path.join(source, 'main.js'), `
    import fs from 'node:fs';
    import { defineExtension } from 'orbis-agent/extension';
    defineExtension({
      start() { fs.appendFileSync(${JSON.stringify(mark)}, 'x'); },
      tools: { work: { description: '测试', input: { type: 'object' }, run: () => 1 } },
    });`);
  const refused = await manage('POST', dev, '/install', { source });
  assert.equal(refused.status, 403, refused.text);
  assert.match(refused.body.error, /没有打开「允许运行命令」/);
  assert.equal((await manage('POST', ops, '/install', { source })).status, 200);
  assert.equal((await manage('POST', ops, '/risky/enable', {})).body.extension.status, 'running');
  const pidOf = async () => (await me.call('GET', ops.at + '/health')).body?.pid;
  const pid = await pidOf();
  const ran = fs.readFileSync(mark, 'utf8');
  assert.equal((await me.admin('PATCH', '/api/spaces/' + ops.id, { commands: false })).status, 200);
  await until(async () => ![undefined, pid].includes(await pidOf()), '关掉以后重新启动');
  await until(async () => (await actionsOf(ops))?.length === 1, '别的扩展照常');
  const { extension } = (await me.call('GET', ops.at + '/api/extensions/risky')).body;
  assert.notEqual(extension.status, 'running');
  assert.match(JSON.stringify(extension), /没有打开「允许运行命令」/);
  assert.equal((await manage('POST', ops, '/risky/enable', {})).status, 403);
  assert.equal(fs.readFileSync(mark, 'utf8'), ran, '没有再启动');
  assert.equal((await manage('POST', ops, '/risky/disable', {})).status, 200);
  assert.equal((await manage('DELETE', ops, '/risky')).status, 200);
});
