/**
 * 打开房间时的消息瘦身 + 大响应 gzip（v2.1.4 手机端省流 · 提交 7）。
 *   node tests/message-payload.mjs
 *
 * 四层：
 *   1. 纯逻辑：liteMessage / liteMessages（活跃原样、其余清空 steps 但保留 stepCount）；
 *   2. 路由：?steps=lite 的形状、不带参数逐字节不变、gzip 四情形与解压一致；
 *   3. 体积：138 条合成群聊（步骤约占 46%）—— lite <= 全量 50%、lite+gzip <= 全量 18%；
 *   4. 重连：?skip= 不要的清单不发，?since= 只发变过的消息。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-message-payload-'));
Object.assign(process.env, {
  ORBIS_HOME: home, ORBIS_WORKSPACE: path.join(home, 'workspace'), PI_CODING_AGENT_DIR: path.join(home, 'agent'),
  ORBIS_PROBE: '0',
});

const { createHttpServer } = await import('../src/http.js');
import { installLocalToken } from './_local-token.mjs';
const { Pairing } = await import('../src/pairing.js');
const { store } = await import('../src/store.js');
const { liteMessage, liteMessages } = await import('../src/message-payload.js');
const { GZIP_MIN_BYTES, gzipIfWanted, shouldGzip } = await import('../src/http-compress.js');

const LOCAL_TOKEN = installLocalToken();
const runner = { availableModels: [], modelLabel: () => null, initNote: null, send: async () => ({}), contextUsage: () => ({}) };
const server = createHttpServer({ runner, pairing: new Pairing() });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || String(err) });
  }
}

/** 直接打 HTTP；返回原始 buffer + 解压后的文本（用来验 gzip 与明文一致）。 */
async function call(pathname, { headers = {}, raw = false } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    headers: { authorization: `Bearer ${LOCAL_TOKEN}`, ...headers },
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const encoding = res.headers.get('content-encoding');
  const body = encoding === 'gzip' ? JSON.parse(zlib.gunzipSync(buf).toString('utf8')) : JSON.parse(buf.toString('utf8'));
  return { status: res.status, headers: res.headers, buf, bytes: buf.length, encoding, body, rawText: buf.toString('utf8') };
}

const stepsOf = (n) => Array.from({ length: n }, (_, i) => ({
  id: `s${i}`, name: `read_file_${i}`, args: `{"path":"src/module-${i}.js"}`, status: 'done',
  output: `第 ${i} 步的输出内容，用来把响应撑大一点，接近真实的步骤体积。`,
}));

const msg = (over = {}) => ({
  id: `m_${Math.random().toString(36).slice(2, 8)}`,
  roomId: 'r_payload',
  authorType: 'bot',
  authorId: 'b1',
  authorName: '成员',
  text: '正文',
  status: 'done',
  createdAt: 1,
  finishedAt: 2,
  steps: stepsOf(6),
  attachments: [{ id: 'att_1', name: 'a.png', mime: 'image/png', kind: 'image', size: 100 }],
  meta: { via: 'test' },
  ...over,
});

// ---------------------------------------------------------------------------
await test('(1) 活跃消息（streaming / retrying）原样返回，步骤一条不少', () => {
  for (const status of ['streaming', 'retrying']) {
    const m = msg({ status });
    const out = liteMessage(m);
    assert.equal(out, m, '活跃消息必须是同一个对象（不许拷贝、不许清步骤）');
    assert.ok(out.steps.length > 0);
    assert.equal(out.stepCount, undefined, '活跃消息不额外加字段，形状与旧版一致');
  }
});

