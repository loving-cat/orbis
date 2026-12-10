/**
 * WS 流式增量：远程客户端按可见性过滤 + 250ms 合并 + 跨帧压缩（v2.1.4 手机端省流）。
 *   node tests/ws-stream-throttle.mjs
 *
 * 真起 http + attachWs，用三种客户端对比：
 *   · local    —— 回环、不协商压缩：代表本机桌面端，必须**一帧不少**（行为完全不变）；
 *   · remoteFg —— 带 x-pi-relay（算远程）、presence 前台看着本房间：收合并后的帧，msg.done 一条不少；
 *   · remoteBg —— 远程、presence 后台：0 条 msg.delta / msg.steps，但 msg.new / msg.done / typing 照收。
 *
 * 最后一项是验收数字：8230 字的全文增量，远程前台在 deflate 下实际收到的**线上字节**
 * 必须 <= 未压缩未合并时的 5%。
 */
import path from 'node:path';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

process.env.ORBIS_HOME = path.join(process.cwd(), 'data', '_unit_test_ws_throttle');
const fs = await import('node:fs');
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true });

const { createHttpServer } = await import('../src/http.js');
import { installLocalToken } from './_local-token.mjs';
const { attachWs } = await import('../src/ws.js');
const { Pairing } = await import('../src/pairing.js');
const { store } = await import('../src/store.js');
const { createBus } = await import('../src/bus.js');

const LOCAL_TOKEN = installLocalToken();
const bus = createBus();
const runner = { availableModels: [], modelLabel: () => null, initNote: null, send: async () => ({}), bus };
const server = createHttpServer({ runner, pairing: new Pairing() });
const wss = attachWs(server, { runner });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || String(err) });
  }
}

