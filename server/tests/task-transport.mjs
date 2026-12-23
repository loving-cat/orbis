/** 跨端任务投影契约。Flutter 从同一份静态样本重放列表、详情和事件。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { projectTaskRun, projectTaskRunList, summarizeChildren } from '../src/tasks/task-transport.js';

const { parent, owners, frames } = JSON.parse(readFileSync(new URL('./fixtures/task-transport.json', import.meta.url)));
const root = { ...parent, owner: { departmentId: parent.departmentId }, goal: { requirement: parent.title } };
const nameOf = (id) => ({ bot1: '甲', bot2: '乙' })[id];
const child = (id, storeVersion, state, botId = owners[id]) => ({
  id, storeVersion, state, owner: { leadBotId: botId }, parentTaskId: root.id, parentRevision: root.revision,
});
const kidsFor = (frame) => frame.childrenVersion.map(([id, version, state]) => child(id, version, state));

for (const [label, frame] of Object.entries(frames)) {
  if (label === 'legacy') continue;
  test(`列表、事件和详情与共用夹具一致 (${label})`, () => {
    const { childrenComplete } = frame;
    const children = childrenComplete ? kidsFor(frame).reverse() : [child('a', 1, 'running')];
    const options = { children, nameOf, childrenComplete };
    const expected = { ...parent, ...frame };
    for (const dto of [
      projectTaskRun(root, options),
      projectTaskRun(root, { ...options, includeDetail: true }),
      projectTaskRunList([root], { childrenOf: () => children, nameOf, childrenComplete })[0],
    ]) {
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(dto[key], value, key);
    }
  });
}

test('旧客户端忽略扩展字段仍能按原结构读取执行中的任务', () => {
  const dto = projectTaskRun(root, { children: kidsFor(frames.running), nameOf });
  const { childrenSummary: { participants, ...summary } } = frames.legacy;
  for (const [key, value] of Object.entries(summary)) assert.equal(dto.childrenSummary[key], value);
  for (const [key, value] of Object.entries(participants[0])) assert.equal(dto.childrenSummary.participants[0][key], value);
});

test('同人多份分工与输入顺序无关，取消不计完成、也不算在跟', () => {
  const jobs = [child('a', 2, 'completed'), child('b', 1, 'running'), child('c', 1, 'cancelled')];
  const summary = summarizeChildren(jobs);
  assert.equal(summary.participants[0].done, false);
  assert.deepEqual(summary, summarizeChildren([...jobs].reverse()));
  assert.equal(summary.total, summary.done + summary.cancelled + summary.running + summary.waiting);
  assert.equal(summary.participantTotal, 2);
  assert.equal(summary.done, 1);
  assert.equal(summary.cancelled, 1);
  const cancelled = summarizeChildren([jobs[2]]);
  assert.equal(cancelled.done, 0);
  assert.equal(cancelled.participants[0].following, false);
  assert.equal(cancelled.participants[0].done, false);
  const split = summarizeChildren([jobs[0], child('b', 2, 'cancelled')]);
  assert.equal(split.participants[0].following, false);
  assert.equal(split.participants[0].done, false);
  assert.equal(split.participants[0].completed, 1);
});

test('先汇总全部任务再截断名单，活动成员优先，名单之外的任务也有版本', () => {
  const jobs = Array.from({ length: 10 }, (_, i) => child(`k${i}`, 1, 'completed', `bot${i}`));
  jobs.push(child('extra', 1, 'paused_user', 'bot9'), child('running', 1, 'running', 'bot9'));
  const summary = summarizeChildren(jobs, { limit: 1 });
  assert.deepEqual(summary, summarizeChildren([...jobs].reverse(), { limit: 1 }));
  assert.equal(summary.participantTotal, 10);
  assert.equal(summary.participantsTruncated, 9);
  assert.equal(summary.participants.length, 1);
  assert.equal(summary.participants[0].botId, 'bot9');
  assert.equal(summary.participants[0].state, 'running');
  assert.equal(summary.participants[0].total, 3);
  assert.equal(projectTaskRun(root, { children: jobs }).childrenVersion.length, 12);
});

test('只投影同一直接父任务、同一版的子任务，按 parentRevision 而非子任务自己的 revision', () => {
  const dto = projectTaskRun(root, { children: [
    { ...child('a', 1, 'running'), revision: 3 },
    { ...child('b', 1, 'running'), parentRevision: 0 },
    { ...child('c', 1, 'running'), parentTaskId: 'other' },
  ] });
  assert.deepEqual(dto.childrenVersion, frames.running.childrenVersion);
  assert.equal(dto.childrenSummary.total, 1);
});

test('未提供子任务或扫描不全不能假装已查询到空集合', () => {
  assert.equal(projectTaskRun(root).childrenComplete, false);
  assert.equal(projectTaskRunList([root])[0].childrenComplete, false);
  assert.equal(projectTaskRun(root, { children: [] }).childrenComplete, true);
  assert.deepEqual(projectTaskRun(root, { children: [] }).childrenVersion, []);
  const broken = Object.assign([], { complete: false });
  const dto = projectTaskRun(root, { children: broken });
  assert.equal(dto.childrenComplete, false);
  assert.equal(dto.childrenVersion, null);
});

test('扩展任务的列表和详情只返回来源三字段，普通任务没有来源标记', () => {
  const source = { kind: 'extension', id: 'assets', name: '素材库' };
  const task = { ...root, source: { ...source, scope: 'hidden' } };
  assert.deepEqual(projectTaskRunList([task])[0].source, source);
  assert.deepEqual(projectTaskRun(task, { includeDetail: true }).source, source);
  for (const kind of ['client', 'sdk']) assert.ok(!('source' in projectTaskRun({ ...root, source: { kind } })));
});
