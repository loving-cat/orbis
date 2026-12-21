/**
 * 模型探测（model-probe.js）单测：
 *   node tests/model-probe.mjs
 *
 * 覆盖：
 *   1. pickProbeModel：显式 > 偏好精确/子串 > 跳过非聊天模型 > 兜底；
 *   2. anthropic-messages：走 x-api-key + anthropic-version、打 /v1/models 与 /v1/messages、不发 Bearer；
 *   3. openai-responses：/models 404 时回退 /responses；
 *   4. 缺 /v1 自动探测：/models 404 后重试 /v1/models 成功并返回 suggestedBaseUrl；
 *   5. verifyKey=true：拦住 /models 假通（401）、挑聊天模型验通、400 时给提示不误杀；
 *   6. SSRF 守卫：内网地址仍被 publicFetch 拦住。
 */
import assert from 'node:assert/strict';

import { pickProbeModel, testModelGroup } from '../src/model-probe.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || err?.message || String(err) });
  }
}

// publicFetch 在调用 fetchImpl 之前会先解析目标。模拟请求使用 TEST-NET-1 文档地址，
// 避免访问真实 DNS。每条模拟请求仍须传入 fetchImpl，防止意外外连。
const jsonRes = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

await test('pickProbeModel：显式 > 偏好 > 跳过嵌入/语音/图像', () => {
  assert.equal(pickProbeModel(['a', 'b'], { model: 'explicit-x' }), 'explicit-x');
  assert.equal(
    pickProbeModel(['text-embedding-3-small', 'whisper-1', 'deepseek-chat'], { preferredModels: ['gpt-5'] }),
    'deepseek-chat',
  );
  assert.equal(
    pickProbeModel(['gpt-4o', 'deepseek-chat', 'deepseek-v4.1-flash'], { preferredModels: ['deepseek-v4'] }),
    'deepseek-v4.1-flash',
  );
  assert.equal(pickProbeModel(['text-embedding-3-small']), 'text-embedding-3-small');
});

await test('anthropic-messages：用 x-api-key + anthropic-version，不发 Bearer', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers ?? {}, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith('/v1/models')) return jsonRes(200, { data: [{ id: 'claude-sonnet-4-5' }] });
    if (String(url).endsWith('/v1/messages')) return jsonRes(200, { id: 'msg_1' });
    return jsonRes(404, {});
  };
  const r = await testModelGroup({
    baseUrl: 'https://192.0.2.10',
    apiKey: 'sk-ant-test',
    api: 'anthropic-messages',
    verifyKey: true,
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.keyVerified, true);
  assert.equal(r.verifiedModel, 'claude-sonnet-4-5');
  assert.equal(seen[0].url, 'https://192.0.2.10/v1/models');
  assert.equal(seen[1].url, 'https://192.0.2.10/v1/messages');
  for (const req of seen) {
    assert.equal(req.headers['x-api-key'], 'sk-ant-test');
    assert.equal(req.headers['anthropic-version'], '2023-06-01');
    assert.equal(req.headers.authorization, undefined);
  }
});

await test('openai-responses：/models 404 时回退 /responses', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    if (String(url).endsWith('/models')) return jsonRes(404, {});
    if (String(url).endsWith('/responses')) return jsonRes(200, { id: 'resp_1' });
    return jsonRes(404, {});
  };
  const r = await testModelGroup({
    baseUrl: 'https://192.0.2.10/v1',
    apiKey: 'sk-test',
    api: 'openai-responses',
    model: 'gpt-6-luna',
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.keyVerified, true);
  assert.equal(urls.includes('https://192.0.2.10/v1/responses'), true);
});

await test('缺 /v1 自动探测：返回 suggestedBaseUrl', async () => {
  const fetchImpl = async (url) => {
    if (String(url) === 'https://192.0.2.12/models') return jsonRes(404, {});
    if (String(url) === 'https://192.0.2.12/v1/models') return jsonRes(200, { data: [{ id: 'gpt-4o' }] });
    return jsonRes(404, {});
  };
  const r = await testModelGroup({
    baseUrl: 'https://192.0.2.12',
    apiKey: 'sk-test',
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.suggestedBaseUrl, 'https://192.0.2.12/v1');
  assert.deepEqual(r.models, ['gpt-4o']);
});

await test('verifyKey=true：拦住 /models 假通（chat 401）', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/models')) return jsonRes(200, { data: [{ id: 'gpt-4o' }] });
    if (String(url).endsWith('/chat/completions')) return jsonRes(401, { error: 'bad key' });
    return jsonRes(404, {});
  };
  const r = await testModelGroup({
    baseUrl: 'https://192.0.2.11/v1',
    apiKey: 'sk-wrong',
    verifyKey: true,
    fetchImpl,
  });
  assert.equal(r.ok, false);
  assert.equal(r.keyVerified, false);
  assert.equal(r.status, 401);
  assert.match(r.error, /Key 无效/);
});

await test('verifyKey=true：跳过嵌入模型验通聊天模型', async () => {
  let verifiedModel = '';
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/models')) {
      return jsonRes(200, { data: [{ id: 'text-embedding-3-small' }, { id: 'deepseek-chat' }] });
    }
    if (String(url).endsWith('/chat/completions')) {
      verifiedModel = JSON.parse(init.body).model;
      return jsonRes(200, { id: 'c1' });
    }
    return jsonRes(404, {});
  };
  const r = await testModelGroup({
    baseUrl: 'https://192.0.2.10/v1',
    apiKey: 'sk-ok',
    verifyKey: true,
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.keyVerified, true);
  assert.equal(verifiedModel, 'deepseek-chat');
  assert.equal(r.verifiedModel, 'deepseek-chat');
});

await test('verifyKey=true：非鉴权 HTTP 400 不误杀，仅返回提示', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/models')) return jsonRes(200, { data: [{ id: 'custom-x' }] });
    if (String(url).endsWith('/chat/completions')) return jsonRes(400, { error: 'unsupported param' });
    return jsonRes(404, {});
  };
  const r = await testModelGroup({
    baseUrl: 'https://192.0.2.13/v1',
    apiKey: 'sk-ok',
    verifyKey: true,
    fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.keyVerified, false);
  assert.match(r.note, /HTTP 400/);
});

await test('SSRF 守卫：元数据内网地址被拒绝访问', async () => {
  const r = await testModelGroup({
    baseUrl: 'http://169.254.169.254/latest/meta-data',
    apiKey: 'sk-x',
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /拒绝访问/);
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
