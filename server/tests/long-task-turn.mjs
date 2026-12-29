/**
 * 长任务：单轮执行器不能把「正在干活」砍断，也不能让模型「半路停下来问」就收手。
 *   node tests/long-task-turn.mjs
 *
 * 用假 session 驱动真实的 runner.run（不起模型、不联网），守这几条：
 *   1. 工具在出输出（tool_execution_update）就是活着：刷新进展时间、记录在跑的工具数；
 *   2. 续跑守卫：干活回合以「需要我继续吗」「接下来我会…」收尾 → 同一会话里催它继续；
 *      纯聊天提问、用户要求先问、做完后的附加提议、催了仍只回文字 → 都不催；
 *   3. 软截止：到点先 steer 收尾通知，模型自己收住就是「让出待续」，私聊自动排下一段；
 *      模型不理收尾通知 → 宽限后硬中断；工具还在出结果 → 延长宽限，直到硬上限；
 *   4. 受管任务：软截止后收住、没申请完成 → 账本记「让出」（不是失败）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-longturn-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
});
fs.mkdirSync(process.env.ORBIS_WORKSPACE, { recursive: true });
globalThis.fetch = () => { throw new Error('测试期间不允许联网'); };

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { PiRunner } = await import(src('pi-runner.js'));
const { NUDGE_NOTE, CONTINUE_MARKER } = await import(src('turn-continuation.js'));
const { createTaskRun } = await import(src('tasks/task-run-factory.js'));
const { runManagedAttempt } = await import(src('tasks/run-managed-attempt.js'));
const { reduceTaskRun } = await import(src('tasks/task-reduce.js'));
const { stallCleanupEntry } = await import(src('runner/task-bridge.js'));
const { interruptRoundForUser } = await import(src('runner/group-orchestrator.js'));
const { syncManagedTools, MANAGED_ONLY_TOOLS } = await import(src('runner/turn-slicing.js'));
const { createTurnDraft, isToolUseAssistantMessage } = await import(src('runner/turn-draft.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('等待超时');
    await sleep(10);
  }
}

const model = { provider: 'fixture', id: 'model-a', contextWindow: 100_000, reasoning: false, input: ['text'] };

/**
 * 按脚本回应的假会话：第 n 次 prompt() 跑 script[n]（超出就重复最后一段）。
 * 记录每次 prompt 的文本与 steer 的文本。
 */
function scriptedSession(script) {
  let listener = () => {};
  let streaming = false;
  const session = {
    model,
    isCompacting: false,
    calls: [],
    steers: [],
    aborted: false,
    get isStreaming() { return streaming; },
    getContextUsage: () => ({ percent: 10, tokens: 1, contextWindow: model.contextWindow }),
    subscribe(fn) { listener = fn; return () => {}; },
    dispose() {},
    async abort() { session.aborted = true; },
    async compact() {},
    async steer(text) { session.steers.push(text); },
    async prompt(text) {
      session.calls.push(text);
      const step = script[Math.min(session.calls.length - 1, script.length - 1)];
      streaming = true;
      try {
        await step({ emit: (e) => listener(e), session, text });
      } finally {
        streaming = false;
      }
    },
  };
  return session;
}

const begin = (emit) => emit({ type: 'message_start', message: { role: 'assistant' } });
const reply = (emit, text) => emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
async function work(emit, { name = 'bash', ms = 0, args = { command: 'echo hi' } } = {}) {
  emit({ type: 'tool_execution_start', toolName: name, args });
  if (ms) await sleep(ms);
  emit({ type: 'tool_execution_end', toolName: name });
}

let seq = 0;
function setup(script, configPatch = {}) {
  seq += 1;
  const bot = store.createBot({ name: '长任务执行者' + seq, persona: '写代码' });
  const room = store.ensureDm(bot.id);
  const runner = new PiRunner();
  runner.__buildSession = async () => assert.fail('不该构造真实会话');
  runner.model = model;
  runner.modelRuntime = { completeSimple: async () => ({ role: 'assistant', content: [{ type: 'text', text: '' }] }) };
  runner.config = { ...runner.config, runSlotWaitMs: 0, maxConcurrentRuns: 0, ...configPatch };
  const session = scriptedSession(script);
  runner.sessions.set(`${room.id}:${bot.id}`, { bot, busy: false, session });
  return { runner, bot, room, session, entry: runner.sessions.get(`${room.id}:${bot.id}`) };
}

const lastBotText = (room) => {
  const msgs = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot');
  return msgs[msgs.length - 1]?.text ?? '';
};

// ---------------------------------------------------------------------------
// 1. 工具输出 = 活着
// ---------------------------------------------------------------------------

await test('★ 工具在出输出（tool_execution_update）→ 刷新进展时间，在跑的工具数进出平衡', async () => {
  const seen = {};
  const { runner, room, bot, entry } = setup([async ({ emit }) => {
    begin(emit);
    emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'npm test' } });
    seen.running = entry.toolsRunning;
    entry.progressAt = 0; // 假装已经安静了很久
    emit({ type: 'tool_execution_update', toolName: 'bash', partialResult: { content: [] } });
    seen.progress = entry.progressAt;
    emit({ type: 'tool_execution_end', toolName: 'bash' });
    seen.after = entry.toolsRunning;
    reply(emit, '测试全部通过。');
  }]);
  const res = await runner.run(room.id, bot.id, '跑一下测试');
  assert.equal(res.ok, true, res.error);
  assert.equal(seen.running, 1);
  assert.ok(seen.progress > 0, '工具输出必须刷新进展时间，否则看门狗会把正在跑的构建判成卡死');
  assert.equal(seen.after, 0);
  assert.equal(entry.toolsRunning, 0, '收尾后清零');
});

// ---------------------------------------------------------------------------
// 2. 续跑守卫
// ---------------------------------------------------------------------------

await test('★ 干活回合以「需要我继续吗」收尾 → 自动继续，不停下来等人', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => { begin(emit); await work(emit); reply(emit, '第一部分改好了。需要我继续做第二部分吗？'); },
    async ({ emit }) => { begin(emit); await work(emit); reply(emit, '第二部分也改好了，全部完成。'); },
  ]);
  const res = await runner.run(room.id, bot.id, '把这两部分都改掉');
  assert.equal(res.ok, true, res.error);
  assert.equal(session.calls.length, 2, '应该自动催一次');
  assert.match(session.calls[1], /继续执行/);
  const text = lastBotText(room);
  assert.ok(text.includes('第二部分也改好了'), text);
  assert.ok(!text.includes(NUDGE_NOTE), '系统尾巴不再拼进正文（用户看到的是一条正常回复）');
});

