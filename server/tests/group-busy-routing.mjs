/**
 * 正忙时用户又说了一句：没有明说停下，就不许打断正在干的活，也不许弄丢这句话（FD1）。
 *   node tests/group-busy-routing.mjs
 *
 * 真服务端、真 SDK 会话、真任务宿主，只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';
import { retrySchedulerFor } from '../src/runner/group-retry.js';

const { calls, test, quiet, load, said, send, busyDm, busyTask, busyMembers, busyTalk, workSince, deliveries } = lab;
await lab.start();

const NEW = '写一份新的产品介绍';
const talksSince = (from) => calls.slice(from).filter((call) => call.kind === '旁路');
const queuedNotes = (roomId) => lab.messages(roomId).filter((m) => m.meta?.via === 'round_queued').map((m) => m.text);
const systemSaid = (roomId) => lab.messages(roomId).filter((m) => m.authorType === 'system').map((m) => m.text);
const release = ({ gate, gates = [gate] }) => { for (const one of gates) one.release(); };
const running = (old) => [old].flat().every((call) => !call.aborted);
/** 等这个请求结清，返回怎么结的。 */
const settled = (requestId) => lab.until(() => lab.resultOf(requestId), '回执结清');
/** 由这句话起的一轮：提示词里用户原话自成一段，后面接着点名说明（前面可能有旁路备忘）。 */
const roundsOf = (from, words) => workSince(from).filter((call) => call.ask.split('你是这一轮')[0].split('\n\n').includes(words));

const SCENES = {
  负责人正在做受管任务: (name) => busyTask(name),
  受管任务派给两名成员同时做: (name) => busyMembers(name),
  普通群聊里两名成员在说: (name) => busyTalk(name),
};

// ---------------------------------------------------------------- 闲聊、否定停止、说不清
for (const [scene, enter] of Object.entries(SCENES)) {
  // 同样的场景不插话，跑完一共要多少次模型调用
  const plain = await (async () => {
    const one = await enter(scene + '对照');
    release(one);
    await quiet(one.roomId, 20000);
    lab.setReply(null);
    return workSince(one.from).length;
  })();
  for (const [via, words] of [['http', '别停'], ['ws', '辛苦了'], ['http', '好像有点不对']]) {
    await test(`★ ${scene}时说「${words}」（${via}）：谁都不停，旁路接一句，原来的活照常做完一次`, async () => {
      const one = await enter(scene + words);
      const sent = await send(via, one.roomId, words);
      await lab.until(() => talksSince(one.from).length === 1 && said(one.roomId).includes('旁路答：还在做'), '旁路接一句');
      assert.ok(running(one.old), '正在干的那几段不能断');
      assert.equal(await settled(sent.requestId), 'answer');
      assert.deepEqual(workSince(one.from), [], '不能为这句话另起一轮');
      release(one);
      await quiet(one.roomId, 20000);
      assert.equal(workSince(one.from).length, plain, '做完一共要的模型调用和不插话时一样多');
      assert.deepEqual(roundsOf(one.from, words), []);
      if (one.id) {
        assert.equal(load(one.id).state, 'completed');
        assert.equal(deliveries(one.roomId, one.id).length, 1);
      }
    });
  }
}
for (const words of ['别停', '辛苦了', '好像有点不对']) {
  await test(`私聊正忙时说「${words}」：不断，这句话接着送进去，原来的活做完一次`, async () => {
    const one = await busyDm('私聊' + words);
    await send('ws', one.roomId, words);
    await lab.sleep(150);
    assert.ok(running(one.old));
    release(one);
    await quiet(one.roomId);
    assert.equal(workSince(one.from).length, 1);
    assert.match(workSince(one.from)[0].ask, new RegExp(words));
    assert.equal(said(one.roomId, 'bot').filter((text) => text.includes('整理旧报表')).length, 1);
  });
}

