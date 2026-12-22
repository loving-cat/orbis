/** 验收所见必须是当轮交付。纯合成账本，不接模型和真实文件。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAttemptEvent } from '../src/tasks/run-managed-attempt.js';
import { validateAttemptResult } from '../src/tasks/task-attempt.js';
import { registerAttempt, settleAttempt } from '../src/tasks/attempt-ledger.js';
import * as critic from '../src/tasks/task-critic.js';
import { buildCriticPrompt, criticTargetKeyOf } from '../src/tasks/task-critic.js';
import { projectTaskRun } from '../src/tasks/task-transport.js';

const identity = { taskRunId: 'tr_test', attemptId: 'a1', botId: 'test', revision: 1, clock: () => 12 };
const rawText = '交付正文标记';
function settled(text, appliedCompletion = true) {
  const { attempt } = buildAttemptEvent({ ok: true, text, appliedCompletion }, identity);
  const valid = validateAttemptResult(attempt);
  assert.equal(valid.ok, true);
  const first = registerAttempt([], { ...identity, startedAt: 10 });
  const out = settleAttempt(first.attempts, valid.attempt, { at: 14 });
  assert.equal(out.ok, true);
  const run = { id: 'tr_test', state: 'verifying', revision: 1, attempts: out.attempts };
  return { run, attempt, result: out.record.result };
}

test('只保存申请完成当轮的原文，重放不能覆盖，不进入列表和详情', () => {
  const { run, attempt, result } = settled(rawText);
  assert.equal(result.text, rawText);
  assert.equal(Object.hasOwn(settled(rawText, false).result, 'text'), false);
  const replay = settleAttempt(run.attempts, { ...attempt, text: '不同的文字' });
  assert.equal(replay.noop, 'already_settled');
  assert.equal(replay.record.result.text, rawText);
  for (const includeDetail of [false, true]) {
    assert.ok(!JSON.stringify(projectTaskRun(run, { includeDetail })).includes(rawText));
  }
});

test('8000 字以内原样，截断带标记，无残缺代理对，重新校验仍一致', () => {
  const exact = '文'.repeat(8000);
  assert.equal(settled(exact).result.text, exact);
  const { attempt, result } = settled('🚀'.repeat(4100));
  assert.ok(result.text.length <= 8000 && result.text.length > 7900);
  assert.ok(result.text.isWellFormed());
  assert.match(result.text, /截断/);
  assert.equal(validateAttemptResult(attempt).attempt.text, result.text);
});

test('相同内容的别名只认本轮真的登记过的附件，申请原文保留', () => {
  const { attempt } = settled(rawText);
  const input = {
    ...attempt, artifacts: ['file1'],
    phase: { kind: 'apply_completion', claimedEvidence: [
      { ref: 'out/final.py', artifactId: 'file1' }, { ref: 'wrong.py', artifactId: 'file2' },
    ] },
  };
  const first = registerAttempt([], { ...identity, startedAt: 10 });
  const { record } = settleAttempt(first.attempts, validateAttemptResult(input).attempt, { at: 14 });
  assert.deepEqual(record.result.completionSelection, ['out/final.py', 'wrong.py']);
  assert.deepEqual(record.result.claimedFiles, [{ ref: 'out/final.py', artifactId: 'file1' }]);
});

test('评审拿到完整目标、范围、全部条件及交付物，总长受限也保留输出契约', () => {
  const { run } = settled(rawText);
  const goal = {
    requirement: '文'.repeat(700) + '目标末尾',
    scope: '界'.repeat(1997) + '说明末',
    deliverables: Array.from({ length: 15 }, (_, i) => '文件' + i),
    verification: Array.from({ length: 15 }, (_, i) => ({
      id: 'c' + i, kind: 'expert', description: '测'.repeat(400) + '条件末' + i,
    })),
  };
  const prompt = buildCriticPrompt({ taskRun: { ...run, goal }, maxChars: 6000,
    blackboard: { entries: [{ kind: 'fact', text: '板'.repeat(5000) }] } });
  for (const item of [goal.requirement, goal.scope, ...goal.deliverables,
    ...goal.verification.map(c => c.description), rawText, '## 输出要求', '"defects"']) {
    assert.ok(prompt.includes(item), '缺失：' + item.slice(-10));
  }
  assert.ok(!prompt.includes('缺产物本身就是缺陷'));
});

test('评审清单按验收选中的子交付取路径，文字只在无文件或有来源时出现', () => {
  const { run } = settled(rawText);
  run.progress = { evidence: [{ attemptId: 'a1', kind: 'artifact', ref: 'other' }] };
  const key = criticTargetKeyOf(run);
  const verification = { evidenceSources: [{ ref: 'chosen' }] };
  const reviewPaths = ['out/正确.md'];
  const prompt = buildCriticPrompt({ taskRun: run, verification, reviewPaths });
  assert.ok(prompt.includes('- out/正确.md'));
  assert.ok(!prompt.includes('other') && !prompt.includes('chosen') && !prompt.includes(rawText));
  assert.ok(buildCriticPrompt({ taskRun: { ...run, source: { kind: 'sdk' } }, verification, reviewPaths }).includes(rawText));
  assert.ok(!buildCriticPrompt({ taskRun: { ...run, revision: 2 } }).includes(rawText));
  assert.equal(criticTargetKeyOf(run), key);
});

test('无自动入口时说明核验真实输出或回执，不能用执行者自述代替', () => {
  const { run } = settled('我测试过了');
  const verification = { verdicts: ['test', 'receipt'].map(kind => ({ kind, verdict: 'needs_review' })) };
  const prompt = buildCriticPrompt({ taskRun: run, verification });
  assert.match(prompt, /测试输出/);
  assert.match(prompt, /回执/);
  assert.match(prompt, /不通过/);
});

test('人工核验可见真实条件中的测试编号、回执类型与数量，不带其他参数', () => {
  const { run } = settled('本轮提交');
  const conditions = [
    { id: 'test', kind: 'test', description: '通过测试', spec: { id: 'unit-integration', private: 'hidden-param' } },
    { id: 'r', kind: 'receipt', description: '确认回执', spec: { count: 5, receiptKind: 'item-received' } },
  ];
  const verification = { verdicts: conditions.map(({ id, kind }) => ({ id, kind, verdict: 'needs_review' })) };
  const prompt = buildCriticPrompt({ taskRun: { ...run, goal: { verification: conditions } }, verification });
  assert.match(prompt, /unit-integration/);
  assert.match(prompt, /item-received/);
  assert.match(prompt, /5 份/);
  assert.doesNotMatch(prompt, /hidden-param/);
});

test('大于 200 条的混合评审不能挤掉当前版本仍然有效的结论', () => {
  const run = { id: 'tr_legacy', revision: 2, goal: { verification: [] } };
  const reviews = [];
  for (let i = 0; i < 201; i++) {
    const id = 'cond' + i;
    run.goal.verification.push({ id, kind: 'expert' });
    reviews.push({ taskRunId: run.id, revision: 2, conditionId: id, source: i ? 'critic_review' : 'lead_review',
      attemptId: i ? 'now' : 'old', verdict: 'passed' });
  }
  const stale = { ...reviews[0], source: 'critic_review', verdict: 'failed' };
  const kept = critic.retainCriticReviews([...reviews, stale], run, 'now');
  assert.deepEqual(kept, reviews);
});

test('长正文和长验收条件同时出现时仍保留整组路径、正文、条件及输出格式', () => {
  const { run } = settled('文'.repeat(7999) + '尾');
  const goal = { requirement: '审阅全部文件', verification: Array.from({ length: 20 }, (_, i) =>
    ({ id: 'v' + i, kind: 'expert', description: '验'.repeat(490) + '第' + i + '项' })) };
  const reviewPaths = Array.from({ length: 50 }, (_, i) => 'reports/复核-' + i + '.md');
  const prompt = buildCriticPrompt({
    taskRun: { ...run, source: { kind: 'sdk' }, goal }, reviewPaths,
    blackboard: { entries: [{ kind: 'fact', text: '超长黑板'.repeat(1000) }] },
  });
  assert.ok(prompt.includes('文'.repeat(7999) + '尾'));
  for (const v of goal.verification) assert.ok(prompt.includes(v.description));
  assert.ok(prompt.includes('## 输出要求'));
  assert.equal(prompt.split('\n').filter(line => line.startsWith('- reports/')).length, reviewPaths.length);
  assert.ok(!prompt.includes('文件清单不完整'));
});