await test('★ 群聊：prompt 是几千字规则模板，但 meta.text 才是用户原话 —— 纯提问不许催', async () => {
  // 真机：群里问「孤儿房间文件是什么？」，turn-executor 收到的 prompt 是 composeGroupPrompt
  // 拼出来的长模板（满是「修/改/写/做/跑」），isPureQuestion(prompt) 永远 false ——
  // 于是只查资料的人被「继续执行，不要停下来问」逼着去改代码。改成读 meta.text。
  const groupTemplate = [
    '【你是部门老大】默认先派活：拆解需求 → @同事派活 → 核对交付 → 汇总。',
    '改代码 / 写测试 / 跑全量验证 都拆给专职成员做；实在没人能接你自己上。',
  ].join(String.fromCharCode(10)).repeat(20);
  const { runner, room, bot, session } = setup([
    async ({ emit }) => {
      begin(emit);
      await work(emit, { name: 'read' });
      reply(emit, '孤儿房间文件是 state.json 里没有、磁盘上还在的那些。要不要我顺手清一下，等你确认？');
    },
  ]);
  const res = await runner.run(room.id, bot.id, groupTemplate, {
    groupTurn: true,
    meta: { text: '孤儿房间文件是什么？' },
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(session.calls.length, 1, '纯提问不该被续跑守卫催第二遍');
});

await test('★ 只报了计划没动手（「接下来我会…」）→ 催它去做', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => { begin(emit); await work(emit, { name: 'read' }); reply(emit, '代码我看完了。接下来我会修改 a.js 并补测试。'); },
    async ({ emit }) => { begin(emit); await work(emit, { name: 'edit' }); reply(emit, 'a.js 改好了，测试也补上了。'); },
  ]);
  await runner.run(room.id, bot.id, '修 a.js 的 bug');
  assert.equal(session.calls.length, 2);
  assert.match(session.calls[1], /还没动手/);
});

await test('纯聊天回合的提问不催（没动工具 = 不是在干活）', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => { begin(emit); reply(emit, '你想要中文版还是英文版？'); },
  ]);
  await runner.run(room.id, bot.id, '帮我写个介绍');
  assert.equal(session.calls.length, 1);
});

await test('用户说了「先问我」→ 守卫关闭', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => { begin(emit); await work(emit); reply(emit, '改了一半。要不要我继续改剩下的？'); },
  ]);
  await runner.run(room.id, bot.id, '改这个文件之前先问我一下');
  assert.equal(session.calls.length, 1);
});

await test('做完后的附加提议（「已全部完成，需要我再导出 Excel 吗？」）不催 —— 不做用户没要的事', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => { begin(emit); await work(emit); reply(emit, '已全部完成。需要我再导出一份 Excel 吗？'); },
  ]);
  await runner.run(room.id, bot.id, '整理一下数据');
  assert.equal(session.calls.length, 1);
});

await test('★ 催了以后仍只回文字（没动工具）→ 它是真的需要用户，不再催', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => { begin(emit); await work(emit); reply(emit, '准备好了。需要我继续执行吗？'); },
    async ({ emit }) => { begin(emit); reply(emit, '下一步要删除线上数据库，必须等你确认后我再执行。'); },
  ]);
  const res = await runner.run(room.id, bot.id, '迁移数据库');
  assert.equal(res.ok, true, res.error);
  assert.equal(session.calls.length, 2, '只催一次：第二次仍只回文字就停下');
});

await test('弹了「要停下来等」的卡片（ask_user blocking）→ 它在等用户点，不催', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => {
      begin(emit);
      await work(emit, { name: 'ask_user', args: { question: '删哪个库？', blocking: true } });
      reply(emit, '卡片发给你了，你选一个？');
    },
  ]);
  await runner.run(room.id, bot.id, '帮我清理数据库');
  assert.equal(session.calls.length, 1);
});

await test('默认不阻塞的卡片之后又停下来问 → 照样催（卡片本来就说了先按默认继续）', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => {
      begin(emit);
      await work(emit, { name: 'ask_user', args: { question: '用表格还是列表？' } });
      reply(emit, '卡片发给你了，要不要我先按表格继续？');
    },
    async ({ emit }) => { begin(emit); await work(emit); reply(emit, '按表格做完了。'); },
  ]);
  await runner.run(room.id, bot.id, '整理成文档');
  assert.equal(session.calls.length, 2);
});

await test('收尾轮（noContinueGuard）不催', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit }) => { begin(emit); await work(emit); reply(emit, '本轮结论如上。要不要我继续优化？'); },
  ]);
  await runner.run(room.id, bot.id, '收尾', { noContinueGuard: true });
  assert.equal(session.calls.length, 1);
});

// ---------------------------------------------------------------------------
// 3. 软截止 / 续段
// ---------------------------------------------------------------------------

await test('★ Phase 2.8：软截止漏写【未完待续】只回报阶段进度 → 默认自动续段', async () => {
  const { runner, room, bot } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'build' } });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      begin(emit);
      reply(emit, '我已从上一段断点继续，完成了“私募产品库”的只读路径。');
    },
  ], { runTimeoutMs: 150, turnGraceMs: 3000, autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '把这个产品库全流程验证一遍');
  assert.equal(res.ok, true, res.error);
  assert.equal(res.continuation?.reason, 'time', '没写标记也要续（漏写 6 字暗号不该停死）');
});

await test('★ Phase 2.8：软截止但明确写「构建完成。」→ 不续段', async () => {
  const { runner, room, bot } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'build' } });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      begin(emit);
      reply(emit, '构建完成。');
    },
  ], { runTimeoutMs: 150, turnGraceMs: 3000, autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '构建一下');
  assert.equal(res.ok, true, res.error);
  assert.ok(!res.continuation, '明确整体完成不能再跑下一段');
});

await test('★ Phase 2.8：软截止且结尾是不可逆说明 → 停下等用户', async () => {
  const { runner, room, bot } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'build' } });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      begin(emit);
      reply(emit, '需要你授权删除数据，这一步不可逆，等你确认。');
    },
  ], { runTimeoutMs: 150, turnGraceMs: 3000, autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '清理旧数据');
  assert.equal(res.ok, true, res.error);
  assert.ok(!res.continuation, '不可逆动作必须等用户授权');
});

await test('★ Phase 2.8：没到软截止但模型主动写【未完待续】→ 照样续段', async () => {
  const { runner, room, bot } = setup([
    async ({ emit }) => {
      begin(emit);
      await work(emit);
      reply(emit, `第一批只做了一半。\n${CONTINUE_MARKER}`);
    },
  ], { autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '做很久的活');
  assert.equal(res.ok, true, res.error);
  assert.equal(res.continuation?.reason, 'time', '主动标记不能被吞掉');
});
await test('★ 软截止：到点先发收尾通知，它写了续段标记 → 让出待续，私聊自动排下一段', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'build' } });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      begin(emit);
      reply(emit, `前三步做完了，下一段从第四步继续。\n${CONTINUE_MARKER}`);
    },
  ], { runTimeoutMs: 150, turnGraceMs: 3000, autoContinueMax: 5 });

  const res = await runner.run(room.id, bot.id, '做一个要很久的活');
  assert.equal(res.ok, true, res.error);
  assert.match(session.steers[0], /系统·分段/, '到点先 steer 收尾通知，而不是直接砍断');
  assert.equal(res.continuation?.reason, 'time');
  const text = lastBotText(room);
  assert.ok(text.includes('前三步做完了'), '模型自己的话要原样保留');
  assert.ok(!text.includes('这一段时间用完了'), '自动续段不许往正文里塞硬拼尾巴');
  assert.ok(!text.includes(CONTINUE_MARKER), '续段标记不能露给用户');
  const last = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot').pop();
  assert.equal(last?.meta?.continuing, true, '续跑状态只走 meta.continuing');
  assert.ok(!res.silentContinue, '私聊已经流出了正文 → 这一段的气泡要留着');

  // 自动续段：截住下一次 run（真正的续段在 250ms 后排出）
  const next = [];
  runner.run = async (...args) => { next.push(args); return { ok: true }; };
  await waitFor(() => next.length > 0, 2000);
  assert.equal(next[0][3]?.meta?.continuation, 1);
  assert.match(next[0][2], /续段/);
});

