/**
 * 只建组不开工、验收不过不空转、主控停得下派出去的活。
 *   node tests/idle-group.mjs
 *
 * 真服务端、真 SDK 会话、真任务宿主，只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';

const { calls, test, quiet, load, said, send, setReply, store } = lab;
await lab.start();

const chiefRoom = store.ensureDm(store.mainBot().id).id;
const roots = () => store.taskRuns.listAll().taskRuns.filter((run) => !run.parentTaskId);
const groupOf = (name) => Object.values(store.state.rooms).find((room) => room.kind === 'group' && room.name === name);
const membersOf = (id) => lab.childrenOf(id).map((run) => [store.getBot(run.owner.leadBotId).name, run.state]);
/** 这次用户输入之后用过的工具里，某个工具拿到的回话。 */
const resultOfTool = (call, name) => {
  const id = call.messages.flatMap((m) => m.tool_calls ?? []).findLast((c) => c.function.name === name)?.id;
  const got = call.messages.findLast((m) => m.role === 'tool' && m.tool_call_id === id)?.content;
  return typeof got === 'string' ? got : (got ?? []).map((c) => c.text ?? '').join('');
};
const team = (name) => ({
  name, topic: '负责自动化运营', lead: name + '组长',
  members: ['组长', '甲', '乙'].map((one) => ({ name: name + one, tagline: '干活', persona: one + '人设' })),
});
/** 主控接单：新建一个组。goal 是它自己写的目标，用户没说过。 */
const newGroup = (name, routing = {}) => ({ tool: 'accept_task', args: {
  kind: 'accept_task',
  goal: { requirement: `建立${name}，先搭好班子并完成首次开工分工`, verification: [{ kind: 'expert', description: '分工完成' }] },
  routing: { type: 'new', departmentSpec: team(name), ...routing },
} });
const asChief = (call) => call.kind === '工作' && call.tools.includes('accept_task') && !/^任务目标：/.test(call.ask);
// 只有负责人能派活；成员的简报里都有「交回给负责人」这一句。群聊记录里也会念到别人的简报，不能拿它认人
const isLead = (call) => call.kind === '工作' && call.tools.includes('assign_member_task');
const isMember = (call) => call.kind === '工作' && !isLead(call) && call.ask.includes('做完把结果交回给负责人');
/** 组里有没有人开工：负责人和成员的提示词都以这两句开头。 */
const startedWork = (from) => calls.slice(from).filter((call) => /^任务目标：|你被分配的子任务/.test(call.ask));
/** 组里没有人干过活、说过话。 */
const untouched = (name) => !lab.said(groupOf(name).id).length && store.taskRuns.listAll().taskRuns
  .every((run) => (run.attempts ?? []).every((one) => !groupOf(name).botIds.includes(one.botId)));

// ---------------------------------------------------------------- 只建组
await test('★ 用户只说建组：组建好就停，没有人开工，主控问一句要做什么', async () => {
  const from = calls.length;
  setReply((call) => (asChief(call) && !call.used.length ? newGroup('自动化运营组') : null));
  await send('http', chiefRoom, '帮我建一个自动化运营组');
  await quiet(chiefRoom);
  const room = groupOf('自动化运营组');
  assert.ok(room, '组要真的建好');
  assert.equal(startedWork(from).length, 0, '没说要做什么，谁都不该开工');
  assert.deepEqual(roots().filter((run) => !['completed', 'cancelled'].includes(run.state)), []);
  const answered = calls.findLast((call) => asChief(call) && call.used.includes('accept_task'));
  assert.match(resultOfTool(answered, 'accept_task'), /没有派活/);
});

await test('★ 用户说了要做什么：照样一句话建组并开工', async () => {
  const from = calls.length;
  setReply((call) => (asChief(call) && !call.used.length
    ? newGroup('排期组', { userAsk: '把下周的公众号排期做出来' }) : null));
  await send('ws', chiefRoom, '建个排期组，把下周的公众号排期做出来！');
  await lab.until(() => startedWork(from).length, '负责人开工');
  const room = groupOf('排期组');
  await quiet(room.id);
  await quiet(chiefRoom);
  assert.equal(roots().find((run) => run.owner.departmentId === room.id)?.state, 'completed');
});

