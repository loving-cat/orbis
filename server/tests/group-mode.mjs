/**
 * 群聊模式（Scheme B）：谁能开口、PASS 要不要留话、扩充收尾。
 *
 * 真机问题：open 模式下用户随口说一句，负责人一本正经拆解分工、
 * 或者为了"让大家都说一句"把全员 @ 一遍；而成员在广播里回 [PASS]
 * 又会各留一句"我不参与"的说明，一个十个成员的群能刷出十条。
 *
 * 这里三层都盯：
 *   1. 纯判定（模式 / 自然群呼 / 首波派发 / 收尾必要性）；
 *   2. store 与 HTTP 的 chatMode 读写；
 *   3. 编排器端到端：广播里 PASS 干净删气泡、用户单独 @ 仍留说明、
 *      广播首波没派活就不强拉负责人收尾。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-group-mode-'));
const wsDir = path.join(root, 'workspace');
fs.mkdirSync(wsDir, { recursive: true });
Object.assign(process.env, {
  HOME: root,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'),
  ORBIS_HOME: path.join(root, 'data'),
  ORBIS_WORKSPACE: wsDir,
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
  ORBIS_TASK_INTAKE: '0',
  ORBIS_WATCH_CHANGES: '0',
  ORBIS_AUTO_ATTACH: '0',
  ORBIS_AUTO_ATTACH_FILES: '0',
});
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
globalThis.fetch = () => {
  throw new Error('test forbids network');
};

const {
  GROUP_CHAT_MODES,
  normalizeGroupChatMode,
  hasNaturalGroupCall,
  resolveOpeningDispatch,
  shouldRunLeadFollowUp,
} = await import('../src/group-mode.js');
const { planOpeningWave, openingSpeakers } = await import('../src/group-prompt.js');
const { store, GROUP_LIMITS_DEFAULT } = await import('../src/store.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { executeGroupRound } = await import('../src/runner/group-orchestrator.js');
const { createHttpServer } = await import('../src/http.js');
const { Pairing } = await import('../src/pairing.js');

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    pass += 1;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err.message}`);
    fail += 1;
  }
}

// ---------------------------------------------------------------- 纯判定

await test('normalizeGroupChatMode：只有 open 是 open，其余全回落 lead', () => {
  assert.deepEqual(GROUP_CHAT_MODES, ['lead', 'open']);
  assert.equal(normalizeGroupChatMode('open'), 'open');
  assert.equal(normalizeGroupChatMode(' OPEN '), 'open');
  assert.equal(normalizeGroupChatMode('lead'), 'lead');
  assert.equal(normalizeGroupChatMode(undefined), 'lead', '老群没有这个字段');
  assert.equal(normalizeGroupChatMode(null), 'lead');
  assert.equal(normalizeGroupChatMode('weird'), 'lead');
});

await test('hasNaturalGroupCall：明确的呼唤才算，定语一律不算', () => {
  // 正例
  for (const text of [
    '各位，看一下这个方案',
    '大家都点点把，顺手点个赞',
    '大伙儿来评评',
    '全员上线了吗',
    '所有人注意下',
    '你们几个先看看',
    // ★ 真机原句：lead 模式下这几种也是明确的群呼（以前判不出来，只叫负责人）
    '你们能给我差评吗',
    '你们可以看看吗',
    '统一给我这条点赞',
    'Hello everyone, quick sync',
    'hey team, standup',
    '大家。',
  ]) {
    assert.equal(hasNaturalGroupCall(text), true, `应判为群呼：${text}`);
  }
  // 反例（定语 / 不是呼唤）
  for (const text of [
    '大家的 PR 我都看了',
    '所有人的进度都一样',
    '各位的文档我整理好了',
    '大伙儿的意见有分歧',
    '我把这件事说清楚了',
    // 「你们的 X」还是定语，不能当群呼（否则整组人同时开口 = 刷屏）
    '你们的报告我收到了',
    '统一的标准我先发群里',
    '',
  ]) {
    assert.equal(hasNaturalGroupCall(text), false, `不该判为群呼：${text}`);
  }
});

await test('resolveOpeningDispatch：6 条分支', () => {
  const members = [{ id: 'lead' }, { id: 'a' }, { id: 'b' }];
  const base = { members, leadId: 'lead' };

  // 1) kickoff → 只叫负责人
  const kickoff = resolveOpeningDispatch({ ...base, kickoff: true, text: '开张' });
  assert.deepEqual(kickoff.speakers, ['lead']);
  assert.equal(kickoff.broadcast, false);
  assert.equal(kickoff.why, 'kickoff');

  // 2) @all → 除发言者外全员 + broadcast
  const all = resolveOpeningDispatch({
    ...base, text: '@all 集合', mentionResult: { all: true, found: [] },
  });
  assert.deepEqual(all.speakers.sort(), ['a', 'b', 'lead']);
  assert.equal(all.broadcast, true);
  assert.equal(all.why, 'mention_all');

  // 3) 点名 → 只那几个 + 用户发的算 directMention
  const named = resolveOpeningDispatch({
    ...base, text: '@a 你来做', mentionResult: { all: false, found: ['a'] },
  });
  assert.deepEqual(named.speakers, ['a']);
  assert.equal(named.directMention, true, '用户自己点名 = 直接点名');
  const namedByBot = resolveOpeningDispatch({
    ...base, text: '@a 你来做', openerBotId: 'lead', mentionResult: { all: false, found: ['a'] },
  });
  assert.equal(namedByBot.directMention, false, '同事点名只是派活');

  // 4) open 模式 + 用户发言 → 全员广播
  const open = resolveOpeningDispatch({ ...base, chatMode: 'open', text: '今天先歇会儿' });
  assert.deepEqual(open.speakers.sort(), ['a', 'b', 'lead']);
  assert.equal(open.broadcast, true);
  assert.equal(open.why, 'open_mode');

  // 5) lead 模式 + 自然群呼 → 全员广播
  const natural = resolveOpeningDispatch({ ...base, chatMode: 'lead', text: '大家都看看这个' });
  assert.deepEqual(natural.speakers.sort(), ['a', 'b', 'lead']);
  assert.equal(natural.broadcast, true);
  assert.equal(natural.why, 'natural_group_call');

  // 6) 兜底 → 负责人（老行为一个字没变）
  const fallback = resolveOpeningDispatch({ ...base, chatMode: 'lead', text: '帮我把日报整理一下' });
  assert.deepEqual(fallback.speakers, ['lead']);
  assert.equal(fallback.broadcast, false);
  assert.equal(fallback.why, 'lead_default');
});

await test('shouldRunLeadFollowUp：广播首波没派活 → 不追一轮；派了活就按 planClosing 语义', () => {
  assert.deepEqual(
    shouldRunLeadFollowUp({ broadcastOpening: true, leadDelegated: false, leadSpokeThisRound: true, memberSpokeAfterLead: true }),
    { needed: false, why: '全员广播首波未派活，自然收口' },
  );
  assert.equal(
    shouldRunLeadFollowUp({ broadcastOpening: true, leadDelegated: true, leadSpokeThisRound: true, memberSpokeAfterLead: true }).needed,
    true,
    '广播但真的派了活：仍然要它汇总交付',
  );
  // 非广播：完全沿用旧语义
  assert.equal(shouldRunLeadFollowUp({ leadSpokeThisRound: false }).needed, false);
  assert.equal(shouldRunLeadFollowUp({ leadSpokeThisRound: true, memberSpokeAfterLead: false }).needed, false);
  assert.equal(shouldRunLeadFollowUp({ leadSpokeThisRound: true, memberSpokeAfterLead: true }).needed, true);
});

// ------------------------------------------------------ store / HTTP 持久化

const httpFixture = (() => {
  const lead = store.createBot({ name: '模式老大', role: 'lead', persona: 't' });
  const member = store.createBot({ name: '模式成员', role: 'member', persona: 't' });
  return { lead, member };
})();

await test('store.createGroup：默认 lead，传 open 就存 open；roomSummary 透出', () => {
  const { lead, member } = httpFixture;
  const legacy = store.createGroup({ name: '老群', botIds: [lead.id, member.id], leadBotId: lead.id });
  assert.equal(store.roomSummary(legacy).chatMode, 'lead', '缺省保持 lead（程序建部门兼容）');

  const open = store.createGroup({
    name: '全员群', botIds: [lead.id, member.id], leadBotId: lead.id, chatMode: 'open',
  });
  assert.equal(store.state.rooms[open.id].chatMode, 'open');
  assert.equal(store.roomSummary(open).chatMode, 'open');

  // 私聊没有群聊模式
  const dm = store.ensureDm(member.id);
  assert.equal(store.roomSummary(dm).chatMode, null);
});

await test('store.updateRoom：切 chatMode 生效并广播 room.updated', () => {
  const { lead, member } = httpFixture;
  const room = store.createGroup({ name: '可切换群', botIds: [lead.id, member.id], leadBotId: lead.id });
  const events = [];
  const listener = (e) => { if (e?.t === 'room.updated') events.push(e); };
  store.bus.on('event', listener);
  try {
    store.updateRoom(room.id, { chatMode: 'open' });
    assert.equal(store.state.rooms[room.id].chatMode, 'open');
    assert.equal(events.length, 1, '要广播给其它端');
    assert.equal(events[0].room.chatMode, 'open');
    // 非法值回落
    store.updateRoom(room.id, { chatMode: 'nonsense' });
    assert.equal(store.state.rooms[room.id].chatMode, 'lead');
    // 私聊不接受这个字段
    const dm = store.ensureDm(member.id);
    store.updateRoom(dm.id, { chatMode: 'open' });
    assert.equal(store.state.rooms[dm.id].chatMode, undefined);
  } finally {
    store.bus.off?.('event', listener);
  }
});

await test('HTTP POST /api/rooms 透传 chatMode', async () => {
  const runner = {
    store, bus: store.bus, modelLabel: () => 'test', initNote: '', contextUsage: () => ({}),
    sessions: new Map(), isBusy: () => false, stats: null, health: null, model: 'test',
    escalate: async () => {}, abortManagedTask: () => {},
  };
  const server = createHttpServer({ runner, pairing: new Pairing() });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const { token } = store.addDevice('模式测试机');
  const post = (p, body) => new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${token}`, 'x-orbis-client': 'test', 'content-type': 'application/json' };
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(text); } catch { /* 空响应 */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
  try {
    const open = await post('/api/rooms', {
      name: 'HTTP 全人群',
      botIds: [httpFixture.lead.id, httpFixture.member.id],
      leadBotId: httpFixture.lead.id,
      chatMode: 'open',
    });
    assert.equal(open.status, 200);
    assert.equal(open.json.room.chatMode, 'open');

    const legacy = await post('/api/rooms', {
      name: 'HTTP 老群',
      botIds: [httpFixture.lead.id, httpFixture.member.id],
      leadBotId: httpFixture.lead.id,
    });
    assert.equal(legacy.json.room.chatMode, 'lead', '不传仍是 lead');
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------ 编排器端到端

const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };

