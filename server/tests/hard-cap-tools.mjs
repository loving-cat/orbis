/**
 * 软截止硬中断「工具还在跑」的续段闸门（v2.1.4）。
 *   node tests/hard-cap-tools.mjs
 *
 * 守的是 dda5c1b 留下的一个坑：`SLICE_HARD_CAP` 一律走自动续段，于是前台长驻命令
 * （dev server / watch / 等输入）每一段都跑满，会一路续到 `autoContinueMax`
 * （私聊 12 段 ≈6h、群聊 15 段）。现在改成：
 *   · 首次命中（hardCapToolStreak === 0）→ 只续 1 段，并在续段 prompt 里要求改用 run_background；
 *   · 二次命中（hardCapToolStreak >= 1）→ 不再自动续，落一条说清原因的失败气泡；
 *   · 硬中断仍然**不计入模型熔断**（kind 恒为 slice-hard-cap），正常非工具硬中断行为不变。
 *
 * 手法：假会话的 `prompt()` 直接抛带 `code: 'SLICE_HARD_CAP'` 的错误（等价于缩时复现
 * 「一段跑满但命令永不结束」），不真的睡满一分钟。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-hard-cap-'));
fs.mkdirSync(path.join(fixture, 'workspace'), { recursive: true });
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
  ORBIS_TASK_INTAKE: '0',
  ORBIS_AUTO_ATTACH: '0',
  ORBIS_AUTO_ATTACH_FILES: '0',
});
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
globalThis.fetch = () => { throw new Error('test forbids network'); };

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { PiRunner } = await import(src('pi-runner.js'));
const { executeTurn } = await import(src('runner/turn-executor.js'));
const { modelFailure } = await import(src('model-reply.js'));
const { hardCapToolHint, scheduleDmContinuation } = await import(src('runner/turn-slicing.js'));
const { decideRetry, isRecoverableFailure } = await import(src('retry-policy.js'));
const { isCircuitFailure } = await import(src('circuit-breaker.js'));

const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    pass++;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err?.stack || err}`);
    fail++;
  }
}

/**
 * 假 runner + 一只 bot + 它的私聊。
 * `autoContinueMax` 保持默认（12），这样「有没有被限成 1 段」才测得出来。
 */
function plainRunner({ autoContinueMax = 12, group = false } = {}) {
  const bot = store.createBot({ name: `长命令${Math.random().toString(36).slice(2, 6)}`, persona: '测试' });
  const room = group ? store.createGroup({ name: '长命令测试部门', botIds: [bot.id] }) : store.ensureDm(bot.id);
  const runner = new PiRunner();
  runner.model = model;
  runner.modelRuntime = { completeSimple: async () => ({ role: 'assistant', content: [] }) };
  runner.config = {
    ...runner.config,
    runSlotWaitMs: 0,
    maxConcurrentRuns: 0,
    abortGraceMs: 40,
    sessionBuildTimeoutMs: 40,
    autoContinueMax,
  };
  return { runner, bot, room };
}

/** 一段「跑满但命令永不结束」的假会话：prompt() 直接抛 SLICE_HARD_CAP。 */
function hardCapSession(bot, { toolsActive = true, elapsedSec = 300 } = {}) {
  const err = Object.assign(new Error(`这一段跑满 ${Math.round(elapsedSec / 60)} 分钟，工具仍在执行`), {
    code: 'SLICE_HARD_CAP', sliceHardCap: true, toolsActive, elapsedSec,
  });
  return {
    bot,
    busy: false,
    session: {
      model,
      subscribe() { return () => {}; },
      dispose() {},
      async abort() {},
      async prompt() { throw err; },
    },
  };
}

const bubbleOf = (roomId) => store.listMessages(roomId, { limit: 30 })
  .filter((m) => m.authorType === 'bot').pop();

// ---------------------------------------------------------------------------
// (1) 分类层不能再把 toolsActive / elapsedSec 丢掉
// ---------------------------------------------------------------------------
await test('(1) modelFailure 的 slice-hard-cap 分类带出 toolsActive 与 elapsedSec', () => {
  const err = Object.assign(new Error('这一段跑满 5 分钟，工具仍在执行'), {
    code: 'SLICE_HARD_CAP', sliceHardCap: true, toolsActive: true, elapsedSec: 300,
  });
  const failure = modelFailure(err);
  assert.equal(failure.sliceHardCap, true);
  assert.equal(failure.toolsActive, true, 'toolsActive 丢了，上层就没法限续段次数');
  assert.equal(failure.elapsedSec, 300);
  assert.equal(failure.timedOut, false, '硬中断不是上游超时');
});

