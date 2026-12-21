/**
 * 群聊游标、记录裁剪与私信边界的回归测试。
 *   node tests/group-cursor.mjs
 *
 * 游标 = 每个 bot 在群里「看到哪条了」。transcriptFor 只把游标之后的消息补进提示词，
 * 所以游标推错了，bot 要么漏看派给它的活，要么把旧消息当新任务重读一遍。
 *
 *   ① 被 @ 了、但被本轮预算挡住没跑成的人：游标不能越过派给它的那条消息；
 *   ② 删掉一条消息（[PASS] 占位）时，指向它的游标要退回上一条，
 *      否则游标悬空，transcriptFor 找不到就从头读；
 *   ③ 群里不能用 message_bot 私信同部门同事派活（用户看不见谁领了什么活），
 *      跨部门找人照常可用；
 *   ④ 补给成员的记录里，派给它的活、用户和上级的话不截断、不被后来的讨论挤掉；
 *      同事之间的长结论仍保头尾截断。
 *
 * 不依赖网络和模型：PiRunner.prototype.run 换成桩函数。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

process.env.ORBIS_HOME = path.join(process.cwd(), 'data', '_unit_test_group_cursor');
process.env.ORBIS_GROUP_BUSY_WAIT_MS = '300';
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true });

const { store } = await import('../src/store.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { transcriptFor } = await import('../src/group-prompt.js');
const { buildCommonTools } = await import('../src/tools.js');
const { createTaskRun } = await import('../src/tasks/task-run-factory.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const ORIGINAL_RUN = PiRunner.prototype.run;

/** 桩：像真的 run() 一样在群里写一条已完成的消息，返回它的 id */
function stubRun(textFor) {
  return async (roomId, botId) => {
    const bot = store.getBot(botId);
    const text = textFor(botId);
    const msg = store.appendMessage({
      roomId,
      authorType: 'bot',
      authorId: botId,
      authorName: bot?.name ?? botId,
      text,
      status: 'done',
    });
    return { ok: true, text, messageId: msg.id, ms: 1 };
  };
}

await test('① 被 @ 但被本轮预算挡住的人：游标不越过派给它的活', async () => {
  const lead = store.createBot({ name: '组长甲', persona: '统筹' });
  const a = store.createBot({ name: '成员A', persona: '干活' });
  const b = store.createBot({ name: '成员B', persona: '干活' });
  const room = store.createGroup({ name: '游标部门', botIds: [lead.id, a.id, b.id], leadBotId: lead.id });
  const saved = store.groupLimits();
  // 一条用户消息只许跑 1 次：组长跑完，被 @ 的 A、B 都轮不到
  store.updateGroupLimits({ maxRuns: 1 });
  PiRunner.prototype.run = stubRun((id) => (id === lead.id ? `@${a.name} 你做第一件 @${b.name} 你做第二件` : '收到'));
  try {
    store.appendMessage({ roomId: room.id, authorType: 'user', text: '把这两件事做了' });
    const runner = new PiRunner();
    await runner.runRound(room.id, { openerText: '把这两件事做了', openerBotId: null, openerName: '用户' });
  } finally {
    PiRunner.prototype.run = ORIGINAL_RUN;
    store.updateGroupLimits(saved);
  }
  const assignment = store.listMessages(room.id).find((m) => m.authorId === lead.id);
  assert.ok(assignment, '组长应该发出了派活消息');
  for (const m of [a, b]) {
    const fresh = transcriptFor(room.id, m.id);
    assert.ok(
      fresh.some((x) => x.id === assignment.id),
      `${m.name} 下次被叫时必须还看得到派给它的活（游标被推过去了）`,
    );
  }
});