function setupRound({ chatMode = 'open' } = {}) {
  store.updateGroupLimits({
    memberTurns: GROUP_LIMITS_DEFAULT.memberTurns,
    leadTurns: GROUP_LIMITS_DEFAULT.leadTurns,
    maxRuns: GROUP_LIMITS_DEFAULT.maxRuns,
  });
  const lead = store.createBot({ name: '负责人', role: 'lead', persona: 't' });
  const member = store.createBot({ name: '组员', role: 'member', persona: 't' });
  const room = store.createGroup({
    name: '全员群', botIds: [member.id, lead.id], leadBotId: lead.id, chatMode,
  });
  const runner = new PiRunner();
  runner.model = model;
  runner.modelRuntime = { completeSimple: () => assert.fail('这一轮不该问模型要不要回复') };
  const calls = [];
  return { runner, room, lead, member, calls };
}

const userSays = (room, text) => store.appendMessage({
  roomId: room.id, authorType: 'user', authorName: '用户', text, status: 'done',
});

await test('open 模式 + 用户随口一句：全员都被叫，成员 PASS 干净删气泡（0 刷屏）', async () => {
  const { runner, room, lead, member, calls } = setupRound({ chatMode: 'open' });
  await userSays(room, '今天这版看着还行');

  runner.run = async (_roomId, botId) => {
    calls.push(botId);
    // 每个人都在群里留了一条占位气泡，然后决定 PASS（它只是没意见）
    const msg = store.appendMessage({
      roomId: room.id, authorType: 'bot', authorId: botId,
      authorName: store.getBot(botId)?.name ?? botId, text: '（判定了）', status: 'done',
    });
    return { ok: true, text: '[PASS]', messageId: msg.id, ms: 1 };
  };

  await executeGroupRound(runner, room.id, {
    openerText: '今天这版看着还行', openerBotId: null,
    openerMessageId: store.listMessages(room.id, { limit: 1 })[0]?.id ?? null,
  });

  assert.equal(calls.length, 2, 'open 模式下负责人和成员都被叫');
  const bots = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot');
  assert.equal(bots.length, 0, '广播里的 PASS 要干净删除（连占位气泡都不留）');
  assert.ok(calls.includes(member.id) && calls.includes(lead.id));
});

