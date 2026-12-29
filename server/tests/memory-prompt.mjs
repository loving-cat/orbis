/**
 * 记忆摘要提示词：递归更新（在旧摘要上增量并入新信息）。
 *
 * 背景：旧实现每次都把整个窗口重新 digest、让模型从零重写摘要。
 * 窗口一滑走，早先的结论就没材料了，重写时自然丢掉 ——
 * 用户看到的症状是"上周的结论这周不见了"。
 *
 * 这里只测**纯函数**（buildSummarizePrompt），不碰网络和存储。
 */
import assert from 'node:assert/strict';
import {
  buildMemoryDigest, buildSummarizePrompt, isGroupMemoryMaterial, memoryConversation, memoryProgress,
} from '../src/memory-digest.js';
import { AUTO_SUMMARY_CHARS, MAX_MEMORY_SUMMARY_CHARS } from '../src/memory-policy.js';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`✓ ${name}`);
}

const msg = (text, authorType = 'user', id = Math.random().toString(36)) => ({
  id,
  authorType,
  authorName: authorType === 'user' ? '用户' : '分析员',
  text,
});

test('有旧摘要：提示词含【已有记忆】和【新增对话】', () => {
  const digest = buildMemoryDigest([msg('还要看持仓明细')]);
  const prompt = buildSummarizePrompt({
    botName: '分析员',
    previousText: '1) 用户关注固收产品',
    digest,
  });
  assert.ok(prompt.includes('【已有记忆】'), '缺少【已有记忆】分段');
  assert.ok(prompt.includes('【新增对话】'), '缺少【新增对话】分段');
  assert.ok(prompt.includes('用户关注固收产品'), '旧摘要没带进去');
  assert.ok(prompt.includes('持仓明细'), '新增材料没带进去');
});

test('有旧摘要：开头要求增量更新，不要整份重写', () => {
  const prompt = buildSummarizePrompt({
    botName: '分析员',
    previousText: '旧摘要',
    digest: '新材料',
  });
  assert.ok(prompt.includes('在已有记忆上更新'), '开头没要求增量更新');
  assert.ok(prompt.includes('不要整份重写'), '开头没说明不要重写');
});

test('旧摘要的数字 + 新对话的待办，必须同时出现', () => {
  const previousText = '1) 用户关注固收产品\n2) 上期收益 12.5%\n3) 待办：补齐 C05';
  const digest = buildMemoryDigest([msg('再看一下持仓明细')]);
  const prompt = buildSummarizePrompt({ botName: '分析员', previousText, digest });
  assert.ok(prompt.includes('12.5%'), '旧摘要里的确定数字丢了');
  assert.ok(prompt.includes('持仓明细'), '新对话里的待办丢了');
});

test('矛盾处理：以用户更正为准，只保留现行结论', () => {
  const prompt = buildSummarizePrompt({
    botName: '分析员',
    previousText: '旧结论',
    digest: '用户更正',
  });
  assert.ok(
    prompt.includes('以用户更正为准，只保留现行结论'),
    '缺少矛盾处理的规则',
  );
  assert.ok(prompt.includes('不要并列两份相反事实'), '缺少"不要并列相反事实"');
  assert.ok(prompt.includes('仍成立的结论和数字必须保留'), '缺少"必须保留成立结论"');
});

test('没有旧摘要：不含【已有记忆】分段，用原开头', () => {
  const digest = buildMemoryDigest([msg('第一次对话')]);
  const prompt = buildSummarizePrompt({ botName: '分析员', previousText: '', digest });
  assert.ok(!prompt.includes('【已有记忆】'), '首次不该出现【已有记忆】');
  assert.ok(
    prompt.startsWith('下面是「分析员」与用户最近的对话记录'),
    '首次应保留原开头',
  );
});

test('分【长期】【最近】两段写，长度有上限；私聊和群一样', () => {
  for (const roomKind of ['dm', 'group']) {
    const prompt = buildSummarizePrompt({ botName: '分析员', previousText: '旧', digest: '新', roomKind });
    assert.match(prompt, /\n【长期】/);
    assert.match(prompt, /\n【最近】/);
    assert.ok(prompt.includes(`总长不超过 ${AUTO_SUMMARY_CHARS} 字`));
  }
  assert.ok(AUTO_SUMMARY_CHARS < MAX_MEMORY_SUMMARY_CHARS, '模型写满也存得下');
});

test('手写的记忆只给模型对照：单独一段，说明不用抄；没有就不提', () => {
  const written = buildSummarizePrompt({ botName: '分析员', notes: '一律用中文', previousText: '旧', digest: '新' });
  assert.match(written, /【用户手写的记忆】（单独保存，不用抄进来；和它冲突的旧说法删掉）\n一律用中文\n/);
  assert.ok(written.indexOf('一律用中文') < written.indexOf('【已有记忆】'));
  assert.doesNotMatch(buildSummarizePrompt({ botName: '分析员', digest: '新' }), /手写/);
});

