/**
 * Phase 2.6：多智能体派活核心可靠性（9 项加固的回归测试）。
 *   node tests/group-delegation.mjs
 *
 * 覆盖：
 *   1. 多波次接力（负责人不会被锁死在禁止 @ 的收尾轮）；
 *   2. 工具调用前的 @ 不被草稿机清空；
 *   3. 续跑守卫区分多人部门负责人（催 @ 派活，不是催自己干）；
 *   4. 失败升级 / 审批恢复后接力解析 @；
 *   5. 受管任务只写 task_plan 不静死（续推定时器）；
 *   6. dispatchToGroup 房间级串行（不双轮并发）；
 *   7. 旧 epoch 忙会话不被 steer 投喂 + 负责人已 @ 时不并发续段；
 *   8. @ 提及格式容错 + 跨行摘要；
 *   9. maxRuns 触顶截断必发群内调度提示。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-group-deleg-'));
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

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store, GROUP_LIMITS_DEFAULT } = await import(src('store.js'));
const { PiRunner } = await import(src('pi-runner.js'));
const { executeGroupRound } = await import(src('runner/group-orchestrator.js'));
const { createTurnDraft, isNearDuplicateSegment } = await import(src('runner/turn-draft.js'));
const { nudgePrompt } = await import(src('turn-continuation.js'));
const { parseMentions } = await import(src('mentions.js'));
const { planMentionDispatch } = await import(src('tasks/task-mentions.js'));
const { markGroupEpoch, clearGroupEpoch, isStaleGroupSession } = await import(
  src('runner/group-dispatch.js')
);
const { runGroupEscalation, resumeApprovalInRunner } = await import(src('runner/group-dispatch.js'));
const { dispatchLockedGroupRound } = await import(src('runner/round-queue.js'));

const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || String(err) });
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function say(room, text) {
  return store.appendMessage({
    roomId: room.id,
    authorType: 'user',
    authorName: '用户',
    text,
    status: 'done',
  });
}

/** 造一个「负责人 + N 名组员」的部门。 */
function setup({ memberTurns = 15, maxRuns = 40, members = ['组员'] } = {}) {
  store.updateGroupLimits({
    memberTurns,
    leadTurns: GROUP_LIMITS_DEFAULT.leadTurns,
    maxRuns,
  });
  const lead = store.createBot({ name: '负责人', role: 'lead', persona: '测试' });
  const crew = members.map((name) => store.createBot({ name, role: 'member', persona: '测试' }));
  const room = store.createGroup({
    name: '派活测试部门',
    botIds: [lead.id, ...crew.map((b) => b.id)],
    leadBotId: lead.id,
  });
  const runner = new PiRunner();
  runner.model = model;
  runner.modelRuntime = { completeSimple: () => assert.fail('不该问模型要不要回复') };
  return { runner, room, lead, crew };
}

/** 模拟一次真实回复：落库（游标/顺序/@ 解析都依赖它）并返回结果对象。 */
function reply(room, bot, text, extra = {}) {
  const msg = store.appendMessage({
    roomId: room.id,
    authorType: 'bot',
    authorId: bot.id,
    authorName: bot.name,
    text,
    status: 'done',
  });
  return { ok: true, text, messageId: msg.id, ms: 1, ...extra };
}

function systemTexts(roomId) {
  return store
    .listMessages(roomId, { limit: 200 })
    .filter((m) => m.authorType === 'system')
    .map((m) => String(m.text ?? ''));
}

// ---------------------------------------------------------------------------
// 1. 多波次接力
// ---------------------------------------------------------------------------

