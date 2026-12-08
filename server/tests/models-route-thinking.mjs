/**
 * 模型菜单接口（`/api/models`）的思考档位回填。
 *   node tests/models-route-thinking.mjs
 *
 * ## 守什么
 *
 * 前台靠 `thinkingLevels` 决定要不要展示思考档位胶囊。模型注册到 pi runtime 之后
 * 拿不到**模型组里那份** `thinkingLevelMap`，所以路由要回去查模型组原始配置，
 * 用 `availableThinkingLevels()` 现算。
 *
 * 这条链路曾经因为 `availableThinkingLevels` 忘了 import 而整条断掉：
 * 命中「模型组里配过的」条目时抛 ReferenceError，整张模型菜单 500 ——
 * 而没人点过菜单，所以一直没人发现。这个测试就是那个「有人点了」的时刻。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-modelsroute-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_TASK_INTAKE: '0',
});
for (const d of [process.env.ORBIS_HOME, process.env.ORBIS_WORKSPACE, process.env.PI_CODING_AGENT_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}
globalThis.fetch = () => {
  throw new Error('测试期间不允许联网');
};

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { createGrantGate } = await import(src('grant-gate.js'));
const { createHttpServer } = await import(src('http.js'));
const { Pairing } = await import(src('pairing.js'));
const { THINKING_LEVELS } = await import(src('model-thinking.js'));

// 模型组里配过的条目：只有 low / high 两档（外加 off 永远可选）。
const groupThinking = {
  id: 'mapped',
  reasoning: true,
  thinkingFormat: 'deepseek',
  thinkingLevelMap: { low: 'low', high: 'high' },
};
// pi 级模型（models.json）：不带模型组声明，路由原样透传 runner 算好的档位。
const bareLevels = ['off', 'low', 'medium'];

// 路由在装配时就抓住了 modelGroups / availableModels 的**引用**，
// 所以这两个都要可变容器：测试里换内容不换对象，才能真的走到新数据。
const availableModels = [
  { provider: 'grp', id: 'mapped', reasoning: false, thinkingLevels: [] },
  { provider: 'grp', id: 'bare', reasoning: true, thinkingLevels: bareLevels },
];
const groupModels = [groupThinking];

const runner = {
  modelLabel: () => 'test', initNote: '', contextUsage: () => ({}),
  sessions: new Map(), isBusy: () => false, stats: null, health: null, model: 'test',
  escalate: async () => {}, abortManagedTask: () => {},
  availableModels,
  modelGroups: {
    list: () => [{ id: 'grp', name: '测试组', models: groupModels }],
    listPublic: () => [{ id: 'grp', name: '测试组', models: groupModels.map((m) => ({ id: m.id })) }],
  },
  grantGate: createGrantGate({
    store,
    currentPolicyRevision: () => store.policyVersion(),
    currentGeneration: () => 'gen-test',
  }),
};
const server = createHttpServer({ runner, pairing: new Pairing() });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const { token: TOKEN } = store.addDevice('测试机');

function req(method, pathname) {
  return new Promise((resolve, reject) => {
    const headers = { authorization: 'Bearer ' + TOKEN, 'x-orbis-client': 'test' };
    const r = http.request({ host: '127.0.0.1', port: PORT, path: pathname, method, headers }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(t); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json: j, text: t });
      });
    });
    r.on('error', reject);
    r.end();
  });
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const modelOf = (json, id) => (json.models ?? []).find((m) => m.id === id) ?? null;

await test('★ 命中模型组条目时不许 500（以前漏导 availableThinkingLevels 就整张菜单挂）', async () => {
  const r = await req('GET', '/api/models');
  assert.equal(r.status, 200, `模型菜单必须能打开，实际 ${r.status}：${r.text.slice(0, 200)}`);
  assert.ok(Array.isArray(r.json.models), 'models 必须是数组');
  assert.equal(r.json.total, 2);
});

await test('模型组里配过的条目：按组里的 thinkingLevelMap 现算档位', async () => {
  const r = await req('GET', '/api/models');
  const m = modelOf(r.json, 'mapped');
  assert.ok(m, '模型组里配过的条目要出现在菜单里');
  assert.deepEqual(m.thinkingLevels, ['off', 'low', 'high'], 'off 永远可选；没映射的档位（xhigh/max）不给选');
  assert.equal(m.reasoning, true, '以模型组声明为准');
  assert.equal(m.thinkingFormat, 'deepseek');
});

await test('pi 级模型：原样透传 runner 算好的档位，不被模型组覆盖', async () => {
  const r = await req('GET', '/api/models');
  const m = modelOf(r.json, 'bare');
  assert.ok(m);
  assert.deepEqual(m.thinkingLevels, bareLevels);
});

await test('全档位映射时七档都在（回归：off 不能被当成不支持）', async () => {
  const full = { id: 'full', reasoning: true, thinkingFormat: 'qwen', thinkingLevelMap: {} };
  for (const level of THINKING_LEVELS) full.thinkingLevelMap[level] = level;
  const savedGroups = groupModels.slice();
  const savedModels = availableModels.slice();
  try {
    groupModels.length = 0;
    groupModels.push(full);
    availableModels.length = 0;
    availableModels.push({ provider: 'grp', id: 'full', reasoning: false, thinkingLevels: [] });
    const r = await req('GET', '/api/models');
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(modelOf(r.json, 'full').thinkingLevels, [...THINKING_LEVELS]);
  } finally {
    groupModels.length = 0;
    groupModels.push(...savedGroups);
    availableModels.length = 0;
    availableModels.push(...savedModels);
  }
});

server.close();
clearTimeout(store.saveTimer);

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(fixture, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