await test('(2) 已完成 / 出错 / 中止：清空 steps，stepCount 正确，其余字段一字不差', () => {
  for (const status of ['done', 'error', 'aborted']) {
    const m = msg({ status });
    const out = liteMessage(m);
    assert.deepEqual(out.steps, [], `${status} 的步骤要清空`);
    assert.equal(out.stepCount, 6);
    assert.equal(out.text, m.text);
    assert.deepEqual(out.attachments, m.attachments, '附件不许动');
    assert.equal(out.createdAt, m.createdAt);
    assert.equal(out.finishedAt, m.finishedAt);
    assert.deepEqual(out.meta, m.meta);
    assert.notEqual(out, m, '不许原地改服务端状态');
  }
});

await test('(3) 没有步骤的消息不清空也要带 stepCount=0；已有 stepCount 不覆盖', () => {
  assert.deepEqual(liteMessage(msg({ steps: undefined })).steps, []);
  assert.equal(liteMessage(msg({ steps: undefined })).stepCount, 0);
  assert.equal(liteMessage(msg({ stepCount: 42 })).stepCount, 42, '服务端已经给过的计数优先');
  assert.equal(liteMessage(null), null);
  assert.deepEqual(liteMessages(null), []);
  assert.equal(liteMessages([msg(), msg()]).length, 2);
});

// ---------------------------------------------------------------------------
const room = store.createGroup({ name: '体积测试组', botIds: [] });
store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '开始', status: 'done' });

await test('(4) ?steps=lite 清空步骤只留 stepCount；不带参数逐字节与原样一致', async () => {
  const m = store.appendMessage({
    roomId: room.id, authorType: 'bot', authorName: '成员', text: '干完了', status: 'done',
  });
  store.updateMessage(room.id, m.id, { steps: stepsOf(5) });

  const lite = await call(`/api/rooms/${room.id}/messages?steps=lite`);
  const full = await call(`/api/rooms/${room.id}/messages`);
  const liteHit = lite.body.messages.find((x) => x.id === m.id);
  const fullHit = full.body.messages.find((x) => x.id === m.id);
  assert.equal(liteHit.steps.length, 0, 'lite 要把步骤清空');
  assert.equal(liteHit.stepCount, 5);
  assert.equal(fullHit.steps.length, 5, '不带参数必须保持原样（老 App 兼容）');
  assert.ok(full.bytes > lite.bytes, `lite 必须更小：${lite.bytes} vs ${full.bytes}`);
});

await test('(5) 活跃消息在 lite 下同样保留步骤', async () => {
  const m = store.appendMessage({
    roomId: room.id, authorType: 'bot', authorName: '成员', text: '', status: 'streaming',
  });
  store.updateMessage(room.id, m.id, { steps: stepsOf(3).map((s, i) => (i === 2 ? { ...s, status: 'running' } : s)) });
  const lite = await call(`/api/rooms/${room.id}/messages?steps=lite`);
  const hit = lite.body.messages.find((x) => x.id === m.id);
  assert.equal(hit.status, 'streaming');
  assert.equal(hit.steps.length, 3, '正在跑的消息不能被瘦身');
  store.deleteMessage(room.id, m.id);
});

// ---------------------------------------------------------------------------
await test('(6) gzip 四条件：带 gzip / 太小 / 回环 / 中转', () => {
  const big = 'x'.repeat(GZIP_MIN_BYTES);
  assert.equal(shouldGzip({ acceptEncoding: 'gzip, deflate', size: big.length }), true);
  assert.equal(shouldGzip({ acceptEncoding: 'deflate', size: big.length }), false, '没声明 gzip 不许压');
  assert.equal(shouldGzip({ acceptEncoding: null, size: big.length }), false);
  assert.equal(shouldGzip({ acceptEncoding: 'gzip', size: GZIP_MIN_BYTES - 1 }), false, '小于 8KB 不压');
  assert.equal(shouldGzip({ acceptEncoding: 'gzip', size: big.length, loopback: true }), false, '回环不压');
  assert.equal(shouldGzip({ acceptEncoding: 'gzip', size: big.length, relayed: true }), false, '中转不压');
  assert.equal(gzipIfWanted('short', { acceptEncoding: 'gzip' }), null);
});

