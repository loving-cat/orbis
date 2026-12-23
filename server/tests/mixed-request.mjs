/**
 * 一句话里既问又提要求（FD2）：问的马上答，要求在下一次决策前送到，答复不替后台打包票。
 *   node tests/mixed-request.mjs
 *
 * 真服务端、真 SDK 会话、真任务宿主、真 write 工具；只有模型是本机假的（见 fixtures/duplex-lab.mjs）。
 * 「提交」用写一个文件代替：文件在不在，就是副作用有没有发生。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as lab from './fixtures/duplex-lab.mjs';

const { calls, test, quiet, load, said, send, busyDm, busyTask, busyTalk, workSince, deliveries } = lab;
await lab.start();

const MIXED = '进度怎么样了？不要提交';
const asides = (from) => calls.slice(from).filter((call) => call.kind === '旁路');
const toolsUsed = (call) => call.messages.flatMap((m) => m.tool_calls ?? []).map((c) => c.function.name + ':' + (JSON.parse(c.function.arguments).path ?? ''));
/** 工作会话有几次听到这句话（同一段历史会反复发给模型，只看最后一次请求里出现几条）。 */
const heard = (from, words) => workSince(from).at(-1).said.filter((text) => text.includes(words)).length;

/** 干活的模型：先写草稿，再提交；听到「不要提交」就不提交了。atOnce：两步写在同一次回答里。 */
function committer(name, { atOnce = false, constraint = '不要提交' } = {}) {
  const draft = { tool: 'write', args: { path: `${name}-草稿.txt`, content: '草稿' } };
  const commit = { tool: 'write', args: { path: `${name}-已提交.txt`, content: '已提交' } };
  lab.setReply((call) => {
    if (call.kind !== '工作' || call.used.includes('task_report')) return null;
    const used = toolsUsed(call);
    if (!used.some((one) => one.includes('草稿'))) return atOnce ? { tools: [draft, commit] } : draft;
    const over = used.some((one) => one.includes('已提交')) || call.said.some((text) => text.includes(constraint));
    return over ? (call.tools.includes('task_report') ? lab.DONE : null) : commit;
  });
  return () => fs.existsSync(path.join(lab.workspace, `${name}-已提交.txt`));
}

for (const [kind, enter] of [['私聊', busyDm], ['部门受管任务', busyTask]]) {
  for (const via of ['http', 'ws']) {
    await test(`★ ${kind}干活时说「${MIXED}」（${via}）：马上答进度，提交在发生之前就拦住了`, async () => {
      const name = kind + via;
      const committed = committer(name);
      const one = await enter(name);
      const sent = await send(via, one.roomId, MIXED);
      await lab.until(() => said(one.roomId).includes('旁路答：还在做'), '旁路答进度');
      assert.equal(one.old.aborted, false, '活没断');
      const [talk] = asides(one.from);
      assert.match(talk.ask, /还带着要求】已经转给正在干活的那一轮/);
      assert.match(talk.ask, /不要说已经照办或已经拦下/);
      one.gate.release();
      await quiet(one.roomId, 20000);
      assert.equal(committed(), false, '提交的替身一次都没被调用');
      assert.equal(heard(one.from, MIXED), 1);
      const told = workSince(one.from)[0];
      assert.ok(told.said.at(-1).includes(MIXED), '手上这一步之后的第一次决策就要看到');
      assert.match(told.said.at(-1), /提问由旁路另行回答/, '免得同一个问题答两遍');
      assert.equal(asides(one.from).length, 1);
      assert.equal(await lab.until(() => lab.resultOf(sent.requestId), '回执结清'), kind === '私聊' ? 'answer' : 'amend');
      if (one.id) {
        assert.equal(load(one.id).state, 'completed');
        assert.equal(deliveries(one.roomId, one.id).length, 1);
      }
    });
  }
}

const oneMember = (name) => busyTalk(name, { n: 1 });
const longConstraint = '进度怎么样了？不要提交。请对照这些文件。' + '说明文档.txt、'.repeat(40);
for (const [name, enter, via, words, constraint] of [
  ['中英空格', busyDm, 'http', '不要 git push，进度怎么样了？', '不要 git push'],
  ['受管空格', busyTask, 'ws', '不要 git push，进度怎么样了？', '不要 git push'],
  ['短禁令', busyTask, 'ws', '进度怎么样了？别提交好吗？', '别提交'],
  ['普通群300', oneMember, 'http', longConstraint.slice(0, 300), '不要提交'],
  ['普通群301', oneMember, 'http', longConstraint.slice(0, 301), '不要提交'],
]) {
  await test(`★ ${name}：进度照答，工作端下一次决策看到禁令`, async () => {
    const committed = committer(name, { constraint });
    const one = await enter(name);
    await send(via, one.roomId, words);
    one.gate.release();
    await quiet(one.roomId, 20000);
    assert.equal(committed(), false, '本地提交替身不能写出');
    assert.ok(workSince(one.from)[0].said.at(-1).includes(words));
    assert.equal(asides(one.from).length, 1);
  });
}

