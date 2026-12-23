/**
 * 旁路说的进度要跟得上：开口前才看工作台，说完时活已经结束了就改口。
 *
 * 以前消息一到就把快照拼成字符串。旁路要等上一问答完、等模型，说出口时活早就交了，
 * 用户听到的还是「还在做」。
 *
 *   LV-1 排队等着答的问题：轮到它时活已经做完，看到的就是做完的样子
 *   LV-2 答到一半活做完了：按最新情况重说一遍，还是那一条气泡
 *   LV-3 重说失败：原话后面照实补一句，不留一句过时的
 *   LV-4 活没做成、被停下，说的也是实情
 *   LV-5 群里：谁做完了、谁还在做，分得清
 *   LV-6 受管任务两段之间不算结束，不多问一次模型
 *   LV-7 答的时候什么都没变：只问一次
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';

await lab.start();
const { busyDm, busyMembers, busyTask, calls, hold, messages, quiet, send, setReply, test, until, wsOf } = lab;

const talks = (from) => calls.slice(from).filter((call) => call.kind === '旁路');
const bubbles = (roomId) => messages(roomId).filter((m) => m.authorType === 'bot' && m.meta?.duplex === 'side_reply');
const free = (roomId) => until(() => ![...lab.runner.sessions].some(([key, entry]) => key.startsWith(roomId + ':') && entry.busy), '干活的那一轮结束');
/** 旁路第一遍说「还在做」，知道情况变了再说一遍。 */
const honest = (call) => (call.kind === '旁路' ? (call.ask.includes('情况变了') ? '改口：已经好了' : '还在做，再等等') : null);

await test('LV-1 排在后面的问题轮到时活已经做完：看到的是做完的样子和结果', async () => {
  const one = await busyDm('排队');
  const first = hold('到哪一步了', { kind: '旁路' });
  await send('ws', one.roomId, '到哪一步了');
  await first.seen;
  await send('ws', one.roomId, '还要多久');
  one.gate.release();
  await free(one.roomId);
  first.release();
  await quiet(one.roomId);
  const second = talks(one.from).find((call) => call.ask.includes('用户刚问：\n还要多久'));
  assert.match(second.ask, /已经不在跑了：「整理旧报表」已经做完：做好了：整理旧报表/);
  assert.doesNotMatch(second.ask, /状态阶段|已运行/, '不能再给它一份「正在跑」的快照');
});

await test('LV-2 答到一半活做完了：同一条气泡换成最新的说法，旁路备忘记的也是新的', async () => {
  const one = await busyDm('改口');
  setReply(honest);
  const talk = hold('到哪一步了', { kind: '旁路' });
  const { seen } = await wsOf();
  const mark = seen.length;
  const sent = await send('ws', one.roomId, '到哪一步了');
  await talk.seen;
  one.gate.release();
  await free(one.roomId);
  talk.release();
  await quiet(one.roomId);
  assert.equal(talks(one.from).length, 2);
  assert.match(talks(one.from)[1].ask, /情况变了[\s\S]*已经不在跑了：「整理旧报表」已经做完/);
  const [bubble, ...more] = bubbles(one.roomId);
  assert.deepEqual([bubble.text, bubble.status, more.length], ['改口：已经好了', 'done', 0]);
  assert.equal(await lab.resultOf(sent.requestId), 'answer');
  const shown = seen.slice(mark).filter((e) => e.t === 'msg.delta' && e.msgId === bubble.id).map((e) => e.text);
  assert.ok(shown.every((text) => !text.includes('改口')), '改好了才换，屏幕上不会先清空再重打一遍');
  await send('ws', one.roomId, '谢谢，再帮我看一眼');
  await quiet(one.roomId);
  assert.match(lab.workSince(one.from).at(-1).ask, /你当时回答「改口：已经好了」/);
});

await test('LV-3 重说失败：原话留着，后面照实补一句', async () => {
  const one = await busyDm('改口失败');
  setReply((call) => (call.ask.includes('情况变了') ? { status: 400 } : honest(call)));
  const talk = hold('到哪一步了', { kind: '旁路' });
  const sent = await send('http', one.roomId, '到哪一步了');
  await talk.seen;
  one.gate.release();
  await free(one.roomId);
  talk.release();
  await quiet(one.roomId);
  const [bubble] = bubbles(one.roomId);
  assert.equal(bubble.status, 'done');
  assert.equal(bubble.text, '还在做，再等等\n\n（「整理旧报表」已经做完，最新的那条消息就是结果。）');
  assert.equal(await lab.resultOf(sent.requestId), 'answer');
});

for (const [name, finishWork, words] of [
  ['没做成', (one) => { setReply((call) => (call.kind === '工作' ? { status: 400 } : honest(call))); one.gate.release(); }, /「整理旧报表」没做成：/],
  ['被停下', (one) => lab.pressStop('http', one.roomId, 'work'), /「整理旧报表」被停下了/],
]) {
  await test(`LV-4 答到一半活${name}：说的是实情`, async () => {
    const one = await busyDm(name);
    setReply(honest);
    const talk = hold('到哪一步了', { kind: '旁路' });
    await send('ws', one.roomId, '到哪一步了');
    await talk.seen;
    await finishWork(one);
    await free(one.roomId);
    talk.release();
    await quiet(one.roomId);
    assert.match(talks(one.from)[1].ask, words);
    assert.equal(bubbles(one.roomId)[0].text, '改口：已经好了');
  });
}