await test('1. 多波次接力：负责人第 1 波 @A → A 交回 → 负责人第 2 波 @B → B 交回 → 负责人收口', async () => {
  const { runner, room, lead, crew } = setup({ members: ['甲成员', '乙成员'] });
  const [a, b] = crew;
  const calls = [];
  runner.run = async (roomId, botId, prompt) => {
    calls.push({ botId, prompt });
    if (botId === lead.id) {
      const nth = calls.filter((c) => c.botId === lead.id).length;
      if (nth === 1) return reply(room, lead, `@${a.name} 先做第一步`);
      if (nth === 2) return reply(room, lead, `@${b.name} 接着做第二步`);
      return reply(room, lead, '整件事已经完成，结论如下：……');
    }
    const who = botId === a.id ? a : b;
    return reply(room, who, `${who.name} 交回结果`);
  };

  const openerText = `把这件事做完`;
  const opener = say(room, openerText);
  await executeGroupRound(runner, room.id, {
    openerText,
    openerBotId: null,
    openerMessageId: opener.id,
  });

  const order = calls.map((c) => (c.botId === lead.id ? 'lead' : c.botId === a.id ? 'A' : 'B'));
  assert.deepEqual(order, ['lead', 'A', 'lead', 'B', 'lead'], `实际顺序：${order.join(' → ')}`);
  const secondWave = calls.filter((c) => c.botId === lead.id)[1];
  assert.match(secondWave.prompt, /成员已交回这一波结果/, '第 2 波要由「波次复盘」叫醒负责人');
  const closing = calls.filter((c) => c.botId === lead.id)[2];
  assert.match(closing.prompt, /成员已交回这一波结果/, '收口轮同样走波次复盘（不 @ 就自然结束）');
  assert.equal(
    calls.filter((c) => c.botId === lead.id).length,
    3,
    '收口之后不能再多跑负责人',
  );
});

// ---------------------------------------------------------------------------
// 2. 草稿机保留 @
// ---------------------------------------------------------------------------

await test('2. 草稿机：@ 同事那段不被普通工具清空，无 @ 的念白照旧清掉', () => {
  const draft = createTurnDraft({
    bufferUntilDone: true,
    preserveSegment: (seg) => seg.includes('@甲成员'),
  });
  draft.onMessageStart();
  draft.onTextDelta('我先查一下文档');
  draft.onMessageEnd({
    text: '我先查一下文档',
    message: { content: [{ type: 'toolCall', name: 'read' }], stopReason: 'toolUse' },
  });
  draft.onMessageStart();
  draft.onTextDelta('@甲成员 做矩阵');
  draft.onMessageEnd({
    text: '@甲成员 做矩阵',
    message: { content: [{ type: 'toolCall', name: 'write' }], stopReason: 'toolUse' },
  });
  draft.onToolStart('read');
  draft.onMessageStart();
  draft.onTextDelta('已看文档');
  draft.onMessageEnd({
    text: '已看文档',
    message: { content: [{ type: 'toolCall', name: 'edit' }], stopReason: 'toolUse' },
  });
  draft.onToolStart('write');
  const final = draft.finalText();
  assert.match(final, /@甲成员 做矩阵/, '派活段不能被冲掉');
  assert.ok(!final.includes('我先查一下文档'), '无 @ 的念白照旧清空');
});

await test('2c. 草稿机保段顺序与防重入账 + @ 前缀含 - 的 emoji 不抛', () => {
  const draft = createTurnDraft({
    bufferUntilDone: true,
    preserveSegment: (seg) => seg.includes('@'),
  });
  // A：中间回合就落定了
  draft.onMessageStart();
  draft.onTextDelta('@甲 做 A');
  draft.onMessageEnd({
    text: '@甲 做 A',
    message: { content: [{ type: 'toolCall', name: 'read' }] },
  });
  // B：tool_execution_start 先到、message_end 后到（不能重复入账）
  draft.onMessageStart();
  draft.onTextDelta('@乙 做 B');
  draft.onToolStart('write');
  draft.onMessageEnd({
    text: '@乙 做 B',
    message: { content: [{ type: 'toolCall', name: 'write' }] },
  });
  assert.equal(draft.finalText(), '@甲 做 A\n\n@乙 做 B', 'A 必须在 B 前且 B 不重复');

  // Bot 自己的 emoji 带 `-`：进字符类会炸，走非捕获分支才对
  const members = [{ id: 'b1', name: '甲', emoji: 'π-π' }];
  assert.deepEqual(parseMentions('@π-π甲 去', members).found, ['b1']);
});