await test('用户单独 @ 某人：它 PASS 时要留可见说明（不能原地消失）', async () => {
  const { runner, room, member } = setupRound({ chatMode: 'lead' });
  const opener = await userSays(room, `@组员 这个你来`);

  runner.run = async (_roomId, botId) => {
    const msg = store.appendMessage({
      roomId: room.id, authorType: 'bot', authorId: botId,
      authorName: store.getBot(botId)?.name ?? botId, text: '（判定了）', status: 'done',
    });
    return { ok: true, text: '[PASS]', messageId: msg.id, ms: 1 };
  };

  await executeGroupRound(runner, room.id, {
    openerText: '@组员 这个你来', openerBotId: null,
    openerMessageId: opener.id,
  });

  const kept = store.listMessages(room.id, { limit: 50 })
    .filter((m) => m.authorType === 'bot' && m.authorId === member.id);
  assert.equal(kept.length, 1, '被点名的成员 PASS，气泡要留下');
  assert.match(kept[0].text, /不需要它出手/, '要留一句人话解释，而不是空白');
});

await test('广播首波没派活 → 不强拉负责人再收尾一轮', async () => {
  const { runner, room, lead, member, calls } = setupRound({ chatMode: 'open' });
  await userSays(room, '今天先这样吧');

  runner.run = async (_roomId, botId) => {
    calls.push(botId);
    const text = botId === lead.id ? '嗯，挺顺的。' : '看着是好了点。';
    const msg = store.appendMessage({
      roomId: room.id, authorType: 'bot', authorId: botId,
      authorName: store.getBot(botId)?.name ?? botId, text, status: 'done',
    });
    return { ok: true, text, messageId: msg.id, ms: 1 };
  };

  await executeGroupRound(runner, room.id, {
    openerText: '今天先这样吧', openerBotId: null,
    openerMessageId: store.listMessages(room.id, { limit: 1 })[0]?.id ?? null,
  });

  assert.equal(
    calls.filter((id) => id === lead.id).length,
    1,
    '负责人只有首波那一次发言，不再追加"收尾总结"（call count: ' + calls.length + '）',
  );
  assert.ok(calls.includes(member.id));
});

