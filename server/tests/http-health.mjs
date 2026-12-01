/**
 * /health 的本机身份：只有本机信任模式才暴露 dataDir / pid。
 *   node tests/http-health.mjs
 *
 * 客户端靠这两项拒绝复用「另一个数据目录的野实例」；公网服务器模式
 * 绝不能泄露本机路径和 PID。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-health-'));
const ws = path.join(fixture, 'workspace');
fs.mkdirSync(ws, { recursive: true });
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: ws,
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
  ORBIS_TASK_INTAKE: '0',
});
globalThis.fetch = () => { throw new Error('测试期间不允许联网'); };

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { createHttpServer } = await import(src('http.js'));
const { config } = await import(src('config.js'));
const { Pairing } = await import(src('pairing.js'));

const runner = {
  modelLabel: () => 'test-model',
  initNote: '',
  contextUsage: () => ({}),
  sessions: new Map(),
  isBusy: () => false,
  stats: null,
  health: null,
  model: 'test',
  escalate: async () => {},
  abortManagedTask: () => {},
};

const server = createHttpServer({ runner, pairing: new Pairing() });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;

function health() {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: PORT,
      path: '/health',
      method: 'GET',
      headers: { host: '127.0.0.1:' + PORT },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = {};
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end();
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

await test('★ 本机信任模式：返回 dataDir 与 pid（客户端据此识别野实例）', async () => {
  config.trustLocal = true;
  const res = await health();
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.auth, 'local');
  assert.equal(res.json.dataDir, config.dataDir);
  assert.equal(res.json.pid, process.pid);
});

await test('★ 服务器模式（trustLocal=false）：绝不泄露 dataDir / pid', async () => {
  config.trustLocal = false;
  try {
    const res = await health();
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal('dataDir' in res.json, false, '公网模式不能暴露本机数据目录');
    assert.equal('pid' in res.json, false, '公网模式不能暴露 PID');
  } finally {
    config.trustLocal = true;
  }
});

await test('★ 非回环来源（局域网机器）只能拿到身份，绝不暴露 dataDir / pid', async () => {
  config.trustLocal = true;
  let body = '';
  const req = {
    method: 'GET',
    url: '/health',
    headers: { host: '127.0.0.1:' + PORT },
    socket: { remoteAddress: '192.168.1.50' },
  };
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead() {},
    end(payload) { body = String(payload ?? ''); },
  };
  await server.handler(req, res);
  const json = JSON.parse(body);
  assert.equal(json.ok, true);
  assert.equal('dataDir' in json, false, '局域网来源不能拿到本机数据目录');
  assert.equal('pid' in json, false, '局域网来源不能拿到进程号');
  // ★ 诊断摘要也一并不给（Finding #22）：以前只藏了 dataDir/pid，
  //   stats 与模型名对整个局域网可见 —— 邻居能读出「几条消息、几个 bot、用哪个模型」。
  assert.equal('stats' in json, false, '局域网来源不能拿到房间/消息统计');
  assert.equal('model' in json, false, '局域网来源不能拿到模型名');
  assert.equal('note' in json, false, '局域网来源不能拿到初始化备注');
  // 但仍要能当心跳用：这些引导字段必须留着
  for (const key of ['ok', 'serverName', 'version', 'auth', 'tls', 'needsMigration']) {
    assert.equal(key in json, true, `心跳字段 ${key} 不能丢`);
  }

  // 对照组：同一个服务端、回环来源 → 仍然给出（客户端要用它拒绝野实例）
  let loopBody = '';
  const loopRes = {
    headersSent: false,
    writableEnded: false,
    writeHead() {},
    end(payload) { loopBody = String(payload ?? ''); },
  };
  await server.handler({ ...req, socket: { remoteAddress: '::1' } }, loopRes);
  const loopJson = JSON.parse(loopBody);
  assert.equal(loopJson.dataDir, config.dataDir);
  assert.equal(loopJson.pid, process.pid);
  // 回环来源照旧拿全量诊断：本机桌面端的体验一点不变
  assert.equal('stats' in loopJson, true, '回环来源要有 stats');
  assert.equal('model' in loopJson, true, '回环来源要有 model');
  assert.equal('note' in loopJson, true, '回环来源要有 note');
});

await new Promise((r) => server.close(r));

for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`http-health：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