// ---------------------------------------------------------------------------
// 2d. 复读机根治：同一批人二次派发 / 换词复读只留最新一份
// ---------------------------------------------------------------------------

const SIX = [['甲', 'a'], ['乙', 'b'], ['丙', 'c'], ['丁', 'd'], ['戊', 'e'], ['己', 'f']];
const targetsOfText = (seg) => SIX.filter(([name]) => seg.includes(`@${name}`)).map(([, id]) => id);
const intermediate = (name = 'read') => ({ content: [{ type: 'toolCall', name }], stopReason: 'toolUse' });

await test('2d-1. 负责人对同一批 6 人二次派发（中间夹普通工具）：只保留最新 1 份', () => {
  const draft = createTurnDraft({ bufferUntilDone: true, segmentTargets: targetsOfText });
  const first = '@甲 @乙 @丙 @丁 @戊 @己 分别认领 A~F 六块，各自做完把结论贴回群里';
  draft.onMessageStart();
  draft.onTextDelta(first);
  draft.onMessageEnd({ text: first, message: intermediate('read') });
  // 中间夹一个普通工具：重建 kept 时不能把这段丢掉、也不能因为二次派发而堆两份
  draft.onToolStart('read');
  const second = '@甲 @乙 @丙 @丁 @戊 @己 统一口径重发：A~F 六块各自做完贴回结论，注意验收标准';
  draft.onMessageStart();
  draft.onTextDelta(second);
  draft.onMessageEnd({ text: second, message: intermediate('bash') });

  const final = draft.finalText();
  assert.ok(final.includes('统一口径重发'), final);
  assert.equal(final.split('@甲').length - 1, 1, '同一批人只保留最新一份派发');
  assert.ok(!final.includes(first), '旧的那份必须被换掉，不能拼接');
});

await test('2d-2. 成员向 @负责人 交卷后又换词再交一遍：只保留最新 1 份', () => {
  const toLead = (seg) => (seg.includes('@负责人') ? ['lead'] : []);
  const draft = createTurnDraft({ bufferUntilDone: true, segmentTargets: toLead });
  const report1 = '@负责人 交卷：首页改版已完成，指标看板联调通过，三个空状态都补了文案，截图见附件。';
  const report2 = '@负责人 交卷（终版）：首页改版已完成，指标看板联调通过，三个空状态都补了文案，截图见附件，另补了深色模式。';
  // 先写结论再调 task_report（交付类工具会把 pending 收进最终正文）
  draft.onMessageStart();
  draft.onTextDelta(report1);
  draft.onToolStart('task_report');
  draft.onMessageEnd({ text: report1, message: { content: [{ type: 'toolCall', name: 'task_report' }] } });
  // 之后又换词复读一遍，还带着 @负责人
  draft.onMessageStart();
  draft.onTextDelta(report2);
  draft.onMessageEnd({ text: report2, message: intermediate('read') });

  const final = draft.finalText();
  assert.ok(final.includes('终版'), final);
  assert.ok(!final.includes('截图见附件。'), '第一次那份不该留下');
  assert.equal(final.split('@负责人').length - 1, 1, '只保留最新一份交卷');
});

await test('2d-3. 前段带 @负责人 的完整报告 + 后段换词复读但忘了 @：保住带 @ 的那段', () => {
  const toLead = (seg) => (seg.includes('@负责人') ? ['lead'] : []);
  const draft = createTurnDraft({ bufferUntilDone: true, segmentTargets: toLead });
  const withMention = '@负责人 这批页面我已经全部走通：注册、登录、下单、支付四条主链路各点了一遍，没有阻塞问题，异常分支也覆盖到了。';
  const noMention = '这批页面我已经全部走通：注册、登录、下单、支付四条主链路各点了一遍，没有阻塞问题，异常分支也覆盖到了，可以验收。';
  assert.equal(isNearDuplicateSegment(withMention, noMention), true, '前置：两段确实是近重复（否则用例空转）');
  draft.onMessageStart();
  draft.onTextDelta(withMention);
  draft.onMessageEnd({ text: withMention, message: intermediate('read') });
  // ★ 后段必须是收尾回合（stop）：中间回合里不带 @ 的段本来就不入账，到不了层 3
  draft.onMessageStart();
  draft.onTextDelta(noMention);
  draft.onMessageEnd({ text: noMention, message: { stopReason: 'stop', content: [{ type: 'text', text: noMention }] } });

  const final = draft.finalText();
  assert.equal(final, withMention, 'must keep the @-carrying copy, and only one copy');
});

