/** 扩展回连只走独立本机端口。恶意请求不能改变调用者或越过交付范围。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createExtensionApi } from '../src/extensions/api.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ext-api-'));
const file = path.join(root, 'file');
fs.writeFileSync(file, 'copy');
const hash = createHash('sha256').update('copy').digest('hex');
const calls = [];
let enabled = true, writable = true;
const config = id => ({
  id, enabled, manifest: { name: id + ' demo', permissions: id === 'alpha' ? ['tasks'] : [], actions: { post: {} } },
  rooms: ['room'], exchangeDir: path.join(root, id), maxOpen: 2,
});
for (const id of ['alpha', 'beta']) fs.mkdirSync(config(id).exchangeDir);
const status = [];
const api = createExtensionApi({
  resolve: config, canWrite: () => writable, access: { describe: () => ({ path: file, sha256: hash }) },
  tasks: {
    rooms: who => [{ roomId: who.rooms[0] }],
    submit: (who, input) => { calls.push({ who, input }); return { id: 'tr_A' }; },
    get: (who, id) => {
      if (id !== 'tr_A') throw Object.assign(Error('unknown'), { code: 'E_NOT_FOUND', status: 404 });
      return { id, roomId: 'room', result: { summary: 'ok', files: [{ id: 'att_a', name: '../result.txt', size: 4, sha256: hash }] } };
    },
  },
  ledger: id => ({
    async submit(body, context) { return { id, context, allowed: context.canWrite?.() }; },
    async list() { return [{ id }]; },
  }),
  lookupCall: (id, ref) => id === 'alpha' && ref === 'known' ? { roomId: 'room', taskRunId: 'tr_A', effect: 'outbound' } : null,
  onStatus: (id, info) => status.push({ id, info }),
});
await api.start();
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const a = api.issue('alpha'), b = api.issue('beta');
const send = (credentials, route, data, headers = {}, method = data ? 'POST' : 'GET') => new Promise((resolve, reject) => {
  const req = http.request(credentials.url + route, { method, headers: {
    authorization: 'Bearer ' + credentials.token, 'content-type': 'application/json', ...headers,
  } }, res => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', chunk => { body += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
  });
  req.on('error', reject);
  req.end(data && JSON.stringify(data));
});
await test('只在 IPv4 回环监听，拒绝网页来源、错误令牌、权限和大请求', async () => {
  assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/ext\/v1$/);
  assert.equal((await send({ ...a, token: 'other' }, '/rooms')).status, 401);
  assert.equal((await send(a, '/rooms', null, { origin: 'https://invalid.test' })).status, 403);
  assert.equal((await send(b, '/rooms')).status, 403);
  assert.deepEqual((await send(a, '/rooms')).body.rooms, [{ roomId: 'room' }]);
  assert.equal((await send(a, '/tasks', { title: 'a'.repeat(1048576) })).status, 413);
  assert.equal((await send(a, '/tasks', { requesterId: 'sdk', source: {}, maxOpen: 100 })).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].who.requesterId, 'ext_alpha');
  assert.equal(calls[0].who.maxOpen, 2);
});
await test('交付只复制到本扩展的本任务目录，原件改写、路径穿越与目录链接不能泄漏', async () => {
  const dest = path.join(config('alpha').exchangeDir, 'tasks', 'tr_A');
  const out = await send(a, '/tasks/tr_A');
  assert.equal(out.status, 200);
  const target = out.body.result.files[0].path;
  assert.equal(path.dirname(target), dest);
  assert.equal(fs.readFileSync(target, 'utf8'), 'copy');
  assert.notEqual(target, file);
  fs.writeFileSync(file, 'fake');
  assert.equal((await send(a, '/tasks/tr_A')).body.result.files[0].missing, true);
  fs.writeFileSync(file, 'copy');
  fs.renameSync(dest, dest + '-old');
  fs.symlinkSync(root, dest, 'junction');
  assert.equal((await send(a, '/tasks/tr_A')).status, 403);
});
await test('动作关联依赖本次调用身份，扩展无批准接口，后台提交不可冒充其他扩展', async () => {
  const headers = { 'x-orbis-call': 'known' };
  assert.equal((await send(b, '/actions', { type: 'post' }, headers)).status, 403);
  const ok = await send(a, '/actions', { type: 'post', roomId: 'other' }, headers);
  assert.equal(ok.body.context.roomId, 'room');
  assert.equal(ok.body.allowed, true, '异步提交前必须能复核令牌与原调用身份');
  assert.deepEqual((await send(a, '/actions')).body.actions, [{ id: 'alpha' }]);
  assert.equal((await send(a, '/actions', { type: 'missing' })).status, 403);
  assert.equal((await send(a, '/actions/one/approve', {})).status, 404);
  assert.equal((await send(b, '/actions', { type: 'post', taskId: 'tr_A' })).status, 403);
  assert.equal((await send(a, '/status', { state: 'broken' }, {}, 'PUT')).status, 400);
  assert.equal((await send(a, '/status', { state: 'attention', message: '缺素材' }, {}, 'PUT')).status, 200);
  assert.equal(status[0].info.message, '缺素材');
});
await test('扩展启动完成前可以查询，但不能提交或取消，启动失败不会留下副作用', async () => {
  const count = calls.length;
  writable = false;
  try {
    assert.equal((await send(a, '/rooms')).status, 200);
    for (const path of ['/tasks', '/actions', '/tasks/tr_A/cancel', '/actions/action/cancel']) {
      assert.equal((await send(a, path, { type: 'post' })).status, 409);
    }
    assert.equal(calls.length, count);
  } finally { writable = true; }
});

await test('每次启动轮换令牌，旧句柄的迟到撤销不影响新令牌', async () => {
  const queuedCaller = calls[0].who;
  assert.deepEqual(queuedCaller.rooms, ['room']);
  const next = api.issue('alpha');
  assert.deepEqual(queuedCaller.rooms, [], '排队请求必须重新校验令牌和会话授权');
  a.revoke();
  assert.notEqual(next.token, a.token);
  assert.equal((await send(a, '/rooms')).status, 401);
  assert.equal((await send(next, '/rooms')).status, 200);
  enabled = false;
  assert.equal((await send(next, '/rooms')).status, 401);
  next.revoke();
});
await api.close();
