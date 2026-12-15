/** 群聊分流集成回归。替换 Jev 客户端，保留真实意图门槛、群聊寻址和会话投递。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-amend-intent-'));
Object.assign(process.env, {
  ORBIS_HOME: tmp, ORBIS_WORKSPACE: path.join(tmp, 'workspace'), PI_CODING_AGENT_DIR: path.join(tmp, 'agent'),
  ORBIS_PROBE: '0', ORBIS_WATCH_CHANGES: '0', ORBIS_LESSON_REFLECT: '0',
});
process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
globalThis.fetch = () => { throw new Error('群聊回归禁止联网'); };
const client = new URL('../src/jev-client.js', import.meta.url).href;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url !== client) return nextLoad(url, context);
    return { shortCircuit: true, format: 'module', source: `
      export * from '${client}?original';
      export const jevDecide = async ({ model }) => ({
        ok: true, values: { intent: 'amend' }, confidences: { intent: Number(model) },
      });` };
  },
});
const { sendUserMessage } = await import('../src/runner/duplex-lane.js');
hooks.deregister();

async function route(text, confidence = null) {
  const room = { id: 'room', kind: 'group', leadBotId: 'lead', botIds: ['lead', 'worker'] };
  const delivered = [], rounds = [];
  const runner = {
    fullDuplexEnabled: true, roundLocks: new Set(), roundQueue: new Map(), aborting: new Set(),
    store: {
      getRoom: () => room, getBot: id => ({ id, name: id === 'lead' ? '负责人' : '甲' }),
      appendMessage: message => message, getMessage: () => null, answerPendingAsk() {},
      decisionRoute: () => ({ enabled: confidence != null, baseUrl: 'https://example.invalid', apiKey: 'fixture', model: String(confidence) }),
    },
    sessions: new Map([['room:worker', { busy: true, liveMsgId: 'current', session: {
      async steer(input) { delivered.push(input); return 'steered'; },
    } }]]),
    bus: { emit() {} }, targetBotFor: () => 'lead', buildInput: async promptText => ({ promptText }),
    async dispatchGroupRound(_id, prompt) { rounds.push(prompt); },
  };
  const out = await sendUserMessage(runner, room.id, text);
  return { out, delivered, rounds };
}

for (const [text, source, confidence] of [
  ['@甲 改成蓝色', 'jev', 0.98],
  ['还要多久？还要加一个表', 'fallback'],
  ['为什么还卡在这？用默认值往下做', 'fallback'],
]) {
  await test(`负责人闲时保留已识别的补充 ${text}`, async () => {
    const { out, rounds, delivered } = await route(text, confidence);
    assert.deepEqual(rounds, [], '明确的补充不能触发整轮重派');
    assert.equal(out.userMessage.meta.decidedBy, source);
    assert.equal(out.amendStatus, 'delivered');
    assert.equal(delivered.length, 1);
    assert.ok(delivered[0].endsWith(text));
  });
}

await test('低置信度、无补充信号的新需求沿用群轮', async () => {
  const text = '写一份新的产品介绍';
  const { rounds, delivered } = await route(text, 0.2);
  assert.deepEqual(rounds, [text]);
  assert.deepEqual(delivered, []);
});
