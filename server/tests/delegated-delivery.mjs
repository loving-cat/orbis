/**
 * 派活交付落点（产品决定 2026-11-16）：纯逻辑测试。
 *   node tests/delegated-delivery.mjs
 *
 * ## 守什么
 *
 * 这件事做错了用户会看到**同一份结果两遍**，或者更糟：**一遍都看不到**。
 *
 *   · 搬到派活房间时把上一轮的旧答复又搬一遍 → 重复；
 *   · 把成员在忙的别的事（用户直接找它的那一轮）当成这一单的产出 → 交错人、藏错话；
 *   · 把成员那边的内容标成 internal 却没搬 → 交付物消失；
 *   · 附件复制成两份 → 存储里多一份，删的时候删不干净。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  collectDelegatedArtifacts, keepUndelivered, mirrorDelegatedResult, runIdentity,
} = await import(src('delegated-delivery.js'));

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const START = 1_700_000_000_000;
const ORDER = { dispatchId: 'dsp_1', progress: true };
const msg = (over) => ({
  id: 'm', roomId: 'dm_worker', authorType: 'bot', authorId: 'w1',
  text: '', createdAt: START + 1000, kind: '', attachments: [], meta: ORDER, ...over,
});

// ---------------------------------------------------------------- 挑什么
test('★ 只认这一单写的消息：上一单的、用户那一轮的都不搬，哪怕时间更晚、作者相同', () => {
  const shot = (id) => [{ id, name: `${id}.png` }];
  const a = collectDelegatedArtifacts({
    dispatchId: 'dsp_1',
    messages: [
      msg({ id: 'old', text: '上一单的答复', attachments: shot('old'), meta: { ...ORDER, dispatchId: 'dsp_0' } }),
      msg({ id: 'new', text: '这次的答复', attachments: shot('new') }),
      msg({ id: 'user', text: '回给用户的话', attachments: shot('user'), meta: {} }),
      msg({ id: 'compact', kind: 'compact', text: '压缩提示', meta: { tokens: 1 } }),
      msg({ id: 'bare', text: '没有 meta 的历史消息', meta: undefined }),
    ],
  });
  assert.equal(a.text, '这次的答复');
  assert.deepEqual(a.attachments.map((x) => x.id), ['new']);
  assert.equal(a.picked, 1);
});

test('★ 没有单号就一条都不认，不退回去按时间猜', () => {
  const a = collectDelegatedArtifacts({ messages: [msg({ text: '某一单' }), msg({ text: '用户那一轮', meta: {} })] });
  assert.deepEqual(a, { text: '', attachments: [], picked: 0 });
});

test('运行结果里的正文优先（它比消息更完整）', () => {
  const a = collectDelegatedArtifacts({
    dispatchId: 'dsp_1',
    messages: [msg({ text: '流式里的半截' })],
    finalText: '完整答复\n第二段',
  });
  assert.match(a.text, /完整答复/);
});

test('没有 finalText（空的、只有空白也算没有）时取最后一条有正文的', () => {
  for (const finalText of [undefined, '', ' \n ']) {
    const a = collectDelegatedArtifacts({
      dispatchId: 'dsp_1', finalText,
      messages: [msg({ id: 'a', text: '第一段' }), msg({ id: 'b', text: '最后' }), msg({ id: 'c', text: '   ' })],
    });
    assert.equal(a.text, '最后');
  }
});

test('★ 转手派出去的人说的话不当成它的答复，图照样往上交', () => {
  const a = collectDelegatedArtifacts({
    dispatchId: 'dsp_1',
    messages: [
      msg({ id: 'a', text: '它自己的结论' }),
      msg({ id: 'b', kind: 'delegated', authorId: 'w2', text: '第二手的原话', attachments: [{ id: 'att_2', name: 'b.png' }] }),
    ],
  });
  assert.equal(a.text, '它自己的结论');
  assert.deepEqual(a.attachments.map((x) => x.id), ['att_2']);
});

test('★ 附件按 id 和内容去重；同名但内容不同的两份都要留', () => {
  const f1 = { id: 'att_1', name: 'a.png', mime: 'image/png', sha256: 'one' };
  const copy = { id: 'att_9', name: 'copy-of-a.png', mime: 'image/png', sha256: 'one' };
  const f2 = { id: 'att_2', name: 'a.png', mime: 'image/png', sha256: 'two' };
  const bare = { id: 'att_3', name: 'a.png', mime: 'image/png' };
  const a = collectDelegatedArtifacts({
    dispatchId: 'dsp_1',
    messages: [
      msg({ id: 'm1', attachments: [f1] }),
      msg({ id: 'm2', attachments: [f1, copy, f2, bare] }),
    ],
  });
  assert.deepEqual(a.attachments.map((x) => x.id), ['att_1', 'att_2', 'att_3']);
});

test('这一轮是在替谁干活，看它当前那条气泡', () => {
  const live = { msg_order: ORDER, msg_answer: { dispatchId: 'dsp_1' }, msg_user: { reTurn: 't' } };
  const store = { getMessage: (_roomId, id) => (live[id] ? { id, meta: live[id] } : null) };
  assert.deepEqual(runIdentity(store, 'dm_worker', { liveMsgId: 'msg_order' }), ORDER);
  assert.deepEqual(runIdentity(store, 'dm_worker', { liveMsgId: 'msg_answer' }), { dispatchId: 'dsp_1' });
  for (const entry of [{ liveMsgId: 'msg_user' }, { liveMsgId: null }, null]) {
    assert.deepEqual(runIdentity(store, 'dm_worker', entry), {});
  }
});

// ---------------------------------------------------------------- 落盘
function fakeStore({ workerMessages = [] } = {}) {
  const rooms = new Map([['dm_worker', workerMessages.map((m) => ({ ...m }))], ['dm_caller', []]]);
  const updated = [];
  /** 每次 appendMessage 的第二个参数（用来断言 beforeStreaming） */
  const appendedOptions = [];
  return {
    rooms,
    updated,
    listMessages: (roomId) => rooms.get(roomId) ?? [],
    updateMessage: (roomId, id, patch) => {
      updated.push({ roomId, id, patch });
      const m = (rooms.get(roomId) ?? []).find((x) => x.id === id);
      if (m) Object.assign(m, patch);
      return m;
    },
    appendMessage: (partial, options = {}) => {
      // 记下第二参：直投消息必须落在"当前流式气泡之前"
      appendedOptions.push(options);
      const m = { id: 'm_mirror', createdAt: START + 5000, ...partial };
      (rooms.get(partial.roomId) ?? []).push(m);
      return m;
    },
    appendedOptions,
  };
}