await test('续段到上限就停下，留一句话告诉用户怎么接着做', async () => {
  const { runner, room, bot } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: {} });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      reply(emit, `还没完。\n${CONTINUE_MARKER}`);
    },
  ], { runTimeoutMs: 100, turnGraceMs: 3000, autoContinueMax: 2 });
  const next = [];
  const realRun = runner.run.bind(runner);
  // 已经是第 2 段（上限 2）：再要续段就该停
  await realRun(room.id, bot.id, '接着做', { meta: { continuation: 2 } });
  runner.run = async (...args) => { next.push(args); return { ok: true }; };
  await sleep(500);
  assert.equal(next.length, 0, '到上限不能再续');
  const notes = store.listMessages(room.id, { limit: 50 }).filter((m) => m.meta?.via === 'auto_continue_cap');
  assert.equal(notes.length, 1);
});

await test('★ 群聊：撞步数硬上限且还有续段 → 静默撤掉气泡，不弹「这一段步数用完了」', async () => {
  const { runner, room, bot } = setup([
    async ({ emit }) => {
      // maxSteps=1 + 宽限 3：第 4 次 message_start 触发硬收住
      for (let i = 0; i < 4; i += 1) {
        begin(emit);
        await work(emit, { name: 'edit', args: {} });
      }
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  ], { autoContinueMax: 5 });
  store.updateGroupLimits({ maxSteps: 1 });
  try {
    const res = await runner.run(room.id, bot.id, '群里改代码', { groupTurn: true, meta: { text: '群里改代码' } });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.silentContinue, true);
    assert.equal(res.continuation?.reason, 'steps');
    assert.equal(res.messageId, '', '静默续段不给占位气泡留 id');
    const bubbles = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot');
    assert.equal(bubbles.length, 0, '中间态气泡必须静默撤掉，不能在群里刷「这一段步数用完了」');
  } finally {
    store.updateGroupLimits({ maxSteps: 30 });
  }
});

await test('★ 群聊：软截止写【未完待续】→ 同样静默，群里不刷中间气泡', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'edit', args: {} });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'edit' });
      begin(emit);
      reply(emit, `前两步改完了。\n${CONTINUE_MARKER}`);
    },
  ], { runTimeoutMs: 150, turnGraceMs: 3000, autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '群里把这件事做完', { groupTurn: true, meta: { text: '群里把这件事做完' } });
  assert.equal(res.ok, true, res.error);
  assert.match(session.steers[0], /系统·分段/);
  assert.equal(res.silentContinue, true);
  assert.equal(res.continuation?.reason, 'time');
  const bubbles = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot');
  assert.equal(bubbles.length, 0, '静默续段不能在群里留中间态气泡');
});

await test('★★ 群聊：最后一段（noAutoContinue）→ 保留可见气泡、不静默删除、不再排下一段', async () => {
  // 真机现场（P0）：成员等外部阻塞时连续静默续段，气泡全被删；最后一段也删掉，
  // 负责人根本看不到它交了什么。编排器在预算最后一段传 noAutoContinue=true，
  // 这一段必须当正常发言落地。
  const { runner, room, bot, session } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'edit', args: {} });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'edit' });
      begin(emit);
      reply(emit, `前两步改完了。
${CONTINUE_MARKER}`);
    },
  ], { runTimeoutMs: 150, turnGraceMs: 3000, autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '群里把这件事做完', {
    groupTurn: true, noAutoContinue: true, meta: { text: '群里把这件事做完' },
  });
  assert.equal(res.ok, true, res.error);
  // 收尾通知不再教它"系统会自动接着跑"
  assert.doesNotMatch(session.steers[0], /系统会自动接着跑下一段/, '最后一段不许承诺自动续跑');
  assert.match(session.steers[0], /用你自己的话/, '最后一段要求它把进度/阻塞说清楚');
  assert.ok(!res.silentContinue, '最后一段必须保留可见气泡，不能静默删除');
  assert.ok(!res.continuation, '最后一段不再排下一段');
  const bubbles = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot');
  assert.equal(bubbles.length, 1, '最后一段要落地一条气泡');
  assert.ok(bubbles[0].text.trim().length > 0, '气泡必须有可见正文（进度或阻塞说明）');
});

await test('★ 群聊：续段关闭（autoContinueMax=0）→ 真停住，留一条可见气泡', async () => {
  const { runner, room, bot } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'edit', args: {} });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'edit' });
      begin(emit);
      reply(emit, '前两步改完了。');
    },
  ], { runTimeoutMs: 150, turnGraceMs: 3000, autoContinueMax: 0 });
  const res = await runner.run(room.id, bot.id, '群里把这件事做完', { groupTurn: true, meta: { text: '群里把这件事做完' } });
  assert.equal(res.ok, true, res.error);
  assert.ok(!res.silentContinue, '不再续跑就该留一条可见收束');
  assert.ok(!res.continuation, '关掉续段后不再排下一段');
  const bubbles = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot');
  assert.equal(bubbles.length, 1);
  assert.ok(bubbles[0].text.trim().length > 0, '收束气泡必须有可见正文');
});

await test('★ 私聊：念白被工具清掉、软截止只回【未完待续】→ 气泡静默撤掉（不留兜底句）', async () => {
  const { runner, room, bot, session } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      // 工具前的念白：draft 会在 onToolStart 时清掉（用户不该看到半句话）
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '我先查一下。' } });
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'ls' } });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      begin(emit);
      reply(emit, `${CONTINUE_MARKER}`); // 只有标记，没有一句正文
    },
  ], { runTimeoutMs: 100, turnGraceMs: 3000, autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '做一个要很久的活');
  assert.equal(res.ok, true, res.error);
  assert.equal(res.silentContinue, true, '空壳续段必须静默（念白不算正文）');
  assert.equal(res.messageId, '', '静默续段不留占位气泡');
  assert.equal(res.continuation?.reason, 'time');
  const bubbles = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot');
  assert.equal(bubbles.length, 0, '连「（这一段先做到这里）」都不许留');
  assert.equal(session.calls.length, 1);
});