await test('2d-4. 前段 @甲、后段 @乙：互不覆盖，两段都留（绝不丢活）', () => {
  const draft = createTurnDraft({ bufferUntilDone: true, segmentTargets: targetsOfText });
  draft.onMessageStart();
  draft.onTextDelta('@甲 做 A');
  draft.onMessageEnd({ text: '@甲 做 A', message: intermediate('read') });
  draft.onMessageStart();
  draft.onTextDelta('@乙 做 B');
  draft.onMessageEnd({ text: '@乙 做 B', message: intermediate('write') });
  assert.equal(draft.finalText(), '@甲 做 A\n\n@乙 做 B');
});

await test('2d-5. 前段 @前端、后段 @后端 的模板活（近重复）：两段都留，绝不吞活', () => {
  const PEERS = [['前端', 'fe'], ['后端', 'be']];
  const toPeers = (seg) => PEERS.filter(([name]) => seg.includes(`@${name}`)).map(([, id]) => id);
  const draft = createTurnDraft({ bufferUntilDone: true, segmentTargets: toPeers });
  const fe = '@前端 请你检查一下登录模块的全部单元测试，跑一遍全量测试，把失败的用例列出来并修复，完成后在群里回复结果和改动的文件。';
  const be = '@后端 请你检查一下支付模块的全部单元测试，跑一遍全量测试，把失败的用例列出来并修复，完成后在群里回复结果和改动的文件。';
  assert.equal(isNearDuplicateSegment(fe, be), true, '前置：两段确实是近重复（否则用例空转）');
  draft.onMessageStart();
  draft.onTextDelta(fe);
  draft.onMessageEnd({ text: fe, message: intermediate('read') });
  draft.onMessageStart();
  draft.onTextDelta(be);
  draft.onMessageEnd({ text: be, message: { stopReason: 'stop', content: [{ type: 'text', text: be }] } });
  assert.equal(draft.finalText(), `${fe}\n\n${be}`, '派给不同人的活两段都要留');
});

// ---------------------------------------------------------------------------
// 3. 续跑守卫区分负责人
// ---------------------------------------------------------------------------

await test('3. 续跑守卫：负责人被催「用 @ 派活」，普通 Bot 保持原文案', () => {
  const leadNudge = nudgePrompt('plan_only', { isDeptLead: true });
  assert.match(leadNudge, /@同事名字/);
  assert.match(leadNudge, /不要以“不想等\/不空等”为由替空闲成员包办/);
  assert.ok(!leadNudge.includes('现在就去做'), '不能再催负责人「自己立刻去做」');

  const plain = nudgePrompt('plan_only', { isDeptLead: false });
  assert.match(plain, /现在就去做/);

  const managed = nudgePrompt('plan_only', { isDeptLead: true, managed: true });
  assert.ok(!managed.includes('@同事名字'), '受管轮次没有群 @ 语义，不能被误导');
});

// ---------------------------------------------------------------------------
// 4. 失败升级 / 审批恢复接力 @
// ---------------------------------------------------------------------------

