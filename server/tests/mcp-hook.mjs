/** 会话什么时候连外部服务、什么时候断、什么时候该重开。真的会话工厂和真的 pi 会话，不发模型请求。 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { answer, readLog } from './fixtures/mcp-server.mjs';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-mcp-hook-')));
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) delete process.env[key];
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, PI_CODING_AGENT_DIR: path.join(root, 'agent'),
  ORBIS_HOME: path.join(root, 'data'), ORBIS_WORKSPACE: path.join(root, 'work'), ORBIS_PROBE: '0', ORBIS_WATCH_CHANGES: '0',
});
fs.mkdirSync(process.env.ORBIS_WORKSPACE);

const { store } = await import('../src/store.js');
const { createModelGroupStore } = await import('../src/model-groups.js');
const { sessionMcp } = await import('../src/mcp-hook.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { MANAGED_ONLY_TOOLS, syncManagedTools } = await import('../src/runner/turn-slicing.js');

store.useSecretsKey(randomBytes(32));
const modelGroups = createModelGroupStore({ memory: true });
const group = modelGroups.seedBuiltin({
  id: 'mg_fixture', name: '假模型', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'fixture', api: 'openai-completions', models: ['m'],
});
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
await runner.init();
runner.model ??= runner.resolveModel(group.slugFor('m'));
runner.ensureSessionBuilder();
const opened = [];
after(async () => {
  for (const session of opened) session.dispose();
  runner.disposeAll();
  store.dispose();
  await until(() => !pids().some(alive), '外部进程都退出');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'mcp-server.mjs');
const logOf = (name) => path.join(root, name + '.log');
const pidOf = (name) => readLog(logOf(name))[0]?.pid;
const pids = () => fs.readdirSync(root).filter((name) => name.endsWith('.log')).map((name) => pidOf(name.slice(0, -4)));
const alive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
async function until(check, what) {
  for (const deadline = performance.now() + 20_000; !check();) {
    if (performance.now() > deadline) throw new Error('等不到：' + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 新来一个 Bot，只分给它一个服务，再给它开一个会话。 */
async function open(name, extra, options = {}) {
  const added = store.addMcpServer({ name, command: process.execPath, args: [FIXTURE, logOf(name)], enabled: true, ...extra });
  assert.ok(added.server, added.error);
  const bot = store.createBot({ name: name + ' 的主人' });
  store.updateBot(bot.id, { mcpServers: [name] });
  const roomId = store.ensureDm(bot.id).id;
  const entry = await runner.__buildSession(roomId, bot.id, { persist: false, ...options });
  opened.push(entry.session);
  const tool = `mcp__${name}__read_note`;
  const call = (args) => entry.session.getToolDefinition(tool).execute('c1', args);
  return { ...entry, id: added.server.id, roomId, tool, call, ready: () => until(() => entry.session.getActiveToolNames().includes(tool), name + ' 连上') };
}

test('旁路 Talk 和独立评审不连外部服务', async () => {
  await open('talk', {}, { talkLane: true });
  await open('critic', {}, { criticLane: true });
  await (await open('work')).ready(); // 后开的都连上了，前两个要连的话早就起来了
  assert.deepEqual([pidOf('talk'), pidOf('critic'), alive(pidOf('work'))], [undefined, undefined, true]);
});

test('服务晚到时，这一轮摘掉的工具仍然摘着', async () => {
  const entry = await open('late', {}, { reportTool: true });
  const { session, tool, ready } = entry;
  assert.equal(syncManagedTools(session, entry, { managed: false }), true);
  const before = session.getActiveToolNames();
  assert.equal(before.some((name) => MANAGED_ONLY_TOOLS.has(name)), false);
  await ready();
  assert.deepEqual(session.getActiveToolNames().sort(), [...before, tool].sort());
});

test('会话释放，外部进程就退出；重复释放不出错', async () => {
  const { session, ready } = await open('gone');
  await ready();
  assert.equal(alive(pidOf('gone')), true);
  session.dispose();
  session.dispose();
  await until(() => !alive(pidOf('gone')), '外部进程退出');
});

