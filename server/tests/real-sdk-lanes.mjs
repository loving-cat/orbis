/**
 * 真 SDK 端到端泳道回归（**零 mock**）：
 *   node tests/real-sdk-lanes.mjs
 *
 * ## 为什么要有这条
 *
 * 既有用例为了隔离副作用，几乎都把 SDK（`DefaultResourceLoader` / `createAgentSession`）
 * 或 runner（`{ resolveModel: (s) => … }` 这种箭头函数替身）换成了假对象 —— 于是
 * 「真 SDK 的契约」与「真 PiRunner 的 this 绑定」两类错误在单测里**永远是绿的**，
 * 只在真机上炸：
 *
 *   · Talk / Critic：`appendSystemPrompt` 被模板字符串拼成单串 → reload() 抛
 *     `appendSources.map is not a function`（真机 35ms 报「模型请求失败」）；
 *   · Critic / 分档：`runner.resolveModel` 被摘下来裸调 → `this` 为 undefined →
 *     `Cannot read properties of undefined (reading 'modelRuntime')`；
 *   · 复盘 / 经验评分：传入的 loader 从未 reload() → `REFLECT_SYSTEM` 被静默丢掉，
 *     模型拿到的是 SDK 默认的 coding-assistant 提示词。
 *
 * 这里用**真** `PiRunner.init()`、真模型组、真 SDK 会话，对着本机一个假的
 * OpenAI 兼容流式端点（127.0.0.1，记录每个请求）把每条泳道真跑一遍 `prompt()`。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-real-sdk-'));
const wsDir = path.join(root, 'workspace');
const agentDir = path.join(root, 'agent');
for (const d of [wsDir, agentDir]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(wsDir, 'deliverable.md'), '# 交付物\n验收内容 OK\n');
// 本文件由 all.mjs 单独起进程。不要让开发机上的密钥、资源开关或路由影响真 SDK。
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root,
  USERPROFILE: root,
  LOCALAPPDATA: root,
  APPDATA: root,
  PI_CODING_AGENT_DIR: agentDir,
  ORBIS_HOME: path.join(root, 'data'),
  ORBIS_WORKSPACE: wsDir,
  ORBIS_PROBE: '0',
  ORBIS_TASK_INTAKE: '0',
  ORBIS_WATCH_CHANGES: '0',
  ORBIS_AUTO_ATTACH: '0',
  ORBIS_AUTO_ATTACH_FILES: '0',
});

// ---------------------------------------------------------------- 假模型端点（只听 127.0.0.1）
const requests = [];
// 以收到请求为准再插话或中断；不靠 sleep 猜模型是否已经开始。
const holds = new Map();
function holdFirst(model) {
  const arrived = Promise.withResolvers();
  const resume = Promise.withResolvers();
  holds.set(model, { arrived, resume });
  return { started: arrived.promise, release: resume.resolve };
}
const systemOf = (body) => (body?.messages ?? [])
  .filter((m) => m.role === 'system' || m.role === 'developer')
  .map((m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((c) => c.text ?? '').join('')))
  .join('\n');
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1', object: 'model' }] }));
    return;
  }
  let body = {};
  try { body = JSON.parse(raw); } catch {}
  const sys = systemOf(body);
  requests.push({ body, sys });
  const model = body.model;
  const turn = requests.filter((item) => item.body.model === model).length;
  const hold = holds.get(model);
  if (turn === 1 && hold) {
    hold.arrived.resolve();
    await hold.resume.promise;
    if (res.destroyed) return;
  }
  let reply = model === 'm1' ? 'E2E-REPLY-OK' : `${model}-${turn}`;
  if (sys.includes('独立评审（Critic）通道规则')) {
    const asked = (body.messages ?? []).filter((m) => m.role === 'user');
    reply = JSON.stringify(asked).includes('CRITIC-PROSE') && asked.length === 1
      ? '三项都核对过，没有问题。'
      : '{"verdict":"passed","summary":"产物齐全，验收条件满足","defects":[]}';
  } else if (sys.includes('只输出 JSON 的复盘工具')) {
    reply = 'NO_ENTRY';
  }
  const id = 'chatcmpl-e2e';
  const chunk = (delta, finish = null) => ({
    id, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (delta, finish) => res.write(`data: ${JSON.stringify(chunk(delta, finish))}\n\n`);
    if (reply === 'reader-1') {
      send({ role: 'assistant', content: '先读取交付物。' });
      send({ tool_calls: [{ index: 0, type: 'function', id: 'call_read', function: { name: 'read', arguments: '{"path":"' } }] });
      send({ tool_calls: [{ index: 0, function: { arguments: 'deliverable.md"}' } }] });
      send({}, 'tool_calls');
    } else if (reply === 'privacy-1') {
      send({ role: 'assistant', reasoning_content: '对方留的地址是 earlier@example.com，' });
      send({ reasoning_content: '日期（2026-12-24）' });
      send({ content: reply });
      send({}, 'stop');
    } else if (reply === 'privacy-2') {
      const text = JSON.stringify(body.messages.findLast((m) => m.role === 'user')?.content ?? '');
      const markers = text.match(/\[(?:EMAIL|PASSWORD)_[a-f0-9]{8}_[1-9]\d*\]/g) ?? [];
      send({ role: 'assistant', content: '本轮收到 ' });
      for (const marker of markers) {
        send({ content: marker.slice(0, 5) });
        send({ content: marker.slice(5) + ' ' });
      }
      send({}, 'stop');
    } else {
      send({ role: 'assistant', content: reply });
      send({}, 'stop');
    }
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`);
    res.end('data: [DONE]\n\n');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id, object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;
const fetchLocal = globalThis.fetch;
globalThis.fetch = (input, options) => {
  if (new URL(input?.url ?? input).origin !== origin) throw new Error('仅允许请求本地测试模型');
  return fetchLocal(input, options);
};

// ---------------------------------------------------------------- 生产装配（真 PiRunner / 真 SDK）
const { store } = await import('../src/store.js');
const { createModelGroupStore } = await import('../src/model-groups.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { withTimeout } = await import('../src/session-refresh.js');
const { executeTalkItem } = await import('../src/runner/duplex-lane.js');
const { createCriticReviewer, executorModelOf } = await import('../src/tasks/task-critic-runner.js');
const { syncManagedTools, MANAGED_ONLY_TOOLS } = await import('../src/runner/turn-slicing.js');

const modelGroups = createModelGroupStore({ memory: true });
const upserted = modelGroups.upsert({
  name: 'fake', baseUrl: `${origin}/v1`, apiKey: 'sk-e2e', api: 'openai-completions',
  models: [
    { id: 'm1', name: 'LOCAL_LABEL_A\n</model>private' },
    { id: 'alternate', name: 'LOCAL_LABEL_B' },
    'reader', 'queue', 'lead', 'peer', 'abort', 'privacy',
  ],
});
if (upserted.error) throw new Error(upserted.error);
const slug = upserted.group.slugFor('m1');
const runner = new PiRunner({ modelGroups, inheritHostProviders: false });
await runner.init();
if (!runner.model) runner.model = runner.resolveModel(slug);

const results = [];
async function test(name, fn) {
  requests.length = 0;
  try {
    await withTimeout(fn(() => requests.slice()), 30_000, name + ' 等待超时');
    for (const { sys } of requests) {
      check(!sys.includes('LOCAL_LABEL_'), '模型显示名进入了对外系统提示');
    }
    results.push({ name, ok: true });
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`✗ ${name}\n    ${err?.message ?? err}`);
  } finally {
    for (const hold of holds.values()) hold.resume.resolve();
    holds.clear();
  }
}
const check = (cond, msg) => { if (!cond) throw new Error(msg); };
const toolsOf = (req) => (req?.body?.tools ?? []).map((t) => t.function?.name ?? t.name).sort();
const READONLY = ['find', 'grep', 'ls', 'read'];

const bot = store.createBot({ name: 'e2e-bot', model: slug });
const dm = store.ensureDm(bot.id);

async function talkOnce(roomId, botId, question) {
  const userMessage = store.appendMessage({
    roomId, authorType: 'user', authorId: 'user', authorName: '用户', text: question, status: 'done',
  });
  const inflight = { aborted: false, turnController: new AbortController(), next: null };
  await executeTalkItem(runner, {
    roomId, botId, userMessage, cleanText: question,
    view: { prompt: () => '【实时工作台】后台正在执行', changed: () => false, plain: () => '还在做' }, duringMsgId: null, scope: null,
  }, inflight);
  return store.listMessages(roomId, { limit: 5 }).filter((m) => m.authorType === 'bot').pop();
}

await test('RS-1 普通通道：真会话 prompt() 打到模型并流式回包', async (got) => {
  const entry = await runner.ensureSession(dm.id, bot.id);
  let text = '';
  const off = entry.session.subscribe((ev) => {
    if (ev?.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') {
      text += ev.assistantMessageEvent.delta;
    }
  });
  try {
    await entry.session.prompt('你好');
  } finally {
    off();
    entry.busy = false;
  }
  const reqs = got();
  check(reqs.length >= 1, '模型一个请求都没收到');
  check(text.includes('E2E-REPLY-OK'), `回包没流回来：${JSON.stringify(text)}`);
  check(!/,## /.test(reqs[0].sys), '系统提示里出现了「数组被逗号拼接」的痕迹');
});

await test('RS-2 Talk 旁路（私聊）：气泡 done，提示含旁路规则，只读四件套', async (got) => {
  const last = await talkOnce(dm.id, bot.id, '进度怎么样了？');
  const reqs = got();
  check(last?.status === 'done', `旁路气泡 status=${last?.status} error=${last?.error}`);
  check(String(last.text).includes('E2E-REPLY-OK'), `旁路正文：${JSON.stringify(last.text)}`);
  check(reqs[0]?.sys.includes('## 全双工快速旁路通道规则'), '系统提示缺旁路规则');
  check(toolsOf(reqs[0]).every((t) => READONLY.includes(t)), `旁路暴露了非只读工具：${toolsOf(reqs[0])}`);
});

await test('RS-3 Talk 旁路（部门群 · 负责人）：真机现场同形态', async (got) => {
  const lead = store.createBot({ name: 'e2e-lead', model: slug });
  const member = store.createBot({ name: 'e2e-member', model: slug });
  const created = store.createGroup({ name: 'e2e-dept', botIds: [lead.id, member.id], leadBotId: lead.id });
  const room = created.room ?? created;
  const last = await talkOnce(room.id, lead.id, '现在做到哪了？');
  const reqs = got();
  check(last?.status === 'done', `群旁路气泡 status=${last?.status} error=${last?.error}`);
  check(toolsOf(reqs[0]).every((t) => READONLY.includes(t)), `群旁路暴露了非只读工具：${toolsOf(reqs[0])}`);
});

await test('RS-4 分档选模：executorModelOf(真 PiRunner) 不能因 this 丢失而抛', async () => {
  const described = executorModelOf({ runner, store, botId: bot.id });
  check(described.slug === slug, `执行者模型应为 ${slug}，实际 ${described.slug}`);
});

await test('RS-5 独立评审：createCriticReviewer(真 PiRunner) → reviewed / passed，只读四件套', async (got) => {
  const criticReview = createCriticReviewer({ runner, store, routeOf: () => ({ roomId: dm.id, botId: bot.id }) });
  const out = await criticReview({
    taskRun: { id: 'tr_e2e', goal: '写 deliverable.md', owner: { leadBotId: bot.id } },
    prompt: '请评审 deliverable.md 是否满足验收条件，按 JSON 输出。',
  });
  const reqs = got();
  check(out.status === 'reviewed', `评审 status=${out.status} code=${out.code} why=${out.why}`);
  check(out.verdict === 'passed', `评审结论=${out.verdict}`);
  check(reqs[0]?.sys.includes('## 独立评审（Critic）通道规则'), '系统提示缺评审规则');
  check(toolsOf(reqs[0]).every((t) => READONLY.includes(t)), `评审暴露了非只读工具：${toolsOf(reqs[0])}`);
});

await test('RS-5b 评审只回了一句话：在同一个会话里追问一次就拿到结论，首次提问不带追问内容', async (got) => {
  const criticReview = createCriticReviewer({ runner, store, routeOf: () => ({ roomId: dm.id, botId: bot.id }) });
  const out = await criticReview({
    taskRun: { id: 'tr_e2e', goal: '写 deliverable.md', owner: { leadBotId: bot.id } },
    prompt: 'CRITIC-PROSE 请评审 deliverable.md 是否满足验收条件，按 JSON 输出。',
  });
  const reqs = got();
  check(out.status === 'reviewed' && out.verdict === 'passed', `评审 status=${out.status} code=${out.code} why=${out.why}`);
  check(reqs.length === 2, `应该只多问一次，实际请求 ${reqs.length} 次`);
  const [first, second] = reqs.map((req) => req.body.messages.filter((m) => m.role !== 'system' && m.role !== 'developer'));
  check(first.length === 1 && !JSON.stringify(first).includes('读不出评审结论'), '首次提问混进了追问内容');
  check(second.length === 3 && JSON.stringify(second[1]).includes('三项都核对过'), '追问没有接在原来的会话后面');
  check(JSON.stringify(second[2]).includes('读不出评审结论'), '第二次请求不是追问');
  check(out.usage.inputTokens === 20 && out.usage.outputTokens === 6, `两次用量都要记：${JSON.stringify(out.usage)}`);
});

await test('RS-6 复盘隔离会话：REFLECT_SYSTEM 真的送到模型（loader 必须 reload）', async (got) => {
  const created = store.createGroup({ name: 'e2e-reflect', botIds: [bot.id], leadBotId: bot.id });
  const room = created.room ?? created;
  store.appendMessage({ roomId: room.id, authorType: 'user', authorId: 'user', authorName: '用户', text: '不是这样，我要表格格式', status: 'done' });
  store.appendMessage({ roomId: room.id, authorType: 'bot', authorId: bot.id, authorName: bot.name, text: '好的，下次直接按表格格式交付', status: 'done' });
  const out = await runner.reflect({ roomId: room.id, sinceIndex: -1 });
  const reqs = got();
  check(reqs.length >= 1, `复盘没有发出模型请求：${JSON.stringify(out)}`);
  check(reqs[0].sys.includes('只输出 JSON 的复盘工具'),
    `REFLECT_SYSTEM 被丢掉了，模型拿到的系统提示开头是：${JSON.stringify(reqs[0].sys.slice(0, 80))}`);
});

await test('RS-7 ★ 普通群聊经 setActiveToolsByName 真实摘掉 6 个受管工具，切回受管轮次可恢复', async (got) => {
  const lead = store.createBot({ name: 'e2e-plain-lead', model: slug });
  const member = store.createBot({ name: 'e2e-plain-member', model: slug });
  const created = store.createGroup({ name: 'e2e-plain-dept', botIds: [lead.id, member.id], leadBotId: lead.id });
  const room = created.room ?? created;
  const res = await runner.run(room.id, lead.id, '帮我安排人看下页面', { groupTurn: true });
  check(res.ok === true, `普通群聊运行失败：${res.error}`);
  const entry = runner.sessions.get(`${room.id}:${lead.id}`);
  check(Boolean(entry?.session), '应该缓存群聊会话');
  try {
    syncManagedTools(entry.session, entry, { managed: true });
    await entry.session.prompt('现在切换成受管轮次');
  } finally {
    entry.busy = false;
  }
  const reqs = got();
  check(reqs.length === 2, `期望收到 2 次模型请求（非受管 + 恢复受管），实际 ${reqs.length}`);
  const plainTools = toolsOf(reqs[0]);
  check(plainTools.includes('read'), `普通工具应保留：${plainTools.join(',')}`);
  for (const name of MANAGED_ONLY_TOOLS) {
    check(!plainTools.includes(name), `普通群聊请求里不应暴露受管工具 ${name}：${plainTools.join(',')}`);
  }
  const managedTools = toolsOf(reqs[1]);
  for (const names of [plainTools, managedTools]) assert.ok(!names.includes('browser_login'), '群聊不能持有登录工具');
  for (const name of MANAGED_ONLY_TOOLS) {
    check(managedTools.includes(name), `切回受管后应恢复工具 ${name}：${managedTools.join(',')}`);
  }
});

const actor = (model) => store.createBot({ name: 'fixture-' + model, model: upserted.group.slugFor(model) });
const replies = (roomId) => store.listMessages(roomId, { limit: 20 }).filter((m) => m.authorType === 'bot');
function workFinished(roomId, botId) {
  const done = Promise.withResolvers();
  const onEvent = (ev) => {
    if (ev.t !== 'typing' || ev.roomId !== roomId || ev.botId !== botId || ev.lane !== 'work' || ev.active) return;
    runner.bus.off('event', onEvent);
    done.resolve();
  };
  runner.bus.on('event', onEvent);
  return done.promise;
}

await test('RS-8 工具分片参数真实执行，下一次请求带原调用结果，只落一条最终回复', async (got) => {
  const reader = actor('reader');
  const room = store.ensureDm(reader.id);
  const out = await runner.run(room.id, reader.id, '读取 deliverable.md 并汇报', { noContinueGuard: true });
  assert.equal(out.ok, true);
  assert.equal(got().length, 2);
  const result = got()[1].body.messages.find((m) => m.role === 'tool');
  assert.equal(result?.tool_call_id, 'call_read');
  assert.match(JSON.stringify(result.content), /验收内容 OK/);
  const messages = replies(room.id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, 'reader-2');
  assert.deepEqual(messages[0].steps.map((step) => [step.tool, step.status]), [['read', 'done']]);
});

await test('RS-9 忙中后到的插话优先于追问，SDK 消费两条用户消息后队列归零', async (got) => {
  const worker = actor('queue');
  const room = store.ensureDm(worker.id);
  const hold = holdFirst('queue');
  const queues = [];
  const starts = [];
  const onEvent = (ev) => {
    if (ev.t === 'queue' && ev.roomId === room.id) queues.push([ev.steering, ev.followUp]);
  };
  runner.bus.on('event', onEvent);
  const work = runner.run(room.id, worker.id, '原始请求');
  await hold.started;
  const { session } = runner.sessions.get(`${room.id}:${worker.id}`);
  const off = session.subscribe((ev) => {
    if (ev.type === 'message_start' && ev.message.role === 'user') starts.push(ev.message.content[0].text);
  });
  try {
    for (const [mode, text] of [['followUp', '追问乙'], ['steer', '插话甲']]) {
      const sent = await runner.send(room.id, text, { mode, duplexMode: 'amend' });
      assert.equal(sent.steered, mode);
      assert.equal(sent.userMessage.meta.queuedState, 'queued');
    }
    assert.deepEqual(queues.at(-1), [['插话甲'], ['追问乙']]);
    hold.release();
    assert.equal((await work).ok, true);
    assert.deepEqual(starts, ['插话甲', '追问乙']);
    assert.deepEqual(queues.at(-1), [[], []]);
    assert.equal(got().length, 3);
    const latest = got().slice(1).map(({ body }) => body.messages.findLast((m) => m.role === 'user').content);
    assert.match(JSON.stringify(latest[0]), /插话甲/);
    assert.match(JSON.stringify(latest[1]), /追问乙/);
    assert.match(replies(room.id).at(-1).text, /queue-3/);
  } finally {
    off();
    runner.bus.off('event', onEvent);
  }
});

await test('RS-10 全员群两名 Bot 并发，先完成的回复在前，模型和作者不串线', async () => {
  const lead = actor('lead');
  const peer = actor('peer');
  const room = store.createGroup({ name: '并发群', botIds: [lead.id, peer.id], leadBotId: lead.id, chatMode: 'open' });
  const text = '分别给出结论';
  const user = store.appendMessage({ roomId: room.id, authorType: 'user', authorId: 'user', text, status: 'done' });
  const a = holdFirst('lead');
  const b = holdFirst('peer');
  const done = workFinished(room.id, peer.id);
  const round = runner.runRound(room.id, { openerText: text, openerMessageId: user.id });
  await Promise.all([a.started, b.started]);
  b.release();
  await done;
  a.release();
  await round;
  assert.deepEqual(replies(room.id).map((m) => [m.authorId, m.text, m.status]), [
    [peer.id, 'peer-1', 'done'], [lead.id, 'lead-1', 'done'],
  ]);
  assert.equal(runner.isRoomBusy(room.id), false);
});

await test('RS-11 请求中止后无流式残留，再次发言可在原会话完成', async () => {
  const worker = actor('abort');
  const room = store.ensureDm(worker.id);
  const hold = holdFirst('abort');
  const first = runner.run(room.id, worker.id, '请等待');
  await hold.started;
  assert.equal((await runner.abort(room.id)).aborted, true);
  await first;
  hold.release();
  assert.equal(runner.isBusy(room.id, worker.id), false);
  assert.equal(replies(room.id).some((m) => m.status === 'streaming'), false);
  const done = workFinished(room.id, worker.id);
  await runner.send(room.id, '重新开始');
  await done;
  const last = replies(room.id).at(-1);
  assert.equal(last.status, 'done');
  assert.equal(last.text, 'abort-2');
});

await test('RS-12 模型切换后仅发送当前型号，用户的显示名保留在本地', async (got) => {
  const worker = actor('m1');
  const room = store.ensureDm(worker.id);
  const entry = await runner.ensureSession(room.id, worker.id);
  const declaresModel = entry.session.systemPrompt.includes('<model>');
  try {
    await entry.session.prompt('第一次');
    await entry.session.setModel(runner.resolveModel(upserted.group.slugFor('alternate')));
    await entry.session.prompt('第二次');
    const reqs = got();
    assert.deepEqual(reqs.map((r) => r.body.model), ['m1', 'alternate']);
    for (const { sys, body } of reqs) {
      const sections = [...sys.matchAll(/<model>\s*([^<]*)<\/model>/g)];
      // 回滚至 1.7 时 SDK 没有该段，也不该额外补一段。
      if (declaresModel) {
        assert.equal(sections.at(-1)?.[1].trim(), body.model);
      } else {
        assert.equal(sections.length, 0);
      }
    }
    assert.equal(modelGroups.listPublic()[0].models[1].name, 'LOCAL_LABEL_B');
  } finally {
    entry.busy = false;
  }
});

await test('RS-13 同一会话即时切换脱敏，历史重发也受保护，流式回复只还原邮箱', async (got) => {
  const worker = actor('privacy');
  const room = store.ensureDm(worker.id);
  const current = () => runner.sessions.get(`${room.id}:${worker.id}`)?.session;
  const ask = async (prompt) => {
    store.appendMessage({ roomId: room.id, authorType: 'user', text: prompt, status: 'done' });
    const out = await runner.run(room.id, worker.id, prompt, { noContinueGuard: true });
    assert.equal(out.ok, true, out.error);
    return got().at(-1).body;
  };
  const old = 'earlier@example.com';
  const email = 'now@example.com';
  const secret = 'fixture-credential-e2e';
  assert.equal(store.desktopSettings().privacyMasking, false);
  const first = JSON.stringify(await ask(`上轮联系地址 ${old}，密码=${secret}`));
  const session = current();
  assert.ok(session && first.includes(old) && first.includes(secret));
  try {
    store.setDesktopSettings({ privacyMasking: true });
    const second = await ask(`本轮联系地址 ${email}，密码=${secret}`);
    assert.equal(current(), session);
    assert.ok(second.tools.some(t => t.function?.name === 'browser_login'), '常规私聊必须注册专用登录工具');
    const raw = JSON.stringify(second);
    for (const text of [old, email, secret]) assert.ok(!raw.includes(text), '开启后请求泄露了原文');
    assert.match(second.messages.find((m) => m.role === 'assistant').reasoning_content, /^对方留的地址是 \[EMAIL_/, '开启前的思考要脱敏后重发');
    const users = second.messages.filter((m) => m.role === 'user');
    for (const prefix of ['上轮联系地址', '本轮联系地址']) {
      const text = users.map((m) => JSON.stringify(m.content)).find((s) => s.includes(prefix));
      assert.ok(text, prefix + '消息未发送');
      assert.match(text, /\[EMAIL_[a-f0-9]{8}_[1-9]\d*\]/);
      assert.match(text, /\[PASSWORD_[a-f0-9]{8}_[1-9]\d*\]/);
    }
    const answer = replies(room.id).at(-1);
    assert.equal(answer.status, 'done');
    assert.ok(answer.text.includes(email), '跨 SSE 分片的邮箱没有还原');
    assert.ok(!answer.text.includes(secret), '凭据不能随回复还原');
  } finally {
    store.setDesktopSettings({ privacyMasking: false });
  }
  const third = await ask('继续写给 ' + email);
  assert.equal(current(), session);
  assert.ok(JSON.stringify(third.messages.findLast((m) => m.role === 'user')).includes(email));
  assert.ok(JSON.stringify(third).includes(old) && JSON.stringify(third).includes(secret));
  assert.equal(got().length, 3);
});

runner.disposeAll();
const failed = results.filter((r) => !r.ok);
console.log(`\n真 SDK 端到端泳道：${results.length - failed.length}/${results.length} 通过`);
try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
if (failed.length) {
  for (const f of failed) console.error(`失败：${f.name}\n${f.err?.stack ?? f.err}`);
}
// ★ 不要先 server.close() 再 exit：Windows 上 keep-alive 连接还在关时 exit 会撞
//   libuv 断言（UV_HANDLE_CLOSING，进程以 127 退出）。看门狗等后台定时器也不该拖住进程，
//   所以直接退出，套接字交给系统回收。
process.exit(failed.length ? 1 : 0);
