/** Bot 的会话怎么启动本地服务、怎么请求远端服务。用真的 MCP 客户端连本机假服务。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { McpClient } from '@earendil-works/pi-mcp';

import { openMcpTransport } from '../src/mcp-transport.js';
import { answer, readLog } from './fixtures/mcp-server.mjs';

process.env.ORBIS_TOKEN = 'token-of-host';
process.env.ACME_API_KEY = 'key-of-host';
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'mcp-server.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-mcp-transport-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** 本机假的远端服务。`reply` 有返回就照它答，没有就正常答。 */
async function remote(reply = () => null) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const body = (await Array.fromAsync(req)).join('');
    seen.push({ method: req.method, path: req.url, headers: req.headers });
    const custom = reply(req);
    if (custom) return res.writeHead(custom.status, custom.headers).end(custom.body);
    if (req.method !== 'POST') return res.writeHead(405).end();
    const message = answer(JSON.parse(body));
    return message ? res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message)) : res.writeHead(202).end();
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  after(() => server.close());
  return { seen, url: `http://127.0.0.1:${server.address().port}/mcp` };
}

async function connect(config, t) {
  const client = new McpClient({ name: 'test', version: '1', requestTimeoutMs: 10_000 });
  t.after(() => client.close());
  await client.connect(openMcpTransport(config));
  return client;
}

test('远端服务：请求头原样送，工具能列能调', async (t) => {
  const { seen, url } = await remote();
  const headers = { Authorization: 'Bearer $HOME', 'X-Note': '!echo x' };
  const client = await connect({ url, headers }, t);
  assert.deepEqual((await client.listTools()).map((tool) => tool.name), ['read.note']);
  assert.match(JSON.stringify(await client.callTool('read.note', { title: '周报' })), /便签内容：周报/);
  assert.ok(seen.length >= 3);
  for (const { headers: sent } of seen) assert.deepEqual([sent.authorization, sent['x-note']], [headers.Authorization, headers['X-Note']]);
});

test('远端服务：不跟着跳转走，要登录时只说要凭据，不去找登录地址', async (t) => {
  const other = await remote();
  const moved = await remote(() => ({ status: 307, headers: { location: other.url } }));
  await assert.rejects(connect({ url: moved.url, headers: { Authorization: 'Bearer abc' } }, t), /重定向/);
  assert.deepEqual(other.seen, [], '请求头没有带去别处');
  const locked = await remote(() => ({ status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="/meta"' } }));
  await assert.rejects(connect({ url: locked.url }, t), /有效凭据/);
  assert.deepEqual([...new Set(locked.seen.map((item) => item.path))], ['/mcp']);
});

test('远端服务：元数据地址不连，不通时让 pi 能再试', async (t) => {
  await assert.rejects(connect({ url: 'https://169.254.169.254/mcp' }, t), /不允许访问/);
  await assert.rejects(connect({ url: 'http://10.0.0.8/mcp' }, t), /不受支持/);
  const { url } = await remote();
  await assert.rejects(connect({ url: url.replace(/:\d+/, ':9') }, t), (error) => {
    assert.ok(error instanceof TypeError, error?.stack);
    assert.match(error.message, /无法连接服务/);
    return true;
  });
});

test('本地服务：没填工作目录就在用户主目录，找不到程序直说；作为库嵌进别的程序时，宿主的凭据和内部标记也不漏给它', async (t) => {
  await assert.rejects(async () => openMcpTransport({ command: 'orbis-no-such-program' }).start(), /启动命令不存在|ENOENT/);
  const log = path.join(root, 'plain.log');
  await connect({ command: process.execPath, args: [FIXTURE, log], env: { PLAIN: 'yes' } }, t);
  const [{ env, cwd }] = readLog(log);
  assert.equal(fs.realpathSync.native(cwd), fs.realpathSync.native(os.homedir()));
  assert.equal(env.PLAIN, 'yes');
  assert.deepEqual(Object.keys(env).filter((name) => /^(ORBIS_|ACME_)/i.test(name)), []);
});
