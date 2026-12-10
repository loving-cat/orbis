/**
 * 记忆摘要「手动编辑」：PUT 落盘（脱敏）+ 作废会话缓存 + 注入系统提示。
 *
 * 守的关键：
 *   1. 用户写的东西要**真的进系统提示**（不做这一步，界面保存成功但下一句
 *      还是老记忆，用户会以为改动没生效）；
 *   2. 落盘前必须脱敏（记忆长期留存、跨会话复用）；
 *   3. 超长明确报 400，不悄悄截断；
 *   4. 独立评审通道（criticLane）不注入主会话记忆 —— 它本来就该隔离。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-memory-edit-'));
fs.mkdirSync(path.join(fixture, 'workspace'), { recursive: true });
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
  ORBIS_TASK_INTAKE: '0',
});
globalThis.fetch = () => {
  throw new Error('no net');
};

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { createHttpServer } = await import(src('http.js'));
const { Pairing } = await import(src('pairing.js'));
const { createSessionBuilder } = await import(src('session-factory.js'));
const { maybeAutoSummarize, summarizeMemory } = await import(src('runner/memory-compactor.js'));
const { memoryProgress } = await import(src('memory-digest.js'));
const { shouldAutoSummarize, MAX_MEMORY_SUMMARY_CHARS } = await import(src('memory-policy.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack ?? String(err) });
  }
}

// ------------------------------------------------------------------ HTTP

const reloads = [];
const runner = {
  store,
  bus: store.bus,
  modelLabel: () => 'test', initNote: '', contextUsage: () => ({}),
  sessions: new Map(), isBusy: () => false, stats: null, health: null, model: 'test',
  escalate: async () => {}, abortManagedTask: () => {},
  reloadSessionForBot: (botId) => {
    reloads.push(botId);
  },
};
const server = createHttpServer({ runner, pairing: new Pairing() });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const { token } = store.addDevice('记忆编辑测试机');

function request(method, pathname, body = null) {
  return new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}`, 'x-orbis-client': 'test' };
    if (body) headers['content-type'] = 'application/json';
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers },
      (res) => {
        let text = '';
        res.on('data', (c) => {
          text += c;
        });
        res.on('end', () => {
          let json = {};
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON */
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}
const put = (pathname, body) => request('PUT', pathname, body);

await test('PUT 保存：脱敏落盘 + manual 标记 + 作废会话缓存', async () => {
  const bot = store.createBot({ name: '记忆测试员', persona: 't' });
  const room = store.ensureDm(bot.id);
  // 先有一条消息：保存时游标要指到它，下一次自动总结才不会把这段重复并入
  const last = store.appendMessage({
    roomId: room.id, authorType: 'user', authorName: '用户', text: '你好', status: 'done',
  });
  reloads.length = 0;
  const res = await put(`/api/rooms/${room.id}/memory`, {
    summary:
      '  长期约定：回答简短。\napi_key: YOURKEY123456\n联系 someone@example.com  ',
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.manual, true, '手动保存要标记 manual');
  assert.equal(res.json.botId, bot.id);
  assert.doesNotMatch(res.json.summary, /YOURKEY123456/, 'API key 必须脱敏');
  assert.doesNotMatch(res.json.summary, /someone@example\.com/, '邮箱必须脱敏');
  assert.match(res.json.summary, /\[已脱敏\]/);
  assert.match(res.json.summary, /长期约定：回答简短/, '正常内容不能被误删');
  assert.ok(!res.json.summary.startsWith(' '), '首尾空白要去掉');

  const saved = store.memorySummaryFor(room.id, bot.id);
  assert.equal(saved?.manual, true, '落盘的记录也要带 manual');
  assert.equal(saved?.lastId, last.id, '游标要推到当前最新一条');
  assert.deepEqual(reloads, [bot.id], '必须作废该 bot 的会话缓存（否则系统提示还是旧的）');
});

await test('PUT 空串 = 清空摘要（并作废会话缓存）', async () => {
  const bot = store.createBot({ name: '记忆测试员2', persona: 't' });
  const room = store.ensureDm(bot.id);
  await put(`/api/rooms/${room.id}/memory`, { summary: '先写一条' });
  assert.ok(store.memorySummaryFor(room.id, bot.id));

  reloads.length = 0;
  const res = await put(`/api/rooms/${room.id}/memory`, { summary: '   ' });
  assert.equal(res.status, 200);
  assert.equal(res.json.summary, '');
  assert.equal(res.json.manual, false);
  assert.equal(store.memorySummaryFor(room.id, bot.id), null, '清空要真的删掉记录');
  assert.deepEqual(reloads, [bot.id]);
});

await test('PUT 超长：400 SUMMARY_TOO_LONG（不悄悄截断）', async () => {
  const bot = store.createBot({ name: '记忆测试员3', persona: 't' });
  const room = store.ensureDm(bot.id);
  const res = await put(`/api/rooms/${room.id}/memory`, { summary: 'x'.repeat(MAX_MEMORY_SUMMARY_CHARS + 1) });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, 'SUMMARY_TOO_LONG');
  assert.equal(store.memorySummaryFor(room.id, bot.id), null, '失败不能写入');
});

