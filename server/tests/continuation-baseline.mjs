/**
 * 续段的文件基线：
 *   · 群聊：只有续段带基线（执行器回传的「这一段结束时」快照）；开场/被 @ 派活的
 *     成员各自在开跑时拍快照，绝不会拿到整轮共享基线（不能把负责人改的文件
 *     算到后来被 @ 的成员头上）。
 *   · 私聊：静默续段回「开跑前」基线（用户没看过第一段改动），可见续段才滚到
 *     afterFiles；续段由 scheduleDmContinuation 自动带过去。
 *
 *   node tests/continuation-baseline.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-cont-baseline-'));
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
  ORBIS_AUTO_ATTACH: '0',
  ORBIS_AUTO_ATTACH_FILES: '0',
});
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });

const { store } = await import('../src/store.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { executeGroupRound } = await import('../src/runner/group-orchestrator.js');
const { snapshotWorkspace, diffSnapshots, summarizeChanges } = await import('../src/change-watch.js');
const { CONTINUE_MARKER } = await import('../src/turn-continuation.js');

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 4000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('等待超时');
    await sleep(10);
  }
}

function clearWorkspace() {
  for (const name of fs.readdirSync(wsDir)) {
    fs.rmSync(path.join(wsDir, name), { recursive: true, force: true });
  }
}

function writeFile(name, text) {
  fs.writeFileSync(path.join(wsDir, name), text);
}

// ---------------------------------------------------------------- 群聊：编排层
function makeGroupRunner(runner, member, script) {
  runner.model = model;
  runner.modelRuntime = { completeSimple: () => assert.fail('不该问模型要不要回复') };
  const seen = [];
  runner.run = async (_roomId, botId, _prompt, options = {}) => {
    const nth = seen.filter((s) => s.botId === botId).length + 1;
    // 执行器契约：没有外部基线就自己在这段开跑时拍
    const start = options.beforeFilesSnapshot ?? snapshotWorkspace(wsDir);
    seen.push({ botId, before: options.beforeFilesSnapshot ?? null, start, nth });
    return script({ botId, nth, start, member, seen });
  };
  return seen;
}

async function runGroupRound({ silent, replyText }) {
  const lead = store.createBot({ name: '负责人B', role: 'lead', persona: '测试' });
  const member = store.createBot({ name: '组员B', role: 'member', persona: '测试' });
  const room = store.createGroup({ name: '基线部门', botIds: [member.id, lead.id], leadBotId: lead.id });
  store.updateGroupLimits({ memberTurns: 3, leadTurns: 3, maxRuns: 6 });
  const runner = new PiRunner();
  const seen = makeGroupRunner(runner, member, ({ botId, nth, start, member: m }) => {
    if (botId !== m.id) return { ok: true, text: '收到', ms: 1, messageId: '' };
    if (nth === 1) {
      writeFile('seg1.txt', 'first');
      return {
        ok: true, text: replyText, messageId: '',
        ...(silent ? { silentContinue: true } : {}),
        beforeFiles: silent ? start : snapshotWorkspace(wsDir),
        continuation: { reason: 'time' },
      };
    }
    writeFile('seg2.txt', 'second');
    return { ok: true, text: '第二段做完', ms: 1, messageId: '' };
  });
  const opener = store.appendMessage({
    roomId: room.id, authorType: 'user', authorName: '用户',
    text: `@${member.name} 干活`, status: 'done',
  });
  await executeGroupRound(runner, room.id, {
    openerText: `@${member.name} 干活`, openerBotId: null, openerMessageId: opener.id,
  });
  return { seen, member };
}

await test('★ 开场/续段：第一段没有编排器基线，静默续段沿用第一段开跑时快照', async () => {
  clearWorkspace();
  const { seen, member } = await runGroupRound({ silent: true, replyText: '还在做' });
  const mine = seen.filter((s) => s.botId === member.id);
  assert.equal(mine.length, 2);
  assert.equal(mine[0].before, null, '开场不该拿到整轮共享基线');
  assert.equal(mine[1].before.has('seg1.txt'), false, '静默续段回开跑前基线');
});

await test('★ 可见续段：第二段基线滚到第一段结束（不重复报 seg1）', async () => {
  clearWorkspace();
  const { seen, member } = await runGroupRound({ silent: false, replyText: '第一段做完了' });
  const mine = seen.filter((s) => s.botId === member.id);
  assert.equal(mine.length, 2);
  assert.equal(mine[1].before.has('seg1.txt'), true);
});

await test('★★ 负责人先改文件再 @ 组员：组员气泡只报自己的 member.txt', async () => {
  clearWorkspace();
  const lead = store.createBot({ name: '负责人C', role: 'lead', persona: '测试' });
  const member = store.createBot({ name: '组员C', role: 'member', persona: '测试' });
  const room = store.createGroup({ name: '派活部门', botIds: [member.id, lead.id], leadBotId: lead.id });
  store.updateGroupLimits({ memberTurns: 3, leadTurns: 3, maxRuns: 6 });
  const runner = new PiRunner();
  const reports = [];
  const seen = makeGroupRunner(runner, member, ({ botId, start, member: m }) => {
    if (botId === lead.id) {
      writeFile('lead-only.txt', 'lead');
      return { ok: true, text: `@${m.name} 你接着做`, ms: 1, messageId: '' };
    }
    writeFile('member.txt', 'member');
    const changed = summarizeChanges(diffSnapshots(start, snapshotWorkspace(wsDir)));
    reports.push({ botId, changed });
    return { ok: true, text: '组员做完了', ms: 1, messageId: '' };
  });
  const opener = store.appendMessage({
    roomId: room.id, authorType: 'user', authorName: '用户',
    text: `@${lead.name} 你先来`, status: 'done',
  });
  await executeGroupRound(runner, room.id, {
    openerText: `@${lead.name} 你先来`, openerBotId: null, openerMessageId: opener.id,
  });

  const mine = seen.find((s) => s.botId === member.id);
  assert.ok(mine, '组员应被 @ 唤醒');
  assert.equal(mine.before, null, '被 @ 的成员不能拿整轮共享基线');
  const report = reports.find((r) => r.botId === member.id);
  const paths = (report.changed?.added ?? []).map((e) => e.path);
  assert.deepEqual(paths, ['member.txt'], `组员只该报 member.txt，实际 ${JSON.stringify(paths)}`);
  assert.equal(paths.includes('lead-only.txt'), false);
});

// ---------------------------------------------------------------- 私聊：真实执行器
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
const reply = (emit, text) => emit({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

let seq = 0;
function setupDm(script) {
  seq += 1;
  const bot = store.createBot({ name: '基线执行者' + seq, persona: '测试' });
  const room = store.ensureDm(bot.id);
  const runner = new PiRunner();
  runner.__buildSession = async () => assert.fail('不该构造真实会话');
  runner.model = model;
  runner.modelRuntime = { completeSimple: async () => ({ role: 'assistant', content: [{ type: 'text', text: '' }] }) };
  runner.config = { ...runner.config, runSlotWaitMs: 0, maxConcurrentRuns: 0, runTimeoutMs: 100, turnGraceMs: 3000, autoContinueMax: 5 };
  const session = scriptedSession(script);
  runner.sessions.set(`${room.id}:${bot.id}`, { bot, busy: false, session });
  return { runner, bot, room, session };
}

const lastBotMsg = (room) => store.listMessages(room.id, { limit: 50 })
  .filter((m) => m.authorType === 'bot').pop();

await test('★★ 私聊静默续段（自动）：最终气泡同时报出 seg1.js 与 seg2.js', async () => {
  clearWorkspace();
  const { runner, bot, room, session } = setupDm([
    async ({ emit, session: s }) => {
      writeFile('seg1.js', 'first');
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'write', args: {} });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'write' });
      begin(emit);
      reply(emit, CONTINUE_MARKER); // 只有标记 → 静默
    },
    async ({ emit }) => {
      writeFile('seg2.js', 'second');
      begin(emit);
      reply(emit, '全部做完了。');
    },
  ]);

  const res1 = await runner.run(room.id, bot.id, '做一个要很久的活');
  assert.equal(res1.ok, true, res1.error);
  assert.equal(res1.silentContinue, true);

  // 等自动续段（scheduleDmContinuation，250ms）跑完第二段
  await waitFor(() => session.calls.length >= 2, 4000);
  await waitFor(() => (lastBotMsg(room)?.text ?? '').includes('全部做完了'), 4000);

  const msg = lastBotMsg(room);
  const changed = msg?.meta?.changed;
  assert.equal(changed?.total, 2, `最终气泡应报全两段，实际 ${JSON.stringify(changed)}`);
  const paths = (changed?.added ?? []).map((e) => e.path).sort();
  assert.deepEqual(paths, ['seg1.js', 'seg2.js']);
});

await test('★ 私聊可见续段：回传 afterFiles，第二段只报 seg2', async () => {
  clearWorkspace();
  const { runner, bot, room } = setupDm([
    async ({ emit, session: s }) => {
      writeFile('seg1.js', 'first');
      begin(emit);
      emit({ type: 'tool_execution_start', toolName: 'write', args: {} });
      await waitFor(() => s.steers.length > 0, 3000);
      emit({ type: 'tool_execution_end', toolName: 'write' });
      begin(emit);
      reply(emit, `第一段做完了。\n${CONTINUE_MARKER}`);
    },
  ]);
  const res1 = await runner.run(room.id, bot.id, '做一个要很久的活');
  assert.equal(res1.ok, true, res1.error);
  assert.equal(Boolean(res1.silentContinue), false);
  assert.ok(res1.beforeFiles, '可见续段同样带基线');
  assert.equal(res1.beforeFiles.has('seg1.js'), true, '可见续段已经报过第一段 → 基线滚到这一段结束');
});

console.log(`\n${pass}/${pass + fail} 通过`);
fs.rmSync(root, { recursive: true, force: true });
if (fail) process.exit(1);
