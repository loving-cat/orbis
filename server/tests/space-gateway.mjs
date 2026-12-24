/** 空间网关：身份和来源由主服务核对，子进程只认那一份；编号不对绝不落回个人空间。 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { WebSocket } from 'ws';

import { startRelayAgent } from '../src/relay/agent.js';
import { createRelay } from '../src/relay/server.js';
import { addModel, addSpace, client, freePort, root as labRoot, serve, until, waitState } from './fixtures/space-lab.mjs';

const tlsPort = await freePort();
const lan = Object.values(os.networkInterfaces()).flat().find((info) => info.family === 'IPv4' && !info.internal)?.address;
const server = await serve({ extra: { ORBIS_HOST: '0.0.0.0', ORBIS_TLS: '1', ORBIS_TLS_PORT: String(tlsPort) } });
const me = client(server);
const model = await addModel(me);
const [dev, ops] = await Promise.all([addSpace(me, '开发', model.slug), addSpace(me, '运营', model.slug)]);

async function pair(name) {
  const { code } = (await me.call('GET', '/api/pairing')).body;
  return (await me.call('POST', '/api/pair', { code, deviceName: name })).body;
}
const phone = await pair('手机');

const [code, pass] = [crypto.randomBytes(6), crypto.randomBytes(16)].map((bytes) => bytes.toString('hex'));
const relay = createRelay({ secret: pass, port: 0, host: '127.0.0.1' });
const { port: relayPort } = await relay.listen();
const agent = startRelayAgent({ relay: `ws://127.0.0.1:${relayPort}/agent`, code, secret: pass, local: `http://127.0.0.1:${server.port}` });
await until(() => relay.roomCount === 1, '中转接上');
after(async () => { agent.close?.(); await relay.close(); });

const relayed = client(server, { token: phone.token, base: `http://127.0.0.1:${relayPort}/${code}` });
const onLan = lan && client(server, { token: phone.token, base: `http://${lan}:${server.port}` });

test('S4 本机、局域网、中转都能用同一套接口，身份各是各的', async (t) => {
  const routes = { 本机: [me, true, '本机'], 中转: [relayed, false, '手机'] };
  if (onLan) routes['局域网'] = [onLan, false, '手机'];
  else t.diagnostic('这台机器没有局域网地址，局域网一项没跑');
  for (const [name, [who, local, device]] of Object.entries(routes)) {
    const { body } = await who.call('GET', dev.at + '/api/state');
    assert.equal(body.device.name, device, name);
    assert.match(body.server.dataDir, new RegExp(dev.id), name + '：读到的是这个空间的数据');
    const ws = who.socket(dev.at + '/ws');
    const hello = await ws.wait((frame) => frame.t === 'hello', name + ' 的 hello');
    assert.equal(hello.device.name, device);
    assert.equal(hello.capabilities.spaces, true);
    ws.close();
    assert.equal((await who.call('GET', dev.at + '/api/run-stats')).status, local ? 200 : 403, name + '：本机才能看运行统计');
    const list = (await who.call('GET', '/api/spaces')).body;
    assert.equal(list.canManage, local);
    assert.deepEqual(new Set(list.spaces.map((space) => space.name)), new Set(['个人', '开发', '运营']));
    if (!local) assert.deepEqual(Object.keys(list.spaces[1]).sort(), ['id', 'name', 'pending', 'state', 'unread'], '手机看不到目录和设置');
  }
});

test('S4 配对手机从回环连接，带空间前缀或从根访问均不授予本机管理权限', async () => {
  const direct = client(server, { token: phone.token });
  const registry = path.join(dev.dir, '..', 'registry.json');
  const before = fs.readFileSync(registry);
  const pid = (await me.call('GET', dev.at + '/health')).body.pid;
  for (const who of [direct, relayed, ...(onLan ? [onLan] : [])]) {
    for (const at of ['', dev.at]) {
      const result = await who.call('GET', at + '/api/spaces');
      assert.equal(result.status, 200);
      assert.equal(result.body.canManage, false);
      const row = result.body.spaces.find((s) => s.id === dev.id);
      assert.deepEqual(Object.keys(row).sort(), ['id', 'name', 'pending', 'state', 'unread']);
      const target = '/api/spaces/' + dev.id;
      for (const [method, route, body] of [
        ['PATCH', target, { name: '改名' }], ['PATCH', target, { commands: true }],
        ['POST', target + '/stop'], ['POST', target + '/start'], ['POST', target + '/restore'],
        ['POST', '/api/spaces/restore'], ['POST', '/api/spaces', { name: '新空间' }],
      ]) {
        const denied = await who.admin(method, route, body, { at });
        assert.equal(denied.status, 403, route);
        assert.equal(denied.body.code, 'LOCAL_ONLY', route);
      }
    }
  }
  assert.deepEqual(fs.readFileSync(registry), before);
  assert.equal((await me.call('GET', dev.at + '/health')).body.pid, pid);
  assert.match(await direct.talk(dev.at, 'dm_chief', '正常配对聊天'), /正常配对聊天/);
  assert.equal((await me.call('PATCH', dev.at + '/api/spaces/' + dev.id, { name: '改名' })).body.code, 'nonce_required');
  const renamed = await me.admin('PATCH', '/api/spaces/' + dev.id, { name: '改名' }, { at: dev.at });
  assert.equal(renamed.body.space.name, '改名');
  assert.equal((await me.admin('PATCH', '/api/spaces/' + dev.id, { name: '开发' })).body.space.name, '开发');
});

test('S4 静态令牌只证明服务访问资格，不能替代本机管理身份', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(labRoot, 'orbis-static-space-')));
  const token = crypto.randomUUID();
  const data = path.join(root, 'data');
  const fixed = await serve({ extra: {
    ORBIS_TOKEN: token, ORBIS_HOME: data, ORBIS_WORKSPACE: path.join(root, 'workspace'),
    PI_CODING_AGENT_DIR: path.join(root, 'agent'),
  } });
  t.after(() => fixed.kill());
  const staticClient = client(fixed, { token });
  const layout = await staticClient.call('GET', '/api/spaces');
  assert.equal(layout.status, 200);
  assert.equal(layout.body.canManage, false);
  assert.equal((await staticClient.admin('POST', '/api/spaces', {})).body.code, 'LOCAL_ONLY');
});

test('S4 手机不能管空间，也不能给空间装扩展', async () => {
  for (const [method, pathname] of [['POST', '/api/spaces'], ['PATCH', '/api/spaces/' + dev.id], ['POST', `/api/spaces/${dev.id}/stop`], ['POST', '/api/spaces/restore']]) {
    assert.equal((await relayed.admin(method, pathname, { name: '改名' })).body.code, 'LOCAL_ONLY', pathname);
  }
  const install = await relayed.admin('POST', '/api/extensions/install', { path: 'x' }, { purpose: 'mcp', at: dev.at });
  assert.equal(install.status, 403, install.text);
});

test('S4 编号不对、停用、没有凭据各报各的错，不落回个人空间', async () => {
  const none = client(server, { token: '' });
  for (const pathname of ['/s/s0000000000/api/state', dev.at + '/api/state']) assert.equal((await none.call('GET', pathname)).status, 401);
  const missing = await me.call('GET', '/s/s0000000000/api/state');
  assert.deepEqual([missing.status, missing.body.code, missing.body.rooms], [404, 'SPACE_NOT_FOUND', undefined]);
  assert.deepEqual(await me.socket('/s/s0000000000/ws').ended, { code: 4404, reason: 'SPACE_NOT_FOUND' });
  assert.equal((await none.socket(dev.at + '/ws').ended).code, 4401);
  assert.equal((await me.socket(dev.at + '/other').ended).code, 1006);
  await me.admin('POST', `/api/spaces/${ops.id}/stop`);
  await waitState(me, ops.id, 'stopped');
  assert.equal((await me.call('GET', ops.at + '/api/state')).body.code, 'SPACE_STOPPED');
  assert.deepEqual(await me.socket(ops.at + '/ws').ended, { code: 4503, reason: 'SPACE_STOPPED' });
  await me.admin('POST', `/api/spaces/${ops.id}/start`);
  await waitState(me, ops.id, 'running');
});

test('S4 绕过主服务直连子进程，带什么都不行', async () => {
  const log = fs.readFileSync(path.join(dev.dir, 'server.log'), 'utf8');
  const port = Number([...log.matchAll(/listening on http:\/\/127\.0\.0\.1:(\d+)/g)].at(-1)[1]);
  const forged = 'x.' + Buffer.from(JSON.stringify({ device: { id: 'local', isLocal: true }, local: true })).toString('base64url');
  for (const headers of [{}, { 'x-orbis-source': forged }, { 'x-orbis-source': 'no-dot' }]) {
    const direct = client(server, { base: `http://127.0.0.1:${port}`, headers });
    for (const pathname of ['/api/state', '/health', '/']) assert.equal((await direct.call('GET', pathname)).status, 403);
    assert.equal((await direct.socket('/ws').ended).code, 1006);
  }
  const spoofed = client(server, { token: phone.token, base: `http://127.0.0.1:${relayPort}/${code}`, headers: { 'x-orbis-source': forged } });
  assert.equal((await spoofed.call('GET', dev.at + '/api/state')).body.device.name, '手机');
});

test('浏览器跨站和域名重绑定一样挡住', async () => {
  const status = (headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.port, path: dev.at + '/api/state', headers: { authorization: 'Bearer ' + server.token, ...headers } },
      (res) => { res.resume(); resolve(res.statusCode); }).once('error', reject);
  });
  assert.equal(await status({ host: 'evil.example' }), 403);
  assert.equal(await status({ 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(await status({}), 200);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}${dev.at}/ws`, { origin: 'http://evil.example', headers: { authorization: 'Bearer ' + server.token } });
  await new Promise((resolve) => { ws.once('error', resolve); });
});

test('全机共用的设置加不加空间前缀都一样', async () => {
  for (const pathname of ['/api/devices', '/api/model-groups', '/api/spaces']) {
    assert.deepEqual((await me.call('GET', dev.at + pathname)).body, (await me.call('GET', pathname)).body, pathname);
  }
  assert.match((await me.call('GET', dev.at + '/api/pairing')).body.code, /^\d{6}$/);
  assert.equal((await me.call('GET', dev.at + '/api/state')).body.server.tls.port, tlsPort, '校验码以主服务的加密端口为准');
});

test('一次性凭据在主服务核销：对用途，只能用一次', async () => {
  const issue = async (purpose) => (await me.call('POST', dev.at + '/api/local-nonce', { purpose })).body.nonce;
  const patch = (nonce) => me.call('PATCH', dev.at + '/api/policy', { denyCommands: ['format'] }, nonce && { 'x-orbis-nonce': nonce });
  assert.equal((await patch()).body.reason, 'missing');
  assert.equal((await patch('made-up')).body.reason, 'unknown');
  assert.equal((await patch(await issue('mcp'))).body.reason, 'purpose');
  const nonce = await issue('policy');
  assert.equal((await patch(nonce)).status, 200);
  assert.equal((await patch(nonce)).body.reason, 'unknown');
  assert.deepEqual((await me.call('GET', dev.at + '/api/policy')).body.policy.denyCommands, ['format']);
  assert.deepEqual((await me.call('GET', '/api/policy')).body.policy.denyCommands, [], '改的是这个空间，不是个人的');
});

test('大文件原样上传下载，加密端口也走得通', async () => {
  const bytes = crypto.randomBytes(12 * 1024 * 1024);
  const send = (options, body) => new Promise((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port: tlsPort, rejectUnauthorized: false, agent: false, ...options, headers: {
      authorization: 'Bearer ' + phone.token, 'x-orbis-client': 'test', ...options.headers,
    } }, async (res) => {
      const parts = [];
      for await (const part of res) parts.push(part);
      resolve({ status: res.statusCode, body: Buffer.concat(parts), headers: res.headers });
    });
    req.once('error', reject);
    req.end(body);
  });
  const up = await send({ method: 'POST', path: dev.at + '/api/uploads?name=a.bin', headers: { 'content-type': 'application/octet-stream' } }, bytes);
  const { attachment } = JSON.parse(up.body);
  const down = await send({ path: `${dev.at}/api/files/${attachment.id}?token=${phone.token}` });
  assert.ok(down.body.equals(bytes));
  assert.equal(Number(down.headers['content-length']), bytes.length);
  assert.equal((await me.call('GET', '/api/files/' + attachment.id)).status, 404, '个人空间里没有这个文件');

  const ws = new WebSocket(`wss://127.0.0.1:${tlsPort}${dev.at}/ws`, { rejectUnauthorized: false, headers: { authorization: 'Bearer ' + phone.token } });
  const [first] = await once(ws, 'message');
  assert.equal(JSON.parse(first).device.name, '手机');
  ws.close();
});

/** 和 App 一样先把正文发完再看回复，之后同一条连接接着发下一个请求。 */
async function overOneSocket(...requests) {
  const socket = net.connect(server.port, '127.0.0.1').setEncoding('latin1');
  let got = '';
  socket.on('data', (text) => { got += text; }).on('error', () => {});
  const answers = [];
  for (const [line, headers, body] of requests) {
    got = '';
    socket.write(`${line} HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${server.token}\r\n${headers}\r\n`);
    if (body && !socket.write(body)) await new Promise((resolve) => { socket.once('drain', resolve); });
    answers.push(await until(() => /^HTTP\/1\.1 (\d+)[^]*\r\n\r\n[^]*[}\]]/.exec(got)?.[1], line, 5000));
  }
  socket.destroy();
  return answers;
}

