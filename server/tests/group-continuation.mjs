/**
 * 群聊续段（continuation）测试。
 *
 * 背景：非受管群聊里，某一段跑到时间片上限时本轮还没做完 —— 以前直接收住，
 * 活停在半路，要靠用户再去私聊里派一遍。现在的行为是：把**同一个 bot**
 * 重新排进本轮队列继续做下一段，并给它一段「接着上一段做」的提示词。
 *
 * 这里用真实 store + 真实 PiRunner，只把 `runner.run` 换成桩，
 * 从 `executeGroupRound` 这一层验证行为（不是测一个纯函数）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-group-cont-'));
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

const { store } = await import('../src/store.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { executeGroupRound } = await import('../src/runner/group-orchestrator.js');
const { GROUP_LIMITS_DEFAULT } = await import('../src/store.js');

const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    pass++;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err.message}`);
    fail++;
  }
}

/** 造一个「负责人 + 一名组员」的部门，返回可打桩的 runner。 */
function setup({
  memberTurns = GROUP_LIMITS_DEFAULT.memberTurns,
  maxRuns = GROUP_LIMITS_DEFAULT.maxRuns,
} = {}) {
  store.updateGroupLimits({
    memberTurns,
    leadTurns: GROUP_LIMITS_DEFAULT.leadTurns,
    maxRuns,
  });
  const lead = store.createBot({ name: '负责人', role: 'lead', persona: '测试' });
  const member = store.createBot({ name: '组员', role: 'member', persona: '测试' });
  const room = store.createGroup({
    name: '测试部门',
    botIds: [member.id, lead.id],
    leadBotId: lead.id,
  });
  const runner = new PiRunner();
  runner.model = model;
  // 这一轮不该向模型问「要不要回复」：续段条目本来就该直接派
  runner.modelRuntime = {
    completeSimple: () => assert.fail('这一轮不该问模型要不要回复'),
  };
  const calls = [];
  runner.run = async (roomId, botId, prompt, opts = {}) => {
    calls.push({ botId, prompt, opts });
    const nth = calls.filter((c) => c.botId === botId).length;
    // 组员第一次只做了一半就撞到时间片上限
    if (botId === member.id && nth === 1) {
      return {
        ok: true,
        text: '先做了一半，剩下的接着做',
        messageId: '',
        continuation: { reason: 'time' },
      };
    }
    return { ok: true, text: '做完了', ms: 1, messageId: '' };
  };
  return { runner, room, lead, member, calls };
}

const mention = (name) => `@${name} 把这件事做完`;

/** 用户的发言得先进房间（真实链路里就是这样），否则续段的提示词里没有原始任务。 */
function say(room, text) {
  return store.appendMessage({
    roomId: room.id,
    authorType: 'user',
    authorName: '用户',
    text,
    status: 'done',
  });
}

await test('组员这一段到点 → 它自己被重新排进本轮队列并接着做', async () => {
  const { runner, room, member, calls } = setup();
  const openerText = mention(member.name);
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText,
    openerBotId: null,
    openerMessageId: opener.id,
  });

  const mine = calls.filter((c) => c.botId === member.id);
  assert.equal(mine.length, 2, '撞到时间片上限后必须再排一段，不能停在半路');
  assert.match(mine[1].prompt, /【系统·续段】/, '续段提示词要标明这是接着上一段');
  assert.match(mine[1].prompt, /接着上一段继续做/, '续段提示词要说明接着做');
  assert.match(mine[1].prompt, /不要从头再来/, '续段提示词要禁止重做已经做完的步骤');
  assert.match(mine[1].prompt, /接着做上一段没做完的/, '续段这一条要沿用原来那条的来历');
});

await test('续段跳过「要不要回复」判定（不向模型问、也不被跳过）', async () => {
  // setup 里把 completeSimple 换成了 assert.fail：只要走了 should-reply 判定就会红
  const { runner, room, member, calls } = setup();
  const openerText = mention(member.name);
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText,
    openerBotId: null,
    openerMessageId: opener.id,
  });
  assert.equal(calls.filter((c) => c.botId === member.id).length, 2);
});