await test('4. 升级 / 审批恢复：负责人回了 @B 就把 B 真正唤醒', async () => {
  for (const kind of ['escalation', 'approval']) {
    const { runner, room, lead, crew } = setup({ members: ['接手成员'] });
    const [b] = crew;
    const runs = [];
    runner.run = async (roomId, botId, prompt, opts) => {
      runs.push({ botId, prompt, groupTurn: opts?.groupTurn === true });
      return reply(room, lead, `@${b.name} 请接手`);
    };
    const rounds = [];
    runner.runRound = async (roomId, opts) => {
      rounds.push({ roomId, opts });
    };

    if (kind === 'escalation') {
      await runGroupEscalation(runner, room.id, lead.id, '上游恢复了，接着做', {});
    } else {
      await resumeApprovalInRunner(runner, {
        id: 'ap_1',
        roomId: room.id,
        botId: lead.id,
        tool: 'write',
        summary: '写文件',
      });
    }

    assert.equal(runs.length, 1);
    assert.equal(runs[0].groupTurn, true, '群聊里升级/恢复必须带 groupTurn');
    assert.equal(rounds.length, 1, `${kind}: 必须把 @ 接力派成新群轮`);
    assert.equal(rounds[0].opts.openerBotId, lead.id);
    assert.match(rounds[0].opts.openerText, new RegExp(`@${b.name}`));
    await runner.closeAllHeadless?.();
  }
});

// ---------------------------------------------------------------------------
// 5. 受管任务只写 task_plan 不静死
// ---------------------------------------------------------------------------

await test('5. 受管任务：只登记了 task_plan 也要排续推（不静死）', async () => {
  const { createTaskRun } = await import(src('tasks/task-run-factory.js'));
  const { createTaskSupervisor } = await import(src('tasks/task-supervisor.js'));
  const { taskRuns } = store;
  const chief = store.mainBot();
  const room = store.createGroup({ name: '计划续推组', botIds: [chief.id], leadBotId: chief.id });
  let seq = 0;
  async function makeRoot() {
    seq += 1;
    const id = 'tr_plan_' + seq;
    const built = createTaskRun({
      id,
      requestId: 'rq_plan_' + seq,
      requesterId: 'local',
      at: Date.now(),
      origin: { roomId: room.id },
      owner: { departmentId: room.id, leadBotId: chief.id },
      budget: { maxRuns: null },
      goal: { requirement: '先列计划再派活', verification: [{ id: 'c1', kind: 'expert', description: '负责人确认' }] },
      autonomous: true,
      autonomyReason: '测试',
    });
    assert.equal(built.ok, true, built.text ?? '');
    await taskRuns.acceptRequest({
      requesterId: 'local',
      requestId: 'rq_plan_' + seq,
      fingerprint: 'fp-plan-' + seq,
      build: () => built.taskRun,
      at: Date.now(),
    });
    return id;
  }

  const rootId = await makeRoot();
  let executions = 0;
  const logs = [];
  const sup = createTaskSupervisor({
    taskRuns,
    maxSteps: 3,
    execute: async () => {
      executions += 1;
      if (executions === 1) {
        // 负责人这一轮只写了计划（真实链路由 task_plan 落库）
        await taskRuns.mutate(rootId, {
          mutate: (cur) => ({ ...cur, plan: { steps: [{ task: '第一步' }], at: Date.now() } }),
        });
        return { ok: true, text: '计划如下…', ms: 1, messageId: '' };
      }
      return { ok: true, text: '已完成', ms: 1, messageId: '' };
    },
    executeMember: null,
    verify: async () => ({ passed: false, unmet: ['还没好'], needsReview: [], blocked: [] }),
    access: { stat: async () => ({ ok: false }), readText: async () => ({ ok: false }), resolveRef: () => null },
    clock: () => Date.now(),
    log: (...args) => logs.push(args.map((a) => String(a)).join(' ')),
    botNameOf: (id) => store.getBot(id)?.name ?? '',
  });
  sup.notify(rootId);
  // ★ 窗口必须长于调度器自己的让出节奏（BUSY_RETRY_MS = 15s）。
  //   会话/名额被占时，调度器按 15 秒排一次重派 —— 那是**合法**的排队，
  //   既不是静死也不该判失败；8 秒的窗口会在慢速 CI 上把排队误判成静死
  //   （2026-12-02 v2.1.1 的 CI 就是这么红的）。真静死依然会失败：
  //   既没第二次执行、也没有任何排期。
  //
  //   ★ 截止时间用**单调钟**量，不用 `Date.now()`：墙钟会被 NTP 校正 / 虚拟机
  //   休眠恢复整体回拨或前跳（实测这台机器上跳过 ±127 秒），一跳就会把等待
  //   窗口直接烧完 —— 那时失败的是环境，而不是“任务静死”这件事。
  const armedAt = Date.now();
  const monoAt = performance.now();
  const deadline = monoAt + 20_000;
  while (performance.now() < deadline && executions < 2) {
    await Promise.race([sup.idle(), sleep(80)]);
    await sleep(60);
  }
  const waitedMono = Math.round(performance.now() - monoAt);
  const waitedWall = Date.now() - armedAt;
  sup.dispose();
  if (executions < 2) {
    // 红的时候要能自证：状态、排期与调度日志全带上，省得下次只能靠猜。
    // ★ 拼成单行：CI 只印断言消息的第一行，多行诊断在 CI 上会丢干净（v2.1.1 发版那次就是）。
    const left = taskRuns.read(rootId)?.taskRun;
    const wait = left?.retryAt ? `retryAt=${left.retryAt}（相对现在 ${left.retryAt - Date.now()}ms）` : 'retryAt=null（没排任何续推）';
    assert.fail([
      `只写计划也必须续推（实际执行 ${executions} 次）`,
      `等了单调 ${waitedMono}ms / 墙钟 ${waitedWall}ms`,
      `state=${left?.state} ${wait}`,
      `next=${JSON.stringify(left?.nextAction ?? null)}`,
      `flags=${JSON.stringify(left?.flags ?? null)}`,
      `调度日志尾部=${logs.slice(-8).join(' | ') || '（无）'}`,
    ].join(' / '));
  }
});

