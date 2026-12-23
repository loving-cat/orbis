/** 委派从发起到实际交付跨越多轮，旧轮、续段和历史裁剪都不能让附件换单或消失。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gate, openScriptedBots, until } from './helpers/scripted-bots.mjs';

const { makeRunner, store, wsDir, chief, hire, ask, all, names, shown, test, finish } =
  await openScriptedBots('delegated-turn');
const { isMemoryMaterial } = await import('../src/memory-digest.js');
setTimeout(() => { console.error('委派轮次用例超时'); process.exit(1); }, 60_000).unref();

function delegate(worker, tool = 'message_bot') {
  return async me => {
    const answer = await me.use(tool, { botId: worker.id, task: '请制作海报' });
    me.say(answer.content[0].text);
  };
}

const call = (me, worker) => me.use('message_bot', { botId: worker.id, task: '请制作海报' });

await test('主控取消后开始新一轮，旧单成员的迟到图片只留在原成员处', async () => {
  const runner = makeRunner();
  const working = gate(), go = gate(), next = gate(), done = gate(), returned = gate();
  const worker = hire('画师', async me => {
    working.open();
    await go.wait;
    await me.sendImage('第一单.svg', '第一单图注');
    me.say('第一单做好了');
  });
  let round = 0;
  const boss = chief(async me => {
    if (!round++) {
      await call(me, worker);
      returned.open();
      return;
    }
    next.open();
    await done.wait;
    me.say('第二单只答文字');
  });
  const first = ask(runner, boss, '第一单');
  await working.wait;
  await runner.abort(boss.dm);
  assert.equal((await first).ok, false);
  await runner.send(boss.dm, '第二单');
  await next.wait;
  go.open();
  await returned.wait;
  done.open();
  await until(() => all(boss).some(m => m.text === '第二单只答文字' && m.status === 'done'), '第二单收尾');
  assert.deepEqual(names(shown(boss)), []);
  assert.deepEqual(names(shown(worker)), ['第一单.svg']);
  assert.ok(!all(worker).some(isMemoryMaterial));
});

await test('主控借图后模型失败，源图恢复可见且图注不进入成员记忆', async () => {
  const runner = makeRunner({ attach: true });
  const worker = hire('画师', async me => {
    await me.sendImage('已交给主控.svg');
    me.say('画完了');
  });
  const boss = chief(async me => {
    const answer = await call(me, worker);
    assert.equal(answer.details.attachments, 1);
    throw Error('模拟主控上游中断');
  });
  const answer = await ask(runner, boss);
  assert.equal(answer.ok, false);
  assert.deepEqual(names(shown(worker)), ['已交给主控.svg']);
  assert.ok(!all(worker).some(isMemoryMaterial));
  assert.ok(!names(shown(boss)).includes('已交给主控.svg'));
});

for (const role of ['主控', '普通 Bot']) {
  await test('★ 成员写好文件后模型才断线，文件仍跟着派活人的回复到用户手里：' + role, async () => {
    const runner = makeRunner({ attach: true });
    const why = [];
    runner.escalate = report => why.push(report.why);
    const file = role + '-半成品.csv';
    const worker = hire('制表', async me => {
      await me.run('write', { path: file }, () => fs.writeFileSync(path.join(wsDir, file), role));
      throw Error('模型连接中断');
    });
    let heard;
    const script = async me => {
      heard = (await call(me, worker)).content[0].text;
      me.say('成员没做完，先给你已有的');
    };
    const boss = role === '主控' ? chief(script) : hire('派活人', script);
    assert.ok((await ask(runner, boss)).ok);
    assert.deepEqual(names(shown(boss)).filter(name => name === file), [file]);
    assert.match(heard, /试了 1 次：不是排队问题/, '要告诉派活人为什么没有再试');
    assert.deepEqual(why, ['不是排队问题，重试没用']);
  });
}

await test('主控正常借图后仅主控回复可见，下一轮失败不恢复旧图', async () => {
  const runner = makeRunner({ attach: true });
  const worker = hire('画师', async me => {
    await me.sendImage('已完成.svg');
    me.say('已制作');
  });
  let once = true;
  const boss = chief(async me => {
    if (!once) throw Error('下一轮模拟失败');
    once = false;
    await call(me, worker);
    me.say('主控已交付');
  });
  assert.ok((await ask(runner, boss)).ok);
  assert.equal((await ask(runner, boss)).ok, false);
  assert.deepEqual(names(shown(worker)), []);
  assert.equal(names(shown(boss)).filter(v => v === '已完成.svg').length, 1);
});

await test('问话只回文字，成员实际发出的图片能在私聊看到', async () => {
  const runner = makeRunner();
  const worker = hire('画师', async me => {
    await me.sendImage('问话图.svg', '问话临时材料');
    me.say('请看图');
  });
  const boss = hire('问话人', async me => {
    const answer = await me.use('reply_bot', { botId: worker.id, text: '图片做完了吗' });
    me.say(answer.content[0].text);
  });
  await ask(runner, boss);
  assert.deepEqual(names(shown(worker)), ['问话图.svg']);
  assert.deepEqual(names(shown(boss)), []);
  assert.ok(!all(worker).some(isMemoryMaterial));
});

for (const tool of ['message_bot', 'dispatch_bot']) {
  await test(tool + ' 自动续段共用同一单号，完工时仅交付一次', async () => {
    const runner = makeRunner();
    const pic = tool + '-最终.svg';
    const worker = hire('画师', async (me, prompt) => {
      if (prompt.includes('请制作海报')) {
        await me.use('list_bots', {});
        return me.say('还在做【未完待续】');
      }
      await me.sendImage(pic);
      me.say('最终版已完成');
    });
    const boss = hire('派活人', delegate(worker, tool));
    await ask(runner, boss);
    await until(() => all(worker).some(m => m.text === '最终版已完成'), '成员续段完成');
    await until(() => !runner.isBusy(worker.dm, worker.id), '成员收尾');
    const receipts = all(boss).filter(m => m.kind === 'delegated');
    assert.deepEqual(receipts.map(m => m.text), ['最终版已完成']);
    assert.deepEqual(names(shown(boss)), [pic]);
    const messages = all(worker).filter(m => m.authorType === 'bot');
    assert.ok(messages.some(m => m.attachments?.length));
    assert.ok(messages[0].meta.dispatchId);
    assert.ok(messages.every(m => m.meta?.dispatchId === messages[0].meta.dispatchId));
    assert.ok(!messages.some(isMemoryMaterial));
  });
}

await test('即使起始消息和前一张图已挤出历史，后发的图仍有单号，派活人可收到全部原件', async () => {
  const runner = makeRunner();
  const worker = hire('画师', async me => {
    await me.sendImage('早.svg');
    for (let i = 0; i < 505; ++i) {
      store.appendMessage({ roomId: worker.dm, authorType: 'system', text: '系统提示' + i });
    }
    await me.sendImage('晚.svg');
    me.say('两张图都画完了');
  });
  const boss = hire('派活人', delegate(worker));
  await ask(runner, boss);
  assert.deepEqual(names(shown(boss)), ['早.svg', '晚.svg']);
  const last = all(worker).find(m => m.attachments?.length);
  assert.ok(last?.meta?.dispatchId);
  assert.equal(last.meta.internal, true);
  assert.equal(isMemoryMaterial(last), false);
});

await test('转手派活的结果被房间历史挤出后，原单仍收到附件', async () => {
  const runner = makeRunner();
  const artist = hire('制图', async me => {
    await me.sendImage('转手.svg');
    me.say('画好了');
  });
  const worker = hire('组长', async me => {
    await call(me, artist);
    for (let i = 0; i < 505; ++i) {
      store.appendMessage({ roomId: worker.dm, authorType: 'system', text: '提示' + i });
    }
    me.say('组长交付');
  });
  const boss = hire('派活人', delegate(worker));
  await ask(runner, boss);
  assert.deepEqual(names(shown(boss)), ['转手.svg']);
});

await test('裁掉原气泡后，收尾自动附加的文档仍随委派交付', async () => {
  const runner = makeRunner({ attach: true });
  const worker = hire('制表', async me => {
    for (let i = 0; i < 505; ++i) {
      store.appendMessage({ roomId: worker.dm, authorType: 'system', text: '提示' + i });
    }
    await me.run('write', { path: '成员自动交付.csv' }, () =>
      fs.writeFileSync(path.join(wsDir, '成员自动交付.csv'), '新表'));
    me.say('已交表格');
  });
  let receiptCount;
  const boss = chief(async me => {
    const out = await call(me, worker);
    receiptCount = out.details.attachments;
    me.say(out.content[0].text);
  });
  const job = await ask(runner, boss);
  assert.equal(receiptCount, 1, '文件在成员自己的回执里，不能碰巧靠主控重扫');
  assert.equal(job.ok, true);
  assert.deepEqual(names(shown(boss)).filter(x => x === '成员自动交付.csv'), ['成员自动交付.csv']);
  const response = all(boss).at(-1).text;
  assert.ok(response.includes('已交表格'));
});

await test('续段让位给用户不会提前交单或永久等待，成员已发图片恢复可见', async () => {
  const runner = makeRunner();
  runner.escalate = () => {};
  const worker = hire('制图', async me => {
    await me.sendImage('暂停续段.svg');
    me.say('下一步还要补充【未完待续】');
  });
  let outcome;
  const boss = hire('派活人', async me => {
    outcome = await call(me, worker);
    me.say('收尾');
  });
  const task = ask(runner, boss);
  await until(() => all(worker).some(m => m.meta?.continuing), '成员已让出');
  runner.directDeliveryEpochs.set(worker.dm, (runner.directDeliveryEpochs.get(worker.dm) ?? 0) + 1);
  await until(() => !!outcome, '派活方解除等待');
  await task;
  assert.equal(outcome.isError, true);
  assert.deepEqual(names(shown(worker)), ['暂停续段.svg']);
  assert.deepEqual(names(shown(boss)), []);
});

await test('主控已取消的派活还在执行，刚发出的新图也不能被新一单自动扫描认走', async () => {
  const runner = makeRunner({ attach: true });
  const working = gate(), go = gate(), sent = gate(), done = gate(), returned = gate(), next = gate();
  const worker = hire('制图', async me => {
    working.open();
    await go.wait;
    await me.sendImage('晚到且未收尾.svg');
    sent.open();
    await done.wait;
    me.say('第一单完成');
  });
  let round = 0;
  const boss = chief(async me => {
    if (round++) {
      next.open();
      await sent.wait;
      return me.say('请勿附图');
    }
    await call(me, worker);
    returned.open();
  });
  const first = ask(runner, boss, '第一单');
  await working.wait;
  await runner.abort(boss.dm);
  assert.equal((await first).ok, false);
  await runner.send(boss.dm, '第二单');
  await next.wait;
  go.open();
  try {
    await until(() => all(boss).some(m => m.text === '请勿附图' && m.status === 'done'), '新单收尾');
    assert.deepEqual(names(shown(boss)).filter(f => f === '晚到且未收尾.svg'), []);
  } finally {
    done.open();
    await returned.wait;
  }
  assert.deepEqual(names(shown(worker)), ['晚到且未收尾.svg']);
});

await test('主控借图后报错，成员处历史已裁掉的图可以重新取到一次', async () => {
  const runner = makeRunner();
  const worker = hire('制图', async me => {
    await me.sendImage('裁掉的源图.svg', '图注不得进入私人记忆');
    for (let i = 0; i < 505; ++i) {
      store.appendMessage({ roomId: worker.dm, authorType: 'system', text: '裁剪提示' + i });
    }
    await me.sendImage('仍在的源图.svg');
    me.say('图片都做好了');
  });
  const boss = chief(async me => {
    await call(me, worker);
    throw Error('主控模拟断线');
  });
  assert.equal((await ask(runner, boss)).ok, false);
  assert.deepEqual(names(shown(worker)).sort(), ['裁掉的源图.svg', '仍在的源图.svg'].sort());
  assert.ok(!all(worker).some(isMemoryMaterial));
});

finish();