await test('续段占它自己这一轮的发言预算：memberTurns=1 时不再排第二段', async () => {
  const { runner, room, member, calls } = setup({ memberTurns: 1 });
  const openerText = mention(member.name);
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText,
    openerBotId: null,
    openerMessageId: opener.id,
  });

  const mine = calls.filter((c) => c.botId === member.id);
  assert.equal(mine.length, 1, '预算只够一次发言，续段不能再跑');
  // ★ 最后一段必须当正常发言落地：不再自动续段（否则又被静默删气泡）
  assert.equal(mine[0].opts.noAutoContinue, true, '预算最后一段必须传 noAutoContinue');

  const skipped = (store.messages.get(room.id) ?? [])
    .filter((m) => m?.meta?.via === 'turn_budget_skip' && m?.meta?.botId === member.id);
  assert.equal(skipped.length, 1, '应该留一条「本轮预算用完」的调度提示');
  // ★ 续段耗尽 ≠ 「@ 没派发」：用户根本没发 @，说「这条 @ 没有派发」是误导
  assert.match(skipped[0].text, /本轮已连续自动续跑 1 段（上限 1 段）/);
  assert.doesNotMatch(skipped[0].text, /这条 @ 没有派发/, '续段耗尽不许说成「@ 没派发」');
  assert.match(skipped[0].text, /继续/, '要告诉用户回一句「继续」能接着做');
  assert.equal(skipped[0].meta.continuation, 1, 'meta 要标出这是第几段续跑');
});

await test('第二段没说「还没做完」→ 不再无限续段', async () => {
  const { runner, room, member, calls } = setup();
  const openerText = mention(member.name);
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText,
    openerBotId: null,
    openerMessageId: opener.id,
  });
  assert.equal(
    calls.filter((c) => c.botId === member.id).length,
    2,
    '第二段正常收尾就该停，不能一直排队',
  );
});

await test('本轮次数到上限、队列里还压着续段 → 留一条「继续 / 调预算」的调度提示', async () => {
  const { runner, room, member, calls } = setup({ maxRuns: 1 });
  const openerText = mention(member.name);
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText,
    openerBotId: null,
    openerMessageId: opener.id,
  });

  assert.equal(calls.filter((c) => c.botId === member.id).length, 1, 'maxRuns=1 只够跑第一段');
  const hint = (store.messages.get(room.id) ?? []).filter((m) => m?.meta?.via === 'round_cap_stop');
  assert.equal(hint.length, 1, '被削掉的续段要告诉用户怎么接着做');
  assert.match(hint[0].text, /本轮到上限 1 次/);
  assert.match(hint[0].text, /继续/, '要告诉用户回一句「继续」能接着做');
  assert.match(hint[0].text, /预算/, '要指向「部门预算」这个可调的地方');
});

await test('静默续段：没有 @ 的半成品正文不落群、不叫醒任何人，两段无缝跑完', async () => {
  const { runner, room, lead, member, calls } = setup();
  runner.run = async (roomId, botId, prompt) => {
    calls.push({ botId, prompt });
    const nth = calls.filter((c) => c.botId === botId).length;
    if (botId === member.id && nth === 1) {
      // ★ 没有 @ 任何人 → 纯过程念白，按「想好了再说」静默掉
      return {
        ok: true,
        text: '先做了一半，剩下的一会儿接着做',
        messageId: '',
        silentContinue: true,
        beforeFiles: { a: 1 },
        continuation: { reason: 'time' },
      };
    }
    const msg = botId === member.id ? store.appendMessage({
      roomId, authorType: 'bot', authorId: botId, authorName: member.name,
      text: '做完了', status: 'done',
    }) : null;
    return { ok: true, text: msg ? '做完了' : '收到', ms: 1, messageId: msg?.id ?? '' };
  };
  const openerText = mention(member.name);
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText,
    openerBotId: null,
    openerMessageId: opener.id,
  });

  assert.equal(calls.filter((c) => c.botId === member.id).length, 2, '静默续段要接着跑第二段');
  assert.match(calls.filter((c) => c.botId === member.id)[1].prompt, /【系统·续段】/, '第二段要带续段提示词');
  assert.equal(calls.filter((c) => c.botId === lead.id).length, 0, '没 @ 人的半成品正文不该叫醒任何人');
  const bubbles = (store.messages.get(room.id) ?? []).filter((m) => m.authorType === 'bot');
  assert.ok(!bubbles.some((m) => m.text.includes('先做了一半')), '中间态正文不能落群');
  assert.ok(bubbles.some((m) => m.text.includes('做完了')), '第二段的最终结论要正常落群');
});

