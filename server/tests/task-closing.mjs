/**
 * 2A 任务收尾端到端。真 TaskHost、PiRunner、磁盘账本和 SDK，只把模型换成回环流式服务。
 * 每个场景由同一个私聊接单，工具调用结果、下一轮提示和评审批语均从真实请求读取。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-closing-'));
const workspace = path.join(root, 'work');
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
  ORBIS_PROBE: '0', ORBIS_WATCH_CHANGES: '1', ORBIS_LESSON_REFLECT: '0', ORBIS_TASK_INTAKE: '1',
});

const write = (rel, text) => {
  const target = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return target;
};
const apply = (...refs) => ({ name: 'task_report', args: { phase: 'apply_completion', evidence: refs.map(ref => ({ ref })) } });
const passed = JSON.stringify({ verdict: 'passed', summary: '已核对交付', defects: [] });
const failed = msg => JSON.stringify({ verdict: 'failed', summary: msg, defects: [msg] });
const asText = m => typeof m.content === 'string' ? m.content : m.content.map(c => c.text ?? '').join('');
let current;
let serial = 0;
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'fixture', object: 'model' }] }));
    return;
  }
  req.setEncoding('utf8');
  let raw = '';
  for await (const part of req) raw += part;
  const { model, messages } = JSON.parse(raw);
  const review = messages.some(m => ['system', 'developer'].includes(m.role) && asText(m).includes('独立评审（Critic）通道规则'));
  const prompt = asText(messages.findLast(m => m.role === 'user'));
  const last = messages.at(-1);
  const result = last.role === 'tool' ? asText(last) : null;
  const list = review ? current.reviews : current.leads;
  const summary = prompt.includes('【主控汇总轮】');
  if (!summary && result === null) list.push(prompt);
  const choose = review ? current.review : current.lead;
  const n = list.length;
  const answer = summary ? '已汇总。' : choose({ n, prompt, result });
  const id = 'chatcmpl-' + (++serial);
  const chunk = (delta, reason) => {
    const value = { id, model, created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: reason ?? null }] };
    res.write('data: ' + JSON.stringify(value) + '\n\n');
  };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  if (typeof answer === 'string') {
    chunk({ role: 'assistant', content: answer });
    chunk({}, 'stop');
  } else {
    chunk({ role: 'assistant', tool_calls: [{ type: 'function', index: 0, id: 'call-' + serial,
      function: { name: answer.name, arguments: JSON.stringify(answer.args) } }] });
    chunk({}, 'tool_calls');
  }
  res.end('data: [DONE]\n\n');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  if (new URL(input?.url ?? input).origin !== origin) throw Error('仅允许本机测试模型');
  return realFetch(input, options);
};

const { store } = await import('../src/store.js');
const { createModelGroupStore } = await import('../src/model-groups.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { createTaskHost } = await import('../src/bootstrap/task-host.js');
const { projectTaskRun } = await import('../src/tasks/task-transport.js');
const { pathFor, metaFor } = await import('../src/attachments.js');
const modelGroups = createModelGroupStore({ memory: true });
const reg = modelGroups.upsert({
  name: 'fake', baseUrl: origin + '/v1', apiKey: 'sk-e2e', api: 'openai-completions', models: ['fixture'],
});
if (reg.error) throw Error(reg.error);
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
// 这次只测受管任务链，避免多轮夹具触发另一个后台模型消费下一条脚本响应。
runner.memoryAutoDisabled = true;
await runner.init();
if (!runner.model) runner.model = runner.resolveModel(reg.group.slugFor('fixture'));
const roomId = store.ensureDm(store.mainBot().id).id;
const artifact = [{ kind: 'artifact', description: '至少一个文件', spec: { count: 1 } }];
const expert = [{ kind: 'expert', description: '核对文案正确' }];
let seq = 0;

async function run(requirement, { lead, review = () => failed('本任务只应走机械验收'), verification = artifact, scope = '', deliverables = [] }) {
  current = { lead, review, leads: [], reviews: [] };
  const requestId = 'rq_closing_' + (++seq);
  let now = Date.now();
  const host = createTaskHost({ store, runner, clock: () => now });
  try {
    const result = await host.runtime.onUserCreate({
      requesterId: 'local', requestId, fingerprint: requestId, roomId, goal: { requirement, scope, deliverables, verification },
    });
    assert.ok(result.ok, result.text);
    const read = () => store.taskRuns.read(result.taskRunId).taskRun;
    // 只推进已排好的唤醒，不主动派发新任务。旧代码会无限重试，故设置观测上限。
    for (let i = 0; i <= 5; i++) {
      await host.runtime.idle();
      const t = read();
      if (!t.retryAt || i === 5) break;
      now = Math.max(now, t.retryAt);
      host.runtime.supervisor.notify(t.id);
    }
    const task = read();
    const attempts = task.attempts.filter(a => a.state === 'settled');
    const ids = attempts.flatMap(a => a.result.artifacts);
    return { task, attempts, ids, ...current };
  } finally {
    host.dispose();
    await runner.drainChiefSummaries();
  }
}

function completed({ task }) {
  assert.equal(task.state, 'completed', task.flags?.blockedReason || JSON.stringify(task.progress?.unmet));
  assert.ok(task.delivery, '任务完成后必须登记交付');
}
let failures = 0;
let cases = 0;
async function test(name, fn) {
  cases++;
  const deadline = setTimeout(() => { console.error('✗ 超时：' + name); process.exit(1); }, 30_000);
  try {
    await fn();
    console.log('✓ ' + name);
  } catch (error) {
    failures++;
    console.error('✗ ' + name, error.stack);
  } finally {
    clearTimeout(deadline);
  }
}


await test('两次交付同名文件，各自按任务内候选验收', async () => {
  for (const label of ['A', 'B']) {
    const out = await run('同名交付' + label, {
      lead: ({ result }) => {
        if (result !== null) return '已完成';
        write('report.md', '内容 ' + label);
        return apply('report.md');
      },
    });
    completed(out);
    assert.equal(fs.readFileSync(pathFor(out.ids[0]), 'utf8'), '内容 ' + label);
  }
});

const chatFiles = () => store.listMessages(roomId, { limit: 200 }).flatMap(m => m.attachments ?? []);
const oneReport = (...refs) => ({ result }) => result === null ? apply(...refs) : '已交付。';

await test('列出源码、out 页面与旧文件，不重复向聊天发送', async () => {
  write('src/a.py', 'print("ok")');
  write('out/site.html', '<h1>OK</h1>');
  const refs = ['src/a.py', 'out/site.html', 'report.md'];
  const before = chatFiles().length;
  const out = await run('交付三份已有文件', {
    lead: oneReport(...refs),
    verification: [{ kind: 'count', description: '交付三份文件', spec: { count: 3 } }],
  });
  completed(out);
  assert.equal(out.ids.length, 3);
  assert.deepEqual(out.ids.map(id => metaFor(id).name).sort(), ['a.py', 'report.md', 'site.html']);
  assert.equal(chatFiles().length, before);
});

await test('未登记文件的名字、要求和缺项进入下一轮，重复空申请会停', async () => {
  const out = await run('交付目标文件', { lead: oneReport('final.docx') });
  assert.ok(out.leads.length > 1, '没有反馈给负责人');
  assert.match(out.leads[1], /还缺：[^\n]*final\.docx[^\n]*100\s*MB/);
  assert.equal(out.task.state, 'blocked');
  assert.ok(!out.task.retryAt);
});

await test('单用 send_image 交付，聊天只有一份，账本引用同一张', async () => {
  write('logo.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
  const out = await run('交付图标', {
    lead: ({ result }) => {
      if (result === null) return { name: 'send_image', args: { path: 'logo.png' } };
      return result.includes('已发给用户') ? apply() : '图标已发。';
    },
  });
  completed(out);
  const sent = chatFiles().filter(f => f.name === 'logo.png');
  assert.equal(sent.length, 1);
  assert.deepEqual(out.ids, [sent[0].id]);
});

await test('已有交付但一直不申请完成，4 轮内停下并说明', async () => {
  const out = await run('整理材料', { lead: ({ n }) => {
    if (n === 1) write('stall.md', '已经写好了');
    return '继续检查。';
  } });
  assert.equal(out.ids.length, 1);
  assert.ok(out.attempts.length <= 4, '负责人仍在重跑，已经执行 ' + out.attempts.length + ' 轮');
  assert.equal(out.task.state, 'blocked');
  assert.match(out.task.flags.blockedReason, /没有申请验收/);
  assert.ok(!out.task.retryAt);
  assert.ok(out.attempts.every(a => !Object.hasOwn(a.result, 'text')));
});

await test('纯文字成果落入本次尝试，评审员可见且手机端任务投影不带正文', async () => {
  const text = '唯一文案：海风穿过午后的纸窗。';
  const out = await run('只交付一句话', {
    verification: expert,
    lead: ({ result }) => result === null ? apply() : text,
    review: ({ prompt }) => prompt.includes(text) ? passed : failed('未看到原文'),
  });
  assert.ok(out.reviews[0]?.includes(text), '评审未收到纯文字成果');
  assert.ok(!out.reviews[0].includes('缺产物本身就是缺陷'));
  completed(out);
  assert.equal(out.attempts[0].result.text, text);
  for (const includeDetail of [true, false]) {
    assert.ok(!JSON.stringify(projectTaskRun(out.task, { includeDetail })).includes(text));
  }
});

await test('甲乙甲交替执行时，回到甲的首条真实请求恢复完整任务简报', async () => {
  const sent = [];
  for (const key of ['甲', '乙', '甲']) {
    const name = '轮值' + key;
    const out = await run(name, {
      scope: '区域' + key,
      lead: ({ result }) => {
        if (result !== null) return '已生成。';
        write('shift-' + seq + '.md', name + seq);
        return apply();
      },
    });
    completed(out);
    sent.push(out.leads[0]);
  }
  for (const [i, key] of ['甲', '乙', '甲'].entries()) {
    assert.ok(sent[i].includes('任务目标：轮值' + key) && sent[i].includes('范围：区域' + key), '第' + (i + 1) + '份简报缺目标或范围');
  }
});

// 评审员只从提示拿路径，要求真实 read 工具把交付内容读回来，不能靠预知路径直接开文件。
function inspectFirstFile(proof, output) {
  return ({ prompt, result }) => {
    if (result === null) {
      const file = prompt.match(/## 本次交付的产物路径\s*\n- ([^\r\n]+)/)?.[1].trim();
      if (!file) return failed('缺文件路径');
      output.file = file;
      return { name: 'read', args: { path: file } };
    }
    output.body = result;
    return result.includes(proof) ? passed : failed('交付内容不对');
  };
}

await test('评审收到相对路径、15 条条件、2000 字说明和完整输出要求', async () => {
  const verification = Array.from({ length: 15 }, (_, i) => ({
    kind: 'expert', id: 'check-' + i, description: '核实第' + i + '项' + '内容'.repeat(162) + '尾部' + i,
  }));
  const scope = '甲'.repeat(1997) + '末尾字';
  const output = {};
  const out = await run('请核对详细说明', {
    verification, scope,
    lead: ({ result }) => {
      if (result !== null) return '文件已交。';
      write('reports/long.md', 'UNIQUE_LONG_BODY');
      return apply('long.md');
    },
    review: inspectFirstFile('UNIQUE_LONG_BODY', output),
  });
  const prompt = out.reviews[0];
  assert.ok(prompt?.includes(scope), '评审说明被截断');
  for (const v of verification) assert.ok(prompt.includes(v.description), '评审条件被截断 ' + v.id);
  assert.ok(prompt.includes('输出要求') && prompt.includes('defects'), '评审缺输出要求');
  assert.equal(output.file?.replaceAll('\\', '/'), 'reports/long.md');
  assert.ok(output.body?.includes('UNIQUE_LONG_BODY'), 'read 未读到交付物正文');
  completed(out);
  assert.equal(out.task.expertReviews.length, 15);
});

await test('原文件被改写时评审实际打开存档路径', async () => {
  const output = {};
  let changed = false;
  const onChange = ev => {
    if (changed || ev.t !== 'taskRun.updated' || ev.taskRun.state !== 'verifying') return;
    write('replace.md', '已覆盖，错误版本');
    changed = true;
  };
  runner.bus.on('event', onChange);
  try {
    const out = await run('核验存档', {
      verification: expert,
      lead: ({ result }) => {
        if (result !== null) return '完成。';
        write('replace.md', 'UNIQUE_ARCHIVED_BODY');
        return apply('replace.md');
      },
      review: inspectFirstFile('UNIQUE_ARCHIVED_BODY', output),
    });
    assert.ok(changed, '没有模拟改写');
    assert.ok(output.file && path.isAbsolute(output.file), '没有使用附件存档的绝对路径');
    assert.equal(path.normalize(output.file), path.normalize(pathFor(out.ids[0])));
    assert.ok(output.body?.includes('UNIQUE_ARCHIVED_BODY'), 'read 未读到原始存档内容');
    completed(out);
  } finally {
    runner.bus.off('event', onChange);
  }
});

const evidenceChecks = [
  { id: 'ci', kind: 'test', description: '提供测试输出', spec: { id: 'local-unit' } },
  { id: 'receipt', kind: 'receipt', description: '提供回执', spec: { count: 1 } },
];
await test('缺少自动检查器的测试与回执条件交给独立评审，要求打开证据', async () => {
  const output = {};
  const proof = 'local-unit: 3/3 passed, receipt: fake-local-42';
  const out = await run('核验两类证据', {
    verification: evidenceChecks,
    lead: ({ result }) => {
      if (result !== null) return '已交付。';
      write('proof.txt', proof);
      return apply('proof.txt');
    },
    review: inspectFirstFile(proof, output),
  });
  assert.ok(out.reviews.length, '没有调用评审');
  assert.ok(out.reviews[0].includes('没有自动检查') && out.reviews[0].includes('回执'));
  assert.ok(output.body?.includes(proof), '没有核对真实文件');
  completed(out);
  assert.deepEqual(out.task.expertReviews.map(v => v.conditionId).sort(), ['ci', 'receipt']);
});

await test('只口头宣称测试通过，评审退回，缺陷回到负责人', async () => {
  const out = await run('核实测试结果', {
    verification: [evidenceChecks[0]],
    lead: ({ result }) => result === null ? apply() : '我保证测试通过。',
    review: () => failed('缺可核验的测试输出，需补原始结果'),
  });
  assert.ok(out.reviews.length, '没有调用评审');
  assert.ok(out.leads.slice(1).some(text => text.includes('需补原始结果')), '缺陷没有送达负责人');
  assert.equal(out.task.state, 'blocked');
});

await test('相对路径、绝对路径、文件名、文件名加说明或纯文字均能交付', async () => {
  const references = ['reports/relative.md', path.join(workspace, 'reports', 'absolute.md'),
    'basename.md', '请查看附上的 noted.md，谢谢。', '材料已经备好'];
  for (const [index, ref] of references.entries()) {
    const name = ['relative', 'absolute', 'basename', 'noted', 'implicit'][index] + '.md';
    const out = await run('引用写法' + index, {
      lead: ({ result }) => {
        if (result !== null) return '已提交。';
        write('reports/' + name, '写法' + index);
        return apply(ref);
      },
    });
    completed(out);
    assert.deepEqual(out.attempts[0].result.completionSelection, [ref], '申请原文须保留');
    assert.deepEqual(out.ids.map(id => metaFor(id).name), [name]);
  }
});

await test('同名异目录不能顶替，返工申请只复用本任务已登记的同内容文件', async () => {
  write('case/a.py', 'print(11)');
  const out = await run('按目录交付', {
    lead: ({ n, result }) => {
      if (result !== null) return '已提交。';
      if (n === 1) return apply('case/a.py', 'missing/a.py');
      return apply('case/a.py');
    },
  });
  completed(out);
  assert.equal(out.attempts.length, 2);
  assert.match(out.leads[1], /还缺：[^\n]*missing\/a\.py/);
  assert.equal(out.ids.length, 2);
  assert.equal(out.ids[0], out.ids[1]);
});

await test('目录外、父目录引用和出界链接不能作为交付物', async () => {
  const outside = path.join(root, 'other');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'external.py'), 'private');
  fs.symlinkSync(outside, path.join(workspace, 'redirect'), 'junction');
  const out = await run('禁止跨目录', {
    lead: oneReport(path.join(outside, 'external.py'), '../other/external.py', 'redirect/external.py'),
  });
  assert.equal(out.task.state, 'blocked');
  assert.equal(out.ids.length, 0);
  assert.ok(out.leads[1]?.includes('external.py'), '应报告未登记，而非默默忽略');
});

await test('首轮未给证据，按独立评审要求补齐测试输出和回执后通过', async () => {
  const output = {};
  const proof = 'local-unit: 9/9 passed, receipt: fake-local-9';
  const inspect = inspectFirstFile(proof, output);
  const out = await run('核验补交的测试和回执', {
    verification: evidenceChecks,
    lead: ({ n, result }) => {
      if (result !== null) return '已交付。';
      if (n === 1) return apply();
      write('second-proof.txt', proof);
      return apply('second-proof.txt');
    },
    review: input => input.prompt.includes('## 本次交付的产物路径')
      ? inspect(input) : failed('请补齐两项原始证据'),
  });
  assert.equal(out.reviews.length, 2);
  assert.ok(out.leads[1]?.includes('请补齐两项原始证据'));
  assert.ok(output.body?.includes(proof));
  completed(out);
  assert.deepEqual(out.task.expertReviews.filter(r => r.verdict === 'passed').map(r => r.conditionId).sort(), ['ci', 'receipt']);
});

await test('同名任务按范围切换，交付超长正文只保留有截断标记的前 8000 字以内', async () => {
  const sent = [];
  for (const name of ['甲店', '乙店', '甲店']) {
    const text = name + '营业记录' + '行'.repeat(8100) + '超出部分';
    const outcome = await run('运营日报', {
      scope: name, verification: expert,
      lead: ({ result }) => result === null ? apply() : text,
      review: ({ prompt }) => prompt.includes(name + '营业记录') && !prompt.includes('超出部分')
        ? passed : failed('未收到正确的交付内容'),
    });
    sent.push(outcome.leads[0]);
    const stored = outcome.attempts[0].result.text;
    assert.ok(stored?.length <= 8000 && stored.length > 7900);
    assert.match(stored, /截断/);
    assert.ok(outcome.reviews[0].includes(stored) && outcome.reviews[0].includes('输出要求'));
    completed(outcome);
  }
  assert.ok(sent[1].includes('任务目标：运营日报') && sent[1].includes('范围：乙店'));
  assert.ok(sent[2].includes('任务目标：运营日报') && sent[2].includes('范围：甲店'));
});

runner.disposeAll();
console.log(`任务收尾端到端 ${cases - failures}/${cases} 通过`);
// 和 real-sdk-lanes 一样，避免 Windows 上 keep-alive 连接的 close 回调与进程退出竞态。
process.exit(failures ? 1 : 0);
