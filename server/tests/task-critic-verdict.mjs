/** 独立评审的输入边界与真实调度回归。只替换模型会话、执行器和产物访问。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-critic-verdict-'));
process.once('exit', () => fs.rmSync(fixture, { recursive: true, force: true }));
Object.assign(process.env, {
  ORBIS_HOME: fixture, ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'), ORBIS_TASK_WORKTREE: 'off',
  ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0',
});
globalThis.fetch = () => { throw new Error('评审回归禁止联网'); };

const critic = await import('../src/tasks/task-critic.js');
const { validateCriticVerdict } = await import('../src/tasks/task-critic-verdict.js');
const { createCriticReviewer } = await import('../src/tasks/task-critic-runner.js');
const { TaskRunStore } = await import('../src/tasks/task-run-store.js');
const { createTaskRun } = await import('../src/tasks/task-run-factory.js');
const { createChildTask } = await import('../src/tasks/task-subtasks.js');
const { createTaskSupervisor } = await import('../src/tasks/task-supervisor.js');

const passed = { verdict: 'passed', summary: '核对过交付和数值', defects: [] };
const failed = { verdict: 'failed', summary: '数值错误', defects: ['out/a.md 第三行应为 10'] };
const malformed = { verdict: ['passed'], summary: {}, defects: '缺少交付' };
const parse = (value) => critic.parseCriticVerdict(JSON.stringify(value));

function assertParseError(out, label) {
  assert.equal(out.ok, false, label);
  assert.equal(out.verdict, 'parse_error', label);
  assert.ok(out.reason?.trim(), label);
  assert.equal(out.summary, '', label);
  assert.deepEqual(out.defects, [], label);
}

await test('评审原始字段不可隐式转型，缺了又猜不出意思的字段一律拒绝', () => {
  assertParseError(parse(malformed), '错误类型组合不能验收');
  // 只有这两种空缺意思是确定的：判通过没列缺陷、判不通过没写摘要（但列了缺陷）
  const tolerated = (verdict, key, value) => (verdict === 'passed' ? key === 'defects' && value == null
    : key === 'summary' && (value == null || (typeof value === 'string' && !value.trim())));
  for (const sample of [passed, failed]) {
    for (const key of Object.keys(sample)) {
      const { [key]: omitted, ...rest } = sample;
      for (const value of [undefined, null, true, false, 42, {}, [omitted], '', ' \n\t ']) {
        const out = parse(value === undefined ? rest : { ...sample, [key]: value });
        const label = `${sample.verdict} 的 ${key} = ${JSON.stringify(value)}`;
        if (tolerated(sample.verdict, key, value)) assert.equal(out.verdict, sample.verdict, label);
        else assertParseError(out, label);
      }
    }
  }
  assertParseError(parse({ ...passed, verdict: 'maybe' }), '未知枚举');
  assertParseError(parse({ ...passed, defects: '缺少交付' }), '字符串不能当空数组');
});

await test('错误根类型、数组包装的结论和最后一份错误结论不能放行', () => {
  for (const root of [null, 1, true, 'passed', [], [passed], { nested: passed }]) {
    assertParseError(parse(root), JSON.stringify(root));
  }
  const json = JSON.stringify(passed);
  assertParseError(critic.parseCriticVerdict([json]), '输入必须是文本');
  assertParseError(critic.parseCriticVerdict('结论\n```json\n[' + json + ']\n```'), '围栏里的根数组');
  assertParseError(critic.parseCriticVerdict(`${json}\n${JSON.stringify(malformed)}`), '不回退到早先的通过');
});

await test('注入的原始对象也必须自有三个字段，数组空位不能跳过', () => {
  assert.equal(critic.validateCriticVerdict, validateCriticVerdict);
  for (const value of [null, undefined, 0, true, 'passed', [passed], Object.create(passed)]) {
    assertParseError(validateCriticVerdict(value), '无效对象');
  }
  assertParseError(validateCriticVerdict({ ...failed, defects: ['有缺陷', , '还有缺陷'] }), '稀疏数组');
  for (const value of [passed, failed]) {
    const reviewed = { ...value, status: 'reviewed', ok: true, usage: {} };
    assert.deepEqual(validateCriticVerdict(reviewed), { ok: true, ...value });
  }
});

await test('末尾的评审缺字段或被截断时不能采用前面的通过草稿', () => {
  const draft = JSON.stringify(passed);
  const invalid = JSON.stringify({ summary: '未给结论', defects: [] });
  for (const last of [invalid, '{"verdict":}', '{"verdict":"failed"']) {
    assertParseError(critic.parseCriticVerdict(`${draft}\n最终结论 ${last}`), last);
  }
  const fence = text => '```json\n' + text + '\n```';
  assertParseError(critic.parseCriticVerdict(`${fence(draft)}\n${fence(invalid)}`), '最后一个围栏');
});

await test('通过草稿后的最终 JSON 必须独立合格，不能因围栏、错误根类型或全缺字段被忽略', () => {
  const draft = JSON.stringify(passed);
  const fenced = '```json\n' + draft + '\n```';
  for (const tail of ['{}', '{"result":"failed"}', '{"nested":' + draft + '}', 'null', 'false', '"passed"', '42']) {
    for (const first of [draft, fenced]) {
      assertParseError(critic.parseCriticVerdict(`${first}\n最终结论 ${tail}`), tail);
    }
  }
  assertParseError(critic.parseCriticVerdict(`${fenced}\n${JSON.stringify(malformed)}`), '围栏之后的畸形结论');
  assertParseError(critic.parseCriticVerdict(fenced + '\n```json\n{"verdict":'), '后一个围栏未闭合');
  assert.deepEqual(critic.parseCriticVerdict(`${fenced}\n${JSON.stringify(failed)}`), { ...failed, ok: true });
});

await test('重复字段和多余的闭括号不能把矛盾或损坏的评审判为通过', () => {
  const draft = JSON.stringify(passed);
  for (const bad of [
    '{"verdict":"failed","defects":["尚未完成"],"verdict":"passed","summary":"核对过","defects":[]}',
    '{"verdict":"passed","summary":false,"summ\\u0061ry":"核对过","defects":[]}',
    draft + '}', draft + ']',
  ]) {
    assertParseError(critic.parseCriticVerdict(bad), bad);
    assertParseError(critic.parseCriticVerdict('结论\n```json\n' + bad + '\n```'), bad);
  }
  const quoted = { ...passed, summary: '已检查 "summary": {"defects": []}，核对列名' };
  assert.deepEqual(parse(quoted), { ...quoted, ok: true });
});

await test('校验覆盖所有缺陷，矛盾结论、空项和限量之后的坏值均拒绝', () => {
  assertParseError(parse({ ...passed, defects: [' '] }), '通过要求原数组为空');
  assertParseError(parse({ ...passed, defects: ['未交付'] }), '通过却列了缺陷');
  assertParseError(parse({ ...failed, defects: [] }), '未通过却没有缺陷');
  const full = Array.from({ length: critic.MAX_DEFECTS }, (_, i) => `缺陷 ${i}`);
  for (const value of [null, 1, true, {}, ['不合法'], '', '\t ']) {
    for (const prefix of [failed.defects, full]) {
      assertParseError(parse({ ...failed, defects: [...prefix, value] }), `第 ${prefix.length + 1} 项错误`);
    }
  }
});

await test('合法围栏、最后结论、空白整理、去重和长度上限仍生效', () => {
  const json = JSON.stringify({ ...passed, summary: '  核对\n  [a]、{b}  ' });
  const expected = { ...passed, summary: '核对 [a]、{b}', ok: true };
  assert.deepEqual(critic.parseCriticVerdict('说明\n```json\n' + json + '\n```'), expected);
  assert.deepEqual(critic.parseCriticVerdict(`${JSON.stringify(failed)}\n${json}`), expected);
  const markdown = { ...passed, summary: '已核对 ```txt 示例 ``` 的内容' };
  assert.deepEqual(parse(markdown), { ...markdown, ok: true });
  const result = parse({
    ...failed, summary: '总'.repeat(600),
    defects: ['  行\t 1 ', '行 1', '长'.repeat(500), ...Array.from({ length: 12 }, (_, i) => `问题 ${i}`)],
  });
  assert.equal(result.ok, true);
  assert.equal(result.verdict, 'failed');
  assert.equal(result.summary.length, 400);
  assert.equal(result.defects.length, critic.MAX_DEFECTS);
  assert.equal(result.defects[0], '行 1');
  assert.equal(result.defects[1].length, critic.MAX_DEFECT_CHARS);
});

const usage = { inputTokens: 30, outputTokens: 7 };
function modelReviewer(value, afterDraft = null) {
  return createCriticReviewer({
    routeOf: () => ({ roomId: 'room', botId: 'member' }),
    runner: {
      async __buildSession() {
        let notify;
        return { session: {
          subscribe(fn) { notify = fn; return () => { notify = null; }; },
          async prompt() {
            notify({ type: 'message_end', message: {
              role: 'assistant', usage, content: [{ type: 'text', text: JSON.stringify(value) }],
            } });
            afterDraft?.(notify);
          },
        } };
      },
    },
  });
}

async function runReview(review) {
  const dir = fs.mkdtempSync(path.join(fixture, 'tasks-'));
  const taskRuns = new TaskRunStore({ dir });
  const expert = { id: 'quality', kind: 'expert', description: '确认数值' };
  const built = createTaskRun({
    id: 'tr_critic', requestId: 'rq_critic', requesterId: 'local', at: Date.now(),
    origin: { roomId: 'room' }, owner: { departmentId: 'room', leadBotId: 'leader' },
    budget: { maxRuns: null }, goal: { requirement: '核验报表', verification: [expert] },
  });
  assert.ok(built.ok, built.text);
  const accepted = await taskRuns.acceptRequest({
    requestId: 'rq_critic', requesterId: 'local', fingerprint: 'fp_critic', at: Date.now(), build: () => built.taskRun,
  });
  assert.ok(accepted.ok, accepted.text);
  const child = await createChildTask({
    taskRuns, parentTaskRun: taskRuns.read(built.taskRun.id).taskRun, botId: 'member',
    goal: { requirement: '生成报表', verification: [
      { id: 'report', kind: 'artifact', description: '交付文件', spec: { count: 1 } }, expert,
    ] },
  });
  assert.ok(child.ok, child.text);
  const calls = [];
  const supervisor = createTaskSupervisor({
    taskRuns, criticMode: 'auto', maxSteps: 10, maxStallRounds: 3,
    execute: async () => ({ ok: true, stop: 'returned' }),
    executeMember: async () => ({ ok: true, stop: 'returned', appliedCompletion: true, artifacts: ['out/a.md'] }),
    access: { stat: async ref => ({ exists: ref === 'out/a.md' }), resolveRef: ref => ref, readText: async () => ({ ok: false }) },
    criticReview: async args => {
      const result = await review(args);
      calls.push({ verification: args.verification, result });
      return result;
    },
  });
  try {
    supervisor.notify(built.taskRun.id);
    await supervisor.idle();
  } finally {
    supervisor.dispose();
  }
  return {
    calls, saved: taskRuns.read(child.child.id).taskRun, root: taskRuns.read(built.taskRun.id).taskRun,
  };
}

async function assertReviewDeferred(review, tokens = 37) {
  const { calls, saved, root } = await runReview(review);
  assert.equal(calls.length, 1, '应到达评审并等待退避');
  const { verification, result } = calls[0];
  assert.equal(verification.verdicts.find(v => v.id === 'report')?.verdict, 'passed');
  assert.deepEqual(verification.needsReview.map(v => v.id), ['quality']);
  assert.notEqual(saved.state, 'completed', '机械验收不能代替独立评审');
  assert.deepEqual(saved.expertReviews ?? [], []);
  assert.equal(saved.criticState?.errorCount, 1);
  assert.equal(saved.criticState?.reworkCount ?? 0, 0);
  assert.equal(saved.criticState?.lastPassedKey ?? null, null);
  assert.equal(saved.criticFeedback ?? null, null);
  assert.ok(saved.retryAt > 0, '评审故障走退避重试');
  assert.equal(saved.attempts.length, 1, '不能让执行者返工');
  assert.equal(saved.criticState.usedTokens, tokens);
  assert.equal(root.budget.usedTokens, tokens);
  assert.ok(!root.blackboard?.entries?.some(e => e.kind === 'artifact' && e.taskRunId === saved.id));
  return result;
}

await test('真实评审执行器与调度器在机械通过后拦截畸形回复，记用量、零返工', async () => {
  const result = await assertReviewDeferred(modelReviewer(malformed), 74); // 原回复 + 追问各记一次
  assertParseError(result, '模型错误类型');
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'parse_error');
});

await test('评审末轮空白、仅工具、未结束或 SDK 文本类型错误，均不能使用前轮通过草稿', async () => {
  const text = JSON.stringify(passed);
  for (const final of [
    { content: [] }, { content: [{ type: 'text', text: ' ' }] },
    { content: [{ type: 'text', text: [text] }] },
    { content: [{ type: 'text', text }], stopReason: 'length' },
    { content: [{ type: 'text', text }, { type: 'toolCall' }], stopReason: 'toolUse' },
    null,
  ]) {
    const result = await assertReviewDeferred(modelReviewer(passed, emit => {
      emit({ type: 'message_start', message: { role: 'assistant' } });
      if (final) emit({ type: 'message_end', message: { role: 'assistant', ...final } });
      else emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
    }));
    assert.equal(result.status, 'error');
    assert.ok(['no_output', 'parse_error'].includes(result.code));
  }
});

/** 按顺序回答每次提问的评审会话；`asked` 里能看到实际问了什么、开了几个会话。 */
function scriptedReviewer(replies, asked, opts = {}) {
  asked.sessions = 0;
  return createCriticReviewer({
    routeOf: () => ({ roomId: 'room', botId: 'member' }),
    runner: {
      async __buildSession() {
        asked.sessions += 1;
        let notify;
        return { session: {
          subscribe(fn) { notify = fn; return () => { notify = null; }; },
          async prompt(text) {
            asked.push(text);
            const reply = replies[asked.length - 1];
            if (reply instanceof Error) throw reply;
            notify({ type: 'message_end', message: {
              role: 'assistant', usage, ...(typeof reply === 'string' ? { content: [{ type: 'text', text: reply }] } : reply),
            } });
          },
        } };
      },
    },
    ...opts,
  });
}

