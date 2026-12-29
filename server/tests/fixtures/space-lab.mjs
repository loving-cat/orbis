/**
 * 空间用例的公共台子：真的主服务进程、真的空间子进程、真 HTTP 和长连接，只有模型是本机假的。
 *
 * 所有数据都在临时目录里，用户目录也指过去，不碰正在用的个人数据。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { WebSocket } from 'ws';

export const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-space-lab-')));
export const dataDir = path.join(root, 'data');
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等到条件成立；超时报出等的是什么。 */
export async function until(check, what, ms = 30_000) {
  for (const deadline = performance.now() + ms; ;) {
    const got = await check();
    if (got) return got;
    if (performance.now() > deadline) throw new Error(`等不到：${what}`);
    await sleep(25);
  }
}

export async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

// ---- 本机假模型：记下每次请求的凭据和正文，照着最后一句话回
export const modelCalls = [];
/** 用例可以接管回复：返回文字，或者等一会儿才有的文字；返回 `{tool, args}` 就调工具，再带上 `text` 就边说边调；返回 `HOLD` 就说两个字停住，返回 `DRIP` 就一直往下说，返回 `CUT` 就说几句断线，都不会说完。空着就照最后一句话回。 */
export const script = { reply: () => null };
export const HOLD = Symbol('hold');
export const DRIP = Symbol('drip');
export const CUT = Symbol('cut');
export const textOf = (message) => (typeof message?.content === 'string' ? message.content : (message?.content ?? []).map((part) => part.text ?? '').join(''));
const model = http.createServer(async (req, res) => {
  let raw = '';
  for await (const part of req.setEncoding('utf8')) raw += part;
  const body = JSON.parse(raw);
  const ask = textOf(body.messages.findLast((message) => message.role === 'user'));
  const call = { key: req.headers.authorization, body, raw, ask };
  modelCalls.push(call);
  const answer = await script.reply(call) ?? '收到：' + ask.replace(/\s+/g, ' ').slice(-40);
  const chunk = (delta, reason = null) => res.write('data: ' + JSON.stringify({
    id: 'c1', model: body.model, created: 1, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }],
  }) + '\n\n');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (answer === HOLD) return chunk({ role: 'assistant', content: '我先' });
  if (answer === CUT) {
    chunk({ role: 'assistant', content: '讲到一半，' });
    await sleep(150);
    return res.destroy();
  }
  for (let n = 1; answer === DRIP; n += 1, await sleep(10)) {
    if (res.destroyed) return;
    chunk({ role: 'assistant', content: `第${n}句。` });
  }
  const { tool, args, text = tool ? undefined : answer } = answer;
  const use = { index: 0, id: 'call-' + modelCalls.length, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } };
  chunk({ role: 'assistant', content: text, ...(tool && { tool_calls: [use] }) });
  chunk({}, tool ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
});
await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
export const modelUrl = `http://127.0.0.1:${model.address().port}/v1`;

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  ['SYSTEMROOT', 'PATH', 'WINDIR', 'PATHEXT', 'COMSPEC', 'TMPDIR', 'TEMP', 'TMP'].includes(name.toUpperCase())));
Object.assign(env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, XDG_DATA_HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent'),
  ORBIS_HOME: dataDir, ORBIS_WORKSPACE: path.join(root, 'workspace'), ORBIS_DISCOVERY: '0', ORBIS_TLS: '0', ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
});

