/**
 * 忙时意图路由器单测（纯逻辑，零 IO）：
 *   node tests/duplex-router.mjs
 */
import assert from 'node:assert/strict';

import {
  DUPLEX_KIND,
  classifyBusyInputSync,
  fallbackBusyInput,
  looksLikeSupplement,
  routeBusyInput,
} from '../src/duplex-router.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

await test('显式 duplexMode 与 followUp 同步优先命中，无需询问 Jev', async () => {
  const r1 = await routeBusyInput(
    { text: '随便说一句', explicitMode: 'side_reply' },
    { askJev: () => assert.fail('显式模式不应调用 Jev') },
  );
  assert.equal(r1.kind, DUPLEX_KIND.sideReply);
  assert.equal(r1.decidedBy, 'explicit');

  const r2 = classifyBusyInputSync({ text: '补充一下', mode: 'followUp' });
  assert.equal(r2.kind, DUPLEX_KIND.amend);
  assert.equal(r2.decidedBy, 'explicit');
});

await test('否定词防误停：包含“别停/不要取消”等句式绝不触发 abort_replace', async () => {
  for (const text of ['千万别停，继续跑', '不要取消，我看一眼日志', '别停，顺便问下好了吗', '跑得停不下来了']) {
    const res = await routeBusyInput({ text });
    assert.notEqual(res.kind, DUPLEX_KIND.abortReplace, `误判了「${text}」`);
  }
});

await test('明确停止/重来短句同步判定为 abort_replace', async () => {
  for (const text of ['停', '停下', '停止', '算了', '取消', '全停重来', 'stop', 'cancel!']) {
    const res = classifyBusyInputSync({ text });
    assert.equal(res.kind, DUPLEX_KIND.abortReplace, `应判停：${text}`);
    assert.equal(res.decidedBy, 'rules');
  }
});

await test('进度询问与简短问题命中 side_reply；含修改动词不走 side_reply', () => {
  for (const text of ['在吗', '现在什么进度了？', '卡住了吗', '到哪一步了', '为什么这么慢？']) {
    const res = classifyBusyInputSync({ text });
    assert.equal(res.kind, DUPLEX_KIND.sideReply, `应走旁路问答：${text}`);
  }

  const withModify = classifyBusyInputSync({ text: '顺便把按钮改成蓝色好吗？' });
  assert.equal(withModify.kind, null, '含修改诉求不应同步直判为只读旁路');
});

await test('带新附件时 rules 不放行 side_reply，无 Jev 落回 amend', async () => {
  const sync = classifyBusyInputSync({ text: '帮我看下', hasAttachments: true });
  assert.equal(sync.kind, null);

  const routed = await routeBusyInput({ text: '帮我看下', hasAttachments: true });
  assert.equal(routed.kind, DUPLEX_KIND.amend);
  assert.equal(routed.decidedBy, 'fallback');
});

await test('Jev 达标置信度采用；低置信度/异常/超限保守落回 fallback，且 fallback 永不判停', async () => {
  const high = await routeBusyInput(
    { text: '你把输出字段再整理成表格' },
    { askJev: async () => ({ ok: true, kind: 'amend', confidence: 0.91 }) },
  );
  assert.equal(high.kind, DUPLEX_KIND.amend);
  assert.equal(high.decidedBy, 'jev');

  const low = await routeBusyInput(
    { text: '好像有点奇怪' },
    { askJev: async () => ({ ok: true, kind: 'abort_replace', confidence: 0.45 }) },
  );
  assert.equal(low.decidedBy, 'fallback');
  assert.notEqual(low.kind, DUPLEX_KIND.abortReplace);

  const crashed = await routeBusyInput(
    { text: '还能跑完吗' },
    { askJev: async () => { throw new Error('network'); } },
  );
  assert.equal(crashed.kind, DUPLEX_KIND.sideReply);
  assert.equal(crashed.decidedBy, 'fallback');

  const fb = fallbackBusyInput({ text: '补充两条边界条件' });
  assert.equal(fb.kind, DUPLEX_KIND.amend);
});

await test('★ 问进度就是旁路问答（即使没有问号）', () => {
  for (const t of [
    '现在整体进度到多少了',
    '进度到多少了？',
    '到哪一步了',
    '你现在在等啥',
    '卡在哪了',
    '怎么不动',
    '什么情况',
    '为啥还不回',
    '现在干啥呢',
  ]) {
    const r = classifyBusyInputSync({ text: t, roomKind: 'group' });
    assert.equal(r.kind, 'side_reply', `${t} 应当是旁路问答`);
  }
  // 口语无问号长一点的疑问词走 fallback 也能落 side_reply；继续/修改仍绝不误判为只读问答
  assert.equal(fallbackBusyInput({ text: '你现在究竟为什么卡着' }).kind, DUPLEX_KIND.sideReply);
  assert.equal(fallbackBusyInput({ text: '继续' }).kind, DUPLEX_KIND.amend);
  assert.equal(fallbackBusyInput({ text: '顺便把按钮改成蓝色' }).kind, DUPLEX_KIND.amend);
});