await test('读不出结论时只在原会话里追问一次，读到了就照常交付', async () => {
  const asked = [];
  const { calls, saved } = await runReview(scriptedReviewer(['三项都核对过，没有问题，可以交付。', JSON.stringify(passed)], asked));
  assert.equal(asked.length, 2);
  assert.equal(asked.sessions, 1, '追问不能重新开会话');
  assert.match(asked[1], /找不到完整的 JSON 结论/, '追问要说清哪里读不出来');
  assert.ok(asked[1].length < asked[0].length / 2, '追问只要结论，不重发整份评审要求');
  assert.equal(calls.length, 1, '不能重跑整个评审');
  assert.equal(saved.state, 'completed');
  assert.equal(saved.criticState.errorCount ?? 0, 0);
  assert.equal(saved.criticState.usedTokens, 74, '两次回答的用量都要记');
});

await test('追问后仍读不出来就算评审故障，不再问第三次，也不采用矛盾的结论', async () => {
  const contradictory = JSON.stringify(passed) + '\n复查后改判不通过。';
  for (const second of ['还是没有结论', contradictory, '']) {
    const asked = [];
    const result = await assertReviewDeferred(scriptedReviewer([contradictory, second, JSON.stringify(passed)], asked), 74);
    assert.equal(asked.length, 2, second);
    assert.equal(result.status, 'error', second);
  }
});