test('开关关闭时：材料回到整窗口 digest，且不含【已有记忆】', () => {
  // 模拟 pipeline：recursive=false 时 previousText 传空
  const all = [msg('早先的结论 A'), msg('后来的补充 B')];
  const digest = buildMemoryDigest(all);
  const prompt = buildSummarizePrompt({ botName: '分析员', previousText: '', digest });
  assert.ok(!prompt.includes('【已有记忆】'), '关闭开关后不该有【已有记忆】');
  assert.ok(prompt.includes('早先的结论 A'), '整窗口材料应包含更早的内容');
  assert.ok(prompt.includes('后来的补充 B'));
});

test('群聊记忆材料过滤：只保留用户发言、团队收尾与待用户决策，踢掉成员内部讨论', () => {
  const leadId = 'b_lead';
  const workerId = 'b_worker';
  const msgs = [
    { id: 'm1', authorType: 'user', authorName: '我', text: '做流放2插件，不要编造未公布章节', status: 'done' },
    { id: 'm2', authorType: 'bot', authorId: leadId, authorName: '项目负责人', text: '@工具开发 先核对第四章', status: 'done', meta: { groupInternal: true } },
    { id: 'm3', authorType: 'bot', authorId: workerId, authorName: '工具开发', text: '物理前缀权重 6300/44755（历史无 groupInternal，但带 reFrom）', status: 'done', meta: { reFrom: leadId } },
    { id: 'm4', authorType: 'bot', authorId: workerId, authorName: '工具开发', text: 'Heavy Bow 攻速后缀 3900/54275', status: 'done', meta: { groupInternal: true } },
    { id: 'm5', authorType: 'bot', authorId: workerId, authorName: '工具开发', kind: 'approval', text: '是否批准发布构建？', status: 'done', meta: { approvalId: 'a1' } },
    { id: 'm6', authorType: 'bot', authorId: leadId, authorName: '项目负责人', text: '团队汇报：离线原型已交付并通过 30 项检查', status: 'done', meta: { groupClosing: true } },
  ];
  assert.equal(isGroupMemoryMaterial(msgs[0], { leadBotId: leadId }), true);
  assert.equal(isGroupMemoryMaterial(msgs[1], { leadBotId: leadId }), false);
  assert.equal(isGroupMemoryMaterial(msgs[2], { leadBotId: leadId }), false);
  assert.equal(isGroupMemoryMaterial(msgs[3], { leadBotId: leadId }), false);
  assert.equal(isGroupMemoryMaterial(msgs[4], { leadBotId: leadId }), true);
  assert.equal(isGroupMemoryMaterial(msgs[5], { leadBotId: leadId }), true);

  const conv = memoryConversation(msgs, { roomKind: 'group', leadBotId: leadId });
  assert.deepEqual(conv.map((m) => m.id), ['m1', 'm5', 'm6']);

  // 已汇总到 m6 后，又来了两条内部讨论 m7/m8 → group memoryProgress 的 newMessages 必须为空
  const after = [
    ...msgs,
    { id: 'm7', authorType: 'bot', authorId: workerId, authorName: '工具开发', text: '内部再核一遍 1.0 规则', status: 'done', meta: { groupInternal: true } },
    { id: 'm8', authorType: 'bot', authorId: workerId, authorName: '测试工程', text: '附议：再跑一组数值对比', status: 'done', meta: { groupInternal: true } },
  ];
  const prog = memoryProgress(after, { text: '已有记忆', lastId: 'm6', count: 1 }, { roomKind: 'group', leadBotId: leadId });
  assert.equal(prog.newMessages.length, 0, '只有内部协作消息时，不该算新增待摘要材料');

  const digest = buildMemoryDigest(msgs, { roomKind: 'group', leadBotId: leadId });
  assert.match(digest, /用户：做流放2插件/);
  assert.match(digest, /待用户决策（工具开发）：是否批准发布构建？/);
  assert.match(digest, /团队汇报（项目负责人）：团队汇报：离线原型已交付/);
  assert.doesNotMatch(digest, /6300\/44755/);
  assert.doesNotMatch(digest, /3900\/54275/);
});