await test('★ 群聊步数软截止（没撞硬上限）→ continuation.reason = steps，且静默撤气泡', async () => {
  const { runner, room, bot } = setup([
    async ({ emit }) => {
      begin(emit); // turns=1 → beginWrapUp('steps')
      await work(emit, { name: 'edit' });
      reply(emit, `还没完。\n${CONTINUE_MARKER}`);
    },
  ], { autoContinueMax: 5 });
  store.updateGroupLimits({ maxSteps: 1 });
  try {
    const res = await runner.run(room.id, bot.id, '群里改代码', { groupTurn: true, meta: { text: '群里改代码' } });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.continuation?.reason, 'steps', '步数软截止不能误报 time');
    assert.equal(res.silentContinue, true, '群聊中间态静默');
    const bubbles = store.listMessages(room.id, { limit: 50 }).filter((m) => m.authorType === 'bot');
    assert.equal(bubbles.length, 0);
  } finally {
    store.updateGroupLimits({ maxSteps: 30 });
  }
});
await test('★ 模型不理收尾通知 → 宽限期满硬中断（不会无限跑）', async () => {
  const { runner, room, bot } = setup([
    async ({ session: s }) => {
      // 一直不收手，直到被 abort
      while (!s.aborted) await sleep(10);
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  ], { runTimeoutMs: 100, turnGraceMs: 200, turnHardMaxMs: 400 });
  const t0 = Date.now();
  const res = await runner.run(room.id, bot.id, '不肯停的活');
  const ms = Date.now() - t0;
  assert.equal(res.ok, false);
  assert.match(String(res.error), /这一段跑满|未完成，已中断|超时/);
  assert.ok(ms >= 250 && ms < 2000, `应在软截止+宽限后中断，实际 ${ms}ms`);
});

await test('★ 工具还在出结果 → 延长宽限，不把正在出结果的构建砍在半路', async () => {
  const { runner, room, bot, entry } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'long build' } });
      // 一直出输出，跑过「软截止 + 一次宽限」之后才结束
      for (let i = 0; i < 9; i += 1) {
        if (s.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        await sleep(100);
        emit({ type: 'tool_execution_update', toolName: 'bash', partialResult: {} });
      }
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      begin(emit);
      reply(emit, '构建完成。');
    },
  ], { runTimeoutMs: 100, turnGraceMs: 300, turnHardMaxMs: 3000 });
  const res = await runner.run(room.id, bot.id, '跑一个长构建');
  assert.equal(res.ok, true, res.error);
  assert.equal(entry.session.aborted, false, '工具在出结果时不能被硬中断');
});

// ---------------------------------------------------------------------------
// 4. 受管任务：软截止 → 账本记「让出」
// ---------------------------------------------------------------------------

await test('★ 受管任务：软截止后收住、没申请完成 → 账本记「让出」（推进器会接着排），不是失败', async () => {
  const { runner, room, bot } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: {} });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'bash' });
      begin(emit);
      reply(emit, '这一段做完了数据抓取，下一段整理表格。');
    },
  ], { runTimeoutMs: 150, turnGraceMs: 3000 });

  const taskRuns = store.taskRuns;
  const id = 'tr_turnslice1';
  const built = createTaskRun({
    id, requestId: 'rq_turnslice1', requesterId: 'local', at: Date.now(),
    origin: { roomId: room.id }, owner: { leadBotId: bot.id, roomKind: 'dm' },
    budget: { maxRuns: null },
    goal: { requirement: '一件长任务', verification: [{ id: 'c1', kind: 'artifact', description: '交一份文件' }] },
    autonomous: true,
  });
  assert.equal(built.ok, true, built.text);
  await taskRuns.acceptRequest({ requesterId: 'local', requestId: 'rq_turnslice1', fingerprint: 'fp-ts1', build: () => built.taskRun, at: Date.now() });

  const settle = async (event) => {
    const out = await taskRuns.mutate(id, {
      mutate: (cur) => {
        const reduced = reduceTaskRun(cur, { ...event, sequence: cur.sequence + 1 });
        return reduced.ok ? reduced.taskRun : { __reject: reduced };
      },
    });
    return out.ok ? { ok: true, taskRun: out.taskRun } : { ok: false, code: out.code, text: out.text };
  };
  const attemptId = 'a_' + id + '_r1_1';
  const out = await runManagedAttempt({
    taskRuns, taskRun: taskRuns.read(id).taskRun, taskRunId: id, attemptId, botId: bot.id, revision: 1,
    settleEvent: settle,
    execute: () => runner.run(room.id, bot.id, '做长任务', {
      managedContext: { taskRunId: id, revision: 1, attemptId, botId: bot.id },
    }),
  });
  assert.equal(out.ok, true, out.text);
  const attempt = taskRuns.read(id).taskRun.attempts.find((a) => a.attemptId === attemptId);
  assert.equal(attempt.result.stop, 'yielded', `软截止后应记「让出」，实际 ${attempt.result.stop}`);
});

// ---------------------------------------------------------------------------
// 5. P1/P2 回归：群聊 @ 交棒不误催 + 硬超时 / 看门狗心跳断绝不覆写成 done
// ---------------------------------------------------------------------------

function setupGroup(leadScript, { memberScript = null, configPatch = {} } = {}) {
  seq += 1;
  const lead = store.createBot({ name: `负责人${seq}`, persona: '拆解派活与验收' });
  const fe = store.createBot({ name: `前端${seq}`, persona: '实现前端页面' });
  const room = store.createGroup({ name: `研发部门${seq}`, botIds: [lead.id, fe.id], leadBotId: lead.id });
  const runner = new PiRunner();
  runner.__buildSession = async () => assert.fail('不该构造真实会话');
  runner.model = model;
  runner.modelRuntime = { completeSimple: async () => ({ role: 'assistant', content: [{ type: 'text', text: '' }] }) };
  runner.config = { ...runner.config, runSlotWaitMs: 0, maxConcurrentRuns: 0, ...configPatch };
  const leadSession = scriptedSession(leadScript);
  runner.sessions.set(`${room.id}:${lead.id}`, { bot: lead, busy: false, session: leadSession });
  let feSession = null;
  if (memberScript) {
    feSession = scriptedSession(memberScript);
    runner.sessions.set(`${room.id}:${fe.id}`, { bot: fe, busy: false, session: feSession });
  }
  return { runner, lead, fe, room, leadSession, feSession };
}

async function runGroupManaged({ runner, room, lead, bot, text }) {
  seq += 1;
  const id = `tr_grp_${seq}`;
  const reqId = `rq_grp_${seq}`;
  const taskRuns = store.taskRuns;
  const built = createTaskRun({
    id, requestId: reqId, requesterId: 'local', at: Date.now(),
    origin: { roomId: room.id },
    owner: { leadBotId: lead.id, roomKind: 'group', departmentId: room.id },
    budget: { maxRuns: null },
    goal: { requirement: '协作完成页面', verification: [{ id: 'c1', kind: 'expert', description: '已交付' }] },
    autonomous: true,
  });
  assert.equal(built.ok, true, built.text);
  await taskRuns.acceptRequest({ requesterId: 'local', requestId: reqId, fingerprint: `fp_${seq}`, build: () => built.taskRun, at: Date.now() });
  const settleEvent = async (event) => {
    const out = await taskRuns.mutate(id, {
      mutate: (cur) => {
        const reduced = reduceTaskRun(cur, { ...event, sequence: cur.sequence + 1 });
        return reduced.ok ? reduced.taskRun : { __reject: reduced };
      },
    });
    return out.ok ? { ok: true, taskRun: out.taskRun } : { ok: false, code: out.code, text: out.text };
  };
  const attemptId = `a_${id}_${bot.id}_1`;
  return runManagedAttempt({
    taskRuns,
    taskRun: taskRuns.read(id).taskRun,
    taskRunId: id,
    attemptId,
    botId: bot.id,
    revision: 1,
    settleEvent,
    execute: () => runner.run(room.id, bot.id, text, {
      groupTurn: true,
      managedContext: { taskRunId: id, revision: 1, attemptId, botId: bot.id },
    }),
  });
}