await test('PUT 房间不存在：404 ROOM_NOT_FOUND', async () => {
  const res = await put('/api/rooms/r_missing/memory', { summary: 'x' });
  assert.equal(res.status, 404);
  assert.equal(res.json.code, 'ROOM_NOT_FOUND');
});

await test('PUT botId 不属于该房间：400 BOT_NOT_IN_ROOM', async () => {
  const bot = store.createBot({ name: '记忆测试员4', persona: 't' });
  const other = store.createBot({ name: '别的 bot', persona: 't' });
  const room = store.ensureDm(bot.id);
  const res = await put(`/api/rooms/${room.id}/memory`, {
    summary: 'x',
    botId: other.id,
  });
  assert.equal(res.status, 400);
  assert.equal(res.json.code, 'BOT_NOT_IN_ROOM');
  // 非字符串也要拒绝
  const bad = await put(`/api/rooms/${room.id}/memory`, { summary: 42 });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'INVALID_SUMMARY');
});

// ------------------------------------------------------- 系统提示注入

function buildFixture({ capturedRef }) {
  const bot = store.createBot({ name: '记忆注入员', role: 'main' });
  const room = store.ensureDm(bot.id);
  const builder = createSessionBuilder({
    runner: {
      config: store.config ?? {
        workspace: path.join(fixture, 'workspace'),
        dataDir: path.join(fixture, 'data'),
      },
      store,
      bus: null,
      modelGroups: { list: () => [], get: () => null },
      breakerFor: () => null,
    },
    health: null,
    resolveModel: () => null,
    modelLabel: () => '',
    sessionApi: {
      getAgentDir: () => process.env.PI_CODING_AGENT_DIR,
      SessionManager: {
        inMemory: () => ({}),
        create: () => ({}),
        open: () => ({}),
      },
      DefaultResourceLoader: class {
        constructor(options) {
          capturedRef.value = options;
        }
        async reload() {}
      },
      async createAgentSession() {
        return {
          session: {
            model: { provider: 'cloud', id: 'm' },
            sessionFile: path.join(fixture, 'mem.jsonl'),
            settingsManager: { applyOverrides() {} },
            subscribe() {
              return () => {};
            },
            dispose() {},
          },
        };
      },
    },
  });
  return { bot, room, builder };
}

await test('主会话：记忆摘要作为**数组元素**注入 appendSystemPrompt', async () => {
  const capturedRef = { value: null };
  const { bot, room, builder } = buildFixture({ capturedRef });
  store.setMemorySummary(room.id, bot.id, {
    text: '用户偏好：结论先行，不要客套。',
    lastId: null,
    count: 0,
    turns: 0,
    at: Date.now(),
    manual: true,
  });

  await builder(room.id, bot.id, {});
  const append = capturedRef.value?.appendSystemPrompt;
  assert.ok(Array.isArray(append), 'appendSystemPrompt 必须是数组（SDK reload 会 map）');
  const hit = append.find((x) => String(x).includes('记忆摘要'));
  assert.ok(hit, '要把记忆摘要追加进系统提示');
  assert.match(String(hit), /结论先行/);
});

await test('独立评审通道（criticLane）：不注入主会话记忆', async () => {
  const capturedRef = { value: null };
  const { bot, room, builder } = buildFixture({ capturedRef });
  store.setMemorySummary(room.id, bot.id, {
    text: '这段记忆不该出现在评审员上下文里',
    lastId: null,
    count: 0,
    turns: 0,
    at: Date.now(),
    manual: true,
  });

  await builder(room.id, bot.id, { criticLane: true });
  const append = capturedRef.value?.appendSystemPrompt ?? [];
  const flat = (Array.isArray(append) ? append : [append]).join('\n');
  assert.doesNotMatch(flat, /不该出现在评审员上下文里/, '评审通道必须保持隔离');
});