test('★ 群聊材料超长时优先保护用户发言，绝不被海量主流程/bot 消息挤出窗口', () => {
  const leadId = 'b_lead';
  const many = [
    { id: 'u1', authorType: 'user', authorName: '我', text: '红线：不要编造第5和第6章数据', status: 'done' },
    ...Array.from({ length: 80 }, (_, i) => ({
      id: `l${i}`,
      authorType: 'bot',
      authorId: leadId,
      authorName: '项目负责人',
      text: `主流程里程碑第 ${i} 轮交付结果已完成验证 ${'x'.repeat(200)}`,
      status: 'done',
      meta: { groupClosing: true },
    })),
  ];
  const digest = buildMemoryDigest(many, {
    roomKind: 'group', leadBotId: leadId, maxMessages: 10, maxChars: 1500,
  });
  assert.ok(digest.includes('红线：不要编造第5和第6章数据'), '80 条 bot 汇报后仍必须保留用户原话');
  assert.ok(digest.length <= 1500, `总长必须受控：${digest.length}`);
  assert.ok(digest.indexOf('用户：红线') < digest.indexOf('团队汇报'), '按原有时序排在汇报前面');
});

test('群聊摘要提示词：禁记 bot 内部数值争论，且增量更新时要求清掉旧污染', () => {
  const prompt = buildSummarizePrompt({
    botName: '项目负责人',
    roomKind: 'group',
    roomName: '流放之路2 插件开发研究组',
    previousText: '旧污染：攻速后缀 3900/54275',
    digest: '用户：只看核心结论',
  });
  assert.match(prompt, /流放之路2 插件开发研究组/);
  assert.match(prompt, /已过滤成员间内部讨论/);
  assert.match(prompt, /严禁记录 bot 之间的内部争论/);
  assert.match(prompt, /混入了 bot 内部讨论的中间数字或细节，本次必须删掉/);
  assert.match(prompt, /【新增主流程记录】/);
});

test('直呼普通成员给用户的回复（groupUserFacing）保留进群记忆；已回答/已拒绝决策卡写出真实结论', () => {
  const leadId = 'b_lead';
  const engId = 'b_eng';
  const msgs = [
    { id: 'u1', authorType: 'user', authorName: '我', text: '@工程师 验收多少项通过？', status: 'done' },
    {
      id: 'm_direct',
      authorType: 'bot',
      authorId: engId,
      authorName: '工程师',
      text: '31 项全部通过',
      status: 'done',
      meta: { groupUserFacing: true },
    },
    {
      id: 'c_ask_done',
      authorType: 'bot',
      authorId: engId,
      authorName: '工程师',
      kind: 'ask',
      text: '走方案 A 还是方案 B？',
      status: 'done',
      meta: { answer: '选 B' },
    },
    {
      id: 'c_conf_denied',
      authorType: 'bot',
      authorId: leadId,
      authorName: '负责人',
      kind: 'confirmation',
      text: '执行强制清理并重建',
      status: 'done',
      meta: { decision: 'denied' },
    },
    {
      id: 'c_ask_open',
      authorType: 'bot',
      authorId: leadId,
      authorName: '负责人',
      kind: 'ask',
      text: '是否发布 2.1.4？',
      status: 'done',
    },
  ];
  assert.equal(isGroupMemoryMaterial(msgs[1], { leadBotId: leadId }), true, '直呼成员的对外答复不能被漏掉');
  const digest = buildMemoryDigest(msgs, { roomKind: 'group', leadBotId: leadId });
  assert.match(digest, /工程师：31 项全部通过/);
  assert.match(digest, /用户已决策（工程师）：走方案 A 还是方案 B？【用户回答：选 B】/);
  assert.match(digest, /用户已决策（负责人）：执行强制清理并重建【处理结果：已拒绝】/);
  assert.match(digest, /待用户决策（负责人）：是否发布 2\.1\.4？/);
});

test('★ 60 条短用户消息后跟团队收尾与待答卡，默认预算仍为最新结论与待决策预留位置', () => {
  const leadId = 'b_lead';
  const msgs = [
    ...Array.from({ length: 60 }, (_, i) => ({
      id: `u_${i}`,
      authorType: 'user',
      authorName: '我',
      text: `短确认 ${i}`,
      status: 'done',
    })),
    {
      id: 'c_close',
      authorType: 'bot',
      authorId: leadId,
      authorName: '负责人',
      text: '团队最终交付：安装包已签名并通过验真',
      status: 'done',
      meta: { groupClosing: true },
    },
    {
      id: 'c_wait',
      authorType: 'bot',
      authorId: leadId,
      authorName: '负责人',
      kind: 'ask',
      text: '请确认发布时间窗口',
      status: 'done',
    },
  ];
  const digest = buildMemoryDigest(msgs, { roomKind: 'group', leadBotId: leadId });
  assert.match(digest, /团队最终交付：安装包已签名并通过验真/);
  assert.match(digest, /待用户决策（负责人）：请确认发布时间窗口/);
  assert.match(digest, /用户：短确认 59/);
  assert.ok(digest.indexOf('短确认 59') < digest.indexOf('团队最终交付'));
  assert.ok(digest.indexOf('团队最终交付') < digest.indexOf('请确认发布时间窗口'));
});

console.log(`\n记忆摘要提示词：${passed}/${passed} 通过`);