await test('★ 活是前面几句里说过的，也算用户说了', async () => {
  setReply(() => '好，要不要拉个组来做？');
  await send('http', chiefRoom, '我想把上个月的退款原因理一遍');
  await quiet(chiefRoom);
  const from = calls.length;
  setReply((call) => (asChief(call) && !call.used.length
    ? newGroup('退款组', { userAsk: '把上个月的退款原因理一遍' }) : null));
  await send('http', chiefRoom, '行，拉个组');
  await lab.until(() => startedWork(from).length, '负责人开工');
  await quiet(groupOf('退款组').id);
  await quiet(chiefRoom);
});

await test('★ 主控编了一句用户没说过的话：不建组也不开工，提醒它照抄原话；改成不填就只建组', async () => {
  const from = calls.length;
  setReply((call) => {
    if (!asChief(call)) return null;
    if (!call.used.length) return newGroup('客服组', { userAsk: '梳理客服流程并输出四份规范' });
    return call.used.length === 1 ? newGroup('客服组') : null;
  });
  await send('http', chiefRoom, '再建一个客服组');
  await quiet(chiefRoom);
  const second = calls.slice(from).find((call) => asChief(call) && call.used.length === 1);
  assert.match(resultOfTool(second, 'accept_task'), /用户没说过/);
  assert.equal(Object.values(store.state.rooms).filter((room) => room.name === '客服组').length, 1, '被退回的那次不能先把组建出来');
  assert.equal(startedWork(from).length, 0);
});

for (const [how, name, userAsk] of [['整句', '选题组', '帮我拉一个热点选题组'], ['摘几个字', '选题二组', '热点选题']]) {
  await test(`★ 把「建个组」这句话本身当成活（${how}）：一样退回`, async () => {
    const from = calls.length;
    setReply((call) => {
      if (!asChief(call)) return null;
      if (!call.used.length) return newGroup(name, { userAsk });
      return call.used.length === 1 ? newGroup(name, { departmentOnly: true }) : null;
    });
    await send('http', chiefRoom, '帮我拉一个热点选题组吧');
    await quiet(chiefRoom);
    assert.match(resultOfTool(calls.slice(from).find((call) => call.used.length === 1), 'accept_task'), /写的是建组本身/);
    assert.ok(untouched(name));
  });
}

// ---------------------------------------------------------------- 自己动手建、一次建好几个
/** 主控接单时选「自己做」，再在执行里动手；work 按它这一段用过几次工具给出下一步。 */
const byItself = (words, work) => (call) => {
  if (asChief(call) && call.ask.includes(words) && !call.used.length) return { tool: 'accept_task', args: {
    kind: 'accept_task', goal: { requirement: words, verification: [{ kind: 'receipt', description: '组已建好' }] }, routing: { type: 'direct' },
  } };
  return call.ask.startsWith('任务目标：' + words) && call.tools.includes('create_department') ? work[call.used.length]?.() ?? null : null;
};
const build = (name, extra = {}) => ({ tool: 'create_department', args: { ...team(name), ...extra } });
const dispatchTo = (name) => ({ tool: 'dispatch_to_department', args: { groupId: groupOf(name).id, task: '先把首次分工做了' } });

await test('★ 主控自己动手建组：一样只建不开工；想替用户派活会被拦下，这件事由它自己收尾', async () => {
  const from = calls.length;
  setReply(byItself('建个素材组', [() => build('素材组'), () => dispatchTo('素材组')]));
  await send('http', chiefRoom, '帮我建个素材组');
  await quiet(chiefRoom);
  const after = (tool) => resultOfTool(calls.slice(from).find((call) => call.used.at(-1) === tool), tool);
  assert.match(after('create_department'), /「素材组」已建好，没有派活/);
  assert.match(after('dispatch_to_department'), /「素材组」已建好，没有派活/);
  assert.ok(untouched('素材组'));
  const run = roots().find((one) => one.goal.requirement === '建个素材组');
  assert.deepEqual([run.state, run.owner.departmentId], ['completed', chiefRoom]);
});

/** 等交到这个组名下的活做完、主控也总结完，返回每件是谁做的（只建组的那条没有人做过，不算）。 */
async function doneBy(name) {
  const mine = () => roots().filter((run) => run.owner.departmentId === groupOf(name).id && run.attempts.length);
  await lab.until(() => mine().length && mine().every((run) => run.state === 'completed'), name + '做完');
  await quiet(chiefRoom);
  return mine().map((run) => run.attempts.map((one) => store.getBot(one.botId).name));
}
const chiefName = store.mainBot().name;