/** 打开一条 WS；relay=true 时带 x-pi-relay（服务端据此判「远程」）。 */
function openWs({ token, relay = false, perMessageDeflate = false } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`, {
      headers: relay ? { 'x-pi-relay': '1' } : {},
      perMessageDeflate,
    });
    ws.once('upgrade', ({ headers }) => {
      ws.extensionHeader = headers['sec-websocket-extensions'];
    });
    ws.events = [];
    ws.wireBytes = 0;
    ws.on('message', (raw) => {
      try {
        ws.events.push(JSON.parse(raw.toString()));
      } catch {}
    });
    ws.on('open', () => {
      // 计线上字节（deflate 之后真正走网卡的量）
      ws._socket?.on?.('data', (buf) => { ws.wireBytes += buf.length; });
      resolve(ws);
    });
    ws.on('error', reject);
    setTimeout(() => reject(new Error('ws 连接超时')), 4000);
  });
}

const waitFor = async (ws, pred, ms = 4000) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const hit = ws.events.find(pred);
    if (hit) return hit;
    await sleep(20);
  }
  return null;
};

const room = store.createGroup({ name: '节流测试组' });
const roomId = room.id;
const bot = store.createBot({ name: '节流Bot', persona: '测试' });
const phone = store.addDevice('远程手机');

// ---------------------------------------------------------------------------
await test('① 回环客户端（本机桌面端）一帧不少，且不合并', async () => {
  const ws = await openWs({ token: LOCAL_TOKEN });
  await waitFor(ws, (e) => e.t === 'hello');
  ws.events.length = 0;
  for (let i = 0; i < 12; i++) {
    bus.emit('event', { t: 'msg.delta', roomId, msgId: 'm-local', text: `第${i}段` });
    await sleep(5);
  }
  await sleep(300);
  const deltas = ws.events.filter((e) => e.t === 'msg.delta');
  assert.equal(deltas.length, 12, '本机回环必须逐帧收（合并只对远程生效）');
  ws.close();
});

await test('② 远程前台本房间：delta 被合并，最后一帧是全文，msg.done 一条不少', async () => {
  const ws = await openWs({ token: phone.token, relay: true, perMessageDeflate: { threshold: 0 } });
  await waitFor(ws, (e) => e.t === 'hello');
  ws.send(JSON.stringify({ t: 'presence', visible: true, roomId }));
  await sleep(80);
  ws.events.length = 0;

  for (let i = 1; i <= 30; i++) {
    bus.emit('event', { t: 'msg.delta', roomId, msgId: 'm-fg', text: '看'.repeat(i * 10) });
    await sleep(10);
  }
  bus.emit('event', { t: 'msg.new', roomId, msg: { id: 'm-fg', text: '' } });
  bus.emit('event', { t: 'msg.done', roomId, msgId: 'm-fg', msg: { id: 'm-fg', text: '看'.repeat(300) } });
  bus.emit('event', { t: 'typing', roomId, botId: bot.id, typing: false });
  await sleep(500);

  const deltas = ws.events.filter((e) => e.t === 'msg.delta');
  assert.ok(deltas.length > 0, '前台本房间必须收到 delta');
  assert.ok(deltas.length < 30, `30 帧要合并掉一部分（实际 ${deltas.length}）`);
  const finalText = '看'.repeat(300);
  // ★ msg.done 到达时会先丢掉同 msgId 的待发帧（防止迟到 delta 把完成翻回 streaming），
  //   所以这里不要求"最后一个 delta 就是全文"，只要求不丢字：delta 收的是全文前缀，
  //   最终全文由 msg.done 的 msg.text 补齐。
  assert.ok(finalText.startsWith(deltas[deltas.length - 1].text), 'delta 是全量文本，必须严丝合缝对得上');
  const done = ws.events.find((e) => e.t === 'msg.done');
  assert.ok(done, 'msg.done 不能少');
  assert.equal(done.msg?.text, finalText, '收口事件要带最终全文');
  assert.equal(ws.events.filter((e) => e.t === 'msg.new').length, 1);
  assert.equal(ws.events.filter((e) => e.t === 'typing').length, 1);
  ws.close();
});

await test('③ 远程后台：0 条 msg.delta/msg.steps，但状态类事件照收', async () => {
  const ws = await openWs({ token: phone.token, relay: true });
  await waitFor(ws, (e) => e.t === 'hello');
  ws.send(JSON.stringify({ t: 'presence', visible: false, roomId }));
  await sleep(80);
  ws.events.length = 0;

  for (let i = 0; i < 10; i++) {
    bus.emit('event', { t: 'msg.delta', roomId, msgId: 'm-bg', text: `后台第${i}段` });
    bus.emit('event', { t: 'msg.steps', roomId, msgId: 'm-bg', steps: [{ name: `步骤${i}` }] });
    await sleep(5);
  }
  bus.emit('event', { t: 'msg.new', roomId, msg: { id: 'm-bg', text: '' } });
  bus.emit('event', { t: 'msg.done', roomId, msgId: 'm-bg', msg: { id: 'm-bg', text: '完成' } });
  bus.emit('event', { t: 'typing', roomId, botId: bot.id, typing: true });
  await sleep(500);

  assert.equal(ws.events.filter((e) => e.t === 'msg.delta').length, 0, '后台不该收 delta');
  assert.equal(ws.events.filter((e) => e.t === 'msg.steps').length, 0, '后台不该收 steps');
  assert.equal(ws.events.filter((e) => e.t === 'msg.new').length, 1, '消息到达必须照收（否则列表不更新）');
  assert.equal(ws.events.filter((e) => e.t === 'msg.done').length, 1, '收尾必须照收');
  assert.equal(ws.events.filter((e) => e.t === 'typing').length, 1, '「正在干活」必须照收');
  ws.close();
});

await test('④ 老客户端（不报 presence）不被按可见性丢弃：帧照发，只是合并', async () => {
  const ws = await openWs({ token: phone.token, relay: true });
  await waitFor(ws, (e) => e.t === 'hello');
  ws.events.length = 0;
  for (let i = 0; i < 8; i++) {
    bus.emit('event', { t: 'msg.delta', roomId, msgId: 'm-old', text: `第${i}段` });
    await sleep(5);
  }
  await sleep(400);
  const deltas = ws.events.filter((e) => e.t === 'msg.delta');
  // 合并是无损的（delta 带全量文本），所以老客户端"照旧拿到内容"，只是帧更少；
  // 关键是**不能像后台那样一条都不给**。
  assert.ok(deltas.length >= 1, '没上报 presence 的老客户端不许断流');
  assert.equal(deltas[deltas.length - 1].text, '第7段', '最后到达的必须是最新全文');
  ws.close();
});

await test('⑤ 合成 8230 字全文增量：远程前台线上字节 <= 未压缩未合并的 5%', async () => {
  // 基线：回环 + 不压缩（每条 delta 都原样发出去）
  const base = await openWs({ token: LOCAL_TOKEN });
  const remote = await openWs({ token: phone.token, relay: true, perMessageDeflate: { threshold: 0 } });
  await waitFor(base, (e) => e.t === 'hello');
  await waitFor(remote, (e) => e.t === 'hello');
  remote.send(JSON.stringify({ t: 'presence', visible: true, roomId }));
  await sleep(100);

  const pool = '这是一段用来压测压缩率的合成正文，模型输出通常有大量重复句式与中文标点。';
  const frames = 60;
  const targetLen = 8230;
  const textAt = (i) => {
    const len = Math.round((targetLen * (i + 1)) / frames);
    return pool.repeat(Math.ceil(len / pool.length)).slice(0, len);
  };
  const frameMs = 40; // 60 帧 × 40ms = 2.4s，挤进 ~10 个合并窗口

  base.wireBytes = 0;
  remote.wireBytes = 0;
  base.events.length = 0;
  remote.events.length = 0;
  for (let i = 0; i < frames; i++) {
    bus.emit('event', { t: 'msg.delta', roomId, msgId: 'm-big', text: textAt(i) });
    await sleep(frameMs);
  }
  await sleep(600);

  const uncompressed = base.wireBytes;
  const throttled = remote.wireBytes;
  const ratio = throttled / Math.max(1, uncompressed);
  console.log(`    基线(明文逐帧) ${uncompressed} B / 远程(deflate+合并) ${throttled} B → ${(ratio * 100).toFixed(2)}%`);
  console.log(`    帧数：明文 ${base.events.filter((e) => e.t === 'msg.delta').length} / 远程 ${remote.events.filter((e) => e.t === 'msg.delta').length}`);
  assert.equal(base.events.filter((e) => e.t === 'msg.delta').length, frames, '基线必须拿到全部 60 帧');
  const lastDelta = remote.events.filter((e) => e.t === 'msg.delta').pop();
  assert.equal(lastDelta?.text, textAt(frames - 1), '合并后最后一帧仍是全文');
  assert.ok(ratio <= 0.05, `线上字节占比 ${(ratio * 100).toFixed(2)}% 必须 <= 5%`);
  base.close();
  remote.close();
});

await test('⑥ 真实形状的 msg.done / msg.updated（只有 msg.id、没有顶层 msgId）也必须清掉待发 delta', async () => {
  const ws = await openWs({ token: phone.token, relay: true });
  await waitFor(ws, (e) => e.t === 'hello');
  ws.send(JSON.stringify({ t: 'presence', visible: true, roomId }));
  await sleep(80);
  ws.events.length = 0;

  // 真实发法：stream-bubbles.js 的 `{ t:'msg.done', msg }`、store.js 的 `{ t:'msg.updated', msg }`
  // —— 都**没有**顶层 msgId。只看顶层就会 drop(undefined)，迟到的 delta 把完成翻回 streaming。
  bus.emit('event', { t: 'msg.delta', roomId, msgId: 'm-real', text: '还没收口的一帧' });
  bus.emit('event', { t: 'msg.done', roomId, msg: { id: 'm-real', roomId, status: 'done', text: '完成' } });
  await sleep(400); // 越过 250ms 合并窗口
  assert.equal(ws.events.filter((e) => e.t === 'msg.delta').length, 0,
    'msg.done 之后不许再收到该 msgId 的 delta（哪怕它只有 msg.id）');
  assert.equal(ws.events.filter((e) => e.t === 'msg.done').length, 1);

  ws.events.length = 0;
  bus.emit('event', { t: 'msg.delta', roomId, msgId: 'm-upd', text: '改之前的帧' });
  bus.emit('event', { t: 'msg.steps', roomId, msgId: 'm-upd', steps: [{ name: 'read_file' }] });
  bus.emit('event', { t: 'msg.updated', roomId, msg: { id: 'm-upd', roomId, status: 'done', text: '更新后' } });
  await sleep(400);
  assert.equal(ws.events.filter((e) => e.t === 'msg.delta').length, 0, 'msg.updated 之后同样不许有 delta');
  assert.equal(ws.events.filter((e) => e.t === 'msg.steps').length, 0, 'msg.updated 之后同样不许有 steps');
  assert.equal(ws.events.filter((e) => e.t === 'msg.updated').length, 1);
  ws.close();
});

await test('⑦ 坏 presence（非法字段）不破坏连接：仍按老客户端全收', async () => {
  const ws = await openWs({ token: phone.token, relay: true });
  await waitFor(ws, (e) => e.t === 'hello');
  ws.send(JSON.stringify({ t: 'presence', visible: 'yes', roomId: 42 }));
  await sleep(80);
  ws.events.length = 0;
  bus.emit('event', { t: 'msg.delta', roomId, msgId: 'm-bad', text: '还在吗' });
  await sleep(400); // 远程客户端要等合并窗口关闭（250ms）才会发出来
  assert.equal(ws.events.filter((e) => e.t === 'msg.delta').length, 1, '非法 presence 不生效，退回"全收"');
  ws.close();
});

for (const strict of [false, true]) {
  const mode = strict ? '客户端要求服务端逐条重置窗口' : '服务端默认复用窗口';
  await test(`直连 /ws 压缩协商（${mode}）后能收发 ping/pong`, async () => {
    const ws = await openWs({
      token: LOCAL_TOKEN,
      perMessageDeflate: strict ? { serverNoContextTakeover: true } : true,
    });
    try {
      const [extension, ...params] = (ws.extensionHeader ?? '').split(/\s*;\s*/);
      assert.equal(extension, 'permessage-deflate');
      assert.equal(params.includes('server_no_context_takeover'), strict);
      const ts = Date.now();
      ws.send(JSON.stringify({ t: 'ping', ts }));
      const pong = await waitFor(ws, (event) => event.t === 'pong');
      assert.equal(pong?.ts, ts, '应用层 pong 要带回本次 ping 的时间戳');
    } finally {
      ws.close();
    }
  });
}

// ---------------------------------------------------------------- 汇总
wss.close();
server.close();
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
console.log(`${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
process.exit(failed.length ? 1 : 0);
