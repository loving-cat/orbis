/** 同一成员的分身并行工作时，在线事件和重连快照必须对同一个 Bot 给出一致状态。 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';
import { collectActiveTyping } from '../src/runner/runner-utils.js';

await lab.start();
for (const stop of [false, true]) {
  await lab.test('两个分身中先' + (stop ? '中止' : '完成') + '一个，另一个仍显示工作中', async () => {
    const { roomId, lead: { id: botId } } = lab.department('并行' + stop);
    const { seen } = await lab.wsOf();
    const work = (m) => m.roomId === roomId && m.botId === botId && m.lane === 'work';
    const latest = () => seen.findLast((m) => m.t === 'typing' && work(m));
    const gates = ['分头记录数字', '分头整理表格'].map((text) => lab.hold(text));
    const jobs = gates.map((gate, i) => lab.runner.run(roomId, botId, gate.word, {
      cloneId: 'member' + i, human: true, skipUserMessage: true,
    }));
    await Promise.all(gates.map((gate) => gate.seen));
    await lab.until(() => seen.filter((m) => m.t === 'typing' && work(m) && m.active).length >= 2, '两份工作');
    const snapshot = () => collectActiveTyping(lab.runner).filter(work);
    assert.equal(snapshot().length, 1);
    const side = await lab.send('ws', roomId, '现在进度怎么样？');
    await lab.until(() => lab.resultOf(side.requestId), '旁路先答完');
    assert.ok(seen.some((m) => m.t === 'typing' && m.roomId === roomId && m.lane === 'talk' && !m.active));
    assert.equal(latest().active, true);
    const entry = [...lab.runner.sessions].find(([key]) => key.includes('member0'))[1];
    if (stop) {
      entry.turnController.abort();
      await entry.session.abort();
    }
    gates[0].release();
    await jobs[0];
    lab.dropWs('平板');
    const fresh = await lab.wsOf('平板');
    assert.equal(fresh.seen.find((m) => m.t === 'hello').activeTyping.filter(work).length, 1);
    assert.equal(snapshot().length, 1);
    assert.equal(latest().active, true, '在线设备与新连设备必须一致');
    gates[1].release();
    await jobs[1];
    await lab.until(() => !latest().active, '最后一个分身退出');
    assert.deepEqual(snapshot(), []);
    lab.dropWs('平板');
  });
}

await lab.finish('分身并行状态');