await test('★ 用户说了要做什么：主控自己动手建组时，把这件事整件交过去，由组里的人做完', async () => {
  const from = calls.length;
  setReply(byItself('建个周报组', [() => build('周报组', { userAsk: '把这周的周报写了' })]));
  await send('http', chiefRoom, '建个周报组，把这周的周报写了');
  await quiet(chiefRoom);
  assert.deepEqual(await doneBy('周报组'), [[chiefName, '周报组组长']]);
  const claimed = calls.slice(from).find((call) => call.used.at(-1) === 'task_report' && call.used.includes('create_department'));
  assert.match(resultOfTool(claimed, 'task_report'), /这件事已经交给「周报组」/);
});

const claim = { tool: 'task_report', args: { phase: 'apply_completion', done: ['已经安排好了'] } };
for (const [how, steps] of [
  ['交出去之后', (name) => [() => dispatchTo(name), () => claim]],
  ['交出去之前', (name) => [() => claim, () => dispatchTo(name)]],
  ['和交出去同时', (name) => [() => ({ tools: [claim, dispatchTo(name)] })]],
]) {
  await test(`★ 主控做到一半把活派给已有的部门，${how}申请完成：不算数，由那个部门做完`, async () => {
    const name = how + '的部门';
    lab.department(name);
    setReply(byItself('月底盘点' + how, steps(name)));
    await send('http', chiefRoom, '月底盘点' + how);
    assert.deepEqual(await doneBy(name), [[chiefName, name + '组长']]);
  });
}

/** 主控接单：派给已有的部门。 */
const sendTo = (name, extra = {}) => ({ tool: 'accept_task', args: {
  kind: 'accept_task', goal: { requirement: name + '的活', verification: [{ kind: 'expert', description: '有结果' }] },
  routing: { type: 'existing', departmentId: groupOf(name).id, ...extra },
} });
/** 主控在接单那一轮里，按用过几次工具依次走这几步。 */
const whileAccepting = (words, steps) => (call) => (asChief(call) && call.ask.includes(words) ? steps[call.used.length]?.() ?? null : null);

for (const [how, topic, run, then] of [
  ['接单时再提交一次', '晚报', whileAccepting, newGroup],
  ['接单时按编号派', '早报', whileAccepting, sendTo],
  ['自己动手时再建一次', '简报', byItself, build],
  ['自己动手时按编号派', '海报', byItself, sendTo],
]) {
  const first = run === byItself ? build : newGroup;
  const howMany = (name) => Object.values(store.state.rooms).filter((room) => room.name === name).length;

  await test(`★ 先只建了组（${how}）：用户没说过的活派不出去`, async () => {
    const name = topic + '一组';
    const from = calls.length;
    setReply(run('建个' + name, [() => first(name), () => then(name, { userAsk: '先把首次分工做了' }), () => then(name)]));
    await send('http', chiefRoom, '帮我建个' + name);
    await quiet(chiefRoom);
    const told = [2, 3].map((n) => calls.slice(from).find((call) => call.used.length === n)).map((call) => resultOfTool(call, call.used.at(-1)));
    assert.match(told[0], /用户没说过/);
    assert.match(told[1], /已建好，没有派活/);
    assert.equal(howMany(name), 1);
    assert.ok(untouched(name));
  });

  await test(`★ 先只建了组（${how}）：用户说过的活，补上原话就派给它，不再建一个同名的`, async () => {
    const name = topic + '二组';
    setReply(run('建个' + name, [() => first(name), () => then(name, { userAsk: '把明天的稿子写了' })]));
    await send('ws', chiefRoom, `建个${name}，把明天的稿子写了`);
    await quiet(chiefRoom);
    assert.equal(howMany(name), 1);
    assert.deepEqual(await doneBy(name), [[...(run === byItself ? [chiefName] : []), name + '组长']]);
  });
}

