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
const { isCountableUnreadMessage, isDecisionMessage, isGroupInternalReply, computeRoomUnread } = await import(src('unread.js'));
const { isGroupMemoryMaterial } = await import(src('memory-digest.js'));
const { store } = await import(src('store.js'));
const { createHttpServer } = await import(src('http.js'));
const { Pairing } = await import(src('pairing.js'));
const { PiRunner } = await import(src('pi-runner.js'));
const { executeTurn } = await import(src('runner/turn-executor.js'));
const { executeGroupRound } = await import(src('runner/group-orchestrator.js'));
const { createTaskRun } = await import(src('tasks/task-run-factory.js'));
const { reduceTaskRun } = await import(src('tasks/task-reduce.js'));
const { reserveRootBudget, startRootBudget } = await import(src('tasks/task-budget-coordinator.js'));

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

await test('computeRoomUnread：按 doneAt ?? createdAt 计（老消息没有 doneAt 回落 createdAt）', () => {
  const room = { lastReadAt: 500 };
  assert.equal(computeRoomUnread(room, [botMsg({ createdAt: 100, doneAt: 600 })]), 1, '开跑早、说完晚 → 计');
  assert.equal(computeRoomUnread(room, [botMsg({ createdAt: 100, doneAt: 400 })]), 0, '读之前就说完了 → 不计');
  assert.equal(computeRoomUnread(room, [botMsg({ createdAt: 600 })]), 1, '老消息没有 doneAt → 回落 createdAt');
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

// ★ 跑完的长任务漏计（真机口径）：占位气泡开跑时就建好，用户中途看一眼（已读位越过它的
//   createdAt）再离开，跑完的结论旧逻辑按 createdAt 算成「已读」。时间戳全部显式给，
//   不靠 sleep —— Windows 的时钟粒度会让同毫秒的先后关系抖动。
await test('store：私聊开跑后中途看一眼离开，跑完按 doneAt 计 1 条未读', () => {
  const bot = store.createBot({ name: '长任务未读员', persona: 't' });
  const room = store.ensureDm(bot.id);
  const t0 = Date.now() - 60_000;
  store.state.rooms[room.id].lastReadAt = t0 - 1;
  store.appendMessage({
    roomId: room.id, authorType: 'user', authorName: '我', text: '把 X 重构一下', status: 'done', createdAt: t0,
  });
  const live = store.appendMessage({
    roomId: room.id, authorType: 'bot', authorId: bot.id, authorName: bot.name,
    text: '', status: 'streaming', createdAt: t0 + 10,
  });
  // 它干活时用户看了一眼，然后离开
  store.markRoomRead(room.id, { readAt: t0 + 20 });
  assert.equal(store.state.rooms[room.id].lastReadAt, t0 + 20);
  const done = store.updateMessage(room.id, live.id, {
    text: '重构完成，改了 3 个文件。', status: 'done', doneAt: t0 + 30,
  });
  assert.equal(done.doneAt, t0 + 30);
  assert.equal(
    store.roomSummary(store.state.rooms[room.id]).unreadCount, 1,
    '跑完的结论必须计未读（按 createdAt 会算成 0）',
  );
  store.markRoomRead(room.id);
  assert.equal(store.roomSummary(store.state.rooms[room.id]).unreadCount, 0, '看过之后归 0');
});

await test('store：群里前端先交、看一眼离开、后端后交 → 后交那条计 1 条未读', () => {
  const fe = store.createBot({ name: '未读前端', persona: 't' });
  const be = store.createBot({ name: '未读后端', persona: 't' });
  const group = store.createGroup({ name: '未读项目群', botIds: [fe.id, be.id], leadBotId: fe.id });
  const t0 = Date.now() - 60_000;
  store.state.rooms[group.id].lastReadAt = t0 - 1;
  store.appendMessage({
    roomId: group.id, authorType: 'user', authorName: '我', text: '@未读前端 @未读后端 一起做', status: 'done', createdAt: t0,
  });
  const a = store.appendMessage({
    roomId: group.id, authorType: 'bot', authorId: fe.id, authorName: fe.name, text: '', status: 'streaming', createdAt: t0 + 10,
  });
  const b = store.appendMessage({
    roomId: group.id, authorType: 'bot', authorId: be.id, authorName: be.name, text: '', status: 'streaming', createdAt: t0 + 10,
  });
  store.updateMessage(group.id, a.id, { text: '页面好了', status: 'done', doneAt: t0 + 20 });
  store.markRoomRead(group.id, { readAt: t0 + 25 }); // 点开看了前端那条，然后离开
  assert.equal(store.roomSummary(store.state.rooms[group.id]).unreadCount, 0);
  store.updateMessage(group.id, b.id, { text: '接口也好了', status: 'done', doneAt: t0 + 40 });
  assert.equal(
    store.roomSummary(store.state.rooms[group.id]).unreadCount, 1,
    '后交的那条不能因为中途看过一眼就漏计',
  );
  store.markRoomRead(group.id);
  assert.equal(store.roomSummary(store.state.rooms[group.id]).unreadCount, 0, '看过之后归 0');
});

await test('store.updateMessage：每次转为 done 才记 doneAt（done 后的修订不改；重开再完成重记）', () => {
  const bot = store.createBot({ name: 'doneAt 守门员', persona: 't' });
  const room = store.ensureDm(bot.id);
  const live = store.appendMessage({
    roomId: room.id, authorType: 'bot', authorId: bot.id, authorName: bot.name, text: '', status: 'streaming',
  });
  assert.equal(live.doneAt, undefined, '还在写的消息没有 doneAt');
  const first = store.updateMessage(room.id, live.id, { text: '一', status: 'done' });
  assert.ok(Number(first.doneAt) >= Number(live.createdAt), '没传 doneAt 时取 now()');
  const stamp = first.doneAt;
  store.updateMessage(room.id, live.id, { text: '一（补一句）' });
  store.updateMessage(room.id, live.id, { status: 'done', meta: { re: 'x' } });
  assert.equal(store.getMessage(room.id, live.id).doneAt, stamp, '已经是 done 的修订不能改 doneAt');
  store.updateMessage(room.id, live.id, { status: 'streaming' });
  const again = store.updateMessage(room.id, live.id, { status: 'done', doneAt: stamp + 5000 });
  assert.equal(again.doneAt, stamp + 5000, '重开再完成要重记');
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

await test('isGroupInternalReply & isCountableUnreadMessage：群内中间协作不算未读，决策与收尾汇报才算', () => {
  assert.equal(isGroupInternalReply({ groupTurn: false, groupPeerTurn: true, hasLead: true }), false, '私聊不算群内中间协作');
  assert.equal(isGroupInternalReply({ groupTurn: true, handedOff: true }), true, '负责人/成员中间 @ 交接属于内部协作');
  assert.equal(isGroupInternalReply({ groupTurn: true, continuing: true }), true, '自动续段中间态属于内部协作');
  assert.equal(
    isGroupInternalReply({ groupTurn: true, groupPeerTurn: true, hasLead: true, isLead: false }),
    true,
    '有负责人的部门里，成员接同伴派活后的回复属于内部协作',
  );
  assert.equal(
    isGroupInternalReply({ groupTurn: true, groupClosing: true, handedOff: true }),
    false,
    '团队收尾汇报必须对外算气泡',
  );
  assert.equal(
    isGroupInternalReply({ groupTurn: true, groupPeerTurn: true, hasLead: true, isLead: false, waitingUser: true }),
    false,
    '停下来等用户做决定必须算气泡',
  );
  assert.equal(
    isGroupInternalReply({ groupTurn: true, groupPeerTurn: false, hasLead: true, isLead: true, handedOff: false }),
    false,
    '负责人波次复盘不再 @ 任何人（直接收口汇报）必须算气泡',
  );
  assert.equal(
    isGroupInternalReply({ groupTurn: true, groupPeerTurn: false, hasLead: true, isLead: false, handedOff: false }),
    false,
    '用户直接点名成员且无下游交接必须算气泡',
  );

  assert.equal(isDecisionMessage({ kind: 'approval' }), true);
  assert.equal(isDecisionMessage({ kind: 'ask' }), true);
  assert.equal(isDecisionMessage({ kind: 'confirmation' }), true);
  assert.equal(isDecisionMessage({ meta: { needsUser: true } }), true);
  assert.equal(isDecisionMessage(botMsg()), false);

  assert.equal(
    isCountableUnreadMessage(botMsg({ text: '已交给测试同事核对', meta: { groupInternal: true } })),
    false,
    'groupInternal 普通回复不计未读',
  );
  assert.equal(
    isCountableUnreadMessage(botMsg({ kind: 'approval', text: '请批准删除', meta: { groupInternal: true, approvalId: 'a1' } })),
    true,
    '即使带 groupInternal，决策卡仍必须计未读',
  );
  assert.equal(
    isCountableUnreadMessage(botMsg({ text: '团队全部做完，这是最终结论', meta: { groupClosing: true } })),
    true,
    'groupClosing 收尾汇报必须计未读',
  );
});

await test('★ store：群进度镜像写进成员私聊后，不顶掉私聊 lastMessageAt 与 lastMessage 预览', () => {
  const bot = store.createBot({ name: '进度不顶私聊测试员', persona: 't' });
  const dm = store.ensureDm(bot.id);
  // 锚定到早先的已读位，避免 createBot/ensureDm 初始化的 now() 把测试用的 createdAt: 1000 抬成现在时间
  store.state.rooms[dm.id].lastReadAt = 500;
  const directReply = store.appendMessage({
    roomId: dm.id, authorType: 'bot', authorId: bot.id, authorName: bot.name,
    text: '这是你刚才问我的私聊结论', status: 'done', createdAt: 1000,
  });
  store.markRoomRead(dm.id, { readAt: 1500 });
  const mirror = store.appendMessage({
    roomId: dm.id, authorType: 'bot', authorId: bot.id, authorName: bot.name,
    text: '在项目群里跑完第 3 轮细节检查', status: 'done', createdAt: 9999,
    meta: { progress: true, fromRoomId: 'g_1', phase: 'done' },
  });
  assert.equal(mirror.meta.progress, true);
  const summary = store.roomSummary(store.state.rooms[dm.id]);
  assert.equal(summary.lastMessageAt, 1000, 'progress 回执绝不能把成员私聊顶到侧边栏最上面');
  assert.equal(summary.lastMessage?.id, directReply.id, '私聊预览不能被群进度回执抢走');
  assert.equal(summary.unreadCount, 0, 'progress 回执不计未读');
});

await test('★ executeTurn 端到端：成员中间回复标 groupInternal 且跳过自动摘要；收尾汇报标 groupClosing 并计 1 条未读', async () => {
  const lead = store.createBot({ name: '端到端组长', persona: 't' });
  const worker = store.createBot({ name: '端到端成员', persona: 't' });
  const group = store.createGroup({ name: '端到端未读群', botIds: [lead.id, worker.id], leadBotId: lead.id });
  store.appendMessage({ roomId: group.id, authorType: 'user', authorName: '我', text: '做个小检查', status: 'done', createdAt: 1000 });
  store.markRoomRead(group.id, { readAt: 1000 });

  const sumCalls = [];
  const turnRunner = new PiRunner();
  turnRunner.model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };
  turnRunner.modelRuntime = { completeSimple: async () => ({ role: 'assistant', content: [] }) };
  turnRunner.config = { ...turnRunner.config, runSlotWaitMs: 0, maxConcurrentRuns: 0, abortGraceMs: 20, sessionBuildTimeoutMs: 20 };
  turnRunner.maybeAutoSummarize = (rid, bid) => sumCalls.push([rid, bid]);

  const fakeSession = (botObj, replyText) => {
    let emit = null;
    return {
      bot: botObj,
      busy: false,
      session: {
        model: turnRunner.model,
        subscribe(fn) { emit = fn; return () => { emit = null; }; },
        dispose() {},
        async abort() {},
        async prompt() {
          emit?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: replyText } });
        },
      },
    };
  };

  turnRunner.sessions.set(`${group.id}:${worker.id}`, fakeSession(worker, '已核对第 4 章细节，请组长复核'));
  const peerRes = await executeTurn(turnRunner, group.id, worker.id, '同伴派的活', {
    groupTurn: true, groupPeerTurn: true,
  });
  const peerMsg = store.getMessage(group.id, peerRes.messageId);
  assert.equal(peerMsg?.meta?.groupInternal, true, '成员接同伴活必须落 groupInternal');
  assert.equal(store.roomSummary(store.state.rooms[group.id]).unreadCount, 0, '成员中间回复不能算群未读');
  assert.equal(sumCalls.length, 0, 'groupInternal 回合不该触发 maybeAutoSummarize');

  turnRunner.sessions.set(`${group.id}:${lead.id}`, fakeSession(lead, '团队已完成核对并交付结论。'));
  const closeRes = await executeTurn(turnRunner, group.id, lead.id, '收尾汇报', {
    groupTurn: true, groupClosing: true, noContinueGuard: true,
  });
  const closeMsg = store.getMessage(group.id, closeRes.messageId);
  assert.equal(closeMsg?.meta?.groupClosing, true, '收尾汇报必须落 groupClosing');
  assert.equal(closeMsg?.meta?.groupInternal, undefined);
  assert.equal(store.roomSummary(store.state.rooms[group.id]).unreadCount, 1, '收尾汇报才算 1 条未读');
  assert.equal(sumCalls.length, 1, '收尾汇报才允许检查自动摘要');

  // 直呼普通成员：groupTurn=true & groupPeerTurn=false → 标 groupUserFacing、计未读且进群记忆
  store.markRoomRead(group.id, { readAt: Date.now() + 1 });
  turnRunner.sessions.set(`${group.id}:${worker.id}`, fakeSession(worker, '31 项已通过验收'));
  const directMemberRes = await executeTurn(turnRunner, group.id, worker.id, '@端到端成员 验收结果？', {
    groupTurn: true, groupPeerTurn: false,
  });
  const directMemberMsg = store.getMessage(group.id, directMemberRes.messageId);
  assert.equal(directMemberMsg?.meta?.groupUserFacing, true, '直呼成员答复必须落 groupUserFacing');
  assert.equal(directMemberMsg?.meta?.groupInternal, undefined);
  assert.equal(store.roomSummary(store.state.rooms[group.id]).unreadCount, 1, '直呼成员答复要计未读');
  assert.equal(isGroupMemoryMaterial(directMemberMsg, { leadBotId: lead.id }), true, '直呼成员答复必须进群记忆');
});

