/**
 * 用户改记忆：手写的一段、自动整理的一段，各改各的。PUT 落盘（脱敏）+ 作废会话缓存 + 注入系统提示。
 *
 * 守的关键：
 *   1. 用户写的东西要**真的进系统提示**（不做这一步，界面保存成功但下一句
 *      还是老记忆，用户会以为改动没生效）；
 *   2. 落盘前必须脱敏（记忆长期留存、跨会话复用）；
 *   3. 超长明确报 400，不悄悄截断；
 *   4. 自动整理不碰手写的，手写了也不耽误自动整理；清空的不再从旧话里整理回来；
 *   5. 旧 App 只认一整份，照样能看能改；
 *   6. 独立评审通道（criticLane）不注入主会话记忆 —— 它本来就该隔离。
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
const { separateNotes } = await import(src('memory-persistence.js'));
const { MAX_MEMORY_SUMMARY_CHARS } = await import(src('memory-policy.js'));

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

/** 新开一个私聊，返回它的记忆接口。 */
function dm(name) {
  const bot = store.createBot({ name, persona: 't' });
  const room = store.ensureDm(bot.id);
  const say = (text) => store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '用户', text, status: 'done' });
  const url = `/api/rooms/${room.id}/memory`;
  reloads.length = 0;
  return { bot, room, say, read: () => request('GET', url), save: (body) => put(url, body), record: () => store.memorySummaryFor(room.id, bot.id) };
}
const parts = ({ json }) => [json.notes, json.auto];

await test('改手写的：脱敏落盘，自动整理的不动，作废会话缓存', async () => {
  const { bot, room, save, read, record } = dm('记忆测试员');
  store.setMemorySummary(room.id, bot.id, { text: '自动整理过一次', lastId: 'm1', count: 3 });
  const res = await save({ notes: '  长期约定：回答简短。\napi_key: YOURKEY123456\n联系 someone@example.com  ' });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.botId, bot.id);
  assert.doesNotMatch(res.json.notes, /YOURKEY123456/, 'API key 必须脱敏');
  assert.doesNotMatch(res.json.notes, /someone@example\.com/, '邮箱必须脱敏');
  assert.match(res.json.notes, /^长期约定：回答简短/, '正常内容不能被误删，首尾空白要去掉');
  assert.equal(res.json.auto, '自动整理过一次');
  assert.deepEqual([record().lastId, record().count], ['m1', 3], '接着上次整理到的地方继续');
  assert.deepEqual(reloads, [bot.id], '必须作废该 bot 的会话缓存（否则系统提示还是旧的）');
  assert.deepEqual(parts(await read()), parts(res));
});

await test('改自动整理的：手写的不动，进度也不动', async () => {
  const { bot, room, save, record } = dm('改自动的');
  await save({ notes: '用中文' });
  store.setMemorySummary(room.id, bot.id, { text: '上线日期是周三', lastId: 'm1', count: 3 });
  const res = await save({ auto: '上线日期是周五' });
  assert.deepEqual(parts(res), ['用中文', '上线日期是周五']);
  assert.deepEqual([record().lastId, record().from], ['m1', null]);
});

await test('清空自动整理的：手写的还在，以前的话不再算材料', async () => {
  const { bot, room, say, save, read, record } = dm('清空自动的');
  say('以前说过的');
  await save({ notes: '用中文' });
  store.setMemorySummary(room.id, bot.id, { text: '整理出来的', lastId: null, count: 1 });
  assert.equal((await read()).json.stale, true);
  const res = await save({ auto: '' });
  assert.deepEqual(parts(res), ['用中文', '']);
  assert.equal(record().from.id, store.listMessages(room.id).at(-1).id);
  assert.equal((await read()).json.stale, false, '没有要整理的了');
});

await test('旧 App：看到两段合在一起的一份；存回来整份都算手写的，自动整理从头记', async () => {
  const { bot, room, say, save, read } = dm('旧版界面');
  say('以前说过的');
  await save({ notes: '用中文' });
  store.setMemorySummary(room.id, bot.id, { text: '上线日期是周三', lastId: null, count: 1 });
  const seen = (await read()).json;
  assert.deepEqual([seen.summary, seen.manual], ['用中文\n\n上线日期是周三', true]);
  const res = await save({ summary: '用中文\n\n上线日期是周五' });
  assert.deepEqual(parts(res), ['用中文\n\n上线日期是周五', '']);
  assert.deepEqual([res.json.summary, res.json.manual, res.json.stale], ['用中文\n\n上线日期是周五', true, false]);
  const cleared = await save({ summary: '   ' });
  assert.deepEqual([...parts(cleared), cleared.json.summary, cleared.json.manual], ['', '', '', false]);
});

