/** 真实扩展 → 任务服务 → 受管执行 → 评审 → 交换目录。只让另一个 Bot 的脚本生成 CSV。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-managed-output-')));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
const workspace = path.join(root, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, { HOME: root, APPDATA: root, LOCALAPPDATA: root, USERPROFILE: root, TMP: root, TEMP: root,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_HOME: path.join(root, 'data'), ORBIS_WORKSPACE: workspace,
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0', ORBIS_TASK_INTAKE: '1' });
const { installChildEnvScrub } = await import('../src/child-env.js');
installChildEnvScrub();
const { store } = await import('../src/store.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { createTaskHost } = await import('../src/bootstrap/task-host.js');
const { createModelGroupStore } = await import('../src/model-groups.js');
const { createExtensionRuntime } = await import('../src/extensions/runtime.js');
const names = ['plain', 'named'];
for (const name of names) {
  fs.writeFileSync(path.join(workspace, name + '-read.cjs'), `
    const fs = require('node:fs');
    fs.writeFileSync('${name}.signal', 'ready');
    const end = Date.now() + 15000;
    const timer = setInterval(() => {
      if (!fs.existsSync('${name}.csv') && Date.now() < end) return;
      clearInterval(timer);
      console.log(fs.existsSync('${name}.csv') ? 'overlap' : 'timeout');
    }, 30);
  `);
  fs.writeFileSync(path.join(workspace, name + '-export.cjs'),
    "require('node:fs').writeFileSync('" + name + ".csv','outside');");
}

let scenario, serial = 0, overlapping;
const reviews = [];
const value = m => typeof m.content === 'string' ? m.content : m.content.map(p => p.text ?? '').join('');
const fake = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const { model, messages } = JSON.parse(raw);
  const pos = messages.findLastIndex(m => m.role === 'user');
  const last = value(messages[pos]);
  const review = messages.some(m => ['system','developer'].includes(m.role) && value(m).includes('独立评审（Critic）'));
  const calls = messages.slice(pos + 1).flatMap(m => m.tool_calls ?? []).map(t => t.function.name);
  const call = (name, params) => ({ tool_calls: [{ index: 0, type: 'function', id: 'call_' + serial,
    function: { name, arguments: JSON.stringify(params) } }] });
  const id = 'chatcmpl-' + ++serial;
  let delta;
  if (review) {
    reviews.push(last);
    delta = { content: JSON.stringify({ verdict: 'passed', summary: '放行以验证宿主边界', defects: [] }) };
  } else if (last.includes('OUTSIDE_EXPORT')) {
    delta = calls.length ? { content: 'exported' } : call('bash', { command: 'node ' + scenario + '-export.cjs' });
  } else if (last.includes('任务目标：')) {
    if (!calls.length) delta = call('bash', { command: 'node ' + scenario + '-read.cjs' + (scenario === 'named' ? ' named.csv' : '') });
    else if (!calls.includes('task_report')) {
      overlapping = value(messages.at(-1)).includes('overlap');
      delta = call('task_report', { phase: 'apply_completion', evidence: [] });
    } else delta = { content: 'REPLY_' + scenario };
  } else delta = { content: '已收到' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (d, finish_reason) => res.write('data: ' + JSON.stringify({ model, id, object: 'chat.completion.chunk',
    created: 1, choices: [{ index: 0, delta: d, finish_reason }] }) + '\n\n');
  send({ role: 'assistant', ...delta }, null);
  send({}, delta.tool_calls ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + fake.address().port;
const local = globalThis.fetch;
globalThis.fetch = (url, opts) => {
  assert.equal(new URL(url?.url ?? url).origin, origin);
  return local(url, opts);
};
const modelGroups = createModelGroupStore({ memory: true });
modelGroups.seedBuiltin({ id: 'mg_local', name: '测试', baseUrl: origin + '/v1', apiKey: 'fixture',
  api: 'openai-completions', models: ['fixture'] });
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
runner.memoryAutoDisabled = true;
await runner.init();
const host = createTaskHost({ store, runner });
const ext = createExtensionRuntime({ store, runner, taskHost: host, currentProxy: async () => '' });
runner.extensions = ext;
const outside = store.ensureDm(store.createBot({ name: '甲', persona: '导出' }).id);
const chief = store.mainBot();
const owner = store.createBot({ name: '乙', persona: '文字' });
const room = store.createGroup({ name: '乙部门', botIds: [owner.id], leadBotId: owner.id });
const dir = path.join(root, 'sample');
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'orbis-extension.json'), JSON.stringify({
  protocol: 1, id: 'scope', name: '核对', main: 'main.mjs', version: '1.0.0',
  permissions: ['tasks'], tools: { task: { effect: 'write', title: '任务' } },
}));
fs.writeFileSync(path.join(dir, 'main.mjs'), `
  import {defineExtension} from 'orbis-agent/extension';
  defineExtension({tools: {task: {description:'任务',input:{type:'object'},run:({id,input},ctx)=>
    id ? ctx.tasks.get(id) : ctx.tasks.submit(input)}}});
`);
try {
  await ext.start();
  await ext.install(dir, { enabled: true, botIds: [chief.id], rooms: [room.id] });
  const tool = ext.bind({ roomId: store.ensureDm(chief.id).id, botId: chief.id, isChief: true }).tools[0];
  const execute = async params => {
    const reply = await tool.execute('t' + serial, params);
    assert.ok(!reply.isError, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  for (const name of names) {
    await test('文字任务不能拿到其他脚本的文件：' + name, { timeout: 40000 }, async () => {
      scenario = name;
      reviews.length = 0;
      overlapping = false;
      const file = name + '.csv';
      const { id } = await execute({ input: { roomId: room.id, key: name, title: '仅回复文字 ' + name,
        deliverables: [], acceptance: ['有一行文字'] } });
      const signal = path.join(workspace, name + '.signal');
      for (const until = Date.now() + 12000; !fs.existsSync(signal) && Date.now() < until;) await sleep(30);
      assert.ok(fs.existsSync(signal), '等待脚本未启动');
      await runner.send(outside.id, 'OUTSIDE_EXPORT ' + name);
      await host.runtime.idle();
      const view = await execute({ id });
      assert.equal(view.state, 'completed', JSON.stringify(view));
      assert.ok(overlapping, '未形成并行');
      assert.equal(fs.readFileSync(path.join(workspace, file), 'utf8'), 'outside');
      const has = r => store.listMessages(r.id).some(m => m.attachments?.some(a => a.name === file));
      const attempts = store.taskRuns.read(id).taskRun.attempts;
      assert.deepEqual({ writer: has(outside), wrongRoom: has(room), refs: attempts.flatMap(a => a.result?.artifacts ?? []),
        reviewer: reviews.some(t => t.includes(file)), copies: view.result.files.map(f => f.name) },
      { writer: true, wrongRoom: false, refs: [], reviewer: false, copies: [] });
      assert.ok(reviews.length > 0);
    });
  }
} finally {
  await ext.close();
  host.dispose(); runner.disposeAll(); store.dispose();
  fake.closeAllConnections(); fake.close();
}
