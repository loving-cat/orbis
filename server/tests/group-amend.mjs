/** 群聊补充的寻址、回执和执行轮交错回归。仅使用临时数据和替身会话。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-group-amend-'));
Object.assign(process.env, {
  HOME: dir, ORBIS_HOME: path.join(dir, 'data'), ORBIS_WORKSPACE: path.join(dir, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(dir, 'agent'), ORBIS_FULL_DUPLEX: '1', ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0', ORBIS_WATCH_CHANGES: '0', ORBIS_AUTO_ATTACH: '0', ORBIS_AUTO_ATTACH_FILES: '0',
});
fs.mkdirSync(process.env.ORBIS_WORKSPACE);
globalThis.fetch = () => { throw new Error('禁止联网'); };
const { store } = await import('../src/store.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { saveBuffer } = await import('../src/attachments.js');
const { createRequestLifecycle, openRequest } = await import('../src/coordination/task-request-gate.js');
const { createRequestReceipts } = await import('../src/tasks/task-request-receipts.js');
const { projectRequestResult } = await import('../src/tasks/task-request-result.js');
const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };
const lead = store.createBot({ name: '负责人', persona: '统筹' });
const a = store.createBot({ name: '甲', persona: '开发' });
const b = store.createBot({ name: '乙', persona: '测试' });
const requirement = '把范围收窄到 A 股，只看最近一个月';
let seq = 0;

process.once('exit', () => {
  store.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const room = store.createGroup({ name: `测试${++seq}`, botIds: [lead.id, a.id, b.id], leadBotId: lead.id });
  const runner = new PiRunner();
  runner.model = model;
  runner.fullDuplexEnabled = true;
  runner.memoryAutoDisabled = true;
  runner.config = { ...runner.config, continueGuard: false, runSlotWaitMs: 0, maxConcurrentRuns: 0 };
  const delivered = [], closed = [], interrupted = [], talk = [];
  runner.roundLocks.add(room.id);
  runner.roundQueue.set(room.id, { text: '原有队列', files: [] });
  runner.dispatchGroupRound = async (_, text) => { interrupted.push(text); };
  runner.__buildSession = async (_id, botId, opts) => {
    assert.equal(opts.talkLane, true);
    talk.push(botId);
    let emit;
    return { bot: lead, session: {
      model, subscribe(fn) { emit = fn; return () => {}; }, dispose() {}, async abort() {},
      async prompt() { emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '在跑。' }] } }); },
    } };
  };
  const restart = () => {
    const receipts = createRequestReceipts({ dir: path.join(dir, room.id), leaseMs: 0 });
    runner.setRequestLifecycle(createRequestLifecycle({ receipts, taskRuns: store.taskRuns, onTerminal: (_, out) => closed.push(out.receipt) }));
    return receipts;
  };
  const receipts = restart();
  function busy(bot, suffix = '', override = {}) {
    const key = `${room.id}:${bot.id}${suffix}`;
    const entry = {
      bot, busy: true, liveMsgId: `m_${++seq}`, turnController: new AbortController(), turnAmends: [],
      session: {
        model, async abort() { interrupted.push(key); },
        async steer(text, images) { delivered.push({ key, text, images }); return 'steered'; },
        async followUp(text, images) { delivered.push({ key, text, images, follow: true }); return 'steered'; },
        ...override,
      },
    };
    runner.sessions.set(key, entry);
    return { entry, key };
  }
  function request(text = requirement, opts = {}) {
    const params = { requesterId: 'device', requestId: `req_amend_${++seq}`, roomId: room.id, text, ...opts };
    const { scope, status } = openRequest({ receipts, ...params });
    assert.equal(status, 'new');
    const send = () => runner.send(room.id, text, { ...opts, groupScope: scope });
    const read = () => receipts.read(scope.requesterId, scope.requestId).receipt;
    return { send, read, scope, params };
  }
  function untouched() {
    assert.deepEqual(interrupted, []);
    assert.equal(runner.roundQueue.get(room.id)?.text, '原有队列');
    assert.equal(runner.aborting.has(room.id), false);
  }
  return { room, runner, receipts, restart, delivered, closed, interrupted, talk, busy, request, untouched };
}

await test('负责人闲时唯一成员收到一次完整补充，回执须区分已送达与普通回答', async () => {
  const f = setup();
  const { key } = f.busy(a);
  const req = f.request();
  const out = await req.send();
  assert.equal(out.duplex, 'amend');
  assert.equal(out.scopeHandled, true);
  assert.equal(out.steered, 'amend');
  assert.equal(f.delivered.length, 1);
  assert.equal(f.delivered[0].key, key);
  assert.ok(f.delivered[0].text.includes(requirement));
  assert.equal(req.read().stage, 'delivered');
  assert.equal(req.read().amend.botId, a.id);
  assert.equal(req.read().amend.turnKey, f.runner.sessions.get(key).liveMsgId);
  assert.equal(f.closed.length, 1);
  assert.deepEqual(f.runner.consumeSideContext(f.room.id, lead.id).items, []);
  assert.deepEqual(f.talk, []);
  f.untouched();
});

await test('点名优先于负责人，显式补充和 followUp 保留语义，包含分身和临时模型会话', async () => {
  const f = setup();
  const l = f.busy(lead, '#fb');
  const worker = f.busy(a, '#clone_first#fb');
  f.busy(b);
  await f.request('到哪步了？直接按默认值继续').send();
  await f.request('@甲 统一成蓝色', { duplexMode: 'amend' }).send();
  await f.request('@负责人 先处理蓝色', { mode: 'followUp' }).send();
  assert.deepEqual(f.delivered.map((v) => v.key), [l.key, worker.key, l.key]);
  assert.equal(f.delivered[2].follow, true);
  assert.ok(f.delivered[0].text.includes('直接按默认值继续'));
  f.untouched();
});

await test('多人、全体、点名空闲或未知成员、同人多任务都先澄清，不能猜人或重开群轮', async () => {
  const f = setup();
  f.busy(a);
  for (const prefix of ['@负责人 ', '@乙 ', '@陌生人 ', '@all ', '@甲 @乙 ']) {
    const req = f.request(prefix + requirement);
    assert.equal((await req.send()).scopeHandled, true);
    assert.equal(req.read().kind, 'clarification');
    const msg = store.listMessages(f.room.id).at(-1);
    assert.equal(msg.authorType, 'system');
    assert.match(msg.text, /未送达|尚未投递/);
  }
  f.busy(a, '#clone_second');
  const two = f.request('@甲 ' + requirement);
  await two.send();
  assert.equal(two.read().kind, 'clarification');
  f.busy(b);
  const any = f.request();
  await any.send();
  assert.equal(any.read().kind, 'clarification');
  assert.deepEqual(f.talk, []);
  assert.deepEqual(f.delivered, []);
  f.untouched();
});

await test('纯进度问答仍走旁路，新任务仍交给原群轮', async () => {
  const f = setup();
  f.busy(a, '#clone_only');
  const question = f.request('现在进度到多少了？');
  assert.equal((await question.send()).duplex, 'side_reply');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(question.read().stage, 'answered');
  assert.deepEqual(f.talk, [lead.id]);
  await f.runner.send(f.room.id, '第二轮需求，另外整理一份数据');
  assert.deepEqual(f.interrupted, ['第二轮需求，另外整理一份数据']);
  assert.deepEqual(f.delivered, []);
});

await test('仅分身忙且有图片，交给同一执行目标，保留附件', async () => {
  const f = setup();
  const { key } = f.busy(b, '#clone_only');
  const pic = saveBuffer(Buffer.from('fixture'), { name: 'spec.png', mime: 'image/png' });
  const req = f.request('补充一张图', { attachments: [pic.id] });
  const out = await req.send();
  assert.equal(out.steered, 'amend');
  assert.equal(f.delivered[0].key, key);
  assert.equal(f.delivered[0].images[0].data, Buffer.from('fixture').toString('base64'));
  assert.equal(out.userMessage.attachments[0].id, pic.id);
  f.untouched();
});

await test('构造输入时退出、压缩、换轮或替换会话，一律不向下一轮投递', async () => {
  for (const change of [
    (e) => { e.busy = false; },
    (e) => { e.compactingOnly = true; },
    (e) => { e.turnController.abort(); },
    (e) => { e.liveMsgId = 'replacement'; },
    (_, f) => { f.busy(a); },
  ]) {
    const f = setup();
    const { entry } = f.busy(a);
    f.busy(b);
    f.runner.buildInput = async (text) => { change(entry, f); return { promptText: text }; };
    const req = f.request('@甲 ' + requirement);
    const out = await req.send();
    assert.equal(out.scopeHandled, true);
    assert.equal(req.read().stage, 'failed');
    assert.equal(f.closed.length, 1);
    assert.equal(f.delivered.length, 0);
    assert.match(store.listMessages(f.room.id).at(-1).text, /未送达/);
    f.untouched();
  }
});

await test('投递失败只给当前补充反馈，不中断、不重投、不冒充已回答', async () => {
  for (const steer of [async () => false, async () => 'handled']) {
    const f = setup();
    f.busy(a, '', { steer });
    const req = f.request('@甲 ' + requirement);
    const out = await req.send();
    assert.equal(out.scopeHandled, true);
    assert.equal(req.read().stage, 'failed');
    assert.equal(projectRequestResult({ ...req.params, receipt: req.read() }).retryable, false);
    assert.equal(openRequest({ receipts: f.restart(), ...req.params }).status, 'done');
    assert.match(store.listMessages(f.room.id).at(-1).text, /未送达|未确认/);
    assert.equal(f.closed.length, 1);
    f.untouched();
  }
});

await test('同一作用域并发只能投递一次，重启保持指纹和终态，设备间独立', async () => {
  const f = setup();
  f.busy(lead);
  const req = f.request();
  await Promise.all([req.send(), req.send()]);
  assert.equal(f.delivered.length, 1);
  assert.equal(f.closed.length, 1);
  assert.equal(store.listMessages(f.room.id).filter((m) => m.authorType === 'user').length, 1);
  const receipts = f.restart();
  assert.equal(openRequest({ receipts, ...req.params }).status, 'done');
  assert.equal(openRequest({ receipts, ...req.params, text: '另一个内容' }).status, 'conflict');
  const next = openRequest({ receipts, ...req.params, requesterId: 'different' });
  assert.equal(next.status, 'new');
  await f.runner.send(f.room.id, requirement, { groupScope: next.scope });
  assert.equal(f.delivered.length, 2);
  f.untouched();
});

await test('队列接收不等于目标消费，确认只认该会话本条用户消息，重复事件不重结', async () => {
  const f = setup();
  let emit, payload;
  f.busy(a, '', {
    subscribe(fn) { emit = fn; return () => {}; },
    async steer(text) { payload = text; return 'queued'; },
  });
  const req = f.request();
  const out = await req.send();
  assert.equal(out.scopeHandled, true);
  assert.equal(out.steered, undefined);
  assert.equal(req.read().stage, 'running');
  assert.equal(req.read().amend.state, 'sending');
  assert.equal(f.closed.length, 0);
  assert.equal(openRequest({ receipts: f.restart(), ...req.params }).status, 'inflight');
  emit({ type: 'message_start', message: { role: 'assistant', content: payload } });
  emit({ type: 'message_start', message: { role: 'user', content: '另一条' } });
  assert.equal(f.closed.length, 0);
  const event = { type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: payload }] } };
  emit(event);
  emit(event);
  assert.equal(req.read().stage, 'delivered');
  assert.equal(f.closed.length, 1);
  f.untouched();
});

function authorize(f, bot) {
  const ctx = { taskRunId: `tr_test_${++seq}`, attemptId: `a_test_${++seq}`, botId: bot.id, revision: 3 };
  const run = { id: ctx.taskRunId, state: 'running', revision: ctx.revision, owner: { departmentId: f.room.id },
    attempts: [{ ...ctx, state: 'registered' }], attemptSlots: { slot: { ...ctx, phase: 'started' } } };
  f.runner.store = Object.create(store);
  Object.defineProperty(f.runner.store, 'taskRuns', { value: {
    read: (id) => id === run.id ? { status: 'found', taskRun: run } : { status: 'absent' },
  } });
  return { ctx, run };
}

await test('受管分身校验账本和任务版本，持久绑定任务、版本、尝试和泳道', async () => {
  const f = setup();
  const { entry, key } = f.busy(a, '#clone_alpha');
  const { ctx, run } = authorize(f, a);
  entry.managedContext = ctx;
  const req = f.request();
  await req.send();
  assert.equal(f.delivered.length, 1);
  assert.equal(req.read().stage, 'delivered');
  for (const [field, value] of Object.entries({ ...ctx, laneKey: key })) assert.equal(req.read().amend[field], value);
  f.runner.buildInput = async (text) => { run.revision++; return { promptText: text }; };
  const stale = f.request();
  await stale.send();
  assert.equal(f.delivered.length, 1);
  assert.equal(stale.read().stage, 'failed');
  f.untouched();
});

await test('受管执行开跑前补充可跨回执实例恢复，仅同版本同尝试在 prompt 中消费一次', async () => {
  const f = setup();
  const { ctx } = authorize(f, a);
  const { entry } = f.busy(a, '', { isStreaming: false });
  entry.managedContext = ctx;
  entry.amendPhase = 'preparing';
  const req = f.request();
  await req.send();
  assert.equal(req.read().amend.state, 'prepared');
  assert.equal(f.closed.length, 0);
  const receipts = f.restart();
  assert.equal(openRequest({ receipts, ...req.params }).status, 'inflight');
  const prompts = [];
  let emit;
  const actual = f.busy(a, '', {
    subscribe(fn) { emit = fn; return () => {}; },
    async prompt(text) {
      prompts.push(text);
      emit({ type: 'message_start', message: { role: 'user', content: text } });
      emit({ type: 'message_start', message: { role: 'assistant' } });
      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] } });
    },
  });
  f.runner.ensureSession = async () => { actual.entry.busy = true; return actual.entry; };
  const run = () => f.runner.run(f.room.id, a.id, '开始工作', { groupTurn: true, managedContext: ctx });
  const first = await run();
  assert.equal(first.ok, true, first.error);
  assert.equal(req.read().stage, 'delivered');
  assert.equal(f.closed.length, 1);
  assert.ok(prompts[0].includes(requirement));
  await run();
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[1].includes(requirement));
  assert.equal(f.delivered.length, 0);
  f.untouched();
});

await test('先入队后退出或调用异常，结果不明时重启也不允许重投', async () => {
  for (const throws of [false, true]) {
    const f = setup();
    const started = Promise.withResolvers();
    const stop = Promise.withResolvers();
    let emit;
    const { entry } = f.busy(a, '', {
      subscribe(fn) { emit = fn; return () => {}; },
      async prompt() {
        started.resolve();
        await stop.promise;
        emit({ type: 'message_end', message: { role: 'assistant', content: '结束' } });
      },
      async steer() { if (throws) throw new Error('投递结果未知'); return 'queued'; },
    });
    f.runner.ensureSession = async () => entry;
    const turn = f.runner.run(f.room.id, a.id, '执行', { groupTurn: true });
    await started.promise;
    const req = f.request();
    try { await req.send(); } finally { stop.resolve(); await turn; }
    assert.equal(req.read().amend.state, 'uncertain');
    assert.equal(entry.reloadPending, true);
    assert.equal(f.closed.length, 0);
    assert.equal(openRequest({ receipts: f.restart(), ...req.params }).status, 'inflight');
    assert.ok(store.listMessages(f.room.id).some((m) => m.authorType === 'system' && m.text.includes('未确认')));
    f.untouched();
  }
});

await test('受管启动期间显式 followUp 在原 prompt 后单独排队，不被合并或移交新尝试', async () => {
  const f = setup();
  const { ctx, run } = authorize(f, a);
  const { entry } = f.busy(a);
  entry.managedContext = ctx;
  entry.amendPhase = 'preparing';
  const req = f.request('请改成绿色', { mode: 'followUp' });
  await req.send();
  f.restart();
  const prompts = [];
  const follow = [];
  let emit;
  const work = f.busy(a, '', {
    subscribe(fn) { emit = fn; return () => {}; },
    async prompt(text) {
      prompts.push(text);
      emit({ type: 'message_start', message: { role: 'user', content: text } });
      emit({ type: 'message_end', message: { role: 'assistant', content: '完成' } });
    },
    async followUp(text) {
      follow.push(text);
      emit({ type: 'message_start', message: { role: 'user', content: text } });
      return 'queued';
    },
  });
  f.runner.ensureSession = async () => { work.entry.busy = true; return work.entry; };
  const start = async (attemptId) => {
    run.attempts[0].attemptId = run.attemptSlots.slot.attemptId = attemptId;
    await f.runner.run(f.room.id, a.id, '原任务', { groupTurn: true, managedContext: { ...ctx, attemptId } });
  };
  await start('different');
  assert.equal(follow.length, 0);
  assert.equal(req.read().amend.state, 'prepared');
  await start(ctx.attemptId);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((text) => !text.includes('改成绿色')));
  assert.equal(follow.length, 1);
  assert.ok(follow[0].includes('改成绿色'));
  assert.equal(req.read().stage, 'delivered');
  f.untouched();
});

await test('任务暂停、执行额度被结算、版本或执行人变化后不得投递', async () => {
  for (const invalidate of [
    (run) => { run.state = 'paused_user'; },
    (run) => { run.attemptSlots.slot.phase = 'settled'; },
    (run) => { run.attempts[0].botId = b.id; },
  ]) {
    const f = setup();
    const { ctx, run } = authorize(f, a);
    const { entry } = f.busy(a);
    entry.managedContext = ctx;
    f.runner.buildInput = async (text) => { invalidate(run); return { promptText: text }; };
    const req = f.request();
    await req.send();
    assert.equal(req.read().stage, 'failed');
    assert.equal(f.delivered.length, 0);
    f.untouched();
  }
});

await test('错误信封或已被新预约替代的租约不能投递，也不能收尾新租约', async () => {
  const f = setup();
  f.busy(a);
  const req = f.request();
  await assert.rejects(f.runner.send(f.room.id, '补充别的内容', { groupScope: req.scope }));
  await assert.rejects(f.runner.send(f.room.id, requirement, { mode: 'followUp', groupScope: req.scope }));
  const newer = openRequest({ receipts: f.receipts, ...req.params });
  assert.equal(newer.status, 'new');
  await assert.rejects(req.send());
  f.runner.requestLifecycle.close(req.scope, new Error('旧请求'));
  assert.equal(req.read().stage, 'running');
  await f.runner.send(f.room.id, requirement, { groupScope: newer.scope });
  assert.equal(f.delivered.length, 1);
  assert.equal(f.closed.length, 1);
  f.untouched();
});

await test('仅压缩、没有群锁时也不打断或误投，纯进度带附件仍只读', async () => {
  const f = setup();
  f.runner.roundLocks.delete(f.room.id);
  const { entry } = f.busy(a);
  entry.compactingOnly = true;
  const amend = f.request();
  assert.equal((await amend.send()).scopeHandled, true);
  assert.equal(amend.read().kind, 'clarification');
  entry.compactingOnly = false;
  const image = saveBuffer(Buffer.from('question'), { name: 'question.png', mime: 'image/png' });
  const query = f.request('进度到哪了？', { attachments: [image.id] });
  assert.equal((await query.send()).duplex, 'side_reply');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(query.read().kind, 'answer');
  assert.equal(f.delivered.length, 0);
  f.untouched();
});

await test('等待执行槽时收到了补充，随后取消，不为已经放弃的尝试留下未消费指令', async () => {
  const f = setup();
  const { ctx } = authorize(f, a);
  const { entry } = f.busy(a, '', { isStreaming: false, subscribe() { return () => {}; },
    async prompt() { assert.fail('不应启动'); } });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.runner.ensureSession = async () => entry;
  f.runner.acquireRunSlot = async () => { entered.resolve(); return release.promise; };
  const turn = f.runner.run(f.room.id, a.id, '原任务', { groupTurn: true, managedContext: ctx });
  assert.equal(await Promise.race([entered.promise.then(() => true), turn.then(() => false)]), true);
  const req = f.request();
  try {
    await req.send();
    assert.equal(req.read().amend.state, 'prepared');
    entry.turnController.abort();
  } finally {
    release.resolve({ ok: true });
    await turn;
  }
  assert.equal(req.read().stage, 'failed');
  assert.equal(f.closed.length, 1);
  assert.deepEqual(f.restart().pendingAmends(req.read().amend), []);
  assert.equal(f.delivered.length, 0);
  f.untouched();
});

await test('普通负责人在等执行槽，补充等本轮开始再发，不得改投已在跑的同事', async () => {
  const f = setup();
  const { entry, key } = f.busy(lead);
  f.busy(b);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let emit;
  entry.session.isStreaming = false;
  entry.session.subscribe = (fn) => { emit = fn; return () => {}; };
  entry.session.prompt = async (text) => {
    entry.session.isStreaming = true;
    emit({ type: 'message_start', message: { role: 'user', content: text } });
    await new Promise((resolve) => setImmediate(resolve));
    emit({ type: 'message_end', message: { role: 'assistant', content: '完成' } });
  };
  f.runner.ensureSession = async () => entry;
  f.runner.acquireRunSlot = async () => { entered.resolve(); return release.promise; };
  const turn = f.runner.run(f.room.id, lead.id, '原任务', { groupTurn: true });
  await entered.promise;
  const req = f.request();
  try { await req.send(); assert.equal(f.delivered.length, 0); }
  finally { release.resolve({ ok: true }); await turn; }
  assert.deepEqual(f.delivered.map((item) => item.key), [key]);
  assert.equal(req.read().stage, 'delivered');
  f.untouched();
});

await test('正文含邮箱、npm 包名、代码注解或反引号示例的 @ 不误判为陌生成员', async () => {
  const f = setup();
  const { key: leadKey } = f.busy(lead);
  const { key: workerKey } = f.busy(a);
  for (const [text, expectedKey] of [
    ['顺便把通知邮箱改成 alice@example.com', leadKey],
    ['记得把依赖换成 @types/node', leadKey],
    ['@甲 顺便加上 @sentry/node 依赖', workerKey],
    ['记得给这个函数加 @override', leadKey],
    ['请顺便参考 `@unknown` 这个写法改成新文案', leadKey],
  ]) {
    const req = f.request(text);
    const out = await req.send();
    assert.equal(out.scopeHandled, true, text);
    assert.equal(out.amendStatus, 'delivered', text);
    assert.equal(req.read().stage, 'delivered', text);
    assert.equal(f.delivered.at(-1).key, expectedKey, text);
  }
  f.untouched();
});