await test('★ P1 回归：普通群聊负责人 @ 同事交棒后（哪怕带「接下来我会…」/ 问句）绝不再催回去自己干', async () => {
  for (const tail of [
    '接下来我会等他交回后统一验收。',
    '有问题随时找我？',
  ]) {
    const { runner, room, lead, fe, leadSession } = setupGroup([
      async ({ emit }) => {
        begin(emit);
        await work(emit, { name: 'read' });
        reply(emit, `@${fe.name} 请把登录页改成深色主题，改完发截图。${tail}`);
      },
    ]);
    const res = await runner.run(room.id, lead.id, '群聊派活模板', {
      groupTurn: true,
      meta: { text: '帮我安排人把登录页改成深色主题' },
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(leadSession.calls.length, 1, `已 @ 同事派活就不该再催（${tail}）`);
  }

  // 对比对照：没有 @ 任何同事、只写了「接下来我会…」→ 照常催
  const { runner: r2, room: rm2, lead: ld2, leadSession: s2 } = setupGroup([
    async ({ emit }) => { begin(emit); await work(emit, { name: 'read' }); reply(emit, '我看完了。接下来我会直接改登录页。'); },
    async ({ emit }) => { begin(emit); await work(emit, { name: 'edit' }); reply(emit, '已改好登录页。'); },
  ]);
  await r2.run(rm2.id, ld2.id, '群聊派活模板', { groupTurn: true, meta: { text: '把登录页改一下' } });
  assert.equal(s2.calls.length, 2, '没交棒给同事的普通群聊仍要催');
});

await test('★ P1 回归：普通群聊成员 @ 负责人问口径 → 不催「不要停下来问」', async () => {
  const { runner, room, lead, fe, feSession } = setupGroup([], {
    memberScript: [
      async ({ emit }) => {
        begin(emit);
        await work(emit, { name: 'read' });
        reply(emit, `@${lead.name} 登录页主色板用方案 A 还是方案 B？`);
      },
    ],
  });
  const res = await runner.run(room.id, fe.id, '成员群聊模板', {
    groupTurn: true,
    meta: { text: '你来看下登录页该用哪套配色' },
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(feSession.calls.length, 1, '普通群聊成员 @ 负责人确认口径不该被误催');
});

await test('★ P1 回归：受管负责人派活 / 放行检查点 / 正文 @ 同事均不触发 managed_unfinished；受管成员仍必须报 task_report', async () => {
  // (a) 受管负责人调用 assign_member_task 成功 → 不误催 managed_unfinished
  const { runner: rLeadTool, room: rm1, lead: ld1, leadSession: ls1 } = setupGroup([
    async ({ emit }) => {
      begin(emit);
      await work(emit, { name: 'assign_member_task', args: {} });
      reply(emit, '已派给前端实现，等交付。');
    },
  ]);
  const o1 = await runGroupManaged({ runner: rLeadTool, room: rm1, lead: ld1, bot: ld1, text: '拆解派工' });
  assert.equal(o1.ok, true, o1.text);
  assert.equal(ls1.calls.length, 1, '成功调用 assign_member_task 后不再催');

  // (a2) 受管负责人调用 approve_subtask_checkpoint 放行成功 → 成员立刻开跑，不再误催负责人
  const { runner: rCkpt, room: rmCkpt, lead: ldCkpt, leadSession: lsCkpt } = setupGroup([
    async ({ emit }) => {
      begin(emit);
      await work(emit, { name: 'approve_subtask_checkpoint', args: { childTaskRunId: 'tr_child1' } });
      reply(emit, '已放行检查点，等子任务交回结果。');
    },
  ]);
  const oCkpt = await runGroupManaged({ runner: rCkpt, room: rmCkpt, lead: ldCkpt, bot: ldCkpt, text: '子任务到检查点，请核查放行' });
  assert.equal(oCkpt.ok, true, oCkpt.text);
  assert.equal(lsCkpt.calls.length, 1, '放行检查点成功后不再误催 managed_unfinished');

  // (a3) 反例：approve_subtask_checkpoint 返回 isError: true 且没 @ 任何人 → 不算交棒，仍要催
  const { runner: rCkptErr, room: rmCkptErr, lead: ldCkptErr, leadSession: lsCkptErr } = setupGroup([
    async ({ emit }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'approve_subtask_checkpoint', args: { childTaskRunId: 'tr_missing' } });
      emit({ type: 'tool_execution_end', toolName: 'approve_subtask_checkpoint', isError: true });
      reply(emit, '我看看还有什么问题。');
    },
    async ({ emit }) => { begin(emit); reply(emit, '重新核对并继续推进。'); },
  ]);
  const oCkptErr = await runGroupManaged({ runner: rCkptErr, room: rmCkptErr, lead: ldCkptErr, bot: ldCkptErr, text: '核查检查点' });
  assert.equal(oCkptErr.ok, true, oCkptErr.text);
  assert.equal(lsCkptErr.calls.length, 2, '放行工具失败（isError: true）不算交棒，仍要催');

  // (b) 受管负责人仅用正文 @ 同事 → 不误催 managed_unfinished
  const { runner: rLeadMention, room: rm2, lead: ld2, fe: fe2, leadSession: ls2 } = setupGroup([
    async ({ emit }) => {
      begin(emit);
      reply(emit, `@${fe2.name} 请负责登录页改造并交回改动说明。`);
    },
  ]);
  const o2 = await runGroupManaged({ runner: rLeadMention, room: rm2, lead: ld2, bot: ld2, text: '拆解派工' });
  assert.equal(o2.ok, true, o2.text);
  assert.equal(ls2.calls.length, 1, '受管负责人正文 @ 同事也算交棒，不再催');

  // (c) 受管成员只正文 @ 负责人、未调 task_report → 仍必须催它交卷
  const { runner: rMem, room: rm3, lead: ld3, fe: fe3, feSession: fs3 } = setupGroup([], {
    memberScript: [
      async ({ emit }) => { begin(emit); await work(emit); reply(emit, `@${ld3.name} 我改完啦。`); },
      async ({ emit }) => { begin(emit); reply(emit, '已通过 task_report 提交。'); },
    ],
  });
  const o3 = await runGroupManaged({ runner: rMem, room: rm3, lead: ld3, bot: fe3, text: '执行子任务' });
  assert.equal(o3.ok, true, o3.text);
  assert.equal(fs3.calls.length, 2, '受管成员不能靠 @ 负责人跳过 task_report 交付');
});

// ★ 契约变更（2026-12）：硬中断不再是「一律记死」。
//   非受管、有实际进展（工具调用或半截正文）时复用「让出续段」——
//   同一段重跑还是跑满，续段才能真的往下走。受管 / 零产出的报错路径另有两条用例守着。
await test('★ P2(GA回归)：硬超时已有半截正文 → 让出续段（保留正文），不红字报错', async () => {
  const { runner, room, bot } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      for (const delta of ['查到', '一半的内容']) emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
      while (!s.aborted) await sleep(10);
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  ], { runTimeoutMs: 60, turnGraceMs: 0 });
  const pushed = [];
  runner.bus.on('event', (ev) => pushed.push([ev.t, ev.msgId ?? ev.msg?.id]));
  const res = await runner.run(room.id, bot.id, '慢请求');
  assert.equal(res.ok, true, res.error);
  assert.equal(res.continuation?.reason, 'time', '硬中断要接着跑下一段，而不是原样重试');
  const msg = store.listMessages(room.id, { limit: 50 }).find((m) => m.id === res.messageId);
  assert.notEqual(msg?.status, 'error', '有进展就不该红字报错');
  assert.ok(String(msg?.text ?? '').includes('查到一半的内容'), `已输出正文必须保留：${msg?.text}`);
  await sleep(100);
  assert.notEqual(pushed.findLast(([, id]) => id === res.messageId)?.[0], 'msg.delta', '收好以后不能再推字，否则界面又变成正在说');
});

