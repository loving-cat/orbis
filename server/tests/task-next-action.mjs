/** 下一步规划的优先级和时钟边界。只给领域快照，不依赖调度器或落盘。 */
import assert from 'node:assert/strict';
import {
  ATTEMPT_STATE, NEXT, STATE, STOP, attemptHasOutcome, isNoopCompletionRepeat,
  planNextAction, progressSignature, segmentTextKey, unknownAttempts,
} from '../src/tasks/task-next-action.js';

const base = Object.freeze({ state: STATE.running, revision: 3 });
const plan = (patch, options) => planNextAction({ ...base, ...patch }, { now: 100, ...options });
const gate = { kind: 'approval', ref: 'gate-1' };
const slot = { attemptId: 'a', taskRunId: 't', botId: 'b', phase: 'started', startedAt: 20 };
const pending = { attemptSlots: { a: slot }, retryAt: 100 };
const registered = { ...slot, state: ATTEMPT_STATE.registered };

assert.equal(planNextAction(null).kind, NEXT.blocked);
assert.equal(plan({ state: STATE.cancelled, ...pending }).kind, NEXT.done);
assert.equal(plan({ state: STATE.completed }, { remainingRuns: 0 }).kind, NEXT.deliver);
assert.equal(plan({ state: STATE.completed, delivery: {} }).kind, NEXT.done);
for (const state of [STATE.paused_user, STATE.paused_budget]) {
  assert.equal(plan({ state, ...pending }).kind, NEXT.wait);
}
assert.equal(plan({ ...pending, openGates: [gate] }).gate, gate);
assert.equal(plan(pending, { remainingRuns: 0 }).kind, NEXT.restore);
assert.deepEqual(unknownAttempts(pending), [{ attemptId: 'a', taskRunId: 't', botId: 'b' }]);
assert.deepEqual(unknownAttempts({ ...pending, attempts: [{ ...registered, state: ATTEMPT_STATE.settled }] }), []);
for (const phase of ['refunded', 'settled']) {
  assert.deepEqual(unknownAttempts({ attemptSlots: { a: { ...slot, phase } } }), []);
}
const live = { attempts: [registered] };
assert.equal(plan(live, { isInflight: () => true }).kind, NEXT.wait);
assert.equal(plan(live, { isInflight: () => false }).kind, NEXT.restore);
assert.equal(plan(live, { isInflight: () => false }).attemptId, 'a');

const review = { state: STATE.verifying, retryAt: 101 };
assert.equal(plan(review).kind, NEXT.wait);
assert.equal(plan(review, { now: 101, remainingRuns: 0 }).kind, NEXT.verify);
for (const exhausted of [{ remainingRuns: 0 }, { remainingTokens: 0 }]) {
  assert.equal(plan({ retryAt: 100 }, exhausted).kind, NEXT.pausedBudget);
}
assert.equal(plan({ retryAt: 101 }).kind, NEXT.wait);
assert.equal(plan({ retryAt: 100 }).retry, true);
assert.equal(plan({ retryAt: 100, retry: { count: 11 } }).kind, NEXT.blocked);

const artifact = { kind: 'artifact' };
const progress = { unmet: ['b', 'a'], evidence: [artifact] };
const signature = progressSignature({ ...base, progress });
const stall = { lastSignature: signature, rounds: 2 };
const repeated = { unmet: ['a', 'b'], evidence: [artifact, artifact] };
assert.equal(plan({ progress: repeated, stall }).kind, NEXT.blocked);
assert.equal(plan({ progress: { ...repeated, unmet: ['b'] }, stall }).kind, NEXT.executeLead);
assert.equal(plan({ progress, stall, revision: 4 }).kind, NEXT.executeLead);
assert.equal(plan({ progress, stall: { lastSignature: signature, milestoneRounds: 3 } },
  { maxMilestoneRounds: 3 }).kind, NEXT.blocked);
assert.equal(attemptHasOutcome({ stop: STOP.skipped }), false);
assert.equal(attemptHasOutcome({ stop: STOP.returned }), true);
const previous = { previousTextKey: segmentTextKey('Report A!') };
const repeatedText = { ok: true, stop: STOP.returned, text: 'report a.' };
assert.equal(isNoopCompletionRepeat(repeatedText, previous), true);
assert.equal(isNoopCompletionRepeat({ ...repeatedText, mentionDispatch: { created: 1 } }, previous), false);
assert.equal(isNoopCompletionRepeat({ ...repeatedText,
  attemptEvent: { attempt: { phaseKind: 'apply_completion' } },
}, previous), false);
console.log('✓ task-next-action 终态、恢复、验收退避、预算、停滞与重复输出');