await test('上限单一真源：MAX_MEMORY_SUMMARY_CHARS 字能存，注入系统提示时一字不截', async () => {
  const capturedRef = { value: null };
  const { bot, room, builder } = buildFixture({ capturedRef });
  const unit = '用户偏好结论先行不要客套。';
  const full = unit.repeat(Math.ceil(MAX_MEMORY_SUMMARY_CHARS / unit.length)).slice(0, MAX_MEMORY_SUMMARY_CHARS);
  assert.equal(full.length, MAX_MEMORY_SUMMARY_CHARS);
  const res = await put(`/api/rooms/${room.id}/memory`, { summary: full });
  assert.equal(res.status, 200, '上限以内必须能存');
  assert.equal(res.json.summary.length, MAX_MEMORY_SUMMARY_CHARS);
  await builder(room.id, bot.id, {});
  const append = capturedRef.value?.appendSystemPrompt ?? [];
  const hit = (Array.isArray(append) ? append : [append]).find((x) => String(x).includes('记忆摘要'));
  assert.ok(String(hit ?? '').endsWith(full), '存进去多少就注入多少（不能悄悄截断）');
});

await test('maybeAutoSummarize：手改过的记忆不会被后台自动总结悄悄覆写', async () => {
  const bot = store.createBot({ name: '自动总结守门员', persona: 't' });
  const room = store.ensureDm(bot.id);
  // 攒 20 轮（user 发言计数），并把上次总结时间推到冷却窗口之外：
  // 阶梯门槛是 step*2 = 20，够到它才算「这份数据本来就会触发总结」
  for (let i = 0; i < 20; i += 1) {
    store.appendMessage({
      roomId: room.id, authorType: 'user', authorName: '用户', text: `第 ${i} 句`, status: 'done',
    });
    store.appendMessage({
      roomId: room.id, authorType: 'bot', authorName: bot.name, text: `回 ${i}`, status: 'done',
    });
  }
  store.setMemorySummary(room.id, bot.id, {
    text: '用户手写的记忆，别动',
    lastId: null,
    count: 0,
    turns: 0,
    at: Date.now() - 10 * 60 * 1000,
    manual: true,
  });

  // 前置条件：这份数据本来是「该总结」的，否则用例就是空转
  const all = store.listMessages(room.id, { limit: 400 });
  const summary = store.memorySummaryFor(room.id, bot.id);
  const progress = memoryProgress(all, summary);
  const verdict = shouldAutoSummarize({
    summary,
    totalTurns: progress.totalTurns,
    newMessages: progress.newMessages,
    now: Date.now(),
  });
  assert.equal(verdict.due, true, '前置条件不成立：这份数据本来就不会触发总结');

  let spawned = 0;
  const fakeRunner = {
    store,
    constructor: { MEMORY_WINDOW: 400 },
    flushProviderUpdates() {},
    providerUpdates: { withLease: async () => null },
    withBackgroundSlot: () => {
      spawned += 1;
      return async () => null;
    },
  };
  maybeAutoSummarize(fakeRunner, room.id, bot.id);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(spawned, 0, 'manual 记忆不能被自动总结覆盖');
  assert.equal(store.memorySummaryFor(room.id, bot.id)?.text, '用户手写的记忆，别动');
});

await test('自动总结（force: false）只落盘、不重建会话；「重新整理」（force: true）立刻重建', async () => {
  const bot = store.createBot({ name: '记忆重建守门员', persona: 't' });
  const room = store.ensureDm(bot.id);
  store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '用户', text: '以后回答结论先行', status: 'done' });
  store.appendMessage({
    roomId: room.id, authorType: 'bot', authorId: bot.id, authorName: bot.name, text: '好的，记住了', status: 'done',
  });
  const rebuilt = [];
  const fake = {
    store,
    constructor: { MEMORY_WINDOW: 400 },
    config: {},
    model: { provider: 'fixture', id: 'fixture' },
    resolveModel: () => null,
    flushProviderUpdates() {},
    providerUpdates: { withLease: async (fn) => fn({ restrictTo() {} }) },
    withBackgroundSlot: (_label, fn) => fn(),
    modelRuntime: {
      completeSimple: async () => ({ content: [{ type: 'text', text: '用户偏好结论先行，不要客套。' }] }),
    },
    reloadSessionForBot: (botId) => { rebuilt.push(botId); },
  };
  const auto = await summarizeMemory(fake, room.id, bot.id, { force: false });
  assert.match(String(auto?.text ?? ''), /结论先行/, '自动总结照常落盘');
  assert.deepEqual(rebuilt, [], '后台自动总结不重建会话（重建会换掉系统提示、击穿提示词缓存）');
  const forced = await summarizeMemory(fake, room.id, bot.id, { force: true });
  assert.match(String(forced?.text ?? ''), /结论先行/);
  assert.deepEqual(rebuilt, [bot.id], '用户点「重新整理」要立刻生效：重建会话');
});

await test('群聊：bot 内部协作不触发自动摘要；手动重新整理按主流程重算并丢弃被污染的旧摘要', async () => {
  const lead = store.createBot({ name: '群组长', persona: 't' });
  const worker = store.createBot({ name: '群成员', persona: 't' });
  const group = store.createGroup({ name: '群记忆测试组', botIds: [lead.id, worker.id], leadBotId: lead.id });
  const userMsg = store.appendMessage({
    roomId: group.id, authorType: 'user', authorName: '用户', text: '目标：只做离线工具，不抓外网', status: 'done',
  });
  const baseLead = store.appendMessage({
    roomId: group.id, authorType: 'bot', authorId: lead.id, authorName: lead.name,
    text: '首轮方案已确认，交给成员开发。', status: 'done', meta: { groupClosing: true },
  });
  store.setMemorySummary(group.id, lead.id, {
    text: '旧污染摘要：Heavy Bow 物理前缀权重 6300/44755',
    lastId: baseLead.id,
    count: 1,
    turns: 1,
    at: Date.now() - 10 * 60 * 1000,
  });

  // 后面连着来 25 条内部协作讨论：countTurns >= 10 若按私聊口径会误触发自动总结
  for (let i = 0; i < 25; i += 1) {
    store.appendMessage({
      roomId: group.id, authorType: 'bot', authorId: worker.id, authorName: worker.name,
      text: `决定改成 权重 ${i}/99999（内部讨论）`, status: 'done', meta: { groupInternal: true },
    });
  }
  assert.ok(userMsg.id);

  let spawned = 0;
  let capturedPrompt = '';
  const fake = {
    store,
    constructor: { MEMORY_WINDOW: 400 },
    config: {},
    model: { provider: 'fixture', id: 'fixture' },
    resolveModel: () => null,
    flushProviderUpdates() {},
    providerUpdates: { withLease: async (fn) => fn({ restrictTo() {} }) },
    withBackgroundSlot: (_label, fn) => {
      spawned += 1;
      return fn();
    },
    modelRuntime: {
      completeSimple: async (_model, req) => {
        capturedPrompt = String(req?.messages?.[0]?.content ?? '');
        return { content: [{ type: 'text', text: '1) 用户目标：仅做离线工具，不抓外网。' }] };
      },
    },
    reloadSessionForBot: () => {},
  };

  maybeAutoSummarize(fake, group.id, lead.id);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(spawned, 0, '只有群内 bot 内部讨论时，不应触发后台自动摘要');

  const res = await summarizeMemory(fake, group.id, lead.id, { force: true });
  assert.equal(spawned, 1);
  assert.equal(capturedPrompt.includes('【已有记忆】'), false, '群聊手动重新整理不应再把被污染旧摘要传给模型');
  assert.equal(capturedPrompt.includes('Heavy Bow'), false);
  assert.equal(capturedPrompt.includes('权重 20/99999'), false, '内部讨论参数必须被过滤掉');
  assert.ok(capturedPrompt.includes('只做离线工具，不抓外网'), '用户核心目标必须保留在输入里');
  assert.match(String(res?.text ?? ''), /离线工具/);

  // GET /memory 的 stale 口径：群聊只来 groupInternal 讨论不标过期，来用户消息/收尾才标过期
  const g1 = await request('GET', `/api/rooms/${group.id}/memory?botId=${lead.id}`);
  assert.equal(g1.status, 200);
  assert.equal(g1.json.stale, false);
  store.appendMessage({
    roomId: group.id, authorType: 'bot', authorId: worker.id, authorName: worker.name,
    text: '再加一条内部讨论，不应该让摘要过期', status: 'done', meta: { groupInternal: true },
  });
  const g2 = await request('GET', `/api/rooms/${group.id}/memory?botId=${lead.id}`);
  assert.equal(g2.json.stale, false, 'groupInternal 不该把群记忆标成过期');
  store.appendMessage({
    roomId: group.id, authorType: 'user', authorName: '用户', text: '新增硬要求：加上导出功能', status: 'done',
  });
  const g3 = await request('GET', `/api/rooms/${group.id}/memory?botId=${lead.id}`);
  assert.equal(g3.json.stale, true, '用户发言到达后，群记忆必须标成过期');
});

