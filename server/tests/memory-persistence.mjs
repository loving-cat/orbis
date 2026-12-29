/** 真实 HTTP、Store 与离线模型：覆盖记忆生成、手写与自动整理同时发生、决策就地更新。 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-memory-persistence-'));
Object.assign(process.env, {
  ORBIS_HOME: home, ORBIS_WORKSPACE: path.join(home, 'workspace'), PI_CODING_AGENT_DIR: path.join(home, 'agent'),
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0', ORBIS_TASK_INTAKE: '0',
});
const { createStore } = await import('../src/store.js');
const { createHttpServer } = await import('../src/http.js');
const { Pairing } = await import('../src/pairing.js');
const { buildConfirmation } = await import('../src/confirm.js');
const { mirrorDelegatedResult } = await import('../src/delegated-delivery.js');
const { summarizeMemory, maybeAutoSummarize } = await import('../src/runner/memory-compactor.js');
const { memoryProgress } = await import('../src/memory-digest.js');
const store = createStore({ dataDir: path.join(home, 'store') });
const lead = store.createBot({ name: '组长', persona: '测试' });
const member = store.createBot({ name: '成员', persona: '测试' });
const group = (name) => store.createGroup({ name, botIds: [lead.id, member.id], leadBotId: lead.id });
const say = (room, text, extra = {}) => store.appendMessage({ roomId: room.id, authorType: 'user', text, ...extra });
const botMessage = (room, text, extra = {}) => say(room, text, {
  authorType: 'bot', authorId: member.id, authorName: member.name, ...extra,
});
const remember = (room, lastId, text) => store.setMemorySummary(room.id, lead.id, {
  lastId, text, count: 1, at: Date.now() - 600_000,
});
const barrier = () => {
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  return { started: started.promise, release: released.resolve, wait() { started.resolve(); return released.promise; } };
};

let model;
const prompts = [];
const runner = {
  store, config: store.config, bus: store.bus, sessions: new Map(), model: { id: 'offline' },
  flushProviderUpdates() {}, resolveModel: () => null, reloadSessionForBot() {},
  withBackgroundSlot: (_label, work) => work(), providerUpdates: { withLease: (work) => work({ restrictTo() {} }) },
  modelRuntime: { async completeSimple(_model, request) {
    const prompt = request.messages[0].content;
    prompts.push(prompt);
    return { content: [{ type: 'text', text: await model(prompt) }] };
  } },
};
runner.summarizeMemory = (roomId, botId, opts) => summarizeMemory(runner, roomId, botId, opts);
const server = createHttpServer({ runner, pairing: new Pairing() });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const token = store.addDevice('离线测试').token;
async function request(method, url, body) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method, headers: { authorization: `Bearer ${token}`, 'x-orbis-client': 'test', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  return data;
}
const endpoint = (room) => `/api/rooms/${room.id}/memory`;
const read = (room) => request('GET', endpoint(room));
/** 旧 App 的存法：整份都算手写的。 */
const put = (room, summary, botId = lead.id) => request('PUT', endpoint(room), { botId, summary });
const write = (room, notes) => request('PUT', endpoint(room), { botId: lead.id, notes });
const refresh = (room, incremental = false, botId = lead.id) =>
  request('POST', `${endpoint(room)}/refresh`, { botId, incremental });
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  store.dispose();
  fs.rmSync(home, { recursive: true, force: true });
});

for (const [name, initial, edits, mode] of [
  ['增量的成功回包', true, ['人工定稿'], 'success'],
  ['显式重整的失败回包', true, ['人工修订'], 'failure'],
  ['空缓存清空', false, [''], 'success'],
  ['先保存又清空的空模型响应', false, ['手改', ''], 'empty'],
]) {
  test(`${name}以最后一次 PUT 为准（同毫秒）`, async (t) => {
    t.mock.method(Date, 'now', () => 1_900_000_000_000);
    const room = group(name);
    const first = say(room, '历史要求');
    if (initial) remember(room, first.id, '已有模型结论');
    say(room, '新进展');
    const gate = barrier();
    model = async () => {
      await gate.wait();
      if (mode === 'failure') throw new Error('已过时的请求错误');
      return mode === 'empty' ? '' : '在途旧结果';
    };
    const inflight = refresh(room, name.startsWith('增量'));
    await gate.started;
    try {
      for (const edit of edits) await put(room, edit);
    } finally { gate.release(); }
    const result = await inflight;
    const latest = edits.at(-1);
    assert.equal(result.summary, latest);
    assert.equal(result.manual, Boolean(latest));
    assert.equal(result.error, null);
    assert.equal(result.stale, false);
    assert.equal((await read(room)).summary, latest);
    const { notes, text } = store.memorySummaryFor(room.id, lead.id);
    assert.deepEqual([notes, text], [latest, '']);
  });
}