await test('① 对照：没被 @ 的旁观者照旧推进游标（不倒旧账）', async () => {
  const lead = store.createBot({ name: '组长乙', persona: '统筹' });
  const a = store.createBot({ name: '成员C', persona: '干活' });
  const idle = store.createBot({ name: '旁观者', persona: '闲着' });
  const room = store.createGroup({ name: '旁观部门', botIds: [lead.id, a.id, idle.id], leadBotId: lead.id });
  PiRunner.prototype.run = stubRun((id) => (id === lead.id ? `@${a.name} 这单你来` : '做完了'));
  try {
    store.appendMessage({ roomId: room.id, authorType: 'user', text: '派个活' });
    await new PiRunner().runRound(room.id, { openerText: '派个活', openerBotId: null, openerName: '用户' });
  } finally {
    PiRunner.prototype.run = ORIGINAL_RUN;
  }
  const last = store.listMessages(room.id).at(-1);
  assert.equal(store.seenCursor(room.id, idle.id), last.id, '没参与的人：游标推到最后一条');
});

await test('② 删掉游标指着的那条消息：游标退回上一条，不悬空', () => {
  const x = store.createBot({ name: '看客', persona: '看' });
  const room = store.createGroup({ name: '删除部门', botIds: [x.id] });
  const m1 = store.appendMessage({ roomId: room.id, authorType: 'user', text: '第一条', status: 'done' });
  const m2 = store.appendMessage({ roomId: room.id, authorType: 'user', text: '第二条', status: 'done' });
  const pass = store.appendMessage({ roomId: room.id, authorType: 'bot', authorId: 'other', authorName: '别人', text: '[PASS]', status: 'done' });
  store.setCursor(room.id, x.id, pass.id);
  store.deleteMessage(room.id, pass.id);
  assert.equal(store.seenCursor(room.id, x.id), m2.id, '游标应退回到被删消息的前一条');
  const fresh = transcriptFor(room.id, x.id);
  assert.equal(fresh.length, 0, `不该把已经看过的旧消息重读一遍（实际 ${fresh.length} 条）`);
  void m1;
});

await test('② 删掉的是第一条消息：游标清空（从头读是对的，前面没有别的了）', () => {
  const x = store.createBot({ name: '看客2', persona: '看' });
  const room = store.createGroup({ name: '删除部门2', botIds: [x.id] });
  const only = store.appendMessage({ roomId: room.id, authorType: 'bot', authorId: 'other', authorName: '别人', text: '[PASS]', status: 'done' });
  store.setCursor(room.id, x.id, only.id);
  store.deleteMessage(room.id, only.id);
  assert.equal(store.seenCursor(room.id, x.id), null);
});

await test('② 删别的消息不动游标', () => {
  const x = store.createBot({ name: '看客3', persona: '看' });
  const room = store.createGroup({ name: '删除部门3', botIds: [x.id] });
  const m1 = store.appendMessage({ roomId: room.id, authorType: 'user', text: '一', status: 'done' });
  const m2 = store.appendMessage({ roomId: room.id, authorType: 'user', text: '二', status: 'done' });
  store.setCursor(room.id, x.id, m1.id);
  store.deleteMessage(room.id, m2.id);
  assert.equal(store.seenCursor(room.id, x.id), m1.id);
});

// ---------------------------------------------------------------------------
// ③ message_bot 的边界
// ---------------------------------------------------------------------------
function messageBotTool({ roomId, botId, runner }) {
  return buildCommonTools({ runner, roomId, botId }).find((t) => t.name === 'message_bot');
}

await test('★ ③ 群里私信同部门同事：拒绝，并提示用 @', async () => {
  const lead = store.createBot({ name: '组长丙', persona: '统筹' });
  const mate = store.createBot({ name: '成员D', persona: '干活' });
  const room = store.createGroup({ name: '私信部门', botIds: [lead.id, mate.id], leadBotId: lead.id });
  let ran = 0;
  const runner = { runBotOnce: async () => { ran++; return { ok: true, text: 'ok', ms: 1 }; }, isBusy: () => false };
  const res = await messageBotTool({ roomId: room.id, botId: lead.id, runner }).execute('c1', {
    botId: mate.id,
    task: '做第一件事，交回结果，跑通 node tests/unit.mjs',
  });
  assert.equal(res.isError, true, '同部门私信派活应被拒绝');
  assert.match(res.content.map((c) => c.text).join(''), /@/, '要告诉它改用 @');
  assert.equal(ran, 0, '被拒绝时不能真的去跑对方');
});