await test('老数据：手动改过的整份变成手写的，自动整理的照旧', () => {
  const state = { memorySummaries: {
    'r1:b1': { text: '手动改过的', manual: true, at: 100, lastId: 'm9', count: 9, turns: 9 },
    'r2:b2': { text: '自动整理的', at: 100, lastId: 'm3', count: 3, turns: 3 },
  } };
  separateNotes(state);
  assert.deepEqual(state.memorySummaries['r1:b1'], { notes: '手动改过的', text: '', from: { id: 'm9', at: 100 }, at: 100 });
  assert.deepEqual(state.memorySummaries['r2:b2'], { text: '自动整理的', at: 100, lastId: 'm3', count: 3, turns: 3 });
  const once = structuredClone(state);
  separateNotes(state);
  assert.deepEqual(state, once, '再开一次不会再动');
});

await test('PUT 超长：400 SUMMARY_TOO_LONG（不悄悄截断），一段都不存', async () => {
  const { save, record } = dm('记忆测试员3');
  for (const part of ['summary', 'notes', 'auto']) {
    const res = await save({ notes: '没超', auto: '没超', [part]: 'x'.repeat(MAX_MEMORY_SUMMARY_CHARS + 1), ...(part === 'summary' && { notes: undefined, auto: undefined }) });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, 'SUMMARY_TOO_LONG');
    assert.equal(record(), null, '失败不能写入');
  }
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
  // 非字符串也要拒绝，什么都没给也一样
  for (const body of [{ summary: 42 }, { notes: 42 }, { auto: null }, {}]) {
    const bad = await put(`/api/rooms/${room.id}/memory`, body);
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'INVALID_SUMMARY');
  }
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

await test('主会话：记忆作为**数组元素**注入 appendSystemPrompt，手写的在前、各有说明', async () => {
  const capturedRef = { value: null };
  const { bot, room, builder } = buildFixture({ capturedRef });
  store.setMemorySummary(room.id, bot.id, { notes: '结论先行，不要客套。', text: '上线日期是周五。' });

  await builder(room.id, bot.id, {});
  const append = capturedRef.value?.appendSystemPrompt;
  assert.ok(Array.isArray(append), 'appendSystemPrompt 必须是数组（SDK reload 会 map）');
  const hit = String(append.find((x) => String(x).includes('记忆摘要')));
  assert.match(hit, /^【用户写下的记忆[^\n]*】\n结论先行，不要客套。\n\n【当前会话记忆摘要[^\n]*】\n上线日期是周五。$/);
});

await test('独立评审通道（criticLane）：不注入主会话记忆', async () => {
  const capturedRef = { value: null };
  const { bot, room, builder } = buildFixture({ capturedRef });
  store.setMemorySummary(room.id, bot.id, { notes: '不该出现在评审员上下文里（手写）', text: '不该出现在评审员上下文里（自动）' });

  await builder(room.id, bot.id, { criticLane: true });
  const append = capturedRef.value?.appendSystemPrompt ?? [];
  const flat = (Array.isArray(append) ? append : [append]).join('\n');
  assert.doesNotMatch(flat, /不该出现在评审员上下文里/, '评审通道必须保持隔离');
});

await test('上限单一真源：两段各写满 MAX_MEMORY_SUMMARY_CHARS 字都能存，注入系统提示时一字不截', async () => {
  const capturedRef = { value: null };
  const { bot, room, builder } = buildFixture({ capturedRef });
  const unit = '用户偏好结论先行不要客套。';
  const full = unit.repeat(Math.ceil(MAX_MEMORY_SUMMARY_CHARS / unit.length)).slice(0, MAX_MEMORY_SUMMARY_CHARS);
  assert.equal(full.length, MAX_MEMORY_SUMMARY_CHARS);
  const res = await put(`/api/rooms/${room.id}/memory`, { notes: full, auto: full });
  assert.equal(res.status, 200, '上限以内必须能存');
  assert.deepEqual([res.json.notes, res.json.auto], [full, full]);
  await builder(room.id, bot.id, {});
  const append = capturedRef.value?.appendSystemPrompt ?? [];
  const hit = (Array.isArray(append) ? append : [append]).find((x) => String(x).includes('记忆摘要'));
  assert.equal(String(hit ?? '').split(full).length, 3, '存进去多少就注入多少（不能悄悄截断）');
});

