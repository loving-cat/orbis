/**
 * 上下文卫生钩子（src/context-hygiene.js）的回归。
 *   node tests/context-hygiene.mjs
 *
 * 守这些不变量：
 *   a. 只收起「前 cutoff 次调用」的大输出；cutoff 按 EPOCH 取整；豁免工具与小输出不动；截图也收；
 *   b. 只删与更早 user 消息完全相同的花名册行 / 简报字段块；规则行、尾部、群聊记录、用户原文一个字不动；
 *   c. 只在开关打开时去掉「最后一条 user 之前」的思考；auto 只认 openai-completions 上的 deepseek；
 *   d. 图片超过上限才从最旧的收起，一次收到一半，用户刚发的不动；
 *   · 要总结的内容放不下时留最近的部分；pi 不认识的「太长」换成它认识的说法；
 *   · 系统消息原样保留；消息条数与顺序不变；不改动入参；
 *   · 前缀稳定：n → n+1 条时前 n 条的呈现不变（跨 EPOCH 与新 user 消息除外）；
 *   · 真 DefaultResourceLoader 能加载这个具名扩展；1000 条消息的处理耗时。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// group-prompt 会带起 store 单例：指到测试专用目录，绝不碰用户数据
process.env.ORBIS_HOME = path.join(process.cwd(), 'data', '_unit_test_context_hygiene');
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true });

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  HYGIENE_DEFAULTS, resolveHygiene, applyContextHygiene, createContextHygieneExtension, estimateTokens, fitForSummary,
} = await import(src('context-hygiene.js'));
const { composeGroupPrompt } = await import(src('group-prompt.js'));
const { buildLeadPrompt, buildMemberPrompt, LEAD_PHASE } = await import(src('tasks/task-prompts.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || err?.message || String(err) });
  }
}

const big = (tag) => `${tag} 开头\n${'x'.repeat(3000)}\n${tag} 结尾：exit 0`;
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (extra = []) => ({ role: 'assistant', content: [{ type: 'toolCall', id: 't', name: 'bash', arguments: {} }, ...extra] });
const tool = (text, name = 'bash') => ({ role: 'toolResult', toolName: name, toolCallId: 't', content: [{ type: 'text', text }] });
const textOf = (m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : m.content);

/** n 次调用：每次一条 assistant + 一条大工具输出 */
function calls(n, { first = 0 } = {}) {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(assistant(), tool(big(`第${first + i + 1}次`)));
  return out;
}

const MASK = resolveHygiene({ keepCalls: 8, epochCalls: 16, minTokens: 400, dedupe: false });

await test('默认值：a/b 开，EPOCH=16，c 关', () => {
  assert.equal(HYGIENE_DEFAULTS.epochCalls, 16);
  assert.equal(HYGIENE_DEFAULTS.stripReasoning, 'off');
  const r = resolveHygiene({}, { api: 'openai-completions', id: 'deepseek-v4.1-flash' });
  assert.ok(r.mask && r.dedupe);
  assert.equal(r.strip, false, 'c 默认关');
  assert.equal(resolveHygiene({ enabled: false }), null);
});

await test('a：只收起前 cutoff 次调用的大输出，cutoff 按 EPOCH 取整', () => {
  const msgs = [{ role: 'system', content: '系统' }, user('开始'), ...calls(23)];
  const { messages, stats } = applyContextHygiene(msgs, MASK);
  // n=23 → ⌊(23-8)/16⌋×16 = 0：还没到第一个 EPOCH，一条都不收
  assert.equal(stats.masked, 0);
  assert.equal(messages, msgs, '没变时返回原数组');
  const more = [user('开始'), ...calls(24)];
  const r2 = applyContextHygiene(more, MASK);
  // n=24 → cutoff 16：第 1~16 次调用的输出收起，最近 8 次原样
  assert.equal(r2.stats.masked, 16);
  const stubs = r2.messages.filter((m) => m.role === 'toolResult' && textOf(m).startsWith('〔已收起的旧输出〕'));
  assert.equal(stubs.length, 16);
  assert.match(textOf(stubs[0]), /第1次 开头/);
  assert.match(textOf(stubs[0]), /exit 0/, '尾部要留（报错、结论常在最后）');
  assert.ok(estimateTokens(textOf(stubs[0])) <= 160, `存根不该超过 ~150 token，实际 ${estimateTokens(textOf(stubs[0]))}`);
  assert.equal(textOf(r2.messages.at(-1)), textOf(more.at(-1)), '最近的输出原样');
  assert.equal(r2.messages.length, more.length, '条数不变');
  assert.equal(textOf(more[2]), big('第1次'), '不改动入参');
});