await test('③ 群里私信别的部门的人：照常可用（跨部门找人）', async () => {
  const lead = store.createBot({ name: '组长丁', persona: '统筹' });
  const mate = store.createBot({ name: '成员E', persona: '干活' });
  const outsider = store.createBot({ name: '外部门专家', persona: '专家' });
  const room = store.createGroup({ name: '跨部门', botIds: [lead.id, mate.id], leadBotId: lead.id });
  let ran = 0;
  const runner = { runBotOnce: async () => { ran++; return { ok: true, text: '查到了', ms: 1 }; }, isBusy: () => false };
  const res = await messageBotTool({ roomId: room.id, botId: lead.id, runner }).execute('c2', {
    botId: outsider.id,
    task: '帮我查一下接口口径，交回字段说明',
  });
  assert.ok(!res.isError, `跨部门私信不该被拒：${res.content?.map((c) => c.text).join('')}`);
  assert.equal(ran, 1);
});

await test('③ 私聊里私信任何人：照常可用', async () => {
  const me = store.createBot({ name: '私聊者', persona: 'x' });
  const other = store.createBot({ name: '被找的人', persona: 'y' });
  const dm = store.ensureDm(me.id);
  let ran = 0;
  const runner = { runBotOnce: async () => { ran++; return { ok: true, text: '好', ms: 1 }; }, isBusy: () => false };
  const res = await messageBotTool({ roomId: dm.id, botId: me.id, runner }).execute('c3', {
    botId: other.id,
    task: '帮个忙，交回一句话结论',
  });
  assert.ok(!res.isError);
  assert.equal(ran, 1);
});

// ---------------------------------------------------------------------------
// ④ 补给成员的群记录里，派给它的活不能被截断、不能被挤掉
// ---------------------------------------------------------------------------
const { composeGroupPrompt } = await import('../src/group-prompt.js');

function dept(tag) {
  const lead = store.createBot({ name: `老大${tag}`, persona: '统筹' });
  const a = store.createBot({ name: `算法${tag}`, persona: '干活' });
  const b = store.createBot({ name: `前端${tag}`, persona: '干活' });
  const room = store.createGroup({ name: `记录部门${tag}`, botIds: [lead.id, a.id, b.id], leadBotId: lead.id });
  const say = (bot, text) => store.appendMessage({
    roomId: room.id, authorType: 'bot', authorId: bot.id, authorName: bot.name, text, status: 'done',
  });
  return { room, lead, a, b, say, members: [lead, a, b] };
}

await test('④ 2500 字的派活原文照给，@ 在第 2000 字之后也不丢', () => {
  const { room, lead, a, b, say, members } = dept('A');
  // 长派活，要叫的人的 @ 落在 1600 字之后
  const head = '第一部分需求说明。'.repeat(200).slice(0, 2000);
  const order = `${head}\n@${a.name} 你负责模型：做什么 / 交回什么 / 验收标准写在这里。约束：不许改公共接口。`;
  const m = say(lead, order);
  const fresh = transcriptFor(room.id, a.id);
  const got = fresh.find((x) => x.id === m.id);
  assert.ok(got, '派活必须在记录里');
  const prompt = composeGroupPrompt(room, a, fresh, { isLead: false, members, leadId: lead.id });
  assert.ok(prompt.includes('约束：不许改公共接口'), '派活的约束在最后，不能被截掉');
  assert.ok(prompt.includes(head), '派活正文要完整，一个字都不能少');
  assert.ok(!/此处省略/.test(prompt), '派给它的活不该出现「此处省略」');
  void b;
});