/** 起一个主服务。`entry` 可以换成别的版本。 */
export async function serve({ extra = {}, entry = path.resolve(import.meta.dirname, '../../src/index.js') } = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [entry], {
    cwd: root, env: { ...env, ORBIS_HOST: '127.0.0.1', ...extra, ORBIS_PORT: String(port) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const server = { port, child, output: '', exited: new Promise((resolve) => { child.once('exit', resolve); }) };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => { server.output += text; });
  running.add(server);
  await until(() => {
    assert.equal(child.exitCode, null, '主服务提前退出：\n' + server.output.slice(-2000));
    return server.output.includes('listening on');
  }, '主服务启动');
  server.token = fs.readFileSync(path.join(dataDir, 'local-token'), 'utf8').trim();
  server.kill = async () => { child.kill('SIGKILL'); await server.exited; running.delete(server); };
  return server;
}

const running = new Set();
after(async () => {
  for (const server of running) await server.kill();
  model.close();
  model.closeAllConnections();
  await sleep(500); // 子进程发现主服务没了才退，退完目录才删得掉
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** 一个客户端：带着自己的 token 和请求头。 */
export function client(server, { token = server.token, headers = {}, base = `http://127.0.0.1:${server.port}` } = {}) {
  async function call(method, pathname, body, extra = {}) {
    const res = await fetch(base + pathname, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        'x-orbis-client': 'test', ...(token && { authorization: 'Bearer ' + token }),
        ...(body !== undefined && { 'content-type': 'application/json' }), ...headers, ...extra,
      },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
    return { status: res.status, body: json, text, headers: res.headers };
  }
  /** 先申请一次性凭据再发，和界面上点按钮一样。`at` 是空间前缀。 */
  async function admin(method, pathname, body = {}, { purpose = 'policy', at = '' } = {}) {
    const { nonce } = (await call('POST', at + '/api/local-nonce', { purpose })).body;
    return call(method, at + pathname, method === 'DELETE' ? undefined : body, { 'x-orbis-nonce': nonce });
  }
  function socket(pathname = '/ws') {
    const ws = new WebSocket(base.replace('http', 'ws') + pathname, { headers: { ...(token && { authorization: 'Bearer ' + token }), ...headers } });
    ws.frames = [];
    ws.ended = new Promise((resolve) => { ws.once('close', (code, reason) => resolve({ code, reason: String(reason) })); });
    ws.on('error', () => {});
    ws.on('message', (raw) => ws.frames.push(JSON.parse(raw)));
    ws.wait = (match, what, ms) => until(() => ws.frames.find(match), what, ms);
    return ws;
  }
  /** 在一个房间里说一句，等到回完。 */
  async function talk(at, roomId, text) {
    const ws = socket(at + '/ws');
    await ws.wait((frame) => frame.t === 'hello', 'hello');
    ws.send(JSON.stringify({ t: 'send', roomId, text, clientId: 'c1', requestId: 'req_' + randomUUID() }));
    const done = await ws.wait((frame) => frame.t === 'msg.done' && frame.msg?.authorType === 'bot' && frame.msg.roomId === roomId, '回复');
    ws.close();
    return done.msg.text;
  }
  /** 让模型在一个房间里依次调这些工具，返回每次得到的结果。 */
  async function act(at, roomId, calls) {
    const order = '照做' + randomUUID();
    const queue = calls.map(([tool, args]) => ({ tool, args }));
    const results = [];
    script.reply = ({ body, ask }) => {
      if (!ask.includes(order)) return null; // 别的对话照常回，例如新来的 Bot 会自己打招呼
      const last = body.messages.at(-1);
      if (last.role === 'tool') results.push(textOf(last));
      return queue.shift() ?? '做完了';
    };
    try { await talk(at, roomId, order); } finally { script.reply = () => null; }
    assert.equal(results.length, calls.length, '每次调用都有结果');
    return results;
  }
  return { call, admin, socket, talk, act };
}

let ops = 0;
/** 加一个指向假模型的模型组，返回模型的完整名字。 */
export async function addModel(owner, { name = '测试组', apiKey = 'key-one' } = {}) {
  const { body } = await owner.admin('POST', '/api/model-groups', { name, baseUrl: modelUrl, apiKey, api: 'openai-completions', models: ['fixture'] });
  assert.ok(body.group, JSON.stringify(body));
  return { id: body.group.id, slug: body.group.id + '/fixture' };
}

export const stateOf = async (owner, id) => (await owner.call('GET', '/api/spaces')).body.spaces.find((space) => space.id === id);
export const waitState = (owner, id, state) => until(async () => (await stateOf(owner, id))?.state === state, `空间变成 ${state}`);

export async function addSpace(owner, name, defaultModel, extra = {}) {
  const made = await owner.admin('POST', '/api/spaces', { opId: `lab-op-${++ops}-${process.pid}`, name, defaultModel, ...extra });
  assert.equal(made.status, 200, made.text);
  await waitState(owner, made.body.space.id, 'running');
  return { id: made.body.space.id, at: '/s/' + made.body.space.id, dir: path.join(dataDir, 'spaces', made.body.space.id) };
}