await test('★ 一句话里先建组、再要主控自己做一件事：两样都办', async () => {
  const self = { kind: 'accept_task', goal: { requirement: '查一下后天的天气', verification: [{ kind: 'receipt', description: '有结果' }] }, routing: { type: 'direct' } };
  setReply(whileAccepting('建个气象组', [() => newGroup('气象组'), () => ({ tool: 'accept_task', args: self })]));
  await send('http', chiefRoom, '建个气象组，你自己查一下后天的天气');
  await quiet(chiefRoom);
  assert.ok(untouched('气象组'));
  assert.deepEqual(roots().filter((run) => run.goal.requirement === '查一下后天的天气').map((run) => [run.state, run.owner.departmentId]), [['completed', chiefRoom]]);
});

await test('★ 一句话里先建组、再派别的活：活不会被建组那次顶掉；第二件活照实说没派', async () => {
  const [one, two] = ['校对组', '翻译组'].map((name) => lab.department(name));
  const from = calls.length;
  setReply(whileAccepting('建个题库组', [() => newGroup('题库组'), () => sendTo('校对组'), () => sendTo('翻译组')]));
  await send('http', chiefRoom, '建个题库组，让校对组校对，让翻译组翻译');
  await quiet(chiefRoom);
  await quiet(one.roomId);
  assert.ok(untouched('题库组'));
  assert.match(resultOfTool(calls.slice(from).find((call) => call.used.length === 3), 'accept_task'), /没有派给「翻译组」/);
  assert.deepEqual([one, two].map(({ roomId }) => roots().filter((run) => run.owner.departmentId === roomId).map((run) => run.state)), [['completed'], []]);
});

for (const [how, build1st] of [['建组在前', true], ['派活在前', false]]) {
  await test(`★ 建组和派给别的组同时提交（${how}）：两样都办`, async () => {
    const [born, other] = [how + '新组', how + '老组'];
    const { roomId } = lab.department(other);
    const both = () => (build1st ? [newGroup(born), sendTo(other)] : [sendTo(other), newGroup(born)]);
    setReply(whileAccepting('建个' + born, [() => ({ tools: both() })]));
    await send('http', chiefRoom, `建个${born}，让${other}把稿子校对了`);
    await quiet(chiefRoom);
    await quiet(roomId);
    assert.ok(untouched(born));
    assert.deepEqual(roots().filter((run) => run.owner.departmentId === roomId).map((run) => run.state), ['completed']);
  });
}

await test('★ 自己动手时同时建两个组、都带着活：两个都建出来，只交得出一件，另一个照实说没派', async () => {
  const from = calls.length;
  const [one, two] = ['采购组', '仓储组'];
  setReply(byItself('建采购和仓储', [() => ({ tools: [one, two].map((name) => build(name, { userAsk: '把月底盘点做了' })) })]));
  await send('http', chiefRoom, '建采购和仓储两个组，把月底盘点做了');
  await quiet(chiefRoom);
  for (const name of [one, two]) assert.equal(Object.values(store.state.rooms).filter((room) => room.name === name).length, 1, name);
  const answers = calls.slice(from).find((call) => call.used.length === 2 && call.used[0] === 'create_department').messages
    .filter((m) => m.role === 'tool').slice(-2).map((m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text ?? '').join('')));
  assert.equal(answers.filter((text) => /已经交给负责人/.test(text)).length, 1, answers.join('\n'));
  assert.equal(answers.filter((text) => /已建好，但它的活还没派/.test(text)).length, 1, answers.join('\n'));
  const [taker, other] = untouched(one) && roots().some((run) => run.owner.departmentId === groupOf(two).id) ? [two, one] : [one, two];
  assert.deepEqual(await doneBy(taker), [[chiefName, taker + '组长']]);
  assert.ok(untouched(other));
});

for (const [how, names, reply] of [
  ['接单时一次提两个', ['直播组', '短视频组'], (call) => (asChief(call) && call.ask.includes('建两个组') && !call.used.length
    ? { tools: [newGroup('直播组'), newGroup('短视频组')] } : null)],
  ['自己动手连着建', ['售前组', '售后组'], byItself('建两个组', [() => build('售前组'), () => build('售后组')])],
]) {
  await test(`★ 「帮我建两个组」（${how}）：两个都建出来，各建一次，谁都不开工`, async () => {
    setReply(reply);
    await send('ws', chiefRoom, `帮我建两个组：${names.join('、')}`);
    await quiet(chiefRoom);
    for (const name of names) {
      assert.equal(Object.values(store.state.rooms).filter((room) => room.name === name).length, 1, name);
      assert.ok(untouched(name), name);
    }
  });
}

