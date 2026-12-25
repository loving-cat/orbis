/**
 * 「开新会话（清记忆）」：之前的对话不再进模型上下文，服务端重启过也一样。
 * 真服务端、真 SDK 会话；只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';

const SECRET = '蓝鲸计划';
const talk = async (roomId, text) => {
  const from = lab.calls.length;
  await lab.send('http', roomId, text);
  await lab.quiet(roomId);
  return lab.calls.slice(from).filter((call) => call.kind === '工作').at(-1);
};
const reset = (roomId) => lab.api('POST', `/api/rooms/${roomId}/reset`, {});

await lab.start();

await lab.test('没清之前，重启也记得刚才说过的话', async () => {
  const { roomId } = lab.dm('重启也记得');
  await talk(roomId, SECRET);
  await lab.restart();
  const call = await talk(roomId, '接着说');
  assert.ok(call.said.some((text) => text.includes(SECRET)));
});

await lab.test('清了就忘：会话正开着', async () => {
  const { roomId } = lab.dm('开着时清');
  await talk(roomId, SECRET);
  assert.equal((await reset(roomId)).status, 200);
  const call = await talk(roomId, '接着说');
  assert.ok(!call.said.some((text) => text.includes(SECRET)));
});

await lab.test('清了就忘：重启之后还没聊过就清', async () => {
  const { roomId } = lab.dm('重启后清');
  await talk(roomId, SECRET);
  await lab.restart();
  assert.equal((await reset(roomId)).status, 200);
  const call = await talk(roomId, '接着说');
  assert.ok(!call.said.some((text) => text.includes(SECRET)), '点了清记忆，旧对话还在上下文里');
});

await lab.test('只清这一个会话，别的私聊不受影响', async () => {
  const [one, other] = [lab.dm('清掉这个'), lab.dm('别动这个')];
  await talk(one.roomId, SECRET);
  await talk(other.roomId, SECRET);
  await lab.restart();
  await reset(one.roomId);
  const call = await talk(other.roomId, '接着说');
  assert.ok(call.said.some((text) => text.includes(SECRET)));
});

await lab.finish('开新会话');