await test('(2) 普通硬中断（工具不在跑）不带 toolsActive，续段提示里也不提 run_background', () => {
  const failure = modelFailure(Object.assign(new Error('这一段跑满 5 分钟未能收口'), {
    code: 'SLICE_HARD_CAP', sliceHardCap: true, elapsedSec: 300,
  }));
  assert.equal(failure.toolsActive, false);
  assert.equal(/run_background/.test(hardCapToolHint(failure.elapsedSec)), true, '提示文案本身是共用的');
});

// ---------------------------------------------------------------------------
// (3) 首次命中：只续 1 段，并把「改用 run_background」带进续段
// ---------------------------------------------------------------------------
await test('(3) 私聊首次命中 → 续 1 段、prompt 提示 run_background、hardCapToolStreak=1', async () => {
  const { runner, bot, room } = plainRunner();
  const entry = hardCapSession(bot);
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  const out = await executeTurn(runner, room.id, bot.id, '起个 dev server 看看');
  assert.equal(out.ok, true, '首次命中要当成"让出续段"，不是失败');
  assert.ok(out.continuation, '必须给出续段计划');
  assert.equal(out.continuation.hardCapToolStreak, 1, '续段计数必须置 1，否则下一段又永远续下去');
  assert.match(String(out.continuation.prompt), /run_background/,
    '续段 prompt 必须明确要求改用后台运行，否则模型会再跑一遍同一条命令');
  assert.equal(out.continuation.reason, 'time');
  // 没吐出正文的让出续段会把占位气泡静默删掉（settleTurnExit 的既有行为），
  // 这里只守「不许被标成 error」。
  const bubble = bubbleOf(room.id);
  assert.notEqual(bubble?.status, 'error', '让出续段不是失败');
  assert.equal(entry.busy, false);
});

await test('(4) 群聊首次命中 → 同样只续 1 段并带同一句提示', async () => {
  const { runner, bot, room } = plainRunner({ group: true });
  const entry = hardCapSession(bot);
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  const out = await executeTurn(runner, room.id, bot.id, '后台跑个 watch', { groupTurn: true });
  assert.equal(out.ok, true);
  assert.equal(out.continuation?.hardCapToolStreak, 1);
  assert.match(String(out.continuation?.prompt), /run_background/);
});

// ---------------------------------------------------------------------------
// (5) 二次命中：不再自动续段，落一条说清原因的可见失败气泡
// ---------------------------------------------------------------------------
await test('(5) 私聊二次命中 → 不续段、气泡说清「连续两次跑满」且给出 run_background', async () => {
  const { runner, bot, room } = plainRunner();
  const entry = hardCapSession(bot);
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  const out = await executeTurn(runner, room.id, bot.id, '接着跑', { meta: { hardCapToolStreak: 1 } });
  assert.equal(out.ok, false, '第二次命中必须停下来');
  assert.equal(out.continuation, undefined, '不许再给出续段计划（否则会一路续到 12 段）');
  const bubble = bubbleOf(room.id);
  assert.equal(bubble?.status, 'error');
  assert.match(String(bubble?.error), /连续两次跑满/);
  assert.match(String(bubble?.error), /run_background/);
  assert.equal(entry.busy, false);
});

await test('(6) 群聊二次命中 → 同样停下，不留续段', async () => {
  const { runner, bot, room } = plainRunner({ group: true });
  const entry = hardCapSession(bot);
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  const out = await executeTurn(runner, room.id, bot.id, '接着跑', {
    groupTurn: true, meta: { hardCapToolStreak: 1 },
  });
  assert.equal(out.ok, false);
  assert.equal(out.continuation, undefined);
  assert.match(String(bubbleOf(room.id)?.error), /连续两次跑满/);
});

// ---------------------------------------------------------------------------
// (7) 熔断与统计：两次都记 slice-hard-cap，不计成 stall / error
// ---------------------------------------------------------------------------
await test('(7) 两次命中都记 kind=slice-hard-cap，不计入模型熔断', async () => {
  const { runner, bot, room } = plainRunner();
  const kinds = [];
  const realRecordRun = runner.recordRun.bind(runner);
  runner.recordRun = (info) => { kinds.push(info.kind); return realRecordRun(info); };

  runner.sessions.set(`${room.id}:${bot.id}`, hardCapSession(bot));
  await executeTurn(runner, room.id, bot.id, '第一段');
  runner.sessions.delete(`${room.id}:${bot.id}`);
  runner.sessions.set(`${room.id}:${bot.id}`, hardCapSession(bot));
  await executeTurn(runner, room.id, bot.id, '第二段', { meta: { hardCapToolStreak: 1 } });

  assert.deepEqual(kinds, ['slice-hard-cap', 'slice-hard-cap'],
    '硬中断既不是 stall 也不是 error —— 记错会让模型被误熔断');
});