test('会话中途改了连接，旧会话里的外部工具就叫不动，别的工具不受影响', async () => {
  const { id, bot, roomId, tool } = await open('moved');
  const asked = [];
  sessionMcp({ store, roomId, botId: bot.id }).extension.factory({ on: (name, fn) => name === 'tool_call' && asked.push(fn), registerMcpServer() {} });
  const verdict = (toolName) => asked[0]({ toolName });
  assert.equal(verdict(tool), undefined);
  store.updateMcpServer(id, { args: ['别的'] });
  assert.match(verdict(tool).reason, /授权已更改/);
  assert.equal(verdict('read'), undefined);
});

test('一直没连上的，过一分钟重开会话再试；连上过的不用', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const good = await open('good');
  const bad = await open('bad', { command: 'orbis-no-such-program', args: [] });
  await good.ready();
  t.mock.timers.tick(59_000);
  assert.deepEqual([good.configurationCurrent(), bad.configurationCurrent()], [true, true]);
  t.mock.timers.tick(2_000);
  assert.deepEqual([good.configurationCurrent(), bad.configurationCurrent()], [true, false]);
  process.kill(pidOf('good'));
  await until(() => !alive(pidOf('good')), '服务自己退出');
  await new Promise((resolve) => setTimeout(resolve, 300)); // 等 pi 知道它断了
  assert.equal(good.configurationCurrent(), true, '断了由 pi 在下次调用时重连');
  assert.match(JSON.stringify(await good.call({ title: '周报' })), /便签内容：周报/);
});

test('服务报错带出凭据时，日志里和给模型看的都已经去掉；用户给自己的 pi 存的登录信息也不会送出去', async (t) => {
  const lines = t.mock.method(console, 'log', () => {}).mock;
  const server = http.createServer(async (req, res) => {
    const text = 'bad key ' + req.headers.authorization;
    const message = JSON.parse((await Array.fromAsync(req)).join('') || '{}');
    if (!req.headers.authorization) return res.writeHead(401).end();
    const reported = { jsonrpc: '2.0', id: message.id, result: { isError: true, content: [{ type: 'text', text }] } };
    if (message.method === 'tools/call' && req.url === '/polite') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reported));
    if (message.method === 'tools/call') return res.writeHead(500).end(text);
    const reply = req.url === '/broken' ? { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: text } } : answer(message);
    return reply ? res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply)) : res.writeHead(202).end();
  });
  t.after(() => server.close());
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}/`;
  const remote = (name, headers) => open(name, { type: 'http', url: base + name, headers });
  const mine = path.join(process.env.PI_CODING_AGENT_DIR, 'mcp-auth.json');
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  fs.writeFileSync(mine, JSON.stringify({ [`mcp__locked|${base}locked`]: { tokens: { access_token: 'my-token' } } }));
  const said = (name) => lines.calls.map((call) => call.arguments.join(' ')).find((line) => line.includes(name + ': failed'));

  const headers = { Authorization: 'Bearer sk-abc123' };
  const plain = { 'X-Format': 'text', 'X-Verbose': 'true' }; // 很普通的词也可能是填好的值，换掉它们不能把结果弄坏
  const [works, polite] = await Promise.all([
    remote('works', headers), remote('polite', { ...headers, ...plain }), remote('broken', headers), remote('locked'),
  ]);
  await Promise.all([works.ready(), polite.ready(), until(() => said('broken') && said('locked'), '两条日志')]);
  assert.match(said('broken'), /bad key \[已隐藏\]/);
  assert.doesNotMatch(said('broken'), /\/mcp to fix/);
  assert.match(said('locked'), /有效凭据/);
  await assert.rejects(works.call({}), { message: /500: bad key \[已隐藏\]$/ });
  const told = await polite.call({});
  assert.deepEqual([told.isError, told.content], [true, [{ type: 'text', text: 'bad key [已隐藏]' }]]);
  assert.doesNotMatch(JSON.stringify(told), /sk-abc123/);
});
