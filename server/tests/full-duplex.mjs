/**
 * 全双工边干边聊核心链路单测（Mock 模型与工具替身，不连网）：
 *   node tests/full-duplex.mjs
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-full-duplex-'));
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
  ORBIS_FULL_DUPLEX: '1',
});
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
globalThis.fetch = () => { throw new Error('test forbids network'); };

const { store } = await import('../src/store.js');
const { bus } = await import('../src/bus.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { applyPendingReseat, executeTurn } = await import('../src/runner/turn-executor.js');
const { createSessionBuilder } = await import('../src/session-factory.js');
const { buildCommonTools } = await import('../src/tools.js');
const { mergeBorrowedAttachments } = await import('../src/runner/sent-attachments.js');
const { openRequest, createRequestLifecycle } = await import('../src/coordination/task-request-gate.js');
const { createRequestReceipts } = await import('../src/tasks/task-request-receipts.js');

const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };
const receipts = createRequestReceipts({ dir: path.join(process.env.ORBIS_HOME, 'task-requests') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const drain = () => new Promise((r) => setImmediate(r));

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function makeRunner() {
  const runner = new PiRunner();
  runner.model = model;
  runner.modelRuntime = { completeSimple: () => assert.fail('test forbids completeSimple') };
  runner.memoryAutoDisabled = true;
  runner.fullDuplexEnabled = true;
  return runner;
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || err?.message || String(err) });
  }
}

await test('FD-1 私聊阻塞工具运行期间：side_reply 秒回且不打断 Work，不污染主会话文件，收尾回传 sideContext', async () => {
  const bot = store.createBot({ name: '工匠A', persona: '认真' });
  const dm = store.ensureDm(bot.id);
  const workSessionFile = path.join(root, 'sessions', 'work-a.jsonl');
  store.setSessionFile(dm.id, bot.id, workSessionFile);

  const runner = makeRunner();
  const terminals = [];
  runner.setRequestLifecycle(createRequestLifecycle({
    receipts,
    taskRuns: store.taskRuns,
    onTerminal: (scope, out) => terminals.push({ scope, out }),
  }));

  const workGate = deferred();
  const workStarted = deferred();
  const workPrompts = [];
  const talkPrompts = [];
  let talkDisposed = 0;

  let workListener;
  const workSession = {
    model,
    sessionFile: workSessionFile,
    subscribe(fn) { workListener = fn; return () => {}; },
    dispose() {},
    async abort() { workGate.resolve(); },
    async prompt(text) {
      workPrompts.push(text);
      workListener({
        type: 'tool_execution_start',
        toolName: 'bash',
        args: { command: 'npm run build-slow' },
      });
      workStarted.resolve();
      await workGate.promise;
      workListener({
        type: 'tool_execution_end',
        toolName: 'bash',
        isError: false,
        durationMs: 120,
      });
      workListener({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: '长脚本执行完毕' }] },
      });
    },
  };

  runner.__buildSession = async (_roomId, _botId, opts = {}) => {
    if (opts.talkLane) {
      let talkListener;
      return {
        bot,
        configurationCurrent: () => true,
        session: {
          model,
          subscribe(fn) { talkListener = fn; return () => {}; },
          dispose() { talkDisposed++; },
          async abort() {},
          async prompt(text) {
            talkPrompts.push(text);
            talkListener({
              type: 'message_update',
              assistantMessageEvent: { type: 'text_delta', delta: '正在跑构建脚本' },
            });
            talkListener({
              type: 'message_end',
              message: { role: 'assistant', content: [{ type: 'text', text: '正在跑构建脚本，目前在 npm run build-slow。' }] },
            });
          },
        },
      };
    }
    return { bot, configurationCurrent: () => true, session: workSession };
  };

  const typingEvents = [];
  const onTyping = (ev) => {
    if (ev.t === 'typing' && ev.roomId === dm.id) typingEvents.push(ev);
  };
  bus.on('event', onTyping);

  const o1 = openRequest({ receipts, requesterId: 'dev_1', requestId: 'req_work_001', roomId: dm.id, text: '帮我跑个慢构建' });
  await runner.send(dm.id, '帮我跑个慢构建', { request: { scope: o1.scope } });
  await workStarted.promise;

  // Work 正在阻塞运行，发送问进度消息（带 requestId）
  const o2 = openRequest({ receipts, requesterId: 'dev_1', requestId: 'req_side_002', roomId: dm.id, text: '现在什么进度了？' });
  const r2 = await runner.send(dm.id, '现在什么进度了？', { request: { scope: o2.scope } });
  assert.equal(r2.duplex, 'side_reply');

  // 等 Talk 回复落地，同时确认 Work 还在跑
  for (let i = 0; i < 40; i++) {
    if (terminals.some((t) => t.scope.requestId === 'req_side_002')) break;
    await sleep(20);
  }
  bus.off('event', onTyping);

  assert.equal(runner.isBusy(dm.id, bot.id), true, 'Talk 回复完时 Work 仍在继续执行');
  assert.equal(talkPrompts.length, 1);
  assert.match(talkPrompts[0], /npm run build-slow/, 'Talk 必须看到后台正在执行的实时步骤快照');
  assert.equal(talkDisposed, 1, 'Talk 会话结束必须立即释放内存实例');
  assert.equal(store.sessionFileFor(dm.id, bot.id), workSessionFile, '主会话文件路径绝不能被 Talk 覆盖');

  const sideTerm = terminals.find((t) => t.scope.requestId === 'req_side_002');
  assert.equal(sideTerm?.out?.receipt?.stage, 'answered', 'side_reply 必须正确关闭请求回执');
  assert.ok(typingEvents.some((e) => e.lane === 'talk' && e.active === false));

  // 放行 Work 结束
  workGate.resolve();
  for (let i = 0; i < 40 && runner.isBusy(dm.id, bot.id); i++) await sleep(20);
  assert.equal(runner.isBusy(dm.id, bot.id), false);

  // 开启下一轮普通对话：应注入此前 Talk 问答备忘（防遗忘）
  await runner.send(dm.id, '继续下一步');
  for (let i = 0; i < 40 && workPrompts.length < 2; i++) await sleep(20);
  for (let i = 0; i < 40 && runner.isBusy(dm.id, bot.id); i++) await sleep(20);
  assert.match(workPrompts[1], /此前后台干活期间的旁路沟通备忘/, '下一轮 Work 必须消费旁路备忘');
  assert.match(workPrompts[1], /现在什么进度了/, '备忘应包含刚刚问过的内容');
});

// 给混合请求一个有正文的真实终态，避免只检查到空占位或错误气泡。
function answerMixed(runner, bot) {
  runner.__buildSession = async (_room, _bot, opts) => {
    assert.equal(opts.talkLane, true);
    let listener;
    return { bot, session: {
      model,
      subscribe(fn) { listener = fn; return () => {}; },
      dispose() {},
      async prompt() {
        listener({ type: 'message_end', message: { role: 'assistant',
          content: [{ type: 'text', text: '正在核对。' }] } });
      },
    } };
  };
}

await test('FD-0 非受管态下带 requestId 忙时 amend 不再死进 requestQueues，而是立即 steer 且不重排气泡', async () => {
  const bot = store.createBot({ name: '工匠B', persona: '认真' });
  const dm = store.ensureDm(bot.id);
  const runner = makeRunner();
  const terminals = [];
  runner.setRequestLifecycle(createRequestLifecycle({
    receipts,
    taskRuns: store.taskRuns,
    onTerminal: (scope, out) => terminals.push({ scope, out }),
  }));

  const steered = [];
  const workMsg = store.appendMessage({
    roomId: dm.id,
    authorType: 'bot',
    authorId: bot.id,
    authorName: bot.name,
    text: '正在排查…',
    status: 'streaming',
  });
  runner.sessions.set(`${dm.id}:${bot.id}`, {
    busy: true,
    bot,
    liveMsgId: workMsg.id,
    turnAmends: [],
    session: {
      model,
      steer: async (t) => { steered.push(t); return 'steered'; },
      followUp: async (t) => { steered.push(t); return 'queued'; },
    },
  });

  const o = openRequest({ receipts, requesterId: 'dev_1', requestId: 'req_amend_003', roomId: dm.id, text: '顺便加一行日志' });
  const res = await runner.send(dm.id, '顺便加一行日志', { request: { scope: o.scope } });

  assert.equal(res.steered, 'steer');
  assert.equal(res.duplex, 'amend');
  assert.equal(runner.requestQueues.get(dm.id), undefined, '非受管态忙时不应死进 requestQueues');
  assert.equal(steered.length, 1);
  assert.match(steered[0], /顺便加一行日志/);

  // 验证没有挪动旧 workMsg 位置（workMsg 仍在 userMessage 前面）
  const ids = store.listMessages(dm.id).map((m) => m.id);
  assert.ok(ids.indexOf(workMsg.id) < ids.indexOf(res.userMessage.id), '不应调用 moveMessageAfter 乱挪旧气泡');
  assert.equal(terminals.find((t) => t.scope.requestId === 'req_amend_003')?.out?.receipt?.stage, 'answered');

  answerMixed(runner, bot);
  const mixed = '做到哪一步了？先把现有结果发给我';
  const next = openRequest({ receipts, requesterId: 'dev_1', requestId: 'req_amend_mixed', roomId: dm.id, text: mixed });
  const sent = await runner.send(dm.id, mixed, { request: { scope: next.scope } });
  assert.equal(sent.duplex, 'amend');
  assert.equal(steered.length, 2);
  assert.ok(steered[1].includes(mixed), '后台应完整收到进度问题和后面的要求');
  await Promise.all([...runner.talkInflight.values()].map((t) => t.promise));
  assert.equal(terminals.find((t) => t.scope.requestId === 'req_amend_mixed')?.out?.receipt?.kind, 'answer');
  assert.equal(terminals.find((t) => t.scope.requestId === 'req_amend_mixed')?.out?.receipt?.stage, 'answered');
});

await test('★ P0-2 情形 A：空占位被插话后要挪到 userMessage 之后（不能排在提问上面）', async () => {
  const bot = store.createBot({ name: '工匠A2', persona: '认真' });
  const dm = store.ensureDm(bot.id);
  const runner = makeRunner();

  // 空占位：还在思考/跑工具，一个字都没写出来
  const placeholder = store.appendMessage({
    roomId: dm.id,
    authorType: 'bot',
    authorId: bot.id,
    authorName: bot.name,
    text: '',
    status: 'streaming',
  });
  runner.sessions.set(`${dm.id}:${bot.id}`, {
    busy: true,
    bot,
    liveMsgId: placeholder.id,
    turnAmends: [],
    session: {
      model,
      steer: async () => 'steered',
      followUp: async () => 'queued',
    },
  });

  const res = await runner.send(dm.id, '周末适合去哪里', {});
  assert.ok(res.userMessage, '应当落一条 user 消息');
  const ids = store.listMessages(dm.id).map((m) => m.id);
  assert.ok(
    ids.indexOf(res.userMessage.id) < ids.indexOf(placeholder.id),
    '空占位必须被挪到插话之后（否则回复排在提问上面）',
  );
});

await test('★ P0-2 情形 B：已写出正文时封口旧气泡，并在插话之后另起一条', async () => {
  const bot = store.createBot({ name: '工匠A3', persona: '认真' });
  const dm = store.ensureDm(bot.id);
  const runner = makeRunner();

  const live = store.appendMessage({
    roomId: dm.id,
    authorType: 'bot',
    authorId: bot.id,
    authorName: bot.name,
    text: '我先看一下这个报错……',
    status: 'streaming',
  });
  const entry = {
    busy: true,
    bot,
    liveMsgId: live.id,
    turnAmends: [],
    session: { model, steer: async () => 'steered', followUp: async () => 'queued' },
  };
  runner.sessions.set(`${dm.id}:${bot.id}`, entry);

  const res = await runner.send(dm.id, '先别管那个了，周末去哪儿', {});
  // 已写半截：不能挪（FD-0），但要给这一轮打上“换条”标记
  assert.equal(entry.pendingReseat?.afterId, res.userMessage.id, '应当挂上换条标记');
  const ids = store.listMessages(dm.id).map((m) => m.id);
  assert.ok(ids.indexOf(live.id) < ids.indexOf(res.userMessage.id), '旧气泡不挪（用户读过的文字不能消失）');

  // 模拟 turn-executor 在下次输出前的换条
  // 旧气泡里还有一个「跑了一半」的工具步骤：封口时必须收敛成 error，
  // 否则历史消息重开会一直显示「正在干活…」（Mac 实机 UX-1）
  const liveSteps = [{ tool: 'bash', detail: 'sleep 999', status: 'running', startedAt: Date.now() - 40 }];
  const next = applyPendingReseat({
    store,
    roomId: dm.id,
    entry,
    botMsgId: live.id,
    render: () => '我先看一下这个报错……',
    bot,
    steps: liveSteps,
  });
  assert.ok(next, '应当新建一条继续写');
  const sealedSteps = store.getMessage(dm.id, live.id).steps ?? [];
  assert.equal(sealedSteps.length, 1, '步骤要跟着封口写进旧气泡');
  assert.equal(sealedSteps[0].status, 'error', '★ 封口时残留的 running 步骤必须收敛');
  assert.ok(sealedSteps[0].error, '要写清为什么没结果');
  assert.equal(typeof sealedSteps[0].durationMs, 'number');
  assert.equal(store.getMessage(dm.id, live.id).status, 'done', '旧气泡要封口定稿');
  assert.equal(store.getMessage(dm.id, live.id).text, '我先看一下这个报错……', '旧气泡内容保留');
  assert.equal(next.text, '', '新气泡从空开始（不能重复上一段）');
  const after = store.listMessages(dm.id).map((m) => m.id);
  assert.ok(
    after.indexOf(res.userMessage.id) < after.indexOf(next.id),
    '新回复必须排在插话之后（永远在最底部）',
  );
});

await test('FD-2 群聊成员忙碌时问进度：只唤醒负责人走 Talk 秒答，在跑成员与 roundQueue 零中断', async () => {
  const lead = store.createBot({ name: '主管C', persona: '统筹' });
  const member = store.createBot({ name: '执行C', persona: '写代码' });
  const group = store.createGroup({ name: '全双工研发组', botIds: [lead.id, member.id], leadBotId: lead.id });
  const runner = makeRunner();

  let memberAborted = 0;
  const memberCtrl = new AbortController();
  runner.sessions.set(`${group.id}:${member.id}`, {
    busy: true,
    bot: member,
    startedAt: Date.now() - 3000,
    goalText: '跑单测',
    liveMsgId: 'm_member_live',
    liveSteps: [{ tool: 'bash', status: 'running', detail: 'node tests/unit.mjs' }],
    turnController: memberCtrl,
    session: { abort: async () => { memberAborted++; } },
  });
  runner.roundLocks.add(group.id);
  runner.roundQueue.set(group.id, { text: '排队后续', files: [] });

  let talkBuiltFor = null;
  runner.__buildSession = async (_rid, bid, opts = {}) => {
    assert.equal(opts.talkLane, true);
    talkBuiltFor = bid;
    let listener;
    return {
      bot: lead,
      session: {
        model,
        subscribe(fn) { listener = fn; return () => {}; },
        dispose() {},
        async abort() {},
        async prompt(text) {
          assert.match(text, /node tests\/unit\.mjs/);
          listener({
            type: 'message_end',
            message: { role: 'assistant', content: [{ type: 'text', text: '执行C正在跑 node tests/unit.mjs。' }] },
          });
        },
      },
    };
  };

  const out = await runner.send(group.id, '大家目前进度如何？');
  assert.equal(out.duplex, 'side_reply');
  await sleep(60);

  assert.equal(talkBuiltFor, lead.id, '应仅唤醒部门负责人');
  assert.equal(memberAborted, 0, '绝不能打断在跑成员');
  assert.equal(memberCtrl.signal.aborted, false);
  assert.equal(runner.roundQueue.has(group.id), true, '原队列应保留');
  assert.ok(store.listMessages(group.id).some((m) => m.authorId === lead.id && m.text.includes('正在跑')));
  runner.roundLocks.delete(group.id);
  runner.roundQueue.delete(group.id);
});

await test('FD-2 非主控跨部门 dispatch_bot：后台完成后仍然直投来源房间', async () => {
  // 普通成员/部门负责人跨部门派活：维持原行为 —— 完成后把交付物投回**来源房间**。
  const lead = store.createBot({ name: '负责人D', role: 'lead', persona: '协调' });
  const worker = store.createBot({ name: '助理D', persona: '写文档' });
  const group = store.createGroup({ name: 'D 部门', botIds: [lead.id], leadBotId: lead.id });
  const runner = makeRunner();
  const workerGate = deferred();
  runner.runBotOnce = async () => {
    await workerGate.promise;
    return { ok: true, text: 'worker async delivered!', ms: 12 };
  };

  const dispatchTool = buildCommonTools({
    runner,
    roomId: group.id,
    botId: lead.id,
    isMain: false,
  }).find((t) => t.name === 'dispatch_bot');
  assert.ok(dispatchTool, '必须注册 dispatch_bot 工具');

  const toolRes = await dispatchTool.execute('call_dsp', { botId: worker.id, task: '整理一份总结' });
  assert.equal(toolRes.details.status, 'dispatched', 'dispatch_bot 必须立即返回不阻塞');
  assert.ok(toolRes.details.dispatchId);
  assert.equal(
    store.listMessages(group.id).some((m) => m.text.includes('worker async delivered!')),
    false,
    '成员尚未跑完前不应提前交付',
  );

  workerGate.resolve();
  for (let i = 0; i < 40; i++) {
    if (store.listMessages(group.id).some((m) => m.text.includes('worker async delivered!'))) break;
    await drain();
    await sleep(10);
  }
  assert.ok(
    store.listMessages(group.id).some((m) => m.authorId === worker.id && m.text.includes('worker async delivered!')),
    '异步完成后应通过 mirrorDelegatedResult 把结果送回来源房间',
  );
});

await test('★ FD-2c 主控私聊 dispatch_bot：进统一汇总批次，不直接插 delegated 气泡', async () => {
  // 真机现场：主控同一轮里派了部门和两个人，结果冒出三条约会式的"消息来自 XX"，
  // 用户看到的是"说好一起汇总，结果一条条往外冒"。现在单人派活也并入同一批次。
  const chief = store.mainBot();
  const worker = store.createBot({ name: '助理E', persona: '写文档' });
  const dmChief = store.ensureDm(chief.id);
  const runner = makeRunner();
  let drained = 0;
  runner.drainChiefSummaries = () => { drained += 1; return Promise.resolve(); };
  runner.runBotOnce = async () => ({ ok: true, text: 'worker summarized!', ms: 12 });

  const dispatchTool = buildCommonTools({
    runner,
    roomId: dmChief.id,
    botId: chief.id,
    isMain: true,
  }).find((t) => t.name === 'dispatch_bot');
  assert.ok(dispatchTool, '必须注册 dispatch_bot 工具');

  const toolRes = await dispatchTool.execute('call_dsp', { botId: worker.id, task: '整理一份总结' });
  assert.equal(toolRes.details.status, 'dispatched');
  assert.ok(toolRes.details.summaryBatchId, '应当登记进主控统一汇总批次');
  assert.match(toolRes.content[0].text, /统一汇总/);

  await drain();
  await sleep(30);
  const delegated = store.listMessages(dmChief.id).filter((m) => m.kind === 'delegated');
  assert.equal(delegated.length, 0, '进了汇总批次就不该再直投 delegated 气泡');
  assert.equal(drained, 1, '后端完成后要叫醒汇总发送器');

  // 批次里那个目标应当是 bot 类型且已收口
  const batch = store.chiefSummary(toolRes.details.summaryBatchId);
  assert.ok(batch, '批次应当存在');
  const target = (batch.targets ?? []).find((t) => t.kind === 'bot');
  assert.ok(target, '批次里要有一个 kind=bot 的目标');
  assert.equal(target.departmentName, worker.name, '单人目标的显示名就是成员名');
  assert.equal(target.departmentId, store.ensureDm(worker.id).id, '指向它的私聊房间（点 refs 可直达原稿）');
  assert.equal(target.status, 'done');
  assert.match(target.leadSummary, /worker summarized!/);
});

await test('★ FD-2d 主控同步 message_bot：不重复插 delegated 气泡，附件并入本轮回复', async () => {
  const chief = store.mainBot();
  const worker = store.createBot({ name: '助理F', persona: '写文档' });
  const dmChief = store.ensureDm(chief.id);
  const runner = makeRunner();
  // 造一个"当前这一轮的 session entry"：附件挂载点就在它上面
  const entry = { bot: chief, borrowedAttachments: [] };
  runner.sessions.set(`${dmChief.id}:${chief.id}`, entry);
  runner.runBotOnce = async ({ meta }) => {
    // 子 Bot 在自己的私聊里发了一张图（收尾产物扫描会把它算成交付物）
    store.appendMessage({
      roomId: store.ensureDm(worker.id).id,
      authorType: 'bot',
      authorId: worker.id,
      authorName: worker.name,
      text: '',
      status: 'done',
      meta,
      attachments: [{
        id: 'att_fd2c', name: 'report.png', kind: 'image', size: 12, mime: 'image/png',
      }],
    });
    return { ok: true, text: '文档写好了', ms: 9 };
  };

  const msgTool = buildCommonTools({
    runner,
    roomId: dmChief.id,
    botId: chief.id,
    isMain: true,
  }).find((t) => t.name === 'message_bot');
  assert.ok(msgTool, '必须注册 message_bot 工具');

  const res = await msgTool.execute('call_msg', { botId: worker.id, task: '写一份文档' });
  assert.notEqual(res.isError, true, JSON.stringify(res.content));
  assert.equal(res.details.mergedIntoReply, true, '主控私聊里同步派活：结论并进本轮回复');
  assert.equal(store.listMessages(dmChief.id).filter((m) => m.kind === 'delegated').length, 0,
    '不该再额外插一条"消息来自 XX"的原文气泡');
  // ★ 挂载点是 borrowedAttachments，不是 sentMetas：
  //   sentMetas 的语义是「已经手动发过、收尾别再挂气泡」，混进去反而会把图弄丢。
  assert.equal(entry.borrowedAttachments.length, 1, '子 Bot 的附件要借给主控本轮回复');
  assert.equal(entry.sentMetas ?? 0, 0, '不许再塞进 sentMetas（那是“已手动发过”的集合）');

  // 合并规则（去重键：非空 sha256 或非空 id，任一命中就跳过）
  const merged = mergeBorrowedAttachments(
    [{ id: 'att_ws', sha256: 'sha_ws' }],
    [
      { id: 'att_other', sha256: 'sha_ws' }, // 同内容不同 id：收尾扫描已挂过
      { id: 'att_ws', sha256: 'sha_x' },     // 同 id 不同内容：同一个附件
      { id: 'att_outside', sha256: 'sha_new' }, // 工作区外的产物：要挂上
      { name: 'no-identity.png' },           // 连 id/sha 都没有：引用不到，丢掉
    ],
  );
  assert.deepEqual(merged.map((a) => a.id), ['att_ws', 'att_outside']);
});


await test('★ FD-2d2 借来的附件真的挂上主控回复气泡；与工作区扫描同 sha256 只挂一份', async () => {
  const chief = store.mainBot();
  const dm = store.ensureDm(chief.id);
  const runner = makeRunner();
  // 这组用例的 env 把自动附图关了；这一条要验证它与 borrow 的交集
  runner.config.autoAttachImages = true;
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7]);
  const sha = createHash('sha256').update(bytes).digest('hex');
  let listener = null;
  runner.__buildSession = async () => ({
    bot: chief,
    configurationCurrent: () => true,
    session: {
      model,
      subscribe(fn) { listener = fn; return () => {}; },
      dispose() {},
      async abort() {},
      async prompt() {
        // 子 Bot 把图写在共享工作区 → 收尾扫描会看到同一份内容
        fs.writeFileSync(path.join(runner.config.workspace, 'poster.png'), bytes);
        listener({
          type: 'message_end',
          message: { role: 'assistant', content: [{ type: 'text', text: '图放好了' }] },
        });
      },
    },
  });

  const out = await runner.run(dm.id, chief.id, '把附件带上', {
    borrowedAttachments: [
      { id: 'att_child_poster', name: 'poster.png', mime: 'image/png', size: bytes.length, sha256: sha },
    ],
  });
  assert.equal(out.ok, true, out.error);

  const bubble = store.listMessages(dm.id, { limit: 50 })
    .filter((m) => m.authorId === chief.id && Array.isArray(m.attachments) && m.attachments.length)
    .pop();
  assert.ok(bubble, '回复气泡必须带上附件');
  assert.equal(bubble.attachments.length, 1, '同 sha256 的附件只能挂一份');
  assert.notEqual(bubble.attachments[0].id, 'att_child_poster',
    '留下的应该是工作区扫描那份（借来的那份被去重了）');
  assert.equal(bubble.attachments[0].name, 'poster.png');
});

await test('FD-2b 派活第 1 次非排队失败就退出：回执次数必须写 1，不能写死 3', async () => {
  // 现场：`executeDelegatedRun` 里超时/终止在第一轮就 break，但上报时硬编码 `attempts: 3`，
  // 于是用户看到自相矛盾的「（试了 3 次，不是排队问题，重试没用）」—— 它其实只跑了一次。
  const chief = store.mainBot();
  const worker = store.createBot({ name: '助理F' });
  const dmChief = store.ensureDm(chief.id);
  const runner = makeRunner();
  let ran = 0;
  runner.runBotOnce = async () => {
    ran += 1;
    // 非排队错误：planDispatchRetry 会立刻说「不是排队问题，重试没用」
    return { ok: false, error: '被用户终止', ms: 5 };
  };
  const escalated = [];
  runner.escalate = async (args) => {
    escalated.push(args);
    return { hostId: chief.id, roomId: dmChief.id };
  };

  const tool = buildCommonTools({
    runner, roomId: dmChief.id, botId: chief.id, isMain: true,
  }).find((t) => t.name === 'message_bot');
  assert.ok(tool, '必须注册 message_bot 工具');

  const res = await tool.execute('call_mb', { botId: worker.id, task: '整理一份总结' });
  assert.equal(ran, 1, '非排队错误只该跑 1 次');
  assert.equal(escalated.length, 1, '失败要上报一次');
  assert.equal(escalated[0].attempts, 1, '上报的次数必须是实际次数 1，不能写死 3');
  const text = String(res?.content?.[0]?.text ?? '');
  assert.match(text, /试了 1 次/, `工具回执要如实写次数：${text}`);
  assert.ok(!/3 次/.test(text), `不能出现写死的「3 次」：${text}`);
});

await test('FD-4 群聊忙时问负责人进度（负责人没在跑）：走旁路问答，不把问题塞给在跑的成员', async () => {
  const lead = store.createBot({ name: '主管E', persona: '统筹' });
  const a = store.createBot({ name: '执行E1', persona: '写代码' });
  const group = store.createGroup({ name: '问进度组', botIds: [lead.id, a.id], leadBotId: lead.id });
  const runner = makeRunner();

  const steered = [];
  runner.sessions.set(`${group.id}:${a.id}`, {
    busy: true,
    bot: a,
    startedAt: Date.now() - 1500,
    goalText: '跑测试',
    liveMsgId: 'm_a',
    session: {
      model,
      steer: async (t) => { steered.push(t); return 'steered'; },
    },
  });
  runner.roundLocks.add(group.id);

  let talkBuiltFor = null;
  runner.__buildSession = async (_rid, bid, opts = {}) => {
    assert.equal(opts.talkLane, true);
    talkBuiltFor = bid;
    let listener;
    return {
      bot: lead,
      session: {
        model,
        subscribe(fn) { listener = fn; return () => {}; },
        dispose() {},
        async abort() {},
        async prompt() {
          listener({
            type: 'message_end',
            message: { role: 'assistant', content: [{ type: 'text', text: '整体 60%，执行E1 还在跑测试。' }] },
          });
        },
      },
    };
  };

  const out = await runner.send(group.id, '现在整体进度到多少了');
  assert.equal(out.duplex, 'side_reply', '该由负责人旁路回答，而不是把问题塞给成员');
  await sleep(60);
  assert.equal(talkBuiltFor, lead.id);
  assert.deepEqual(steered, [], '在跑的成员一个字都不该收到');

  runner.roundLocks.delete(group.id);
});

await test('FD-3 群聊忙时补一句要求（amend）：只 steer 负责人，不把话强压给在跑的成员', async () => {
  const lead = store.createBot({ name: '主管D', persona: '统筹' });
  const a = store.createBot({ name: '执行D1', persona: '写代码' });
  const b = store.createBot({ name: '执行D2', persona: '做调研' });
  const group = store.createGroup({ name: '补充要求组', botIds: [lead.id, a.id, b.id], leadBotId: lead.id });
  const runner = makeRunner();

  const steered = { [a.id]: [], [b.id]: [], [lead.id]: [] };
  const aborted = [];
  for (const bot of [a, b, lead]) {
    runner.sessions.set(`${group.id}:${bot.id}`, {
      busy: true,
      bot,
      startedAt: Date.now() - 2000,
      goalText: '按原方案推进',
      liveMsgId: `m_${bot.id}`,
      turnAmends: [],
      session: {
        model,
        steer: async (t) => { steered[bot.id].push(t); return 'steered'; },
        abort: async () => { aborted.push(bot.id); },
      },
    });
  }
  runner.roundLocks.add(group.id);
  runner.roundQueue.set(group.id, { text: '排队后续', files: [] });

  const out = await runner.send(group.id, '把范围收窄到 A 股，只看最近一个月');
  assert.equal(out.duplex, 'amend', '应是补充要求而不是打断重来');
  assert.equal(out.steered, 'amend');

  answerMixed(runner, lead);
  const mixed = '到哪步了？直接按默认值继续';
  const next = await runner.send(group.id, mixed);
  assert.equal(next.steered, 'amend');
  assert.equal(steered[lead.id].length, 2);
  assert.ok(steered[lead.id][1].includes(mixed), '负责人应收到进度问题和继续执行的要求');
  assert.deepEqual(aborted, [], '任何人都不能被 abort');
  assert.match(steered[lead.id][0], /收窄到 A 股/, '负责人应收到补充要求');
  assert.equal(steered[a.id].length, 0, '在跑的成员不该被强塞（用户没 @ 他）');
  assert.equal(steered[b.id].length, 0, '在跑的成员不该被强塞（用户没 @ 他）');
  assert.equal(runner.roundQueue.get(group.id).text, '排队后续', '原队列不能被换成新文本');
  assert.equal(runner.sessions.get(`${group.id}:${a.id}`).busy, true, '在跑成员的会话要保留');

  const last = store.listMessages(group.id).findLast((m) => m.authorType === 'user');
  assert.equal(last.meta?.duplex, 'amend');
  // 「到哪步了？」这一问由旁路另外答，要求照样进负责人那一轮
  await Promise.all([...runner.talkInflight.values()].map((t) => t.promise));
  const reply = store.listMessages(group.id).at(-1);
  assert.equal(reply.meta?.duplex, 'side_reply');
  assert.equal(reply.status, 'done');
  assert.equal(reply.text, '正在核对。');

  runner.roundLocks.delete(group.id);
  runner.roundQueue.delete(group.id);
});

await test('FD-1 session-factory 旁路 talkLane 强制纯内存与只读工具裁剪，不写 sessionFile', async () => {
  const bot = store.createBot({ name: '只读检验员', role: 'main' });
  const dm = store.ensureDm(bot.id);
  const runner = makeRunner();

  let inMemoryCalls = 0;
  let diskCalls = 0;
  let capturedOptions = null;
  const builder = createSessionBuilder({
    runner,
    health: null,
    resolveModel: () => null,
    modelLabel: () => '',
    sessionApi: {
      getAgentDir: () => process.env.PI_CODING_AGENT_DIR,
      SessionManager: {
        inMemory: () => { inMemoryCalls++; return {}; },
        create: () => { diskCalls++; return {}; },
        open: () => { diskCalls++; return {}; },
      },
      DefaultResourceLoader: class {
        constructor(options) { this.options = options; this.handlers = new Map(); }
        async reload() {
          const pi = { on: (n, fn) => this.handlers.set(n, fn), registerMcpServer() {}, unregisterMcpServer() {} };
          for (const ext of this.options.extensionFactories) (ext.factory ?? ext)(pi);
        }
      },
      async createAgentSession(options) {
        capturedOptions = options;
        return {
          session: {
            model,
            sessionFile: path.join(root, 'should-not-save.jsonl'),
            settingsManager: { applyOverrides() {} },
            subscribe() { return () => {}; },
            dispose() {},
          },
        };
      },
    },
  });

  await builder(dm.id, bot.id, { talkLane: true });
  assert.equal(inMemoryCalls, 1, 'Talk 必须走 SessionManager.inMemory');
  assert.equal(diskCalls, 0, 'Talk 绝不能打开/新建磁盘会话');
  assert.equal(capturedOptions.customTools.length, 0, 'Talk 不挂载写/派活自定义工具');
  for (const t of ['bash', 'write', 'edit', 'run_background', 'dispatch_bot']) {
    assert.equal(capturedOptions.tools.includes(t), false, `Talk 禁止出现 ${t}`);
  }
  assert.equal(capturedOptions.resourceLoader.options.noExtensions, true);
  assert.equal(capturedOptions.resourceLoader.options.noMcp, true);
  assert.equal(store.sessionFileFor(dm.id, bot.id), null, 'Talk 不写 store sessionFile');
});


await test('★ D1：换条落在消息边界 —— 旧气泡只留旧正文、新气泡完整保留首段且不重复', async () => {
  const bot = store.createBot({ name: '工匠D1', persona: 'x' });
  const dm = store.ensureDm(bot.id);
  const runner = makeRunner();

  const listeners = [];
  let releaseOld;
  const oldDone = new Promise((r) => { releaseOld = r; });
  let openGate;
  const gate = new Promise((r) => { openGate = r; });

  const session = {
    model,
    subscribe: (fn) => { listeners.push(fn); return () => {}; },
    abort: async () => {},
    prompt: async () => {
      const emit = (ev) => { for (const fn of listeners) fn(ev); };
      // 旧轮：吐出一段正文并收尾
      emit({ type: 'message_start', message: { role: 'assistant' } });
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '旧正文' } });
      emit({ type: 'message_end', message: { role: 'assistant', usage: {}, content: [{ type: 'text', text: '旧正文' }] } });
      releaseOld();
      await gate; // 等测试把插话塞进来
      // 插话之后的新轮
      emit({ type: 'message_start', message: { role: 'assistant' } });
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '新回复' } });
      emit({ type: 'message_end', message: { role: 'assistant', usage: {}, content: [{ type: 'text', text: '新回复' }] } });
    },
  };
  const entry = {
    bot, busy: false, session, liveMsgId: null, turnAmends: [], pendingReseat: null,
  };
  runner.sessions.set(`${dm.id}:${bot.id}`, entry);
  // 装配点打桩：这一轮就用我们造的 entry（不测 ensureSession 本身）
  runner.ensureSession = async () => entry;

  const running = executeTurn(runner, dm.id, bot.id, '测试', { skipUserMessage: true });
  await oldDone;

  const liveId = entry.liveMsgId;
  assert.ok(liveId, '旧轮应当已经建了气泡');
  // 模拟情形 B：插话落盘 + 标记换条（duplex-lane 的 settleLiveAfterInsert 做同一件事）
  const userMessage = store.appendMessage({
    roomId: dm.id, authorType: 'user', authorName: '我', text: '周末去哪儿', status: 'done',
    meta: { duplex: 'amend' },
  });
  entry.pendingReseat = { afterId: userMessage.id, oldMsgId: liveId };

  openGate();
  const out = await running;

  const msgs = store.listMessages(dm.id);
  const order = msgs.map((m) => m.id);
  const oldMsg = msgs.find((m) => m.id === liveId);
  const newBots = msgs.filter((m) => m.authorType === 'bot' && m.id !== liveId);

  assert.equal(oldMsg.status, 'done', '旧气泡要封口');
  assert.equal(oldMsg.text, '旧正文', '旧气泡不能混入新回复的首段（D1 第 1 条）');
  assert.equal(newBots.length, 1, '只能多出一条新气泡，不能把旧正文复制一份（D1 第 2/3 条）');
  assert.equal(newBots[0].text, '新回复', '新气泡必须完整保留新回复首段');
  assert.ok(
    order.indexOf(userMessage.id) < order.indexOf(newBots[0].id),
    '新回复要排在插话之后',
  );
  assert.equal(out.ok, true, out.error ?? '');
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
  if (!r.ok) failed++;
}
console.log(`\n全双工测试：${results.length - failed}/${results.length} 通过`);
clearTimeout(store?.saveTimer);
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
