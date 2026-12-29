/**
 * WS 投递策略与流式合并的回归测试（v2.1.4 手机端省流）。
 *   node tests/ws-presence.mjs
 *
 * 分两层：
 *   1. 纯判定：presence 归一 + shouldDeliver 全矩阵（本机 / 老客户端 / 前台他房 / 后台）；
 *   2. 合并器：假时钟推进，验证「帧数只取决于时长」、「msg.done 之后绝不再发同 msgId 的 delta」、
 *      presence 变化清理待发帧、断开清理。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  PRESENCE_ROOM_ID_MAX, isStreamEvent, normalizePresence, shouldDeliver,
} = await import(src('ws-presence.js'));
const { createDeltaCoalescer } = await import(src('ws-delta-coalescer.js'));

let pass = 0;
let fail = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`✓ ${name}`);
    pass++;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err?.stack || err}`);
    fail++;
  }
}

const delta = (msgId, text = 'x', roomId = 'r1') => ({ t: 'msg.delta', msgId, roomId, text });
const steps = (msgId, roomId = 'r1') => ({ t: 'msg.steps', msgId, roomId, steps: [] });

// ---------------------------------------------------------------------------
// 一、presence 归一
// ---------------------------------------------------------------------------
await test('normalizePresence：合法输入原样归一（trim + 只留两个字段）', () => {
  assert.deepEqual(normalizePresence({ visible: true, roomId: ' r1 ' }), { visible: true, roomId: 'r1' });
  assert.deepEqual(normalizePresence({ visible: false, roomId: null }), { visible: false, roomId: null });
  assert.deepEqual(normalizePresence({ visible: true }), { visible: true, roomId: null },
    '不给 roomId 等于"在前台但没看任何房间"');
});

await test('normalizePresence：非法输入一律 null（不许半截字段流进投递判断）', () => {
  for (const bad of [null, undefined, 42, 'x', [], {}, { roomId: 'r1' }, { visible: 'yes' }, { visible: 1 }]) {
    assert.equal(normalizePresence(bad), null, `应当拒收：${JSON.stringify(bad)}`);
  }
  assert.equal(normalizePresence({ visible: true, roomId: 7 }), null, 'roomId 只收字符串');
  assert.equal(normalizePresence({ visible: true, roomId: '' }), null);
  assert.equal(normalizePresence({ visible: true, roomId: '   ' }), null);
  assert.equal(normalizePresence({ visible: true, roomId: 'x'.repeat(PRESENCE_ROOM_ID_MAX + 1) }), null);
  assert.deepEqual(normalizePresence({ visible: true, roomId: 'x'.repeat(PRESENCE_ROOM_ID_MAX) }),
    { visible: true, roomId: 'x'.repeat(PRESENCE_ROOM_ID_MAX) }, '正好 128 位要收');
});

// ---------------------------------------------------------------------------
// 二、shouldDeliver 全矩阵
// ---------------------------------------------------------------------------
await test('isStreamEvent：只有 msg.delta / msg.steps 算流式增量', () => {
  for (const t of ['msg.new', 'msg.done', 'msg.error', 'msg.updated', 'typing', 'bot.updated', 'hello']) {
    assert.equal(isStreamEvent({ t }), false, `${t} 不是流式增量`);
  }
  assert.equal(isStreamEvent({ t: 'msg.delta' }), true);
  assert.equal(isStreamEvent({ t: 'msg.steps' }), true);
  assert.equal(isStreamEvent(null), false);
});

await test('shouldDeliver：非流式事件一律投递（少一条界面就永远转圈）', () => {
  for (const t of ['msg.new', 'msg.done', 'msg.error', 'typing']) {
    assert.equal(shouldDeliver({ t, roomId: 'r1' }, { remote: true, presence: { visible: false, roomId: null } }), true);
  }
});

await test('shouldDeliver：本机回环客户端永远全收（桌面端行为不变）', () => {
  assert.equal(shouldDeliver(delta('m1'), { remote: false, presence: null }), true);
  assert.equal(shouldDeliver(delta('m1'), { remote: false, presence: { visible: false, roomId: null } }), true);
});

await test('shouldDeliver：没上报 presence 的老 App / SDK 照旧全收', () => {
  assert.equal(shouldDeliver(delta('m1'), { remote: true, presence: null }), true);
  assert.equal(shouldDeliver(steps('m1'), { remote: true }), true);
});

await test('shouldDeliver：远程前台 + 正看这个房间 → 投递', () => {
  assert.equal(shouldDeliver(delta('m1', 'x', 'r1'), { remote: true, presence: { visible: true, roomId: 'r1' } }), true);
});

await test('shouldDeliver：远程后台 / 前台看别的房间 → 丢弃', () => {
  assert.equal(shouldDeliver(delta('m1', 'x', 'r1'), { remote: true, presence: { visible: false, roomId: 'r1' } }), false,
    '切到后台就不该再收流式帧（房间列表的「正在干活」靠 typing / msg.new，不受影响）');
  assert.equal(shouldDeliver(delta('m1', 'x', 'r1'), { remote: true, presence: { visible: true, roomId: 'r2' } }), false,
    '在前台但看的是别的房间');
  assert.equal(shouldDeliver(delta('m1', 'x', 'r1'), { remote: true, presence: { visible: true, roomId: null } }), false,
    '在前台但没打开任何房间');
});

// ---------------------------------------------------------------------------
// 三、合并器：假时钟
// ---------------------------------------------------------------------------
/**
 * 虚拟时钟 + 假 socket：真的按 250ms 边界触发 setInterval 回调，
 * 这样「合并窗口」的行为和线上一致，又不用真 sleep。
 */
