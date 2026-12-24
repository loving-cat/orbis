/** 真实 HTTP 服务、用户凭据、任务和 MCP 子进程。模型和发布端仅在本机提供固定响应。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { answer, holdModel, origin, realFetch, stopModel, workspace } from './fixtures/task-service-model.mjs';

const source = path.resolve(import.meta.dirname, '../examples/extensions/asset-library');
const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-assets-')));
const { store } = await import('../src/store.js');
const { createTaskHost } = await import('../src/bootstrap/task-host.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { createModelGroupStore } = await import('../src/model-groups.js');
const { createExtensionRuntime } = await import('../src/extensions/runtime.js');
const { createHttpServer } = await import('../src/http.js');
const { issueLocalToken } = await import('../src/local-token.js');
const modelGroups = createModelGroupStore({ memory: true });
modelGroups.seedBuiltin({ id: 'mg_local', name: '测试', baseUrl: origin + '/v1', api: 'openai-completions',
  apiKey: 'fixture', models: ['fixture'] });
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
runner.memoryAutoDisabled = true;
await runner.init();
const taskHost = createTaskHost({ store, runner });
const host = createExtensionRuntime({ store, runner, taskHost, currentProxy: async () => '' });
runner.extensions = host;
const server = createHttpServer({ runner });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const address = 'http://127.0.0.1:' + server.address().port;
assert.equal(path.resolve(store.dataDir), path.resolve(process.env.ORBIS_HOME));
const local = issueLocalToken(store.dataDir), phone = store.addDevice('测试手机').token;
const extension = '/api/extensions/asset-library';
const bot = store.mainBot(), room = store.ensureDm(bot.id);
const token = randomUUID();
const id = 'spring', title = '新品海报', category = '春季';
const image = path.join(folder, 'cover.png');

async function request(method, route, body, identity = local, expected = 200) {
  const headers = { authorization: 'Bearer ' + identity, 'x-orbis-client': 'test', 'content-type': 'application/json',
    'x-orbis-channel': identity === phone ? 'device' : 'local' };
  if (method !== 'GET' && route !== '/api/local-nonce') {
    const auth = await request('POST', '/api/local-nonce', { purpose: 'mcp' }, identity);
    headers['x-orbis-nonce'] = auth.nonce;
  }
  const response = await realFetch(address + route, {
    method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20_000), redirect: 'error',
  });
  const result = await response.json();
  assert.ok(!JSON.stringify(result).includes(token));
  assert.equal(response.status, expected, method + ' ' + route + ' ' + (result.error ?? ''));
  return result;
}

async function use(name, args, expectedError = false) {
  const bound = host.bind({ roomId: room.id, botId: bot.id, isChief: true });
  const tool = bound.tools.find(t => t.name === 'ext__asset-library__' + name);
  assert.ok(tool, '工具未下发 ' + name);
  const result = await tool.execute(randomUUID(), args);
  const raw = result.content[0].text;
  assert.ok(!raw.includes(token));
  assert.equal(Boolean(result.isError), expectedError, raw);
  return expectedError ? raw : JSON.parse(raw);
}

async function until(read) {
  const end = Date.now() + 12_000;
  for (;;) {
    const result = await read();
    if (result) return result;
    assert.ok(Date.now() < end, '超时 ' + read);
    await wait(40);
  }
}

const platforms = [];
await test('安装素材库、分配、检索图片并通过任务引擎请 Bot 写文案，完成后存回素材', async () => {
  await host.start();
  const installed = await request('POST', '/api/extensions/install', { source, enabled: true });
  assert.equal(installed.extension.enabled, false);
  assert.equal(installed.extension.manifest.name, '素材库');
  assert.equal(installed.extension.manifest.settings.token.secret, true);
  const { startPlatform } = await import('../examples/extensions/asset-library/mock-platform.mjs');
  platforms.push(await startPlatform({ port: 0 }), await startPlatform({ port: 0, drop: true }));
  await request('PATCH', extension, { botIds: [bot.id], rooms: [room.id],
    settings: { folder, platform: platforms[0].origin, token } });
  const enabled = await request('POST', extension + '/enable', {});
  assert.equal(enabled.extension.status, 'running');
  assert.ok(enabled.extension.toolTokens > 0);
  store.updatePolicy({ dangerous: 'allow' });
  store.setDesktopSettings({ allowLocalApproval: false });
  fs.writeFileSync(image, 'approved artwork');
  await use('add', { id: '../escape', title, category }, true);
  await use('add', { id, title, category, file: '../cover.png' }, true);
  await use('add', { id, title, category, file: 'cover.png' });
  await use('add', { id, title: '拒绝覆盖', category }, true);
  assert.deepEqual(await use('search', { category: '冬季' }), []);
  assert.deepEqual(await use('search', { keyword: '不存在' }), []);
  const [hit] = await use('search', { keyword: '海报', category });
  assert.equal(hit.title, title);
  assert.equal(path.dirname(hit.image), path.join(fs.realpathSync.native(workspace), '_extensions', 'asset-library'));
  assert.equal(fs.readFileSync(hit.image, 'utf8'), 'approved artwork');
  assert.equal((await use('search', { keyword: '海报' }))[0].image, hit.image, '重复搜索不应无限积累副本');
  const task = await use('request-copy', { id, roomId: room.id });
  await taskHost.runtime.idle();
  const run = store.taskRuns.read(task.id).taskRun;
  assert.equal(run.state, 'completed');
  assert.equal(run.request.requesterId, 'ext_asset-library');
  await until(async () => (await use('search', { keyword: title }))[0]?.copy === answer);
});

try {
  for (const drop of [false, true]) {
    await test(drop ? '模拟平台收下后断开，按相同 key 核对且只收到一次' : '配对手机批准后才发布台账中的附件副本', async () => {
      const platform = platforms[Number(drop)];
      if (drop) await request('PATCH', extension, { settings: { platform: platform.origin } });
      const key = drop ? 'spring-again' : 'spring-first';
      const target = '示例平台 / 官方号';
      fs.writeFileSync(image, 'approved artwork');
      const pending = await use('share', { id, key, target });
      assert.equal(pending.status, 'pending');
      assert.equal((await use('share', { id, key, target })).id, pending.id);
      const route = extension + '/actions/' + pending.id;
      const item = await request('GET', route, null, phone);
      assert.equal(item.preview, answer);
      assert.equal(item.target, target);
      assert.equal(item.files.length, 1);
      fs.writeFileSync(image, 'different artwork after submission');
      await request('POST', route + '/decide', { decision: 'approve' }, local, 403);
      assert.equal(platform.posts.size, 0);
      await request('POST', route + '/decide', { decision: 'approve' }, phone);
      const done = await until(async () => {
        const state = await request('GET', route, null, phone);
        return state.status === 'done' && state;
      });
      assert.equal(done.attempts, 1);
      assert.equal(platform.posts.size, 1);
      assert.equal(platform.submissions, 1);
      assert.equal(platform.checks, Number(drop));
      const saved = platform.posts.get(key);
      assert.equal(saved.text, answer);
      assert.equal(saved.image, Buffer.from('approved artwork').toString('base64'));
      assert.equal(done.url, platform.origin + '/posts/' + key);
      const [hit] = await use('search', { category });
      assert.equal(hit.shareStatus, 'done');
      const replay = await realFetch(done.url, { method: 'POST', body: JSON.stringify(saved) });
      assert.ok(replay.ok);
      assert.equal(platform.posts.size, 1);
    });
  }
  await test('一个素材的图片没了或记录坏了，只影响它自己，照样能查到并说明原因', async () => {
    const lost = path.join(folder, 'lost.png'), broken = path.join(folder, 'orbis-asset-broken.json');
    fs.writeFileSync(lost, 'temporary');
    await use('add', { id: 'lost', title: '丢图海报', category: '夏季', file: 'lost.png' });
    fs.rmSync(lost);
    fs.writeFileSync(broken, '{');
    try {
      const hits = await use('search', { keyword: '海报' });
      assert.equal(hits.find(x => x.id === id).copy, answer);
      const missing = hits.find(x => x.id === 'lost');
      assert.equal(missing.image, '');
      assert.match(missing.error, /图片/);
      assert.match(hits.find(x => x.id === 'broken').error, /损坏/);
    } finally { fs.rmSync(broken); }
  });

  await test('没写完时再请不重复派，取消或写完后再请是新的一次，新文案会存回', async () => {
    const user = { requesterId: 'review', source: { kind: 'client' } };
    const other = store.createGroup({ name: '文案组', botIds: [bot.id], leadBotId: bot.id });
    await request('PATCH', extension, { rooms: [room.id, other.id] });
    const read = async () => (await use('search', { keyword: title }))[0].copy;
    const file = path.join(folder, 'orbis-asset-' + id + '.json');
    const edited = { ...JSON.parse(fs.readFileSync(file, 'utf8')), copy: '用户改过的文案' };
    fs.writeFileSync(file, JSON.stringify(edited));
    const release = holdModel();
    let first;
    try {
      first = await use('request-copy', { id, roomId: room.id });
      assert.equal((await use('request-copy', { id, roomId: room.id })).id, first.id);
      assert.equal((await use('request-copy', { id, roomId: other.id })).id, first.id, '换会话也不重复派');
      await taskHost.tasks.cancel(user, first.id);
    } finally { release(); }
    await taskHost.runtime.idle();
    await request('POST', extension + '/disable', {});
    await request('POST', extension + '/enable', {});
    assert.equal(await read(), '用户改过的文案', '重启补读不能盖掉用户改过的文案');
    const second = await use('request-copy', { id, roomId: other.id });
    assert.notEqual(second.id, first.id);
    await taskHost.runtime.idle();
    await until(async () => await read() === answer);
    fs.writeFileSync(file, JSON.stringify(edited));
    await request('POST', extension + '/disable', {});
    await request('POST', extension + '/enable', {});
    assert.equal(await read(), '用户改过的文案', '已经存过的文案不再重复写入');
    const third = await use('request-copy', { id, roomId: other.id });
    assert.notEqual(third.id, second.id);
    await taskHost.runtime.idle();
    await until(async () => await read() === answer);
  });

  await test('CLI 预演派稿和分享，真实素材、任务及已发布的关联都不变', async () => {
    const file = path.join(folder, 'orbis-asset-' + id + '.json');
    const saved = fs.readFileSync(file, 'utf8');
    const cfg = path.join(workspace, 'preview.json');
    fs.writeFileSync(cfg, JSON.stringify({ folder }));
    const cli = path.resolve(import.meta.dirname, '../src/index.js');
    const previews = [['request-copy', { id, roomId: 'demo' }], ['share', { id, key: 'preview' }]];
    for (const [tool, args] of previews) {
      const run = spawnSync(process.execPath, [cli, 'ext', 'call', source, tool, JSON.stringify(args), '--settings', cfg],
        { cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 25_000 });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /未派给 Bot|未执行/);
    }
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
    for (const key of ['taskId', 'actionId', 'copyKey']) assert.ok(!Object.hasOwn(JSON.parse(saved), key));
    const [hit] = await use('search', { category });
    assert.equal(hit.shareStatus, 'done');
    assert.equal(hit.copy, answer);
  });

  await test('平台相同编号已有不同内容，明确冲突按失败结案，不把旧帖子当成功', async () => {
    const conflict = platforms[0];
    const key = 'used-before';
    const previous = { text: '其他人的稿件', target: '另一个号', image: '' };
    const response = await realFetch(conflict.origin + '/posts/' + key,
      { method: 'POST', body: JSON.stringify(previous) });
    assert.ok(response.ok);
    const before = conflict.submissions, checked = conflict.checks;
    await request('PATCH', extension, { settings: { platform: conflict.origin } });
    const pending = await use('share', { id, key });
    const route = extension + '/actions/' + pending.id;
    await request('POST', route + '/decide', { decision: 'approve' }, phone);
    const final = await until(async () => {
      const state = await request('GET', route, null, phone);
      return (['failed', 'done'].includes(state.status) || state.checks > 0) && state;
    });
    assert.equal(final.status, 'failed');
    assert.match(final.message, /编号.*冲突/);
    assert.equal(conflict.submissions - before, 1);
    assert.equal(conflict.checks, checked);
    assert.deepEqual(conflict.posts.get(key), previous);
  });

  await test('平台只回编号但返回业务错误，不能认成已发布或再次发出', async () => {
    const key = 'uncertain';
    let posted = 0, queries = 0;
    const bad = http.createServer((req, res) => {
      req.resume();
      if (req.method === 'POST') posted++;
      else queries++;
      res.end(JSON.stringify({ key, error: '未知业务状态' }));
    });
    await new Promise(resolve => bad.listen(0, '127.0.0.1', resolve));
    try {
      await request('PATCH', extension, { settings: { platform: 'http://127.0.0.1:' + bad.address().port } });
      const pending = await use('share', { id, key });
      const route = extension + '/actions/' + pending.id;
      await request('POST', route + '/decide', { decision: 'approve' }, phone);
      const final = await until(async () => {
        const state = await request('GET', route, null, phone);
        return (state.status === 'done' || state.checks > 0) && state;
      });
      assert.equal(final.status, 'unknown');
      assert.equal(posted, 1);
      assert.equal(queries, 1);
    } finally {
      bad.closeAllConnections();
      await new Promise(resolve => bad.close(resolve));
    }
  });
  await test('POST、GET 的成功回执必须与用户确认的目标、文字和图片逐项相符', async () => {
    let sent, field, posts = 0, queries = 0;
    const wrong = http.createServer(async (req, res) => {
      if (req.method === 'POST') {
        posts++;
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        sent = JSON.parse(Buffer.concat(chunks).toString());
      } else queries++;
      res.end(JSON.stringify({ ...sent, key: req.url.split('/').at(-1), status: 'done', [field]: '不同内容' }));
    });
    await new Promise(resolve => wrong.listen(0, '127.0.0.1', resolve));
    try {
      await request('PATCH', extension, { settings: { platform: 'http://127.0.0.1:' + wrong.address().port } });
      for (field of ['target', 'text', 'image']) {
        const pending = await use('share', { id, key: 'mismatch-' + field });
        const route = extension + '/actions/' + pending.id;
        await request('POST', route + '/decide', { decision: 'approve' }, phone);
        const result = await until(async () => {
          const state = await request('GET', route, null, phone);
          return (state.status === 'done' || state.checks > 0) && state;
        });
        assert.equal(result.status, 'unknown', field);
      }
      assert.equal(posts, 3);
      assert.equal(queries, 3);
    } finally {
      wrong.closeAllConnections();
      await new Promise(resolve => wrong.close(resolve));
    }
  });
  await test('同版重新加载保留排期，HTTP 确认只允许用户刚刚看到的权限', async () => {
    const stage = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-reload-')));
    try {
      const route = '/api/extensions/install';
      const manifest = { protocol: 1, name: '重载验证', id: 'reload', version: '1.0.0', main: 'main.mjs',
        tools: { read: { title: '读取', effect: 'read' } }, actions: { share: { title: '分享' } } };
      const write = (value, fields = {}) => {
        fs.writeFileSync(path.join(stage, 'orbis-extension.json'), JSON.stringify({ ...manifest, ...fields }));
        fs.writeFileSync(path.join(stage, 'main.mjs'),
          "import {defineExtension} from 'orbis-agent/extension'; defineExtension({" +
          "tools:{read:{run:()=>" + JSON.stringify(value) + "}}, actions:{share:{execute:()=>({status:'done'})}}});");
      };
      write('first');
      const installed = await request('POST', route, { source: stage, enabled: true });
      assert.equal(installed.extension.enabled, false);
      const read = async () => {
        const handle = host.bind({ roomId: room.id, botId: bot.id, isChief: true });
        const tool = handle.tools.find(t => t.name === 'ext__reload__read');
        return (await tool.execute(randomUUID(), {})).content[0].text;
      };
      const saved = await request('PATCH', '/api/extensions/reload', { enabled: true, botIds: [bot.id] });
      assert.equal(await read(), 'first');
      const planned = await host.ledger('reload').submitAsync({ type: 'share', key: 'keep',
        runAt: Date.now() + 3600000, payload: {}, summary: '待发', target: '本地' });
      await request('POST', '/api/extensions/reload/actions/' + planned.id + '/decide', { decision: 'approve' }, phone);
      const body = { source: saved.extension.source.path, expect: 'reload' };
      write('second');
      await request('POST', route, body);
      assert.equal(await read(), 'second');
      assert.equal(host.ledger('reload').get(planned.id).status, 'approved');
      const wrong = await request('POST', route, { ...body, expect: 'asset-library' }, local, 400);
      assert.match(wrong.error, /reload/);
      write('third', { permissions: ['workspace'] });
      const before = await request('POST', route, { ...body, confirm: true }, local, 403);
      assert.equal(before.code, 'E_CONFIRM');
      assert.deepEqual(before.manifest.permissions, ['workspace']);
      write('fourth', { permissions: ['tasks'] });
      const after = await request('POST', route, { ...body, confirm: before.fingerprint }, local, 403);
      assert.notEqual(before.fingerprint, after.fingerprint);
      assert.equal(await read(), 'second');
      const final = await request('POST', route, { ...body, confirm: after.fingerprint });
      assert.deepEqual(final.extension.manifest.permissions, ['tasks']);
      assert.equal(await read(), 'fourth');
      await until(() => host.ledger('reload').get(planned.id).status === 'pending');
    } finally {
      fs.rmSync(stage, { recursive: true, force: true, maxRetries: 4 });
    }
  });
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await Promise.all(platforms.map(p => p.close()));
  await host.close();
  taskHost.dispose();
  runner.disposeAll();
  store.dispose();
  stopModel();
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 4 });
}