test('★ 交付物搬到派活房间；成员那边标 internal', () => {
  const worker = { id: 'w1', name: '平台开发工程师', emoji: '🛠️' };
  const store = fakeStore({
    workerMessages: [
      msg({ id: 'm1', text: '我先看看窗口' }),
      msg({ id: 'm2', text: '播放成功', attachments: [{ id: 'att_9', name: 'proof.png' }] }),
    ],
  });
  const r = mirrorDelegatedResult({
    store, callerRoomId: 'dm_caller', workerRoomId: 'dm_worker',
    worker, callerId: 'b_main', dispatchId: 'dsp_1', finalText: '播放成功',
  });
  assert.equal(r.messageId, 'm_mirror');
  // ★ 直投必须带 { beforeStreaming: true }：否则它会插到正在流式的空「|」光标下面，
  //   同一条回复被劈成两段（真机见过的"镜像消息出现在气泡中间"）。
  assert.deepEqual(store.appendedOptions, [{ beforeStreaming: true }]);
  assert.equal(r.attachments, 1);
  assert.equal(r.marked, 2, '两条过程都要标 internal');

  const caller = store.rooms.get('dm_caller');
  assert.equal(caller.length, 1);
  assert.equal(caller[0].authorId, 'w1', '作者是干活的人，不是派活的人');
  assert.equal(caller[0].kind, 'delegated');
  assert.equal(caller[0].attachments[0].id, 'att_9', '★ 复用同一个 attachment id，不复制文件');
  assert.equal(caller[0].meta.from, 'b_main', '看得出来是谁派的');

  // 成员那边还在（可查），只是标了 internal
  const workerRoom = store.rooms.get('dm_worker');
  assert.equal(workerRoom.length, 2);
  assert.ok(workerRoom.every((m) => m.meta.internal === true));
  assert.equal(caller[0].meta.progress, undefined, '用户自己发起的轮次里派的活：结果是给用户看的');
});