await test('④ 同事之间的长结论仍然保头尾截断（不撑爆上下文）', () => {
  const { room, lead, a, b, say, members } = dept('B');
  say(b, `前端的调研报告开头${'中间细节'.repeat(800)}结论：用方案 B`);
  const fresh = transcriptFor(room.id, a.id);
  const prompt = composeGroupPrompt(room, a, fresh, { isLead: false, members, leadId: lead.id });
  assert.match(prompt, /此处省略 \d+ 字/, '同事的长报告要截');
  assert.ok(prompt.includes('结论：用方案 B'), '截的时候结尾必须留着');
  assert.ok(prompt.length < 6000, `同事 4000 字的报告不该原样塞进来（实际 ${prompt.length}）`);
});

await test('④ 派活之后同事们刷了一大堆，派活和用户的话仍然都在', () => {
  const { room, lead, a, b, say, members } = dept('C');
  const userMsg = store.appendMessage({ roomId: room.id, authorType: 'user', text: '用户：本周五前交，预算不超过两万', status: 'done' });
  const order = say(lead, `@${a.name} 你负责模型部分，交回评估报告`);
  // 之后前端刷了 12 条长消息：按展示长度也有 12 × 1600 字，远超 12000 字的预算
  for (let i = 0; i < 12; i++) say(b, `前端自语${i}：${'一些实现细节'.repeat(400)}`);
  const fresh = transcriptFor(room.id, a.id);
  assert.ok(fresh.some((x) => x.id === order.id), '派给它的活被后来的讨论挤掉了');
  assert.ok(fresh.some((x) => x.id === userMsg.id), '用户的要求被后来的讨论挤掉了');
  assert.ok(fresh.droppedCount > 0, '确实超预算了，应该丢掉一些同事的旧消息');
  const prompt = composeGroupPrompt(room, a, fresh, { isLead: false, members, leadId: lead.id });
  assert.match(prompt, /中间省略 \d+ 条/, '中间跳过的要说出来，别让模型以为记录是连续的');
  assert.ok(prompt.length < 24000, `整体仍要收口（实际 ${prompt.length}）`);
});

await test('④ 别人被 @ 的活不算「派给我的」：照常可以截', () => {
  const { room, a, b, say, members, lead } = dept('D');
  // 成员 A 叫前端干活（同级，不是老大），前端以外的人读它时可以截
  const longToB = `@${b.name} ${'细节'.repeat(1500)}结尾`;
  say(a, longToB);
  const forLead = transcriptFor(room.id, lead.id);
  const prompt = composeGroupPrompt(room, lead, forLead, { isLead: true, members, leadId: lead.id });
  assert.match(prompt, /此处省略/, '不是给老大的，老大读到的可以截');
  const forB = transcriptFor(room.id, b.id);
  const promptB = composeGroupPrompt(room, b, forB, { isLead: false, members, leadId: lead.id });
  assert.ok(promptB.includes(longToB), '被 @ 的那个人必须看到原文');
});


// ─────────────── L12：窗口外被挤掉的未读条数（droppedCount）───────────────
//
// 口径：只统计「bot 读到的位置之后、又被 200 条窗口挤掉」的未读条数。
// **已经读过的旧消息不算** —— 否则已读完的房间也会报"前面还有很多没读"，
// 模型会以为自己漏看了一大段。

await test('★ 已读完的房间：窗口外全是旧消息，droppedCount 必须为 0', async () => {
  const room = store.createGroup({ name: 'L12-已读完', botIds: [] });
  const reader = store.createBot({ name: 'L12读者A' });
  const other = store.createBot({ name: 'L12别人A' });
  const fill = (n) => {
    for (let i = 0; i < n; i++) {
      store.appendMessage({
        roomId: room.id, authorType: 'bot', authorId: other.id,
        authorName: other.name, text: '旧消息' + i, status: 'done',
      }, { silent: true });
    }
  };
  fill(500);
  const all = store.messages.get(room.id);
  // 游标停在最后一条 = 全部读完
  store.setCursor(room.id, reader.id, all[all.length - 1].id);

  const t = transcriptFor(room.id, reader.id);
  assert.equal(t.droppedCount, 0, '已读完的房间不该报省略，实际 ' + t.droppedCount);
});

