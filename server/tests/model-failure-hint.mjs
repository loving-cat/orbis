/**
 * 模型失败文案补链路测试。
 *   node tests/model-failure-hint.mjs
 *
 * ## 守什么
 *
 * 群聊里多个 bot 各走各的模型：一个换好了、另两个还在被限流的组上，
 * 用户只看得到几条一模一样的「模型请求失败」，不知道是哪条链路。
 * 这里保证失败文案一定带上当前模型，且不会重复追加、不会空加。
 */
import assert from 'node:assert/strict';

const { modelFailure, withModelHint } = await import('../src/model-reply.js');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`✓ ${name}`); }
  catch (err) { failed++; console.log(`✗ ${name}: ${err.message}`); }
}

test('★ 失败文案带上当前模型', () => {
  const out = withModelHint('模型请求失败，接口详情已隐藏。', 'mg_1/clinepass/x');
  assert.equal(out, '模型请求失败，接口详情已隐藏。（当前模型：mg_1/clinepass/x）');
});

test('已经包含模型时不重复追加', () => {
  const text = '模型请求失败（mg_1/clinepass/x）';
  assert.equal(withModelHint(text, 'mg_1/clinepass/x'), text);
});

test('没有模型或没有文案时原样返回', () => {
  assert.equal(withModelHint('出错了', ''), '出错了');
  assert.equal(withModelHint('', 'mg/x'), '');
  assert.equal(withModelHint(null, 'mg/x'), '');
});

test('限流/鉴权/超时都有可执行的说法', () => {
  assert.match(modelFailure({ status: 429 }).error, /429/);
  assert.match(modelFailure({ status: 401 }).error, /凭据|认证/);
  assert.match(modelFailure(new Error('timeout')).error, /超时/);
});

test('没配模型、连不上接口：说清楚去哪里改，不让人去翻日志', () => {
  for (const raw of [
    'No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key.',
    'No API key found for "mg_1".', 'No model selected.', 'No models available. Use /login to log in.',
  ]) assert.match(modelFailure(new Error(raw)).error, /设置 → 模型组/, raw);
  for (const raw of [
    'Connection error.: getaddrinfo ENOTFOUND api.example.com', 'Connection error.: bad port', 'fetch failed', 'terminated',
    'Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)',
    'connect ETIMEDOUT 203.0.113.7:443', 'read ECONNRESET', 'other side closed', 'socket hang up',
  ]) assert.match(modelFailure(new Error(raw)).error, /连不上模型接口.*网络.*接口地址/, raw);
  // 接口明确给了状态码的，按状态码说
  assert.match(modelFailure({ status: 503, message: 'upstream connection error' }).error, /HTTP 503/);
});

console.log(`\n模型失败文案：${passed}/${passed + failed} 通过`);
process.exit(failed ? 1 : 0);
