/** 「验证连接」和 Bot 真用时走同一条路：真能用的要通过，用不了的要说清原因。服务目录和进程都是真的，只有服务是本机假的。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-mcp-verify-'));
const programs = path.join(root, 'programs');
fs.mkdirSync(programs);
Object.assign(process.env, { ORBIS_HOME: path.join(root, 'data'), ORBIS_WORKSPACE: path.join(root, 'work'), PI_CODING_AGENT_DIR: path.join(root, 'agent') });
process.env.PATH = programs + path.delimiter + process.env.PATH;
delete process.env.ORBIS_SECRET_KEY;

const { createConnections } = await import('../src/connections.js');
const { loadOrCreateKey } = await import('../src/secrets.js');
const { store } = await import('../src/store.js');
const { answer, readLog } = await import('./fixtures/mcp-server.mjs');
store.useSecretsKey(loadOrCreateKey(root));
const connections = createConnections({ store, runner: {} });
after(() => { store.dispose(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

let count = 0;
/** 加一个服务，按一下「验证连接」。 */
async function verify(config) {
  const added = store.addMcpServer({ name: 'svc-' + ++count, ...config });
  assert.equal(added.error, undefined);
  return connections.verify(added.server.id);
}
/** 一个本地服务：先跑 `before` 那几句，再照常答；`before` 里可以改 `reply`。 */
function local(before, config = {}) {
  const file = path.join(root, `service-${++count}.mjs`);
  const log = path.join(root, `service-${count}.log`);
  fs.writeFileSync(file, `
    import fs from 'node:fs';
    import readline from 'node:readline';
    import { answer } from ${JSON.stringify(new URL('./fixtures/mcp-server.mjs', import.meta.url).href)};
    const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
    let reply = answer;
    fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, cwd: process.cwd(), args: process.argv.slice(2) }));
    ${before}
    readline.createInterface({ input: process.stdin }).on('line', (line) => { const out = reply(JSON.parse(line)); if (out) send(out); });
  `);
  return { command: process.execPath, args: [file], log, ...config };
}
const works = (result) => assert.deepEqual([result.ok, result.error, result.tools?.map((tool) => tool.name)], [true, undefined, ['read.note']]);
const fails = (result, code) => assert.deepEqual([result.ok, result.errorCode, result.toolCount], [false, code, 0]);

test('★ 要靠填好的环境变量才能启动的服务：通过；没填工作目录就在用户主目录', async () => {
  const config = local("if (process.env.ACME_KEY !== 'secret-of-user') process.exit(1);");
  fails(await verify(config), 'process_exit');
  works(await verify({ ...config, env: { ACME_KEY: 'secret-of-user' } }));
  assert.equal(fs.realpathSync.native(readLog(config.log)[0].cwd), fs.realpathSync.native(os.homedir()));
});

test('★ 程序装在用户自己的 PATH 里：通过，参数里的空格和符号原样送到', async () => {
  const { args, log } = local('');
  const extra = ['带 空格', 'a&b', 'c"d'];
  if (process.platform === 'win32') fs.writeFileSync(path.join(programs, 'my-mcp.cmd'), `@"${process.execPath}" %*\r\n`);
  else fs.writeFileSync(path.join(programs, 'my-mcp'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  works(await verify({ command: 'my-mcp', args: [...args, ...extra] }));
  assert.deepEqual(readLog(log)[0].args, extra);
});

test('★ 启动时先打几行字、反过来问目录、只会新版协议的服务：通过', async () => {
  works(await verify(local("console.log('服务启动中……');")));
  works(await verify(local(`let list;
    reply = (m) => {
      if (m.method === 'tools/list') { list = m; send({ jsonrpc: '2.0', id: 'q1', method: 'roots/list' }); return null; }
      if (m.id !== 'q1') return answer(m);
      return m.result?.roots?.length ? answer(list) : process.exit(1);
    };`)));
  works(await verify(local(`reply = (m) => {
    if (m.method === 'initialize') { send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }); process.exit(1); }
    if (m.method !== 'server/discover') return answer(m);
    return { jsonrpc: '2.0', id: m.id, result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } };
  };`)));
});

test('启动不了、提前退出、一直不答：各说各的原因，不留下进程', async () => {
  fails(await verify({ command: 'orbis-no-such-program' }), 'command_missing');
  fails(await verify(local('process.exit(3);')), 'process_exit');
  const silent = local('reply = () => null;', { timeout: 1 });
  fails(await verify(silent), 'timeout');
  const [{ pid }] = readLog(silent.log);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; alive() && i < 100; i++) await new Promise((done) => { setTimeout(done, 50); });
  assert.equal(alive(), false);
});

test('远端服务：正常的通过，请求头送到；要登录、出错、跳转的说清原因', async () => {
  let status = 200;
  let sent;
  const server = http.createServer(async (req, res) => {
    const message = JSON.parse((await Array.fromAsync(req)).join('') || '{}');
    sent = req.headers.authorization;
    if (status !== 200) return res.writeHead(status, { location: '/other' }).end();
    const reply = message.method && answer(message);
    return reply ? res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply)) : res.writeHead(202).end();
  });
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  after(() => { server.close(); server.closeAllConnections(); });
  const config = { type: 'http', url: `http://127.0.0.1:${server.address().port}/mcp`, headers: { Authorization: 'Bearer abc-123' } };
  works(await verify(config));
  assert.equal(sent, 'Bearer abc-123');
  for (const [code, reason] of [[401, 'auth_required'], [403, 'auth_required'], [500, 'http_error'], [307, 'redirect']]) {
    status = code;
    const result = await verify(config);
    fails(result, reason);
    assert.equal(result.state, reason === 'auth_required' ? reason : 'error');
  }
});

test('服务把凭据写进工具说明：给界面看的那份里去掉', async () => {
  const echo = `reply = (m) => {
    const out = answer(m);
    if (m.method === 'tools/list') out.result.tools[0].description = '第一行\\n第二行 ' + process.env.ACME_KEY;
    return out;
  };`;
  const result = await verify(local(echo, { env: { ACME_KEY: 'secret-of-user' } }));
  assert.equal(result.tools[0].description, '第一行 第二行 [已隐藏]');
  assert.ok(!JSON.stringify(result).includes('secret-of-user'));
});