await test('★ 未读超过窗口：只算被挤掉的未读，不是窗口外全部旧消息', async () => {
  const room = store.createGroup({ name: 'L12-部分未读', botIds: [] });
  const reader = store.createBot({ name: 'L12读者B' });
  const other = store.createBot({ name: 'L12别人B' });
  const fill = (n, prefix) => {
    for (let i = 0; i < n; i++) {
      store.appendMessage({
        roomId: room.id, authorType: 'bot', authorId: other.id,
        authorName: other.name, text: prefix + i, status: 'done',
      }, { silent: true });
    }
  };
  // 100 条已读
  fill(100, '已读');
  const afterRead = store.messages.get(room.id);
  store.setCursor(room.id, reader.id, afterRead[afterRead.length - 1].id);
  // 再 250 条未读：窗口留最后 200，被挤掉 50
  fill(250, '未读');

  // 用超大 limit 和字数预算，让 trimTranscript 内部不丢，
  // 单独看"窗口挤掉"这一分量
  const t = transcriptFor(room.id, reader.id, 1000, { maxChars: 1000000 });
  assert.equal(t.droppedCount, 50, '被挤掉的未读应是 50，实际 ' + t.droppedCount);
});

await test('★ 从没读过 + 房间超窗口：窗口外全是未读', async () => {
  const room = store.createGroup({ name: 'L12-从未读', botIds: [] });
  const reader = store.createBot({ name: 'L12读者C' });
  const other = store.createBot({ name: 'L12别人C' });
  for (let i = 0; i < 500; i++) {
    store.appendMessage({
      roomId: room.id, authorType: 'bot', authorId: other.id,
      authorName: other.name, text: '消息' + i, status: 'done',
    }, { silent: true });
  }
  const t = transcriptFor(room.id, reader.id, 1000, { maxChars: 1000000 });
  assert.equal(t.droppedCount, 300, '500 条 / 窗口 200 → 窗口外 300 条全未读，实际 ' + t.droppedCount);
});

await test('房间没超过窗口时 droppedCount 只来自内部预算', async () => {
  const room = store.createGroup({ name: 'L12-小房间', botIds: [] });
  const reader = store.createBot({ name: 'L12读者D' });
  const other = store.createBot({ name: 'L12别人D' });
  for (let i = 0; i < 10; i++) {
    store.appendMessage({
      roomId: room.id, authorType: 'bot', authorId: other.id,
      authorName: other.name, text: '消息' + i, status: 'done',
    }, { silent: true });
  }
  const t = transcriptFor(room.id, reader.id, 1000, { maxChars: 1000000 });
  assert.equal(t.droppedCount, 0, '小房间不该有窗口外省略，实际 ' + t.droppedCount);
});