test('★ 只藏这一单的进度：回答用户的那条、用户那一轮的话都留着', () => {
  const store = fakeStore({
    workerMessages: [
      msg({ id: 'progress', text: '先看看' }),
      msg({ id: 'answer', text: '改好了', attachments: [{ id: 'att_1' }], meta: { dispatchId: 'dsp_1' } }),
      msg({ id: 'user', text: '回给用户的话', meta: {} }),
    ],
  });
  const r = mirrorDelegatedResult({
    store, callerRoomId: 'dm_caller', workerRoomId: 'dm_worker',
    worker: { id: 'w1' }, callerId: 'b_main', dispatchId: 'dsp_1',
  });
  assert.deepEqual(store.updated.map((u) => u.id), ['progress']);
  assert.equal(r.text, '改好了', '派活人照样拿到结果');
  assert.equal(r.attachments, 1);
});

test('派活人自己也在替别人干活：结果带上它那一单的身份', () => {
  const store = fakeStore({ workerMessages: [msg({ id: 'm1', text: '第二手的结果' })] });
  mirrorDelegatedResult({
    store, callerRoomId: 'dm_caller', workerRoomId: 'dm_worker', worker: { id: 'w1' },
    callerId: 'b_mid', dispatchId: 'dsp_1', identity: { progress: true, dispatchId: 'dsp_0' },
  });
  const [posted] = store.rooms.get('dm_caller');
  assert.equal(posted.meta.dispatchId, 'dsp_0');
  assert.equal(posted.meta.progress, true);
});

test('派活没跑成：已经发出来的图不再折叠，没带图的进度照旧', () => {
  const store = fakeStore({
    workerMessages: [
      msg({ id: 'shot', attachments: [{ id: 'att_1' }] }),
      msg({ id: 'plain', text: '跑到一半' }),
      msg({ id: 'other', attachments: [{ id: 'att_2' }], meta: { ...ORDER, dispatchId: 'dsp_0' } }),
    ],
  });
  keepUndelivered({ store, workerRoomId: 'dm_worker', dispatchId: 'dsp_1' });
  assert.deepEqual(store.updated.map((u) => [u.id, u.patch.meta.progress]), [['shot', false]]);
});

test('没有内容就不产生空消息（避免聊天里冒出空气泡）', () => {
  const store = fakeStore({ workerMessages: [] });
  const r = mirrorDelegatedResult({
    store, callerRoomId: 'dm_caller', workerRoomId: 'dm_worker',
    worker: { id: 'w1', name: 'x' }, callerId: 'b_main', dispatchId: 'dsp_1',
  });
  assert.equal(r.messageId, null);
  assert.equal(store.rooms.get('dm_caller').length, 0);
});

test('缺参数不炸（调用方写错时静默不动，不要让派活失败）', () => {
  assert.equal(mirrorDelegatedResult({}).messageId, null);
  assert.equal(mirrorDelegatedResult({ store: fakeStore() }).messageId, null);
});

test('★ 已经标过 internal 的不重复标（重复调用幂等）', () => {
  const store = fakeStore({ workerMessages: [msg({ id: 'm1', text: 'a', meta: { ...ORDER, internal: true } })] });
  const r = mirrorDelegatedResult({
    store, callerRoomId: 'dm_caller', workerRoomId: 'dm_worker',
    worker: { id: 'w1' }, callerId: 'b_main', dispatchId: 'dsp_1', finalText: 'a',
  });
  assert.equal(r.marked, 0);
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
