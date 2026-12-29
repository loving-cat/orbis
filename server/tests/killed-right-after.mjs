/** 服务端随时可能被强制结束（Windows 上退出 App、断电）：发出去的话和说完的回复，重开后都在。真主服务进程，只有模型是本机假的。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { addModel, addSpace, client, HOLD, script, serve, waitState } from './fixtures/space-lab.mjs';

let server = await serve();
let owner = client(server);
const model = await addModel(owner);
const space = await addSpace(owner, '另一个空间', model.slug);

/** 说一句，一看到要等的那条就把服务端强制结束，再重开；返回这个私聊里的消息。 */
async function killedOn(at, text, match) {
  const ws = owner.socket(at + '/ws');
  await ws.wait((frame) => frame.t === 'hello', '已连接');
  ws.on('message', (raw) => { if (match(JSON.parse(raw))) server.kill(); });
  ws.send(JSON.stringify({ t: 'send', roomId: 'dm_chief', text, clientId: 'c1', requestId: 'req_' + randomUUID() }));
  await ws.wait(match, '等到要等的那条');
  await server.exited;
  server = await serve();
  owner = client(server);
  await waitState(owner, space.id, 'running');
  return (await owner.call('GET', at + '/api/rooms/dm_chief/messages')).body.messages;
}

for (const [where, at] of [['个人空间', ''], ['新空间', space.at]]) {
  test(`${where}：回复刚说完就被强制结束，整条还在`, async () => {
    const messages = await killedOn(at, '在吗', (frame) => frame.t === 'msg.done' && frame.msg.text.endsWith('在吗'));
    assert.deepEqual(messages.filter((m) => m.text.endsWith('在吗')).map((m) => [m.authorType, m.status]), [['user', 'done'], ['bot', 'done']]);
  });

  test(`${where}：话刚发出去就被强制结束，那句话还在`, async () => {
    script.reply = () => HOLD;
    const messages = await killedOn(at, '刚发出去', (frame) => frame.t === 'ack');
    script.reply = () => null;
    assert.equal(messages.filter((m) => m.authorType === 'user' && m.text === '刚发出去').length, 1);
  });
}
