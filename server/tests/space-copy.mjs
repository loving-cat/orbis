/** S10：从其他空间复制 Bot。真的两个空间：只带该带的、互不影响、点两次只建一个、同名和模型不可用都说清楚。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { addModel, addSpace, client, serve, sleep, until } from './fixtures/space-lab.mjs';

const first = await serve();
const me = client(first);
const model = await addModel(me);
await me.call('PATCH', '/api/bots/chief', { model: model.slug });
const [ops, dev] = await Promise.all([addSpace(me, '运营', model.slug), addSpace(me, '开发', model.slug)]);

const bots = async ({ at }, who = me) => (await who.call('GET', at + '/api/bots')).body.bots;
const botIn = async (space, id, who) => (await bots(space, who)).find((bot) => bot.id === id);
const copy = (space, body, who = me) => who.call('POST', space.at + '/api/bots/copy', body);
let op = 0;
const opId = () => `copy-op-${++op}`;

/** 界面上看得到、能改的那些内容。 */
const shown = ({ name, tagline, emoji, avatarShape, avatarColor, persona, skills, model: chosen, thinking }) => ({
  name, tagline, emoji, avatarShape, avatarColor, persona, model: chosen, thinking, skills: skills.map(({ title, howto }) => ({ title, howto })),
});

const { bot: made } = (await me.call('POST', ops.at + '/api/bots', {
  name: '编辑', tagline: '写稿子的', emoji: '✍️', avatarShape: 3, avatarColor: '#12ab34', persona: '写短句，不写空话。',
  skills: [{ title: '标题', howto: '不超过二十个字' }, { title: '校对', howto: '念一遍' }], model: model.slug, thinking: 'low',
})).body;
const source = await botIn(ops, made.id);

test('只带界面上看得到的内容，多塞的一概不收', async () => {
  const got = await copy(dev, {
    ...shown(source), opId: opId(),
    id: source.id, role: 'main', createdBy: 'system', enabled: false, createdAt: 1,
    mcpServers: ['filesystem'], reserveTokens: 1234, keepRecentTokens: 1234, contextWindow: 9999, maxTokens: 9999,
    skills: source.skills.map((skill) => ({ ...skill, extra: '别的' })), memory: '记住我', roomIds: ['dm_chief'], attachments: ['f_1'],
  });
  assert.equal(got.status, 200, got.text);
  const { bot } = got.body;
  assert.deepEqual(shown(bot), shown(source));
  assert.notEqual(bot.id, source.id);
  assert.equal(bot.role, 'member');
  assert.equal(bot.enabled, true);
  assert.deepEqual(bot.mcpServers, []);
  for (const key of ['reserveTokens', 'keepRecentTokens', 'contextWindow', 'maxTokens']) assert.equal(bot[key], null, key);
  const old = new Set(source.skills.map((skill) => skill.id));
  assert.ok(bot.skills.every((skill) => skill.id && !old.has(skill.id) && !('extra' in skill)), '技能是新的一份');
  assert.ok(!('memory' in bot) && !('roomIds' in bot) && !('attachments' in bot));

  const { rooms } = (await me.call('GET', dev.at + '/api/state')).body;
  const mine = rooms.filter((room) => room.botIds.includes(bot.id));
  assert.deepEqual(mine.map((room) => room.kind), ['dm'], '只有自己的私聊，不进任何群');
});

test('两边各改各的，源一点没变', async () => {
  const twin = (await bots(dev)).find((bot) => bot.name === source.name);
  assert.deepEqual(await botIn(ops, source.id), source, '复制不动源');
  await me.call('PATCH', dev.at + '/api/bots/' + twin.id, { name: '改了名', persona: '另一套', skills: [] });
  assert.deepEqual(await botIn(ops, source.id), source, '改副本不动源');
  await me.call('PATCH', ops.at + '/api/bots/' + source.id, { tagline: '源改了', persona: '源的新人设' });
  const after = await botIn(dev, twin.id);
  assert.deepEqual([after.name, after.tagline, after.persona, after.skills], ['改了名', source.tagline, '另一套', []], '改源不动副本');
  const gone = await me.admin('DELETE', '/api/bots/' + source.id, undefined, { at: ops.at });
  assert.equal(gone.status, 200, gone.text);
  assert.ok(await botIn(dev, twin.id), '删掉源，副本还在');
});