await test('★ 一句话里要派两件活：只派得出一件，第二件照实说没派，不能让主控以为都派了', async () => {
  const [one, two] = ['文案组', '设计组'].map((name) => lab.department(name));
  const send2 = ({ roomId }) => ({ tool: 'accept_task', args: {
    kind: 'accept_task', goal: { requirement: '活', verification: [{ kind: 'expert', description: '有结果' }] }, routing: { type: 'existing', departmentId: roomId },
  } });
  const from = calls.length;
  setReply((call) => (asChief(call) && call.ask.includes('文案组写') && !call.used.length ? { tools: [send2(one), send2(two)] } : null));
  await send('http', chiefRoom, '让文案组写稿，让设计组出图');
  await quiet(one.roomId);
  await quiet(chiefRoom);
  assert.match(resultOfTool(calls.slice(from).find((call) => call.used.length === 2), 'accept_task'), /没有派给「设计组」/);
  assert.deepEqual([one, two].map(({ roomId }) => roots().filter((run) => run.owner.departmentId === roomId).length), [1, 0]);
});

// ---------------------------------------------------------------- 验收
/** 负责人把活派给两名成员；verification 就是它随手写的验收条件。被交回来几次，它就重派几次。 */
async function groupTask(name, verification, member) {
  const { roomId, bots } = lab.department(name);
  let round = 0;
  setReply((call) => {
    if (isLead(call)) {
      if (call.used.includes('assign_member_task')) return member ? '分好了，等他们交' : null;
      if (call.used.length || (round && !member)) return null;
      round += 1;
      return { tools: [1, 2].map((i) => ({ tool: 'assign_member_task', args: {
        memberBotId: bots[i].id, requirement: `${name}子活${i}第${round}次`, verification,
      } })) };
    }
    return isMember(call) ? member?.(call) ?? null : null;
  });
  const from = calls.length;
  const gate = lab.hold('任务目标：' + name + '大活');
  const id = await lab.createTask(roomId, name + '大活');
  await gate.seen;
  return { roomId, id, from, begin: gate.release };
}
const memberRounds = (from) => calls.slice(from).filter((call) => isMember(call) && !call.used.length);

await test('★ 「格式」条件没写查什么：交给独立复核按描述核对，一次就过，不让成员空转', async () => {
  const { roomId, id, from, begin } = await groupTask('没规格', [
    { kind: 'format', description: '字段清单齐全' }, { kind: 'format', description: '写明口径' },
  ]);
  begin();
  await quiet(roomId, 40000);
  assert.deepEqual(membersOf(id).map(([, state]) => state), ['completed', 'completed']);
  assert.equal(load(id).state, 'completed');
  assert.equal(memberRounds(from).length, 2, '两名成员各做一段就够');
  const review = calls.slice(from).find((call) => call.kind === '评审' && call.ask.includes('字段清单齐全'));
  assert.ok(review, '没写规格的格式条件要有人核对');
});

/** 每次申请完成都换一句「还差什么」：换个说法不算推进。 */
let draft = 0;
const neverEnough = (call) => (call.used.includes('task_report') ? null : { tool: 'task_report', args: {
  phase: 'apply_completion', done: ['第' + (++draft) + '稿'], unmet: ['口径还没对齐（第' + draft + '稿）'],
} });
const THREE_REPORTS = [{ kind: 'count', description: '交三份报告', spec: { count: 3 } }];

