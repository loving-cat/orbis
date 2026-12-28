/**
 * 同一个会话一直聊下去：真服务端 + 真 SDK 会话 + 本机假模型。
 *   node tests/long-chat.mjs [用例名里的词]
 *
 * 假模型会数 token、数字节，超过上限就按各家接口的说法拒收。要守住的只有一条：
 * 用户看不到报错，会话也不会越聊越重；真的收不下时，下一句照样能答。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import * as lab from './fixtures/duplex-lab.mjs';

const { estimateTextTokens } = await import('../src/text-tokens.js');
const { compactWhenIdle } = await import('../src/runner/idle-compaction.js');

/** 这次请求多少 token：图片按 1,200 算，和 pi 一致。 */
function sizeOf({ messages, tools }) {
  let images = 0;
  const text = JSON.stringify(messages, (key, value) => {
    if (value?.type !== 'image_url') return value;
    images += 1;
    return undefined;
  });
  return { images, tokens: estimateTextTokens(text) + estimateTextTokens(JSON.stringify(tools ?? [])) + images * 1200 };
}

const tooLong = (limit, tokens) => `This model's maximum context length is ${limit} tokens. However, your messages resulted in ${tokens} tokens.`;
/** 让假模型按上限收：limit 是 token 数（可以按模型给），bytes 是请求体字节数。 */
function accept({ limit = Infinity, bytes = Infinity, says = tooLong }) {
  lab.setReply((call) => {
    Object.assign(call, sizeOf(call.body), { summary: !call.tools.length });
    const max = typeof limit === 'function' ? limit(call.model) : limit;
    if (call.bytes > bytes) call.refused = { status: 413, error: 'Request Entity Too Large' };
    if (call.tokens > max) call.refused = { status: 400, error: says(max, call.tokens) };
    if (call.refused) return call.refused;
    const text = call.summary ? '## Goal\n继续聊' : '好的，收到。';
    return { text, usage: { prompt_tokens: call.tokens, completion_tokens: 8, total_tokens: call.tokens + 8 } };
  });
}

/** 说一句，等它答完；返回回复和这一句引起的请求。 */
async function say(roomId, text, attachments = []) {
  const from = lab.calls.length;
  const { requestId } = await lab.send('http', roomId, text, { attachments });
  await lab.settled(requestId);
  await lab.until(() => !lab.working(roomId), '这一句收尾');
  const last = lab.messages(roomId).findLast((m) => m.authorType === 'bot');
  const calls = lab.calls.slice(from);
  return { ok: last.status === 'done', error: last.error, calls,
    refused: calls.filter((c) => c.refused).length, compacted: calls.some((c) => c.summary), sent: calls.at(-1) };
}

const long = (n, seed) => Array.from({ length: n }, (_, i) => '方案整理确认细节同事推进时间预算市场用户'[(i * 7 + seed) % 20]).join('');
/** 连着聊 n 句，每句 size 个字；每一句都得答得上。 */
async function chat(roomId, n, size) {
  const turns = [];
  for (let i = 0; i < n; i += 1) {
    const turn = await say(roomId, `第 ${i + 1} 件事：${long(size, i)}`);
    assert.ok(turn.ok, `第 ${i + 1} 句报错：${turn.error}`);
    turns.push(turn);
  }
  return turns;
}

/** 噪点图：压不小，尺寸又在 pi 的上限以内，会原样发出去。 */
function photo(side = 600) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([size, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0); head.writeUInt32BE(side, 4); head.set([8, 2], 8);
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.alloc(1), crypto.randomBytes(side * 3)])));
  return lab.upload('照片.png', Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))]), 'image/png');
}
const sees = (id, extra = {}) => lab.addModel({ id, contextWindow: 1_000_000, input: ['text', 'image'], ...extra });

await lab.start();

for (const [who, says] of [
  ['报错写明了上限', tooLong],
  ['报错没写数字', () => 'Prompt exceeds max length'],
  ['pi 不认识的说法', (limit, tokens) => `length of prompt_tokens (${tokens}) must be less than max_seq_len (${limit}).`],
]) {
  await lab.test(`窗口填得比实际大，${who}：用户看不到报错，只被拒一次`, async () => {
    const { roomId } = lab.dm('填大' + who, { model: lab.addModel({ id: 'big-' + who.length + says.length }) });
    accept({ limit: 48_000, says });
    const turns = await chat(roomId, 10, 8000);
    assert.equal(turns.reduce((sum, t) => sum + t.refused, 0), 1, '学到上限以后就不该再撞');
    assert.ok(turns.filter((t) => t.compacted).length <= 5, '压完要能再聊几句');
  });
}

