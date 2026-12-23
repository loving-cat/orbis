/** 派活时的用户插话、失败回执和记忆选材。气泡可见性与是否属于用户的长期记忆分别核对。 */
import assert from 'node:assert/strict';
import { gate, openScriptedBots, until } from './helpers/scripted-bots.mjs';
import { buildMemoryDigest, isMemoryMaterial, memoryConversation, memoryProgress } from '../src/memory-digest.js';

const { store, makeRunner, hire, chief, ask, all, shown, test, finish, names } = await openScriptedBots('delegate-visibility');

function caller(worker) {
  return hire('派活人', async (me) => {
    await me.use('message_bot', { botId: worker.id, task: '生成样稿' });
    me.say('已收到反馈');
  });
}

/** 拦在用户插话送达之后、下一次模型输出之前；另一组在下一条开始后出错。 */
for (const duplex of [true, false]) {
  for (const next of [false, true]) {
    await test('插话后失败只显示一次，保留先前进度。全双工 ' + duplex + '，新消息已开始 ' + next, async () => {
      const runner = makeRunner({ duplex });
      runner.escalate = () => {};
      const ready = gate();
      const worker = hire('画师', async (me) => {
        const heard = me.heard();
        me.begin('正在查素材');
        ready.open();
        assert.match(await heard, /改为蓝色/);
        if (next) {
          me.end('正在查素材');
          me.begin('按要求处理');
        }
        throw Error('模型连接中断');
      });
      const events = [];
      const observe = (event) => {
        if ((event.roomId ?? event.msg?.roomId) === worker.dm) events.push(event);
      };
      runner.bus.on('event', observe);
      try {
        const job = ask(runner, caller(worker));
        await ready.wait;
        await runner.send(worker.dm, '请改为蓝色', { duplexMode: duplex ? 'amend' : 'auto' });
        await job;
      } finally { runner.bus.off('event', observe); }

      const visible = shown(worker);
      assert.equal(visible.length, 2, '插话后应该能看到错误，不能只剩用户自己的消息');
      const [question, error] = visible;
      assert.equal(question.text, '请改为蓝色');
      assert.equal(error.status, 'error');
      assert.ok(error.error);
      assert.equal(error.text, next ? '按要求处理' : '', '原来写到一半的话不能冒充对新要求的回复');
      const [old] = all(worker);
      assert.equal(old.text, '正在查素材');
      assert.equal(old.status, 'done');
      assert.equal(old.meta.progress, true);
      assert.equal(error.meta.continuedFrom, old.id);
      assert.ok(old.meta.dispatchId);
      assert.equal(error.meta.dispatchId, old.meta.dispatchId);
      assert.equal(events.filter((event) => event.t === 'msg.error' && event.msgId === error.id).length, 1);
      assert.equal(events.filter((event) => event.t === 'typing' && !event.active).at(-1)?.msgId, error.id);
      assert.equal(store.getMessage(worker.dm, error.id).status, 'error');
      assert.deepEqual(memoryConversation(all(worker)).map(m => m.text), ['请改为蓝色']);
    });
  }
}

await test('模型用 message_end 上报失败时，插话前的文字仍保留在旧进度里', async () => {
  const runner = makeRunner();
  runner.escalate = () => {};
  const ready = gate();
  let reportError;
  const worker = hire('画师', async me => {
    const heard = me.heard();
    me.begin('这句先留在原来的位置');
    ready.open();
    await heard;
    reportError();
  });
  const build = runner.__buildSession;
  runner.__buildSession = async (roomId, botId, opts) => {
    const entry = await build(roomId, botId, opts);
    if (botId === worker.id) {
      const subscribe = entry.session.subscribe;
      entry.session.subscribe = fn => {
        reportError = () => fn({
          type: 'message_end',
          message: { role: 'assistant', stopReason: 'error', errorMessage: '模型连接中断' },
        });
        return subscribe(fn);
      };
    }
    return entry;
  };
  const job = ask(runner, caller(worker));
  await ready.wait;
  await runner.send(worker.dm, '配色要换一下', { duplexMode: 'amend' });
  await job;
  const [old, question, error] = all(worker);
  assert.equal(question.text, '配色要换一下');
  assert.equal(error.status, 'error');
  assert.equal(error.text, '');
  assert.ok(error.error);
  assert.deepEqual(shown(worker).map(m => m.id), [question.id, error.id]);
  assert.equal(old.text, '这句先留在原来的位置');
  assert.equal(old.meta.progress, true);
});

