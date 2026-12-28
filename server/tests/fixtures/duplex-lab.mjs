/**
 * 全双工用例的公共台子：真 HTTP / WS / PiRunner / 真 SDK 会话 / 任务宿主 / 存储，只有模型是本机假的。
 *
 * 「活正在跑」用「模型迟迟不回话」来表示（见 `hold`），不起子进程：三个系统上跑法一样，
 * 有没有真的被中止也看得见（服务端一断开连接，那次调用就记 `aborted`）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

// 给了 DUPLEX_LAB_ROOT 就用那份数据（上一个进程被强制结束之后接着用），由给的人负责删
const given = process.env.DUPLEX_LAB_ROOT;
const root = given || fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-duplex-lab-'));
export const workspace = path.join(root, 'workspace');
const agent = path.join(root, 'agent');
for (const dir of [workspace, agent]) fs.mkdirSync(dir, { recursive: true });
// SDK 自己的重试照常走，只是不真等 2 / 4 / 8 秒
fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ retry: { baseDelayMs: 20 } }));
if (!given) process.once('exit', () => fs.rmSync(root, { force: true, recursive: true, maxRetries: 4 }));
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'DUPLEX_LAB_LOG'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
  PI_CODING_AGENT_DIR: agent, ORBIS_HOME: path.join(root, 'data'), ORBIS_WORKSPACE: workspace,
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0', ORBIS_WATCH_CHANGES: '0',
});

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 等到条件成立；超时报出等的是什么。 */
export async function until(check, what, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await sleep(10);
  }
}

// ---------------------------------------------------------------- 本机假模型
const textOf = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).map((c) => c.text ?? '').join(''));
/** 每次模型调用一条：kind 工作 / 旁路 / 评审，ask 最近一条用户输入，used 本次输入之后用过的工具。 */
export const calls = [];
const gates = new Set();
let reply = null;
/** 自定义回话：返回文字、`{tool, args}`、`{text, tools: [...], usage}`、`{status: 503, error}`，或 null 走默认。 */
export const setReply = (fn) => { reply = fn; };

/**
 * 让问到 word 的调用一直不回话，直到 release()。只拦头 times 次，之后的照常回。
 * seen 在拦到第 times 次时兑现成那次调用。
 */
export function hold(word, { kind = '工作', times = 1 } = {}) {
  const seen = Promise.withResolvers();
  const go = Promise.withResolvers();
  const gate = { word, kind, left: times, seen: seen.promise, arrived: seen.resolve, go: go.promise };
  gate.release = () => { gates.delete(gate); go.resolve(); };
  gates.add(gate);
  return gate;
}

/** 受管任务里「我做完了」的样子。 */
export const DONE = { tool: 'task_report', args: { phase: 'apply_completion', done: ['做好'], evidence: [{ ref: '已完成' }] } };
function defaultReply(call) {
  if (call.kind === '评审') return '{"verdict":"passed","summary":"核对过","defects":[]}';
  if (call.kind === '旁路') return '旁路答：还在做';
  if (/^任务目标：|你被分配的子任务|任务简报里有/.test(call.ask) && !call.used.includes('task_report')) return DONE;
  // 名字前的 @ 去掉：原样念回去就成了互相点名，一轮永远跑不完
  return `做好了：${call.ask.replace(/[\s@＠]+/g, ' ').trim().slice(0, 30)}`;
}

const model = http.createServer(async (req, res) => {
  let raw = '';
  for await (const part of req) raw += part;
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture', object: 'model' }] }));
    return;
  }
  const body = JSON.parse(raw);
  const { messages, tools = [], model: name } = body;
  const sys = messages.filter((m) => ['system', 'developer'].includes(m.role)).map(textOf).join('\n');
  const last = messages.findLastIndex((m) => m.role === 'user');
  const call = {
    kind: sys.includes('独立评审（Critic）通道规则') ? '评审' : sys.includes('全双工快速旁路通道规则') ? '旁路' : '工作',
    ask: textOf(messages[last]), said: messages.filter((m) => m.role === 'user').map(textOf), sys, messages,
    tools: tools.map((t) => t.function?.name ?? t.name), aborted: false, model: name, body, bytes: raw.length,
    used: messages.slice(last).flatMap((m) => m.tool_calls ?? []).map((c) => c.function.name),
  };
  calls.push(call);
  if (process.env.DUPLEX_LAB_LOG) console.log(`    · ${call.kind}「${call.ask.replace(/\s+/g, ' ').slice(0, 70)}」`);
  const closed = Promise.withResolvers();
  res.on('close', () => { if (!res.writableEnded) call.aborted = true; closed.resolve(); });
  const gate = [...gates].find((g) => g.left > 0 && g.kind === call.kind && call.ask.includes(g.word));
  if (gate) {
    gate.left -= 1;
    if (!gate.left) gate.arrived(call);
    await Promise.race([gate.go, closed.promise]);
  }
  if (call.aborted) return;
  const out = (await reply?.(call)) ?? defaultReply(call);
  if (out.status) {
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: out.error ?? '测试用的上游故障' } }));
    return;
  }
  const wanted = typeof out === 'string' ? { text: out } : { text: out.text, tools: out.tools ?? (out.tool ? [out] : []) };
  const id = 'chatcmpl-' + calls.length;
  const chunk = (delta, reason = null) => res.write('data: ' + JSON.stringify({
    id, model: name, created: 1, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }],
  }) + '\n\n');
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  chunk({
    role: 'assistant',
    ...(wanted.text ? { content: wanted.text } : {}),
    ...(wanted.tools?.length ? { tool_calls: wanted.tools.map((t, index) => ({
      index, type: 'function', id: `call-${calls.length}-${index}`, function: { name: t.tool, arguments: JSON.stringify(t.args ?? {}) },
    })) } : {}),
  });
  chunk({}, wanted.tools?.length ? 'tool_calls' : 'stop');
  if (out.usage) res.write('data: ' + JSON.stringify({ id, model: name, created: 1, object: 'chat.completion.chunk', choices: [], usage: out.usage }) + '\n\n');
  res.end('data: [DONE]\n\n');
});
await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + model.address().port;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  if (new URL(input?.url ?? input).origin !== origin) throw new Error('只允许本机测试模型');
  return realFetch(input, options);
};

// ---------------------------------------------------------------- 真服务端
const { store } = await import('../../src/store.js');
const { PiRunner } = await import('../../src/pi-runner.js');
const { createTaskHost } = await import('../../src/bootstrap/task-host.js');
const { createModelGroupStore } = await import('../../src/model-groups.js');
const { createHttpServer } = await import('../../src/http.js');
const { attachWs } = await import('../../src/ws.js');
const { saveBuffer } = await import('../../src/attachments.js');

const modelGroups = createModelGroupStore({ memory: true });
const group = modelGroups.upsert({ name: 'fixture', baseUrl: origin + '/v1', api: 'openai-completions', models: ['fixture'], apiKey: 'local-test' }).group;
const devices = { 手机: store.addDevice('手机'), 平板: store.addDevice('平板') };
export { store };
export let runner;
export let host;
let server;
let wss;
let base;
const sockets = new Map();

export async function start() {
  runner = new PiRunner({ modelGroups, inheritHostProviders: false });
  runner.memoryAutoDisabled = true;
  await runner.init();
  runner.model ??= runner.resolveModel(group.slugFor('fixture'));
  host = createTaskHost({ store, runner });
  server = createHttpServer({ runner });
  wss = attachWs(server, { runner });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = '127.0.0.1:' + server.address().port;
}

async function halt() {
  for (const one of sockets.values()) one.socket.terminate();
  sockets.clear();
  const running = [...runner.sessions.values()];
  host.dispose();
  runner.disposeAll();
  // 真的重启时旧进程已经没了：它手上的执行就地停住，不在后台接着跑
  for (const entry of running) entry.turnController?.abort();
  wss.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

/** 换一个全新的 runner / 任务宿主 / HTTP / WS，数据还是同一份：等于服务端重启。 */
export async function restart() {
  await halt();
  await start();
  await host.recover();
}

export async function stop() {
  await halt();
  model.closeAllConnections();
  model.close();
  store.dispose();
}

export async function api(method, route, body, device = '手机') {
  const res = await realFetch(`http://${base}${route}`, {
    method, headers: { authorization: 'Bearer ' + devices[device].token, 'content-type': 'application/json', 'x-orbis-client': '1' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** 这台设备的 WS 连接；seen 是它收到的全部事件。 */
export async function wsOf(device = '手机') {
  if (sockets.has(device)) return sockets.get(device);
  const one = { seen: [], socket: new WebSocket(`ws://${base}/ws?token=${devices[device].token}`) };
  sockets.set(device, one);
  one.socket.on('message', (raw) => one.seen.push(JSON.parse(raw)));
  one.socket.on('error', () => {});
  await until(() => one.seen.some((e) => e.t === 'hello'), device + '的 WS 连上');
  return one;
}

/** 断开这台设备的 WS，下次用到时重新连：等于手机掉线又连上。 */
export function dropWs(device = '手机') {
  sockets.get(device)?.socket.terminate();
  sockets.delete(device);
}

let serial = 0;
/** 发一条消息，返回 requestId 和服务端当场的回应。 */
export async function send(via, roomId, text, { device = '手机', requestId = 'req_lab_' + (++serial), ...extra } = {}) {
  const { seen, socket } = await wsOf(device);
  const body = { text, requestId, mode: 'steer', duplexMode: 'auto', ...extra };
  if (via === 'http') return { requestId, ...await api('POST', `/api/rooms/${roomId}/send`, body, device) };
  const from = seen.length;
  const clientId = 'c' + (++serial);
  socket.send(JSON.stringify({ t: 'send', roomId, clientId, flushMerge: true, ...body }));
  const answer = await until(() => seen.slice(from).find((e) => ['ack', 'queued', 'error'].includes(e.t) && e.clientId === clientId), 'WS 收下「' + text + '」');
  return { requestId, status: answer.t === 'error' ? 400 : 200, body: answer };
}

/** 按停止按钮。 */
export async function pressStop(via, roomId, scope = 'all', device = '手机') {
  if (via === 'http') return (await api('POST', `/api/rooms/${roomId}/abort`, { scope }, device)).body;
  (await wsOf(device)).socket.send(JSON.stringify({ t: 'abort', roomId, scope }));
  return null;
}

/** 这个请求最后怎么结的：answered / delivered / failed / clarification…；还没结就是 null。 */
export async function resultOf(requestId, device = '手机') {
  const event = (await wsOf(device)).seen.findLast((e) => e.t === 'request.result' && e.requestId === requestId);
  return event ? event.kind ?? event.stage ?? event.result?.kind ?? 'done' : null;
}

/** 等这个请求结清再看怎么结的：结果走 WS，可能比消息落库晚一步。 */
export const settled = (requestId, device) => until(() => resultOf(requestId, device), '回执结清');

export const messages = (roomId) => store.listMessages(roomId, { limit: 200 });
export const said = (roomId, by = null) => messages(roomId)
  .filter((m) => m.status !== 'aborted' && (!by || m.authorType === by || m.authorName === by)).map((m) => m.text);
export const load = (id) => store.taskRuns.read(id).taskRun;
export const childrenOf = (id) => store.taskRuns.listAll().taskRuns.filter((run) => run.parentTaskId === id);
export const working = (roomId) => [...runner.sessions].some(([key, entry]) => key.startsWith(roomId + ':') && entry.busy)
  || runner.roundLocks.has(roomId) || [...runner.managedInflight.values()].some((one) => one.roomId === roomId)
  || [...runner.talkInflight.keys()].some((key) => key.startsWith(roomId + ':'));

/** 房间彻底安静：没人在跑，也不再有新的模型调用。 */
export async function quiet(roomId, ms = 12000) {
  let calm = 0;
  let count = -1;
  await until(async () => {
    calm = working(roomId) || calls.length !== count ? 0 : calm + 1;
    count = calls.length;
    return calm > 15;
  }, '房间安静下来', ms);
}

/** 传一个附件，返回编号。 */
export const upload = (name, data, mime = 'text/plain') => saveBuffer(Buffer.from(data), { name, mime }).id;

/** 再加一个模型（都连到本机假模型），返回它的 slug；填法和 App 里加模型一样。 */
export function addModel(model) {
  const added = modelGroups.upsert({ name: model.id, baseUrl: origin + '/v1', api: 'openai-completions', models: [model], apiKey: 'local-test' }).group;
  runner.syncModelGroups();
  return added.slugFor(model.id);
}

/** 建一个私聊（带一个 Bot），返回房间号。 */
export function dm(name, patch = {}) {
  const bot = store.createBot({ name, persona: name + '人设', ...patch });
  return { bot, roomId: store.ensureDm(bot.id).id };
}

/** 建一个部门：第一个是负责人。 */
export function department(name, members = ['组长', '甲', '乙']) {
  const bots = members.map((one) => store.createBot({ name: name + one, persona: name + one + '人设' }));
  return { bots, lead: bots[0], roomId: store.createGroup({ name, botIds: bots.map((b) => b.id), leadBotId: bots[0].id }).id };
}

export async function createTask(roomId, title, extra = {}) {
  const { status, body } = await api('POST', '/api/task-runs', { roomId, title, key: 'key_' + (++serial), acceptance: ['有结果'], ...extra });
  assert.equal(status, 200, JSON.stringify(body));
  return body.taskRunId;
}

// ---------------------------------------------------------------- 正忙的几种样子
export const workSince = (from) => calls.slice(from).filter((call) => call.kind === '工作');
/** 任务完成后交付给用户的消息；给了 id 就只数这一个任务的（派给成员的子任务也各有一条）。 */
export const deliveries = (roomId, id = null) => messages(roomId)
  .filter((m) => m.meta?.via === 'task_terminal' && m.meta.state === 'completed' && (!id || m.meta.taskRunId === id));

/** 私聊里起一件普通的活，停在模型还没回话的时候。 */
export async function busyDm(name) {
  const room = dm(name);
  await quiet(room.roomId);
  const gate = hold('整理旧报表');
  await send('http', room.roomId, '整理旧报表');
  return { ...room, gate, old: await gate.seen, from: calls.length };
}

/** 部门里起一件受管任务，停在负责人还没回话的时候。 */
export async function busyTask(name, title = '旧活') {
  const room = department(name);
  const gate = hold('任务目标：' + title);
  const id = await createTask(room.roomId, title);
  return { ...room, gate, id, old: await gate.seen, from: calls.length };
}

/** 负责人把受管任务派给成员同时做，停在成员都还没回话的时候：负责人自己闲着，在等他们。 */
export async function busyMembers(name, { works = ['子活甲', '子活乙'], reply: more = () => null } = {}) {
  const { roomId, bots, lead } = department(name);
  setReply((call) => {
    if (call.kind !== '工作' || !/^任务目标：大活|任务简报里有/.test(call.ask) || !call.tools.includes('assign_member_task')) return more(call, bots);
    const given = call.messages.flatMap((m) => m.tool_calls ?? []).filter((c) => c.function.name === 'assign_member_task').length;
    return given ? null : { tools: works.map((requirement, i) => ({ tool: 'assign_member_task', args: {
      memberBotId: bots[i + 1].id, requirement, verification: [{ kind: 'expert', description: '有结果' }],
    } })) };
  });
  const gates = works.map((one) => hold('你被分配的子任务：' + one));
  const id = await createTask(roomId, '大活');
  const old = await Promise.all(gates.map((gate) => gate.seen));
  return { roomId, bots, lead, id, gates, old, from: calls.length };
}

/** 普通群聊里点了 n 名成员的名，停在他们都还没回话的时候：负责人闲着，这一轮还没完。 */
export async function busyTalk(name, { n = 2, words = '一起看看' } = {}) {
  const room = department(name);
  const gate = hold(words, { times: n });
  await send('ws', room.roomId, `${room.bots.slice(1, 1 + n).map((bot) => '@' + bot.name).join(' ')} ${words}`);
  await gate.seen;
  return { ...room, gate, old: calls.slice(-n), from: calls.length };
}

/** 任务卡上的按钮。 */
export const card = (id, type, body = {}) => api('POST', `/api/task-runs/${id}/control`, {
  commandId: 'cmd_lab_' + (++serial), type, expectedRevision: load(id).revision, ...body,
});

let failed = 0;
let total = 0;
/** 命令行上给了词，就只跑名字里带这个词的用例。 */
const only = process.argv[2];
export async function test(name, fn) {
  if (only && !name.includes(only)) return;
  total += 1;
  const from = Date.now();
  try {
    await fn();
    console.log(`✓ ${name}（${Date.now() - from} ms）`);
  } catch (err) {
    failed += 1;
    console.log(`✗ ${name}\n    ${String(err?.stack ?? err).split('\n').slice(0, 14).join('\n    ')}`);
  } finally {
    setReply(null);
    for (const gate of [...gates]) gate.release();
  }
}

export async function finish(label) {
  await stop();
  console.log(`\n${label}：${total - failed}/${total} 通过`);
  process.exit(failed ? 1 : 0);
}
