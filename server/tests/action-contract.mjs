/** 扩展动作只接受带证据含义的确定答复，异常返回不能触发第二次发送。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const mod = await import('../src/extensions/action-contract.js').catch(err => {
  if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
  return {};
});
const { actionInput, actionOutcome, applyOutcome } = mod;
const now = 1_800_000_000_000;
const sample = { key: 'publish-1', type: 'publish', target: '示例平台', summary: '发布文案', payload: { text: '样本' } };
const expiry = now + 1000;
const run = { status: 'executing', attempts: 1, expiresAt: expiry, checks: 0 };

await test('默认立即发送有效七天，排期有效至执行时刻后一小时', () => {
  assert.equal(actionInput(sample, now).expiresAt, now + 7 * 86400000);
  assert.equal(actionInput({ ...sample, runAt: now + 300 }, now).expiresAt, now + 300 + 3600000);
  assert.equal(actionInput({ ...sample, expiresAt: expiry }, now).expiresAt, expiry);
});

await test('字段异常均不能进入状态。未知字段可用，但不会把扩展提供的审批记入账本', () => {
  for (const invalid of [{ key: '' }, { key: 'a'.repeat(81) }, { key: '../x' }, { target: [] },
    { type: null }, { summary: 1 }, { payload: 'text' }, { files: [false] }, { preview: 42 },
    { runAt: '123' }, { expiresAt: 1.1 }, { runAt: expiry, expiresAt: now }]) {
    assert.throws(() => actionInput({ ...sample, ...invalid }, now), { code: 'E_INVALID' });
  }
  const record = actionInput({ ...sample, status: 'approved', future: 4, approvedBy: 'user' }, now);
  assert.equal(record.approvedBy, undefined);
  assert.equal(record.status, undefined);
  assert.equal(record.future, undefined);
});

await test('外部乱输出一律归入 unknown，绝不默认发送或默认判定未发出', () => {
  for (const raw of [null, 1, {}, [], 'failed', { status: 'passed' }, { status: 'not_done' },
    { status: 'failed', retryable: 1 }, { status: 'failed', message: {} }, { status: 'done', url: 4 }]) {
    assert.equal(actionOutcome(raw, 'execute').status, 'unknown');
  }
  assert.equal(actionOutcome({ status: 'failed', retryable: true }, 'check').status, 'unknown');
  assert.equal(actionOutcome({ status: 'not_done' }, 'check').status, 'not_done');
  const result = actionOutcome({ status: 'done', url: 'javascript:alert(1)', extra: true }, 'execute');
  assert.deepEqual(result, { status: 'done' });
});

await test('确认未发才可重试，到期不重发。明确失败至多额外三次', () => {
  const retry = { status: 'failed', retryable: true };
  assert.equal(applyOutcome(run, retry, now).status, 'approved');
  assert.equal(applyOutcome({ ...run, attempts: 4 }, retry, now).status, 'failed');
  assert.equal(applyOutcome(run, retry, expiry).status, 'expired');
  const unknown = applyOutcome(run, { status: 'unknown' }, now);
  assert.equal(unknown.status, 'unknown');
  assert.equal(applyOutcome(unknown, { status: 'not_done' }, now).status, 'approved');
  assert.equal(applyOutcome(unknown, { status: 'not_done' }, expiry).status, 'expired');
  assert.equal(applyOutcome(unknown, { status: 'done' }, expiry).status, 'done');
});
