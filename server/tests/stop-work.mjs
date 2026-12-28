/**
 * 叫停端到端：停止按钮、HTTP、WS、聊天里说「停」走同一条路，任务账目和界面说同一件事。
 *   node tests/stop-work.mjs
 *
 * 真服务端、真 SDK 会话、真任务宿主，只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 */
import assert from 'node:assert/strict';
import * as lab from './fixtures/duplex-lab.mjs';

const { calls, test, quiet, load, said, send, busyDm, busyTask, busyMembers, busyTalk, workSince, deliveries } = lab;
await lab.start();

const notices = (roomId) => lab.messages(roomId).filter((m) => m.meta?.via === 'user_stop').map((m) => m.text);
const other = (via) => (via === 'http' ? 'ws' : 'http');

// ---------------------------------------------------------------- 私聊
for (const [via, words] of [['http', '停'], ['ws', '请停止'], ['http', '先停一下'], ['ws', '停止当前任务'], ['http', '取消这个任务']]) {
  await test(`★ 私聊「${words}」（${via}）：旧的真停下，不另起一轮，真停下了才说停下`, async () => {
    const { roomId, old, from } = await busyDm('私聊停' + words);
    const sent = await send(via, roomId, words);
    await lab.until(() => old.aborted, '旧的那次模型调用断开');
    await quiet(roomId);
    assert.equal(workSince(from).length, 0, '「停」不能自己变成一件活');
    assert.deepEqual(said(roomId).slice(-2), [words, '已停下。']);
    assert.equal(await lab.resultOf(sent.requestId), 'answer');
  });
}

for (const via of ['http', 'ws']) {
  await test(`★ 私聊「停止原方案，改做首页」（${via}）：旧的停下，新的只起一次`, async () => {
    const { roomId, old, from } = await busyDm('私聊换' + via);
    const sent = await send(via, roomId, '停止原方案，改做首页');
    await quiet(roomId);
    assert.ok(old.aborted);
    assert.deepEqual(workSince(from).map((c) => c.ask.includes('改做首页')), [true]);
    assert.equal(said(roomId, 'bot').filter((text) => text.includes('改做首页')).length, 1);
    assert.equal(await lab.resultOf(sent.requestId), 'answer');
  });
}

await test('停下后马上交代新活：不会掉进正在退出的旧轮，也不重复', async () => {
  const { roomId, old, from } = await busyDm('停了又来');
  await send('ws', roomId, '停');
  const next = await send('http', roomId, '写一份周报');
  await quiet(roomId);
  assert.ok(old.aborted);
  assert.equal(workSince(from).length, 1);
  assert.match(workSince(from)[0].ask, /写一份周报$/);
  assert.match(workSince(from)[0].ask, /用户问「停」/, '新的一轮要知道用户刚才叫停过');
  assert.equal(await lab.resultOf(next.requestId), 'answer');
});

await test('私聊替换原工作，旧轮已退出、新输入还在准备时再停，不能掉进普通对话', async () => {
  const { roomId, from } = await busyDm('替换未送达');
  const build = lab.runner.buildInput;
  const gate = Promise.withResolvers();
  let preparing = false;
  lab.runner.buildInput = async function (text, ...args) {
    if (text.includes('改做首页')) {
      preparing = true;
      await gate.promise;
    }
    return build.call(this, text, ...args);
  };
  let first, second;
  try {
    first = await send('ws', roomId, '停下，改做首页');
    await lab.until(() => preparing && !lab.working(roomId), '换活的两个轮次之间');
    second = await send('http', roomId, '停', { device: '平板' });
  } finally {
    lab.runner.buildInput = build;
    gate.resolve();
  }
  await quiet(roomId);
  assert.equal(workSince(from).length, 0);
  assert.match(notices(roomId).at(-1), /^已停下/);
  assert.ok(await lab.resultOf(first.requestId));
  assert.equal(await lab.resultOf(second.requestId, '平板'), 'answer');
});

