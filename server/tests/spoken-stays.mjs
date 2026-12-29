/** 边说话边点表情、边调小工具：说出来的正文都留着，「我先看一下」这种过程话不留。真主服务进程，只有模型是本机假的。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { createTurnDraft } from '../src/runner/turn-draft.js';
import { addModel, client, script, serve, until } from './fixtures/space-lab.mjs';

const owner = client(await serve());
const { slug: model } = await addModel(owner);
let steps = [];
script.reply = ({ body }) => (body.tools?.length ? steps.shift() ?? null : null);

const hire = async (name) => (await owner.call('POST', '/api/bots', { name, persona: name, model })).body.bot.id;
const [lead, bot] = [await hire('负责人'), await hire('风控')];
const group = (await owner.call('POST', '/api/rooms', { name: '群', botIds: [lead, bot], leadBotId: lead })).body.room.id;
const dm = (await owner.call('POST', '/api/rooms/dm', { botId: bot })).body.room.id;
const messages = async (roomId) => (await owner.call('GET', `/api/rooms/${roomId}/messages`)).body.messages;
await until(async () => (await messages(dm)).some((m) => m.authorType === 'bot' && m.status === 'done'), '开场白');

const SHORT = '我是风控，发布之前由我把关。';
const LONG = `${SHORT}\n\n红线清单由我来写。\n\n发布前随时找我。`;
const TALK = '我先看一下。';
const like = { tool: 'react_message', args: { emoji: '👍' } };
const look = { tool: 'ls', args: {} };
const rows = [
  ['点了赞再补一句', [{ text: SHORT, ...like }, '说好了。'], `${SHORT}\n\n说好了。`],
  ['点了赞就不说了', [{ text: SHORT, ...like }, { text: '' }], SHORT],
  ['正文后面接着干活', [{ text: LONG, ...look }, '没问题。'], `${LONG}\n\n没问题。`],
  ['过程话后面干活', [{ text: TALK, ...look }, '没问题。'], '没问题。'],
  ['过程话带点赞，后面干活', [{ text: TALK, ...like }, look, '没问题。'], '没问题。'],
];
for (const [place, roomId, call, cases] of [
  ['私聊', dm, '', rows],
  ['群里', group, '@风控 ', [...rows, ['点了赞再回 [PASS]', [{ text: SHORT, ...like }, '[PASS]'], SHORT]]],
]) {
  for (const [name, plan, expected] of cases) {
    test(`${place}：${name}`, async () => {
      const ws = owner.socket();
      await ws.wait((frame) => frame.t === 'hello', '已连接');
      const before = (await messages(roomId)).length;
      steps = [...plan];
      await owner.call('POST', `/api/rooms/${roomId}/send`, { text: `${call}说一下`, requestId: 'req_' + randomUUID() });
      const said = await until(async () => !steps.length
        && (await messages(roomId)).slice(before).find((m) => m.authorType === 'bot' && m.status === 'done'), '说完');
      assert.equal(said.text, expected);
      const shown = ws.frames.filter((frame) => frame.t === 'msg.delta' && frame.msgId === said.id).map((frame) => frame.text);
      const first = shown.findIndex((text) => text.startsWith(plan[0].text));
      if (expected.startsWith(plan[0].text)) assert.ok(shown.slice(first).every((text) => text.startsWith(plan[0].text)), '看见过的字又消失了');
      ws.close();
    });
  }
}

const calling = (name) => ({ content: [{ type: 'toolCall', name }] });

test('漏进正文的原始工具标记不留，否则会连后面的回答一起删掉', () => {
  const draft = createTurnDraft();
  draft.onMessageEnd({ text: '查一下\n<｜DSML｜function_calls>\n<｜DSML｜invoke name="read">\n<｜DSML｜parameter name="path">', message: calling('read') });
  draft.onToolStart('read');
  draft.onMessageEnd({ text: '结论', message: { stopReason: 'stop' } });
  assert.equal(draft.finalText(), '结论');
});

test('点表情时这一轮还没完，负责人派完活继续调工具照样会被提醒收尾', () => {
  const { isIntermediate } = createTurnDraft().onMessageEnd({ text: '@甲 做 A', message: calling('react_message') });
  assert.equal(isIntermediate, true);
});