// ---------------------------------------------------------------------------
// 6. dispatchToGroup 串行
// ---------------------------------------------------------------------------

await test('6. dispatchToGroup：同一房间并发派发只跑一轮，另一条排队后接力', async () => {
  const { room, lead } = setup();
  const runner = new PiRunner();
  runner.model = model;
  const rounds = [];
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  runner.runRound = async (roomId, opts) => {
    rounds.push(opts);
    if (rounds.length === 1) await gate;
  };
  const first = runner.dispatchToGroup({ roomId: room.id, text: '第一条', fromBotId: lead.id });
  const second = runner.dispatchToGroup({ roomId: room.id, text: '第二条', fromBotId: lead.id });
  const third = runner.dispatchToGroup({ roomId: room.id, text: '第三条', fromBotId: lead.id });
  await Promise.all([first, second, third]);
  assert.equal(rounds.length, 1, '第一条立即开跑，后两条必须排队');
  release();
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && rounds.length < 3) await sleep(20);
  assert.equal(rounds.length, 3, '前一轮结束要按顺序接力');
  assert.deepEqual(rounds.map((r) => r.openerText), ['第一条', '第二条', '第三条']);
  await sleep(50);
  assert.equal(runner.roundLocks.has(room.id), false, '跑完必须释放房间锁');
});

// ---------------------------------------------------------------------------
// 7. 并发竞态
// ---------------------------------------------------------------------------

await test('7a. 旧 epoch 的忙会话：不 steer 投喂，先 abort 再等释放', async () => {
  const { runner, room, lead } = setup({ members: [] });
  const steered = [];
  const aborted = [];
  const entry = {
    busy: true,
    groupRoundEpoch: -1,
    session: {
      busy: true,
      steer: async (text) => {
        steered.push(text);
      },
      followUp: async (text) => {
        steered.push(`followUp:${text}`);
      },
      abort: async () => {
        aborted.push(1);
        entry.busy = false;
        entry.session.busy = false;
      },
    },
  };
  runner.sessions.set(`${room.id}:${lead.id}`, entry);
  runner.isBusy = () => Boolean(entry.busy);
  runner.isRoomBusy = () => Boolean(entry.busy);
  const calls = [];
  runner.run = async (roomId, botId) => {
    calls.push(botId);
    return { ok: true, text: '按新要求重来', messageId: '', ms: 1 };
  };
  const opener = say(room, '新需求');
  await executeGroupRound(runner, room.id, {
    openerText: '新需求',
    openerBotId: null,
    openerMessageId: opener.id,
  });
  assert.equal(steered.length, 0, '旧轮会话绝不能被 steer 投喂');
  assert.equal(aborted.length, 1, '要先 abort 旧轮');
  assert.deepEqual(calls, [lead.id], 'abort 之后要按当前 epoch 正常开新的一轮');
});