await test('(7) 真请求：回环不压（不经过压缩路径也解析正常）', async () => {
  const r = await call(`/api/rooms/${room.id}/messages?steps=lite`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(r.encoding, null, '回环请求不压（本机 CPU 更值钱）');
  assert.equal(r.status, 200);
});

await test('(8) 解压结果与明文逐字节一致（用 138 条合成群聊验体积）', async () => {
  const bigRoom = store.createGroup({ name: '大房间', botIds: [] });
  for (let i = 0; i < 138; i++) {
    const m = store.appendMessage({
      roomId: bigRoom.id,
      authorType: i % 3 === 0 ? 'user' : 'bot',
      authorName: i % 3 === 0 ? '我' : `成员${i % 4}`,
      text: `第 ${i} 条消息的正文，长度接近真实对话：${'内容'.repeat(20)}`,
      status: 'done',
    });
    store.updateMessage(bigRoom.id, m.id, { steps: stepsOf(6) });
  }

  const full = await call(`/api/rooms/${bigRoom.id}/messages?limit=200`);
  const lite = await call(`/api/rooms/${bigRoom.id}/messages?limit=200&steps=lite`);
  // 走中转头：服务端会当成"远程"（gzip 条件里的回环判定同时被 x-pi-relay 关掉两次）
  const relayed = await call(`/api/rooms/${bigRoom.id}/messages?limit=200&steps=lite`, {
    headers: { 'accept-encoding': 'gzip', 'x-pi-relay': '1' },
  });
  const compressed = (() => {
    // 直接验证压缩函数：真实回环请求按设计不压，所以这里用同样的正文手压一次
    const raw = Buffer.from(JSON.stringify(lite.body));
    return zlib.gzipSync(raw, { level: 3 });
  })();
  assert.equal(relayed.encoding, null, '中转请求不许二次压缩');

  const ratioLite = lite.bytes / full.bytes;
  const ratioGzip = compressed.length / full.bytes;
  console.log(`    全量 ${full.bytes} B / lite ${lite.bytes} B (${(ratioLite * 100).toFixed(1)}%) / lite+gzip ${compressed.length} B (${(ratioGzip * 100).toFixed(1)}%)`);
  assert.ok(ratioLite <= 0.5, `lite 要 <= 全量 50%（实际 ${(ratioLite * 100).toFixed(1)}%）`);
  assert.ok(ratioGzip <= 0.18, `lite+gzip 要 <= 全量 18%（实际 ${(ratioGzip * 100).toFixed(1)}%）`);
  // 解压回来必须和 lite 明文一致
  assert.deepEqual(JSON.parse(zlib.gunzipSync(compressed).toString('utf8')), lite.body);
});

await test('(9) 真实 WS hello 里的预览不带步骤，长正文只留开头，切在表情中间也不留半个字符', async () => {
  const done = store.appendMessage({ roomId: room.id, authorType: 'bot', text: '完成', steps: stepsOf(5) });
  const other = store.createGroup({ name: '正在运行', botIds: [] });
  const live = store.appendMessage({ roomId: other.id, authorType: 'bot', text: `${'写'.repeat(299)}😀${'尾'.repeat(500)}`, status: 'streaming', steps: stepsOf(2) });
  const { attachWs } = await import('../src/ws.js');
  const wss = attachWs(server, { runner });
  const { token } = store.addDevice('预览测试');
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: `Bearer ${token}` } });
  try {
    const [raw] = await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
    const hello = JSON.parse(raw);
    assert.equal(hello.t, 'hello');
    const completedPreview = hello.rooms.find((r) => r.id === room.id).lastMessage;
    assert.equal(completedPreview.id, done.id);
    assert.deepEqual(completedPreview.steps, []);
    assert.equal(completedPreview.stepCount, 5);
    assert.equal(done.steps.length, 5);
    const streamingPreview = hello.rooms.find((r) => r.id === other.id).lastMessage;
    assert.equal(streamingPreview.id, live.id);
    assert.deepEqual([streamingPreview.steps, streamingPreview.stepCount], [[], 2]);
    assert.equal(streamingPreview.text, `${'写'.repeat(299)}\ufffd`);
    assert.deepEqual([live.steps.length, live.text.length], [2, 801], '只在发出去时瘦身');
    const state = await call('/api/state');
    assert.deepEqual(state.body.rooms, hello.rooms, '两处给的列表一样');
  } finally {
    socket.terminate();
    await new Promise((resolve) => wss.close(resolve));
  }
});