await test('LV-5 群里两个人在做，答到一半一个做完了：分得清谁好了谁没好', async () => {
  const one = await busyMembers('分头做', { reply: honest });
  const talk = hold('谁在干活', { kind: '旁路' });
  await send('ws', one.roomId, '谁在干活');
  const before = (await talk.seen).ask;
  assert.match(before, /分头做甲「子活甲」：已跑[\s\S]*分头做乙「子活乙」：已跑/, '说得出每个人在做哪一件');
  one.gates[0].release();
  const kid = lab.childrenOf(one.id).find((run) => run.goal.requirement === '子活甲');
  await until(() => lab.load(kid.id).state === 'completed', '子活甲完成');
  talk.release();
  await until(() => bubbles(one.roomId)[0]?.status === 'done', '旁路答完');
  const again = talks(one.from)[1].ask;
  assert.match(again, /已经不在跑了：分头做甲「子活甲」已完成/);
  assert.match(again, /分头做乙「子活乙」：已跑/);
  assert.equal(bubbles(one.roomId)[0].text, '改口：已经好了');
  one.gates[1].release();
  await quiet(one.roomId, 20000);
});

await test('LV-6 受管任务一段跑完、等着接下一段：不算结束，不改口', async () => {
  const one = await busyTask('分段', '分段活');
  let step = 0;
  setReply((call) => {
    if (call.kind !== '工作' || step > 2) return honest(call);
    step += 1;
    return step === 1 ? { tool: 'write', args: { path: '半成品.txt', content: '一半' } } : '先做了一部分';
  });
  const later = hold('任务简报里有');
  const talk = hold('到哪一步了', { kind: '旁路' });
  await send('ws', one.roomId, '到哪一步了');
  await talk.seen;
  await send('ws', one.roomId, '还要多久');
  one.gate.release();
  await free(one.roomId);
  talk.release();
  await until(() => bubbles(one.roomId).filter((m) => m.status === 'done').length === 2, '两句都答完');
  assert.deepEqual(bubbles(one.roomId).map((m) => m.text), ['还在做，再等等', '还在做，再等等']);
  assert.equal(talks(one.from).length, 2, '没有多问一次模型');
  assert.doesNotMatch(talks(one.from)[1].ask, /已经不在跑了/);
  later.release();
  await quiet(one.roomId, 20000);
});

await test('LV-7 答的时候什么都没变：只问一次', async () => {
  const one = await busyDm('没变');
  setReply(honest);
  await send('ws', one.roomId, '到哪一步了');
  await until(() => bubbles(one.roomId)[0]?.status === 'done', '旁路答完');
  assert.equal(talks(one.from).length, 1);
  assert.match(talks(one.from)[0].ask, /状态阶段：thinking[\s\S]*当前后台目标：整理旧报表/);
  one.gate.release();
  await quiet(one.roomId);
});

for (const extra of [false, true]) await test('LV-8 重说期间再次完工，最终状态准确且保留其它答案 ' + extra, async () => {
  const one = await busyMembers('刷新', { reply: (c) => {
    if (c.kind !== '旁路') return null;
    const update = c.ask.includes('刷新乙「子活乙」：已跑') ? '乙还在做' : '乙已完成';
    return update + (c.said.some((s) => s.includes('HTTP 是什么意思')) ? '。HTTP 是超文本传输协议。' : '');
  } });
  const first = hold('到哪一步了', { kind: '旁路' });
  if (extra) {
    await send('ws', one.roomId, '到哪一步了？');
    await first.seen;
  }
  const talk = hold('谁在干活', { kind: '旁路' });
  const again = hold('情况变了', { kind: '旁路' });
  await send('ws', one.roomId, '谁在干活');
  if (extra) await send('http', one.roomId, 'HTTP 是什么意思？');
  first.release();
  await talk.seen;
  const kids = lab.childrenOf(one.id);
  one.gates[0].release();
  await until(() => lab.load(kids.find((k) => k.goal.requirement === '子活甲').id).state === 'completed', '甲完成');
  talk.release();
  assert.match((await again.seen).ask, /刷新乙「子活乙」：已跑/);
  one.gates[1].release();
  await until(() => kids.every((k) => lab.load(k.id).state === 'completed'), '甲乙都完成');
  again.release();
  await quiet(one.roomId, 20000);
  const reply = bubbles(one.roomId).at(-1);
  assert.equal(reply.status, 'done');
  if (extra) {
    assert.match(reply.text, /HTTP 是超文本传输协议/);
    assert.match(reply.text, /最新状态/);
  } else assert.doesNotMatch(reply.text, /还在做/);
  assert.match(reply.text, /乙.*已完成/);
  assert.equal(talks(one.from).length, extra ? 3 : 2);
});

await lab.finish('旁路跟得上进度');