await test('★ 单次请求超时（≠轮次墙钟）：干了活就续段，不许整轮记死', async () => {
  // 现场：一轮做完 47 步，最后一步等模型回复超时 → 以前 sysAbort 把整轮判 error，成果全丢。
  const { runner, room, bot } = setup([
    async ({ emit }) => {
      begin(emit);
      await work(emit);   // 真有工具产出（toolCalls > 0）
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    },
  ], { runTimeoutMs: 0, autoContinueMax: 3 });
  const res = await runner.run(room.id, bot.id, '做一个要很久的活');
  assert.equal(res.ok, true, `单次请求超时且有产出 → 应让出续段，实际 ${res.error}`);
  assert.equal(res.continuation?.reason, 'time', '续段原因要说时间（不是步数）');
  assert.equal(res.stepCapHit, undefined, '这不是步数上限，别标 stepCapHit');
  // 没写出正文 → 占位气泡静默撤掉（私聊无正文时不该给用户留一条空转圈），
  // 关键是不能留下 error 气泡：那才是"成果全丢"的形态。
  const errored = store.listMessages(room.id, { limit: 50 })
    .filter((m) => m.authorType === 'bot' && m.status === 'error');
  assert.equal(errored.length, 0, `不该留下 error 气泡：${errored.map((m) => m.error).join(' / ')}`);
});

await test('★ 单次请求超时但一步没干（连正文都没有）→ 仍然报错，不假装续段', async () => {
  const { runner, room, bot } = setup([
    async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    },
  ], { runTimeoutMs: 0, autoContinueMax: 3 });
  const res = await runner.run(room.id, bot.id, '做点事');
  assert.equal(res.ok, false, '没有任何产出时不该假装续段');
});

await test('★ P2(GA回归)：看门狗心跳断了且已有半截正文 → 保持 error 并保留心跳文案，不覆写成 done 或「已终止」', async () => {
  let partialSent = false;
  const { runner, room, bot, entry } = setup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '断流前已输出内容' } });
      partialSent = true;
      while (!s.aborted) await sleep(10);
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  ]);
  const runPromise = runner.run(room.id, bot.id, '无进展任务');
  await waitFor(() => partialSent && Boolean(entry.liveMsgId), 2000);
  entry.stallNotified = true;
  stallCleanupEntry(runner, { roomId: room.id, botId: bot.id, entry, ageMs: 361_000 });
  const res = await runPromise;
  assert.equal(res.ok, false);
  const msg = store.listMessages(room.id, { limit: 50 }).find((m) => m.id === res.messageId);
  assert.equal(msg?.status, 'error', '看门狗中断后绝不能覆写成 done');
  assert.match(String(msg?.error), /心跳断了：361 秒没动静/, `不能被覆写成「已终止」：${msg?.error}`);
  assert.equal(msg?.meta?.interrupted, undefined);
  assert.ok(String(msg?.text).includes('断流前已输出内容'), `半截正文也应保留：${msg?.text}`);
});

await test('★ P2 正向对照：用户主动插话打断且已有正文 → 仍保持 done + meta.interrupted', async () => {
  let partialSent = false;
  const { runner, room, lead, leadSession } = setupGroup([
    async ({ emit, session: s }) => {
      begin(emit);
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '用户插话前已写出的结论' } });
      partialSent = true;
      while (!s.aborted) await sleep(10);
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    },
  ]);
  const events = [];
  const onEvent = (ev) => events.push(ev);
  runner.bus.on('event', onEvent);
  const entry = runner.sessions.get(`${room.id}:${lead.id}`);
  const runPromise = runner.run(room.id, lead.id, '被打断的任务', { groupTurn: true, meta: { text: '先写方案' } });
  await waitFor(() => partialSent && Boolean(entry.liveMsgId), 2000);
  interruptRoundForUser(runner, room.id);
  const res = await runPromise;
  runner.bus.off('event', onEvent);
  const msg = store.listMessages(room.id, { limit: 50 }).find((m) => m.id === res.messageId);
  assert.equal(msg?.status, 'done');
  assert.equal(msg?.error, null);
  assert.equal(msg?.meta?.interrupted, true);
  assert.ok(String(msg?.text).includes('用户插话前已写出的结论'));
  assert.equal(events.some((ev) => ev.t === 'msg.error' && ev.msgId === res.messageId), false, '保留为 done 的打断气泡不该再发 msg.error');
  assert.equal(leadSession.aborted, true);
});

await test('★ v2.0.2 群聊想好了再说：工具前过程念白不进正文，干活期间不发 msg.delta', async () => {
  const { runner, room, fe } = setupGroup([], {
    memberScript: [
      async ({ emit }) => {
        begin(emit);
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '我先只读复核现有方案和目录…' } });
        emit({
          type: 'message_end',
          message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: '我先只读复核现有方案和目录…' }, { type: 'toolCall', name: 'read' }] },
        });
        await work(emit, { name: 'read' });
        begin(emit);
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'W5 复核完了，5 份全 failed，详见成员基金研究复核.md。' } });
        await sleep(100);
        emit({
          type: 'message_end',
          message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'W5 复核完了，5 份全 failed，详见成员基金研究复核.md。' }] },
        });
      },
    ],
  });
  const events = [];
  const onEvent = (ev) => events.push(ev);
  runner.bus.on('event', onEvent);
  const res = await runner.run(room.id, fe.id, '群聊复核', { groupTurn: true, meta: { text: '复核 W5' } });
  runner.bus.off('event', onEvent);
  assert.equal(res.ok, true, res.error);
  assert.equal(events.filter((ev) => ev.t === 'msg.delta' && ev.roomId === room.id).length, 0, '群聊过程与写完前绝不往聊天窗推 msg.delta');
  assert.equal(events.some((ev) => ev.t === 'msg.steps'), true, '工具进度照常进底部状态栏');
  assert.equal(res.text, 'W5 复核完了，5 份全 failed，详见成员基金研究复核.md。');
  assert.equal(res.text.includes('我先只读复核'), false, '工具前过程念白必须剥离');
  const msg = store.listMessages(room.id, { limit: 20 }).find((m) => m.id === res.messageId);
  assert.equal(msg?.text, 'W5 复核完了，5 份全 failed，详见成员基金研究复核.md。');
});

await test('★ v2.0.2 并发群聊按想好发出的先后落位：慢想完的排在先发完的后面', async () => {
  const { runner, room, lead, fe } = setupGroup(
    [
      async ({ emit }) => {
        begin(emit);
        await work(emit, { name: 'read', ms: 90 });
        begin(emit);
        reply(emit, '负责人慢想完后发');
      },
    ],
    {
      memberScript: [
        async ({ emit }) => {
          begin(emit);
          await work(emit, { name: 'read', ms: 10 });
          begin(emit);
          reply(emit, '成员先想完先发');
        },
      ],
    },
  );
  const pSlow = runner.run(room.id, lead.id, 'A', { groupTurn: true, meta: { text: '大家并行看下' } });
  await sleep(15);
  const pFast = runner.run(room.id, fe.id, 'B', { groupTurn: true, meta: { text: '大家并行看下' } });
  const [rSlow, rFast] = await Promise.all([pSlow, pFast]);
  assert.equal(rSlow.ok, true, rSlow.error);
  assert.equal(rFast.ok, true, rFast.error);
  const msgs = store.listMessages(room.id, { limit: 20 });
  const idxFast = msgs.findIndex((m) => m.id === rFast.messageId);
  const idxSlow = msgs.findIndex((m) => m.id === rSlow.messageId);
  assert.ok(idxFast >= 0 && idxSlow > idxFast, `先想完发出的应排在前面（fast=${idxFast}, slow=${idxSlow}）`);
});