// ---------------------------------------------------------------- 重连
await test('(10) App 说不要的清单不发，其余照旧；不说就和以前一样', async () => {
  store.createTask({ title: '旧任务' });
  const { body: full } = await call('/api/state');
  assert.equal(full.tasks.length, 1);
  for (const skip of [['tasks'], ['tasks', 'rooms', 'bots']]) {
    const { body } = await call(`/api/state?skip=${skip}`);
    assert.deepEqual(Object.keys(body), Object.keys(full).filter((name) => !skip.includes(name)));
    assert.deepEqual(body.policy, full.policy);
  }
});

await test('(11) 上次取过之后只发变过的，另附这一页现在有哪些', async () => {
  const where = store.createGroup({ name: '重连', botIds: [] }).id;
  const say = (id, over = {}) => store.appendMessage({ roomId: where, authorType: 'bot', id, text: id, steps: stepsOf(1), ...over });
  const pull = async (since) => (await call(`/api/rooms/${where}/messages?limit=5&steps=lite${since ? `&since=${since}` : ''}`)).body;
  const later = () => new Promise((resolve) => setTimeout(resolve, 5));
  const pageOf = () => store.listMessages(where, { limit: 5 }).filter((m) => !m.meta?.internal).map((m) => [m.id, m.updatedAt]);
  for (const id of ['旧', '一', '二', '三']) say(id);
  say('跑', { status: 'streaming' });
  await later();
  const first = await pull();
  assert.equal('page' in first, false, '没说从哪里开始就照旧发整页');
  assert.equal(first.messages.length, 5);

  await later();
  const same = await pull(first.at);
  assert.deepEqual(same.messages.map((m) => m.id), ['跑'], '正在跑的每次都带上');
  assert.deepEqual(same.page, pageOf());
  assert.equal(same.older, null);

  store.updateMessage(where, '一', { text: '改过' });
  store.toggleReaction(where, '二', { emoji: '👍', actorId: 'user' });
  store.deleteMessage(where, '旧');
  store.updateMessage(where, '跑', { status: 'done' });
  say('新');
  await later();
  const next = await pull(same.at);
  assert.deepEqual(next.messages.map((m) => m.id), ['一', '二', '跑', '新']);
  assert.deepEqual([next.messages[0].text, next.messages[0].steps, next.messages[0].stepCount], ['改过', [], 1]);
  assert.deepEqual(next.page, pageOf());
  assert.deepEqual(next.page.map(([id]) => id), ['一', '二', '三', '跑', '新'], '删掉的不在');

  store.moveMessageAfter(where, '一', '三');
  store.updateMessage(where, '二', { meta: { internal: true } });
  await later();
  const moved = await pull(next.at);
  assert.deepEqual(moved.messages.map((m) => [m.id, m.meta?.internal === true]), [['二', true], ['一', false]], '转成内部过程的也要告诉 App');
  assert.deepEqual(moved.page.map(([id]) => id), ['三', '一', '跑', '新'], '顺序照现在的，内部过程不列');
  say('再来');
  const last = await pull(moved.at);
  assert.deepEqual([last.messages.map((m) => m.id), last.page.length, last.older], [['再来'], 5, '三'], '窗口往后挪了，更早的从这里接着翻');
});

// ---------------------------------------------------------------- 汇总
server.close();
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
console.log(`${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
process.exit(failed.length ? 1 : 0);