// ---------------------------------------------------------------------------
// (9) 私聊续段真的把提示与计数带进下一轮（runner.run 的入参）
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// (8) afterFiles 必须取 changes() 刚拍完的那一份（按值传会固定成 null）
// ---------------------------------------------------------------------------
await test('(8) 续段回传的 beforeFiles 滚动到本段结束后的快照（不是 null、也不是开跑前的旧快照）', async () => {
  const { runner, bot, room } = plainRunner();
  const ws = process.env.ORBIS_WORKSPACE;
  const newFile = path.join(ws, `seg-${Date.now()}.js`);
  const err = Object.assign(new Error('这一段跑满 5 分钟，工具仍在执行'), {
    code: 'SLICE_HARD_CAP', sliceHardCap: true, toolsActive: true, elapsedSec: 300,
  });
  let onEvent = null;
  const entry = {
    bot,
    busy: false,
    session: {
      model,
      subscribe(fn) { onEvent = fn; return () => {}; },
      dispose() {},
      async abort() {},
      async prompt() {
        // 本段里真的改动了工作区：afterFiles 必须拍到它
        fs.writeFileSync(newFile, 'module.exports = 1;\n');
        onEvent?.({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '先把这一段写下来' } });
        throw err;
      },
    },
  };
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  const out = await executeTurn(runner, room.id, bot.id, '改点东西');
  assert.equal(out.ok, true, '有可见正文的让出续段算成功');
  assert.ok(out.continuation, '必须有续段计划');
  assert.ok(out.beforeFiles, 'beforeFiles 不能是 null（按值传就是 null —— 下一段会从零算）');
  const keys = [...out.beforeFiles.keys()].map((k) => String(k).replace(/\\/g, '/'));
  assert.ok(keys.some((k) => k.endsWith(path.basename(newFile))),
    `下一段基线必须是本段结束时的快照（实际 ${keys.slice(0, 3).join(', ')}…）`);
  fs.rmSync(newFile, { force: true });
});

// ---------------------------------------------------------------------------
// (7b) 真实软截止硬中断：timedOut=true 也不许记 stall / 标超时 / 触发重试
// ---------------------------------------------------------------------------
await test('(7b) 真实软截止（timeoutMs 到点强退，timedOut=true）二次命中：不记 stall、不标超时、不重试、不进熔断', async () => {
  const { runner, bot, room } = plainRunner();
  // 软截止 40ms、宽限 10ms、硬上限 80ms：走真实 softDeadlineTimeout 那条路
  runner.config = { ...runner.config, turnGraceMs: 10, turnHardMaxMs: 80 };
  let onEvent = null;
  const entry = {
    bot,
    busy: false,
    session: {
      model,
      subscribe(fn) { onEvent = fn; return () => {}; },
      dispose() {},
      async abort() {},
      async prompt() {
        // 真的开了一个工具（前台命令）：entry.toolsRunning 由执行器自己记，硬中断会带 toolsActive=true
        onEvent?.({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'npm run dev' } });
        await new Promise(() => {}); // 命令永不结束
      },
    },
  };
  runner.sessions.set(`${room.id}:${bot.id}`, entry);

  let timing = null;
  const kinds = [];
  const realRecordRun = runner.recordRun.bind(runner);
  runner.recordRun = (info) => { kinds.push(info.kind); timing = info.timing; return realRecordRun(info); };

  const out = await executeTurn(runner, room.id, bot.id, '跑个 dev server', {
    timeoutMs: 40, meta: { hardCapToolStreak: 1 },
  });

  assert.equal(out.ok, false, '二次命中必须停下');
  assert.equal(out.continuation, undefined, '不许再续段');
  // ★ 非受管轮次（私聊）的 attempt **原样返回** payload，facts（timedOut/cancelled…）
  //   只给推进器用、不会出现在返回值里 —— 所以这里守的是"没有被标成超时"
  //   （真超时那条路会让下面 failKinds 出现 stall、decideRetry 走重试）。
  assert.notEqual(out.timedOut, true, '软截止硬中断不是上游超时（attempt 不许标 timedOut）');
  assert.equal(kinds.at(-1), 'slice-hard-cap', 'recordRun 的 kind 必须是 slice-hard-cap');
  const failKinds = timing?.failKinds ?? {};
  assert.equal(failKinds.stall, undefined, `failKinds 不许出现 stall（实际 ${JSON.stringify(failKinds)}）`);
  assert.equal(failKinds['slice-hard-cap'], 1, '应当记一次 slice-hard-cap');

  const stopText = String(out.error ?? '');
  assert.match(stopText, /连续两次跑满单段上限/);
  assert.equal(decideRetry({ error: stopText, attempt: 1 }).retry, false, '二次硬中断不许重试');
  assert.equal(isRecoverableFailure({ error: stopText }), false, '不许被当成可恢复失败');
  assert.equal(isCircuitFailure({ kind: 'slice-hard-cap' }), false, '软截止不是链路故障，不进熔断');
});