await test('planOpeningWave 与 openingSpeakers 一致（对外形状不变）', () => {
  const members = [{ id: 'lead' }, { id: 'a' }];
  const room = { name: 'x', kind: 'group', botIds: ['lead', 'a'], leadBotId: 'lead', chatMode: 'open' };
  const fakeStore = { getBot: () => null };
  const plan = planOpeningWave(room, { text: '随便聊聊', store: fakeStore });
  const speakers = openingSpeakers(room, { text: '随便聊聊', store: fakeStore });
  assert.deepEqual(Array.from(speakers), Array.from(plan.speakers));
  assert.equal(plan.broadcast, true);
});

await test('成员被 @ 后返回 reactionOnly → 不向私聊镜像「已完成」回执，游标照常推进', async () => {
  const { runner, room, lead, member } = setupRound({ chatMode: 'lead' });
  // 先建好成员私聊（否则镜像会被当作「没有会话」直接跳过，用例就空转了）
  const dm = store.ensureDm(member.id);
  const opener = await userSays(room, '帮我把这件事安排下去');

  runner.run = async (_roomId, botId, prompt) => {
    if (botId === lead.id) {
      const text = '@组员 这份报告你过一遍';
      const msg = store.appendMessage({
        roomId: room.id, authorType: 'bot', authorId: lead.id, authorName: lead.name, text, status: 'done',
      });
      return { ok: true, text, messageId: msg.id, ms: 1 };
    }
    // 成员只是点了个表情：执行器会删掉占位气泡，这里给一个已删除的 id 也没关系
    return { ok: true, text: '', reactionOnly: true, messageId: 'gone', ms: 1 };
  };

  await executeGroupRound(runner, room.id, {
    openerText: '帮我把这件事安排下去', openerBotId: null, openerMessageId: opener.id,
  });

  const dmMsgs = store.listMessages(dm.id, { limit: 50 });
  const fakes = dmMsgs.filter((m) => m.meta?.progress === true && m.meta?.phase === 'done');
  assert.equal(fakes.length, 0, '纯表态不该在私聊留下「已完成」的假回执');
  // 游标照常推进：下一轮不该把这条已经处理过的群消息再喂给它
  const cursor = store.state.rooms[room.id]?.cursors?.[member.id] ?? null;
  assert.ok(cursor, '成员游标要推进');
  assert.equal(cursor, store.listMessages(room.id, { limit: 1 })[0]?.id ?? cursor);
});

const failed = fail;
console.log(`\n群聊模式：${pass}/${pass + failed} 通过`);
if (failed) process.exit(1);