await test('同一个「停」重发（断网重试）：只算一次', async () => {
  const { roomId, from } = await busyDm('停重发');
  const { requestId } = await send('ws', roomId, '停');
  await send('http', roomId, '停', { requestId });
  await send('ws', roomId, '停', { requestId });
  await quiet(roomId);
  assert.equal(said(roomId, 'user').filter((text) => text === '停').length, 1);
  assert.equal(notices(roomId).length, 1);
  assert.equal(workSince(from).length, 0);
});

// ---------------------------------------------------------------- 受管任务
for (const via of ['http', 'ws']) {
  await test(`★ 任务在跑时说「停」（${via}）：记成暂停而不是受阻；说「继续」接着做，只交付一次`, async () => {
    const { roomId, id, old, from } = await busyTask('停续' + via);
    const sent = await send(via, roomId, '停');
    await quiet(roomId);
    assert.ok(old.aborted);
    assert.equal(load(id).state, 'paused_user');
    assert.ok(!load(id).nonRetriableBlock && !load(id).flags.blockedAt, '用户叫停不是失败');
    assert.equal(workSince(from).length, 0);
    assert.match(notices(roomId).at(-1), /^已停下「旧活」/);
    assert.equal(await lab.resultOf(sent.requestId), 'answer');

    await send(other(via), roomId, '继续');
    await quiet(roomId);
    assert.equal(load(id).state, 'completed');
    assert.equal(load(id).revision, 1);
    assert.equal(deliveries(roomId).length, 1);
    assert.equal(said(roomId).filter((text) => text.includes('受阻')).length, 0);
  });

  for (const scope of ['all', 'work']) {
    await test(`★ 停止按钮 ${scope}（${via}）：和说「停」一个结果，任务卡上能接着做`, async () => {
      const { roomId, id, old, from } = await busyTask(`按钮${scope}${via}`);
      await lab.pressStop(via, roomId, scope);
      await quiet(roomId);
      assert.ok(old.aborted);
      assert.equal(load(id).state, 'paused_user');
      assert.equal(workSince(from).length, 0);
      assert.match(notices(roomId).at(-1), /^已停下「旧活」/);
      assert.equal((await lab.card(id, 'resume')).status, 200);
      await quiet(roomId);
      assert.equal(load(id).state, 'completed');
      assert.equal(deliveries(roomId).length, 1);
    });
  }

  await test(`★ 只停旁路问答（${via}）：工作不受影响`, async () => {
    const { roomId, id, gate, old } = await busyTask('只停旁路' + via);
    const asking = lab.hold('现在进度如何', { kind: '旁路' });
    await send(via, roomId, '现在进度如何？');
    const talk = await asking.seen;
    await lab.pressStop(via, roomId, 'talk');
    await lab.until(() => talk.aborted, '旁路断开');
    assert.ok(!old.aborted);
    assert.equal(load(id).state, 'running');
    gate.release();
    await quiet(roomId);
    assert.equal(load(id).state, 'completed');
    assert.equal(notices(roomId).length, 0);
  });
}

await test('★ 刚说「停」马上说「继续」：旧的那步还在退出，也不会把任务记成受阻', async () => {
  const { roomId, id } = await busyTask('停了就续');
  await send('ws', roomId, '停');
  await send('ws', roomId, '继续');
  await quiet(roomId);
  assert.equal(load(id).state, 'completed');
  assert.equal(deliveries(roomId).length, 1);
  const lines = said(roomId);
  assert.ok(lines.findIndex((text) => text.startsWith('已停下')) < lines.indexOf('继续'), '已经接着做了，就不该再冒出一句「已停下」');
});

await test('★ 只停正在跑的那件，同房间另一件照常做完', async () => {
  const { roomId, id } = await busyTask('两件活');
  const gate = lab.hold('任务目标：另一件');   // 等说完「已停下」再让它做完，不然那句话里就没有它了
  const second = await lab.createTask(roomId, '另一件');
  await send('http', roomId, '停');
  await lab.until(() => notices(roomId).length, '说已停下');
  gate.release();
  await quiet(roomId);
  assert.equal(load(id).state, 'paused_user');
  assert.equal(load(second).state, 'completed', '没点它的名，不能跟着停，更不能记成受阻');
  assert.match(notices(roomId).at(-1), /「另一件」不受影响/);
});

