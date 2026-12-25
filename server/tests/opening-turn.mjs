/**
 * 点开一个新 Bot 的私聊：它打个招呼、弹张卡片就停，等用户说要做什么。
 *
 * 用户没开口之前不去翻共用的工作目录，也就不会把别的部门的文件当成自己的进度；
 * 他一开口（包括开场还没说完就点了选项），工具马上照常能用。
 * 真服务端、真 SDK 会话；只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as lab from './fixtures/duplex-lab.mjs';

const OPENING = '【私聊开场】';
const OPTIONS = [{ label: '先看现状', detail: '摸一遍现有文件' }, { label: '搭发布队列', detail: '本地可跑' }];
const NEIGHBOUR = '别的部门的排期表.csv';
fs.mkdirSync(path.join(lab.workspace, '自动化运营组'), { recursive: true });
fs.writeFileSync(path.join(lab.workspace, NEIGHBOUR), '序号,标题\n');

const resultsOf = (call) => call.messages.filter((m) => m.role === 'tool').map((m) => (typeof m.content === 'string'
  ? m.content : (m.content ?? []).map((part) => part.text ?? '').join('')));
const cardOf = (roomId) => lab.messages(roomId).find((m) => m.kind === 'ask');
const openDm = (botId) => lab.api('POST', '/api/rooms/dm', { botId });

/** 像真模型那样停不下来：弹完卡片还想接着翻目录。用户说了话，也是先翻一下再回。 */
function eager(call) {
  if (call.kind !== '工作') return null;
  if (call.ask.includes(OPENING) && !call.used.includes('ask_user')) {
    return { text: '我是新来的。', tools: [{ tool: 'ask_user', args: { question: '想先做什么？', options: OPTIONS } }] };
  }
  return call.used.includes('ls') ? '看完了。' : { tools: [{ tool: 'ls', args: { path: '.' } }] };
}

await lab.start();

await lab.test('弹完卡片就停：用户没开口，工作目录一眼都没看', async () => {
  const { bot, roomId } = lab.dm('开场只打招呼');
  lab.setReply(eager);
  const from = lab.calls.length;
  await openDm(bot.id);
  await lab.quiet(roomId);
  const seen = lab.calls.slice(from).flatMap(resultsOf);
  assert.ok(seen.length, '开场应当弹过卡片');
  assert.ok(!seen.some((text) => text.includes(NEIGHBOUR)), '用户没开口就翻了共用的工作目录');
  assert.ok(!seen.some((text) => text.includes('不要停下来等')), '开场的卡片不该催它接着做');
});

await lab.test('只弹了卡片没说话，补问它的那句不算用户开口', async () => {
  const { bot, roomId } = lab.dm('只弹卡片不说话');
  lab.setReply((call) => {
    if (call.kind !== '工作') return null;
    if (call.ask.includes(OPENING)) {
      return call.used.includes('ask_user') ? ' ' : { tools: [{ tool: 'ask_user', args: { question: '想先做什么？', options: OPTIONS } }] };
    }
    return call.used.includes('ls') ? '我是新来的，等你挑。' : { tools: [{ tool: 'ls', args: { path: '.' } }] };
  });
  const from = lab.calls.length;
  await openDm(bot.id);
  await lab.quiet(roomId);
  const made = lab.calls.slice(from);
  assert.ok(made.some((call) => !call.ask.includes(OPENING) && call.used.includes('ls')), '应当补问过，它也真的想翻目录');
  assert.ok(!made.flatMap(resultsOf).some((text) => text.includes(NEIGHBOUR)), '用户没开口就翻了共用的工作目录');
});

await lab.test('开场的卡片不说「先按某一项做了」，也不算在等用户处理', async () => {
  const { bot, roomId } = lab.dm('开场的卡片');
  lab.setReply(eager);
  await openDm(bot.id);
  await lab.quiet(roomId);
  const { meta } = cardOf(roomId);
  assert.equal(meta.defaultOption, undefined);
  assert.equal(meta.blocking, undefined);
  assert.equal(meta.opening, true);
});

await lab.test('点了选项就开工，工具照常能用', async () => {
  const { bot, roomId } = lab.dm('点了就开工');
  lab.setReply(eager);
  await openDm(bot.id);
  await lab.quiet(roomId);
  const from = lab.calls.length;
  const { status } = await lab.send('http', roomId, '先看现状', { askId: cardOf(roomId).id });
  assert.equal(status, 200);
  await lab.quiet(roomId);
  assert.equal(cardOf(roomId).meta.answer, '先看现状');
  assert.ok(lab.calls.slice(from).flatMap(resultsOf).some((text) => text.includes(NEIGHBOUR)), '点了之后应当真的去看');
});

await lab.test('开场还没说完就点了选项：同一轮里马上能用工具', async () => {
  const { bot, roomId } = lab.dm('抢着点');
  const closing = Promise.withResolvers();
  const go = Promise.withResolvers();
  lab.setReply(async (call) => {
    if (call.ask.includes(OPENING) && call.used.includes('ask_user')) {
      closing.resolve();
      await go.promise;
      return '我是新来的，等你挑。';
    }
    return eager(call);
  });
  await openDm(bot.id);
  await closing.promise;
  const from = lab.calls.length;
  const sent = lab.send('http', roomId, '先看现状', { askId: cardOf(roomId).id });
  await sent;
  go.resolve();
  await lab.quiet(roomId);
  assert.ok(lab.calls.slice(from).flatMap(resultsOf).some((text) => text.includes(NEIGHBOUR)), '用户已经点了，不能还当开场拦着');
});

await lab.test('点开就马上说话：不当开场拦着', async () => {
  const { bot, roomId } = lab.dm('点开就说');
  lab.setReply(eager);
  const from = lab.calls.length;
  await openDm(bot.id); // 开场已经起步，会话还没建好
  await lab.send('http', roomId, '帮我看看目录里有什么');
  await lab.quiet(roomId);
  assert.ok(lab.calls.slice(from).flatMap(resultsOf).some((text) => text.includes(NEIGHBOUR)), '用户交代了活，应当真的去做');
});

await lab.test('开场时告诉它自己在哪个部门；没进部门就不提', async () => {
  const { bots } = lab.department('推特自动化运营组');
  const alone = lab.dm('没进部门');
  lab.setReply(eager);
  const opened = async (bot) => {
    const from = lab.calls.length;
    await openDm(bot.id);
    await lab.quiet(lab.store.ensureDm(bot.id).id);
    return lab.calls.slice(from).find((call) => call.ask.includes(OPENING)).ask;
  };
  assert.match(await opened(bots[1]), /你在的部门：「推特自动化运营组」/);
  assert.doesNotMatch(await opened(alone.bot), /你在的部门/);
});

await lab.finish('私聊开场');