test('排着队时手写了记忆：排队的那次作废，之后只整理新说的；同房成员共用，其他房间照常', async (t) => {
  const room = group('排队');
  const other = group('邻房');
  say(room, '主房材料');
  say(other, '另一房材料');
  model = () => '离线模型';
  const gate = barrier();
  t.mock.method(runner, 'withBackgroundSlot', async (_name, work) => { await gate.wait(); return work(); });
  const before = prompts.length;
  const waiting = refresh(room);
  await gate.started;
  try { await put(room, '排队时定稿'); } finally { gate.release(); }
  assert.equal((await waiting).summary, '排队时定稿');
  assert.equal(prompts.length, before);
  say(room, '用户又说了一句');
  for (const botId of [lead.id, member.id]) {
    const { notes, auto, stale } = await refresh(room, true, botId);
    assert.deepEqual([notes, auto, stale], ['排队时定稿', '离线模型', false]);
  }
  assert.equal(prompts.length, before + 1);
  assert.match(prompts.at(-1), /用户又说了一句/);
  assert.doesNotMatch(prompts.at(-1), /主房材料/);
  assert.equal((await refresh(other, true)).summary, '离线模型');
  assert.deepEqual([(await refresh(room)).notes, prompts.length], ['排队时定稿', before + 3], '重新整理也不碰手写的');
});

test('整理途中改了手写的那段：两边都留下，整理按新的再来一次', async () => {
  const room = group('同时改');
  say(room, '第一件事');
  const gate = barrier();
  model = async () => { await gate.wait(); return '迟到的整理'; };
  const running = refresh(room, true);
  await gate.started;
  try { await write(room, '一律用中文'); } finally { gate.release(); }
  const { notes, auto, stale, error } = await running;
  assert.deepEqual([notes, auto, stale, error], ['一律用中文', '', true, null]);
  model = (prompt) => (prompt.includes('一律用中文') ? '看着手写的整理的' : '没看到手写的');
  assert.equal((await refresh(room, true)).auto, '看着手写的整理的');
});

test('清空后新版本能在旧租约仍排队时重试，旧任务返回新记录', async (t) => {
  const room = group('租约排队');
  say(room, '最新交付');
  const gate = barrier();
  let leases = 0;
  t.mock.method(runner.providerUpdates, 'withLease', async (work) => {
    if (++leases === 1) await gate.wait();
    return work({ restrictTo() {} });
  });
  let calls = 0;
  model = () => `生成 ${++calls}`;
  const older = refresh(room, true);
  await gate.started;
  try {
    await put(room, '');
    say(room, '清空以后说的');
    const newer = await refresh(room);
    assert.equal(newer.summary, '生成 1');
  } finally { gate.release(); }
  assert.equal((await older).summary, '生成 1');
  assert.equal(calls, 1);
});

test('成功后重载会话时发生清空，PUT 与 POST 的迟到应答都读当前值', async (t) => {
  const dmBot = store.createBot({ name: '私聊重载', persona: '测试' });
  const room = store.ensureDm(dmBot.id);
  say(room, '一次运行');
  model = () => '早先摘要';
  const release = Promise.withResolvers();
  const entered = Array.from({ length: 3 }, () => Promise.withResolvers());
  let reloads = 0;
  t.mock.method(runner, 'reloadSessionForBot', () => {
    entered[reloads++].resolve();
    return release.promise;
  });
  const running = refresh(room, false, dmBot.id);
  await entered[0].promise;
  const edited = put(room, '稍后会被清空', dmBot.id);
  await entered[1].promise;
  const clear = put(room, '', dmBot.id);
  await entered[2].promise;
  release.resolve();
  for (const result of await Promise.all([running, edited, clear])) {
    assert.equal(result.summary, '');
    assert.equal(result.manual, false);
  }
});

