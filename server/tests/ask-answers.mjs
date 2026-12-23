/**
 * 询问卡只由「回答它的那句话」收起（FD6）：问进度、闲聊、叫停不碰；点了哪张就只收哪张；审批卡谁也代不了。
 *   node tests/ask-answers.mjs
 *
 * 真服务端、真 SDK 会话；只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';

const { calls, dm, quiet, said, send, store, test, busyDm, busyTask, workSince } = lab;
await lab.start();

function cardIn(roomId, text, labels, meta = {}) {
  return store.appendMessage({
    roomId, authorType: 'bot', authorId: 'b', authorName: '同事', kind: 'ask', text, status: 'done',
    meta: { options: labels.map((label) => ({ label, detail: '' })), allowCustom: true, ...meta },
  }).id;
}
/** 两张没答的卡：颜色、尺寸。 */
const two = (roomId) => [cardIn(roomId, '颜色？', ['深蓝色', '砖红色']), cardIn(roomId, '尺寸？', ['大一点', '小一点'])];
const answerOf = (roomId, id) => store.getMessage(roomId, id).meta.answer ?? null;
const answers = (roomId, ids) => ids.map((id) => answerOf(roomId, id));
const asides = (from) => calls.slice(from).filter((call) => call.kind === '旁路');

/** 不带编号的老客户端 / 带编号的新客户端，HTTP 和 WS 各走一遍。 */
const WAYS = [['http', false], ['ws', false], ['http', true], ['ws', true]];

for (const words of ['现在什么进度了？', '在吗', '辛苦了', '停', '继续']) {
  await test(`★ 正忙时说「${words}」：两张没答的卡都不动`, async () => {
    const one = await busyDm('忙' + words);
    const ids = two(one.roomId);
    await send('ws', one.roomId, words);
    await lab.sleep(60);
    one.gate.release();
    await quiet(one.roomId);
    assert.deepEqual(answers(one.roomId, ids), [null, null]);
  });
}

for (const words of ['现在什么进度了？', '这两个有什么区别？', '谢谢', '哈哈']) {
  await test(`★ 闲着时说「${words}」：照常回话，卡片还能接着选`, async () => {
    const { roomId } = dm('闲' + words);
    const ids = two(roomId);
    await send('http', roomId, words);
    await quiet(roomId);
    assert.deepEqual(answers(roomId, ids), [null, null]);
    assert.ok(said(roomId).some((text) => text.startsWith('做好了')), '话还是照常回了');
  });
}

for (const [via, withId] of WAYS) {
  const how = `${via}${withId ? '，带卡片编号' : ''}`;
  await test(`★ 正忙时点了「颜色」卡的选项（${how}）：只收这一张，选择马上送到手上的活`, async () => {
    const one = await busyDm('忙时点' + how);
    const ids = two(one.roomId);
    await send(via, one.roomId, '深蓝色', withId ? { askId: ids[0] } : {});
    one.gate.release();
    await quiet(one.roomId);
    assert.deepEqual(answers(one.roomId, ids), ['深蓝色', null]);
    assert.equal(workSince(one.from)[0].said.at(-1), '深蓝色');
    assert.equal(asides(one.from).length, 0);
    assert.equal(one.old.aborted, false);
  });

  await test(`★ 闲着时点了「尺寸」卡的选项（${how}）：只收这一张，另一张还能选`, async () => {
    const { roomId } = dm('闲时点' + how);
    const ids = two(roomId);
    await send(via, roomId, '大一点', withId ? { askId: ids[1] } : {});
    await quiet(roomId);
    assert.deepEqual(answers(roomId, ids), [null, '大一点']);
    await send(via, roomId, '砖红色', withId ? { askId: ids[0] } : {});
    await quiet(roomId);
    assert.deepEqual(answers(roomId, ids), ['砖红色', '大一点']);
  });
}

await test('★ 选项就叫「取消」「继续」「先看看效果？」：点它是在选，不是叫停、不是接着干、也不是提问', async () => {
  for (const label of ['取消', '继续', '先看看效果？']) {
    const one = await busyDm('撞词' + label);
    const id = cardIn(one.roomId, '旧文件要不要留？', ['留着', label]);
    await send('http', one.roomId, label);
    one.gate.release();
    await quiet(one.roomId);
    assert.equal(one.old.aborted, false, label + '：活没被停掉');
    assert.equal(answerOf(one.roomId, id), label);
    assert.equal(workSince(one.from)[0].said.at(-1), label);
    assert.equal(asides(one.from).length, 0);
  }
});

await test('没有这样的卡片时，「取消」还是叫停', async () => {
  const one = await busyDm('真取消');
  const id = cardIn(one.roomId, '颜色？', ['深蓝色']);
  await send('http', one.roomId, '取消');
  await quiet(one.roomId);
  assert.equal(one.old.aborted, true);
  assert.equal(answerOf(one.roomId, id), null);
});

await test('★ 在卡片上自己写了一句（带编号）：哪怕写的像提问、像叫停，也是在答这张', async () => {
  for (const words of ['要不你帮我定？', '停掉吧', '介于两者之间']) {
    const one = await busyDm('自己写' + words);
    const ids = two(one.roomId);
    await send('ws', one.roomId, words, { askId: ids[0] });
    one.gate.release();
    await quiet(one.roomId);
    assert.deepEqual(answers(one.roomId, ids), [words, null]);
    assert.equal(one.old.aborted, false);
    assert.equal(workSince(one.from)[0].said.at(-1), words);
  }
});

await test('★ 那张已经在另一台设备上答过了：不改它的回答，也不拿另一张顶上', async () => {
  const { roomId } = dm('两台设备');
  const ids = [cardIn(roomId, '要图例吗？', ['要', '不要']), cardIn(roomId, '要表格吗？', ['要', '不要'])];
  await send('ws', roomId, '要', { askId: ids[0] });
  await quiet(roomId);
  await send('http', roomId, '不要', { askId: ids[0], device: '平板' });
  await quiet(roomId);
  assert.deepEqual(answers(roomId, ids), ['要', null]);
  await send('http', roomId, '不要');
  await quiet(roomId);
  assert.deepEqual(answers(roomId, ids), ['要', '不要'], '没带编号的，按最近一张有这个选项的算');
});

await test('照着选项打一句：只提到其中一张的就只收那张；说的是别的事就不动', async () => {
  const one = await busyDm('打字答');
  const ids = two(one.roomId);
  await send('http', one.roomId, '顺便把页脚的背景也改成深蓝色，和表头统一');
  assert.deepEqual(answers(one.roomId, ids), [null, null], '这是在补充手上的活');
  await send('http', one.roomId, '就用深蓝色吧');
  assert.deepEqual(answers(one.roomId, ids), ['就用深蓝色吧', null]);
  one.gate.release();
  await quiet(one.roomId);
});

await test('自由文字回话照旧：没指明哪张、又确实在回话，没答的一起收起', async () => {
  for (const words of ['你看着办，都用默认的', '好的', '👌']) {
    const { roomId } = dm('自由回' + words);
    const ids = two(roomId);
    await send('ws', roomId, words);
    await quiet(roomId);
    assert.deepEqual(answers(roomId, ids), [words, words]);
  }
});

await test('全双工关闭：正忙时点选项一样只收这张，问一句也不碰卡片', async () => {
  lab.runner.fullDuplexEnabled = false;
  try {
    const one = await busyDm('不开全双工点卡');
    const ids = two(one.roomId);
    await send('ws', one.roomId, '到哪了？');
    await send('ws', one.roomId, '小一点');
    one.gate.release();
    await quiet(one.roomId);
    assert.deepEqual(answers(one.roomId, ids), [null, '小一点']);
  } finally {
    lab.runner.fullDuplexEnabled = true;
  }
});

await test('★ 审批、确认卡谁也代不了：文字对得上、编号指着它，都不会变成已同意', async () => {
  for (const kind of ['approval', 'confirmation']) {
    const one = await busyDm('审批' + kind);
    const gate = store.appendMessage({
      roomId: one.roomId, authorType: 'bot', authorId: 'b', authorName: '同事', kind, text: '要删掉旧目录', status: 'done',
      meta: { options: [{ label: '同意' }], decision: null },
    });
    await send('ws', one.roomId, '同意', { askId: gate.id });
    await send('http', one.roomId, '同意');
    one.gate.release();
    await quiet(one.roomId);
    const { meta } = store.getMessage(one.roomId, gate.id);
    assert.deepEqual([meta.answer ?? null, meta.decision], [null, null]);
  }
});

await test('部门里点名问进度：群里留着的老卡片也不动', async () => {
  const one = await busyTask('群里老卡');
  const id = cardIn(one.roomId, '颜色？', ['深蓝色']);
  await send('ws', one.roomId, '现在什么进度了？');
  one.gate.release();
  await quiet(one.roomId, 20000);
  assert.equal(answerOf(one.roomId, id), null);
});