function harness() {
  const intervals = new Set();
  let now = 0;
  let armed = 0;
  const coalescer = createDeltaCoalescer({
    intervalMs: 250,
    send: (client, payload) => { client.sent.push(JSON.parse(payload)); },
    setTimer: (fn, ms) => {
      const handle = { fn, ms, next: now + ms, unref() { return this; } };
      intervals.add(handle);
      armed++;
      return handle;
    },
    clearTimer: (handle) => { intervals.delete(handle); },
  });
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      let best = null;
      for (const h of intervals) if (h.next <= end && (!best || h.next < best.next)) best = h;
      if (!best) break;
      now = best.next;
      best.next += best.ms;
      best.fn();
    }
    now = end;
  };
  const mkClient = (name) => ({ name, readyState: 1, sent: [] });
  return { coalescer, mkClient, intervals, advance, armedTimers: () => armed, now: () => now };
}

await test('★ 服务端 hello 声明 capabilities.presence（新版 App 靠它决定发不发 presence）', () => {
  // ≤2.1.3 的老服务端没有 presence 这条命令，新版 App 盲发就是
  // `unknown command: presence` 弹窗。所以能力必须由服务端在 hello 里声明，
  // 而不是让 App 去猜版本号。
  const source = fs.readFileSync(new URL('../src/ws.js', import.meta.url), 'utf8');
  const helloStart = source.indexOf("t: 'hello'");
  assert.ok(helloStart > 0, 'ws.js 里找不到 hello 载荷');
  const helloBlock = source.slice(helloStart, source.indexOf('activeTyping:', helloStart));
  assert.match(helloBlock, /capabilities: \{ presence: true, extensions: true, spaces: true, keepMemory: true, stateSkip: true \}/, 'hello 必须声明这几项');
  assert.ok(helloBlock.includes('version:'), 'hello 仍然要带 version（老客户端只认它）');
});

await test('合并器：1646 帧合并后只发 ceil(时长/250)+1 帧以内', () => {
  const { coalescer, mkClient, advance } = harness();
  const c = mkClient('phone');
  // 80ms 一帧、共 132 秒 ≈ 1646 帧（真实：长回答 + 高频 delta）
  const total = 1646;
  const frameMs = 80;
  for (let i = 0; i < total; i++) {
    coalescer.push(c, delta('m1', `片段${i}`));
    advance(frameMs);
  }
  coalescer.flushNow();
  const elapsedMs = total * frameMs; // 131_680ms
  const budget = Math.ceil(elapsedMs / 250) + 1;
  assert.ok(c.sent.length <= budget, `发出 ${c.sent.length} 帧，超出预算 ${budget}`);
  assert.ok(c.sent.length < total / 2, `至少要省一半以上（实际 ${c.sent.length} / ${total}）`);
  assert.equal(c.sent[c.sent.length - 1].text, `片段${total - 1}`, '最后一帧必须是全文（delta 是全量文本，不丢字）');
});

await test('合并器：同 msgId 只留最新一帧 delta 与最新一帧 steps', () => {
  const { coalescer, mkClient, advance } = harness();
  const c = mkClient('phone');
  coalescer.push(c, delta('m1', '第一版'));
  coalescer.push(c, delta('m1', '第二版'));
  coalescer.push(c, steps('m1'));
  assert.equal(coalescer.size(), 2, '同 msgId 的两类各留一条');
  advance(250);
  assert.equal(c.sent.length, 2);
  assert.equal(c.sent[0].text, '第二版');
  assert.equal(c.sent[1].t, 'msg.steps');
});

await test('★ 合并器：msg.done 到达后，同 msgId 的待发 delta 必须被丢掉（不许把完成翻回 streaming）', () => {
  const { coalescer, mkClient, advance } = harness();
  const c = mkClient('phone');
  coalescer.push(c, delta('m1', '最后一帧'));
  assert.equal(coalescer.drop(c, 'm1'), true, '非流式事件到来先 drop');
  advance(250);
  assert.equal(c.sent.length, 0, 'msg.done 之后绝不能再发这一条 msgId 的 delta');
  // 之后的 delta（理论上不该有）也不再影响：客户端早已按 done 收口
  coalescer.push(c, delta('m2', '下一条'));
  advance(250);
  assert.equal(c.sent.length, 1);
  assert.equal(c.sent[0].msgId, 'm2');
});