await test('7b. 负责人已 @ 出成员：不再并发排它自己的续段', async () => {
  const { runner, room, lead, crew } = setup({ members: ['甲成员'] });
  const [a] = crew;
  const calls = [];
  runner.run = async (roomId, botId) => {
    calls.push(botId);
    if (botId === lead.id) {
      const nth = calls.filter((c) => c === lead.id).length;
      if (nth === 1) {
        return reply(room, lead, `@${a.name} 先做这一步`, { continuation: { reason: 'time' } });
      }
      return reply(room, lead, '都做完了，结论如下');
    }
    return reply(room, a, '做完了');
  };
  const opener = say(room, '把活分下去');
  await executeGroupRound(runner, room.id, {
    openerText: '把活分下去',
    openerBotId: null,
    openerMessageId: opener.id,
  });
  // 关键：负责人已 @ 出成员时，它自己的续段不能插在同一波里 ——
  //   否则会变成 「lead → lead(续段) → A」，成员被拖延、上下文互抢。
  const order = calls.map((id) => (id === lead.id ? 'lead' : 'A'));
  assert.deepEqual(order, ['lead', 'A', 'lead'], `实际顺序：${order.join(' → ')}`);
  assert.equal(calls.filter((id) => id === a.id).length, 1, '成员照常执行一次');
});

// ---------------------------------------------------------------------------
// 7c. 串行锁与用户插话队列联动
// ---------------------------------------------------------------------------

await test('7c. 持锁期间用户插话：旧接力被清空，用户轮与新接力按序执行且锁不丢', async () => {
  const { room, lead } = setup();
  const runner = new PiRunner();
  runner.model = model;
  const calls = [];
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  runner.runRound = async (roomId, opts) => {
    calls.push(opts.openerText);
    if (calls.length === 1) await gate;
  };
  const d1 = runner.dispatchToGroup({ roomId: room.id, text: '第一条', fromBotId: lead.id });
  const d2 = runner.dispatchToGroup({ roomId: room.id, text: '第二条', fromBotId: lead.id });
  await Promise.all([d1, d2]);
  assert.equal(calls.length, 1, '第一条在跑（持锁）');

  // 用户插话：清掉旧接力（第二条），并排进用户消息队列
  await runner.dispatchGroupRound(room.id, '用户插话', []);
  assert.equal(runner.pendingGroupDispatches.get(room.id), undefined, '旧接力必须被清空');
  const d3 = runner.dispatchToGroup({ roomId: room.id, text: '第三条', fromBotId: lead.id });
  await d3;

  release();
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && calls.length < 3) await sleep(20);
  assert.deepEqual(calls, ['第一条', '用户插话', '第三条'], `实际：${calls.join(' → ')}`);
  assert.ok(!calls.includes('第二条'), '被清掉的旧接力不能再幽灵派发');
  await sleep(50);
  assert.equal(runner.roundLocks.has(room.id), false, '全部跑完必须释放房间锁');
});

