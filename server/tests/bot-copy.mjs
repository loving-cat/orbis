/** 从其他空间复制 Bot：收哪些内容，怎么认出同一次提交。 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { findCopy, planBotCopy } from '../src/services/bot-copy.js';

const opId = 'copy-op-1';
const full = {
  opId, name: '编辑', tagline: '写稿子的', emoji: '✍️', avatarShape: 3, avatarColor: '#12AB34', persona: ' 写短句。\n',
  skills: [{ title: '标题', howto: '短一点' }], model: 'g/m', thinking: 'low',
};

test('只留要带的内容，人设一个字不动', () => {
  const { opId: _, ...content } = full;
  const plan = planBotCopy({ ...full, id: 'b_1', role: 'main', createdBy: 'system', enabled: false, mcpServers: ['fs'], maxTokens: 9, memory: '记住我' });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.input, content);
});

test('技能只带标题和做法，编号不跟过来', () => {
  const { input } = planBotCopy({ ...full, skills: [{ id: 'sk_1', title: '标题', howto: '短一点', createdAt: 1 }, null, '乱写', { title: 5 }] });
  assert.deepEqual(input.skills, [{ title: '标题', howto: '短一点' }, ...Array(3).fill({ title: '', howto: '' })]);
  assert.deepEqual(planBotCopy({ ...full, skills: '不是列表' }).input.skills, []);
});

test('认不出的思考档位不收，用这个空间的默认值', () => {
  for (const thinking of [undefined, null, '', '很深', 3]) assert.ok(!('thinking' in planBotCopy({ ...full, thinking }).input), String(thinking));
});

test('名字去掉前后空格，太长先截断再查重名', () => {
  assert.equal(planBotCopy({ ...full, name: '  编辑  ' }).input.name, '编辑');
  assert.equal(planBotCopy({ ...full, name: '长'.repeat(50) }).input.name, '长'.repeat(40));
  assert.equal(planBotCopy({ ...full, name: '   ' }).code, 'NAME_REQUIRED');
});

test('几个字符拼成的符号不会被切坏', () => {
  for (const emoji of ['👨‍👩‍👧‍👦', '👩🏽‍❤️‍👨🏻', '🏴󠁧󠁢󠁥󠁮󠁧󠁿']) assert.equal(planBotCopy({ ...full, emoji }).input.emoji, emoji);
});

test('操作号不对就不收', () => {
  for (const bad of [undefined, null, 5, 'short', 'a'.repeat(65), '有中文的操作号', 'copy:op:123456']) {
    assert.equal(planBotCopy({ ...full, opId: bad }).code, 'BOT_OP', String(bad));
  }
  for (const body of [undefined, null, 'text', []]) assert.equal(planBotCopy(body).code, 'BOT_OP');
});

test('同一次提交认得出来，内容变了也认得出来', () => {
  const { by } = planBotCopy(full);
  const made = { id: 'b_1', createdBy: by };
  const bots = [{ id: 'chief', createdBy: 'system' }, { id: 'b_0', createdBy: null }, { id: 'b_2', createdBy: 7 }, made];
  assert.deepEqual(findCopy(bots, planBotCopy({ ...full, extra: 1 }).by), { bot: made, same: true });
  assert.deepEqual(findCopy(bots, planBotCopy({ ...full, name: '换了' }).by), { bot: made, same: false });
  assert.equal(findCopy(bots, planBotCopy({ ...full, opId: 'copy-op-12' }).by), null, '操作号只差结尾也不能认错');
});