await test('★ 受管等待依赖与受管子任务交回均属内部协作，不给用户冒未读气泡', async () => {
  const lead = store.createBot({ name: '受管组长', persona: 't' });
  const worker = store.createBot({ name: '受管成员', persona: 't' });
  const group = store.createGroup({ name: '受管未读测试群', botIds: [lead.id, worker.id], leadBotId: lead.id });
  store.appendMessage({ roomId: group.id, authorType: 'user', authorName: '我', text: '把受管任务跑完', status: 'done', createdAt: 1000 });
  store.markRoomRead(group.id, { readAt: 1000 });

  async function seedManagedRun({ id, botId, attemptId }) {
    const built = createTaskRun({
      id,
      requestId: `rq_${id}`,
      requesterId: 'local',
      at: Date.now(),
      origin: { roomId: group.id },
      owner: { departmentId: group.id, leadBotId: botId },
      budget: { maxRuns: null },
      goal: { requirement: `任务 ${id}`, verification: [{ id: 'v1', kind: 'expert', description: '确认' }] },
    });
    assert.equal(built.ok, true, built.text ?? '');
    await store.taskRuns.acceptRequest({
      requesterId: 'local',
      requestId: `rq_${id}`,
      fingerprint: `fp_${id}`,
      build: () => built.taskRun,
      at: Date.now(),
    });
    const at = Date.now();
    const resv = await reserveRootBudget({
      store: store.taskRuns, rootTaskId: id, taskRunId: id, attemptId, botId, revision: 1, at,
    });
    assert.equal(resv.ok, true, resv.text ?? '');
    const reg = await store.taskRuns.mutate(id, {
      mutate: (cur) => {
        const res = reduceTaskRun(cur, {
          type: 'dispatch', revision: 1, at, attemptId, botId, sequence: cur.sequence + 1,
        });
        return res.ok ? res.taskRun : { __reject: res };
      },
    });
    assert.equal(reg.ok, true, reg.text ?? '');
    const started = await startRootBudget({
      store: store.taskRuns, rootTaskId: id, taskRunId: id, attemptId, botId, revision: 1, at,
    });
    assert.equal(started.ok, true, started.text ?? '');
    return { taskRunId: id, revision: 1, attemptId, botId };
  }

  const leadCtx = await seedManagedRun({ id: 'tr_lead_wait', botId: lead.id, attemptId: 'att_lead_1' });
  const subCtx = await seedManagedRun({ id: 'tr_sub_dep', botId: worker.id, attemptId: 'att_sub_1' });
  const subCtx2 = await seedManagedRun({ id: 'tr_sub_dep_2', botId: worker.id, attemptId: 'att_sub_2' });

  const turnRunner = new PiRunner();
  turnRunner.model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };
  turnRunner.modelRuntime = { completeSimple: async () => ({ role: 'assistant', content: [] }) };
  turnRunner.config = { ...turnRunner.config, runSlotWaitMs: 0, maxConcurrentRuns: 0, abortGraceMs: 20, sessionBuildTimeoutMs: 20 };
  turnRunner.maybeAutoSummarize = () => {};
  turnRunner.run = (rid, bid, txt, opts) => executeTurn(turnRunner, rid, bid, txt, opts);

  const installSession = (botObj, { replyText, waitDepId = null }) => {
    let emit = null;
    turnRunner.sessions.set(`${group.id}:${botObj.id}`, {
      bot: botObj,
      busy: false,
      session: {
        model: turnRunner.model,
        subscribe(fn) { emit = fn; return () => { emit = null; }; },
        dispose() {},
        async abort() {},
        async prompt() {
          if (waitDepId) {
            const verdict = turnRunner.collectReport(group.id, botObj.id, {
              phase: 'waiting_dependency',
              summary: '等待成员子任务完成',
              waitFor: { dependencyTaskId: waitDepId },
            });
            assert.equal(verdict.ok, true, verdict.why ?? '');
          }
          emit?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: replyText } });
        },
      },
    });
  };

  // (a) 负责人上报 waiting_dependency（未 @ 也非等用户决策）：不算用户未读
  installSession(lead, { replyText: '已拆分任务，正在等待子任务结果。', waitDepId: 'tr_sub_dep' });
  const waitRes = await executeTurn(turnRunner, group.id, lead.id, '安排工作', {
    groupTurn: true, managedContext: leadCtx,
  });
  const waitMsg = store.getMessage(group.id, waitRes.messageId);
  assert.equal(waitMsg?.meta?.groupInternal, true, 'waiting_dependency 是等成员子任务，必须标 groupInternal');
  assert.equal(waitMsg?.meta?.groupUserFacing, undefined);
  assert.equal(store.roomSummary(store.state.rooms[group.id]).unreadCount, 0);

  // (b) 受管子任务入口 executeGroupRound（带 openerBotId 或 groupPeerTurn=true）：成员回复同样标 groupInternal
  installSession(worker, { replyText: '子任务模块已完成并交回组长验收。' });
  const subRes = await executeGroupRound(turnRunner, group.id, {
    openerText: '请完成子任务模块',
    openerBotId: lead.id,
    openerName: lead.name,
    managedContext: subCtx,
  });
  const subMsg = store.getMessage(group.id, subRes.messageId);
  assert.equal(subMsg?.meta?.groupInternal, true, '受管子任务（openerBotId）必须透传 groupPeerTurn 并标 groupInternal');
  assert.equal(store.roomSummary(store.state.rooms[group.id]).unreadCount, 0);

  installSession(worker, { replyText: '另一条子任务也已完成。' });
  const subRes2 = await executeGroupRound(turnRunner, group.id, {
    openerText: '子任务 2',
    openerBotId: null,
    groupPeerTurn: true,
    managedContext: subCtx2,
  });
  const subMsg2 = store.getMessage(group.id, subRes2.messageId);
  assert.equal(subMsg2?.meta?.groupInternal, true, 'task-runtime 传 groupPeerTurn=true 时也必须标 groupInternal');
  assert.equal(store.roomSummary(store.state.rooms[group.id]).unreadCount, 0);
});

