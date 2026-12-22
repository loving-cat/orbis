/**
 * 评审回复的读取：写法不同但意思清楚的要读出来，前后矛盾的必须继续拒绝。
 *
 * 25 种写法来自真实模型的回复习惯。2.1.5 会把其中 11 种当成「读不懂」，
 * 整个评审重跑，三次之后任务就停住等人。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { parseCriticVerdict } = await import('../src/tasks/task-critic.js');

const PASSED = '{"verdict":"passed","summary":"核对了 out/a.md","defects":[]}';
const FAILED = '{"verdict":"failed","summary":"缺第2节","defects":["out/a.md 第 2 节缺失"]}';
const fence = (body, lang = 'json') => '```' + lang + '\n' + body + '\n```';

/** 名字 → [原文, 应读出的结论, 应读出的缺陷（不写 = 空）] */
const SAMPLES = {
  只有对象: [PASSED, 'passed'],
  代码块: [fence(PASSED), 'passed'],
  代码块后有说明: [fence(PASSED) + '\n以上为评审结论。', 'passed'],
  前面有说明: ['我已逐一核对产物。\n' + PASSED, 'passed'],
  后面有说明: [PASSED + '\n如需调整请告知。', 'passed'],
  代码块后有计数: [fence(PASSED) + '\n共核验项数：3', 'passed'],
  对象后有计数: [PASSED + '\n共核验项数：3', 'passed'],
  代码块后有带引号的文件名: [fence(PASSED) + '\n已核对 "out/a.md"', 'passed'],
  代码块后有链接: [fence(PASSED) + '\n详见 [report.md](report.md)', 'passed'],
  前面有下标: ['核对了 a[0] 与 b[1]：\n' + PASSED, 'passed'],
  后面有下标: [PASSED + '\n参考 defects[0]', 'passed'],
  结论首字母大写: ['{"verdict":"Passed","summary":"ok","defects":[]}', 'passed'],
  不通过但没写摘要: ['{"verdict":"failed","summary":"","defects":["第 2 节缺失"]}', 'failed', ['第 2 节缺失']],
  不通过: [FAILED, 'failed', ['out/a.md 第 2 节缺失']],
  缺陷写成对象: ['{"verdict":"failed","summary":"s","defects":[{"file":"out/a.md","issue":"第 2 节缺失"}]}',
    'failed', ['file: out/a.md；issue: 第 2 节缺失']],
  前面有不成形的花括号: ['先看了文件 {path: out/a.md}，然后：\n' + PASSED, 'passed'],
  先草稿后改判: [fence(FAILED) + '\n复查后改判：\n' + fence(PASSED), 'passed'],
  代码块没写语言: [fence(PASSED, ''), 'passed'],
  代码块有缩进: ['  ```json\n  ' + PASSED + '\n  ```', 'passed'],
  后面有中文括号: [PASSED + '\n（以上）', 'passed'],
  后面有表情: [PASSED + '\n✅', 'passed'],
  后面重复说通过: ['结论如下：\n' + PASSED + '\n是否通过: true', 'passed'],
  前面有单个花括号: ['“{”这个符号没问题\n' + PASSED, 'passed'],
  通过时缺陷写空值: ['{"verdict":"passed","summary":"ok","defects":null}', 'passed'],
  通过时没写缺陷: ['{"verdict":"passed","summary":"ok"}', 'passed'],
};

await test('25 种常见写法全部读对', () => {
  assert.equal(Object.keys(SAMPLES).length, 25);
  const wrong = [];
  for (const [name, [text, verdict, defects = []]] of Object.entries(SAMPLES)) {
    const out = parseCriticVerdict(text);
    if (out.ok && out.verdict === verdict && out.summary.trim()
      && JSON.stringify(out.defects) === JSON.stringify(defects)) continue;
    wrong.push(`${name}：${JSON.stringify(out)}`);
  }
  assert.deepEqual(wrong, []);
});

