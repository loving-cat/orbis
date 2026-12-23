/**
 * 旁观成员回归补课（runner/bystander-catchup.js）的回归。
 *   node tests/bystander-catchup.mjs
 *
 * 守这些不变量：
 *   1. 缺席 1 轮后回归拿到一次摘要（插在「群里刚刚发生的事」之前），再下一轮不重复；
 *   2. 缺席多轮保留最早缺口，不丢中间轮次；
 *   3. 过滤成员内部讨论（meta.groupInternal），保留用户原话、收尾交付与决策卡；
 *   4. 空 nextCursor 或游标未变化不记缺口；decorateGroupPrompt 顺序正确。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-catchup-'));
process.env.ORBIS_HOME = root;
process.env.ORBIS_PROBE = '0';
process.env.ORBIS_LESSON_REFLECT = '0';

const { store } = await import('../src/store.js');
const { transcriptFor } = await import('../src/group-prompt.js');
const { advanceCursorTo } = await import('../src/runner/managed-once.js');
const { noteBystanderGap, takeBystanderCatchup, decorateGroupPrompt } =
  await import('../src/runner/bystander-catchup.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || err?.message || String(err) });
  }
}

await test('缺席 1 轮后回归拿到一次摘要（只给一次），并过滤成员内部讨论', () => {
  const lead = store.createBot({ name: '组长', persona: '统筹' });
  const dev = store.createBot({ name: '开发', persona: '写码' });
  const room = store.createGroup({ name: '补课测试组', botIds: [lead.id, dev.id], leadBotId: lead.id });
  const runner = { store };

  const m1 = store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '旧消息', status: 'done' });
  const m2 = store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '新要求：改成离线版', status: 'done' });
  store.appendMessage({ roomId: room.id, authorType: 'bot', authorId: lead.id, authorName: lead.name, text: '内部讨论：先改哪层', status: 'done', meta: { groupInternal: true } });
  store.appendMessage({ roomId: room.id, authorType: 'bot', authorId: lead.id, authorName: lead.name, text: '要不要保留 CSV？', kind: 'ask', status: 'done' });
  const m5 = store.appendMessage({ roomId: room.id, authorType: 'bot', authorId: lead.id, authorName: lead.name, text: '已完成离线版验收', status: 'done', meta: { groupClosing: true } });

  assert.equal(noteBystanderGap(runner, room.id, dev.id, m1.id, m5.id), true);
  store.setCursor(room.id, dev.id, m5.id);

  const catchup = takeBystanderCatchup(runner, room, dev.id, store.seenCursor(room.id, dev.id));
  assert.match(catchup, /^【你没参与的那几轮：用户说了什么、交付了什么】/);
  assert.match(catchup, /改成离线版/);
  assert.match(catchup, /已完成离线版验收/);
  assert.match(catchup, /要不要保留 CSV/);
  assert.doesNotMatch(catchup, /旧消息/, '缺口起点本身已读过，不重复');
  assert.doesNotMatch(catchup, /内部讨论：先改哪层/, '过滤掉成员内部讨论');
  assert.ok(m2.id);

  const second = takeBystanderCatchup(runner, room, dev.id, store.seenCursor(room.id, dev.id));
  assert.equal(second, '', '补课只给一次，下一轮不再重复');
});

await test('等待派发的用户消息不能进入摘要或转录，受管游标也不能越过它', () => {
  const lead = store.createBot({ name: '队列组长', persona: '统筹' });
  const dev = store.createBot({ name: '队列开发', persona: '开发' });
  const room = store.createGroup({ name: '游标测试', botIds: [lead.id, dev.id], leadBotId: lead.id });
  const runner = { store };
  const first = store.appendMessage({ roomId: room.id, authorType: 'user', text: '当前需求' });
  const queued = store.appendMessage({ roomId: room.id, authorType: 'user', text: '待办需求', meta: { waits: 'round' } });
  const last = store.appendMessage({ roomId: room.id, authorType: 'bot', authorId: lead.id, text: '工作结果' });
  noteBystanderGap(runner, room.id, dev.id, null, last.id);
  const catchup = takeBystanderCatchup(runner, room, dev.id, last.id);
  assert.match(catchup, /当前需求/);
  assert.doesNotMatch(catchup, /待办需求/);
  assert.deepEqual(transcriptFor(room.id, dev.id).map((m) => m.id), [first.id, last.id]);
  advanceCursorTo(store, room.id, dev.id, last.id);
  assert.equal(store.seenCursor(room.id, dev.id), first.id);
  store.updateMessage(room.id, queued.id, { meta: {} });
  assert.equal(transcriptFor(room.id, dev.id)[0].id, queued.id);
});

await test('缺席多轮保留最早缺口，无变化游标不记缺口', () => {
  const lead = store.createBot({ name: '组长二', persona: '统筹' });
  const qa = store.createBot({ name: '测试', persona: '验收' });
  const room = store.createGroup({ name: '多轮缺席组', botIds: [lead.id, qa.id], leadBotId: lead.id });
  const runner = { store };

  assert.equal(noteBystanderGap(runner, room.id, qa.id, null, null), false);
  assert.equal(noteBystanderGap(runner, room.id, qa.id, 'a', 'a'), false);

  const m1 = store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '第一轮目标：支持导出', status: 'done' });
  const m2 = store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '第二轮补充：只做本地', status: 'done' });

  // 第一轮缺席（之前未见过任何消息）
  assert.equal(noteBystanderGap(runner, room.id, qa.id, null, m1.id), true);
  // 第二轮继续缺席（不应覆盖第一个缺口）
  assert.equal(noteBystanderGap(runner, room.id, qa.id, m1.id, m2.id), false);
  store.setCursor(room.id, qa.id, m2.id);

  const catchup = takeBystanderCatchup(runner, room, qa.id, m2.id);
  assert.match(catchup, /支持导出/, '必须保留第一轮');
  assert.match(catchup, /只做本地/, '也要涵盖第二轮');
});

await test('decorateGroupPrompt 把补课插在群聊记录前，前置顺序保持一致', () => {
  const base = '【部门】演示组\n\n【群里刚刚发生的事】\n- 我：你好\n\n【现在轮到你】';
  const out = decorateGroupPrompt(base, {
    catchup: '【你没参与的那几轮：用户说了什么、交付了什么】\n- 交付 A',
    attachmentContext: '【附件】a.txt',
    continuation: 2,
    hardCapPrompt: '【硬中断提醒】',
  });
  const iHard = out.indexOf('【硬中断提醒】');
  const iCont = out.indexOf('续段');
  const iAtt = out.indexOf('【附件】');
  const iCatch = out.indexOf('【你没参与的那几轮');
  const iTrans = out.indexOf('【群里刚刚发生的事】');
  assert.ok(iHard >= 0 && iCont > iHard && iAtt > iCont && iCatch > iAtt && iTrans > iCatch,
    `顺序不对：${[iHard, iCont, iAtt, iCatch, iTrans].join(',')}`);

  const plain = decorateGroupPrompt('普通提示', { catchup: '补课段' });
  assert.equal(plain, '补课段\n\n普通提示');
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
clearTimeout(store.saveTimer);
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
