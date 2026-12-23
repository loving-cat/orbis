/**
 * 对正在跑的任务补充的要求，返工、停了再继续、服务端重启、换人接着做，都还在。
 *
 * 以前补充只送进当时那一轮会话：那一轮没来得及看就停了，说「继续」以后任务照最初的目标接着做，
 * 用户说过的「不要提交」再也没有人知道。
 *
 *   KS-1 记在任务上，不升版本、不改目标；消息上写明记进了哪个任务
 *   KS-2 停了再继续：接着做的那一轮看得到（服务端被强制结束见 supplement-restart.mjs）
 *   KS-3 评审照着它核对，打回重做时还在
 *   KS-4 后来接手的成员看得到；@ 某个成员说的也记
 *   KS-5 提问、道谢、「继续」不记；边问边提要求只记一次，注明问的已经答过
 *   KS-6 附件：写明在工作目录哪里
 *   KS-7 这一轮没赶上看：照实告诉用户任务记着；任务已经交付就不这么说
 *   KS-8 记不进去也不耽误送达
 *   KS-9 私聊里的受管任务、全双工关闭时一样
 *   KS-10 放不下时先保用户刚说的，按先后排
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';
import { appendEntry, BLACKBOARD_LIMITS, renderBlackboard } from '../src/tasks/task-blackboard.js';
import { buildCriticPrompt } from '../src/tasks/task-critic.js';

await lab.start();
const { busyTask, calls, hold, load, messages, quiet, send, setReply, test, until, workSince } = lab;

const board = (id) => (load(id).blackboard?.entries ?? []).map((e) => `${e.kind}｜${e.authorName}：${e.text}${e.ref ? `（${e.ref}）` : ''}`);
const userLine = (roomId, text) => messages(roomId).find((m) => m.authorType === 'user' && m.text === text);

for (const via of ['ws', 'http']) {
  await test(`KS-1 补充记在任务上，版本和目标都不动（${via}）`, async () => {
    const one = await busyTask('记住' + via);
    const before = load(one.id);
    await send(via, one.roomId, '不要提交');
    assert.deepEqual(board(one.id), ['constraint｜用户：不要提交']);
    assert.equal(userLine(one.roomId, '不要提交').meta.keptIn, one.id);
    const now = load(one.id);
    assert.deepEqual([now.revision, now.goal], [before.revision, before.goal]);
    one.gate.release();
    await quiet(one.roomId, 20000);
    assert.equal(load(one.id).state, 'completed');
    assert.ok(workSince(one.from).some((call) => call.said.some((text) => text.includes('【群聊补充') && text.endsWith('不要提交'))), '当时那一轮照旧马上收到');
  });
}

await test('KS-2 补充还没被看到就停了，说「继续」：接着做的那一轮看得到', async () => {
  const one = await busyTask('停了再继续');
  await send('ws', one.roomId, '标题用蓝色');
  await send('ws', one.roomId, '停');
  await quiet(one.roomId);
  assert.equal(load(one.id).state, 'paused_user');
  const from = calls.length;
  await send('ws', one.roomId, '继续');
  await quiet(one.roomId, 20000);
  assert.match(workSince(from)[0].ask, /约束｜用户：标题用蓝色/);
  assert.equal(load(one.id).state, 'completed');
});

await test('KS-3 评审照着它核对；打回以后的返工轮还在，版本不变', async () => {
  const one = await busyTask('返工');
  let reviews = 0;
  setReply((call) => {
    if (call.kind !== '评审') return null;
    reviews += 1;
    return reviews === 1
      ? JSON.stringify({ verdict: 'failed', summary: '标题不是蓝色', defects: ['把标题改成蓝色'] })
      : null;
  });
  await send('ws', one.roomId, '标题用蓝色');
  one.gate.release();
  await quiet(one.roomId, 30000);
  const critic = calls.slice(one.from).filter((call) => call.kind === '评审');
  assert.ok(critic.length >= 2, `评审了 ${critic.length} 次`);
  for (const call of critic) assert.match(call.ask, /约束｜用户：标题用蓝色/);
  const rework = calls.slice(one.from).find((call) => call.kind === '工作' && call.ask.includes('把标题改成蓝色'));
  assert.match(rework.ask, /约束｜用户：标题用蓝色/);
  assert.deepEqual([load(one.id).state, load(one.id).revision], ['completed', 1]);
});

await test('KS-4 后来接手的成员开工就看得到', async () => {
  const one = await busyTask('接手');
  setReply((call) => (call.kind === '工作' && call.tools.includes('assign_member_task') && !calls.slice(one.from).some((c) => c.used.includes('assign_member_task'))
    && !call.used.length ? { tool: 'assign_member_task', args: { memberBotId: one.bots[1].id, requirement: '画图表', verification: [{ kind: 'expert', description: '有结果' }] } } : null));
  await send('ws', one.roomId, '图表统一用蓝色');
  one.gate.release();
  await quiet(one.roomId, 30000);
  const member = workSince(one.from).find((call) => call.ask.startsWith('你被分配的子任务：画图表'));
  assert.match(member.ask, /约束｜用户：图表统一用蓝色/);
});

await test('KS-4 @ 某个成员说的：记在根任务上，成员和整件事的评审都照着核对', async () => {
  const one = await lab.busyMembers('点名', { works: ['子活甲'] });
  const words = `@${one.bots[1].name} 图表统一用蓝色`;
  await send('ws', one.roomId, words);
  assert.deepEqual(board(one.id), [`constraint｜用户：${words}`]);
  assert.equal(load(lab.childrenOf(one.id)[0].id).blackboard, undefined, '全组共用一份，不另存');
  one.gates[0].release();
  await quiet(one.roomId, 30000);
  const critics = calls.slice(one.from).filter((call) => call.kind === '评审');
  assert.deepEqual(critics.map((call) => /## 任务目标\n(\S+)/.exec(call.ask)[1]).sort(), ['大活', '子活甲']);
  assert.ok(critics.every((call) => call.ask.includes(`约束｜用户：${words}`)));
});

for (const text of ['到哪一步了？', '谢谢，辛苦了', '好的']) {
  await test(`KS-5 「${text}」不是要求，不记`, async () => {
    const one = await busyTask('不记' + text.slice(0, 2));
    await send('ws', one.roomId, text);
    await until(() => userLine(one.roomId, text), '消息进了群');
    assert.deepEqual(board(one.id), []);
    assert.equal(userLine(one.roomId, text).meta?.keptIn, undefined);
    one.gate.release();
    await quiet(one.roomId, 20000);
  });
}

await test('KS-5 边问边提要求：要求记下来，注明问的已经答过', async () => {
  const one = await busyTask('边问边说');
  await send('ws', one.roomId, '进度怎么样了？不要提交');
  assert.deepEqual(board(one.id), ['constraint｜用户：进度怎么样了？不要提交（问的部分已经另外答过）']);
  one.gate.release();
  await quiet(one.roomId, 20000);
});

await test('KS-6 带文档的补充：写明放在工作目录哪里', async () => {
  const one = await busyTask('附件');
  await send('http', one.roomId, '按这份口径算', { attachments: [lab.upload('口径.txt', '统一按新口径')] });
  assert.match(board(one.id)[0], /^constraint｜用户：按这份口径算（_inbox\/.+口径\.txt）$/);
  one.gate.release();
  await quiet(one.roomId, 20000);
});

await test('KS-7 停的时候还没看到：告诉用户任务记着', async () => {
  const one = await busyTask('没赶上');
  await send('ws', one.roomId, '标题用蓝色');
  await send('ws', one.roomId, '停');
  await quiet(one.roomId);
  const notes = lab.said(one.roomId, 'system');
  assert.ok(notes.some((text) => /没来得及看这条补充。它已经记进任务/.test(text)), notes.join('\n'));
  assert.ok(!notes.some((text) => /不会自动转发/.test(text)));
});

await test('KS-7 任务已经交付才赶到：不说「后面会照着来」', async () => {
  const one = await busyTask('太晚了');
  const real = lab.runner.buildInput.bind(lab.runner);
  const slow = Promise.withResolvers();
  const reading = Promise.withResolvers();
  lab.runner.buildInput = async (...args) => { reading.resolve(); await slow.promise; return real(...args); };
  const sending = send('http', one.roomId, '标题用蓝色');
  await reading.promise;
  one.gate.release();
  await until(() => load(one.id).state === 'completed', '任务交付');
  slow.resolve();
  await sending;
  lab.runner.buildInput = real;
  const notes = lab.said(one.roomId, 'system');
  assert.ok(notes.some((text) => /补充未送达/.test(text)), notes.join('\n'));
  assert.ok(!notes.some((text) => /已经记进任务/.test(text)));
  await quiet(one.roomId);
});

await test('KS-7 附件丢了：说的是附件，不拿「任务记着」盖过去', async () => {
  const one = await busyTask('丢附件');
  await send('http', one.roomId, '按这份口径算', { attachments: ['att_没有这个'] });
  const notes = lab.said(one.roomId, 'system');
  assert.ok(notes.some((text) => /请核对任务和附件后重试/.test(text)), notes.join('\n'));
  one.gate.release();
  await quiet(one.roomId, 20000);
});

await test('KS-8 记不进去：照样马上送给正在干的那一轮', async () => {
  const one = await busyTask('写不进');
  const { taskRuns } = lab.store;
  const real = taskRuns.mutate;
  taskRuns.mutate = async () => { throw new Error('磁盘写不进'); };
  try { await send('ws', one.roomId, '不要提交'); } finally { taskRuns.mutate = real; }
  assert.equal(userLine(one.roomId, '不要提交').meta.keptIn, undefined);
  one.gate.release();
  await quiet(one.roomId, 20000);
  assert.ok(workSince(one.from).some((call) => call.said.some((text) => text.endsWith('不要提交'))));
});

for (const duplex of [true, false]) {
  await test(`KS-9 私聊里的受管任务也记（全双工${duplex ? '开' : '关'}）`, async () => {
    const { roomId } = lab.dm('私聊任务' + duplex);
    lab.runner.fullDuplexEnabled = duplex;
    try {
      const gate = hold('任务目标：私活');
      const id = await lab.createTask(roomId, '私活');
      await gate.seen;
      // 关掉全双工又带请求编号的，会排队另起一轮；不带编号的老客户端是直接插话
      await send('http', roomId, '标题用蓝色', { requestId: null });
      assert.deepEqual(board(id), ['constraint｜用户：标题用蓝色']);
      assert.equal(userLine(roomId, '标题用蓝色').meta.keptIn, id);
      gate.release();
      await quiet(roomId, 20000);
    } finally { lab.runner.fullDuplexEnabled = true; }
  });
}

await test('KS-10 用户前后改口：按先后排，写明以靠后的为准', () => {
  let made = null;
  for (const text of ['不要提交', '可以提交了']) made = appendEntry(made, { kind: 'constraint', text, authorName: '用户' }).blackboard;
  const text = renderBlackboard(made);
  assert.match(text, /不要提交[\s\S]*可以提交了[\s\S]*以靠后的为准/);
  assert.match(buildCriticPrompt({ taskRun: { goal: { requirement: '写报告' } }, blackboard: made }), /不要提交[\s\S]*可以提交了[\s\S]*以靠后的为准/);
});

await test('KS-10 黑板写满了：用户刚说的一定在，别人写的先让位', () => {
  let made = appendEntry(null, { kind: 'constraint', text: '不要提交', authorName: '用户' }).blackboard;
  for (let i = 0; i < 8; i += 1) made = appendEntry(made, { kind: 'constraint', text: `第 ${i} 条规矩：${'x'.repeat(200)}`, authorName: '组长', authorBotId: 'b1' }).blackboard;
  made = appendEntry(made, { kind: 'constraint', text: '标题用蓝色', authorName: '用户' }).blackboard;
  const text = renderBlackboard(made);
  assert.ok(text.length <= BLACKBOARD_LIMITS.maxRenderChars, `${text.length}`);
  assert.match(text, /^【共享黑板】\n· 约束｜用户：不要提交\n/);
  assert.match(text, /约束｜用户：标题用蓝色\n（「用户」/);
  assert.match(text, /第 7 条规矩/);
  assert.doesNotMatch(text, /第 0 条规矩/);
});

await lab.finish('补充要求留得住');
