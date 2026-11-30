/**
 * 未读数单一真源：纯判定 + store 写入侧 + HTTP/WS 已读同步。
 *
 * 守的关键（都是真机上出过的）：
 *   1. 老 state.json 没有 lastReadAt → 升级后**不能**把历史 500 条算成 99+；
 *   2. 用户自己发的消息不算未读，且会推进已读游标；
 *   3. streaming / aborted / [PASS] / 系统提示都不算未读；
 *   4. 同一条消息重复 update 不会重复计数（lastReadAt 单调）；
 *   5. `POST /api/rooms/:id/read` 单调推进 + 广播 `room.read`（跨端同步）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-unread-'));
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
const { isCountableUnreadMessage, computeRoomUnread } = await import(src('unread.js'));
const { store } = await import(src('store.js'));
const { createHttpServer } = await import(src('http.js'));
const { Pairing } = await import(src('pairing.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || String(err) });
  }
}

const botMsg = (over = {}) => ({
  authorType: 'bot',
  status: 'done',
  text: '做完了',
  createdAt: 1000,
  attachments: [],
  ...over,
});

// ---------------------------------------------------------------- 纯判定

await test('isCountableUnreadMessage：只认说完的 Bot 消息（正文或附件）', () => {
  assert.equal(isCountableUnreadMessage(botMsg()), true);
  assert.equal(isCountableUnreadMessage(botMsg({ text: '' })), false);
  assert.equal(isCountableUnreadMessage(botMsg({ text: '[PASS]' })), false);
  assert.equal(isCountableUnreadMessage(botMsg({ text: 'PASS' })), false);
  assert.equal(isCountableUnreadMessage(botMsg({ text: '', attachments: [{ id: 'a1', name: 'x.pdf' }] })), true);
  assert.equal(isCountableUnreadMessage(botMsg({ authorType: 'user' })), false);
  assert.equal(isCountableUnreadMessage(botMsg({ authorType: 'system' })), false);
  assert.equal(isCountableUnreadMessage(botMsg({ status: 'streaming' })), false);
  assert.equal(isCountableUnreadMessage(botMsg({ status: 'aborted' })), false);
  assert.equal(isCountableUnreadMessage(null), false);
});

await test('computeRoomUnread：老房间无 lastReadAt 不倒灌历史', () => {
  const history = Array.from({ length: 500 }, (_, i) => botMsg({ createdAt: i + 1 }));
  assert.equal(computeRoomUnread({}, history), 0, '升级后不能把历史算成未读');
  assert.equal(computeRoomUnread({ unread: true }, history), 1, '手动标未读至少 1');
  const room = { lastReadAt: 400 };
  assert.equal(computeRoomUnread(room, history), 100, '只算已读位之后的');
});

// ---------------------------------------------------------------- store

await test('store：老房间收到新 Bot 消息只记 1 条未读（倒灌保护）', () => {
  const bot = store.createBot({ name: '未读测试员', persona: 't' });
  const room = store.ensureDm(bot.id);
  // 模拟老 state.json：删掉 lastReadAt，并塞 500 条历史
  delete store.state.rooms[room.id].lastReadAt;
  store.messages.set(room.id, Array.from({ length: 500 }, (_, i) => ({
    id: `old_${i}`, roomId: room.id, authorType: 'bot', authorName: 'x',
    text: `历史 ${i}`, status: 'done', createdAt: i + 1,
  })));
  const before = store.roomSummary(store.state.rooms[room.id]);
  assert.equal(before.unreadCount, 0, '历史消息不该算未读');

  const fresh = store.appendMessage({
    roomId: room.id, authorType: 'bot', authorName: bot.name, text: '新消息', status: 'done',
  });
  const after = store.roomSummary(store.state.rooms[room.id]);
  assert.equal(after.unreadCount, 1, `新消息应记 1 条（实际 ${after.unreadCount}）`);
  assert.ok(Number(after.lastReadAt) > 0, '老房间首次新消息要锚定已读位');
  assert.ok(Number(after.lastReadAt) <= Number(fresh.createdAt));
});

await test('store：用户发言 = 已读（推进游标 + 清手动未读）', () => {
  const bot = store.createBot({ name: '未读测试员2', persona: 't' });
  const room = store.ensureDm(bot.id);
  store.appendMessage({ roomId: room.id, authorType: 'bot', authorName: bot.name, text: '回你一句', status: 'done' });
  assert.equal(store.roomSummary(store.state.rooms[room.id]).unreadCount, 1);
  store.state.rooms[room.id].unread = true;
  store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '收到', status: 'done' });
  const summary = store.roomSummary(store.state.rooms[room.id]);
  assert.equal(summary.unreadCount, 0);
  assert.equal(store.state.rooms[room.id].unread, false);
});

await test('store.markRoomRead：单调推进，绝不倒退', () => {
  const bot = store.createBot({ name: '未读测试员3', persona: 't' });
  const room = store.ensureDm(bot.id);
  store.appendMessage({ roomId: room.id, authorType: 'bot', authorName: bot.name, text: '一', status: 'done' });
  const first = store.markRoomRead(room.id);
  assert.equal(first.unreadCount, 0);
  const second = store.markRoomRead(room.id, { readAt: 1 });
  assert.ok(second.lastReadAt >= first.lastReadAt, '不允许倒退');
  assert.equal(store.markRoomRead('r_missing'), null);
})

await test('store.markRoomRead：客户端传来的未来时间戳被钳位（时钟偏差不漏计）', () => {
  const bot = store.createBot({ name: '未读测试员4', persona: 't' });
  const room = store.ensureDm(bot.id);
  store.appendMessage({ roomId: room.id, authorType: 'bot', authorName: bot.name, text: '一', status: 'done' });
  // 手机时钟比服务器快 60 秒：直接采信就会把此后一分钟内的新消息全吞了
  const future = Date.now() + 60_000;
  const res = store.markRoomRead(room.id, { readAt: future });
  assert.ok(res.lastReadAt <= Date.now() + 1000, '游标不能被推到未来');

  const msg = store.appendMessage({
    roomId: room.id, authorType: 'bot', authorName: bot.name, text: '二', status: 'done',
  });
  assert.ok(msg.createdAt > res.lastReadAt - 1, '新消息的 createdAt 必须晚于已读游标');
  assert.equal(store.roomSummary(store.state.rooms[room.id]).unreadCount, 1, '钳位后新消息仍要计未读');
});

// ---------------------------------------------------------------- HTTP + WS

const runner = {
  store,
  bus: store.bus,
  modelLabel: () => 'test', initNote: '', contextUsage: () => ({}),
  sessions: new Map(), isBusy: () => false, stats: null, health: null, model: 'test',
  escalate: async () => {}, abortManagedTask: () => {},
};
const server = createHttpServer({ runner, pairing: new Pairing() });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const { token } = store.addDevice('未读测试机');

function post(pathname, body = null) {
  return new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}`, 'x-orbis-client': 'test' };
    if (body) headers['content-type'] = 'application/json';
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

await test('HTTP POST /read：推进 + room.read 广播 + 404', async () => {
  const bot = store.createBot({ name: '未读测试员4', persona: 't' });
  const room = store.ensureDm(bot.id);
  store.appendMessage({ roomId: room.id, authorType: 'bot', authorName: bot.name, text: '回一句', status: 'done' });
  const events = [];
  const listener = (event) => {
    if (event?.t === 'room.read') events.push(event);
  };
  store.bus.on('event', listener);
  try {
    const res = await post(`/api/rooms/${room.id}/read`, {});
    assert.equal(res.status, 200);
    assert.equal(res.json.unreadCount, 0);
    assert.ok(res.json.lastReadAt > 0);
    assert.equal(events.length, 1, '要广播 room.read 给其它端');
    assert.equal(events[0].roomId, room.id);
    assert.equal(events[0].unreadCount, 0);
    assert.equal(store.roomSummary(store.state.rooms[room.id]).unreadCount, 0);

    const missing = await post('/api/rooms/r_missing/read', {});
    assert.equal(missing.status, 404);
  } finally {
    store.bus.off?.('event', listener);
  }
});


await test('进展回执（meta.progress）不计入成员私聊未读', () => {
  const bot = store.createBot({ name: '进展回执测试员', persona: 't' });
  const room = store.ensureDm(bot.id);
  assert.equal(
    isCountableUnreadMessage({
      authorType: 'bot', status: 'done', text: '进展：已抓取 200 只', meta: { progress: true },
    }),
    false,
    '团队群镜像过来的进展回执不是给用户的消息',
  );
  assert.equal(
    isCountableUnreadMessage({ authorType: 'bot', status: 'done', text: '做好了' }),
    true,
  );
  store.appendMessage({
    roomId: room.id, authorType: 'bot', authorName: bot.name,
    text: '进展：已抓取 200 只', status: 'done', meta: { progress: true },
  });
  assert.equal(store.roomSummary(store.state.rooms[room.id]).unreadCount, 0, '回执不能加未读');
  store.appendMessage({
    roomId: room.id, authorType: 'bot', authorName: bot.name, text: '做好了', status: 'done',
  });
  assert.equal(store.roomSummary(store.state.rooms[room.id]).unreadCount, 1, '真正的回复仍然计 1');
});

server.close();

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`\n未读数：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