for (const shape of ['62 条', '单条过长', '总字数过长', '游标已删除', '完整小窗口', '关闭递归']) {
  test(`群聊显式重算按覆盖情况决定是否带旧记忆：${shape}`, async (t) => {
    const room = group(shape);
    const first = say(room, '原始聊天材料');
    remember(room, shape === '游标已删除' ? 'deleted-cursor' : first.id, '独有的历史约束');
    const recursive = shape !== '关闭递归';
    const previous = runner.config;
    runner.config = { memoryRecursive: recursive };
    t.after(() => { runner.config = previous; });
    if (['62 条', '关闭递归'].includes(shape)) for (let i = 0; i < 60; i++) say(room, `短确认 ${i}`);
    if (shape === '单条过长') say(room, '很长'.repeat(500));
    if (shape === '总字数过长') for (let i = 0; i < 40; i++) say(room, '字'.repeat(400));
    botMessage(room, '已完成交付', { meta: { groupClosing: true } });
    if (shape !== '62 条') botMessage(room, '内部讨论的数字', { meta: { groupInternal: true } });
    if (shape === '62 条') assert.equal(store.listMessages(room.id).length, 62);
    model = (prompt) => prompt.includes('独有的历史约束') ? '独有的历史约束和交付' : '只有交付';
    const res = await refresh(room);
    assert.doesNotMatch(prompts.at(-1), /内部讨论的数字/);
    assert.match(prompts.at(-1), /已完成交付/);
    assert.equal(res.summary.includes('独有的历史约束'), recursive && shape !== '完整小窗口');
  });
}

test('游标前的用户为旧格式成员回话提供来源', async () => {
  const room = group('成员回答');
  const parent = say(room, '@成员 请交付');
  remember(room, parent.id, '已有要求');
  botMessage(room, '这里是成员交付的结果', { meta: { re: parent.id, reFrom: null } });
  model = (prompt) => prompt.includes('这里是成员交付的结果') ? '已收到成员结果' : '遗漏';
  assert.equal((await refresh(room, true)).summary, '已收到成员结果');
});

test('成员答复的父用户滑出 400 条材料窗口时，仍能用同房保留历史核验来源', async () => {
  const room = group('较早的用户提问');
  const parent = say(room, '只核验来源的早期提问');
  const internal = say(room, '内部指令', { meta: { internal: true } });
  for (let i = 0; i < 399; i++) botMessage(room, '进度回执', { meta: { progress: true } });
  const cursor = say(room, '最近一次对话');
  remember(room, cursor.id, '已有摘要');
  botMessage(room, '页外提问的公开交付', { meta: { re: parent.id, reFrom: null } });
  botMessage(room, '隐藏来源的答案', { meta: { re: internal.id, reFrom: null } });
  botMessage(room, '来源已丢失的答案', { meta: { re: 'unknown-parent', reFrom: null } });
  assert.ok(store.getMessage(room.id, parent.id));
  assert.ok(!store.listMessages(room.id, { limit: 400 }).some((m) => m.id === parent.id));
  assert.equal((await read(room)).stale, true);
  model = (prompt) => {
    assert.match(prompt, /页外提问的公开交付/);
    assert.doesNotMatch(prompt, /隐藏来源的答案|来源已丢失的答案|只核验来源的早期提问/);
    return '公开交付已并入';
  };
  assert.equal((await refresh(room, true)).summary, '公开交付已并入');
  assert.equal((await read(room)).stale, false);
});

test('同毫秒跨部门交付插到已保存的 streaming 游标之前，仅补入一次', async (t) => {
  t.mock.method(Date, 'now', () => 1_900_000_000_000);
  const room = group('游标前的派活结果');
  const source = store.ensureDm(member.id);
  say(room, '提交报告');
  const writing = botMessage(room, '', { status: 'streaming' });
  model = () => '等待交付';
  assert.equal((await refresh(room)).summary, '等待交付');
  assert.equal(store.memorySummaryFor(room.id, lead.id).lastId, writing.id);
  const mirror = mirrorDelegatedResult({
    store, callerRoomId: room.id, workerRoomId: source.id, worker: member,
    callerId: lead.id, dispatchId: 'dsp_1', finalText: '验收报告已交付',
  });
  assert.deepEqual(store.listMessages(room.id).slice(-2).map((m) => m.id), [mirror.messageId, writing.id]);
  assert.equal((await read(room)).stale, true);
  let calls = 0;
  model = (prompt) => {
    calls++;
    assert.match(prompt, /验收报告已交付/);
    return '验收完成';
  };
  assert.equal((await refresh(room, true)).summary, '验收完成');
  assert.equal((await read(room)).stale, false);
  assert.equal((await refresh(room, true)).summary, '验收完成');
  assert.equal(calls, 1);
});

