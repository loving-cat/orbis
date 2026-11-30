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
const { maybeAutoSummarize } = await import(src('runner/memory-compactor.js'));
const { memoryProgress } = await import(src('memory-digest.js'));
const { shouldAutoSummarize } = await import(src('memory-policy.js'));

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
  const res = await put(`/api/rooms/${room.id}/memory`, { summary: 'x'.repeat(12001) });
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

server.close();
const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`\n记忆编辑：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
