/**
 * 「开新会话」：手上的活先停下，之前的对话不再进模型上下文，服务端重启过也一样；
 * 记忆留着还是一起忘掉，由用户选。
 * 真服务端、真 SDK 会话；只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';

const SECRET = '蓝鲸计划';
const works = (from) => lab.calls.slice(from).filter((call) => call.kind === '工作');
const talk = async (roomId, text) => {
  const from = lab.calls.length;
  await lab.send('http', roomId, text);
  await lab.quiet(roomId);
  return works(from).at(-1);
};
const reset = async (roomId, body = {}) => assert.equal((await lab.api('POST', `/api/rooms/${roomId}/reset`, body)).status, 200);
const memory = async (roomId, body) => (await lab.api(body ? 'PUT' : 'GET', `/api/rooms/${roomId}/memory`, body)).body;
const mentions = (call, word) => JSON.stringify(call.messages).includes(word);
const unfinished = (roomId) => lab.messages(roomId).filter((m) => m.status === 'streaming');
const lastLine = (roomId) => lab.messages(roomId).at(-1);

/** 打开自动整理，模型照着材料里有没有那句话来写。 */
async function summarizing(fn) {
  lab.runner.memoryAutoDisabled = false;
  lab.setReply((call) => (/记忆摘要|已有的记忆/.test(call.ask.split('\n')[0]) ? `整理：${call.ask.includes(SECRET) ? SECRET : '没什么'}` : null));
  try { await fn(); } finally { lab.runner.memoryAutoDisabled = true; }
}

await lab.start();

await lab.test('没开新会话，重启也记得刚才说过的话', async () => {
  const { roomId } = lab.dm('重启也记得');
  await talk(roomId, SECRET);
  await lab.restart();
  assert.ok(mentions(await talk(roomId, '接着说'), SECRET));
});

await lab.test('开了就忘：会话正开着', async () => {
  const { roomId } = lab.dm('开着时清');
  await talk(roomId, SECRET);
  await reset(roomId);
  assert.ok(!mentions(await talk(roomId, '接着说'), SECRET));
});

await lab.test('开了就忘：重启之后还没聊过就开', async () => {
  const { roomId } = lab.dm('重启后清');
  await talk(roomId, SECRET);
  await lab.restart();
  await reset(roomId);
  assert.ok(!mentions(await talk(roomId, '接着说'), SECRET), '旧对话还在上下文里');
});

await lab.test('只动这一个会话，别的私聊不受影响', async () => {
  const [one, other] = [lab.dm('清掉这个'), lab.dm('别动这个')];
  await talk(one.roomId, SECRET);
  await talk(other.roomId, SECRET);
  await lab.restart();
  await reset(one.roomId);
  assert.ok(mentions(await talk(other.roomId, '接着说'), SECRET));
});

await lab.test('聊天记录留着，末尾多一行说明；这一行搜不到', async () => {
  const { roomId } = lab.dm('留着记录');
  await talk(roomId, SECRET);
  const before = lab.messages(roomId).map((m) => m.id);
  await reset(roomId, { memory: 'keep' });
  assert.deepEqual(lab.messages(roomId).slice(0, -1).map((m) => m.id), before);
  assert.deepEqual([lastLine(roomId).authorType, lastLine(roomId).meta.memory], ['system', 'keep']);
  const find = async (word) => (await lab.api('GET', `/api/search?q=${encodeURIComponent(word)}`)).body.hits.filter((hit) => hit.roomId === roomId).length;
  assert.deepEqual([await find(SECRET) > 0, await find('重新开始')], [true, 0]);
});

await lab.test('保留记忆：手写的、整理好的都还在；还没整理的先带上原话，整理过就不重复带', async () => {
  const { roomId, bot } = lab.dm('保留记忆');
  await memory(roomId, { notes: '一律用中文' });
  await talk(roomId, SECRET);
  await summarizing(() => lab.runner.summarizeMemory(roomId, bot.id, { incremental: true }));
  await talk(roomId, '周五交稿');
  await reset(roomId, { memory: 'keep' });
  const first = await talk(roomId, '接着说');
  assert.deepEqual(first.said, ['接着说'], '对话本身不再带着');
  assert.match(first.sys, /一律用中文[^]*整理：蓝鲸计划[^]*【开新会话之前刚聊的[^】]*】\n用户：周五交稿\n/);
  assert.doesNotMatch(first.sys, /用户：蓝鲸计划/, '整理过的不用再带原话');

  await summarizing(() => lab.runner.summarizeMemory(roomId, bot.id, { force: true }));
  const next = await talk(roomId, '再说一句');
  assert.doesNotMatch(next.sys, /【开新会话之前刚聊的/);
});