test('真实拒绝与问答的就地修改进入 GET、增量和检查点；模型在途改答、失败后可重试', async () => {
  const room = group('就地决策');
  const id = `confirm_${room.id}`;
  store.requestConfirmation(buildConfirmation({ id, action: 'preview.export', target: { file: '草稿' }, roomId: room.id, summary: '导出草稿？' }));
  botMessage(room, '导出草稿？', { kind: 'confirmation', meta: { confirmationId: id } });
  const ask = botMessage(room, '格式？', { kind: 'ask' });
  model = (prompt) => prompt.includes('已拒绝') ? '用户已拒绝导出' : '导出草稿待用户决定';
  assert.match((await refresh(room)).summary, /待用户决定/);
  await request('POST', `/api/confirmations/${id}`, { approve: false });
  const observed = await read(room);
  assert.equal(observed.stale, true);
  assert.match(observed.summary, /已拒绝/);
  assert.doesNotMatch(observed.summary, /待用户决定/);
  const step = barrier();
  model = async (prompt) => { await step.wait(); return prompt.includes('已拒绝') ? '用户已拒绝导出' : '待用户决定'; };
  const active = refresh(room, true);
  await step.started;
  store.answerPendingAsk(room.id, '格式为 pdf。联系 test@example.org');
  step.release();
  const inFlight = await active;
  assert.equal(inFlight.stale, true, '不能把模型没看到的回答标成 fresh');
  assert.match(inFlight.summary, /格式为 pdf/);
  assert.doesNotMatch(inFlight.summary, /test@example/);
  say(room, '另一个话题');
  model = () => { throw new Error('离线模型模拟错误'); };
  const failed = await refresh(room, true);
  assert.equal(failed.stale, true);
  assert.match(failed.error, /模拟错误/);
  assert.match(failed.summary, /格式为 pdf/);
  model = (prompt) => prompt.includes('格式为 pdf') && prompt.includes('用户已拒绝导出') ? '已拒绝，改用 PDF' : '遗漏';
  const retry = await refresh(room, true);
  assert.equal(retry.summary, '已拒绝，改用 PDF');
  assert.equal(retry.stale, false);
  assert.equal((await read(room)).stale, false);
  const saved = store.memorySummaryFor(room.id, lead.id);
  assert.ok(saved.decisionCheckpoint.cards.some(([key]) => key === ask.id));
  assert.doesNotMatch(JSON.stringify(saved.decisionCheckpoint), /格式为|test@example/);
  assert.equal(store.flushNow().ok, true);
  const reopened = createStore({ dataDir: store.dataDir });
  try {
    const restored = reopened.memorySummaryFor(room.id, lead.id);
    assert.deepEqual(restored.decisionCheckpoint, saved.decisionCheckpoint);
    const progress = memoryProgress(reopened.listMessages(room.id), restored, { roomKind: 'group', leadBotId: lead.id });
    assert.equal(progress.newMessages.length, 0);
  } finally { reopened.dispose(); }
});

test('在成员回复的占位气泡上取样，原 ID 的真实收尾仍进入 HTTP 增量', async () => {
  const room = group('流式普通成员');
  const parent = say(room, '@成员 验收通过了吗？');
  const live = botMessage(room, '', { status: 'streaming', meta: { re: parent.id, reFrom: null } });
  model = () => '等待验收';
  await refresh(room);
  assert.equal((await read(room)).stale, false);
  const { finishOrSilenceTurnBubble } = await import('../src/runner/stream-bubbles.js');
  finishOrSilenceTurnBubble({ store, bus: store.bus, roomId: room.id, msgId: live.id, update: { text: '验收通过', status: 'done' } });
  assert.equal((await read(room)).stale, true);
  model = (prompt) => prompt.includes('验收通过') ? '已确认通过' : '仍在等待';
  assert.equal((await refresh(room, true)).summary, '已确认通过');
  assert.equal((await read(room)).stale, false);
});

