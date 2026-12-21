/**
 * 上下文构成报告（src/context-report.js）的回归。
 *   node tests/context-report.mjs
 *
 * 守五件事：
 *   1. 投影规则与 pi 一致：叶子链、最新压缩点、context_edit 省略 / 替换；
 *   2. 构成按来源分桶，群聊提示按「简报 / 群规花名册 / 群聊记录 / 轮到你」切开；
 *   3. user 侧重复行、工具重复执行、按 since 过滤调用；
 *   4. 回归能从合成数据里还原已知系数，样本不足时不报数；
 *   5. 汇总只出数字与模型「族」，不带模型全名。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  estimateTextTokens, activeBranch, projectContext, analyzeSession, leastSquares,
  reasoningCoefficients, summarizeContext, modelFamily,
} = await import(src('context-report.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

let seq = 0;
/** 造一条链式 entry：parentId 自动接上一条 */
function chain(list) {
  let parent = null;
  return list.map((e) => {
    const id = e.id ?? `e${++seq}`;
    const row = { timestamp: '2026-12-10T00:00:00.000Z', ...e, id, parentId: e.parentId === undefined ? parent : e.parentId };
    parent = id;
    return row;
  });
}
const msg = (role, content, extra = {}) => ({ type: 'message', message: { role, content, ...extra } });
const text = (t) => [{ type: 'text', text: t }];

await test('估算：中文 1 字 1 token，其余 4 字符 1 token', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('中文测试'), 4);
  assert.equal(estimateTextTokens('中文abcd'), 3);
});

await test('分支：沿 parentId 只走当前叶子那一条，老格式按文件顺序', () => {
  const rows = chain([msg('user', text('a')), msg('assistant', text('b'))]);
  const fork = { ...msg('user', text('被放弃的分支')), id: 'fork', parentId: rows[0].id };
  const leaf = { ...msg('user', text('当前分支')), id: 'leaf', parentId: rows[1].id };
  const branch = activeBranch([{ type: 'session' }, ...rows, fork, leaf]);
  assert.deepEqual(branch.map((e) => e.id), [rows[0].id, rows[1].id, 'leaf']);
  const legacy = activeBranch([msg('user', text('x')), msg('assistant', text('y'))]);
  assert.equal(legacy.length, 2, '没有 id 的老文件不该被丢光');
});

await test('投影：最新压缩点 + 保留段 + context_edit 省略与替换', () => {
  const rows = chain([
    msg('user', text('旧问题')),
    msg('assistant', text('旧回答')),
    { id: 'keep', ...msg('user', text('保留下来的问题')) },
    msg('system', ''),
    msg('toolResult', text('很长的旧输出')),
  ]);
  const toolId = rows[4].id;
  const tail = chain([
    { type: 'compaction', summary: '压缩摘要', firstKeptEntryId: 'keep', parentId: rows.at(-1).id },
    { type: 'context_edit', targetId: toolId, replacement: '〔已收起〕' },
    msg('assistant', text('新回答')),
  ]);
  const projected = projectContext(activeBranch([...rows, ...tail]));
  const texts = projected.map((m) => (Array.isArray(m.content) ? m.content.map((b) => b.text).join('') : m.content));
  assert.deepEqual(projected.map((m) => m.role), ['summary', 'user', 'toolResult', 'assistant']);
  assert.ok(!texts.includes('旧问题') && !texts.includes('旧回答'), '压缩点之前的原文不该出现');
  assert.equal(texts[2], '〔已收起〕', 'context_edit 的替换要生效');
  const omitted = projectContext(activeBranch([...rows, ...chain([
    { type: 'context_edit', targetId: rows[0].id, replacement: null, parentId: rows.at(-1).id },
  ])]));
  assert.ok(!omitted.some((m) => m.role === 'user' && m.content?.[0]?.text === '旧问题'), 'replacement=null 要从上下文里去掉');
});

await test('构成：群聊提示切成简报 / 群规花名册 / 群聊记录；思考、工具参数、工具输出分开记', () => {
  const groupPrompt = [
    '任务目标：做一个演示',
    '【部门】演示组',
    '【同事】甲（成员）',
    '',
    '【群里刚刚发生的事（补给你的记录）】',
    '用户: 请开始',
    '',
    '【现在轮到你：乙】',
    '你是成员。',
  ].join('\n');
  const rows = chain([
    msg('user', text(groupPrompt)),
    msg('assistant', [{ type: 'thinking', thinking: '想一想想一想' }, { type: 'toolCall', name: 'bash', arguments: { command: 'ls' } }]),
    msg('toolResult', text('输出'.repeat(10))),
    msg('assistant', text('好了')),
  ]);
  const stats = analyzeSession(rows);
  const c = stats.composition;
  assert.ok(c.userBrief > 0 && c.userGroupRules > 0 && c.userTranscript > 0, JSON.stringify(c));
  assert.equal(c.thinking, 6);
  assert.equal(c.toolResult, 20);
  assert.ok(c.toolCall > 0 && c.assistantText === 2);
});

await test('重复行：同一会话里第二次出现的整行算重复（短行不算）', () => {
  const block = '【同事】甲（成员：负责很多事情）、乙（成员）';
  const rows = chain([
    msg('user', text(`${block}\n第一次`)),
    msg('assistant', text('ok')),
    msg('user', text(`${block}\n第二次`)),
  ]);
  const stats = analyzeSession(rows);
  const blockTokens = estimateTextTokens(block);
  assert.equal(stats.userRepeatTokens, blockTokens);
  assert.ok(stats.userTokens > stats.userRepeatTokens);
});