await test('★ store：升级前残留的进度回执时间戳不顶起成员私聊排序与 roomSummary.lastMessageAt', () => {
  const bOld = store.createBot({ name: '老状态成员', persona: 't' });
  const bNew = store.createBot({ name: '活跃成员', persona: 't' });
  const dmOld = store.ensureDm(bOld.id);
  const dmNew = store.ensureDm(bNew.id);
  store.state.rooms[dmOld.id].lastReadAt = 500;
  store.state.rooms[dmNew.id].lastReadAt = 500;

  const directOld = store.appendMessage({
    roomId: dmOld.id, authorType: 'bot', authorId: bOld.id, authorName: bOld.name,
    text: '私聊旧正文', status: 'done', createdAt: 1000,
  });
  store.appendMessage({
    roomId: dmOld.id, authorType: 'bot', authorId: bOld.id, authorName: bOld.name,
    text: '在群里交活的回执', status: 'done', createdAt: 9000, meta: { progress: true },
  });
  // 模拟老版服务端曾把 progress 时间戳写进 state.json 的 room.lastMessageAt
  store.state.rooms[dmOld.id].lastMessageAt = 9000;

  store.appendMessage({
    roomId: dmNew.id, authorType: 'bot', authorId: bNew.id, authorName: bNew.name,
    text: '私聊较新对话', status: 'done', createdAt: 5000,
  });

  const summaryOld = store.roomSummary(store.state.rooms[dmOld.id]);
  assert.equal(summaryOld.lastMessage?.id, directOld.id);
  assert.equal(summaryOld.lastMessageAt, 1000, 'roomSummary.lastMessageAt 必须以最新非进度消息为准');

  const dmIds = store.listRooms().filter((r) => r.id === dmOld.id || r.id === dmNew.id).map((r) => r.id);
  assert.deepEqual(dmIds, [dmNew.id, dmOld.id], '侧边栏排序不能被历史 progress 时间戳顶到前面');
});

server.close();

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`\n未读数：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
