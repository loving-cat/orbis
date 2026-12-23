/** 房间侧栏回归。--frames 把真实 Store/WS 快照和事件交给 Flutter 重放。 */
import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-room-activity-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture, ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'), ORBIS_PROBE: '0',
});
const { Store } = await import('../src/store.js');
const { createBus } = await import('../src/bus.js');
const { mirrorDelegatedResult } = await import('../src/delegated-delivery.js');
const { finishOrSilenceTurnBubble } = await import('../src/runner/stream-bubbles.js');
const { deleteAttachment } = await import('../src/attachments.js');
const { attachWs } = await import('../src/ws.js');

const bus = createBus();
const store = new Store({ memory: true, bus });
const worker = store.createBot({ name: 'worker' });
const lead = store.createBot({ name: 'lead' });
const group = (name) => {
  const room = store.createGroup({ name, botIds: [lead.id], leadBotId: lead.id });
  Object.assign(room, { createdAt: 10, lastReadAt: 5, lastMessageAt: 10 });
  return room;
};
const append = (room, id, createdAt, extra = {}) => store.appendMessage({
  id, roomId: room.id, authorId: lead.id, authorType: 'bot', text: id, createdAt, ...extra,
}, { silent: true });
const snapshot = (a, b) => structuredClone(store.listRooms().filter((r) => r === a || r === b).map((r) => store.roomSummary(r)));
const runner = { store, bus, config: store.config, availableModels: [], modelLabel: () => null, sessions: new Map() };
const server = http.createServer();
const wss = attachWs(server, { runner });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { token } = store.addDevice('room-test');
const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?token=${encodeURIComponent(token)}`);
const frames = on(socket, 'message', { signal: AbortSignal.timeout(15000) });
async function receive(type) {
  for (;;) {
    const { value } = await frames.next();
    const ev = JSON.parse(value[0]);
    if (ev.t === type) return ev;
  }
}

async function delegatedFrames() {
  const a = group('A'), b = group('B');
  append(a, 'writing', 100, { status: 'streaming' });
  append(b, 'other', 200);
  const before = snapshot(a, b);
  const source = store.ensureDm(worker.id);
  append(source, 'result', 250, { authorId: worker.id, text: 'delivered', meta: { dispatchId: 'dsp_1', progress: true } });
  const realNow = Date.now;
  let id;
  try {
    Date.now = () => 300;
    id = mirrorDelegatedResult({ store, callerRoomId: a.id, workerRoomId: source.id, worker, callerId: lead.id, dispatchId: 'dsp_1' }).messageId;
  } finally { Date.now = realNow; }
  const inserted = await receive('msg.new');
  const after = snapshot(a, b);
  const order = store.listMessages(a.id).map((m) => m.id);
  finishOrSilenceTurnBubble({ store, bus, roomId: a.id, msgId: 'writing', update: { text: 'finished', status: 'done' } });
  const finished = await receive('msg.done');
  store.moveMessageAfter(a.id, id, 'writing');
  const moved = await receive('msg.moved');
  store.moveMessageAfter(a.id, 'writing', id);
  const movedBack = await receive('msg.moved');
  store.deleteMessage(a.id, id);
  return { a: a.id, b: b.id, id, before, inserted, after, order, finished, moved, movedBack, deleted: await receive('msg.deleted') };
}

async function tiedActivityFrames() {
  const rooms = [group('同毫秒甲'), group('同毫秒乙')];
  const [a, b] = rooms.sort((left, right) => left.id < right.id ? -1 : 1);
  append(a, 'tie-older', 100);
  append(b, 'tie-other', 200);
  const before = snapshot(a, b);
  store.appendMessage({ id: 'tie-new', roomId: a.id, authorType: 'user', text: '同毫秒活动', createdAt: 200 });
  return { a: a.id, b: b.id, before, event: await receive('msg.new'), after: snapshot(a, b) };
}

async function deletionFrames() {
  const a = group('A'), b = group('B');
  append(a, 'direct', 100, { steps: [{ tool: 'read' }], attachments: [{ id: 'removed' }, { id: 'keep' }] });
  deleteAttachment('removed', { markMissing: true });
  for (let i = 0; i < 200; i++) append(a, `progress-${i}`, 1000 + i, { meta: { progress: true } });
  append(a, 'temporary', 300);
  append(b, 'other', 150);
  const before = snapshot(a, b);
  const page = store.listMessages(a.id, { limit: 200 });
  store.deleteMessage(a.id, 'temporary');
  const deleted = await receive('msg.deleted');
  const after = snapshot(a, b);
  const history = store.listMessages(a.id, { limit: 500 });
  store.deleteMessage(a.id, 'direct');
  return { a: a.id, b: b.id, before, page, history, deleted, after, empty: await receive('msg.deleted') };
}

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`✓ ${name}`); passed++; }
  catch (err) { console.error(`✗ ${name}\n${err.stack}`); failed++; }
}

try {
  await receive('hello');
  const delivery = await delegatedFrames();
  const deletion = await deletionFrames();
  const tied = await tiedActivityFrames();
  if (process.argv.includes('--frames')) {
    console.log(JSON.stringify({ delivery, deletion, tied }));
  } else {
    test('同优先级同活动时间用房间 ID 决胜，重连和实时增量的起始顺序可不同', () => {
      assert.deepEqual(tied.before.map((r) => r.id), [tied.b, tied.a]);
      assert.deepEqual(tied.after.map((r) => r.lastMessageAt), [200, 200]);
      assert.deepEqual(tied.after.map((r) => r.id), [tied.a, tied.b]);
    });
    test('mirrorDelegatedResult 插到旧流之前，房间按较新的实际交付排序', () => {
      const { a, id, after, inserted, order } = delivery;
      assert.deepEqual(order, [id, 'writing']);
      assert.equal(inserted.insertBefore, 'writing');
      assert.equal(inserted.msg.kind, 'delegated');
      assert.equal(inserted.msg.createdAt, 300);
      assert.equal(after.find((r) => r.id === a).lastMessage.id, 'writing');
      assert.equal(after.find((r) => r.id === a).lastMessageAt, 300);
      assert.equal(after[0].id, a);
    });
    test('删除排序时间来源（非预览消息）也回退到剩余活动', () => {
      assert.equal(delivery.deleted.roomPreview?.lastMessage?.id, 'writing');
      assert.equal(delivery.deleted.roomPreview.lastMessageAt, 100);
    });
    test('202 条的 200 条尾页没有 direct；真实删除帧携带页外瘦预览并排除已删附件', () => {
      const { a, b, before, page, after, deleted, empty } = deletion;
      assert.equal(before[0].id, a);
      assert.equal(page.length, 200);
      assert.equal(page.filter((m) => m.meta?.progress !== true).length, 1);
      assert.equal(after[0].id, b);
      assert.equal(after[1].lastMessageAt, 100);
      assert.equal(deleted.roomPreview?.lastMessage?.id, 'direct');
      assert.deepEqual(deleted.roomPreview.lastMessage.steps, []);
      assert.equal(deleted.roomPreview.lastMessage.stepCount, 1);
      assert.deepEqual(deleted.roomPreview.lastMessage.attachments.map((x) => x.id), ['keep']);
      assert.deepEqual(empty.roomPreview, { lastMessage: null, lastMessageAt: 10 });
    });
    test('空房保留业务时间；删除唯一消息退回创建时间；忽略旧 progress 污染', () => {
      const r = group('empty');
      r.lastMessageAt = 77;
      assert.equal(store.roomSummary(r).lastMessageAt, 77);
      append(r, 'sole', 123);
      store.deleteMessage(r.id, 'sole');
      assert.equal(store.roomSummary(r).lastMessageAt, 10);
      append(r, 'old-progress', 9999, { meta: { progress: true } });
      r.lastMessageAt = 9999;
      assert.deepEqual(store.effectiveLastMessage(r), { lastMessage: null, lastMessageAt: 10 });
    });
    test('排序与原始房间时间均使用未读同毫秒校正后的 createdAt', () => {
      const r = group('collision');
      r.lastReadAt = 160;
      const m = append(r, 'collision', 160);
      assert.equal(m.createdAt, 161);
      assert.equal(r.lastMessageAt, 161);
      assert.equal(store.roomSummary(r).lastMessageAt, 161);
    });
    test('已读与真实流式收尾同毫秒，完成态要计未读而房间排序仍用创建时间', () => {
      const r = group('same-ms-finish');
      const nowBefore = Date.now;
      try {
        Date.now = () => 300;
        const live = append(r, 'live-finish', 160, { status: 'streaming' });
        store.markRoomRead(r.id, { readAt: 300 });
        finishOrSilenceTurnBubble({ store, bus, roomId: r.id, msgId: live.id, update: { status: 'done', text: '本轮交付' } });
        assert.equal(store.roomSummary(r).unreadCount, 1);
        assert.equal(store.roomSummary(r).lastMessageAt, 160);
        store.markRoomRead(r.id);
        assert.equal(store.roomSummary(r).unreadCount, 0);
        store.updateMessage(r.id, live.id, { status: 'streaming' });
        store.updateMessage(r.id, live.id, { status: 'done', doneAt: 160 });
        assert.equal(live.doneAt, 160, '显式记录的历史完成时间保持原值');
        assert.equal(store.roomSummary(r).unreadCount, 0);
      } finally { Date.now = nowBefore; }
    });
    test('满房插队裁掉旧活动源，insertBefore 仍指真实后继，元数据变更同步更新投影', () => {
      const room = group('full-room');
      const original = store.config;
      store.config = { ...original, maxMessagesPerRoom: 3 };
      let event;
      const record = (e) => { event = e; };
      bus.on('event', record);
      try {
        append(room, 'max', 500);
        append(room, 'stream', 100, { status: 'streaming' });
        append(room, 'tail', 200);
        store.appendMessage({ roomId: room.id, id: 'interjection', createdAt: 150 }, { beforeStreaming: true });
        assert.equal(event.insertBefore, 'stream');
        assert.equal(event.roomPreview.lastMessageAt, 200);
        assert.equal(event.roomPreview.lastMessage.id, 'tail');
        store.updateMessage(room.id, 'tail', { meta: { progress: true } });
        assert.equal(event.roomPreview.lastMessageAt, 150);
        assert.equal(event.roomPreview.lastMessage.id, 'stream');
      } finally {
        store.config = original;
        bus.off('event', record);
      }
    });
    test('listRooms 保留原对象、每房仅计算一次，置顶优先于主控', () => {
      const r = group('pinned');
      r.pinned = true;
      const scans = [];
      const original = store.effectiveLastMessage.bind(store);
      store.effectiveLastMessage = (room) => { scans.push(room.id); return original(room); };
      try {
        const rows = store.listRooms();
        assert.equal(rows[0], r);
        assert.equal(rows[1].botIds[0], store.mainBot().id);
        assert.equal(scans.length, new Set(scans).size);
        scans.length = 0;
        assert.deepEqual(store.listRooms({ summaries: true }).map((s) => s.messageCount), rows.map((r) => store.messages.get(r.id).length));
        assert.equal(scans.length, rows.length, 'hello/HTTP 共用排序时算过的同一个投影');
      } finally { store.effectiveLastMessage = original; }
    });
    console.log(`${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  }
} finally {
  await frames.return();
  socket.terminate();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(fixture, { recursive: true, force: true });
}
