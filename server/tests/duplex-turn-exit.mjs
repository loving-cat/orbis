/**
 * 真实 SDK 轮次边界：只让测试模型、附件读取或工具慢下来，观察实际发给下一轮的内容。
 *   node tests/duplex-turn-exit.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import * as lab from './fixtures/duplex-lab.mjs';

await lab.start();
const { runner, test, send, quiet, until, workSince, calls } = lab;
const lane = (room) => runner.sessions.get(room.roomId + ':' + room.bot.id);

for (const mode of ['steer', 'followUp']) {
  await test(`私聊 ${mode} 未读就被叫停，不挤进下一件事`, async () => {
    const one = await lab.busyDm('未读补充' + mode);
    const { roomId } = one;
    await send('http', roomId, '标题用蓝色', { mode });
    assert.equal(lane(one).session.pendingMessageCount, 1);
    await send('ws', roomId, '停');
    await quiet(roomId);
    const from = calls.length;
    await send('ws', roomId, '帮我写一首诗');
    await quiet(roomId);
    assert.deepEqual(workSince(from).map((c) => c.ask.includes('帮我写一首诗')), [true]);
    assert.ok(workSince(from).every((c) => !c.said.some((t) => t.includes('标题用蓝色'))));
  });
}

await test('意图判断迟到，已叫停的私聊补充不能在旧轮退出后变成独立任务', async () => {
  const one = await lab.busyDm('意图判断迟到');
  const decision = lab.store.decisionRoute;
  const waiting = Promise.withResolvers();
  let received = false;
  const router = http.createServer(async (req, res) => {
    received = true;
    await waiting.promise;
    res.writeHead(503).end('{}');
  });
  await new Promise((resolve) => router.listen(0, '127.0.0.1', resolve));
  try {
    lab.store.decisionRoute = () => ({ enabled: true, apiKey: 'fixture', baseUrl: 'http://127.0.0.1:' + router.address().port });
    const sent = send('http', one.roomId, '标题用蓝色');
    await until(() => received, '进入异步意图判断');
    await send('ws', one.roomId, '停');
    await quiet(one.roomId);
    waiting.resolve();
    await sent;
    await quiet(one.roomId);
    assert.equal(workSince(one.from).length, 0);
  } finally {
    lab.store.decisionRoute = decision;
    waiting.resolve();
    router.closeAllConnections();
    router.close();
  }
});

for (const scenario of ['正常收工', '叫停', '换到新轮', '进度加补充']) {
  const stop = scenario === '叫停';
  const replaced = scenario === '换到新轮';
  const words = scenario === '进度加补充' ? '现在做到哪了？按附件改配色' : '按附件改配色';
  await test(`私聊附件还在读取时${scenario}，只投递给原来的工作`, async () => {
    const { roomId, gate, from } = await lab.busyDm('补充附件' + scenario);
    const build = runner.buildInput;
    const reading = Promise.withResolvers();
    let entered = false;
    runner.buildInput = async function (text, ...args) {
      if (text === words && !entered) {
        entered = true;
        await reading.promise;
      }
      return build.call(this, text, ...args);
    };
    const sent = send('http', roomId, words, { attachments: [lab.upload('颜色.txt', '颜色代码654321')] });
    try {
      await until(() => entered, '进入附件读取');
      if (stop) await send('ws', roomId, '停');
      else gate.release();
      await quiet(roomId);
      if (replaced) {
        await send('ws', roomId, '写首小诗');
        await quiet(roomId);
      }
    } finally {
      runner.buildInput = build;
      reading.resolve();
    }
    const ack = await sent;
    if (replaced) {
      await send('ws', roomId, '再写一首');
      await quiet(roomId);
      assert.equal(workSince(from).length, 2);
      assert.ok(workSince(from).every((c) => !c.said.some((t) => t.includes('颜色代码654321'))));
      return;
    }
    if (stop) {
      await send('http', roomId, '帮我写一首诗');
      await quiet(roomId);
      assert.deepEqual(workSince(from).map((c) => c.ask.includes('帮我写一首诗')), [true]);
      return;
    }
    assert.equal(ack.status, 200);
    await quiet(roomId);
    assert.equal(calls.slice(from).length, 1, '没有重复的旁路回答或重新投递');
    assert.equal(workSince(from).length, 1);
    assert.match(workSince(from)[0].ask, /按附件改配色/);
    assert.match(workSince(from)[0].ask, /颜色代码654321/);
    assert.equal(lab.said(roomId, 'user').filter((t) => t === words).length, 1);
    assert.equal(await lab.resultOf(ack.requestId), 'answer');
  });
}

for (const managed of [false, true]) {
  await test(`软截止收尾消息不串进${managed ? '受管任务的重试段' : '私聊下一件事'}`, async () => {
    const config = runner.config;
    runner.config = { ...config, runTimeoutMs: 650, turnGraceMs: 4000 };
    let one;
    try {
      one = managed ? await lab.busyTask('受管收尾') : await lab.busyDm('私聊收尾');
      const entry = managed ? lane({ ...one, bot: one.lead }) : lane(one);
      await until(() => entry.session.getSteeringMessages().some((t) => t.includes('这一段已到时间上限')), '旧轮已收到收尾通知');
      await lab.pressStop('http', one.roomId, 'all');
      await quiet(one.roomId);
    } finally {
      runner.config = config;
    }
    const from = calls.length;
    await send('ws', one.roomId, managed ? '继续' : '写首小诗');
    await quiet(one.roomId);
    assert.ok(workSince(from).length);
    assert.ok(workSince(from).every((c) => !c.said.some((t) => t.includes('这一段已到时间上限'))));
  });
}

await test('硬截止打断工具，旧 SDK 还在退出时不能把续段塞进旧工作或改用无工具的回答', async () => {
  const one = lab.dm('工具续段');
  const { roomId, bot } = one;
  await send('http', roomId, '预热');
  await quiet(roomId);
  const entry = lane(one);
  const write = entry.session.agent.state.tools.find((t) => t.name === 'write');
  assert.ok(write);
  const execute = write.execute;
  const config = runner.config;
  const from = calls.length;
  let started = false;
  runner.config = { ...config, turnGraceMs: 0, abortGraceMs: 2000, autoContinueMax: 2 };
  lab.setReply((c) => c.ask.includes('耗时写入') && !started
    ? { tool: 'write', args: { path: 'held.txt', content: '测试' } } : '已完成检查');
  try {
    write.execute = async () => {
      started = true;
      await lab.sleep(1200);
      return { content: [{ type: 'text', text: '已取消' }] };
    };
    await runner.run(roomId, bot.id, '耗时写入', { timeoutMs: 550 });
    assert.ok(started, '确实进入了工具');
    await lab.sleep(1300);
    await quiet(roomId);
    const continued = workSince(from).filter((c) => c.ask.includes('run_background'));
    assert.equal(continued.length, 1, '续段必须进入工作会话一次');
    assert.ok(continued[0].tools.includes('write'));
    assert.equal(entry.session.pendingMessageCount, 0);
  } finally {
    write.execute = execute;
    runner.config = config;
  }
});

await lab.finish('轮次退出');