await test('(9) scheduleDmContinuation 把提示拼在续段 prompt 前、meta 带计数', async () => {
  const calls = [];
  const runner = {
    config: { autoContinueMax: 12 },
    store: { getBot: () => ({ name: '夹具' }), appendMessage() {} },
    aborting: new Set(),
    directDeliveryEpochs: new Map(),
    requestQueues: new Map(),
    mergeQueue: { hasPending: () => false },
    isBusy: () => false,
    run: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); },
  };
  const hint = hardCapToolHint(600);
  const scheduled = scheduleDmContinuation(runner, 'r1', 'b1', {
    n: 1, reason: 'time', delayMs: 0, prompt: hint, hardCapToolStreak: 1,
  });
  assert.equal(scheduled, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 1, '续段必须真的开跑');
  const [roomId, botId, prompt, options] = calls[0];
  assert.equal(roomId, 'r1');
  assert.equal(botId, 'b1');
  assert.ok(prompt.startsWith(hint), '提示要排在续段 prompt 前面，模型第一眼就看见');
  assert.match(prompt, /接着/);
  assert.equal(options.meta.hardCapToolStreak, 1);
  assert.equal(options.meta.continuation, 1);
});

await test('(10) 普通续段（时限到点但工具没在跑）不带计数与提示', async () => {
  const calls = [];
  const runner = {
    config: { autoContinueMax: 12 },
    store: { getBot: () => ({ name: '夹具' }), appendMessage() {} },
    aborting: new Set(),
    directDeliveryEpochs: new Map(),
    requestQueues: new Map(),
    mergeQueue: { hasPending: () => false },
    isBusy: () => false,
    run: (...args) => { calls.push(args); return Promise.resolve({ ok: true }); },
  };
  scheduleDmContinuation(runner, 'r1', 'b1', { n: 2, reason: 'time', delayMs: 0 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 1);
  assert.match(calls[0][2], /接着/);
  assert.equal(/run_background/.test(calls[0][2]), false, '普通续段不该有后台运行提示');
  assert.equal(calls[0][3].meta.hardCapToolStreak, undefined, '普通续段不带计数（自动归零）');
});

// ---------------------------------------------------------------------------
// (11) 群聊侧接线（源码守卫）：续段要把提示与计数带进队列项、并在拼 prompt 时用上
// ---------------------------------------------------------------------------
await test('(11) 群聊编排器把 res.continuation 的提示与计数带进续段队列项', () => {
  const text = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'runner', 'group-orchestrator.js'), 'utf8');
  assert.match(text, /hardCapPrompt: res\.continuation\?\.prompt \?\? ''/, '队列项要带上提示');
  assert.match(text, /hardCapToolStreak: Number\(res\.continuation\?\.hardCapToolStreak \?\? 0\) \|\| 0/,
    '队列项要带上计数，否则下一段又从头续');
  const decorator = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'runner', 'bystander-catchup.js'), 'utf8');
  assert.match(text, /decorateGroupPrompt\(prompt,\s*\{[\s\S]*hardCapPrompt: item\.hardCapPrompt/, '拼 prompt 时要把提示交给 decorateGroupPrompt');
  assert.match(decorator, /if \(hardCapPrompt\) out = `\$\{hardCapPrompt\}/, 'decorateGroupPrompt 要把硬中断提示前置');
  assert.match(text, /\.\.\.\(item\.hardCapToolStreak > 0 \? \{ hardCapToolStreak: item\.hardCapToolStreak \} : \{\}\)/,
    'runner.run 的 meta 要透传计数');
});

console.log(`\n${pass}/${pass + fail} 通过`);
if (fail > 0) process.exitCode = 1;