await test('a：小输出、豁免工具不收；截图也收', () => {
  const msgs = [user('开始')];
  msgs.push(assistant(), tool('ok'));
  msgs.push(assistant(), tool(big('用户回答'), 'ask_user'));
  msgs.push(assistant(), { role: 'toolResult', toolName: 'screenshot', toolCallId: 't', content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] });
  msgs.push(...calls(24));
  const { messages } = applyContextHygiene(msgs, MASK);
  assert.equal(textOf(messages[2]), 'ok', '小输出不收');
  assert.equal(textOf(messages[4]), big('用户回答'), 'ask_user 的结果装着用户回答，不收');
  assert.match(textOf(messages[6]), /旧截图已收起 1 张/);
  assert.equal(messages[6].content.some((b) => b.type === 'image'), false);
});

await test('前缀稳定：n→n+1 次调用，前面的呈现只在跨 EPOCH 时变', () => {
  const base = [user('开始')];
  let prev = null;
  let changes = 0;
  for (let n = 1; n <= 60; n += 1) {
    const msgs = [...base, ...calls(n)];
    const now = applyContextHygiene(msgs, MASK).messages.map(textOf);
    if (prev) {
      const sameLen = prev.length;
      const differs = now.slice(0, sameLen).some((t, i) => t !== prev[i]);
      const crossed = Math.floor(Math.max(0, n - 8) / 16) !== Math.floor(Math.max(0, n - 9) / 16);
      if (differs) {
        changes += 1;
        assert.ok(crossed, `第 ${n} 次调用不该改动更早的消息`);
      }
    }
    prev = now;
  }
  assert.equal(changes, 3, `60 次调用里只该在 24 / 40 / 56 跨 EPOCH，实际 ${changes} 次`);
});

/** 真实拼法的群聊提示（花名册 + 规则 + 记录 + 尾部） */
function groupPrompt(fresh = []) {
  const members = [
    { id: 'b_lead', name: '负责人', emoji: '🧭', persona: '统筹本组' },
    { id: 'b_dev', name: '开发', emoji: '🛠️', persona: '写代码' },
  ];
  const room = { id: 'r_g', name: '演示组', topic: '做演示', botIds: members.map((m) => m.id), leadBotId: 'b_lead' };
  return composeGroupPrompt(room, members[1], fresh, { members, leadId: 'b_lead', order: { index: 1 } });
}

function leadBrief(extraPlanStatus = false) {
  const taskRun = {
    goal: { requirement: '做一个能跑的演示原型\n第二行要求：要有测试', scope: '只用标准库', deliverables: ['demo.py', 'README.md'] },
    plan: { steps: [{ memberName: '开发', task: '写 demo.py', deps: [] }] },
    flags: { autonomous: true },
  };
  const children = extraPlanStatus ? [{ id: 'k1', planIndex: 1, state: 'completed', goal: { requirement: '写 demo.py' } }] : [];
  return buildLeadPrompt({ phase: LEAD_PHASE.plan, taskRun, children });
}

await test('b：花名册行与简报字段块只在第二次出现时删，规则行 / 尾部 / 记录不动', () => {
  const turn = (n) => user(`${leadBrief()}\n\n${groupPrompt([{ authorType: 'user', text: `第${n}轮的新要求`, id: `m${n}` }])}`);
  const first = turn(1);
  const second = turn(2);
  const { messages, stats } = applyContextHygiene([first, { role: 'assistant', content: [{ type: 'text', text: '好' }] }, second], resolveHygiene({ dedupe: true, minTokens: 0 }));
  assert.equal(textOf(messages[0]), textOf(first), '第一次出现原样');
  const out = textOf(messages[2]);
  const original = textOf(second);
  assert.ok(stats.dedupedUnits > 0 && stats.dedupedTokens > 0);
  assert.ok(!out.includes('【同事】'), '重复的同事名单要删');
  assert.match(out, /部门与同事名单同前/);
  assert.ok(!out.includes('任务目标：做一个能跑的演示原型'), '重复的任务目标要删');
  assert.ok(!out.includes('第二行要求：要有测试'), '字段块的续行跟着整块删，不留孤行');
  assert.match(out, /任务简报里有 \d+ 段与之前给过的相同/);
  // 规则行一个都不能少
  for (const line of original.split('\n').filter((l) => /^(这件事是自主推进|派活方式|★|规则：|你可以 @|同一批被叫到的人)/.test(l))) {
    assert.ok(out.includes(line), `规则行被删了：${line.slice(0, 30)}`);
  }
  // 尾部与群聊记录原样
  const tailAt = original.indexOf('【现在轮到你');
  assert.ok(out.endsWith(original.slice(tailAt)), '「现在轮到你」之后一字不动');
  assert.match(out, /第2轮的新要求/, '群聊记录不动');
});

await test('b：内容变了的字段块照发（计划状态变化）；用户原文与普通私聊不动', () => {
  const a = user(leadBrief(false));
  const b = user(leadBrief(true));
  const { messages } = applyContextHygiene([a, b], resolveHygiene({ dedupe: true, minTokens: 0 }));
  assert.match(textOf(messages[1]), /已经定下的分工/, '计划状态变了，那一块要照发');
  assert.ok(!textOf(messages[1]).includes('任务目标：做一个能跑的演示原型'), '没变的目标块仍然去重');
  const human = '任务目标：我自己打的字\n范围：随便';
  const r = applyContextHygiene([user(human), user(human)], resolveHygiene({ dedupe: true, minTokens: 0 }));
  assert.equal(textOf(r.messages[1]), human, '没有简报规则行作结构证据的用户原文不碰');
});

await test('c：只在开关打开时去掉最后一条 user 之前的思考；auto 只认 openai-completions 上的 deepseek', () => {
  const think = (t) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: t }, { type: 'text', text: '答' }] });
  const msgs = [user('一'), think('旧思考'), user('二'), think('当前思考')];
  const off = applyContextHygiene(msgs, resolveHygiene({ stripReasoning: 'off' }));
  assert.equal(off.changed, false);
  const on = applyContextHygiene(msgs, resolveHygiene({ stripReasoning: 'on' }));
  assert.equal(on.messages[1].content.some((b) => b.type === 'thinking'), false, '上一回合的思考去掉');
  assert.equal(on.messages[3].content.some((b) => b.type === 'thinking'), true, '当前回合的思考保留（工具链要连续）');
  assert.equal(on.stats.strippedBlocks, 1);
  assert.equal(resolveHygiene({ stripReasoning: 'auto' }, { api: 'openai-completions', id: 'deepseek-v4.1-flash' }).strip, true);
  assert.equal(resolveHygiene({ stripReasoning: 'auto' }, { api: 'openai-responses', id: 'gpt-6.2' }).strip, false);
  assert.equal(resolveHygiene({ stripReasoning: 'auto' }, { api: 'openai-completions', id: 'glm-5' }).strip, false);
});

const photo = (name, mb = 0.1) => ({ role: 'user', content: [
  { type: 'text', text: `（用户发了 1 张图，原图在工作目录：_inbox/${name}）` },
  { type: 'image', mimeType: 'image/jpeg', data: 'A'.repeat(mb * 1e6) },
] });
const shown = (messages) => messages.flatMap((m) => m.content).filter((b) => b.type === 'image').length;
const PHOTOS = resolveHygiene({ minTokens: 0, dedupe: false });

await test('d：图片到上限才收，收到一半，之后要再攒一半才会再收', () => {
  const talk = Array.from({ length: 40 }, (_, i) => [photo(`${i}.jpg`), assistant()]).flat();
  let changes = 0;
  let previous = [];
  for (let n = 1; n <= 40; n += 1) {
    const { messages } = applyContextHygiene(talk.slice(0, n * 2), PHOTOS);
    assert.ok(shown(messages) >= Math.min(n, 8) && shown(messages) <= 16, `第 ${n} 张时带着 ${shown(messages)} 张`);
    assert.equal(shown(messages.slice(-2)), 1, '最新一张一定在');
    if (JSON.stringify(messages.slice(0, previous.length)) !== JSON.stringify(previous)) changes += 1;
    previous = messages;
  }
  assert.equal(changes, 3, '40 张图里前缀只断 3 次');
  assert.match(textOf(previous[0]), /_inbox\/0\.jpg[^]*旧图片已收起 1 张/, '原图路径要留着');
  assert.equal(shown([talk[0]]), 1, '不改动入参');
});

await test('d：大图按大小算，截图也算；用户刚发的那条再大也不动', () => {
  const heavy = [photo('a', 6), assistant(), photo('b', 6), assistant(), photo('c', 6)];
  assert.equal(shown(applyContextHygiene(heavy, PHOTOS).messages), 1);
  const screen = { role: 'toolResult', toolName: 'screenshot', toolCallId: 't', content: photo('s', 9).content };
  const latest = { role: 'user', content: [...photo('x', 9).content, ...photo('y', 9).content] };
  const { messages, stats } = applyContextHygiene([user('开始'), assistant(), screen, assistant(), latest], PHOTOS);
  assert.equal(messages.at(-1), latest);
  assert.equal(shown(messages), 2);
  assert.equal(stats.photos, 1);
});

await test('压缩前裁剪：放得下就不动，放不下留最近的，跨界那条留开头', () => {
  const talk = [user('最早'.repeat(500)), user('中间'.repeat(500)), user('最近'.repeat(100))];
  const all = [...talk];
  fitForSummary(all, 5000);
  assert.deepEqual(all, talk);
  const some = [...talk];
  fitForSummary(some, 700);
  assert.equal(some.length, 2);
  assert.match(textOf(some[0]), /中间[^]*后面太长，没有放进来/);
  assert.equal(some[1], talk[2]);
  assert.ok(estimateTokens(some.map(textOf).join('')) <= 720);
});

await test('系统消息原样保留在原位', () => {
  const sys0 = { role: 'system', content: '开头' };
  const sysMid = { role: 'system', content: '中途补丁' };
  const msgs = [sys0, user('开始'), ...calls(12), sysMid, ...calls(12, { first: 12 })];
  const { messages } = applyContextHygiene(msgs, MASK);
  assert.equal(messages[0], sys0);
  assert.equal(messages[msgs.indexOf(sysMid)], sysMid);
});