await test('中文结论和常见缩写也认得，没写摘要时用第一条缺陷顶上', () => {
  for (const word of ['通过', 'pass', ' PASSED ']) {
    assert.equal(parseCriticVerdict(JSON.stringify({ verdict: word, summary: 'ok', defects: [] })).verdict, 'passed', word);
  }
  for (const word of ['不通过', '未通过', 'fail', 'Failed']) {
    const out = parseCriticVerdict(JSON.stringify({ verdict: word, defects: ['第 3 行应为 10'] }));
    assert.equal(out.verdict, 'failed', word);
    assert.equal(out.summary, '第 3 行应为 10', word);
  }
  const numbered = parseCriticVerdict('{"verdict":"failed","summary":"s","defects":[{"file":"a.md","line":3,"note":null,"issue":" 数值错 "}]}');
  assert.deepEqual(numbered.defects, ['file: a.md；line: 3；issue: 数值错']);
});

await test('前后矛盾的结论不能算通过，也不能算明确的不通过', () => {
  for (const text of [
    PASSED + '\n复查后发现问题，改判不通过。',
    PASSED + '\n是否通过: false',
    PASSED + '\n最终结论：未通过',
    fence(PASSED) + '\nThe final verdict is failed.',
    PASSED + '\nfailed',
    '评审结论：不通过\n' + PASSED,
    '评审结论：**不通过**\n' + fence(PASSED),
    FAILED + '\n复查后改判为通过',
    FAILED + '\n是否通过: true',
    FAILED + '\n最终结论：通过',
    FAILED + '\npassed',
    FAILED + '\n通过。',
    '结论：通过\n' + FAILED,
    '{"verdict":"passed","summary":"看起来行","defects":["还是有问题"]}',
    '{"verdict":"failed","summary":"有问题","defects":[]}',
  ]) {
    const out = parseCriticVerdict(text);
    assert.equal(out.ok, false, text);
    assert.equal(out.verdict, 'parse_error', text);
    assert.ok(out.reason, text);
  }
});

await test('JSON 通过但最终裁决明确否决时需要重新核对', () => {
  for (const text of [
    '最终结论：验收失败。', '最终结论：未达标', '最终审核结果：拒绝通过',
    '验收失败，不能交付。', '未达标。', '评审结果：不予通过', '最终结论：否决。',
    '最终判定：**不达标**', '最终结论：审核失败。', '最终结论：拒绝验收。',
  ]) {
    assert.equal(parseCriticVerdict(PASSED + '\n' + text).verdict, 'parse_error', text);
    assert.equal(parseCriticVerdict(fence(PASSED) + '\n' + text).verdict, 'parse_error', text);
    assert.equal(parseCriticVerdict(FAILED + '\n' + text).verdict, 'failed', text);
  }
  assert.equal(parseCriticVerdict('最终结论：验收失败。\n' + PASSED).verdict, 'parse_error');
  assert.equal(parseCriticVerdict('{"verdict":"passed","summary":"最终结论：未达标","defects":[]}').verdict, 'parse_error');
});

await test('正常的补充说明不会被当成矛盾', () => {
  for (const text of [
    PASSED + '\n测试结果：12 passed, 0 failed',
    PASSED + '\n统计：验收失败 0 项，未达标 0 项。',
    PASSED + '\n已覆盖验收失败和未达标的处理。',
    PASSED + '\n原先未达标的 2 项现已修复。',
    PASSED + '\n如验收失败，请及时通知。',
    PASSED + '\n结论是 3 项全部满足。',
    PASSED + '\n- [x] 数值\n- [x] 口径',
    '草稿判定不通过，补全后重新核对：\n' + PASSED,
    PASSED + '\n以上是判定是否达标的依据。',
  ]) assert.equal(parseCriticVerdict(text).verdict, 'passed', text);
  for (const text of [
    FAILED + '\n修完以上问题后才能通过评审。',
    FAILED + '\n共 1 处，未通过。',
    FAILED + '\n修完后再 pass 一次。',
  ]) assert.equal(parseCriticVerdict(text).verdict, 'failed', text);
});

await test('没写完或写坏的结构不能退回去用前面的草稿', () => {
  for (const text of [
    PASSED + '\n```json\n', PASSED + '\n```json\n{"verdict":', PASSED + '\n[', PASSED + '\n["passed"]', PASSED + '\n42',
    '{"review":' + PASSED, '[' + PASSED, '[' + FAILED + ',' + PASSED,
    PASSED + '\n（见 {path}）', '{"verdict":"passed","summary":"没写完',
  ]) assert.equal(parseCriticVerdict(text).ok, false, text);
});