await lab.test('大模型聊到很长，换成小模型：第一句就能答，重启后也能', async () => {
  const [big, small] = [lab.addModel({ id: 'big', contextWindow: 1_000_000 }), lab.addModel({ id: 'small', contextWindow: 48_000 })];
  const { roomId, bot } = lab.dm('换模型', { model: big });
  accept({ limit: (model) => (model === 'small' ? 48_000 : Infinity) });
  await chat(roomId, 5, 25_000);
  await lab.api('PATCH', `/api/bots/${bot.id}`, { model: small });
  await lab.restart();
  const turn = await say(roomId, '继续');
  assert.ok(turn.ok, turn.error);
  assert.equal(turn.sent.model, 'small');
  assert.ok(turn.sent.tokens < 30_000, `压完还有 ${turn.sent.tokens}`);
});

await lab.test('一次贴进来的内容超过上限：照样能答，下一句也正常', async () => {
  const { roomId } = lab.dm('长文', { model: lab.addModel({ id: 'paste', contextWindow: 48_000 }) });
  accept({ limit: 48_000 });
  await chat(roomId, 1, 10);
  const turn = await say(roomId, '帮我总结：' + long(90_000, 1));
  assert.ok(turn.ok, turn.error);
  assert.equal(turn.refused, 1, '压缩请求自己不能再超');
  assert.equal((await say(roomId, '在吗')).refused, 0);
});

await lab.test('窗口填对的小模型：不会每句都压，压一次也只发一个总结请求', async () => {
  const { roomId } = lab.dm('小窗口', { model: lab.addModel({ id: 'tiny', contextWindow: 41_000 }) });
  accept({ limit: 41_000 });
  const turns = await chat(roomId, 16, 2500);
  assert.equal(turns.reduce((sum, t) => sum + t.refused, 0), 0);
  const squeezed = turns.filter((t) => t.compacted);
  assert.ok(squeezed.length >= 1 && squeezed.length <= 4, `16 句压了 ${squeezed.length} 次`);
  for (const turn of squeezed) assert.equal(turn.calls.filter((c) => c.summary).length, 1);
});

await lab.test('到过压缩线以后继续短聊：占用降到一半以下，不会一直停在线上', async () => {
  const { roomId } = lab.dm('短聊', { model: lab.addModel({ id: 'plain' }) });
  accept({ limit: 128_000 });
  const turns = await chat(roomId, 9, 10_000);
  assert.ok(turns.some((t) => t.compacted), '没聊到压缩线');
  for (const turn of await chat(roomId, 3, 10)) {
    assert.equal(turn.compacted, false);
    assert.ok(turn.sent.tokens < 64_000, `还停在 ${turn.sent.tokens}`);
  }
});

await lab.test('默认窗口聊长以后，空闲时在后台压好，而且只压一次', async () => {
  const { roomId, bot } = lab.dm('空闲', { model: lab.addModel({ id: 'idle' }) });
  accept({ limit: 128_000 });
  await chat(roomId, 7, 10_000);
  assert.equal((await compactWhenIdle(lab.runner, roomId, bot.id)).compacted, true);
  assert.equal((await compactWhenIdle(lab.runner, roomId, bot.id)).started, false, '没有新消息就不该再压');
  assert.equal((await say(roomId, '在吗')).compacted, false);
});

await lab.test('每句带一张照片：只带最近的，接口上限小也不报错，旧图留着路径', async () => {
  const { roomId } = lab.dm('照片', { model: sees('photos') });
  accept({ bytes: 9_000_000 });
  let refused = 0;
  for (let i = 0; i < 14; i += 1) {
    const turn = await say(roomId, `第 ${i + 1} 张`, [photo()]);
    assert.ok(turn.ok, `第 ${i + 1} 张报错：${turn.error}`);
    assert.ok(turn.sent.images >= 1, '刚发的那张一定要带上');
    refused += turn.refused;
  }
  assert.equal(refused, 1, '撞过一次就该记住');
  const old = lab.calls.at(-1).said.find((text) => text.includes('旧图片已收起'));
  assert.match(old, /原图在工作目录：_inbox\/\S+照片\.png/);
});

await lab.test('一张照片就超过接口上限：说清楚是太大，下一句纯文字照样能答', async () => {
  const { roomId } = lab.dm('大图', { model: sees('one-photo') });
  accept({ bytes: 1_000_000 });
  await chat(roomId, 1, 10);
  const turn = await say(roomId, '看看这张', [photo()]);
  assert.equal(turn.ok, false);
  assert.match(turn.error, /内容太大.*图片太多/);
  assert.equal((await say(roomId, '在吗')).ok, true);
});

await lab.finish('长对话');