await test('具名扩展：真 DefaultResourceLoader 能加载，钩子挂在 context_with_system 上', async () => {
  const ext = createContextHygieneExtension(() => ({}));
  assert.equal(typeof ext, 'object', '必须是对象，不能是 () => ({...})');
  assert.equal(ext.name, 'orbis-context-hygiene');
  const handlers = new Map();
  ext.factory({ on: (name, fn) => handlers.set(name, fn) });
  assert.ok(handlers.has('context_with_system'));
  assert.equal(handlers.has('context'), false, '不能挂在 context 上（会折叠系统补丁）');
  const msgs = [user('开始'), ...calls(24)];
  const res = handlers.get('context_with_system')({ messages: msgs }, { model: null });
  assert.ok(res?.messages && res.messages !== msgs);
  const unchanged = handlers.get('context_with_system')({ messages: [user('一句话')] }, { model: null });
  assert.equal(unchanged, undefined, '没变就不返回（pi 原样发送）');

  const preparation = { messagesToSummarize: [user('旧'.repeat(9000))], turnPrefixMessages: [user('前'.repeat(9000))] };
  handlers.get('session_before_compact')({ preparation }, { model: { contextWindow: 10_000 } });
  for (const [message] of Object.values(preparation)) assert.ok(estimateTokens(textOf(message)) < 6100, '最多占窗口六成');
  const failed = (errorMessage) => ({ message: { role: 'assistant', content: [], stopReason: 'error', errorMessage } });
  assert.match(handlers.get('message_end')(failed('Prompt tokens too long')).message.errorMessage, /^context_length_exceeded: Prompt/);
  assert.equal(handlers.get('message_end')(failed('502 bad gateway')), undefined);

  const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
  const os = await import('node:os');
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-hygiene-'));
  try {
    const loader = new DefaultResourceLoader({
      cwd: dir, agentDir: dir, extensionFactories: [ext],
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await loader.reload();
    const loaded = loader.getExtensions().extensions;
    assert.ok(loaded.some((e) => e.handlers?.has?.('context_with_system')), '加载后要真的注册了 context_with_system');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('性能：1000 条消息单遍处理（取中位数）', () => {
  const msgs = [user(groupPrompt([{ authorType: 'user', text: '开始', id: 'm0' }]))];
  while (msgs.length < 1000) {
    msgs.push(assistant([{ type: 'thinking', thinking: '思考'.repeat(200) }]), tool(big(`第${msgs.length}`)));
    if (msgs.length % 50 === 1) msgs.push(user(`${leadBrief()}\n\n${groupPrompt([{ authorType: 'user', text: `第${msgs.length}轮`, id: `m${msgs.length}` }])}`));
  }
  const resolved = resolveHygiene({ stripReasoning: 'on' });
  const times = [];
  for (let i = 0; i < 9; i += 1) {
    const t0 = process.hrtime.bigint();
    applyContextHygiene(msgs, resolved);
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((x, y) => x - y);
  const median = times[4];
  console.log(`    1000 条消息处理耗时中位数 ${median.toFixed(2)} ms（目标 ≤ 10 ms）`);
  // CI 机器快慢不一：断言放宽到 50 ms 防偶发，真实数字见上面的输出
  assert.ok(median < 50, `太慢：${median.toFixed(2)} ms`);
});

await test('双口径估算：estimateUsagePercent 随卫生收起显著下降', async () => {
  const { estimateUsagePercent } = await import(src('context-budget.js'));
  const session = {
    model: { contextWindow: 100_000, api: 'openai-completions', id: 'deepseek-v4.1-flash' },
    messages: [user('开始'), ...calls(24)],
  };
  const rawPct = estimateUsagePercent(session, { hygiene: { enabled: false } });
  const cleanPct = estimateUsagePercent(session, { hygiene: { enabled: true, keepCalls: 8, epochCalls: 16, minTokens: 400 } });
  assert.ok(rawPct > 0 && cleanPct > 0);
  assert.ok(cleanPct < rawPct * 0.65, `卫生收起后占用应明显下降：raw=${rawPct.toFixed(1)}% clean=${cleanPct.toFixed(1)}%`);
});

await test('会话态技能去重：重启后不重发，压缩后自动重发', async () => {
  const { createSkillSplicer } = await import(src('runner/turn-injection.js'));
  const skill = { id: 'sk_ctx_1', title: '发布检查', summary: '上线必跑', howto: '跑全量测试', tags: ['发布', '检查'], updatedAt: 100 };
  const runner = { store: { skillLibrary: () => [skill] } };
  const entry = { skillsInjected: null, compactedSinceInjection: false, session: { model: { contextWindow: 200_000 }, messages: [] } };
  const first = createSkillSplicer({ runner, entry, metaText: '帮我做发布检查' })('帮我做发布检查');
  assert.match(first, /发布检查（上线必跑）/);
  // 模拟重启：内存 Set 清空，但会话历史里仍保留着技能块
  entry.skillsInjected = null;
  entry.session.messages = [user(first)];
  const afterRestart = createSkillSplicer({ runner, entry, metaText: '再做一次发布检查' })('再做一次发布检查');
  assert.doesNotMatch(afterRestart, /【可用的做法（技能库）】/, '重启后会话里已有该技能，不能重复注入');
  // 模拟压缩：会话历史里不再包含技能块
  entry.session.messages = [user('压缩后的摘要')];
  const afterCompact = createSkillSplicer({ runner, entry, metaText: '再做一次发布检查' })('再做一次发布检查');
  assert.match(afterCompact, /发布检查（上线必跑）/, '压缩后旧消息消失，应重新注入');
});

await test('交替执行甲乙甲、同名不同范围、子任务换父任务时重给完整简报', () => {
  const lead = (requirement, scope) => buildLeadPrompt({
    phase: LEAD_PHASE.plan, taskRun: { goal: { requirement, scope, deliverables: ['report.md'] } },
  });
  const member = (name) => buildMemberPrompt({
    childTaskRun: { goal: { requirement: '写日报', scope: '本周' } },
    parentTaskRun: { goal: { requirement: name } },
  });
  for (const [a, b] of [
    [lead('公司', '本周'), lead('客户', '本周')],
    [lead('日报', '公司'), lead('日报', '客户')],
    [member('公司'), member('客户')],
    [lead('日报\n来源：编号 1', '本周'), lead('日报\n来源：编号 2', '本周')],
  ]) {
    const input = [user(a), assistant(), user(b), assistant(), user(a), user(a)];
    const apply = (msgs) => applyContextHygiene(msgs, resolveHygiene({ dedupe: true, minTokens: 0 })).messages;
    const result = apply(input);
    assert.equal(textOf(result[2]), b);
    assert.equal(textOf(result[4]), a);
    assert.match(textOf(result[5]), /已省略/);
    assert.deepEqual(result.slice(0, 3), apply(input.slice(0, 3)), '后来的切换不能改变前缀');
  }
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
try { fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true }); } catch {}
if (failed) process.exit(1);