await test('★ 口语追问词出现在指令里不算追问：不能被吞成只读旁路（交给 Jev / 兜底当补充）', () => {
  for (const t of [
    '别等什么老师确认了，直接按 4 人一组排',
    '不用等谁了，组员名字先用占位符',
    '什么情况都先记到工作册里，最后一起给我',
    '不管怎么回事，先把第二部分写完',
    '怎么了吗，我说了直接用默认时间',
  ]) {
    const r = classifyBusyInputSync({ text: t });
    assert.notEqual(r.kind, DUPLEX_KIND.sideReply, `${t} 是吩咐，不能被规则直接判成旁路问答`);
    assert.equal(fallbackBusyInput({ text: t }).kind, DUPLEX_KIND.amend, `${t} 兜底应当作补充送进正在干的活`);
  }
  // 「为什么还卡着」后面又跟了一句吩咐：兜底也要送进去，不能只答一句
  assert.equal(fallbackBusyInput({ text: '为什么还卡在这，直接按默认值往下做' }).kind, DUPLEX_KIND.amend);
  // 整句就是那一问（带语气词、问号）仍然是旁路
  for (const t of ['到底在等什么？', '现在什么情况了', '怎么回事啊']) {
    assert.equal(classifyBusyInputSync({ text: t }).kind, DUPLEX_KIND.sideReply, `${t} 应当是旁路问答`);
  }
});

await test('问进度时附带指令，规则和兜底都要保留要做的事', async () => {
  for (const text of [
    '做到哪一步了？先把现有结果发给我',
    '到哪步了，直接按默认值继续',
    '把范围收窄到 A 股，进度到哪了？',
    '现在什么进度了？只保留最近一周的记录',
    '进度如何？帮我把草稿发出来',
    '到哪步了？先别继续了',
    '现在什么进度？继续',
    '还要多久？还要加一个表',
    '@小林 把表导出来，进度到哪了？',
  ]) {
    const input = { text, roomKind: text.startsWith('@') ? 'group' : 'dm' };
    assert.equal(classifyBusyInputSync(input).kind, null, `应留给意图判定器：${text}`);
    const result = await routeBusyInput(input, { askJev: async () => null });
    assert.equal(result.kind, DUPLEX_KIND.amend, `判定器不可用时应补充到后台：${text}`);
  }
});

await test('问号、句号和换行也能分隔追问与吩咐，连续的句末标点仍算一句', async () => {
  for (const separator of ['？', '?', '。', '！', '\n', '\r\n']) {
    const text = `为什么还卡在这${separator}用默认值往下做`;
    assert.equal((await routeBusyInput({ text })).kind, DUPLEX_KIND.amend, JSON.stringify(text));
  }
  assert.equal(classifyBusyInputSync({ text: '按计划做。卡在哪了' }).kind, null);
  assert.equal(classifyBusyInputSync({ text: '现在什么情况？！' }).kind, DUPLEX_KIND.sideReply);
});

await test('“还要多久”单独问或连着问都只查进度，其他“还要”仍可追加要求', () => {
  for (const text of ['还要多久', '现在还要多久？', '到哪一步了，还要多久？', '现在什么情况？为什么这么慢？']) {
    assert.equal(classifyBusyInputSync({ text }).kind, DUPLEX_KIND.sideReply, text);
  }
  assert.equal(classifyBusyInputSync({ text: '现在什么进度，还要一份明细可以吗？' }).kind, null);
});

await test('群里点名询问是否完成仍是进度查询，换题优先于补充要求', () => {
  for (const text of ['@张三 做好了吗？', '@张三 做好了吗？还要多久？', '进度到哪了？把数据导出来了吗？']) {
    assert.equal(classifyBusyInputSync({ text, roomKind: 'group' }).kind, DUPLEX_KIND.sideReply, text);
    assert.equal(looksLikeSupplement(text), false, text);
  }
  assert.equal(looksLikeSupplement('到哪步了？直接按默认值继续，换个需求'), false);
});

await test('★ 新任务不当补充，加一句约束才当补充', () => {
  assert.equal(looksLikeSupplement('把范围收窄到 A 股，只看最近一个月'), true);
  assert.equal(looksLikeSupplement('第二轮需求'), false);
  assert.equal(looksLikeSupplement('改个需求'), false);
  // 换题信号优先于补充词：「另外 / 还有」是口语连接词，不能把整轮重做吃掉
  assert.equal(looksLikeSupplement('换个需求，重新做一套'), false);
  assert.equal(looksLikeSupplement('另外，新需求是做一个完全不同的站'), false);
  assert.equal(looksLikeSupplement('全部重来'), false);
  // 上限放宽到 300：带背景/账号/口径的长补充仍是补充
  const longSupplement = '对了，补充一下背景：这个账号 test@example.com 之前跑过一版，'
    + '口径要按上季度财报的算法，参数记得用我们自己的，另外再加上一行汇总，'
    + '顺便把格式改成两列，注意别忘了保留原始明细，最后参数表也一起带上。';
  assert.ok(longSupplement.length > 100, '夹具要真的超过 100 字');
  assert.equal(looksLikeSupplement(longSupplement), true);
  assert.equal(looksLikeSupplement('另外把结果按时间倒序排'), true);
  // 超过 300 字：太长就不再当"补一句"，宁可另起一轮
  assert.equal(looksLikeSupplement('补充一下：' + '很长的背景说明'.repeat(60)), false);
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ` —— ${r.err}`}`);
  if (!r.ok) failed++;
}
console.log(`\n路由器测试：${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