await test('★ 怎么改都过不了：同样的缺项出现三次就停下，把缺什么写给成员和用户', async () => {
  const { roomId, id, from, begin } = await groupTask('过不了', THREE_REPORTS, neverEnough);
  begin();
  await quiet(roomId, 60000);
  const kids = lab.childrenOf(id);
  for (const kid of kids) assert.ok(kid.attempts.length <= 3, `每份活最多交三次，实际 ${kid.attempts.length} 次`);
  assert.ok(memberRounds(from).length <= 18, `负责人最多重派两次，成员一共 ${memberRounds(from).length} 段`);
  assert.equal(load(id).state, 'blocked', '重派两次还不行，总任务停下来等用户');
  const stuck = kids.filter((kid) => kid.state === 'blocked');
  assert.equal(stuck.length, 2);
  for (const kid of stuck) assert.match(kid.flags.blockedReason, /交了 3 次都没通过验收，一直卡在同样的地方：.*交三份报告/);
  assert.match(load(id).flags.blockedReason, /交三份报告/);
  const again = memberRounds(from).filter((call) => call.ask.includes('上一轮还差这些')).map((call) => call.ask);
  assert.equal(again.length, memberRounds(from).length / 3 * 2, '每次返工都要告诉成员缺什么，同样的缺项也不能省');
  for (const ask of again) assert.match(ask, /交三份报告/);
  assert.ok(again.some((ask) => ask.includes('已经 2 次没通过验收')));
});

await test('★ 一个人受阻、另一个额度用完：总任务也停在「额度用完」，不会显示还在排队', async () => {
  const { roomId, id, begin } = await groupTask('额度', THREE_REPORTS, neverEnough);
  // 负责人一段、一名成员三段、另一名只剩两段
  await store.taskRuns.mutate(id, { mutate: (run) => ({ ...run, budget: { ...run.budget, maxRuns: 6 } }) });
  begin();
  await quiet(roomId, 60000);
  assert.deepEqual(membersOf(id).map(([, state]) => state).sort(), ['blocked', 'paused_budget']);
  assert.equal(load(id).state, 'paused_budget');
});

// ---------------------------------------------------------------- 主控叫停
/** 主控把活派给一个已有的部门，停在两名成员都还没回话的时候：主控这边是闲的，活在群里跑。 */
async function sent(name, members) {
  const { roomId, bots } = lab.department(name, members);
  setReply((call) => {
    if (asChief(call)) {
      return call.ask.includes(name) && !call.used.length ? { tool: 'accept_task', args: {
        kind: 'accept_task', goal: { requirement: name + '大活', verification: [{ kind: 'expert', description: '有结果' }] },
        routing: { type: 'existing', departmentId: roomId },
      } } : null;
    }
    if (!isLead(call)) return null;
    const given = call.messages.flatMap((m) => m.tool_calls ?? []).some((c) => c.function.name === 'assign_member_task');
    return given ? null : { tools: [1, 2].map((i) => ({ tool: 'assign_member_task', args: {
      memberBotId: bots[i].id, requirement: `${name}子活${i}`, verification: [{ kind: 'expert', description: '有结果' }],
    } })) };
  });
  const gates = [1, 2].map((i) => lab.hold(`你被分配的子任务：${name}子活${i}`));
  await send('http', chiefRoom, `让他们把${name}大活做了`);
  const old = await Promise.all(gates.map((gate) => gate.seen));
  await quiet(chiefRoom);
  const id = roots().find((run) => run.owner.departmentId === roomId).id;
  assert.equal(load(id).origin.roomId, chiefRoom);
  return { name, roomId, bots, id, old, from: calls.length };
}
/** 主控这一轮用一次工具，再说一句话收尾。返回工具给它的回话。 */
async function chiefUses(words, tool, args = {}) {
  const from = calls.length;
  setReply((call) => (asChief(call) && !call.used.length ? { tool, args } : null));
  const { requestId } = await send('http', chiefRoom, words);
  await quiet(chiefRoom, 20000);
  assert.equal(await lab.settled(requestId), 'answer');
  setReply(null);
  const after = calls.slice(from).find((call) => asChief(call) && call.used.includes(tool));
  return resultOfTool(after, tool);
}
const stopped = (roomId) => lab.messages(roomId).filter((m) => m.meta?.via === 'user_stop').map((m) => m.text);
/** 等「已停下」写出来：要等被叫停的人真的退出才写，电脑忙时会晚一点。 */
const says = async (roomId, words) => {
  await lab.until(() => words.test(stopped(roomId).at(-1)), '写出来', 10000).catch(() => {});
  assert.match(stopped(roomId).at(-1) ?? '', words);
};