await test('「取消这个任务」：取消，不再继续，也不另起一轮', async () => {
  const { roomId, id, from } = await busyTask('取消');
  await send('ws', roomId, '取消这个任务');
  await quiet(roomId);
  assert.equal(load(id).state, 'cancelled');
  assert.equal(workSince(from).length, 0);
  assert.deepEqual(notices(roomId), ['已取消「旧活」。']);
});

await test('先「停」再「取消」：停着的那件取消掉', async () => {
  const { roomId, id, from } = await busyTask('停后取消');
  await send('ws', roomId, '停');
  await quiet(roomId);
  await send('ws', roomId, '取消');
  await quiet(roomId);
  assert.equal(load(id).state, 'cancelled');
  assert.equal(workSince(from).length, 0);
});

await test('「重来，这次用蓝色」：还是原来那件，升一版带着新要求从头做，只交付一次', async () => {
  const { roomId, id, from } = await busyTask('重来');
  await send('http', roomId, '重来，这次用蓝色');
  await quiet(roomId);
  assert.equal(load(id).state, 'completed');
  assert.equal(load(id).revision, 2);
  assert.match(workSince(from)[0].ask, /重来，这次用蓝色/);
  assert.equal(store().length, 1, '不能另建一件');
  assert.equal(deliveries(roomId).length, 1);

  function store() { return lab.store.taskRuns.listAll().taskRuns.filter((run) => run.owner?.departmentId === roomId); }
});

for (const via of ['http', 'ws']) {
  await test(`★ 任务在跑时「停止原方案，改做首页」（${via}）：旧任务取消，新的一轮只起一次`, async () => {
    const { roomId, id, old, from } = await busyTask('换活' + via);
    await send(via, roomId, '停止原方案，改做首页');
    await quiet(roomId);
    assert.ok(old.aborted);
    assert.equal(load(id).state, 'cancelled');
    assert.equal(workSince(from).filter((call) => call.ask.includes('改做首页')).length, 1);
    assert.equal(said(roomId).filter((text) => text.includes('受阻')).length, 0);
  });
}

await test('「停止，别发布」：停下；说「继续」后，不许发布这条还在', async () => {
  const { roomId, id, from } = await busyTask('停且别发');
  await send('ws', roomId, '停止，别发布');
  await quiet(roomId);
  assert.equal(load(id).state, 'paused_user');
  assert.equal(workSince(from).length, 0);
  await send('ws', roomId, '继续');
  await quiet(roomId);
  assert.match(workSince(from)[0].ask, /约束｜用户：别发布/);
});

await test('两台设备同时按停止：只停一次，只说一次', async () => {
  const { roomId, id, from } = await busyTask('两台设备');
  await Promise.all([lab.pressStop('http', roomId, 'all', '手机'), lab.pressStop('ws', roomId, 'all', '平板'), lab.pressStop('http', roomId, 'all', '平板')]);
  await quiet(roomId);
  assert.equal(load(id).state, 'paused_user');
  assert.equal(notices(roomId).length, 1);
  assert.equal(workSince(from).length, 0);
});

for (const via of ['http', 'ws']) {
  await test(`★ 两名成员同时在跑时停下（${via}）：成员都停、都不算受阻，继续后各做一次`, async () => {
    const { roomId, id, gates, old, from } = await busyMembers('成员停' + via);
    if (via === 'http') await send('http', roomId, '先停一下');
    else await lab.pressStop('ws', roomId);
    await quiet(roomId);
    assert.ok(old.every((call) => call.aborted));
    assert.equal(load(id).state, 'paused_user');
    assert.deepEqual(lab.childrenOf(id).map((run) => [run.state, run.nonRetriableBlock ?? null]), [['queued', null], ['queued', null]]);
    assert.equal(workSince(from).length, 0);
    for (const gate of gates) gate.release();
    await send(via, roomId, '继续');
    await quiet(roomId, 20000);
    assert.equal(load(id).state, 'completed');
    assert.deepEqual(lab.childrenOf(id).map((run) => run.state), ['completed', 'completed']);
    assert.equal(lab.childrenOf(id).length, 2, '继续不会再派一遍');
  });
}