// ---------------------------------------------------------------- 补充和新要求
await test('★ 负责人正在说话：没有特征的要求直接交给他，不另起一轮', async () => {
  const one = await busyTask('负责人在说');
  const sent = await send('http', one.roomId, '图表用折线');
  await lab.sleep(100);
  assert.ok(running(one.old));
  release(one);
  await quiet(one.roomId);
  assert.ok(workSince(one.from)[0].said.some((text) => /群聊补充.*\n图表用折线/.test(text)), '下一次模型调用就要看到这句');
  assert.equal(await settled(sent.requestId), 'amend');
  assert.equal(load(one.id).state, 'completed');
  assert.equal(deliveries(one.roomId, one.id).length, 1);
});

await test('「追加要求：改成蓝色」：只有一名成员在干就交给他；两名都在干先问清楚给谁', async () => {
  const solo = await busyTalk('一名成员', { n: 1 });
  await send('ws', solo.roomId, '追加要求：改成蓝色');
  release(solo);
  await quiet(solo.roomId);
  assert.ok(workSince(solo.from)[0].said.some((text) => text.includes('追加要求：改成蓝色')));
  assert.ok(running(solo.old));

  const pair = await busyTalk('两名成员');
  const sent = await send('http', pair.roomId, '追加要求：改成蓝色');
  assert.ok(running(pair.old));
  assert.match(systemSaid(pair.roomId).at(-1), /请 @ 一位正在执行的成员/);
  assert.equal(await settled(sent.requestId), 'clarification');
  release(pair);
  await quiet(pair.roomId);
});

for (const via of ['http', 'ws']) {
  await test(`★ 这一轮还没完时提新要求（${via}）：不打断，排在后面，做完只起一次`, async () => {
    const one = await busyTalk('排队' + via);
    await send(via, one.roomId, NEW);
    assert.match(queuedNotes(one.roomId).join(), /甲、.*乙手上的活还没做完，这条排在后面/);
    assert.equal(lab.messages(one.roomId).find((m) => m.text === NEW).meta.queued, 'followUp', 'App 靠它标出「排在它后面」');
    await lab.sleep(150);
    assert.ok(running(one.old));
    assert.deepEqual(workSince(one.from), []);
    release(one);
    await quiet(one.roomId);
    assert.equal(roundsOf(one.from, NEW).length, 1);
    assert.equal(said(one.roomId, 'bot').filter((text) => text.includes('一起看看')).length, 2, '原来那两份回答都在');
    const { queued, waits } = lab.messages(one.roomId).find((m) => m.text === NEW).meta;
    assert.deepEqual([queued, waits], [undefined, undefined], '开始之后就不再标着排队');
  });
}

await test('连着提两条新要求：按先后各做一次', async () => {
  const one = await busyTalk('排两条');
  await send('http', one.roomId, '写第一份介绍');
  await send('ws', one.roomId, '写第二份介绍');
  release(one);
  await quiet(one.roomId);
  assert.deepEqual(workSince(one.from).map((call) => call.ask.slice(0, 6)), ['写第一份介绍', '写第二份介绍']);
  const [first, second] = workSince(one.from);
  assert.doesNotMatch(JSON.stringify(first.messages), /写第二份介绍/, '旁观者补课和群聊记录不能带进尚未轮到的要求');
  assert.match(second.ask, /写第二份介绍/);
});

await test('点名忙、闲成员派新活：两人各收到原文及附件，不得借旧任务的报告通道', async () => {
  const one = await busyMembers('混合点名', {
    works: ['旧子活'],
    reply: (call) => {
      if (call.kind !== '工作' || !call.ask.includes('新单标记')) return null;
      if (!call.tools.includes('task_report') || call.used.includes('task_report')) return '第二轮需求已处理';
      return { tool: 'task_report', args: { phase: 'apply_completion', done: ['串单交付'], evidence: [{ ref: '串单交付' }] } };
    },
  });
  const words = `@${one.bots[1].name} @${one.bots[2].name} 第二轮需求：${NEW} 新单标记${'甲'.repeat(1200)}全文末尾`;
  await send('http', one.roomId, words, { attachments: [lab.upload('样稿.txt', '新单的文件内容')] });
  release(one);
  await quiet(one.roomId, 20000);
  const tasks = [load(one.id), ...lab.childrenOf(one.id)];
  assert.deepEqual(tasks.map((task) => task.state), ['completed', 'completed']);
  assert.doesNotMatch(JSON.stringify(tasks), /串单交付|新单标记/);
  const recipients = workSince(one.from).filter((call) => call.ask.includes('新单标记'));
  assert.equal(recipients.length, 2);
  for (const call of recipients) {
    assert.equal(call.tools.includes('task_report'), false);
    assert.match(call.ask, /全文末尾/);
    assert.match(call.ask, /新单的文件内容/);
  }
  for (const bot of one.bots.slice(1)) {
    assert.equal(lab.messages(one.roomId).filter((m) => m.authorId === bot.id && m.text.includes('第二轮需求')).length, 1);
  }
});