await test('★ 打开群记忆页自动刷新（HTTP incremental=true）及滑出 400 条窗口：必须保留旧约束，0 材料不清空', async () => {
  const lead = store.createBot({ name: '离线约束组长', persona: 't' });
  const worker = store.createBot({ name: '离线约束成员', persona: 't' });
  const group = store.createGroup({ name: '离线约束群', botIds: [lead.id, worker.id], leadBotId: lead.id });
  const initUser = store.appendMessage({
    roomId: group.id, authorType: 'user', authorName: '我', text: '长期红线：必须离线验收', status: 'done',
  });
  store.setMemorySummary(group.id, lead.id, {
    text: '1) 核心红线：必须离线验收。',
    lastId: initUser.id,
    count: 1,
    turns: 1,
    at: Date.now() - 60_000,
  });

  // 400 条内部讨论把 initUser 挤出 400 条窗口，只留下最后一条打包汇报
  for (let i = 0; i < 400; i += 1) {
    store.appendMessage({
      roomId: group.id, authorType: 'bot', authorId: worker.id, authorName: worker.name,
      text: `内部压测第 ${i} 轮`, status: 'done', meta: { groupInternal: true },
    });
  }

  let llmCalls = 0;
  let capturedPrompt = '';
  const httpFake = {
    store,
    constructor: { MEMORY_WINDOW: 400 },
    config: {},
    model: { provider: 'fixture', id: 'fixture' },
    resolveModel: () => null,
    flushProviderUpdates() {},
    providerUpdates: { withLease: async (fn) => fn({ restrictTo() {} }) },
    withBackgroundSlot: (_label, fn) => fn(),
    modelRuntime: {
      completeSimple: async (_model, req) => {
        llmCalls += 1;
        capturedPrompt = String(req?.messages?.[0]?.content ?? '');
        const hasPrev = capturedPrompt.includes('必须离线验收');
        const hasPack = capturedPrompt.includes('离线打包已完成');
        return {
          content: [{
            type: 'text',
            text: `${hasPrev ? '1) 核心红线：必须离线验收。\n' : ''}${hasPack ? '2) 里程碑：离线打包已完成。' : ''}`.trim(),
          }],
        };
      },
    },
    reloadSessionForBot: () => {},
  };

  runner.summarizeMemory = (rid, bid, opts) => summarizeMemory(httpFake, rid, bid, opts);
  try {
    // 窗口里全被过滤成 0 条材料时：绝不能把已有记忆清成空串
    const emptyGuard = await request('POST', `/api/rooms/${group.id}/memory/refresh`, {
      botId: lead.id, incremental: true,
    });
    assert.equal(emptyGuard.status, 200);
    assert.match(emptyGuard.json.summary, /必须离线验收/);
    assert.equal(llmCalls, 0, '过滤后 0 材料直接复用已有记忆，不调用模型');

    // 再来一条团队打包汇报 → GET 显示 stale 且仍保留旧约束；POST incremental=true 增量并入
    store.appendMessage({
      roomId: group.id, authorType: 'bot', authorId: lead.id, authorName: lead.name,
      text: '团队汇报：离线打包已完成', status: 'done', meta: { groupClosing: true },
    });
    const before = await request('GET', `/api/rooms/${group.id}/memory?botId=${lead.id}`);
    assert.equal(before.json.stale, true);
    assert.match(before.json.summary, /必须离线验收/);

    const inc = await request('POST', `/api/rooms/${group.id}/memory/refresh`, {
      botId: lead.id, incremental: true,
    });
    assert.equal(inc.status, 200);
    assert.equal(llmCalls, 1);
    assert.ok(capturedPrompt.includes('【已有记忆】'), '页面自动刷新必须带上已有记忆');
    assert.ok(capturedPrompt.includes('必须离线验收'), '旧约束必须在输入中');
    assert.ok(capturedPrompt.includes('离线打包已完成'), '新打包汇报必须在输入中');
    assert.match(inc.json.summary, /必须离线验收/);
    assert.match(inc.json.summary, /离线打包已完成/);

    // 即使老端不传 incremental 直接点重建，因 400 条窗口已截断旧历史，也不能丢已有记忆
    const fullAtCap = await request('POST', `/api/rooms/${group.id}/memory/refresh`, { botId: lead.id });
    assert.equal(fullAtCap.status, 200);
    assert.ok(capturedPrompt.includes('【已有记忆】'));
    assert.match(fullAtCap.json.summary, /必须离线验收/);
  } finally {
    delete runner.summarizeMemory;
  }
});

server.close();
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`\n记忆编辑：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
