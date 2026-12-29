/** 说到一半停下、说到一半断网：屏幕上已经有的字都要留着，下一句照常回。真主服务进程，只有模型是本机假的。 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { addModel, client, CUT, dataDir, DRIP, modelCalls, script, serve, sleep, until } from './fixtures/space-lab.mjs';

const agent = path.join(path.dirname(dataDir), 'agent');
fs.mkdirSync(agent, { recursive: true });
fs.writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ retry: { baseDelayMs: 20 } }));
const owner = client(await serve());
const { slug: model } = await addModel(owner);
script.reply = ({ ask }) => (ask.includes('慢慢讲') ? DRIP : ask.includes('断线') ? CUT : null);

const ways = {
  按停止: ({ ws, roomId }) => ws.send(JSON.stringify({ t: 'abort', roomId })),
  只停工作: ({ ws, roomId }) => ws.send(JSON.stringify({ t: 'abort', roomId, scope: 'work' })),
  换一件: ({ say }) => say('停，改成讲别的'),
};
for (const [way, stop] of Object.entries(ways)) {
  test(way, async () => {
    const { bot } = (await owner.call('POST', '/api/bots', { name: way, persona: way, model })).body;
    const roomId = (await owner.call('POST', '/api/rooms/dm', { botId: bot.id })).body.room.id;
    const messages = async () => (await owner.call('GET', `/api/rooms/${roomId}/messages`)).body.messages;
    await until(async () => (await messages()).some((m) => m.authorType === 'bot' && m.status === 'done'), '开场白');
    const ws = owner.socket();
    await ws.wait((frame) => frame.t === 'hello', '已连接');
    const say = (text) => ws.send(JSON.stringify({ t: 'send', roomId, text, requestId: 'req_' + randomUUID() }));
    say('慢慢讲');
    const { msgId, text: shown } = await ws.wait((frame) => frame.t === 'msg.delta' && frame.text.length > 50, '说到一半');
    stop({ ws, roomId, say });
    // 收好气泡推一次，模型那边退出后再推一次
    await until(() => ws.frames.filter((frame) => frame.t === 'msg.updated' && frame.msg.id === msgId).length > 1, '停好');
    await sleep(200);
    const left = (await messages()).find((m) => m.id === msgId);
    assert.ok(left.text.startsWith(shown), `停之前有 ${shown.length} 个字，停之后剩 ${left.text.length} 个`);
    assert.deepEqual([left.status, left.meta.interrupted], ['done', true]);
    const last = ws.frames.findLast((frame) => (frame.msgId ?? frame.msg?.id) === msgId && frame.t.startsWith('msg.'));
    assert.deepEqual([last.t, last.msg?.text], ['msg.updated', left.text], '停好以后不能再推新的字，否则界面又变成正在说');
    say('接着说');
    await ws.wait((frame) => frame.t === 'msg.done' && frame.msg.text.endsWith('接着说'), '下一句照常回');
    ws.close();
  });
}

test('说到一半断网，自动重试也没连上', async () => {
  const { bot } = (await owner.call('POST', '/api/bots', { name: '网络', persona: '网络', model })).body;
  const roomId = (await owner.call('POST', '/api/rooms/dm', { botId: bot.id })).body.room.id;
  const messages = async () => (await owner.call('GET', `/api/rooms/${roomId}/messages`)).body.messages;
  await until(async () => (await messages()).some((m) => m.authorType === 'bot' && m.status === 'done'), '开场白');
  const say = (text) => owner.call('POST', `/api/rooms/${roomId}/send`, { text, requestId: 'req_' + randomUUID() });
  const before = modelCalls.length;
  await say('讲到断线');
  const left = await until(async () => (await messages()).findLast((m) => m.status === 'error'), '报出错误');
  assert.ok(modelCalls.length > before + 1, '断线要自动重试');
  assert.equal(left.text, '讲到一半，');
  assert.match(left.error, /连不上模型接口/);
  await say('接着说');
  await until(async () => (await messages()).at(-1).text.endsWith('接着说') && (await messages()).at(-1).authorType === 'bot', '下一句照常回');
});