await test('读得出来、模型报错或一个字没说，都不追问', async () => {
  const direct = [];
  assert.equal((await runReview(scriptedReviewer([JSON.stringify(passed)], direct))).saved.state, 'completed');
  assert.equal(direct.length, 1);
  for (const [first, code] of [
    [{ stopReason: 'error', errorMessage: '429 rate limited' }, 'prompt_failed'],
    [new Error('socket hang up'), 'prompt_failed'],
    ['', 'no_output'],
  ]) {
    const asked = [];
    const result = await scriptedReviewer([first, JSON.stringify(passed)], asked)({ taskRun: { id: 'tr_x', revision: 1 } });
    assert.equal(result.code, code);
    assert.equal(asked.length, 1, code);
  }
});

await test('直接注入的 reviewer 伪造 ok 和 passed 不能写通过记录', async () => {
  await assertReviewDeferred(async () => ({ status: 'reviewed', ok: true, usage, ...passed, summary: {} }));
});

await test('直接注入的 reviewer 伪造 ok 和 failed 不能扣业务返工次数', async () => {
  await assertReviewDeferred(async () => ({ status: 'reviewed', ok: true, usage, ...failed, defects: ['缺陷', false] }));
});

await test('有效的模型返工和通过可以依次落账并交付', async () => {
  const reviews = [modelReviewer(failed), modelReviewer(passed)];
  const { calls, saved } = await runReview(args => reviews.shift()(args));
  assert.deepEqual(calls.map(c => c.result.verdict), ['failed', 'passed']);
  assert.equal(saved.state, 'completed');
  assert.equal(saved.attempts.length, 2);
  assert.deepEqual(saved.expertReviews.map(r => r.verdict), ['failed', 'passed']);
  assert.equal(saved.criticState.usedTokens, 74);
});

await test('围栏前后正文含引号括号、条目编号或 Markdown 链接时仍可提取有效评审结论', () => {
  const json = JSON.stringify({ ...passed, summary: '已检查 [a](b) 链接' });
  const fenced = '```json\n' + json + '\n```';
  const expected = { ...passed, summary: '已检查 [a](b) 链接', ok: true };
  for (const sample of [
    '检查了字符串里的 "{" 符号没问题：\n' + fenced,
    '检查了字符串里的 "{" 符号没问题：\n' + json,
    '核对了 1) 2] 两项：\n' + fenced,
    '核对了 1) 2] 两项：\n' + json,
    fenced + '\n详见 [report.md](report.md)',
    json + '\n详见 [report.md](report.md)',
  ]) {
    assert.deepEqual(critic.parseCriticVerdict(sample), expected, sample);
  }
});
