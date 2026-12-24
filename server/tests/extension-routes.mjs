/** 扩展管理 HTTP 边界。真设备认证、回环请求和一次性凭据，仅替换扩展及其动作台账。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ext-routes-')));
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  ORBIS_HOME: path.join(root, 'data'), ORBIS_WORKSPACE: path.join(root, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_PROBE: '0', ORBIS_TRUST_LOCAL: '1',
});
const fetchLocal = globalThis.fetch;
globalThis.fetch = () => { throw new Error('扩展路由测试不访问外网'); };
const { store } = await import('../src/store.js');
const { createHttpServer } = await import('../src/http.js');
const { issueLocalToken } = await import('../src/local-token.js');
const { actionId } = await import('../src/extensions/action-storage.js');
const { rejectAction } = await import('../src/extensions/action-contract.js');

const extension = { id: 'asset-library', name: '素材库', version: '1.0.0', enabled: true };
const action = {
  id: actionId(extension.id, 'item-1'), extensionId: extension.id, status: 'pending',
  type: 'share', payload: { title: '本周进展' }, files: [{ name: 'report.html', size: 12 }],
};
const archived = path.join(root, action.files[0].name);
const contents = '<h1>abc</h1>';
fs.writeFileSync(archived, contents);
const writes = [];
const decisions = [];
const ledger = {
  get(id) {
    if (id !== action.id) rejectAction('E_NOT_FOUND', '没有这条动作');
    return action;
  },
  async listAsync() { return [action]; },
  async pageAsync({ before, limit }) {
    const { payload, ...visible } = action;
    return { actions: before ? [] : [visible], hasMore: limit === 1 };
  },
  async decideAsync(id, decision, { channel } = {}) {
    decisions.push({ id, decision, channel });
    if (channel !== 'device' && decision !== 'deny') rejectAction('E_PERMISSION', '仅限手机确认');
    const status = { approve: 'approved', deny: 'denied', done: 'done', not_done: 'approved' }[decision];
    if (!status || id !== action.id) rejectAction('E_INVALID', '请检查动作决定');
    writes.push('decide');
    return { ...action, status };
  },
  async fileAsync(id, index) {
    if (id !== action.id || index !== 0) rejectAction('E_NOT_FOUND', '没有这个附件');
    return archived;
  },
};
const waiting = [{ id: action.id, extensionId: extension.id, status: 'pending', summary: '本周进展' }];
const registry = {
  list: () => [extension],
  waiting: async () => waiting,
  get: id => id === extension.id ? extension : null,
  ledger: id => id === extension.id ? ledger : null,
  async install(source, options) { writes.push(['install', source, options]); return extension; },
  async configure(id, patch) { writes.push(['configure', id, patch]); return extension; },
  async enable(id) { writes.push(['enable', id]); return extension; },
  async disable(id) { writes.push(['disable', id]); extension.enabled = false; return { ...extension }; },
  async uninstall(id) { writes.push(['uninstall', id]); return { id, ok: true }; },
};

// 只对本次临时目录签发本机 token，永不访问桌面端正在使用的数据目录。
assert.equal(path.resolve(store.dataDir), path.resolve(process.env.ORBIS_HOME));
const local = issueLocalToken(store.dataDir);
const phone = store.addDevice('模拟手机').token;
const fixed = randomUUID();
const runner = { store, extensions: registry, config: { ...store.config, staticToken: fixed, trustLocal: true } };
const server = createHttpServer({ runner });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const base = '/api/extensions';
const item = base + '/' + extension.id;
const actions = item + '/actions';
const detail = actions + '/' + action.id;
const decision = detail + '/decide';
const download = detail + '/files/0';
const install = base + '/install';
const patch = {
  settings: { title: '周报' }, botIds: [store.mainBot().id], rooms: ['dm_chief'],
  maxOpen: 2, enabled: true,
};
const options = { source: path.join(root, 'fixture'), ...patch, expect: extension.id, confirm: 'a'.repeat(64) };
const localOnly = [
  ['POST', install, options], ['PATCH', item, patch], ['POST', item + '/enable', {}], ['DELETE', item, {}],
];
const relay = ['x', 'pi', 'relay'].join('-');

async function request(method, route, { token = local, nonce, channel, body, headers } = {}) {
  const h = { 'x-orbis-client': 'ext-test', 'content-type': 'application/json', ...headers };
  if (token) h.authorization = 'Bearer ' + token;
  if (nonce) h['x-orbis-nonce'] = nonce;
  if (channel) h['x-orbis-channel'] = channel;
  const response = await fetchLocal(origin + route, {
    method, headers: h, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  const raw = await response.text();
  const json = response.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : null;
  return { status: response.status, json, headers: response.headers, raw };
}
async function issue(token = local, purpose = 'mcp') {
  const result = await request('POST', '/api/local-nonce', { token, body: { purpose } });
  assert.equal(result.status, 200);
  assert.ok(result.json.nonce);
  return result.json.nonce;
}

await test('未认证不能列扩展、查看动作和附件或修改设置，转发请求不能借本机 token', async () => {
  const count = writes.length;
  for (const path of [base, item, actions, detail, download]) {
    assert.equal((await request('GET', path, { token: null })).status, 401);
  }
  assert.equal((await request('POST', install, { token: null, body: options })).status, 401);
  assert.equal((await request('POST', install, {
    body: options, nonce: await issue(), headers: { 'x-orbis-client': '' },
  })).status, 403);
  assert.equal((await request('POST', install, {
    body: options, nonce: await issue(), headers: { 'content-type': 'text/plain' },
  })).status, 415);
  const forwarded = await request('POST', install, {
    nonce: await issue(), headers: { [relay]: '1' }, body: options,
  });
  assert.equal(forwarded.status, 401);
  assert.equal(writes.length, count);
});

await test('配对设备只读访问不消耗 nonce，动作附件强制下载，缺失项不会回退到其他扩展', async () => {
  const nonce = await issue(phone);
  const read = path => request('GET', path, { token: phone, headers: { [relay]: '1' } });
  const count = store.state.adminAudit?.length ?? 0;
  assert.deepEqual((await read(base)).json, { extensions: [extension], canManage: false, extensionActions: waiting });
  assert.deepEqual((await read(item)).json.extension, extension);
  const { payload, ...visible } = action;
  assert.deepEqual((await read(actions)).json, { actions: [visible], hasMore: false });
  assert.deepEqual((await read(actions + '?limit=1')).json, { actions: [visible], hasMore: true });
  assert.deepEqual((await read(actions + '?before=' + action.id)).json, { actions: [], hasMore: false });
  assert.deepEqual((await read(detail)).json, action);
  assert.deepEqual((await request('GET', detail, { token: phone, nonce })).json, action);
  const file = await read(download);
  assert.equal(file.status, 200);
  assert.match(file.headers.get('content-disposition') ?? '', /^attachment\b/i);
  assert.equal(file.raw, contents);
  assert.equal((await read(base + '/missing')).status, 404);
  assert.equal((await read(detail + '/files/1')).status, 404);
  assert.equal(store.state.adminAudit?.length ?? 0, count);
  const denied = await request('POST', decision, { token: phone, nonce, body: { decision: 'deny' } });
  assert.equal(denied.status, 200);
  assert.equal(denied.json.status, 'denied');
});

await test('安装、配置、启停、卸载、批准全部要求一次性 mcp 凭据，不能借用 policy 凭据', async () => {
  const count = writes.length;
  for (const [method, route, body] of [...localOnly, ['POST', item + '/disable', {}],
    ['POST', decision, { decision: 'deny' }]]) {
    for (const nonce of [null, await issue(local, 'policy')]) {
      const out = await request(method, route, { nonce, body });
      assert.equal(out.status, 403, method + ' ' + route);
      assert.equal(out.json.code, 'nonce_required');
    }
  }
  assert.equal(writes.length, count);
});

await test('只有本机身份能安装、改配置、启用和卸载，配对手机与固定令牌均不能冒充本机', async () => {
  const count = writes.length;
  for (const [method, route, body] of localOnly) {
    for (const token of [phone, fixed]) {
      const out = await request(method, route, { token, body, channel: 'local', nonce: await issue(token) });
      assert.equal(out.status, 403, method + ' ' + route);
    }
  }
  assert.equal(writes.length, count);
});

await test('本机安装与改配置参数交给注册表，同一 nonce 重放不执行第二次', async () => {
  const first = writes.length;
  const nonce = await issue();
  assert.equal((await request('POST', install, { nonce, body: options })).status, 200);
  const again = await request('POST', install, { nonce, body: options });
  assert.equal(again.status, 403);
  assert.equal(again.json.code, 'nonce_required');
  for (const [method, route, body] of localOnly.slice(1)) {
    assert.equal((await request(method, route, { nonce: await issue(), body })).status, 200);
  }
  assert.deepEqual(writes.slice(first), [
    ['install', options.source, { settings: patch.settings, botIds: patch.botIds, rooms: patch.rooms,
      maxOpen: 2, expect: extension.id, confirm: options.confirm }], ['configure', extension.id, patch],
    ['enable', extension.id], ['uninstall', extension.id],
  ]);
});

await test('手机经中继可停用扩展，但携带启用或设置字段不能改成配置操作', async () => {
  const first = writes.length;
  const out = await request('POST', item + '/disable', {
    token: phone, channel: 'device', headers: { [relay]: '1' }, nonce: await issue(phone), body: patch,
  });
  assert.equal(out.status, 200);
  assert.deepEqual(writes.slice(first), [['disable', extension.id]]);
  assert.deepEqual(out.json, { extension: { ...extension, enabled: false } });
});

await test('通道由认证身份和请求头共同决定，伪造设备标记及无通道旧端都不能越权批准', async () => {
  const count = writes.length;
  for (const [token, channel] of [[local, 'device'], [fixed, 'device'], [phone], [phone, 'local']]) {
    const out = await request('POST', decision, {
      token, nonce: await issue(token), channel,
      body: { decision: 'approve', channel: 'device', approvedBy: 'user', isLocal: false },
    });
    assert.equal(out.status, 403);
    assert.equal(out.json.code, 'E_PERMISSION');
    assert.equal(decisions.at(-1)?.channel, 'local');
  }
  assert.equal(writes.length, count);
});

await test('用户决定只应用于 URL 指定的动作，配对手机确认、驳回与人工核对均可送达', async () => {
  const start = decisions.length;
  const nonce = await issue(phone);
  const approve = { token: phone, nonce, channel: 'device', headers: { [relay]: '1' },
    body: { decision: 'approve', id: 'other', channel: 'local' } };
  const approved = await request('POST', decision, approve);
  assert.equal(approved.status, 200);
  assert.equal(approved.json.status, 'approved');
  assert.equal((await request('POST', decision, approve)).status, 403);
  for (const value of ['deny', 'done', 'not_done']) {
    const out = await request('POST', decision, {
      token: phone, nonce: await issue(phone), channel: 'device', body: { decision: value },
    });
    assert.equal(out.status, 200);
    assert.equal(out.json.id, action.id);
  }
  assert.deepEqual(decisions.slice(start), ['approve', 'deny', 'done', 'not_done']
    .map(value => ({ id: action.id, decision: value, channel: 'device' })));
});

await test('已卸载的扩展仍可从动作卡按编号查历史与核对，不能读取不存在的扩展配置', async () => {
  const old = registry.get;
  try {
    registry.get = () => null;
    assert.equal((await request('GET', item)).status, 404);
    assert.equal((await request('GET', detail)).json.id, action.id);
    const r = await request('POST', decision, { token: phone, channel: 'device', nonce: await issue(phone),
      body: { decision: 'done' } });
    assert.equal(r.json.status, 'done');
  } finally { registry.get = old; }
});

await test('管理权限与写入响应统一，确认错误带上新清单和指纹', async () => {
  for (const route of [base, item]) {
    assert.equal((await request('GET', route)).json.canManage, true);
    assert.equal((await request('GET', route, { token: phone })).json.canManage, false);
  }
  for (const [method, route, body] of localOnly.slice(0, 3)) {
    const response = await request(method, route, { nonce: await issue(), body });
    assert.deepEqual(response.json, { extension });
  }
  const original = registry.install;
  try {
    const manifest = { permissions: ['workspace'] }, fingerprint = 'e'.repeat(64);
    registry.install = () => { throw Object.assign(Error('重新确认'), { status: 403, code: 'E_CONFIRM',
      manifest, fingerprint, privateData: 'not-for-output' }); };
    const out = await request('POST', install, { nonce: await issue(), body: options });
    assert.equal(out.status, 403);
    assert.deepEqual(out.json, { code: 'E_CONFIRM', error: '重新确认', manifest, fingerprint, retryable: false });
  } finally { registry.install = original; }
});

server.closeAllConnections();
await new Promise(resolve => server.close(resolve));
store.dispose();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });

