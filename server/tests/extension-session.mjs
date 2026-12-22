/** 真实扩展进程 + PiRunner + TaskHost。只把模型换成回环流式服务，检查模型实际收到的工具与结果。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ext-session-'));
const workspace = path.join(root, 'work');
const data = path.join(root, 'data');
const agent = path.join(root, 'agent');
const source = path.join(root, 'fixture');
for (const dir of [agent, workspace, source]) fs.mkdirSync(dir);
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
  ORBIS_HOME: data, ORBIS_WORKSPACE: workspace, PI_CODING_AGENT_DIR: agent,
  ORBIS_PROBE: '0', ORBIS_TASK_INTAKE: '1', ORBIS_LESSON_REFLECT: '0', ORBIS_WATCH_CHANGES: '0',
});
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
const { createExtensionRuntime } = await import('../src/extensions/runtime.js');
const { createTaskHost } = await import('../src/bootstrap/task-host.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { store } = await import('../src/store.js');
const { createModelGroupStore } = await import('../src/model-groups.js');

const id = 'journal';
const name = '回环核对库';
const secret = randomUUID();
const tool = local => 'ext__' + id + '__' + local;
const granted = [tool('inspect'), tool('post'), tool('save')];
fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify({
  protocol: 1, id, name, version: '1.0.0', main: 'main.js', permissions: [],
  settings: { secret: { type: 'string', title: '仅保留在扩展', secret: true } },
  tools: {
    inspect: { title: '核对记录', effect: 'read' }, save: { title: '登记记录', effect: 'write' },
    post: { title: '申请分享', effect: 'outbound' },
  },
}));
const logFile = path.join(data, 'extension-data', id, 'invocations.ndjson');
const trace = () => fs.existsSync(logFile)
  ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map(s => JSON.parse(s)) : [];
fs.writeFileSync(path.join(source, 'main.js'), `
  import { defineExtension } from 'orbis-agent/extension';
  import fs from 'node:fs';
  import path from 'node:path';
  const inspect = {
    description: '核对当前工作记录',
    input: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
    async run({ tag }, ctx) {
      await new Promise(r => setTimeout(r, tag === 'CALL-A' ? 60 : 1));
      const item = { ...ctx.caller, tag, pid: process.pid };
      fs.appendFileSync(path.join(ctx.dataDir, 'invocations.ndjson'), JSON.stringify(item) + '\\n');
      return JSON.stringify({ ...item, confidential: ctx.settings.secret });
    },
  };
  defineExtension({ tools: { inspect, save: inspect, post: inspect, invisible: inspect } });
`);

const requests = [];
let count = 0;
const textOf = m => typeof m?.content === 'string' ? m.content : m?.content?.map(c => c.text ?? '').join('') ?? '';
const visibleTools = req => (req?.tools ?? []).map(t => t.function.name).filter(n => n.startsWith('ext__')).sort();
const system = body => body.messages.filter(m => ['system', 'developer'].includes(m.role)).map(textOf).join('\n');
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'test', object: 'model' }] }));
  }
  req.setEncoding('utf8');
  let raw = '';
  for await (const part of req) raw += part;
  const body = JSON.parse(raw);
  requests.push({ raw, body });
  const prompt = textOf(body.messages.findLast(m => m.role === 'user'));
  const reviewer = system(body).includes('独立评审（Critic）通道规则');
  const last = body.messages.at(-1);
  const tag = prompt.match(/CALL-[A-Z]+/)?.[0];
  const previous = last.role === 'tool' ? textOf(last) : '';
  const marker = 'chatcmpl-' + (++count);
  function send(delta, finish = null) {
    res.write('data: ' + JSON.stringify({ id: marker, model: body.model, created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
  }
  function call(name, args) {
    send({ role: 'assistant', tool_calls: [{ id: 'call_mock_' + count, index: 0,
      type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    send({}, 'tool_calls');
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  if (!reviewer && tag && last.role === 'user') call(tool('inspect'), { tag });
  else if (!reviewer && tag === 'CALL-TASK' && previous.includes('confidential')) {
    call('task_report', { phase: 'apply_completion' });
  } else {
    const content = reviewer ? JSON.stringify({ verdict: 'passed', summary: '已核对正文', defects: [] }) : '核对完成。';
    send({ role: 'assistant', content });
    send({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => {
  assert.equal(new URL(url?.url ?? url).origin, origin);
  return realFetch(url, opts);
};
const modelGroups = createModelGroupStore({ memory: true });
const group = modelGroups.seedBuiltin({
  id: 'mg_session_fixture', name: '回环模型', baseUrl: origin + '/v1', apiKey: 'fixture',
  api: 'openai-completions', models: ['test'],
});
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
runner.memoryAutoDisabled = true;
await runner.init();
runner.model ??= runner.resolveModel(group.slugFor('test'));
runner.ensureSessionBuilder();
const taskHost = createTaskHost({ store, runner });
const chief = store.mainBot();
const anna = store.createBot({ name: '甲编辑', persona: '编辑' });
const bob = store.createBot({ name: '乙编辑', persona: '编辑' });
const guest = store.createBot({ name: '访客', persona: '未分配扩展' });
const room = bot => store.ensureDm(bot.id).id;
for (const bot of [chief, anna, bob, guest]) room(bot);
const build = (bot, opts = {}) => runner.__buildSession(room(bot), bot.id, { persist: false, ...opts });
const run = (bot, prompt) => runner.run(room(bot), bot.id, prompt, { noContinueGuard: true });
async function promptOf(bot, text, opts = {}) {
  const entry = await build(bot, opts);
  const start = requests.length;
  try {
    await entry.session.prompt(text);
    assert.equal(requests.length, start + 1, '预期一个真实请求');
    return requests[start];
  } finally { entry.session.dispose(); }
}

const timer = setTimeout(() => { console.error('扩展会话测试超时'); process.exit(1); }, 60_000);
let sys, stale;
try {
  store.updatePolicy({ dangerous: 'allow' });
  const baseline = await promptOf(chief, '对照请求');
  sys = createExtensionRuntime({ store, runner, taskHost, currentProxy: async () => '' });
  runner.extensions = sys;
  await sys.start();
  const empty = await promptOf(chief, '对照请求');
  assert.ok(empty.raw === baseline.raw, '没有扩展时模型请求发生了变化');
  console.log('✓ 未安装扩展，模型请求逐字节相同', Buffer.byteLength(baseline.raw));

  await sys.install(source, {
    enabled: true, botIds: [anna.id, bob.id], rooms: [room(anna), room(bob)], settings: { secret },
  });
  const lookup = await promptOf(chief, '谁可以帮我工作？');
  assert.deepEqual(visibleTools(lookup.body), []);
  const guide = system(lookup.body);
  assert.ok(guide.includes(name) && guide.includes(anna.name) && guide.includes(bob.name));
  assert.deepEqual(visibleTools((await promptOf(guest, '问候')).body), []);
  assert.deepEqual(visibleTools((await promptOf(anna, '问候')).body), granted);
  console.log('✓ 主控只看已分配的能力摘要，未授权 Bot、隐藏工具与清单外工具不挂载');

  const responses = await Promise.all([run(anna, 'CALL-A'), run(bob, 'CALL-B')]);
  assert.ok(responses.every(r => r.ok), '两位 Bot 都应完成一次真实工具调用');
  const journal = trace();
  assert.equal(journal.length, 2, '应有两条跨进程工具调用');
  assert.equal(journal[0].pid, journal[1].pid);
  assert.notEqual(journal[0].callId, journal[1].callId);
  for (const [bot, tag] of [[anna, 'CALL-A'], [bob, 'CALL-B']]) {
    const invocation = journal.find(x => x.tag === tag);
    assert.equal(invocation?.roomId, room(bot));
    assert.equal(invocation?.botId, bot.id);
    assert.equal(invocation?.botName, bot.name);
    assert.equal(invocation?.taskRunId, null);
    const followUp = requests.find(({ body }) => {
      const last = body.messages.at(-1);
      return last.role === 'tool' && textOf(last).includes(invocation.callId);
    });
    assert.ok(followUp, '模型必须收到实际工具结果');
    assert.ok(textOf(followUp.body.messages.at(-1)).includes('已隐藏'));
  }
  console.log('✓ 两个 Bot 在同一个扩展进程并发，真实回包中的会话、身份及调用编号全部对应');

  const queued = await taskHost.tasks.submit({ requesterId: 'sdk', source: { kind: 'sdk' } }, {
    key: 'ext_session', roomId: room(anna), title: 'CALL-TASK', acceptance: ['完成核对'],
  });
  await taskHost.runtime.idle();
  assert.equal(trace().find(r => r.tag === 'CALL-TASK')?.taskRunId, queued.id);
  assert.equal(store.taskRuns.read(queued.id).taskRun.state, 'completed');
  console.log('✓ 受管工具调用绑定真实 taskRunId，负责人回复经独立评审后交付');

  for (const opts of [{ talkLane: true }, { criticLane: true }]) {
    const lane = await promptOf(anna, '隔离通道', opts);
    assert.deepEqual(visibleTools(lane.body), []);
    assert.ok(!system(lane.body).includes(name));
  }
  store.updatePolicy({ dangerous: 'deny' });
  assert.deepEqual(visibleTools((await promptOf(anna, '只读')).body), [tool('inspect')]);
  assert.ok((await run(anna, 'CALL-READ')).ok);
  assert.ok(trace().some(r => r.tag === 'CALL-READ'));
  console.log('✓ Talk 与 Critic 不挂载，普通只读会话只挂载并能执行 read');

  store.updatePolicy({ dangerous: 'allow' });
  stale = await build(anna);
  await sys.configure(id, { botIds: [bob.id] });
  assert.equal(stale.configurationCurrent(), false);
  const before = trace().length;
  await stale.session.prompt('CALL-STALE');
  assert.equal(trace().length, before, '撤权后的旧会话不能把工具调用送达扩展');
  assert.deepEqual(visibleTools((await promptOf(anna, '撤回后')).body), []);
  await sys.uninstall(id);
  assert.deepEqual(visibleTools((await promptOf(bob, '卸载后')).body), []);
  assert.ok(requests.every(({ raw }) => !raw.includes(secret)), '设置密钥进入了模型输入');
  console.log('✓ 撤权后已创建会话失效，卸载后工具不再下发，设置密钥未进入模型');
} finally {
  clearTimeout(timer);
  stale?.session?.dispose();
  await sys?.close();
  taskHost.dispose();
  runner.disposeAll();
  store.dispose();
  server.closeAllConnections();
  server.close();
}
console.log('扩展会话 6/6 通过');