await test('排队后改名：交给原来点名的成员，不能按旧名字改派负责人', async () => {
  const one = await busyTalk('队里改名');
  const target = one.bots[1];
  await send('ws', one.roomId, `@${target.name} 第二轮需求：写一个简介`);
  lab.store.updateBot(target.id, { name: '更新后的名字' });
  release(one);
  await quiet(one.roomId);
  const answers = lab.messages(one.roomId).filter((m) => m.authorType === 'bot' && m.text.includes('第二轮需求'));
  assert.deepEqual(answers.map((m) => m.authorId), [target.id]);
});

await test('★ 成员在做受管任务、负责人闲着：新要求马上开始，成员不停；负责人再叫到正忙的人也不打断他', async () => {
  const one = await busyMembers('边做边接', { reply: (call, bots) => {
    // 群历史里可能引用「你被分配的子任务」。本轮接力应直接交稿，不能让默认替身误调任务工具。
    if (call.kind !== '工作') return null;
    if (call.ask.includes('你手上那件做完之后再处理这条')) return '新介绍的初稿已写好';
    return call.ask.startsWith(NEW) ? '@' + bots[1].name + ' 你来写初稿' : null;
  } });
  await send('http', one.roomId, NEW);
  await lab.until(() => said(one.roomId).some((text) => text.includes('正在忙：这句已经放进它的待办')), '把话放进正忙成员的待办');
  const [round] = roundsOf(one.from, NEW);
  assert.match(round.ask, /还在做之前的活，别叫停/, '负责人要知道谁正忙');
  assert.ok(running(one.old), '两名成员都没断');
  release(one);
  await quiet(one.roomId, 20000);
  assert.ok(running(one.old));
  assert.equal(load(one.id).state, 'completed');
  assert.deepEqual(lab.childrenOf(one.id).map((run) => run.state), ['completed', 'completed']);
  assert.equal(deliveries(one.roomId, one.id).length, 1);
  assert.ok(calls.some((call) => call.said.some((text) => /你手上那件做完之后再处理这条/.test(text))));
  const handoff = workSince(one.from).filter((call) => call.ask.includes('你手上那件做完之后再处理这条'));
  const drafts = lab.messages(one.roomId).filter((m) => m.text === '新介绍的初稿已写好' && m.status === 'done');
  assert.deepEqual(drafts.map((m) => m.authorId), [one.bots[1].id], '转派的甲只交一次，不能写入旧任务');
  assert.doesNotMatch(JSON.stringify(lab.childrenOf(one.id)), /新介绍的初稿已写好/);
  assert.equal(handoff.length, 1);
  assert.equal(handoff[0].tools.includes('task_report'), false, '同事派来的新事也不能占用旧任务的验收通道');
});

await test('★ 点名找一个正在做受管任务的人提新要求：等他做完再开始', async () => {
  const one = await busyMembers('点名忙人', { works: ['子活甲'] });
  const words = `@${one.bots[1].name} 第二轮需求：${NEW}`;
  await send('ws', one.roomId, words);
  await lab.sleep(100);
  assert.ok(running(one.old));
  assert.equal(queuedNotes(one.roomId).length, 1);
  release(one);
  await quiet(one.roomId, 20000);
  assert.equal(roundsOf(one.from, words).length, 1);
  assert.equal(load(one.id).state, 'completed');
});

// ---------------------------------------------------------------- 排着的那条：撤掉、提前、重启
await test('有要求排在后面时说「停」：手上的停下，排着的也撤掉并说清楚；重启也不会再冒出来', async () => {
  const one = await busyTalk('停掉排队');
  await send('http', one.roomId, NEW);
  await send('ws', one.roomId, '停');
  await quiet(one.roomId);
  assert.match(systemSaid(one.roomId).at(-1), /^已停下。\n排在后面的 1 条要求也一起撤掉了/);
  assert.deepEqual(workSince(one.from), []);
  await lab.restart();
  await lab.sleep(200);
  assert.deepEqual(workSince(one.from), []);
});

