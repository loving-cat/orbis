/** 使用合成账本检查任务视图和未标来源的兼容性。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as result from '../src/tasks/task-result.js';
import { buildLeadPrompt, buildMemberPrompt, LEAD_PHASE } from '../src/tasks/task-prompts.js';
import { applyContextHygiene, resolveHygiene } from '../src/context-hygiene.js';

const base = {
  id: 'tr_x', key: 'job1', state: 'queued', origin: { roomId: 'r' }, revision: 1,
  goal: { requirement: '日报', scope: '苹果', deliverables: ['报告'],
    verification: [{ id: 'ok', kind: 'expert', description: '确认数字' }] },
  createdAt: 1, updatedAt: 2, progress: { unmet: ['还要核对三月'] },
};
const extension = { kind: 'extension', id: 'assets', name: '素材库' };
const view = (fields, opts) => result.taskView({ ...base, ...fields }, opts);
test('交付写入前仍为 active，自动重试、已暂停、取消与受阻分开', () => {
  for (const state of ['queued', 'running', 'verifying', 'waiting_dependency', 'completed']) {
    assert.equal(view({ state }).phase, 'active');
    assert.equal(view({ state }).state, '');
  }
  const blocked = view({ state: 'blocked', flags: { blockedReason: '缺文件' } });
  assert.equal(blocked.phase, 'needs_user');
  assert.match(blocked.reason, /缺文件.*三月/);
  const detail = '等待任务使用的目录解锁';
  assert.match(view({ state: 'blocked', reason: detail }).reason, /目录解锁.*三月/);
  const retry = view({ state: 'blocked', flags: { blockedReason: detail }, retryAt: 5000 });
  assert.equal(retry.phase, 'active');
  assert.match(retry.reason, /目录解锁.*重试/);
  assert.equal(view({ state: 'blocked', retryAt: 5000 }).phase, 'active');
  assert.equal(view({ state: 'paused_user' }).phase, 'paused');
  assert.equal(view({ state: 'cancelled', reason: '不要了' }).reason, '不要了');
  assert.equal(view({ state: 'cancelled' }).state, 'cancelled');
  for (const state of ['waiting_input', 'waiting_approval', 'paused_budget']) {
    assert.equal(view({ state }).phase, 'needs_user');
  }
  assert.equal(view({ scanIssue: { file: 'tr_x.json' } }).phase, 'needs_user');
});
test('只返回同版最近完成申请正文，文件按批准集合去重，删除后仍可见缺失', () => {
  const attempt = (text, revision = 1, phaseKind = 'apply_completion') => ({
    state: 'settled', revision, taskRunId: base.id, result: { phaseKind, text },
  });
  const run = { state: 'completed', delivery: { artifacts: ['a','b','a'] },
    attempts: [attempt('初稿'), attempt('终稿'), attempt('别版',2), attempt('后来',1,'progress')] };
  const metadata = new Map([['a', { name: 'x', mime: 'text/plain', size: 3, sha256: 'hash', path: '/archive/a', private: 42 }]]);
  assert.ok(!view(run).result);
  const item = view(run,{ metadata });
  assert.equal(item.result.summary, '终稿');
  assert.equal(item.phase, 'done');
  assert.equal(item.result.files.length, 2);
  assert.deepEqual(item.result.files[1], { id: 'b', missing: true });
  assert.ok(!JSON.stringify(item).includes('archive') && !JSON.stringify(item).includes('private'));
  assert.equal(view(run, { metadata, local: true }).result.files[0].path, '/archive/a');
});
test('有来源的编号紧随目标，换 key 必须带完整简报，成员与普通聊天保持不变', () => {
  const lead = taskRun => buildLeadPrompt({ phase: LEAD_PHASE.plan, taskRun });
  assert.doesNotMatch(lead(base), /来源：|确认数字|交给提交方/);
  const one = { ...base, source: extension }, two = { ...one, key: 'job2' };
  assert.equal(buildMemberPrompt({ childTaskRun: base }), buildMemberPrompt({ childTaskRun: one }));
  assert.match(lead(one), /任务目标：日报\n来源：扩展「素材库」，编号 job1\n范围：苹果/);
  const msgs = [one,two].map(x => ({ role: 'user', content: lead(x) }));
  const reply = applyContextHygiene(msgs, resolveHygiene({ dedupe: true })).messages[1].content;
  assert.equal(reply, lead(two));
  assert.match(reply, /1\. 确认数字/);
  assert.match(reply, /申请完成那一轮的回复会原样交给提交方/);
  for (const [kind, label] of [['sdk','嵌入程序'],['client','客户端']]) {
    assert.ok(lead({ ...one, source: { kind } }).includes('来源：' + label + '，编号 job1'));
  }
});