for (const via of ['http', 'ws']) {
  await test(`★ 跟主控说「停」（${via}）：群里的人真的停下，两边都写明停了哪件；在群里说「继续」接着做`, async () => {
    const { name, roomId, id, old, from } = await sent('叫停' + via);
    const { requestId } = await send(via, chiefRoom, '停');
    await lab.until(() => old.every((call) => call.aborted), '两名成员的调用都断开');
    for (const room of [chiefRoom, roomId]) await says(room, new RegExp(`^已停下「${name}大活」`));
    assert.equal(calls.length, from, '「停」不该再起一轮');
    assert.equal(load(id).state, 'paused_user');
    assert.equal(await lab.settled(requestId), 'answer');
    await send(via, roomId, '继续');
    await quiet(roomId);
    assert.equal(load(id).state, 'completed');
    assert.deepEqual(membersOf(id).map(([, state]) => state), ['completed', 'completed']);
  });
}

for (const how of ['不点名', '点名部门']) {
  await test(`★ 主控用工具叫停（${how}）：成员真的停下，回话写清停了哪件、还有没有人在跑；跟主控说「继续」接着做`, async () => {
    const { name, roomId, id, old } = await sent('工具停' + how);
    const told = await chiefUses('你去叫他们别再跑了', 'task_stop', how === '点名部门' ? { target: name } : {});
    assert.ok(old.every((call) => call.aborted));
    assert.equal(load(id).state, 'paused_user');
    assert.ok(told.includes(`「${name}大活」（${name}，${id}）：已暂停`), told);
    assert.match(told, /现在没有人在跑了/);
    for (const room of [chiefRoom, roomId]) assert.match(stopped(room).at(-1), new RegExp(`^已停下「${name}大活」`));
    const from = calls.length;
    await send('http', chiefRoom, '继续');
    await quiet(roomId);
    await quiet(chiefRoom);
    assert.equal(load(id).state, 'completed');
    const chief = calls.slice(from).filter(asChief).map((call) => call.ask);
    assert.equal(chief.length, 1, '直接接上，不用主控再想一轮；等整件事做完才总结一次');
    assert.match(chief[0], new RegExp(`主控汇总轮[^]*你之前把「${name}大活」`));
  });
}

await test('★ 派出去的活受阻、解除后又做完：主控各说一次，成员自己的分工不叫醒它', async () => {
  const { roomId, bots } = lab.department('先卡后好');
  setReply((call) => {
    if (asChief(call)) return call.ask.includes('先卡后好') && !call.used.length ? { tool: 'accept_task', args: {
      kind: 'accept_task', goal: { requirement: '先卡后好大活', verification: THREE_REPORTS },
      routing: { type: 'existing', departmentId: roomId },
    } } : null;
    if (!isLead(call)) return null;
    if (call.messages.flatMap((m) => m.tool_calls ?? []).some((c) => c.function.name === 'assign_member_task')) return neverEnough(call);
    return { tool: 'assign_member_task', args: { memberBotId: bots[1].id, requirement: '子活', verification: [{ kind: 'expert', description: '有结果' }] } };
  });
  await send('http', chiefRoom, '让他们把先卡后好大活做了');
  const id = await lab.until(() => roots().find((run) => run.owner.departmentId === roomId)?.id, '活派出去');
  await lab.until(() => load(id).state === 'blocked', '总任务受阻', 20000);
  await quiet(chiefRoom);
  const summaries = () => lab.messages(chiefRoom).filter((m) => m.meta?.via === 'chief_summary' && m.createdAt >= load(id).createdAt);
  assert.equal(summaries().length, 1, '一名成员做完了不算，整件事受阻才说');
  await store.taskRuns.mutate(id, { mutate: (run) => ({ ...run, goal: { ...run.goal,
    verification: run.goal.verification.map((one) => ({ ...one, kind: 'expert', spec: {} })) } }) });
  await lab.card(id, 'unblock');
  await lab.until(() => load(id).state === 'completed', '解除后做完', 20000);
  await quiet(chiefRoom);
  assert.equal(summaries().length, 2, '做完的结果不能因为受阻时说过就漏掉');
});