await test('★ v2.0.2 私聊保留流式，但同样剥离工具前的「我先读一下…」念白', async () => {
  const { runner, room, bot } = setup([
    async ({ emit }) => {
      begin(emit);
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '我先读一下配置文件…' } });
      emit({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: '我先读一下配置文件…' }, { type: 'toolCall', name: 'read' }] },
      });
      await work(emit, { name: 'read' });
      begin(emit);
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '配置在 config.js 第 12 行。' } });
      await sleep(100);
      emit({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '配置在 config.js 第 12 行。' }] },
      });
    },
  ]);
  const events = [];
  const onEvent = (ev) => events.push(ev);
  runner.bus.on('event', onEvent);
  const res = await runner.run(room.id, bot.id, '配置在哪一行');
  runner.bus.off('event', onEvent);
  assert.equal(res.ok, true, res.error);
  assert.equal(events.some((ev) => ev.t === 'msg.delta'), true, '私聊最终回复必须照常流式');
  assert.equal(lastBotText(room), '配置在 config.js 第 12 行。');
  assert.equal(lastBotText(room).includes('我先读一下'), false);
});

await test('★ syncManagedTools：非受管摘掉 6 个受管工具且幂等，受管恢复并保留动态 MCP 工具', () => {
  let active = ['read', 'bash', ...MANAGED_ONLY_TOOLS];
  let setCalls = 0;
  const session = {
    getActiveToolNames: () => [...active],
    setActiveToolsByName: (names) => { setCalls += 1; active = [...names]; },
  };
  const entry = {};
  assert.equal(syncManagedTools(session, entry, { managed: false }), true);
  assert.equal(setCalls, 1);
  assert.deepEqual(active, ['read', 'bash']);
  // 连续非受管轮次不重复触发 setActiveToolsByName（保提示词缓存）
  assert.equal(syncManagedTools(session, entry, { managed: false }), false);
  assert.equal(setCalls, 1);
  // 期间动态挂载了 MCP 工具，切回受管时不能丢
  active.push('mcp__fs__list');
  assert.equal(syncManagedTools(session, entry, { managed: true }), true);
  assert.equal(setCalls, 2);
  assert.equal(active.includes('mcp__fs__list'), true);
  for (const name of MANAGED_ONLY_TOOLS) assert.equal(active.includes(name), true);
  assert.equal(syncManagedTools(session, entry, { managed: true }), false);
  assert.equal(setCalls, 2);
});

await test('★ turn-draft：交付类工具前的正文保留，普通工具仍按过程念白清掉', () => {
  // (1) 我先读一下 → read → 完整结论 A → task_report → 空后续
  const d1 = createTurnDraft();
  d1.onMessageStart();
  d1.onTextDelta('我先读一下');
  d1.onMessageEnd({
    text: '我先读一下',
    message: { stopReason: 'toolUse', content: [{ type: 'text', text: '我先读一下' }, { type: 'toolCall', name: 'read' }] },
  });
  d1.onToolStart('read');
  d1.onMessageStart();
  d1.onTextDelta('完整结论 A');
  d1.onMessageEnd({
    text: '完整结论 A',
    message: { stopReason: 'toolUse', content: [{ type: 'text', text: '完整结论 A' }, { type: 'toolCall', name: 'task_report' }] },
  });
  d1.onToolStart('task_report');
  assert.equal(d1.finalText(), '完整结论 A', '交卷前的完整结论必须留在最终正文里');
  assert.equal(d1.fallbackText().includes('我先读一下'), true, '过程念白仍留在 fallback 里供排查');

  // (2) 完整结论 A → task_report → 已同步：前面的完整结论不被后面一句短话覆盖
  const d2 = createTurnDraft();
  d2.onMessageStart();
  d2.onTextDelta('完整结论 A');
  d2.onMessageEnd({ text: '完整结论 A', message: { stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'task_report' }] } });
  d2.onToolStart('task_report');
  d2.onMessageStart();
  d2.onTextDelta('已同步');
  d2.onMessageEnd({ text: '已同步', message: { stopReason: 'stop', content: [{ type: 'text', text: '已同步' }] } });
  assert.equal(d2.finalText(), '完整结论 A\n\n已同步');

  // (3) 先试交 → task_report → read → 修正结论 B：后续普通工具仍会清掉前文
  const d3 = createTurnDraft();
  d3.onMessageStart();
  d3.onTextDelta('先试交');
  d3.onMessageEnd({ text: '先试交', message: { stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'task_report' }] } });
  d3.onToolStart('task_report');
  d3.onToolStart('read');
  d3.onMessageStart();
  d3.onTextDelta('修正结论 B');
  d3.onMessageEnd({ text: '修正结论 B', message: { stopReason: 'stop', content: [{ type: 'text', text: '修正结论 B' }] } });
  assert.equal(d3.finalText(), '修正结论 B', '后面又用普通工具干活，前面的结论按过程念白清掉');

  // (4) 同一条消息混入普通工具（read + task_report）仍是中间回合；纯交付工具才算最终发言
  assert.equal(isToolUseAssistantMessage({
    content: [{ type: 'toolCall', name: 'read' }, { type: 'toolCall', name: 'task_report' }],
  }), true, '[read, task_report] 混入普通工具 → 中间回合');
  assert.equal(isToolUseAssistantMessage({ content: [{ type: 'tool_use', name: 'task_report' }] }), false);
  assert.equal(isToolUseAssistantMessage({ stopReason: 'toolUse' }), true, '没有工具块时回退看 stopReason');

  // (5) mock 先发 tool_execution_start 再发 message_end：buffer 收进正文且不会重复入账
  const d4 = createTurnDraft();
  d4.onMessageStart();
  d4.onTextDelta('收到，已交卷');
  d4.onToolStart('task_report');
  d4.onMessageEnd({ text: '收到，已交卷', message: { stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'task_report' }] } });
  assert.equal(d4.finalText(), '收到，已交卷');
});

await test('★ 受管轮次：先写完整结论再 task_report（无后续正文）→ 不进空回复兜底，气泡保留结论', async () => {
  const conclusion = '完整结论 A：3 份材料都核对完了，差异只在第 2 节。';
  let runnerRef = null;
  const { runner, room, lead, leadSession } = setupGroup([
    async ({ emit }) => {
      begin(emit);
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: conclusion } });
      emit({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'text', text: conclusion }, { type: 'toolCall', name: 'task_report' }],
        },
      });
      await work(emit, { name: 'task_report', args: { phase: 'apply_completion' } });
      // 模拟 task_report 工具的 execute：把「申请完成」真的上报给本轮的收集器（否则续跑守卫会催）
      runnerRef.collectReport(room.id, lead.id, { phase: 'apply_completion', done: ['结论已交'] });
    },
  ]);
  runnerRef = runner;
  const out = await runGroupManaged({ runner, room, lead, bot: lead, text: '把结论交一下' });
  assert.equal(out.ok, true, out.text);
  assert.equal(leadSession.calls.length, 1, '已有完整正文 → 不该再为空回复兜底叫第二次模型');
  assert.equal(lastBotText(room), conclusion, '气泡里必须是完整结论（不能被清空或换成短话）');
});