await test('按停止按钮也一样：排着的撤掉并说清楚', async () => {
  const one = await busyTalk('按钮停排队');
  await send('http', one.roomId, NEW);
  await lab.pressStop('ws', one.roomId);
  await quiet(one.roomId);
  assert.match(systemSaid(one.roomId).at(-1), /排在后面的 1 条要求也一起撤掉了/);
  assert.deepEqual(workSince(one.from), []);
});

await test('★ 「停下，先做这个」：手上的停下，马上做排着的那条，别的照样排着', async () => {
  const one = await busyTalk('提前做');
  await send('http', one.roomId, '写第一份介绍');
  await send('http', one.roomId, '写第二份介绍');
  await send('ws', one.roomId, '停下，先做这个');
  await quiet(one.roomId);
  assert.ok([one.old].flat().every((call) => call.aborted));
  assert.deepEqual(workSince(one.from).map((call) => call.ask.slice(0, 6)), ['写第二份介绍', '写第一份介绍']);
  assert.ok(!systemSaid(one.roomId).some((text) => text.includes('撤掉')));
});

await test('★ 有要求排着时说「停止原方案，改做…」：先做新说的，排着的那条做完接着做', async () => {
  const one = await busyTalk('插到前面');
  await send('http', one.roomId, NEW);
  await send('ws', one.roomId, '停止原方案，改做首页');
  await quiet(one.roomId);
  assert.ok([one.old].flat().every((call) => call.aborted));
  assert.deepEqual(workSince(one.from).map((call) => call.ask.split('\n')[0]), ['停止原方案，改做首页', NEW]);
});

for (const [kind, enter] of [['私聊', busyDm], ['群聊', busyTalk]]) {
  await test(`★ ${kind}里说了「停下，改做首页」马上又说「停」：首页那件也不做了`, async () => {
    const one = await enter('连停' + kind);
    await lab.wsOf('平板');
    lab.hold('改做首页'); // 首页那件起步之后也不会一下子做完
    const sent = [await send('ws', one.roomId, '停下，改做首页'), await send('http', one.roomId, '停', { device: '平板' })];
    await quiet(one.roomId);
    assert.ok([one.old].flat().every((call) => call.aborted));
    assert.ok(workSince(one.from).every((call) => call.aborted), '最多刚起步就被停掉');
    assert.equal(said(one.roomId, 'bot').filter((text) => text.includes('改做首页')).length, 0);
    assert.ok(systemSaid(one.roomId).at(-1).startsWith('已停下'));
    assert.ok(await settled(sent[0].requestId));
    assert.ok(await lab.until(() => lab.resultOf(sent[1].requestId, '平板'), '第二条的回执'));
  });
}

await test('★ 排着的时候服务端重启：接着排，不用重新发', async () => {
  const one = await busyTalk('重启排队');
  await send('http', one.roomId, NEW);
  await lab.restart();
  await quiet(one.roomId);
  assert.equal(roundsOf(one.from, NEW).length, 1);
  await lab.restart();
  await lab.sleep(200);
  assert.equal(roundsOf(one.from, NEW).length, 1, '做过的不会再来一遍');
});

// ---------------------------------------------------------------- 收尾竞态、到点续派、兼容
await test('★ 正好在收尾时说的话：不管落在哪一刻都有人听到，而且只听到一次', async () => {
  const { roomId, bots } = lab.department('收尾竞态');
  for (let i = 0; i < 24; i += 1) {
    const gate = lab.hold(`第${i}件事`);
    await send('ws', roomId, `@${bots[1].name} 第${i}件事`);
    await gate.seen;
    gate.release();
    await lab.sleep(i * 1.5);
    const words = i % 2 ? `追加要求：第${i}号颜色` : `做第${i}号海报`;
    await send(i % 3 ? 'ws' : 'http', roomId, words);
    await quiet(roomId);
    const turns = calls.filter((call) => call.kind === '工作' && call.messages.filter((m) => m.role === 'user').at(-1) && call.ask.includes(words) && !call.used.length);
    assert.equal(turns.length, 1, `第 ${i} 次：「${words}」被处理了 ${turns.length} 次`);
  }
});