for (const how of ['停止按钮', '说「停」']) {
  await test(`产物做完、正在验收时停下（${how}）：不会接着判完成；继续后只交付一次`, async () => {
    const { roomId } = lab.department('验收时停');
    const gate = lab.hold('验收时' + how, { kind: '评审' });
    const id = await lab.createTask(roomId, '验收时' + how);
    await gate.seen;
    if (how === '停止按钮') await lab.pressStop('ws', roomId);
    else await send('http', roomId, '停');
    await lab.until(() => load(id).state === 'paused_user', '记成暂停');
    gate.release();
    await quiet(roomId);
    assert.equal(load(id).state, 'paused_user', '迟到的评审结论不能把停着的任务判完成');
    assert.equal(deliveries(roomId).length, 0);
    await send('ws', roomId, '继续');
    await lab.until(() => load(id).state === 'completed', '接着验收完');
    await quiet(roomId);
    assert.equal(deliveries(roomId).length, 1);
  });
}

await test('上游故障、任务正等着重试时说「停」：停的就是它，不当成新活', async () => {
  const { roomId } = lab.department('等重试');
  let broken = true;
  lab.setReply((call) => (broken && call.kind === '工作' ? { status: 503 } : null));
  const id = await lab.createTask(roomId, '旧活');
  await lab.until(() => calls.at(-1)?.ask.includes('旧活') && !lab.working(roomId) && load(id).retryAt, '任务进入等待重试', 15000);
  broken = false;
  const from = calls.length;
  await send('http', roomId, '停');
  await quiet(roomId);
  assert.equal(load(id).state, 'paused_user');
  assert.equal(workSince(from).length, 0);
  await send('http', roomId, '继续');
  await quiet(roomId);
  assert.equal(load(id).state, 'completed');
});

// ---------------------------------------------------------------- 普通群聊、兼容
await test('普通群聊两人同时在说时「停止当前任务」：都停下，不再起一轮', async () => {
  const { roomId, from } = await busyTalk('群聊停');
  const sent = await send('http', roomId, '停止当前任务');
  await quiet(roomId);
  assert.equal(workSince(from).length, 0);
  assert.deepEqual(notices(roomId), ['已停下。']);
  assert.equal(await lab.resultOf(sent.requestId), 'answer');
});

await test('全双工关闭：私聊忙时说「停」仍按原来的排队，停止按钮照样管用', async () => {
  lab.runner.fullDuplexEnabled = false;
  try {
    const { roomId, old, gate, from } = await busyDm('不开全双工');
    const { body } = await send('http', roomId, '停');
    assert.equal(body.queued, true);
    assert.equal(old.aborted, false);
    gate.release();
    await quiet(roomId);
    assert.deepEqual(workSince(from).map((call) => call.ask), ['停']);

    const { roomId: groupId, id } = await busyTask('不开全双工的部门');
    await lab.pressStop('http', groupId);
    await quiet(groupId);
    assert.equal(load(id).state, 'paused_user');
  } finally {
    lab.runner.fullDuplexEnabled = true;
  }
});

// 重启放最后：换了一整套服务端
await test('★ 停下后重启：不会自己恢复；说「继续」才接着做', async () => {
  const { roomId, id } = await busyTask('停后重启');
  await send('http', roomId, '停');
  await quiet(roomId);
  const from = calls.length;
  await lab.restart();
  await lab.sleep(300);
  assert.equal(load(id).state, 'paused_user');
  assert.equal(calls.length, from, '重启不能把停着的任务跑起来');
  await send('ws', roomId, '继续');
  await quiet(roomId);
  assert.equal(load(id).state, 'completed');
  assert.equal(deliveries(roomId).length, 1);
});

