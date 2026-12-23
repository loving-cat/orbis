/**
 * 派活与成员私聊互不串（假模型，真存储、真工具、真执行器，不连网）：
 *   node tests/delegated-isolation.mjs
 *
 * ## 守什么
 *
 * 派活就跑在成员自己的私聊里，用户随时可能在同一个私聊里跟它说话。两边混了，用户会看到：
 *
 *   · 派活人交回来的结果里，夹着成员给用户画的图；
 *   · 用户问成员的话，回复刚看到，活一干完就没了；
 *   · 成员私聊挂着红点，点进去什么都没有。
 */
import assert from 'node:assert/strict';
import { gate, openScriptedBots, sleep, until } from './helpers/scripted-bots.mjs';

const {
  store, makeRunner, hire, chief, ask, names, all, shown, unread, test, finish,
} = await openScriptedBots('delegated-isolation');
const { isMemoryMaterial } = await import('../src/memory-digest.js');

/** 派活人：把一件事派给 worker，回来说一句「已交付」 */
const delegate = (worker, tool = 'message_bot') => async (me) => {
  await me.use(tool, { botId: worker.id, task: '派来的活' });
  me.say('已交付');
};
const caller = (worker) => hire('派活人', delegate(worker));

await test('★ 排队：成员先忙用户的事，那一轮的图和回复不算派活的交付，也不被藏掉', async () => {
  const runner = makeRunner();
  const started = gate();
  const go = gate();
  const worker = hire('画师', async (me, text) => {
    if (!text.includes('派来的活')) {
      started.open();
      await go.wait;
      await me.sendImage('给用户的.svg');
      return me.say('这是你要的');
    }
    await me.sendImage('给派活人的.svg');
    return me.say('派活做完了');
  });
  const boss = caller(worker);
  const forUser = ask(runner, worker, '给我画一张');
  await started.wait;
  const job = ask(runner, boss);
  await sleep(60); // 派活已经撞上「正在忙」，开始等
  go.open();
  await Promise.all([forUser, job]);

  assert.deepEqual(names(all(boss)), ['给派活人的.svg'], '派活人只拿到自己那一单的图');
  assert.deepEqual(shown(worker).map((m) => m.text), ['给用户的.svg', '这是你要的'], '用户要的图和回复都还在');
  assert.deepEqual(names(shown(worker)), ['给用户的.svg']);
});

await test('★ 旁路提问：成员在干派来的活时用户问一句，回答一直留在私聊里', async () => {
  const runner = makeRunner({ sideAnswer: '做到一半了' });
  const working = gate();
  const go = gate();
  const worker = hire('画师', async (me) => {
    working.open();
    await go.wait;
    me.say('派活做完了');
  });
  const boss = caller(worker);
  const job = ask(runner, boss);
  await working.wait;
  const sent = await runner.send(worker.dm, '现在什么进度了？');
  assert.equal(sent.duplex, 'side_reply');
  await until(() => shown(worker).some((m) => m.text === '做到一半了' && m.status === 'done'), '旁路回答');
  go.open();
  await job;

  assert.deepEqual(shown(worker).map((m) => m.text), ['现在什么进度了？', '做到一半了']);
  assert.ok(!all(boss).some((m) => String(m.text).includes('做到一半了')), '旁路回答不混进派活的结果');
});

for (const duplex of [true, false]) {
  const mode = duplex ? '全双工' : '没开全双工';
  await test(`★ 插话（${mode}，还没出字）：回答用户的那条气泡不折叠、不隐藏、算未读`, async () => {
    const runner = makeRunner({ duplex });
    const working = gate();
    const worker = hire('画师', async (me) => {
      const heard = me.heard();
      working.open();
      assert.match(await heard, /换成蓝色/);
      await me.sendImage(`蓝色-${duplex}.svg`);
      me.say('好，已经换成蓝色');
    });
    const boss = caller(worker);
    const job = ask(runner, boss);
    await working.wait;
    await runner.send(worker.dm, '顺便换成蓝色', { duplexMode: duplex ? 'amend' : 'auto' });
    await job;

    assert.deepEqual(shown(worker).map((m) => m.text), ['顺便换成蓝色', `蓝色-${duplex}.svg`, '好，已经换成蓝色']);
    assert.equal(unread(worker), 2, '图和回答都是给用户看的');
    assert.deepEqual(names(all(boss)), [`蓝色-${duplex}.svg`], '派活人照样拿到图');
    assert.ok(all(boss).some((m) => m.kind === 'delegated' && m.text === '好，已经换成蓝色'));
  });

  await test(`★ 插话（${mode}，已经写了半截）：半截归进度，另起的那条回答用户`, async () => {
    const runner = makeRunner({ duplex });
    const working = gate();
    const worker = hire('画师', async (me) => {
      const heard = me.heard();
      me.begin('先查一下素材');
      working.open();
      await heard;
      me.end('先查一下素材');
      me.say('改好了，按你说的来');
    });
    const boss = caller(worker);
    const job = ask(runner, boss);
    await working.wait;
    await runner.send(worker.dm, '标题别超过十个字', { duplexMode: duplex ? 'amend' : 'auto' });
    await job;

    assert.deepEqual(shown(worker).map((m) => m.text), ['标题别超过十个字', '改好了，按你说的来']);
    assert.equal(unread(worker), 1);
    assert.equal(all(worker).filter((m) => m.meta?.internal === true).length, 1, '半截那条已经交给派活人，照旧收起');
  });
}