/** 只有模型是假的：reply(提示词) 返回整理结果，prompts 是每次的提示词。 */
function summarizer(reply) {
  const prompts = [];
  return {
    prompts, store, sessions: new Map(), config: {}, model: { provider: 'fixture', id: 'fixture' }, resolveModel: () => null,
    flushProviderUpdates() {}, reloadSessionForBot() {},
    providerUpdates: { withLease: async (fn) => fn({ restrictTo() {} }) },
    withBackgroundSlot: (_label, fn) => fn(),
    modelRuntime: { completeSimple: async (_model, { messages }) => {
      prompts.push(messages[0].content);
      const out = reply(messages[0].content);
      return typeof out === 'string' ? { content: [{ type: 'text', text: out }] } : out;
    } },
  };
}

await test('手写了记忆，自动整理照常进行：手写的给模型对照，一个字都不变', async () => {
  const { bot, room, say, save, record } = dm('照常整理');
  await save({ notes: '用户手写的记忆，别动' });
  for (let i = 0; i < 20; i += 1) say(`第 ${i} 句`);
  const fake = summarizer(() => '【长期】\n在排上线日期');
  maybeAutoSummarize(fake, room.id, bot.id);
  await Promise.all([...fake.memoryJobs.values()].map((job) => job.promise));
  assert.equal(fake.prompts.length, 1);
  assert.match(fake.prompts[0], /【用户手写的记忆】[^\n]*\n用户手写的记忆，别动\n/);
  assert.deepEqual([record().notes, record().text], ['用户手写的记忆，别动', '【长期】\n在排上线日期']);
});

await test('忘掉以后再聊，只整理后来的话；点「重新整理」也不会把以前的找回来', async () => {
  const { bot, room, say, record } = dm('忘了就是忘了');
  say('以前的秘密');
  store.setMemorySummary(room.id, bot.id, { notes: '手写的秘密', text: '整理过的秘密', lastId: null, count: 1 });
  store.forgetMemory(room.id);
  assert.deepEqual([record().notes, record().text], ['', '']);
  const fake = summarizer(() => '后来的事');
  await summarizeMemory(fake, room.id, bot.id, { force: true });
  assert.equal(fake.prompts.length, 0, '没有新的话就不用问模型');
  say('后来说的');
  await summarizeMemory(fake, room.id, bot.id, { force: true });
  say('又说了一句');
  await summarizeMemory(fake, room.id, bot.id, { incremental: true });
  assert.equal(fake.prompts.length, 2);
  for (const prompt of fake.prompts) assert.doesNotMatch(prompt, /秘密/);
  assert.match(fake.prompts[0], /后来说的/);
  assert.equal(record().text, '后来的事');

  // 清空时的最后一条后来被删了，也认得出哪些是以前的
  store.forgetMemory(room.id);
  const { id } = store.listMessages(room.id).at(-1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  say('最新说的');
  store.deleteMessage(room.id, id);
  await summarizeMemory(fake, room.id, bot.id, { force: true });
  assert.match(fake.prompts[2], /最新说的/);
  assert.doesNotMatch(fake.prompts[2], /秘密|后来说的/);
});

await test('模型没写完就断了：留着原来的，不拿半截顶替', async () => {
  const { bot, room, say, record } = dm('半截');
  say('第一件事');
  let out = '完整的记忆';
  const fake = summarizer(() => out);
  await summarizeMemory(fake, room.id, bot.id);
  say('第二件事');
  out = { stopReason: 'length', content: [{ type: 'text', text: '完整的' }] };
  const res = await summarizeMemory(fake, room.id, bot.id);
  assert.match(res.error, /没写完/);
  assert.equal(record().text, '完整的记忆');
});

await test('会话删了，记忆一起删；正在整理的也不会再存回来', async () => {
  const { bot, room, say } = dm('删掉的会话');
  say('要删的会话');
  await put(`/api/rooms/${room.id}/memory`, { notes: '手写的' });
  const fake = summarizer(() => { store.deleteRoom(room.id); return '迟到的整理'; });
  await summarizeMemory(fake, room.id, bot.id);
  assert.deepEqual(Object.keys(store.state.memorySummaries).filter((key) => key.startsWith(room.id)), []);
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