await test('7d. 首跑 Bot 尚无 session：Map 记的 epoch 也能判出旧轮', async () => {
  const { runner, room, lead } = setup({ members: [] });
  const key = `${room.id}:${lead.id}`;
  markGroupEpoch(runner, key, 1);
  assert.equal(isStaleGroupSession(runner, key, undefined, 1), false, '同一 epoch 不算旧轮');
  assert.equal(isStaleGroupSession(runner, key, undefined, 2), true, '无 session 也要按 Map 判');

  // 执行中才写入的 busy entry（没有 groupRoundEpoch 字段）
  const steered = [];
  const aborted = [];
  const entry = {
    busy: true,
    session: {
      busy: true,
      steer: async (text) => steered.push(text),
      followUp: async (text) => steered.push(text),
      abort: async () => {
        aborted.push(1);
        entry.busy = false;
        entry.session.busy = false;
      },
    },
  };
  runner.sessions.set(key, entry);
  runner.isBusy = () => Boolean(entry.busy);
  runner.isRoomBusy = () => Boolean(entry.busy);
  const ran = [];
  runner.run = async (roomId, botId) => {
    ran.push(botId);
    return { ok: true, text: '按新要求重来', messageId: '', ms: 1 };
  };
  const opener = say(room, '新需求');
  await executeGroupRound(runner, room.id, {
    openerText: '新需求',
    openerBotId: null,
    openerMessageId: opener.id,
  });
  assert.equal(steered.length, 0, '旧 epoch 绝不能 steer');
  assert.equal(aborted.length, 1, '要先 abort 旧轮');
  assert.deepEqual(ran, [lead.id], 'abort 后按当前 epoch 正常开一轮');
  clearGroupEpoch(runner, key, 1);
});

// ---------------------------------------------------------------------------
// 8. @ 提及格式容错 + 跨行摘要
// ---------------------------------------------------------------------------

await test('8a. mentions：@**名字** / @「名字」 / @`名字` / @π名字 都能命中', () => {
  const members = [
    { id: 'b1', name: '测试方案设计师' },
    { id: 'b2', name: '滴滴代打', emoji: 'π' },
  ];
  for (const text of [
    '@**测试方案设计师** 做矩阵',
    '@「测试方案设计师」做矩阵',
    '@`测试方案设计师` 做矩阵',
  ]) {
    const out = parseMentions(text, members);
    assert.deepEqual(out.found, ['b1'], text);
  }
  assert.deepEqual(parseMentions('@π滴滴代打 上', members).found, ['b2']);
  assert.deepEqual(parseMentions('测试方案设计师 没带@', members).found, [], '不带 @ 绝不触发');
});

await test('8b. task-mentions：跨行清单不被截成空壳', () => {
  const plan = planMentionDispatch({
    text: '@「测试方案设计师」\n1. 写出测试矩阵\n2. 覆盖异常路径\n\n@滴滴代打 去做窗口',
    members: [
      { id: 'b1', name: '测试方案设计师' },
      { id: 'b2', name: '滴滴代打' },
    ],
    leadBotId: 'lead',
  });
  const first = plan.targets.find((t) => t.botId === 'b1');
  assert.ok(first, '要派给测试方案设计师');
  assert.match(first.excerpt, /写出测试矩阵/);
  assert.match(first.excerpt, /覆盖异常路径/);
  assert.ok(!first.excerpt.includes('滴滴代打'), '遇到下一个 @ 就停');
});

// ---------------------------------------------------------------------------
// 9. maxRuns 截断提示
// ---------------------------------------------------------------------------

await test('9. maxRuns 触顶截断新 @ 成员：群里必须落「调度提示」', async () => {
  const { runner, room, lead, crew } = setup({ members: ['甲成员', '乙成员'], maxRuns: 1 });
  const [a, b] = crew;
  runner.run = async (roomId, botId) => {
    if (botId === lead.id) return reply(room, lead, `@${a.name} 做第一步\n@${b.name} 做第二步`);
    return reply(room, botId === a.id ? a : b, '做完了');
  };
  const opener = say(room, '分下去');
  await executeGroupRound(runner, room.id, {
    openerText: '分下去',
    openerBotId: null,
    openerMessageId: opener.id,
  });
  const notices = systemTexts(room.id).filter((t) => t.includes('调度提示') || t.includes('被 @ 出来的活'));
  assert.ok(notices.length > 0, '截断必须留痕：' + systemTexts(room.id).join(' | '));
  assert.ok(
    systemTexts(room.id).some((t) => t.includes('被 @ 出来的活没轮到派发') || t.includes('还没完全收尾')),
    '要区分「还有人没轮到派发」与「续段未收尾」',
  );
});

// ---------------------------------------------------------------------------

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`\n派活可靠性：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
