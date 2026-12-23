/**
 * 旁路正在答上一条时又连着问（FD5）：每一问都要答到，回执等真的答了、被叫停、失败了再结。
 *   node tests/side-questions.mjs
 *
 * 真服务端、真 SDK 会话；只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';

const { api, calls, test, until, quiet, messages, said, send, hold, busyDm, busyTask, workSince, wsOf, resultOf } = lab;
await lab.start();

const FIRST = '到哪一步了？';
const MORE = ['还要多久？', '为什么这么慢？', '表格放在哪里？'];
const asides = (from) => calls.slice(from).filter((call) => call.kind === '旁路');
const lastPart = (call) => /用户(?:刚问|接连问了)[^]*$/.exec(call.ask)[0];
const settled = (id, device) => until(() => resultOf(id, device), '回执结清');
/** 这台设备一共收到几次这条请求的结果。 */
const times = async (id, device) => (await wsOf(device)).seen.filter((e) => e.t === 'request.result' && e.requestId === id).length;
const onDisk = async (id, device) => (await api('GET', `/api/request-results/${id}`, undefined, device)).body;

/** 活在跑、旁路正停在第一问上。 */
async function askedOnce(enter, name) {
  const one = await enter(name);
  const talk = hold(FIRST, { kind: '旁路' });
  const first = await send('ws', one.roomId, FIRST);
  await talk.seen;
  return { ...one, talk, first };
}

for (const [kind, enter] of [['私聊', busyDm], ['部门受管任务', busyTask]]) {
  await test(`★ ${kind}：上一条还在答，又连着问三句 —— 三句都答到，答完才算答过`, async () => {
    const one = await askedOnce(enter, '连问' + kind);
    const more = [];
    for (const [i, text] of MORE.entries()) more.push(await send(i % 2 ? 'ws' : 'http', one.roomId, text));
    await lab.sleep(80);
    for (const { requestId } of [one.first, ...more]) {
      assert.equal(await resultOf(requestId), null, '一个字都还没答，不能先说答过了');
      assert.equal((await onDisk(requestId)).status, 'pending');
    }
    const again = hold(MORE[2], { kind: '旁路' });
    one.talk.release();
    await again.seen;
    assert.equal(await settled(one.first.requestId), 'answer');
    for (const { requestId } of more) assert.equal(await resultOf(requestId), null, '第二次回答还没出来');
    again.release();
    for (const { requestId } of more) assert.equal(await settled(requestId), 'answer');

    const [first, second, ...rest] = asides(one.from);
    assert.equal(rest.length, 0, '后面三句合成一次回答');
    assert.match(lastPart(first), /^用户刚问：\n到哪一步了？/);
    assert.match(lastPart(second), /^用户接连问了 3 句，都还没有回，每一句都要答到：\n1\. 还要多久？\n2\. 为什么这么慢？\n3\. 表格放在哪里？\n/);
    const bubble = messages(one.roomId).findLast((m) => m.meta?.duplex === 'side_reply' && m.authorType === 'bot');
    assert.deepEqual(bubble.meta.answers, messages(one.roomId).filter((m) => MORE.includes(m.text)).map((m) => m.id));
    for (const { requestId } of [one.first, ...more]) assert.equal(await times(requestId), 1, '一条请求只结一次');
    one.gate.release();
    await quiet(one.roomId, 20000);
    assert.equal(one.old.aborted, false, '活没断');
  });
}

for (const scope of ['talk', 'all']) {
  await test(`★ 还没答就按了停止（${scope}）：几条都记成「已取消」，不说答过，也不再去答`, async () => {
    const one = await askedOnce(busyDm, '叫停' + scope);
    const more = [await send('http', one.roomId, MORE[0]), await send('ws', one.roomId, MORE[1])];
    const count = asides(one.from).length;
    await lab.pressStop('http', one.roomId, scope);
    for (const { requestId } of [one.first, ...more]) {
      assert.equal(await settled(requestId), 'cancelled');
      const { status, kind } = await onDisk(requestId);
      assert.deepEqual([status, kind], ['answer', 'cancelled'], '客户端照样能清掉这条，不会重发');
    }
    assert.equal(asides(one.from).length, count);
    assert.ok(!said(one.roomId).some((text) => text.startsWith('旁路答')));
    if (scope === 'talk') assert.equal(one.old.aborted, false, '只停旁路，活还在跑');
    one.gate.release();
    await quiet(one.roomId);
  });
}

await test('★ 停掉旁路之后马上再问：新的这句照常回答，不跟着作废', async () => {
  const one = await askedOnce(busyDm, '停完再问');
  await lab.pressStop('http', one.roomId, 'talk');
  const next = await send('ws', one.roomId, MORE[0]);
  assert.equal(await settled(next.requestId), 'answer');
  assert.ok(said(one.roomId).includes('旁路答：还在做'));
  assert.equal(await settled(one.first.requestId), 'cancelled');
  one.gate.release();
  await quiet(one.roomId);
});

await test('★ 合在一起答的那一次失败了：几条都记成失败，气泡写明原因，没有一条说答过了', async () => {
  const one = await askedOnce(busyDm, '上游失败');
  const more = [await send('http', one.roomId, MORE[0]), await send('ws', one.roomId, MORE[1])];
  lab.setReply((call) => (call.kind === '旁路' && call.ask.includes(MORE[1]) ? { status: 400 } : null));
  one.talk.release();
  assert.equal(await settled(one.first.requestId), 'answer', '答出来的那条不受影响');
  for (const { requestId } of more) {
    const { status, error } = await until(async () => { const got = await onDisk(requestId); return got.status === 'pending' ? null : got; }, '结清');
    assert.equal(status, 'failed');
    assert.ok(error);
  }
  assert.ok(messages(one.roomId).some((m) => m.status === 'error' && m.meta?.duplex === 'side_reply' && m.error));
  one.gate.release();
  await quiet(one.roomId);
});