for (const via of ['ws', 'http']) {
  await test('旧询问卡不能取消另一件任务，失效或跨房间的编号也不能降级成指令 ' + via, async () => {
    const { roomId } = dm('误停' + via);
    const id = cardIn(roomId, '要保留文件夹吗？', ['保留', '取消']);
    await send('ws', roomId, '保留', { askId: id });
    await quiet(roomId);
    const elsewhere = cardIn(dm('别处' + via).roomId, '选择', ['取消']);
    const gate = lab.hold('汇总资料');
    const task = await lab.createTask(roomId, '汇总资料');
    const current = await gate.seen;
    for (const askId of [id, elsewhere, 'missing', '', 123]) {
      const res = await send(via, roomId, '取消', { device: '平板', askId });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'ASK_UNAVAILABLE');
      const result = (await lab.api('GET', '/api/request-results/' + res.requestId, undefined, '平板')).body;
      assert.equal(result.status, 'failed');
      assert.equal(result.retryable, false, '失效卡不应让离线信封永久重试');
      const duplicate = await send(via, roomId, '取消', { device: '平板', askId, requestId: res.requestId });
      assert.equal(duplicate.body.duplicate, true);
    }
    gate.release();
    await quiet(roomId);
    assert.equal(answerOf(roomId, id), '保留');
    assert.equal(current.aborted, false);
    assert.equal(lab.load(task).state, 'completed');
    assert.ok(!said(roomId, 'user').includes('取消'));
  });

  await test('编号精确查找超过 200 条的询问卡，不能按控制词执行 ' + via, async () => {
    const one = await busyDm('老卡' + via);
    const id = cardIn(one.roomId, '选择', ['保留', '取消']);
    for (let i = 0; i < 201; i++) store.appendMessage({
      roomId: one.roomId, authorType: 'system', text: '通知 ' + i, status: 'done',
    });
    await send(via, one.roomId, '取消', { askId: id });
    one.gate.release();
    await quiet(one.roomId);
    assert.equal(answerOf(one.roomId, id), '取消');
    assert.equal(one.old.aborted, false);
  });

  await test('换卡不能复用原请求的回执，原卡仍可无副作用重放 ' + via, async () => {
    const { roomId } = dm('同号' + via);
    const ids = ['图', '表'].map((name) => cardIn(roomId, name, ['要', '不要']));
    const { requestId } = await send(via, roomId, '要', { askId: ids[0] });
    await quiet(roomId);
    assert.equal((await send(via, roomId, '要', { askId: ids[0], requestId })).body.duplicate, true);
    const other = await send(via, roomId, '要', { askId: ids[1], requestId });
    assert.equal(other.status, via === 'ws' ? 400 : 409);
    assert.equal(other.body.code, 'request_conflict');
    assert.deepEqual(answers(roomId, ids), ['要', null]);
  });
}

await test('旧客户端控制、闲聊和独立指令不收无关卡，自由回答仍能收卡', async () => {
  const { roomId } = dm('空闲');
  const ids = two(roomId);
  for (const text of ['停', '取消', '继续', '今天天气很不错', '帮我整理明天的会议纪要', '进度怎么样了？不要提交']) {
    await send('http', roomId, text);
    await quiet(roomId);
    assert.deepEqual(answers(roomId, ids), [null, null], text);
  }
  await send('http', roomId, '就用深蓝色吧');
  await quiet(roomId);
  assert.deepEqual(answers(roomId, ids), ['就用深蓝色吧', null]);
});

for (const [firstId, nextId] of [[true, false], [false, true], [false, false], [true, true]]) {
  await test('新旧设备抢答同一张卡不重投、不把「取消」当作叫停 ' + [firstId, nextId], async () => {
    const one = await busyDm('抢答' + firstId + nextId);
    const id = cardIn(one.roomId, '旧文件？', ['保留', '取消']);
    const original = lab.runner.buildInput;
    const reading = Promise.withResolvers();
    const release = Promise.withResolvers();
    lab.runner.buildInput = async function (...args) {
      if (args[0] === '保留') { reading.resolve(); await release.promise; }
      return original.apply(this, args);
    };
    const first = send('http', one.roomId, '保留', firstId ? { askId: id } : {});
    let next;
    try {
      await reading.promise;
      next = await send('ws', one.roomId, '取消', { device: '平板', ...(nextId && { askId: id }) });
    } finally {
      release.resolve();
      lab.runner.buildInput = original;
    }
    assert.equal((await first).status, 200);
    one.gate.release();
    await quiet(one.roomId);
    assert.equal(next.body.code, 'ASK_UNAVAILABLE');
    assert.equal(answerOf(one.roomId, id), '保留');
    assert.equal(one.old.aborted, false);
    assert.equal(workSince(one.from)[0].said.at(-1), '保留');
    assert.ok(!said(one.roomId, 'user').includes('取消'));
  });
}

await lab.finish('询问卡');