test('同一次提交点几次都只建一个，主服务重启后重发也一样', async () => {
  const body = { opId: opId(), name: '只建一个', persona: '甲' };
  const answers = await Promise.all([copy(dev, body), copy(dev, body), copy(dev, body)]);
  assert.deepEqual(answers.map((got) => got.status), [200, 200, 200]);
  assert.equal(new Set(answers.map((got) => got.body.bot.id)).size, 1);
  const other = await copy(dev, { ...body, name: '换了内容' });
  assert.deepEqual([other.status, other.body.code], [409, 'BOT_OP'], '同一个操作号不能拿来建另一个');
  assert.equal((await bots(dev)).filter((bot) => ['只建一个', '换了内容'].includes(bot.name)).length, 1);

  const file = path.join(dev.dir, 'data', 'state.json');
  await until(() => fs.readFileSync(file, 'utf8').includes('只建一个'), '副本存进空间自己的数据');
  await first.kill();
  await sleep(500);
  const again = client(await serve());
  // 两个空间一起等：只等 dev 的话，下一个用例头一次读 ops 时它可能还没起来
  for (const space of [dev, ops]) await until(async () => (await again.call('GET', space.at + '/api/bots')).status === 200, '空间重新起来');
  const resent = await copy(dev, body, again);
  assert.deepEqual([resent.status, resent.body.bot?.id], [200, answers[0].body.bot.id]);
  assert.equal((await bots(dev, again)).filter((bot) => bot.name === '只建一个').length, 1);
  Object.assign(me, again);
});

test('同名、模型不可用、缺名字、缺操作号都不建，说清是哪一样', async () => {
  const before = (await bots(dev)).length;
  const refused = async (body) => { const got = await copy(dev, body); return [got.status, got.body.code]; };
  assert.deepEqual(await refused({ opId: opId(), name: ' 只建一个 ' }), [409, 'BOT_DUPLICATE'], '前后空格不算改名');
  assert.deepEqual(await refused({ opId: opId(), name: '新来的', model: 'gone/fixture' }), [400, 'MODEL_INVALID']);
  assert.deepEqual(await refused({ opId: opId(), name: '  ' }), [400, 'NAME_REQUIRED']);
  assert.deepEqual(await refused({ name: '新来的' }), [400, 'BOT_OP']);
  assert.equal((await bots(dev)).length, before);
});

test('复制主 Bot 得到普通成员，原来的主 Bot 不动', async () => {
  const main = await botIn(ops, 'chief');
  const got = await copy(dev, { ...shown({ ...main, skills: main.skills ?? [] }), opId: opId(), name: '像助手的' });
  assert.equal(got.status, 200, got.text);
  assert.equal(got.body.bot.role, 'member');
  assert.equal((await bots(dev)).filter((bot) => bot.role === 'main').length, 1);
  assert.deepEqual(await botIn(ops, 'chief'), main);
  const gone = await me.admin('DELETE', '/api/bots/' + got.body.bot.id, undefined, { at: dev.at });
  assert.equal(gone.status, 200, '普通成员删得掉');
});

test('个人空间也能当目标', async () => {
  const twin = (await bots(dev)).find((bot) => bot.name === '改了名');
  const got = await copy({ at: '' }, { ...shown(twin), opId: opId() });
  assert.equal(got.status, 200, got.text);
  assert.ok(await botIn({ at: '' }, got.body.bot.id));
  assert.equal(await botIn(dev, got.body.bot.id), undefined);
});
