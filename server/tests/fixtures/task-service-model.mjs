/** 服务接口的独立测试环境。只提供本地流式响应，不替换 TaskHost、PiRunner 或存储。 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-task-service-'));
const workspace = path.join(root, 'workspace');
const agent = path.join(root, 'agent');
for (const dir of [workspace, agent]) fs.mkdirSync(dir);
process.once('exit', () => fs.rmSync(root, { force: true, recursive: true, maxRetries: 4 }));
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
  PI_CODING_AGENT_DIR: agent, ORBIS_HOME: path.join(root, 'data'), ORBIS_WORKSPACE: workspace,
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0', ORBIS_TASK_INTAKE: '1',
});

const text = message => typeof message.content === 'string' ? message.content
  : message.content.map(c => c.text ?? '').join('');
const answer = '本周两则反馈见交付文件。';
const file = 'report.py';
const content = 'print("task-service proof")';
fs.writeFileSync(path.join(workspace, file), content);
const leads = [];
const reviews = [];
let serial = 0;
let gate = null;
let claimedFile = file;
let draftWrites = [];
const mockModel = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture', object: 'model' }] }));
    return;
  }
  req.setEncoding('utf8');
  let raw = '';
  for await (const part of req) raw += part;
  const { model, messages } = JSON.parse(raw);
  const prompt = text(messages.findLast(m => m.role === 'user'));
  const review = messages.some(m => ['system', 'developer'].includes(m.role) && text(m).includes('独立评审（Critic）通道规则'));
  const id = 'chatcmpl-' + (++serial);
  const chunk = (delta, reason = null) => {
    const value = { id, model, created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: reason }] };
    res.write('data: ' + JSON.stringify(value) + '\n\n');
  };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  if (review) {
    reviews.push(prompt);
    const valid = prompt.includes(answer);
    chunk({ role: 'assistant', content: JSON.stringify(valid
      ? { verdict: 'passed', summary: '已看到执行者原文', defects: [] }
      : { verdict: 'failed', summary: '没有交付正文', defects: ['补交正文'] }) });
    chunk({}, 'stop');
  } else if (draftWrites.length && !prompt.includes('【主控汇总轮】')) {
    // 通过 Pi 的真实工具写入，生产代码据此确认自动附件的归属。
    const next = draftWrites.shift();
    chunk({ role: 'assistant', tool_calls: [{ type: 'function', index: 0, id: 'call-' + serial,
      function: { name: 'write', arguments: JSON.stringify(next) } }] });
    chunk({}, 'tool_calls');
  } else if (prompt.includes('【主控汇总轮】') || (messages.at(-1).role === 'tool'
      && messages.at(-2)?.tool_calls?.[0]?.function.name !== 'write')) {
    chunk({ role: 'assistant', content: answer });
    chunk({}, 'stop');
  } else {
    leads.push(prompt);
    if (gate) await gate;
    const args = { phase: 'apply_completion', evidence: [{ ref: claimedFile }] };
    chunk({ role: 'assistant', tool_calls: [{ type: 'function', index: 0, id: 'call-' + serial,
      function: { name: 'task_report', arguments: JSON.stringify(args) } }] });
    chunk({}, 'tool_calls');
  }
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve => mockModel.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + mockModel.address().port;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  if (new URL(input?.url ?? input).origin !== origin) throw Error('只允许本机测试模型');
  return realFetch(input, options);
};

export { root, workspace, origin, realFetch, leads, reviews, answer, file, content };
export function stopModel() {
  mockModel.closeAllConnections();
  mockModel.close();
}
export function holdModel() {
  let release;
  gate = new Promise(resolve => { release = resolve; });
  return () => { gate = null; release(); };
}
export function setClaimedFile(name = file, writes = []) {
  claimedFile = name;
  draftWrites = [...writes];
}