/** 点几名成员的名，但他们的模型通路正好在熔断：系统答应 ms 毫秒后自动接着做（真实是 1 分钟）。 */
async function retryLater(name, { n = 1, ms = 500 } = {}) {
  const { runner, store } = lab;
  const room = lab.department(name);
  const asked = room.bots.slice(1, 1 + n);
  retrySchedulerFor(runner).ladder = [ms];
  for (const bot of asked) store.updateBot(bot.id, { model: runner.modelLabel() });
  while (runner.breakerFor(asked[0].id).breaker.state !== 'open') runner.markGroupFailed(asked[0].id, { kind: 'server', status: 503 });
  await send('http', room.roomId, `${asked.map((bot) => '@' + bot.name).join(' ')} 各写一段`);
  await lab.until(() => lab.messages(room.roomId).filter((m) => m.meta?.via === 'upstream_retry_scheduled').length === n, '排上续派');
  runner.markGroupHealthy(asked[0].id);
  return { ...room, from: calls.length, retried: () => workSince(room.from ?? 0).filter((call) => call.ask.includes('上游已恢复') && asked.some((bot) => call.ask.includes('@' + bot.name))) };
}

await test('★ 上游故障后到点续派：不打断正在做的受管任务，等它做完再续', async () => {
  const one = await retryLater('续派遇忙');
  const gate = lab.hold('任务目标：旧活');
  const id = await lab.createTask(one.roomId, '旧活');
  const old = await gate.seen;
  await lab.sleep(800);
  assert.equal(old.aborted, false, '到点续派不是用户叫停');
  gate.release();
  await quiet(one.roomId);
  assert.equal(load(id).state, 'completed');
  assert.equal(one.retried().length, 1);
});

await test('★ 答应了稍后自动接着做：用户随口一句话不会把它弄丢；两名成员都要续上', async () => {
  const one = await retryLater('续派闲聊', { n: 2 });
  await send('ws', one.roomId, '好的，不急');
  await lab.until(() => one.retried().length === 2, '两名成员都续上');
  await quiet(one.roomId);
  assert.equal(one.retried().length, 2);
});

await test('答应了稍后自动接着做时说「停」：不再续，也不把「停」当成新活', async () => {
  const one = await retryLater('续派叫停');
  await send('ws', one.roomId, '停');
  await lab.sleep(700);
  await quiet(one.roomId);
  assert.equal(systemSaid(one.roomId).at(-1), '已停下。');
  assert.deepEqual(workSince(one.from), []);
});

await test('全双工关闭：新要求照旧打断重来', async () => {
  lab.runner.fullDuplexEnabled = false;
  try {
    const one = await busyTalk('不开全双工');
    await send('http', one.roomId, NEW, { requestId: undefined });
    await quiet(one.roomId);
    assert.ok(one.old.every((call) => call.aborted));
    assert.equal(roundsOf(one.from, NEW).length, 1);
  } finally {
    lab.runner.fullDuplexEnabled = true;
  }
});

await test('开了决策器但它答不上来：照规则走，同样不打断', async () => {
  let asked = 0;
  lab.store.decisionRoute = () => { asked += 1; return { enabled: true, mode: 'custom', baseUrl: 'http://127.0.0.1:9', apiKey: 'none', model: 'none' }; };
  try {
    const one = await busyTalk('决策器坏了');
    await send('http', one.roomId, NEW);
    await send('ws', one.roomId, '感觉不太对');
    await lab.until(() => said(one.roomId).includes('旁路答：还在做'), '旁路先答完'); // 答的时候活正好做完，会按最新情况重说一遍
    assert.ok(running(one.old));
    release(one);
    await quiet(one.roomId);
    assert.equal(roundsOf(one.from, NEW).length, 1);
    assert.equal(talksSince(one.from).length, 1);
    assert.ok(asked > 0, '确实去问过决策器');
  } finally {
    delete lab.store.decisionRoute;
  }
});

await lab.finish('正忙时插话');