await test('★ P0 回归：续段正文里 @ 了同事 → 编排器不能跳过 @ 解析，必须叫醒它', async () => {
  const { runner, room, lead, member, calls } = setup();
  runner.run = async (roomId, botId, prompt) => {
    calls.push({ botId, prompt });
    const nth = calls.filter((c) => c.botId === botId).length;
    if (botId === member.id && nth === 1) {
      // 这一段撞到步数上限，但正文里明确派活给负责人
      return {
        ok: true,
        text: `第 1 步做完了，@${lead.name} 你去把第 2 步也做一遍`,
        messageId: '',
        silentContinue: true,
        continuation: { reason: 'steps' },
      };
    }
    const text = botId === member.id ? '两段都做完了' : '第 2 步做完了';
    const msg = store.appendMessage({
      roomId, authorType: 'bot', authorId: botId,
      authorName: botId === member.id ? member.name : lead.name, text, status: 'done',
    });
    return { ok: true, text, ms: 1, messageId: msg.id };
  };
  const openerText = mention(member.name);
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText,
    openerBotId: null,
    openerMessageId: opener.id,
  });

  // 气泡留不留是执行器那层的责任（turn-continuation 的单测 + 真链路实测都在守），
  // 这里守编排器这一层：不能因为标记了 silentContinue 就把 @ 解析跳过。
  assert.ok(calls.some((c) => c.botId === lead.id), '正文里的 @ 必须真的叫醒负责人');
  assert.equal(calls.filter((c) => c.botId === member.id).length, 2, '它自己也要接着跑第二段');
});

await test('★ 真的 @ 撞预算 → 仍然说「这条 @ 没有派发」（两种耗尽不能混）', async () => {
  store.updateGroupLimits({ memberTurns: 1, leadTurns: 1, maxRuns: 8 });
  const lead = store.createBot({ name: '甲负责人', role: 'lead', persona: '测试' });
  const a = store.createBot({ name: '甲组员', role: 'member', persona: '测试' });
  const b = store.createBot({ name: '乙组员', role: 'member', persona: '测试' });
  const room = store.createGroup({
    name: '两种耗尽部门', botIds: [a.id, b.id, lead.id], leadBotId: lead.id,
  });
  const runner = new PiRunner();
  runner.model = model;
  runner.modelRuntime = { completeSimple: () => assert.fail('这一轮不该问模型要不要回复') };
  const calls = [];
  runner.run = async (roomId, botId, prompt, opts = {}) => {
    calls.push({ botId, prompt, opts });
    // A 说完自己的预算后把活 @ 给 B；B 做完再 @ 回 A —— A 的预算已经用完
    const text = botId === a.id ? '@乙组员 这段你来接' : '@甲组员 麻烦你确认一下';
    const msg = store.appendMessage({
      roomId,
      authorType: 'bot',
      authorId: botId,
      authorName: botId === a.id ? a.name : b.name,
      text,
      status: 'done',
    });
    return { ok: true, text, ms: 1, messageId: msg.id };
  };
  const openerText = '@甲组员 先把这件事做起来';
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText, openerBotId: null, openerMessageId: opener.id,
  });

  assert.equal(calls.filter((c) => c.botId === a.id).length, 1, 'A 只够说一次');
  const skipped = (store.messages.get(room.id) ?? [])
    .filter((m) => m?.meta?.via === 'turn_budget_skip' && m?.meta?.botId === a.id);
  assert.equal(skipped.length, 1, 'A 被 @ 但预算用完 → 要留一条调度提示');
  assert.match(skipped[0].text, /本轮已发言 1 次（上限 1 次）/, '真实 @ 撞预算保持原口径');
  assert.match(skipped[0].text, /这条 @ 没有派发/);
  assert.doesNotMatch(skipped[0].text, /连续自动续跑/, '真实 @ 不许说成续段耗尽');
  assert.equal(skipped[0].meta.continuation, 0, 'meta.continuation=0 表示不是续段');
});

await test('★ 调度提示文案：续段耗尽 / 真实 @ / 用户这次 三种口径', async () => {
  const { formatTurnBudgetSkipNotice } = await import('../src/runner/group-dispatch.js');
  const cont = formatTurnBudgetSkipNotice({ botName: '甲', done: 3, budget: 3, isContinuation: true });
  assert.match(cont, /本轮已连续自动续跑 3 段（上限 3 段）/);
  assert.doesNotMatch(cont, /这条 @ 没有派发/);

  const at = formatTurnBudgetSkipNotice({ botName: '甲', done: 2, budget: 2, isUser: false });
  assert.match(at, /本轮已发言 2 次（上限 2 次）[\s\S]*这条 @ 没有派发/);

  const user = formatTurnBudgetSkipNotice({ botName: '甲', done: 1, budget: 1, isUser: true });
  assert.match(user, /这次没有派发/);
  assert.doesNotMatch(user, /这条 @ 没有派发/);

  for (const one of [cont, at, user]) {
    assert.match(one, /发一条新消息/);
    assert.match(one, /部门预算/);
  }
});

console.log(`\n${pass}/${pass + fail} 通过`);
if (fail) process.exit(1);