// ---------------------------------------------------------------------------
// 6. 负责人「正文 @ 完同事还继续自转」：先提醒收尾，仍自转就主动收口
// ---------------------------------------------------------------------------

await test('d. 负责人派活后自转：第 1 次 steer 收尾提醒，第 3 轮主动收口（ok=true / stepCapHit=false）', async () => {
  const toolReply = (emit, text, name = 'read') => emit({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text }, { type: 'toolCall', name }], stopReason: 'toolUse' },
  });
  let mention = '';
  const { runner, lead, fe, room, leadSession } = setupGroup([
    // 一次 prompt 内连走三拍：① 正文 @ 同事 + 调工具，② 收到提醒仍自转，③ 被主动收口
    async ({ emit, session }) => {
      mention = `@${fe.name} 先做登录页的 UI`;
      begin(emit);
      toolReply(emit, mention);
      begin(emit);
      toolReply(emit, '再看一眼接口文档', 'read');
      begin(emit);
      // 第 3 拍 message_start 时守卫已主动收口并 abort → 模拟 SDK 抛 AbortError
      if (session.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      toolReply(emit, '再改一处', 'edit');
    },
  ]);
  const res = await runner.run(room.id, lead.id, '把登录页改一下', { groupTurn: true, meta: { text: '把登录页改一下' } });

  assert.equal(leadSession.steers.length >= 1, true, '第一次必须 steer 提醒它收尾');
  assert.match(leadSession.steers[0], /立刻停止调用工具/);
  assert.equal(leadSession.aborted, true, '连续自转必须主动 abort 收口');
  assert.equal(res.ok, true, '派活收口按成功结算');
  // stepCapHit 这个事实只在受管尝试里由 adaptRunOutcome 透出；非受管轮次不上报 ——
  // 这里守的是「不能被当成步数上限」：既没有该标志，也没有那条尾巴。
  assert.notEqual(res.stepCapHit, true, '不是步数上限，不能带 step-cap 语义');
  const body = lastBotText(room);
  assert.ok(body.includes(mention), `派活正文必须发出去：${body}`);
  assert.ok(!body.includes('已达到本轮步数上限'), '派活收口不能拼步数上限尾巴');
});
// ---------------------------------------------------------------------------
// 3b. 软截止硬中断（这一段跑满单段上限）：不是模型故障
// ---------------------------------------------------------------------------

await test('★ 硬中断·非受管有产出 → 复用让出续段，不红字报错', async () => {
  const { runner, room, bot } = setup([
    async ({ emit }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'npm run build' } });
      await sleep(300); // 工具还在跑，被硬中断
      reply(emit, '构建还在跑');
    },
  ], { runTimeoutMs: 40, turnGraceMs: 0, autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '把构建跑完');
  assert.equal(res.ok, true, res.error);
  assert.equal(res.continuation?.reason, 'time', '要复用「让出续段」接着跑，而不是报错重试');
  assert.ok(!/模型请求超时/.test(res.error ?? ''), '文案不能伪装成上游超时');
});

await test('★ 硬中断·关掉续段 → 如实报错「这一段跑满 … 分钟」，不算模型超时', async () => {
  const { runner, room, bot } = setup([
    async ({ emit }) => {
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'npm run build' } });
      await sleep(300);
      reply(emit, '构建还在跑');
    },
  ], { runTimeoutMs: 40, turnGraceMs: 0, autoContinueMax: 0 });
  const res = await runner.run(room.id, bot.id, '把构建跑完');
  assert.equal(res.ok, false);
  assert.match(res.error, /这一段跑满 \d+ 分钟/);
  assert.ok(!/模型请求超时/.test(res.error), '不能伪装成上游超时（那会被重试与熔断误伤）');
  assert.equal(res.timedOut ?? false, false, 'sliceHardCap 不是 timedOut');
});

await test('★ 硬中断·零产出（没调工具也没正文）→ 文案说「未能收口」', async () => {
  const { runner, room, bot } = setup([
    async () => { await sleep(300); },
  ], { runTimeoutMs: 40, turnGraceMs: 0, autoContinueMax: 5 });
  const res = await runner.run(room.id, bot.id, '想个方案');
  assert.equal(res.ok, false);
  assert.match(res.error, /未能收口/);
});

await test('★ 受管群轮端到端：执行器标 delivered，游标只推进到送进提示的水位', async () => {
  const { runner, room, lead } = setupGroup([
    async ({ emit }) => {
      begin(emit);
      // 执行期间用户又补了一句：下一轮必须还读得到
      store.appendMessage({ roomId: room.id, authorType: 'user', text: '执行期间补充：要带表头', status: 'done' });
      reply(emit, '收到，按计划推进');
    },
  ]);
  const before = store.appendMessage({ roomId: room.id, authorType: 'user', text: '开工前的要求', status: 'done' });
  seq += 1;
  const id = `tr_wm_${seq}`;
  const built = createTaskRun({
    id, requestId: `rq_wm_${seq}`, requesterId: 'local', at: Date.now(),
    origin: { roomId: room.id },
    owner: { leadBotId: lead.id, roomKind: 'group', departmentId: room.id },
    budget: { maxRuns: null },
    goal: { requirement: '做导出', verification: [{ id: 'c1', kind: 'expert', description: '已交付' }] },
  });
  assert.equal(built.ok, true, built.text);
  await store.taskRuns.acceptRequest({ requesterId: 'local', requestId: `rq_wm_${seq}`, fingerprint: `fp_wm_${seq}`, build: () => built.taskRun, at: Date.now() });
  const attemptId = `a_${id}_1`;
  let raw = null;
  await runManagedAttempt({
    taskRuns: store.taskRuns, taskRun: store.taskRuns.read(id).taskRun, taskRunId: id, attemptId, botId: lead.id, revision: 1,
    settleEvent: async (event) => {
      const out = await store.taskRuns.mutate(id, {
        mutate: (cur) => {
          const reduced = reduceTaskRun(cur, { ...event, sequence: cur.sequence + 1 });
          return reduced.ok ? reduced.taskRun : { __reject: reduced };
        },
      });
      return out.ok ? { ok: true, taskRun: out.taskRun } : { ok: false, code: out.code, text: out.text };
    },
    execute: async () => {
      raw = await runner.runRound(room.id, {
        openerText: '任务目标：做导出', kickoff: true,
        managedContext: { taskRunId: id, revision: 1, attemptId, botId: lead.id },
      });
      return raw;
    },
  });
  assert.equal(raw?.delivered, true, `执行器要标 delivered，实际 ${JSON.stringify(raw && { ok: raw.ok, code: raw.code })}`);
  assert.equal(store.seenCursor(room.id, lead.id), before.id, '游标只推进到开跑时送进提示的那一条');
  const { transcriptFor } = await import(src('group-prompt.js'));
  assert.ok(transcriptFor(room.id, lead.id).some((m) => /执行期间补充/.test(m.text)), '执行期间的新消息下一轮还要在');
});

for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`长任务单轮：${results.length - failed.length}/${results.length} 通过`);
clearTimeout(store.saveTimer);
setTimeout(() => {
  try { fs.rmSync(fixture, { recursive: true, force: true }); } catch {}
  process.exit(failed.length ? 1 : 0);
}, 50);