await test('★ 排着的时候断线重发（顺序还乱了）：每句只问一次、按第一次收到的先后排，结果发到重新连上的那条线', async () => {
  const one = await askedOnce(busyDm, '断线');
  const ids = ['req_again_1', 'req_again_2'];
  await send('ws', one.roomId, MORE[0], { requestId: ids[0] });
  await send('ws', one.roomId, MORE[1], { requestId: ids[1] });
  lab.dropWs();
  for (const i of [1, 0, 1]) {
    const { body } = await send(i ? 'ws' : 'http', one.roomId, MORE[i], { requestId: ids[i] });
    assert.ok(body.inProgress, '告诉客户端还在处理，不是又收一条');
  }
  one.talk.release();
  for (const id of ids) assert.equal(await settled(id), 'answer');
  assert.match(lastPart(asides(one.from)[1]), /2 句.*\n1\. 还要多久？\n2\. 为什么这么慢？\n/);
  assert.equal(asides(one.from).length, 2);
  for (const text of MORE.slice(0, 2)) assert.equal(said(one.roomId, 'user').filter((t) => t === text).length, 1);
  const { body } = await send('http', one.roomId, MORE[0], { requestId: ids[0] });
  assert.equal(body.duplicate, true, '答完之后再重发，也不会再答一遍');
  one.gate.release();
  await quiet(one.roomId);
  assert.equal(asides(one.from).length, 2);
});

await test('两台设备轮着问：一次答完，各自的回执回到各自的设备', async () => {
  const one = await askedOnce(busyTask, '两台');
  const phone = await send('ws', one.roomId, MORE[0]);
  const tablet = await send('http', one.roomId, MORE[1], { device: '平板' });
  one.talk.release();
  assert.equal(await settled(phone.requestId), 'answer');
  assert.equal(await settled(tablet.requestId, '平板'), 'answer');
  assert.equal((await onDisk(tablet.requestId)).status, 'pending', '手机查不到平板的那条');
  assert.equal(asides(one.from).length, 2);
  one.gate.release();
  await quiet(one.roomId, 20000);
});

await test('★ 排着的几句里有带要求的、有带附件的：要求照样马上送到，附件和送达情况跟着各自那一问', async () => {
  const one = await askedOnce(busyDm, '混着问');
  const file = lab.upload('对照表.txt', '甲乙丙');
  await send('http', one.roomId, '现在怎么样了？不要提交');
  await send('http', one.roomId, '这张表对吗？', { attachments: [file] });
  await send('ws', one.roomId, MORE[0]);
  one.talk.release();
  await until(() => asides(one.from).length === 2, '第二次旁路');
  const [, first, second, third] = /\n1\. ([^]*)\n2\. ([^]*)\n3\. ([^]*)\n\n/.exec(lastPart(asides(one.from)[1]));
  assert.match(first, /^现在怎么样了？不要提交\n【[^】]*】已经转给正在干活的那一轮/);
  assert.match(second, /^这张表对吗？[^]*对照表\.txt/);
  assert.equal(third, MORE[0], '没带要求的那句，不说转达了什么');
  one.gate.release();
  await quiet(one.roomId);
  assert.ok(workSince(one.from)[0].said.some((text) => text.includes('不要提交')));
});

await test('旁路无正文时，不能用模板把两条不同的问题都算成已回答', async () => {
  const one = await askedOnce(busyDm, '空正文');
  const queries = [await send('ws', one.roomId, MORE[0]), await send('http', one.roomId, MORE[1])];
  lab.setReply((call) => call.kind === '旁路' && call.ask.includes(MORE[1]) ? '' : null);
  one.talk.release();
  for (const { requestId } of queries) {
    await settled(requestId);
    assert.equal((await onDisk(requestId)).status, 'failed');
  }
  one.gate.release();
  await quiet(one.roomId);
});

for (const [kind, enter] of [['私聊', busyDm], ['受管群', busyTask]]) {
  await test(kind + '混合请求：转交要求后，旁路失败不会谎称已经答过', async () => {
    const one = await enter('混合失败' + kind);
    const talk = hold('进度怎么样', { kind: '旁路' });
    lab.setReply((c) => c.kind === '旁路' ? { status: 503 } : null);
    const { requestId } = await send('ws', one.roomId, '进度怎么样了？不要提交');
    await talk.seen;
    if (one.id) assert.doesNotMatch(JSON.stringify(lab.load(one.id).blackboard), /已经另外答过/);
    else assert.equal((await onDisk(requestId)).status, 'pending');
    talk.release();
    await until(() => messages(one.roomId).some((m) => m.meta?.duplex === 'side_reply' && m.status === 'error'), '显示旁路失败');
    one.gate.release();
    await quiet(one.roomId);
    assert.equal(await settled(requestId), 'amend');
    const next = workSince(one.from).find((c) => c.ask.includes('不要提交'));
    assert.ok(next);
    assert.doesNotMatch(next.ask, /已经另外回答/);
    await send('http', one.roomId, '进度怎么样了？不要提交', { requestId });
    assert.equal(messages(one.roomId).filter((m) => m.authorType === 'user' && m.text.includes('不要提交')).length, 1);
  });
}

await lab.finish('旁路连问');