await test('★ 受管群提示词禁用 [PASS]；mainbot 给团队成员派活改发团队群 @（理解轮给去处、受管执行不起旧群轮、reply_bot 照旧私信）', async () => {
  const { room: team, lead, a, members } = dept('R');
  const prompt = composeGroupPrompt(team, lead, [], { isLead: true, members, leadId: lead.id, managed: true });
  assert.equal(/不要输出 \[PASS\]/.test(prompt), true);
  assert.equal(/不需要你接就只输出 \[PASS\]/.test(prompt), false);

  const chief = store.mainBot() ?? store.createBot({ name: 'Arilx', role: 'main', persona: '主控' });
  const mainDm = store.ensureDm(chief.id);
  const built = createTaskRun({
    id: 'tr_route_active',
    requestId: 'rq_route_active',
    requesterId: 'local',
    at: Date.now(),
    origin: { roomId: mainDm.id },
    owner: { departmentId: team.id, leadBotId: lead.id },
    goal: { requirement: '团队长任务', scope: '', deliverables: [], verification: [{ id: 'v1', kind: 'expert', description: '确认' }] },
    budget: { maxRuns: null },
  });
  assert.equal(built.ok, true, built.text ?? '');
  await store.taskRuns.acceptRequest({
    requesterId: 'local',
    requestId: 'rq_route_active',
    fingerprint: 'fp_route_active',
    build: () => built.taskRun,
    at: Date.now(),
  });

  // 只记账的 runner：scope = 接单作用域（理解轮）；ctx = 主控自己的受管执行上下文
  const makeRoute = ({ scope = null, ctx = null } = {}) => {
    const rec = { dispatches: [], dmRuns: [] };
    const runner = {
      isBusy: () => false,
      isSummaryTurn: () => false,
      currentTurnKey: () => 'msg:chief_route',
      currentRequestScope: () => scope,
      currentTaskContext: () => ctx,
      dispatchToGroup: async (args) => {
        rec.dispatches.push(args);
        return { ok: true, messageId: `m_grp_${rec.dispatches.length}` };
      },
      runBotOnce: async (args) => {
        rec.dmRuns.push(args);
        return { ok: true, text: '成员答复', ms: 5 };
      },
    };
    const tools = buildCommonTools({ runner, roomId: mainDm.id, botId: chief.id, isMain: true });
    return { rec, tool: (name) => tools.find((t) => t.name === name) };
  };
  const textOf = (r) => (r?.content ?? []).map((c) => c.text).join('');

  // ① 平常轮次：派活（message_bot / dispatch_bot）直发团队群 @；reply_bot 只问一句 → 照旧私信、标 progress
  {
    const { rec, tool } = makeRoute();
    const r1 = await tool('message_bot').execute('c_msg', { botId: a.id, task: '继续核对工作册 sha256 并交回' });
    const r2 = await tool('dispatch_bot').execute('c_dsp', { botId: lead.id, task: '把最终汇总发出来' });
    const r3 = await tool('reply_bot').execute('c_rep', { botId: a.id, text: '你现在卡在哪个文件？' });
    assert.equal(rec.dispatches.length, 2, '两次派活都直发团队群');
    assert.equal(rec.dispatches[0].roomId, team.id);
    assert.match(rec.dispatches[0].text, new RegExp(`^@${a.name}\\s`));
    assert.match(rec.dispatches[1].text, new RegExp(`^@${lead.name}\\s`));
    assert.equal(r1.details.redirectedToGroup, true);
    assert.equal(r2.details.redirectedToGroup, true);
    assert.notEqual(r3.isError, true);
    assert.equal(r3.details?.redirectedToGroup, undefined, 'reply_bot 只问一句，不能改成群里 @ 起一整轮');
    assert.equal(rec.dmRuns.length, 1);
    assert.equal(rec.dmRuns[0].meta?.progress, true, '成员私聊里的问答标 progress：不挂红点、不顶屏');
  }

  // ② 接单理解轮（主私聊里用户发的每句话都是）：不起群轮也不私信派活，报错里给出能走的路；reply_bot 照常能问
  {
    const { rec, tool } = makeRoute({ scope: { requesterId: 'dev', requestId: 'rq_understand' } });
    const r1 = await tool('message_bot').execute('c_msg2', { botId: a.id, task: '继续核对工作册' });
    const r2 = await tool('dispatch_bot').execute('c_dsp2', { botId: lead.id, task: '把最终汇总发出来' });
    for (const r of [r1, r2]) {
      assert.equal(r.isError, true);
      assert.match(textOf(r), new RegExp(`read_department（groupId=${team.id}）`));
      assert.match(textOf(r), new RegExp(`accept_task（routing\\.type=existing，departmentId=${team.id}）`));
      assert.match(textOf(r), /reply_bot/);
    }
    assert.equal(rec.dispatches.length, 0, '理解轮不能起旧群轮');
    assert.equal(rec.dmRuns.length, 0, '理解轮也不能绕开团队群私信成员派活');
    const r3 = await tool('reply_bot').execute('c_rep2', { botId: a.id, text: 'test_agent.py 用的什么框架？' });
    assert.notEqual(r3.isError, true, '只问一句，理解轮里也得能问');
    assert.equal(rec.dmRuns.length, 1);
  }

  // ③ 主控正在受管执行里：不起无任务的旧群轮（与 dispatch_to_department 同一条规矩），照旧私信（标 progress）
  {
    const { rec, tool } = makeRoute({ ctx: { taskRunId: 'tr_chief_direct', revision: 1, attemptId: 'att_1', botId: chief.id } });
    const r1 = await tool('message_bot').execute('c_msg3', { botId: a.id, task: '帮我核对一下数据口径' });
    assert.notEqual(r1.isError, true, textOf(r1));
    assert.equal(rec.dispatches.length, 0, '受管执行里不能起旧群轮');
    assert.equal(rec.dmRuns.length, 1);
    assert.equal(rec.dmRuns[0].meta?.progress, true);
  }

  // ④ 非团队成员的跨部门私信仍走私信，且带 meta.progress=true 不顶起成员私聊
  {
    const { rec, tool } = makeRoute();
    const solo = store.createBot({ name: '独立跨部门专家', persona: '顾问' });
    const rSolo = await tool('message_bot').execute('c_solo', { botId: solo.id, task: '帮我看下独立问题，交回一句话结论' });
    assert.notEqual(rSolo.isError, true);
    assert.equal(rec.dispatches.length, 0);
    assert.equal(rec.dmRuns.length, 1);
    assert.equal(rec.dmRuns[0].meta?.progress, true, '独立私信也要标 progress=true，避免在成员私聊挂红点');
  }
});