await lab.test('没留记忆的、没开过新会话的：不带原话摘录', async () => {
  const { roomId } = lab.dm('不带摘录');
  await talk(roomId, SECRET);
  assert.doesNotMatch((await talk(roomId, '接着说')).sys, /【开新会话之前刚聊的/);
  await reset(roomId);
  assert.doesNotMatch((await talk(roomId, '接着说')).sys, /【开新会话之前刚聊的/);
});

await lab.test('界面上的上下文占用跟着归零', async () => {
  const { seen } = await lab.wsOf();
  const { roomId, bot } = lab.dm('占用归零');
  await talk(roomId, SECRET);
  await reset(roomId);
  const { tokens, contextWindow, percent } = await lab.until(() => seen.findLast((e) => e.t === 'context' && e.roomId === roomId && e.botId === bot.id && !e.tokens), '占用归零');
  assert.deepEqual([tokens, percent], [0, 0]);
  assert.ok(contextWindow > 0, '有总量界面才会显示');
});

await lab.test('一起忘掉：手写的也清空，再聊也不会从旧消息里整理回来', async () => {
  const { roomId, bot } = lab.dm('一起忘掉');
  await memory(roomId, { notes: `手写的${SECRET}` });
  await talk(roomId, SECRET);
  await reset(roomId, { memory: 'forget' });
  assert.deepEqual([(await memory(roomId)).notes, (await memory(roomId)).auto], ['', '']);
  assert.ok(!mentions(await talk(roomId, '接着说'), SECRET));
  await summarizing(() => lab.runner.summarizeMemory(roomId, bot.id, { force: true }));
  assert.equal((await memory(roomId)).auto, '整理：没什么');
});

await lab.test('私聊正在回话时开：那一轮停下，没有停在半截的气泡，马上能接着聊', async () => {
  const { roomId, gate, old } = await lab.busyDm('忙着时开');
  await reset(roomId);
  await lab.until(() => old.aborted, '正在跑的那次模型调用断开');
  assert.deepEqual(unfinished(roomId), []);
  assert.equal(lastLine(roomId).authorName, '新会话');
  gate.release();
  const call = await talk(roomId, '换个话题');
  assert.ok(!mentions(call, '整理旧报表'));
  assert.match(lastLine(roomId).text, /换个话题/);
});

await lab.test('部门正在做任务时开：任务停住、不丢，也没有停在半截的气泡', async () => {
  const { roomId, id, old } = await lab.busyTask('做任务时开');
  await reset(roomId, { memory: 'keep' });
  await lab.until(() => old.aborted, '正在跑的那次模型调用断开');
  assert.equal(lab.load(id).state, 'paused_user');
  assert.deepEqual(unfinished(roomId), []);
  assert.equal(lastLine(roomId).authorName, '新会话');
});

await lab.test('群里每个人都从新会话开始看，不把前面的又带进来', async () => {
  const { roomId, bots } = lab.department('群里开');
  await talk(roomId, `@${bots[0].name} ${SECRET}`);
  await reset(roomId);
  const from = lab.calls.length;
  await talk(roomId, `@${bots[1].name} 你来说说`);
  assert.ok(works(from).length > 0);
  for (const call of works(from)) assert.ok(!mentions(call, SECRET), call.ask);
});

await lab.test('忙的时候插问一句：旁路也不带新会话之前的话', async () => {
  const { roomId } = lab.dm('旁路也忘');
  await talk(roomId, SECRET);
  await reset(roomId);
  const gate = lab.hold('整理新报表');
  await lab.send('http', roomId, '整理新报表');
  await gate.seen;
  const from = lab.calls.length;
  await lab.send('http', roomId, '进度怎么样了？');
  const side = await lab.until(() => lab.calls.slice(from).find((call) => call.kind === '旁路'), '旁路开始答');
  assert.ok(!mentions(side, SECRET));
  gate.release();
  await lab.quiet(roomId);
});

await lab.test('WS 也能开，还能选留不留记忆；服务端先说明自己支持', async () => {
  const { seen, socket } = await lab.wsOf();
  assert.equal(seen.find((e) => e.t === 'hello').capabilities.keepMemory, true);
  for (const [choice, notes] of [['keep', '手写的'], [undefined, '']]) {
    const { roomId } = lab.dm(`WS 开 ${choice}`);
    await memory(roomId, { notes: '手写的' });
    socket.send(JSON.stringify({ t: 'reset', roomId, ...(choice && { memory: choice }) }));
    await lab.until(() => lastLine(roomId)?.authorName === '新会话', '新会话开好');
    assert.equal((await memory(roomId)).notes, notes);
  }
});

await lab.finish('开新会话');