await test('没人说「不要提交」时，同一个活确实会提交（对照）', async () => {
  const committed = committer('对照');
  const one = await busyDm('对照');
  await send('ws', one.roomId, '进度怎么样了？');
  one.gate.release();
  await quiet(one.roomId);
  assert.equal(committed(), true);
  assert.equal(heard(one.from, '进度怎么样了'), 0, '只是问进度，不送进去打扰');
});

await test('★ 提交已经和上一步一起发出去了：拦不住，但也没有人说拦住了', async () => {
  const committed = committer('来不及', { atOnce: true });
  const one = await busyDm('来不及');
  await send('http', one.roomId, MIXED);
  await lab.until(() => asides(one.from).length, '旁路');
  one.gate.release();
  await quiet(one.roomId);
  assert.equal(committed(), true, '同一次回答里的两步都会执行，这是现状');
  assert.match(asides(one.from)[0].ask, /同一步里已经发出去的操作拦不住/, '旁路是照实说的');
  assert.equal(heard(one.from, MIXED), 1, '下一步就能看到，可以自己补救');
  assert.ok(!said(one.roomId, 'system').some((text) => /拦住|已照办/.test(text)));
});

await test('★ 同一条消息重发（HTTP 两次、WS 一次）：要求只送一遍，进度只答一遍', async () => {
  const one = await busyDm('重发');
  const requestId = 'req_same_mixed';
  for (const via of ['http', 'http', 'ws']) await send(via, one.roomId, MIXED, { requestId });
  await lab.until(() => asides(one.from).length, '旁路');
  one.gate.release();
  await quiet(one.roomId);
  assert.equal(heard(one.from, MIXED), 1);
  assert.equal(asides(one.from).length, 1);
  assert.equal(said(one.roomId, 'user').filter((text) => text === MIXED).length, 1);
});

for (const words of ['能帮我跑下测试吗？', '能把报告导出为 PDF 吗？']) {
  await test(`★ 「${words}」是要求：交给正在干活的，不是让只读的旁路答一句`, async () => {
    const one = await busyDm('客气' + words.length);
    await send('ws', one.roomId, words);
    one.gate.release();
    await quiet(one.roomId);
    assert.equal(heard(one.from, words), 1);
    assert.equal(asides(one.from).length, 0);
  });
}

await test('★ 带附件的问句：正在干活的和旁路都拿到附件', async () => {
  const one = await busyDm('附件');
  const file = lab.upload('规格说明.txt', '第一条：标题用蓝色');
  await send('http', one.roomId, '到哪了？按这份改', { attachments: [file] });
  await lab.until(() => asides(one.from).length, '旁路');
  one.gate.release();
  await quiet(one.roomId);
  assert.match(asides(one.from)[0].ask, /规格说明\.txt/);
  assert.match(workSince(one.from).at(-1).said.at(-1), /规格说明\.txt/);
});

await test('★ 部门里两名成员都在干：进度照答，要求没送到就说没送到', async () => {
  const one = await busyTalk('两人都在');
  const sent = await send('http', one.roomId, MIXED);
  await lab.until(() => asides(one.from).length, '旁路');
  assert.match(asides(one.from)[0].ask, /还没有送到任何人手上/);
  assert.match(said(one.roomId, 'system').at(-1), /请 @ 一位正在执行的成员/);
  assert.equal(await lab.until(() => lab.resultOf(sent.requestId), '回执结清'), 'clarification');
  one.gate.release();
  await quiet(one.roomId);
  assert.ok(one.old.every((call) => !call.aborted));
});

await test('★ 部门里只有一名成员在干：单说「不要提交」也马上交给他，不是等做完再开一轮', async () => {
  const one = await busyTalk('一人在干', { n: 1 });
  await send('ws', one.roomId, '不要提交');
  one.gate.release();
  await quiet(one.roomId);
  assert.ok(workSince(one.from)[0].said.at(-1).includes('不要提交'));
  assert.equal(asides(one.from).length, 0);
});

await test('引号里的「不要提交」是在问：只有旁路回答，不送进工作', async () => {
  const one = await busyDm('引用');
  await send('ws', one.roomId, '页面上写着“不要提交”是什么意思？');
  await lab.until(() => asides(one.from).length, '旁路');
  one.gate.release();
  await quiet(one.roomId);
  assert.equal(workSince(one.from).length, 0);
  assert.doesNotMatch(asides(one.from)[0].ask, /还带着要求/);
});

await test('全双工关闭：整句照旧送进去，没有旁路、也不加说明', async () => {
  lab.runner.fullDuplexEnabled = false;
  try {
    const one = await busyDm('不开全双工');
    await send('ws', one.roomId, MIXED, { requestId: undefined });
    one.gate.release();
    await quiet(one.roomId);
    assert.equal(asides(one.from).length, 0);
    assert.equal(workSince(one.from).at(-1).said.at(-1), MIXED);
  } finally {
    lab.runner.fullDuplexEnabled = true;
  }
});

await lab.finish('又问又提要求');