await test('工具重复执行：同工具同参数（键顺序无关）才算；since 之前的不计', () => {
  const call = (args, ts) => ({
    ...msg('assistant', [{ type: 'toolCall', name: 'read', arguments: args }]),
    timestamp: ts,
  });
  const rows = chain([
    call({ path: 'a', limit: 1 }, '2026-12-01T00:00:00.000Z'),
    call({ limit: 1, path: 'a' }, '2026-12-10T00:00:00.000Z'),
    call({ path: 'b' }, '2026-12-10T00:00:00.000Z'),
    call({ path: 'b' }, '2026-12-10T00:00:00.000Z'),
  ]);
  const all = analyzeSession(rows);
  assert.equal(all.toolCalls, 4);
  assert.equal(all.toolRepeats, 2);
  const recent = analyzeSession(rows, { since: Date.parse('2026-12-05') });
  assert.equal(recent.toolCalls, 3);
  assert.equal(recent.toolRepeats, 1, 'since 之前那次不进计数，所以 a 的第二次不算重复');
});

await test('调用与增量：usage 取 input+cacheRead；出错/中止的不算；跨 user 消息标 crossed', () => {
  const usage = (input, cacheRead) => ({ input, cacheRead, output: 1 });
  const rows = chain([
    msg('user', text('问题')),
    msg('assistant', [{ type: 'thinking', thinking: 'x'.repeat(400) }, { type: 'text', text: 'a' }], { usage: usage(100, 900), model: 'v/deepseek-v4' }),
    msg('toolResult', text('y'.repeat(40))),
    msg('assistant', text('b'), { usage: usage(50, 1100), model: 'v/deepseek-v4' }),
    msg('assistant', text('坏'), { usage: usage(1, 1), stopReason: 'error', model: 'v/deepseek-v4' }),
    msg('user', text('下一问')),
    msg('assistant', text('c'), { usage: usage(10, 1200), model: 'v/deepseek-v4' }),
  ]);
  const stats = analyzeSession(rows);
  assert.deepEqual(stats.calls.map((c) => c.prompt), [1000, 1150, 1210]);
  assert.equal(stats.deltas.length, 1, '出错那条打断增量链：只有第 1→2 次可比');
  assert.equal(stats.deltas[0].think, 100);
  assert.equal(stats.deltas[0].crossed, false);
  assert.equal(stats.deltas[0].family, 'deepseek');
});

await test('回归：从合成数据还原已知系数；样本不足不报', () => {
  const deltas = [];
  for (let i = 0; i < 60; i += 1) {
    const other = 50 + ((i * 37) % 400);
    const think = 20 + ((i * 53) % 300);
    deltas.push({ id: 'm1', family: 'deepseek', other, think, real: 30 + 1.0 * other + 0.8 * think, crossed: false });
    deltas.push({ id: 'm1', family: 'deepseek', other, think, real: 30 + 1.0 * other + 0.0 * think, crossed: true });
  }
  for (let i = 0; i < 5; i += 1) deltas.push({ id: 'm2', family: 'gpt', other: 10, think: 10, real: 20, crossed: false });
  const [first, second] = reasoningCoefficients(deltas);
  assert.equal(first.label, '#1');
  assert.equal(first.within.think, 0.8);
  assert.equal(first.cross.think, 0);
  assert.equal(second.within.think, null, '样本不足 30 条不报系数');
  assert.equal(leastSquares([[1, 1], [1, 1]], [1, 1]), null, '奇异矩阵返回 null');
});

await test('汇总：分位数、缓存占比、只算在用会话的构成；不带模型全名', () => {
  const mk = (prompts, live) => ({
    live,
    stats: {
      composition: { toolResult: 30, thinking: 10, toolCall: 0, assistantText: 0, userTranscript: 0, userGroupRules: 0, userBrief: 0, userOther: 60, summary: 0, system: 0, tools: 0 },
      userTokens: 100, userRepeatTokens: live ? 50 : 100,
      calls: prompts.map((p) => ({ prompt: p, cacheRead: p / 2 })),
      deltas: [], toolCalls: 10, toolRepeats: 1, compactions: live ? 1 : 0,
    },
  });
  const report = summarizeContext([mk([100, 200, 300], true), mk([400], false)]);
  assert.equal(report.calls.n, 4);
  assert.equal(report.calls.promptMax, 400);
  assert.equal(report.calls.cacheShare, 0.5);
  assert.equal(report.sessions.live, 1);
  assert.equal(report.composition.shares.toolResult, 0.3);
  assert.equal(report.userRepeatShare, 0.5, '离线会话不进构成与重复率');
  assert.equal(report.toolReexecution.rate, 0.1);
  assert.equal(modelFamily('vendor/cline-pass/deepseek-v4.1-flash'), 'deepseek');
  assert.equal(modelFamily('codex/gpt-6.2-sol'), 'gpt');
  assert.equal(modelFamily('local/nemotron-3.5'), 'other');
  const json = JSON.stringify(summarizeContext([{ live: true, stats: analyzeSession(chain([
    msg('user', text('q')),
    msg('assistant', text('a'), { usage: { input: 1, cacheRead: 1 }, model: 'secret-vendor/deepseek-x' }),
  ])) }]));
  assert.equal(json.includes('secret-vendor'), false, '模型全名 / 供应商不出报告');
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
if (failed) process.exit(1);
