/**
 * 部门规矩改了（只读 ↔ 允许）：正忙的、还在建会话的 Bot，下一句话就按新规矩拿工具。
 *   node tests/policy-change.mjs
 * 真服务端、真 SDK 会话；只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';
import { createPolicyService } from '../src/services/policy-service.js';

await lab.start();
const setDangerous = (dangerous) => createPolicyService({ store: lab.store, runner: lab.runner }).updatePolicy({ dangerous });
const canWrite = (call) => call.tools.includes('write');
const ask = async (roomId, text) => {
  const from = lab.calls.length;
  await lab.send('http', roomId, text);
  await lab.quiet(roomId);
  return lab.workSince(from).at(-1);
};

for (const [name, before, after] of [['只读改成允许', 'deny', 'allow'], ['允许改成只读', 'allow', 'deny']]) {
  await lab.test(`★ ${name}，Bot 正忙：手上这段照常做完，下一句按新规矩`, async () => {
    setDangerous(before);
    const one = await lab.busyDm('正忙时' + name);
    assert.equal(canWrite(one.old), before === 'allow');
    setDangerous(after);
    assert.equal(one.old.aborted, false, '改规矩不是叫停');
    one.gate.release();
    await lab.quiet(one.roomId);
    assert.equal(canWrite(await ask(one.roomId, '接着做')), after === 'allow');
  });

  await lab.test(`★ ${name}，会话还在建：建出来的那份不作数，这一句就按新规矩`, async () => {
    setDangerous(before);
    const { roomId } = lab.dm('在建时' + name);
    await lab.quiet(roomId);
    const build = lab.runner.__buildSession;
    lab.runner.__buildSession = async (...args) => {
      const built = await build(...args);
      lab.runner.__buildSession = build;
      setDangerous(after);
      return built;
    };
    assert.equal(canWrite(await ask(roomId, '写个文件')), after === 'allow');
  });
}

await lab.test('Bot 闲着时改：下一句就按新规矩，之前聊过的还记得', async () => {
  setDangerous('deny');
  const { roomId } = lab.dm('闲着改');
  assert.equal(canWrite(await ask(roomId, '蓝鲸计划')), false);
  setDangerous('allow');
  const next = await ask(roomId, '接着说');
  assert.equal(canWrite(next), true);
  assert.match(JSON.stringify(next.messages), /蓝鲸计划/);
});

await lab.finish('改规矩');