await test('★ 主控看进度：列出每个人在不在跑；停下之后说清已经停住；说「让他们接着做」由主控接上，不另派一遍', async () => {
  const { roomId, bots, id } = await sent('看进度');
  const during = await chiefUses('他们做到哪了', 'task_status');
  assert.match(during, /现在有 2 个人在跑：/);
  for (const bot of bots.slice(1)) assert.ok(during.includes(`- ${bot.name}：正在跑，做了 1 段`), during);
  await send('http', chiefRoom, '停');
  await quiet(roomId);
  const after = await chiefUses('现在还有人在跑吗', 'task_status', { taskRunId: id });
  assert.match(after, /现在没有人在跑\n已经停住，不会自己再动/);
  assert.match(await chiefUses('让他们接着做吧', 'task_unblock', { taskRunId: id }), /已经接着做了/);
  await quiet(roomId);
  assert.equal(load(id).state, 'completed');
  assert.equal(roots().filter((run) => run.owner.departmentId === roomId).length, 1);
});

await test('★ 主控正在说话时说「停」：先停它这一轮，写明群里的活还在做；再说一次「停」，群里的也停', async () => {
  const { name, roomId, id, old } = await sent('边说边停');
  setReply(null);
  const gate = lab.hold('查一下明天的天气');
  await send('http', chiefRoom, '查一下明天的天气');
  const talking = await gate.seen;
  await send('ws', chiefRoom, '停');
  await lab.until(() => talking.aborted, '主控这一轮断开');
  await says(chiefRoom, new RegExp(`^已停下。\n「${name}大活」不受影响，会接着做。$`));
  assert.ok(old.every((call) => !call.aborted));
  await send('ws', chiefRoom, '停');
  await lab.until(() => old.every((call) => call.aborted), '两名成员的调用都断开');
  await quiet(roomId);
  assert.equal(load(id).state, 'paused_user');
  await lab.card(id, 'cancel');
});

await test('跟主控说「算了」：多半在回它的话，群里的活不受影响', async () => {
  const { roomId, id, old } = await sent('算了');
  await send('http', chiefRoom, '算了');
  await quiet(chiefRoom);
  assert.ok(old.every((call) => !call.aborted));
  assert.notEqual(load(id).state, 'paused_user');
  await send('http', roomId, '停');
  await quiet(roomId);
});

await test('★ 一个组在跑时，后派给别的组的活马上开工，不用等前一个做完', async () => {
  const many = ['组长', '甲', '乙', '丙'];
  const first = await sent('先派的', many);
  const second = lab.department('后派的', many);
  await lab.createTask(second.roomId, '后派的大活');
  await lab.until(() => calls.some((call) => call.ask.includes('任务目标：后派的大活')), '后派的组开工', 3000);
  assert.ok(first.old.every((call) => !call.aborted), '先派的还在跑，不受影响');
  await quiet(second.roomId);
  await send('http', first.roomId, '停');
  await quiet(first.roomId);
});

await test('★ 好几件在跑时说「取消」：先都停下，不一次全取消；点名哪件再取消哪件', async () => {
  // 同时能跑几个按最大的部门算：人多一点，两件活才能一起跑
  const many = ['组长', '甲', '乙', '丙', '丁', '戊', '己'];
  const one = await sent('甲件', many);
  const two = await sent('乙件', many);
  await send('http', chiefRoom, '取消');
  await lab.until(() => [...one.old, ...two.old].every((call) => call.aborted), '四名成员的调用都断开');
  await says(chiefRoom, /^已停下 2 件事：.*\n要彻底取消哪一件/);
  assert.deepEqual([load(one.id).state, load(two.id).state], ['paused_user', 'paused_user']);
  const told = await chiefUses('甲件那个不要了', 'task_stop', { target: one.id, cancel: true });
  assert.ok(told.includes(`${one.id}）：已取消`), told);
  assert.deepEqual([load(one.id).state, load(two.id).state], ['cancelled', 'paused_user']);
});

await test('★ 群里只是在聊、没有任务：主控看得见，也能按部门名停下', async () => {
  const { roomId, old } = await lab.busyTalk('闲聊组');
  assert.match(await chiefUses('现在谁在跑', 'task_status'), /别处还有人在跑：「闲聊组」/);
  const told = await chiefUses('把闲聊组停了', 'task_stop', { target: '闲聊组' });
  assert.match(told, /「闲聊组」里正在说的都停下了/);
  await quiet(roomId);
  assert.ok(old.every((call) => call.aborted));
  assert.match(await chiefUses('把没有的组停了', 'task_stop', { target: '没有的组' }), /找不到「没有的组」/);
});

lab.finish('只建组与空转');