await test('★ 插话赶在收尾的当口：没有下一条了，仅有的那条就要看得见', async () => {
  const runner = makeRunner();
  const written = gate();
  const sent = gate();
  const worker = hire('画师', async (me) => {
    me.say('做完了，图在桌面上');
    written.open();
    await sent.wait; // 话已经说完，这一轮还没结束
  });
  const job = ask(runner, caller(worker));
  await written.wait;
  await runner.send(worker.dm, '快一点', { duplexMode: 'amend' });
  sent.open();
  await job;
  assert.ok(shown(worker).some((m) => m.text === '做完了，图在桌面上'), '不能让用户的话下面空着');
});

await test('★ 单独发图：不留红点、不进记忆，派活人只收到一份', async () => {
  for (const asChief of [false, true]) {
    const runner = makeRunner({ attach: true });
    const file = `海报-${asChief}.svg`;
    const worker = hire('画师', async (me) => {
      await me.sendImage(file, '派活用的图注');
      me.say('画好了');
    });
    const boss = asChief ? chief(delegate(worker)) : caller(worker);
    await ask(runner, boss);
    assert.deepEqual(names(all(boss)), [file], asChief ? '主控：并进自己那条回复' : '普通 Bot：直投那条带着，自己的气泡不再挂');
    assert.equal(unread(worker), 0, '用户没跟它说过话，不该有红点');
    assert.ok(!all(worker).some((m) => isMemoryMaterial(m)), '派活的图注不进私人记忆');
  }
});

await test('★ 干活途中弹给用户的选择卡片：活干完了还在，用户仍然能点', async () => {
  const runner = makeRunner();
  const worker = hire('画师', async (me) => {
    await me.use('ask_user', { question: '用红色还是蓝色？', options: [{ label: '红' }, { label: '蓝' }] });
    me.say('先按红色做完了');
  });
  await ask(runner, caller(worker));
  assert.deepEqual(shown(worker).map((m) => [m.kind, m.text]), [['ask', '用红色还是蓝色？']]);
});

await test('★ 转手再派：第二手的图一路交到最初派活的人，中间那位的私聊不多出消息', async () => {
  const runner = makeRunner();
  const artist = hire('画师', async (me) => {
    await me.sendImage('转手的图.svg');
    me.say('图好了');
  });
  const middle = hire('中间人', async (me) => {
    await me.use('message_bot', { botId: artist.id, task: '再派一手' });
    me.say('都齐了');
  });
  const boss = caller(middle);
  await ask(runner, boss);

  assert.deepEqual(names(all(boss)), ['转手的图.svg']);
  assert.equal(all(boss).find((m) => m.kind === 'delegated').text, '都齐了', '交付正文是中间人的，不是画师的');
  assert.deepEqual(shown(middle), [], '中间人的私聊里没有用户没问过的话');
  assert.equal(unread(middle), 0);
});

await test('★ 异步派出去的结果回来晚了：不混进成员手上的下一单，也不会丢', async () => {
  const runner = makeRunner();
  const slow = gate();
  const busy = gate();
  const finish = gate();
  const artist = hire('画师', async (me) => {
    await slow.wait;
    await me.sendImage('上一单的图.svg');
    me.say('图好了');
  });
  const middle = hire('中间人', async (me, text) => {
    if (text.includes('派来的活')) {
      await me.use('dispatch_bot', { botId: artist.id, task: '后台画' });
      return me.say('先交差');
    }
    busy.open();
    await finish.wait;
    return me.say('第二单做完');
  });
  await ask(runner, caller(middle));
  const second = hire('派活人', async (me) => {
    await me.use('message_bot', { botId: middle.id, task: '第二单' });
    me.say('已交付');
  });
  const job = ask(runner, second);
  await busy.wait;
  slow.open();
  await until(() => all(middle).some((m) => m.kind === 'delegated'), '画师的结果回到中间人那里');
  finish.open();
  await job;

  assert.deepEqual(names(all(second)), [], '第二单没有图');
  assert.deepEqual(names(shown(middle)), ['上一单的图.svg'], '没人接手的结果留在中间人的私聊里看得到');
});

await test('派活没跑成：已经单独发过的图留在成员私聊里看得到', async () => {
  const runner = makeRunner();
  runner.escalate = () => {};
  const worker = hire('画师', async (me) => {
    await me.sendImage('没交出去的图.svg');
    throw new Error('上游坏了');
  });
  await ask(runner, caller(worker));
  assert.deepEqual(names(shown(worker)), ['没交出去的图.svg']);
});

finish();