await test('失败时归还派活图片，私聊增量和全文摘要都不取图注', async () => {
  const runner = makeRunner();
  runner.escalate = () => {};
  const worker = hire('设计师', async me => {
    await me.sendImage('failed.svg', '未交付的委派图注');
    throw Error('模型中断');
  });
  const previous = store.appendMessage({
    roomId: worker.dm, authorType: 'user', text: '用户偏好蓝色', status: 'done',
  });
  await ask(runner, caller(worker));
  const history = all(worker);
  assert.deepEqual(names(shown(worker)), ['failed.svg']);
  const restored = history.find(m => m.text === '未交付的委派图注');
  assert.ok(restored?.meta?.dispatchId);
  assert.equal(isMemoryMaterial(restored), false);
  assert.deepEqual(memoryConversation(history).map(m => m.text), [previous.text]);
  const progress = memoryProgress(history, { text: '已有摘要', lastId: previous.id, count: 1 });
  assert.deepEqual(progress.newMessages, []);
  assert.doesNotMatch(buildMemoryDigest(history), /未交付/);
  assert.match(buildMemoryDigest(history), /用户偏好蓝色/);
});

await test('旧的失败图和暂时归还给用户的附件不进摘要，普通用户来源的同名消息保留', () => {
  const row = { text: '保留原消息', authorType: 'bot', status: 'done' };
  assert.equal(isMemoryMaterial({ ...row, meta: { via: 'send_image', dispatchId: 'dsp_old', progress: false } }), false);
  assert.equal(isMemoryMaterial({ ...row, meta: { via: 'send_image', undelivered: true } }), false);
  assert.equal(isMemoryMaterial({ ...row, meta: { via: 'send_image', progress: false } }), true);
  assert.equal(isMemoryMaterial({ ...row, meta: { via: 'send_image' } }), true);
});

await test('用户明确插话后的正常图文答复仍保留在私聊摘要里', async () => {
  const runner = makeRunner();
  const ready = gate();
  const worker = hire('画师', async me => {
    const heard = me.heard();
    ready.open();
    await heard;
    await me.sendImage('answer.svg', '用户的新配色');
    me.say('已经把海报改成蓝色');
  });
  const job = ask(runner, caller(worker));
  await ready.wait;
  await runner.send(worker.dm, '请改为蓝色', { duplexMode: 'amend' });
  await job;
  assert.deepEqual(names(shown(worker)), ['answer.svg']);
  assert.deepEqual(memoryConversation(all(worker)).map(m => m.text), ['请改为蓝色', '用户的新配色', '已经把海报改成蓝色']);
});

await test('异步主控汇总最多收 12 张，额外附件只在成员处可见一次，正常交付不补发', async () => {
  const runner = makeRunner();
  await runner.init();
  for (let count = 1; count <= 14; count++) {
    const files = Array.from({ length: count }, (_, i) => '派单' + count + '-' + i + '.svg');
    const worker = hire('画师', async me => {
      for (const name of files) await me.sendImage(name, '派活图注 ' + name);
      me.say('已画完');
    });
    let batchId;
    const boss = chief(async (me, prompt) => {
      if (!prompt.includes('【主控汇总轮】')) {
        const result = await me.use('dispatch_bot', { botId: worker.id, task: '请制作海报' });
        batchId = result.details.summaryBatchId;
      }
      me.say('处理完毕');
    });
    await ask(runner, boss);
    await until(() => store.chiefSummary(batchId)?.state === 'sent', '本轮汇总完成');
    assert.deepEqual(names(shown(boss)).filter(n => files.includes(n)), files.slice(0, 12));
    assert.deepEqual(names(shown(worker)), files.slice(12));
    assert.ok(!all(worker).some(isMemoryMaterial));
  }
  runner.disposeAll();
});

finish();
