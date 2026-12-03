/**
 * 提交 5 的回归：aborting 粘滞 + WS hello 的「谁在干活」快照。
 *   node tests/abort-and-hello-typing.mjs
 *
 * 两个真机故障：
 *   1. 用户点过终止后 `runner.aborting` 里的房间号一直留着 —— 之后派活 / 定时任务 /
 *      批准续跑 / 汇总交卷 / 插话全被判成 ALREADY_CANCELLED，只能重启服务端；
 *   2. 断线重连只清了前端的 typing，但那一轮可能已经跑了一半、不会再发 typing=true，
 *      界面于是显示"什么都没在跑"。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-abort-typing-'));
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
const { collectActiveTyping } = await import(src('runner/runner-utils.js'));
const { createChiefSummaryRunner } = await import(src('runner/chief-summary-runner.js'));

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

const model = { provider: 'fixture', id: 'fixture', contextWindow: 16000, maxTokens: 1000 };

function newRunner() {
  const bot = store.createBot({ name: `粘滞${Math.random().toString(36).slice(2, 6)}` });
  const room = store.ensureDm(bot.id);
  const runner = new PiRunner();
  runner.model = model;
  runner.modelRuntime = { completeSimple: async () => ({ role: 'assistant', content: [] }) };
  return { runner, bot, room };
}

// ---------------------------------------------------------------------------
// (a) aborting 不粘滞
// ---------------------------------------------------------------------------
await test('(a1) dispatchToGroup 入口清掉 aborting（不再 ALREADY_CANCELLED）', async () => {
  const { runner, room } = newRunner();
  runner.aborting.add(room.id);
  // 群派活依赖真实的群轮调度，这里只验证「入口先把标记清了」：
  // 任何后续失败都不该是"上一轮的终止"造成的。
  await runner.dispatchToGroup({ roomId: room.id, text: '接着干' }).catch(() => {});
  assert.equal(runner.aborting.has(room.id), false);
});

await test('(a2) runAutomation 入口清掉 aborting', async () => {
  const { runner, room, bot } = newRunner();
  runner.aborting.add(room.id);
  runner.send = async () => ({ ok: true });
  runner.run = async () => ({ ok: true });
  await runner.runAutomation({ roomId: room.id, botId: bot.id, title: '每日巡检', prompt: '巡检一下' });
  assert.equal(runner.aborting.has(room.id), false);
});

await test('(a3) resumeAfterApproval 入口清掉 aborting', async () => {
  const { runner, room } = newRunner();
  runner.aborting.add(room.id);
  await runner.resumeAfterApproval({ roomId: room.id, id: 'ap_1' }).catch(() => {});
  assert.equal(runner.aborting.has(room.id), false);
});

await test('(a4) 汇总轮 summarize 入口清掉 aborting（交卷不被上一轮拦住）', async () => {
  const main = store.mainBot();
  const roomId = store.ensureDm(main.id).id;
  const reg = store.ensureChiefSummaryBatch({
    turnKey: 'msg:abort_typing',
    originRoomId: roomId,
    taskTitle: '收个尾',
    target: { key: 'group:r1:d1', departmentId: 'r1', departmentName: '研发组', status: 'done', leadSummary: '做完了' },
  });
  store.sealChiefSummariesForTurn('msg:abort_typing', { mainBusy: false });
  store.resolveChiefSummary(reg.batch.id, 'send', { mainBusy: false });

  const runner = {
    aborting: new Set([roomId]),
    isBusy: () => false,
    async runBotOnce() { return { ok: true, messageId: 'm_ok' }; },
  };
  const ctl = createChiefSummaryRunner({ runner, store });
  await ctl.summarize(reg.batch.id);
  assert.equal(runner.aborting.has(roomId), false, '汇总轮是新的一轮，不能被上一轮的终止标记拦住');
});

await test('(a5) 私聊插话（amend/steer 分支）入口清掉 aborting', async () => {
  // 那条分支在 sendUserMessage 深处，跑真实链路成本过高 —— 这里钉住源码契约：
  // 「清标记」必须出现在 NOT_READY 抛错之前，否则终止后插话永远报「已终止」。
  const source = fs.readFileSync(new URL('../src/runner/duplex-lane.js', import.meta.url), 'utf8');
  // 从 `request.queued` 事件（同一分支的入口特征）切到 NOT_READY 抛错，只看这一小段：
  // 全文搜第一处 delete 会误命中 sideReply 分支（那里也有同名语句）。
  const from = source.indexOf("t: 'request.queued'");
  const to = source.indexOf("code: 'NOT_READY'");
  assert.ok(from > 0 && to > from, '两个锚点都要在，且顺序合理');
  assert.ok(
    source.slice(from, to).includes('runner.aborting.delete(roomId);'),
    '插话分支必须在 NOT_READY 之前清掉 aborting',
  );
});

// ---------------------------------------------------------------------------
// (b) collectActiveTyping + hello 载荷
// ---------------------------------------------------------------------------
await test('(b1) 两条轨都收集，跳过压缩中的 work 与已中止的 talk，且去重有序', () => {
  const runner = {
    sessions: new Map([
      ['r1:b1', { busy: true }],
      ['r1:b1#fb', { busy: true }],          // 分身：归到 b1，且与主会话去重
      ['r1:b2', { busy: true, compactingOnly: true }], // 压缩中不算干活
      ['r1:b3', { busy: false }],
      ['r2:b9', { busy: true }],
    ]),
    talkInflight: new Map([
      ['r1:b4', { aborted: false }],
      ['r2:b9', { aborted: true }],          // 已中止的旁路不算
    ]),
  };
  const out = collectActiveTyping(runner);
  assert.deepEqual(out, [
    { roomId: 'r1', botId: 'b1', lane: 'work' },
    { roomId: 'r1', botId: 'b4', lane: 'talk' },
    { roomId: 'r2', botId: 'b9', lane: 'work' },
  ]);
});

await test('(b2) 空 runner / 缺字段时给空数组（不抛）', () => {
  assert.deepEqual(collectActiveTyping({}), []);
  assert.deepEqual(collectActiveTyping(null), []);
});

await test('(b3) WS hello 载荷真的带上 activeTyping', () => {
  const source = fs.readFileSync(new URL('../src/ws.js', import.meta.url), 'utf8');
  assert.match(source, /activeTyping: collectActiveTyping\(runner\)/);
});

try {
  fs.rmSync(fixture, { recursive: true, force: true });
} catch { /* Windows 句柄 */ }
console.log(`\nabort-and-hello-typing: ${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