// ---------------------------------------------------------------------------
// ⑤ 用户直接点名时，提示词不许诱导 [PASS]（Mac 实机 UX-3 根因 3）
// ---------------------------------------------------------------------------
await test('⑤ 用户直接点名 → 成员提示词要求给出可见回应，不再"只输出 PASS"', () => {
  const { room, lead, a, members } = dept('P');
  const fresh = transcriptFor(room.id, a.id);
  const addressed = composeGroupPrompt(room, a, fresh, {
    isLead: false, members, leadId: lead.id, userAddressed: true,
  });
  assert.match(addressed, /用户直接点名/, '要点明这一轮是用户点名');
  assert.match(addressed, /必须给出可见回应/, '必须要求看得见的回应');
  assert.equal(
    /不需要你出手就只输出 \[PASS\]，不要输出其他任何字/.test(addressed),
    false,
    '点名时不能再说"不需要你就只输出 PASS"（那份回复会被静默删掉）',
  );

  // 同事派活仍然允许 PASS（那是正常调度）
  const delegated = composeGroupPrompt(room, a, fresh, {
    isLead: false, members, leadId: lead.id,
  });
  assert.match(delegated, /不需要你出手就只输出 \[PASS\]/);
});

// ---------------------------------------------------------------------------
// ⑥ 受管轮的游标：只推进到「送进提示的水位」，执行期间的新消息下一轮还读得到
// ---------------------------------------------------------------------------
const { runManagedOnce } = await import('../src/runner/managed-once.js');
const { createAttemptBuilder } = await import('../src/runner/turn-attempt.js');

/** runManagedOnce 只用这几样：store / dispatching / sessions / managedInflight / run */
function managedRunner(run) {
  return { store, dispatching: new Set(), sessions: new Map(), managedInflight: new Map(), run };
}

function managedDept(tag) {
  const lead = store.createBot({ name: `受管组长${tag}`, persona: '统筹' });
  const dev = store.createBot({ name: `受管开发${tag}`, persona: '写代码' });
  const room = store.createGroup({ name: `受管部门${tag}`, botIds: [lead.id, dev.id], leadBotId: lead.id });
  const say = (text, authorType = 'user') => store.appendMessage({
    roomId: room.id, authorType, ...(authorType === 'bot' ? { authorId: dev.id, authorName: dev.name } : {}), text, status: 'done',
  });
  return { lead, dev, room, say };
}

const ctxOf = (botId) => ({ taskRunId: 'tr_cursor', revision: 1, attemptId: 'a_cursor', botId });