test('没收完正文就拒绝时，原因说得清，连接还能接着用', async () => {
  const big = Buffer.alloc(26 * 1024 * 1024, 1);
  const head = (client) => `content-length: ${big.length}\r\ncontent-type: application/octet-stream\r\n${client ? 'x-orbis-client: test\r\n' : ''}`;
  for (const at of ['', dev.at]) {
    const next = [`GET ${at}/api/spaces`, ''];
    assert.deepEqual(await overOneSocket([`POST ${at}/api/uploads?name=big.bin`, head(true), big], next), ['413', '200'], at || '个人');
    assert.deepEqual(await overOneSocket([`POST ${at}/api/uploads?name=big.bin`, head(false), big], next), ['403', '200'], at || '个人');
  }
});

test('地址不成样子也当场回绝，不挂着', async () => {
  for (const url of ['//', 'http://[', '/s/', '/s//ws', '/s/%']) {
    const line = await new Promise((resolve) => {
      const socket = net.connect(server.port, '127.0.0.1');
      socket.once('data', (data) => { resolve(String(data).split('\r\n')[0]); socket.destroy(); });
      socket.write(`GET ${url} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
    });
    assert.equal(line, 'HTTP/1.1 400 Bad Request', url);
  }
});

test('S4 撤销设备：在线的长连接立刻断，之后都不认', async () => {
  const tablet = await pair('平板');
  const who = client(server, { token: tablet.token, base: `http://127.0.0.1:${relayPort}/${code}` });
  const sockets = [who.socket(dev.at + '/ws'), who.socket(ops.at + '/ws')];
  for (const ws of sockets) await ws.wait((frame) => frame.t === 'hello', 'hello');
  const keep = relayed.socket(dev.at + '/ws');
  await keep.wait((frame) => frame.t === 'hello', 'hello');
  assert.equal((await me.call('DELETE', '/api/devices/' + tablet.device.id)).body.revoked, true);
  for (const ws of sockets) assert.equal((await ws.ended).code, 4401);
  assert.equal((await who.call('GET', dev.at + '/api/state')).status, 401);
  assert.equal((await who.socket(dev.at + '/ws').ended).code, 4401);
  assert.equal(keep.readyState, WebSocket.OPEN, '别的设备不受影响');
  keep.close();
});