for (const legacy of [false, true]) {
  test(`原卡滑出 400 条但在同房仍可点拒绝，${legacy ? '旧摘要迁移' : '已有检查点'}最多补算一次`, async () => {
    const room = group('页外确认卡');
    const id = `confirm_${room.id}`;
    store.requestConfirmation(buildConfirmation({ id, action: 'preview.export', target: { file: '备份' }, roomId: room.id, summary: '导出备份？' }));
    const card = botMessage(room, '导出备份？', { kind: 'confirmation', meta: { confirmationId: id } });
    const hidden = botMessage(room, '内部审批', { kind: 'ask', meta: { internal: true } });
    model = () => '离线验收；导出待用户决定';
    if (legacy) remember(room, card.id, model());
    else await refresh(room);
    for (let i = 0; i < 400; i++) botMessage(room, '组内进度', { meta: { progress: true } });
    assert.ok(store.getMessage(room.id, card.id));
    assert.ok(!store.listMessages(room.id, { limit: 400 }).includes(card));
    store.updateMessage(room.id, hidden.id, { meta: { ...hidden.meta, answer: '内部答复' } });
    assert.equal((await read(room)).stale, false);
    if (!legacy) {
      // 另一份正常增量摘要仍要带着已见、尚未决议的卡跨过窗口边界。
      say(room, '收到进度');
      await refresh(room, true);
    }
    await request('POST', `/api/confirmations/${id}`, { approve: false });
    const rejected = await read(room);
    assert.equal(rejected.stale, true);
    assert.match(rejected.summary, /已拒绝/);
    assert.doesNotMatch(rejected.summary, /待用户决定|内部答复/);
    assert.equal(rejected.savedSummary, '离线验收；导出待用户决定', '点开全文及人工编辑要能读到已保存的完整约束');
    let calls = 0;
    model = (prompt) => {
      calls++;
      assert.match(prompt, /导出备份？【处理结果：已拒绝】/);
      assert.doesNotMatch(prompt, /内部答复|组内进度/);
      return '离线验收；用户已拒绝导出';
    };
    const fixed = await refresh(room, !legacy);
    assert.equal(fixed.error, null);
    assert.equal(fixed.summary, '离线验收；用户已拒绝导出');
    assert.equal(fixed.stale, false);
    assert.equal(fixed.savedSummary, undefined, '重新整理完的正文已包括决策结果');
    assert.equal((await refresh(room, true)).stale, false);
    assert.equal(calls, 1);
  });
}

test('旧摘要缺检查点仅补一次；手写不影响检查点，内部更新不触发，改了答案接着整理', async () => {
  const room = group('旧版迁移');
  const ask = botMessage(room, '选择交付格式', { kind: 'ask' });
  remember(room, ask.id, '尚待决定');
  store.answerPendingAsk(room.id, '纯文本');
  assert.equal((await read(room)).stale, true);
  model = (prompt) => prompt.includes('纯文本') ? '用户选择纯文本' : '错误';
  maybeAutoSummarize(runner, room.id, lead.id);
  assert.ok(runner.memoryJobs?.size, '历史决策也应调度已过冷却期的自动摘要');
  const auto = await summarizeMemory(runner, room.id, lead.id);
  assert.equal(auto.text, '用户选择纯文本');
  assert.equal((await read(room)).summary, '用户选择纯文本');
  assert.equal((await read(room)).stale, false);
  await write(room, '人工摘要');
  assert.ok(store.memorySummaryFor(room.id, lead.id).decisionCheckpoint);
  botMessage(room, '内部讨论', { meta: { groupInternal: true } });
  assert.equal((await read(room)).stale, false);
  store.updateMessage(room.id, ask.id, { meta: { ...ask.meta, answer: '改用 CSV' } });
  model = (prompt) => prompt.includes('改用 CSV') ? '用户改用 CSV' : '错误';
  const after = await refresh(room, true);
  assert.deepEqual([after.notes, after.auto, after.stale], ['人工摘要', '用户改用 CSV', false]);
});