await test('合并器：presence 变化后 resweep 清掉不再该发的帧', () => {
  const { coalescer, mkClient, advance } = harness();
  const c = mkClient('phone');
  c.remote = true;
  c.presence = { visible: true, roomId: 'r1' };
  coalescer.push(c, delta('m1', 'x', 'r1'));
  coalescer.push(c, delta('m2', 'y', 'r2'));
  assert.equal(coalescer.size(), 2);
  // 切到后台
  c.presence = { visible: false, roomId: 'r1' };
  const dropped = coalescer.resweep(c, (event) => shouldDeliver(event, c));
  assert.equal(dropped, 2);
  assert.equal(coalescer.size(), 0);
  advance(250);
  assert.equal(c.sent.length, 0, '后台期间一条流式帧都不发');
});

await test('合并器：断开连接后不再写死 socket，且帧被清空', () => {
  const { coalescer, mkClient, advance } = harness();
  const c = mkClient('phone');
  coalescer.push(c, delta('m1'));
  c.readyState = 3; // CLOSED
  advance(250);
  assert.equal(c.sent.length, 0);
  assert.equal(coalescer.size(), 0, '死连接上的待发帧要清掉');
  assert.equal(coalescer.dropClient(c), false, '已经清过的再清不报错');
});

await test('★ 合并器：一窗发完必须停表（不许每 250ms 空转），再 push 能重新起表', () => {
  const { coalescer, mkClient, intervals, advance } = harness();
  const c = mkClient('phone');
  coalescer.push(c, delta('m1', 'a'));
  coalescer.push(c, delta('m2', 'b'));
  assert.equal(intervals.size, 1, 'push 之后要挂上合并窗口');
  advance(250);
  assert.equal(c.sent.length, 2, '这一窗该发的都发了');
  assert.equal(coalescer.size(), 0, '待发帧应当清空');
  assert.equal(intervals.size, 0, '发完这一窗后必须停表 —— 否则每 250ms 空转一次');

  // 再 push：表要能重新挂上，不能因为「停过一次」就再也不发
  coalescer.push(c, delta('m3', 'c'));
  assert.equal(intervals.size, 1, '再次 push 要重新起表');
  advance(250);
  assert.equal(c.sent.length, 3);
  assert.equal(intervals.size, 0);
  coalescer.close();
});

await test('★ 合并器：drop / dropClient 清掉最后一帧时立刻停表（不必等下一拍）', () => {
  const { coalescer, mkClient, intervals, advance } = harness();
  const c = mkClient('phone');
  coalescer.push(c, delta('m1'));
  assert.equal(intervals.size, 1);
  assert.equal(coalescer.drop(c, 'm1'), true);
  assert.equal(intervals.size, 0, 'drop 把最后一帧清空后应当立刻 stop()');
  advance(250);
  assert.equal(c.sent.length, 0, '已经 drop 的帧不许再发');

  coalescer.push(c, delta('m2'));
  assert.equal(intervals.size, 1, '重新 push 要能再起表');
  assert.equal(coalescer.dropClient(c), true);
  assert.equal(intervals.size, 0, 'dropClient 清空后也应当立刻 stop()');
  advance(250);
  assert.equal(c.sent.length, 0);
});

await test('合并器：定时器 unref（不许把进程/测试吊住）', () => {
  const { coalescer, mkClient, intervals: timers } = harness();
  const c = mkClient('phone');
  coalescer.push(c, delta('m1'));
  assert.equal(timers.size, 1, 'push 之后要挂上合并窗口');
  assert.equal(typeof [...timers][0].unref, 'function');
  coalescer.close();
});

await test('合并器：单个客户端写失败不影响其它客户端', () => {
  const sent = [];
  const coalescer = createDeltaCoalescer({
    intervalMs: 250,
    send: (client, payload) => {
      if (client.bad) throw new Error('socket 坏了');
      client.sent = client.sent ?? [];
      client.sent.push(JSON.parse(payload));
    },
    setTimer: () => ({ unref() {} }),
    clearTimer: () => {},
  });
  const bad = { bad: true, readyState: 1 };
  const good = { readyState: 1, sent: [] };
  coalescer.push(bad, delta('m1'));
  coalescer.push(good, delta('m1'));
  coalescer.flushNow();
  assert.equal(good.sent.length, 1, '坏掉的连接不能拖累别人');
  coalescer.close();
  void sent;
});

console.log(`\n${pass}/${pass + fail} 通过`);
if (fail > 0) process.exitCode = 1;