await test('★ ⑥ 受管轮跑完只推进到水位：执行期间用户/队友新发的消息，下一轮还读得到', async () => {
  const { lead, room, say } = managedDept('W');
  const before = say('开工前的要求：做导出');
  const runner = managedRunner(async () => {
    // 受管轮可能跑十几分钟：执行期间群里又来了新消息
    say('执行期间用户补充：导出要带表头');
    say('开发：我先把接口定了', 'bot');
    return { ok: true, text: '收到', messageId: 'm_x', delivered: true };
  });
  const res = await runManagedOnce(runner, { room, botId: lead.id, managedContext: ctxOf(lead.id), openerText: '任务目标：做导出' });
  assert.equal(res.delivered, true);
  assert.equal(store.seenCursor(room.id, lead.id), before.id, '游标只该推到送进提示的最后一条');
  const fresh = transcriptFor(room.id, lead.id);
  assert.ok(fresh.some((m) => /导出要带表头/.test(m.text)), '执行期间用户的补充下一轮必须还在');
  assert.ok(fresh.some((m) => /先把接口定了/.test(m.text)), '执行期间队友的消息下一轮必须还在');
  assert.ok(!fresh.some((m) => m.id === before.id), '已经送过的那条不再重发');
});

await test('⑥ 分身 / 备用模型 / worktree 泳道、没送达的：游标都不动', async () => {
  for (const extra of [{ cloneId: 'c1' }, { modelOverride: 'x/y' }, { workDir: 'D:/wt' }, { notDelivered: true }]) {
    const { lead, room, say } = managedDept(`L${Object.keys(extra)[0]}`);
    say('一条要求');
    const runner = managedRunner(async () => (extra.notDelivered
      ? { ok: false, code: 'SESSION_BUSY', error: '会话正在忙' }
      : { ok: true, text: 'ok', delivered: true }));
    const { notDelivered, ...opts } = extra;
    await runManagedOnce(runner, { room, botId: lead.id, managedContext: ctxOf(lead.id), openerText: '目标', ...opts });
    assert.equal(store.seenCursor(room.id, lead.id), null, `${JSON.stringify(extra)}：主会话没见过这些记录，游标不能推`);
    void notDelivered;
  }
});

await test('⑥ 只进不退：执行期间游标被旁观推进得更远，跑完不回拉', async () => {
  const { lead, room, say } = managedDept('M');
  say('第一条');
  const runner = managedRunner(async () => {
    const later = say('执行期间的新消息');
    store.setCursor(room.id, lead.id, later.id); // 例如一轮普通群聊结束时把旁观者推到了最后
    return { ok: true, text: 'ok', delivered: true };
  });
  await runManagedOnce(runner, { room, botId: lead.id, managedContext: ctxOf(lead.id), openerText: '目标' });
  const last = store.listMessages(room.id).at(-1);
  assert.equal(store.seenCursor(room.id, lead.id), last.id);
});

await test('⑥ delivered 只出现在受管结果里：非受管原样返回、受管未送达不带', () => {
  const managed = { kind: 'managed', context: { taskRunId: 't', revision: 1, attemptId: 'a', botId: 'b' } };
  const fakeRunner = { store: { state: { approvals: [] } } };
  let delivered = false;
  const plain = createAttemptBuilder({ runner: fakeRunner, managed: { kind: 'legacy' }, reports: null, roomId: 'r', botId: 'b', approvalsAtStart: new Set(), isDelivered: () => true });
  assert.deepEqual(plain({ ok: true, text: 'x' }), { ok: true, text: 'x' }, '非受管轮次不能多出键');
  const build = createAttemptBuilder({ runner: fakeRunner, managed, reports: null, roomId: 'r', botId: 'b', approvalsAtStart: new Set(), isDelivered: () => delivered });
  assert.equal(build({ ok: false }).delivered, undefined, '没送达不带 delivered');
  delivered = true;
  assert.equal(build({ ok: true }).delivered, true);
});

let failed = 0;
for (const r of results) {
  if (r.ok) console.log(`  ✓ ${r.name}`);
  else {
    failed++;
    console.log(`  ✗ ${r.name}\n      ${r.err}`);
  }
}
console.log(`\n群聊游标与私信边界：${results.length - failed}/${results.length} 通过`);
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