// 只延迟 SDK 建会话；暂停、继续、工具和尝试结算走真实链路。
for (const [kind, resume, card] of [
  ['group', true], ['dm', false], ['dm', true], ['member', false],
  ['member', false, 'pause'], ['dm', true, 'pause'], ['group', false, 'cancel'],
]) {
  await test(`★ ${kind} 建会话途中${card ? '任务卡 ' + card : resume ? '叫停又继续，只有新轮执行' : '只停工作通道，不能迟到执行'}`, async () => {
    const { runner } = lab;
    const room = kind === 'dm' ? lab.dm('建会话') : lab.department('建会话');
    const { roomId } = room;
    const bot = kind === 'member' ? room.bots[1] : room.bot ?? room.lead;
    runner.ensureSessionBuilder();
    const build = runner.__buildSession;
    const gate = Promise.withResolvers();
    let building = false, assigned = false, writes = 0;
    runner.__buildSession = async (r, b, ...args) => {
      if (r === roomId && b === bot.id && !building) {
        building = true;
        await gate.promise;
      }
      return build.call(runner, r, b, ...args);
    };
    lab.setReply((call) => {
      if (call.kind !== '工作') return null;
      if (kind === 'member' && !call.ask.includes('你被分配')) {
        if (assigned) return null;
        assigned = true;
        return { tool: 'assign_member_task', args: {
          memberBotId: bot.id, requirement: '建会话子活', verification: [{ kind: 'expert', description: '有结果' }],
        } };
      }
      if (!call.used.includes('write')) return { tool: 'write', args: { path: `proof-${kind}-${++writes}.txt`, content: 'ok' } };
      return null;
    });
    let id;
    try {
      id = await lab.createTask(roomId, '建会话途中');
      await lab.until(() => building, '已进入首轮会话创建');
      if (card) {
        assert.equal((await lab.card(id, card)).status, 200);
        if (resume) assert.equal((await lab.card(id, 'resume')).status, 200);
      } else if (resume) {
        await send('ws', roomId, '停');
        await lab.until(() => load(id).state === 'paused_user', '暂停已落盘');
        await send('ws', roomId, '继续');
        await lab.until(() => said(roomId).some((text) => text.startsWith('接着做')), '继续已落盘');
      } else {
        const ack = await lab.pressStop('http', roomId, 'work');
        assert.ok(ack.aborted);
        assert.equal(load(id).state, 'paused_user');
      }
    } finally {
      runner.__buildSession = build;
      gate.resolve();
    }
    await lab.until(() => (kind === 'member' ? lab.childrenOf(id)[0] : load(id))?.attempts[0]?.state === 'settled', '旧尝试已结算');
    await quiet(roomId);
    const run = kind === 'member' ? lab.childrenOf(id)[0] : load(id);
    assert.equal(writes, resume ? 1 : 0, '被叫停的旧尝试不能写文件');
    assert.deepEqual(run.attempts.map((a) => a.result.stop), resume ? ['cancelled', 'returned'] : ['cancelled']);
    assert.equal(load(id).state, resume ? 'completed' : card === 'cancel' ? 'cancelled' : 'paused_user');
    if (kind === 'member') assert.equal(run.state, 'queued');
  });
}

await test('任务借用同一泳道，暂停正在建会话的目标不能中断另一任务，迟到清理不摘新尝试', async () => {
  const { trackTurnStart } = await import('../src/runner/turn-attempt.js');
  const { abortManagedTask } = await import('../src/runner/task-bridge.js');
  const lane = { key: 'room:bot', roomId: 'room', botId: 'bot' };
  let wrong = 0;
  const other = { session: { abort() { wrong++; } }, busy: true };
  const runner = { managedInflight: new Map(), sessions: new Map([[lane.key, other]]) };
  const start = (taskRunId, attemptId) => trackTurnStart(runner,
    { kind: 'managed', context: { taskRunId, rootTaskId: taskRunId, attemptId } }, lane);
  const a = start('a', 'a1');
  const b = start('b', 'b1');
  abortManagedTask(runner, 'a');
  assert.equal(wrong, 0);
  assert.ok(a.stopped());
  assert.equal(b.stopped(), false);
  const next = start('b', 'b2');
  assert.ok(b.stopped());
  b.release();
  assert.equal(next.stopped(), false);
  assert.equal(runner.managedInflight.get('b').attemptId, 'b2');
});

await lab.finish('叫停');
