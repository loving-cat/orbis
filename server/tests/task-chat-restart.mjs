/** 普通聊天派给已有部门的任务在独立评审时强制结束，冷启动后只补评审与交付。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const child = process.argv[2] === 'worker';
const root = child ? process.argv[3] : fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-chat-review-'));
const dataDir = path.join(root, 'data');
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root, ORBIS_HOME: dataDir,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_WORKSPACE: path.join(root, 'workspace'),
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0', ORBIS_TASK_INTAKE: '1',
});
const listen = async origin => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    assert.equal(new URL(url?.url ?? url).origin, origin);
    return realFetch(url, options);
  };
  const { store } = await import('../src/store.js');
  const { PiRunner } = await import('../src/pi-runner.js');
  const { createTaskHost } = await import('../src/bootstrap/task-host.js');
  const { createModelGroupStore } = await import('../src/model-groups.js');
  const modelGroups = createModelGroupStore({ memory: true });
  modelGroups.seedBuiltin({ id: 'mg_test', name: 'fake', baseUrl: origin + '/v1', apiKey: 'fixture',
    api: 'openai-completions', models: ['local'] });
  const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
  runner.memoryAutoDisabled = true;
  await runner.init();
  return { store, runner, host: createTaskHost({ store, runner }) };
};

if (child) {
  const { store, host } = await listen(process.argv[4]);
  const { createRequestScope, admitFirstTask } = await import('../src/coordination/task-admission.js');
  const { createRequestReceipts } = await import('../src/tasks/task-request-receipts.js');
  const lead = store.createBot({ name: '编辑', persona: '写文案' });
  const peer = store.createBot({ name: '同事', persona: '归纳' });
  const dept = store.createGroup({ name: '运营部', botIds: [lead.id, peer.id], leadBotId: lead.id });
  const room = store.ensureDm(store.mainBot().id);
  store.saveNow(); // 这里模拟已有聊天，首次建单断电另有专门测试。
  const scope = createRequestScope({ requesterId: 'local', requestId: 'from_chat', roomId: room.id, text: '让运营部写一句欢迎词' });
  const receipts = createRequestReceipts({ dir: path.join(dataDir, 'task-requests') });
  const out = await admitFirstTask({
    store, taskRuns: store.taskRuns, receipts, scope,
    proposal: { kind: 'accept_task', routing: { type: 'existing', departmentId: dept.id },
      goal: { requirement: '写一句欢迎词', verification: [{ kind: 'expert', description: '表达欢迎' }] } },
  });
  assert.ok(out.ok, out.text);
  assert.equal(out.outcome, 'existing');
  host.runtime.supervisor.notify(out.taskRunId);
} else {
  const reviewing = Promise.withResolvers();
  let leads = 0, reviews = 0, n = 0;
  const model = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const { messages, model } = JSON.parse(body);
    const critic = messages.some(m => ['system', 'developer'].includes(m.role)
      && JSON.stringify(m.content).includes('独立评审（Critic）通道规则'));
    if (critic && ++reviews === 1) { reviewing.resolve(); return; }
    const report = messages.at(-1).role === 'tool';
    const summary = JSON.stringify(messages.at(-1).content).includes('【主控汇总轮】');
    const tool = !critic && !report && !summary;
    if (tool) leads++;
    const id = 'chatcmpl-' + (++n);
    const delta = tool ? { tool_calls: [{ type: 'function', index: 0, id: 'call-' + n, function: {
      name: 'task_report', arguments: JSON.stringify({ phase: 'apply_completion' }),
    } }] } : { content: critic ? JSON.stringify({ verdict: 'passed', summary: '已核实欢迎词', defects: [] }) : '欢迎来到这里！' };
    const chunk = (data, finish_reason) => 'data: ' + JSON.stringify({
      id, model, object: 'chat.completion.chunk', choices: [{ index: 0, delta: data, finish_reason }],
    }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk({ role: 'assistant', ...delta }, null) + chunk({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + model.address().port;
  const worker = spawn(process.execPath, [import.meta.filename, 'worker', root, origin], {
    stdio: ['ignore', 'ignore', 'inherit'], env: process.env, windowsHide: true,
  });
  const exited = once(worker, 'exit');
  const timer = setTimeout(() => reviewing.reject(Error('等待独立评审超时')), 30_000);
  let runtime;
  try {
    await Promise.race([reviewing.promise, exited.then(() => { throw Error('评审前进程退出'); })]);
    assert.ok(worker.kill('SIGKILL'));
    await exited;
    runtime = await listen(origin);
    const { host, store } = runtime;
    const [run] = store.taskRuns.listAll().taskRuns;
    assert.equal(run.state, 'verifying');
    assert.equal(run.source, undefined);
    assert.equal(run.owner.roomKind, 'group');
    await host.recover();
    await host.runtime.idle();
    const done = store.taskRuns.read(run.id).taskRun;
    assert.equal(done.state, 'completed');
    assert.ok(done.delivery);
    assert.equal(done.attempts.length, 1);
    assert.equal(leads, 1);
    assert.equal(reviews, 2);
    await runtime.runner.drainChiefSummaries();
    console.log('PASS 聊天部门任务评审中断后重启，负责人 1 次，评审 2 次，交付 1 份');
  } finally {
    clearTimeout(timer);
    if (worker.exitCode == null && worker.signalCode == null) { worker.kill('SIGKILL'); await exited; }
    runtime?.host.dispose();
    runtime?.runner.disposeAll();
    runtime?.store.dispose();
    model.closeAllConnections();
    model.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
