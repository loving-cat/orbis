/**
 * 旧消息存档：装不下的挪走不删，往上翻、搜索、列文件、清理附件都看得到。
 *   node tests/message-archive.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-archive-'));
Object.assign(process.env, {
  ORBIS_HOME: home, ORBIS_WORKSPACE: path.join(home, 'workspace'), PI_CODING_AGENT_DIR: path.join(home, 'agent'),
  ORBIS_PROBE: '0', ORBIS_MAX_MESSAGES: '10', ORBIS_LESSON_REFLECT: '0',
});

const { createHttpServer } = await import('../src/http.js');
const { installLocalToken } = await import('./_local-token.mjs');
const { Pairing } = await import('../src/pairing.js');
const { config } = await import('../src/config.js');
const { Store, store } = await import('../src/store.js');
const { MessageArchive } = await import('../src/message-archive.js');
const { findMessages, historyPage, messagesWithFiles, roomFiles } = await import('../src/message-history.js');
const { buildHistoryTool, timeOf } = await import('../src/history-tool.js');
const { saveBuffer, deleteAttachments, referencedAttachmentIds } = await import('../src/attachments.js');
const { issueNonce } = await import('../src/local-nonce.js');
const { runStorageHousekeeping } = await import('../src/storage-housekeeping.js');
const { findOrphans } = await import('../src/prune-orphans.js');

const token = installLocalToken();
const runner = { availableModels: [], modelLabel: () => null, initNote: null, send: async () => ({}), isBusy: () => false };
const server = createHttpServer({ runner, pairing: new Pairing() });
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (pathname, options = {}) => {
  const res = await fetch(base + pathname, {
    ...options,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-orbis-client': 'app', ...options.headers },
  });
  return { status: res.status, ...await res.json() };
};

const DAY = 24 * 60 * 60 * 1000;
const START = Date.now() - 400 * DAY;
const roomsDir = path.join(config.dataDir, 'rooms');
const archiveOf = (room) => path.join(roomsDir, `${room.id}.archive.jsonl`);
const ids = (messages) => messages.map((m) => m.id);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `m${from + i}`);
const reopen = () => new Store({ config, bus: store.bus });

let seq = 0;
/** 已读位归零：测试里的消息写的是以前的时间，否则会被抬到已读位之后 */
const newRoom = (name = `房间${seq += 1}`) => Object.assign(store.createGroup({ name, botIds: [] }), { lastReadAt: 0 });
const upload = (name) => saveBuffer(Buffer.from(name), { name });
const say = (room, n, extra = {}, to = store) => to.appendMessage({
  id: `m${n}`, roomId: room.id, authorType: n % 2 ? 'user' : 'bot', authorName: '小助手', text: `第 ${n} 条`, createdAt: START + n * 60_000, ...extra,
}, { silent: true });
const fill = (room, count, to = store) => { for (let n = 1; n <= count; n += 1) say(room, n, {}, to); };

/** 跑一遍 fn，返回它从盘上读了多少字节 */
function bytesRead(fn) {
  const { readSync } = fs;
  let bytes = 0;
  fs.readSync = (...args) => { const got = readSync(...args); bytes += got; return got; };
  try { fn(); } finally { fs.readSync = readSync; }
  return bytes;
}

/** 跑一遍 fn，返回期间别的事插进来几次 */
async function turnsDuring(fn) {
  let turns = 0;
  let done = false;
  const tick = () => { turns += 1; if (!done) setImmediate(tick); };
  setImmediate(tick);
  try { await fn(); } finally { done = true; }
  return turns;
}

/** 一直往上翻到头，返回按时间排好的全部 id */
async function readAll(room, limit = 7) {
  let page = await call(`/api/rooms/${room.id}/messages?limit=${limit}`);
  const seen = ids(page.messages);
  while (page.older) {
    page = await call(`/api/rooms/${room.id}/messages?limit=${limit}&before=${page.older}`);
    seen.unshift(...ids(page.messages));
  }
  return seen;
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`✅ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`❌ ${name}\n   ${err?.stack || err}`);
  }
}

await test('超过上限的旧消息挪进存档：日常仍是最近 10 条，往上翻一条不少，重启后也一样', async () => {
  const room = newRoom();
  fill(room, 47);
  assert.deepEqual(ids(store.listMessages(room.id, { limit: 999 })), range(38, 47));
  assert.deepEqual(await readAll(room), range(1, 47));
  store.saveNow();
  const again = reopen();
  assert.deepEqual(ids(again.listMessages(room.id, { limit: 999 })), range(38, 47));
  assert.deepEqual(ids([...again.archive.older(room.id)]).reverse(), range(1, 37));
  assert.equal(again.roomSummary(again.getRoom(room.id)).messageCount, 47, '消息条数把存档里的也算上');
});

await test('写完存档、会话文件还没写就断电：重启后不重复也不缺', () => {
  const room = newRoom();
  fill(room, 10);
  store.saveNow();
  const before = fs.readFileSync(path.join(roomsDir, `${room.id}.json`));
  for (let n = 11; n <= 14; n += 1) say(room, n);
  store.saveNow();
  fs.writeFileSync(path.join(roomsDir, `${room.id}.json`), before);
  const again = reopen();
  assert.deepEqual(ids([...again.archive.older(room.id)]).reverse(), range(1, 4));
  assert.deepEqual(ids(again.listMessages(room.id, { limit: 999 })), range(5, 10), '前 4 条已经在存档里，不能再留一份');
});

await test('存档写不进去就先不裁剪，能写了再一起挪', () => {
  const room = newRoom();
  fs.mkdirSync(archiveOf(room));
  fill(room, 12);
  assert.deepEqual(ids(store.listMessages(room.id, { limit: 999 })), range(1, 12));
  fs.rmdirSync(archiveOf(room));
  say(room, 13);
  assert.deepEqual(ids(store.listMessages(room.id, { limit: 999 })), range(4, 13));
  assert.deepEqual(ids([...store.archive.older(room.id)]).reverse(), range(1, 3));
});

await test('末尾有半行（写到一半断电）：后面接着写不受影响，前面的都读得出来', () => {
  const room = newRoom();
  fill(room, 12);
  fs.appendFileSync(archiveOf(room), `{"id":"m99","text":"${'写到一半'.repeat(60_000)}`);
  assert.deepEqual(ids([...store.archive.older(room.id)]).reverse(), range(1, 2));
  say(room, 13);
  assert.deepEqual(ids([...store.archive.older(room.id)]).reverse(), range(1, 3));
});

await test('还在写的气泡、还没派出去的用户消息留在日常列表里，写完再挪', () => {
  const room = newRoom();
  say(room, 1, { status: 'streaming' });
  say(room, 3, { meta: { waits: 'round' } });
  for (let n = 4; n <= 14; n += 1) say(room, n);
  assert.deepEqual(ids(store.listMessages(room.id, { limit: 999 })).slice(0, 2), ['m1', 'm3']);
  store.updateMessage(room.id, 'm1', { status: 'done', text: '写完了' });
  store.updateMessage(room.id, 'm3', { meta: {} });
  say(room, 15);
  const old = [...store.archive.older(room.id)];
  assert.equal(old.find((m) => m.id === 'm1').text, '写完了');
  assert.ok(old.some((m) => m.id === 'm3'));
});

await test('行有长有短、跨着读取的分块，也都读得对', () => {
  const dir = fs.mkdtempSync(path.join(home, 'raw-'));
  const archive = new MessageArchive(dir);
  const sizes = [0, 1, 90_000, 3, 262_143, 262_144, 700_000, 5, 131_072, 17];
  const messages = sizes.map((size, i) => ({ id: `x${i}`, text: '汉'.repeat(size) }));
  for (const msg of messages) archive.append('r', [msg]);
  assert.deepEqual([...archive.older('r')], messages.toReversed());
  assert.equal(archive.count('r'), sizes.length);
  for (const [i, msg] of messages.entries()) {
    const at = archive.locate('r', msg.id);
    assert.deepEqual(archive.find('r', msg.id), msg);
    assert.deepEqual(ids([...archive.older('r', at)]), ids(messages.slice(0, i).toReversed()));
    assert.deepEqual(ids([...archive.newer('r', at)]), ids(messages.slice(i + 1)));
  }
  assert.equal(archive.locate('r', 'x'), -1, 'id 要整个对上');
});

await test('按 id 找、按词搜：正好跨在读取分块上也找得到，别的行里引用了这个 id 不会认错', async () => {
  const chunk = 256 * 1024;
  const file = path.join(fs.mkdtempSync(path.join(home, 'raw-')), 'r.archive.jsonl');
  const archive = new MessageArchive(path.dirname(file));
  const before = '{"id":"first"}\n';
  const wanted = '{"id":"wanted","text":"要找的"}\n';
  for (let shift = -40; shift <= 40; shift += 1) {
    const head = '{"id":"last","quote":{"id":"wanted"},"text":"';
    fs.writeFileSync(file, `${before}${wanted}${head}${'a'.repeat(chunk + shift - head.length - 3)}"}\n`);
    assert.equal(archive.locate('r', 'wanted'), before.length, `错开 ${shift} 字节`);
    const found = await findMessages({ messages: new Map(), archive }, 'r', { query: '要找的' });
    assert.deepEqual(ids(found), ['wanted'], `错开 ${shift} 字节`);
  }
  assert.equal(archive.locate('r', 'first'), 0);
  assert.equal(archive.locate('r', 'nobody'), -1);
  assert.equal(archive.locate('没有存档的会话', 'wanted'), -1);
});

await test('最后一行写全了、只差换行就断电：照样翻得到、列得出文件', async () => {
  const dir = fs.mkdtempSync(path.join(home, 'raw-'));
  const archive = new MessageArchive(dir);
  const last = { id: 'b', attachments: [{ id: 'f1', name: '甲.txt' }] };
  fs.writeFileSync(path.join(dir, 'r.archive.jsonl'), `{"id":"a"}\n${JSON.stringify(last)}`);
  assert.deepEqual(archive.find('r', 'b'), last);
  assert.deepEqual(ids(await roomFiles({ messages: new Map(), archive }, 'r')), ['f1']);
});

await test('翻到很早以前的一页，存档只找一遍', () => {
  const room = newRoom();
  for (let n = 1; n <= 100; n += 1) say(room, n, { text: '字'.repeat(20_000) });
  const { size } = fs.statSync(archiveOf(room));
  for (const where of [{ before: 'm5' }, { after: 'm5' }, { around: 'm5' }]) {
    const bytes = bytesRead(() => assert.ok(historyPage(store, room.id, { limit: 2, ...where })));
    assert.ok(bytes < size * 1.5, `${Object.keys(where)[0]}：存档 ${size} 字节，读了 ${bytes} 字节`);
  }
});

await test('条数数过就记着：重启后只数后来加的，不把整份存档重读一遍', () => {
  const room = newRoom();
  for (let n = 1; n <= 40; n += 1) say(room, n, { text: '字'.repeat(20_000) });
  const total = (from) => from.roomSummary(from.getRoom(room.id)).messageCount;
  assert.equal(total(store), 40);
  store.saveNow();
  const again = reopen();
  say(room, 41, {}, again);
  const bytes = bytesRead(() => assert.equal(total(again), 41));
  assert.ok(bytes > 0 && bytes < 100_000, `只该读新加的那条，实际读了 ${bytes} 字节`);

  // 换回没有这份记录的旧 state.json：照样数得对
  again.saveNow();
  const file = path.join(config.dataDir, 'state.json');
  const { archives, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(archives[room.id]);
  fs.writeFileSync(file, JSON.stringify(rest));
  assert.equal(total(reopen()), 41);
});

await test('条数：存档换回旧备份就重新数，写到一半的那行不算', () => {
  const dir = fs.mkdtempSync(path.join(home, 'raw-'));
  const file = path.join(dir, 'r.archive.jsonl');
  const archive = new MessageArchive(dir);
  archive.append('r', [{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  assert.equal(archive.count('r'), 3);
  fs.writeFileSync(file, '{"id":"a"}\n');
  assert.equal(archive.count('r'), 1);
  fs.appendFileSync(file, '{"id":"b","te');
  assert.equal(archive.count('r'), 1);
  archive.append('r', [{ id: 'c' }]);
  assert.equal(archive.count('r'), 2);
});

await test('删会话、删 Bot，存档一起删', () => {
  const room = newRoom();
  fill(room, 12);
  const bot = store.createBot({ name: '要删的' });
  const dm = store.ensureDm(bot.id);
  fill(dm, 12);
  assert.ok(fs.existsSync(archiveOf(room)) && fs.existsSync(archiveOf(dm)));
  store.deleteRoom(room.id);
  store.deleteBot(bot.id);
  assert.ok(!fs.existsSync(archiveOf(room)) && !fs.existsSync(archiveOf(dm)));
});

await test('接口：before / after / around 跨着分界取，older / newer 指到哪算哪，到头是 null', async () => {
  const room = newRoom();
  fill(room, 30);
  const url = `/api/rooms/${room.id}/messages`;
  const latest = await call(`${url}?limit=4`);
  assert.deepEqual([ids(latest.messages), latest.older], [range(27, 30), 'm27']);
  const up = await call(`${url}?limit=10&before=m24`);
  assert.deepEqual([ids(up.messages), up.older, 'newer' in up], [range(14, 23), 'm14', false]);
  const first = await call(`${url}?limit=10&before=m5`);
  assert.deepEqual([ids(first.messages), first.older], [range(1, 4), null]);
  const down = await call(`${url}?limit=10&after=m17`);
  assert.deepEqual([ids(down.messages), down.newer, 'older' in down], [range(18, 27), 'm27', false]);
  const last = await call(`${url}?limit=10&after=m25`);
  assert.deepEqual([ids(last.messages), last.newer], [range(26, 30), null]);
  const middle = await call(`${url}?limit=6&around=m20`);
  assert.deepEqual([ids(middle.messages), middle.older, middle.newer], [range(17, 22), 'm17', 'm22']);
  const edge = await call(`${url}?limit=6&around=m1`);
  assert.deepEqual([ids(edge.messages), edge.older, edge.newer], [range(1, 6), null, 'm6']);
  const blank = await call(`${url}?limit=4&before=&after=m17`);
  assert.deepEqual(ids(blank.messages), range(18, 21), '空的当没给');
  assert.equal((await call(`${url}?before=nope`)).status, 404);
  assert.equal((await call('/api/rooms/nope/messages')).status, 404);
  const short = newRoom();
  fill(short, 3);
  assert.equal((await call(`/api/rooms/${short.id}/messages`)).older, null, '没有更早的要说清楚');
});

await test('接口：内部过程不占页数，步骤可以不带，删掉的附件不出现', async () => {
  const room = newRoom();
  const file = upload('旧文件.txt');
  for (let n = 1; n <= 24; n += 1) {
    say(room, n, {
      ...(n % 3 === 0 && { meta: { internal: true } }),
      ...(n === 2 && { attachments: [file], steps: [{ id: 's1' }, { id: 's2' }] }),
    });
  }
  const page = await call(`/api/rooms/${room.id}/messages?limit=5&before=m11&steps=lite`);
  assert.deepEqual(ids(page.messages), ['m4', 'm5', 'm7', 'm8', 'm10']);
  const top = await call(`/api/rooms/${room.id}/messages?limit=5&before=m4&steps=lite`);
  assert.deepEqual(top.messages.map((m) => [m.id, m.steps.length, m.stepCount, m.attachments.length]), [['m1', 0, 0, 0], ['m2', 0, 2, 1]]);
  deleteAttachments([file.id]);
  const after = await call(`/api/rooms/${room.id}/messages?limit=5&before=m4`);
  assert.equal(after.messages[1].attachments.length, 0);
});

await test('搜索：新旧都找得到，几个词都要有，不分大小写，附件名也算，新的在前', async () => {
  const room = newRoom('搜索甲');
  const other = newRoom('搜索乙');
  for (let n = 1; n <= 40; n += 1) say(room, n);
  say(other, 41, { text: '小红书文案 Final 版，标题是 "三步\\搞定"' });
  for (let n = 42; n <= 60; n += 1) say(other, n);
  say(other, 61, { text: '看下附件', attachments: [{ id: 'f1', name: '小红书排期.xlsx' }] });
  say(other, 62, { text: '小红书过程', meta: { internal: true } });
  say(other, 63, { text: '小红书回执', meta: { progress: true } });
  say(other, 64, { text: '小红书压缩提示', kind: 'compact' });
  const found = await call(`/api/search?q=${encodeURIComponent('小红书')}`);
  assert.deepEqual([found.hits.map((h) => [h.roomId, h.id]), found.more], [[[other.id, 'm61'], [other.id, 'm41']], false]);
  assert.match(found.hits[0].text, /小红书排期\.xlsx/);
  const q = async (text) => (await call(`/api/search?q=${encodeURIComponent(text)}`)).hits.map((h) => h.id);
  assert.deepEqual(await q('文案 final'), ['m41']);
  assert.deepEqual(await q('文案 没有的词'), []);
  assert.deepEqual(await q('"三步\\搞定"'), ['m41'], '引号和反斜杠照样找得到');
  assert.deepEqual(await q('   '), []);
  const many = await call('/api/search?q=第&limit=5');
  assert.deepEqual([many.hits.length, many.more], [5, true]);
  assert.ok(many.hits.every((h, i, all) => !i || all[i - 1].at >= h.at));
});

await test('搜索很大的存档：没有这个词的整块跳过，有的一条不漏，期间别的请求照样能插进来', async () => {
  const archive = new MessageArchive(fs.mkdtempSync(path.join(home, 'raw-')));
  const special = { 100: '钥匙在抽屉', 1500: '周报 Report 初稿', 1501: '钥匙 REPORT', 2000: 'CAFÉ 选址', 2900: '公式 a+b(c)*2' };
  archive.append('r', Array.from({ length: 3000 }, (_, n) => ({ id: `n${n}`, text: special[n] ?? '字'.repeat(300), createdAt: n })));
  const big = { messages: new Map(), archive };
  const q = async (query) => ids(await findMessages(big, 'r', { query }));
  assert.deepEqual(await q('钥匙'), ['n1501', 'n100']);
  assert.deepEqual(await q('report'), ['n1501', 'n1500'], '英文不分大小写');
  assert.deepEqual(await q('钥匙 report'), ['n1501']);
  assert.deepEqual(await q('café'), ['n2000'], '带音标的字母也不分大小写');
  assert.deepEqual(await q('A+B(C)*2'), ['n2900'], '符号照原样找');

  const { toLowerCase } = String.prototype;
  let looked = 0;
  let turns = 0;
  String.prototype.toLowerCase = function lower() { looked += 1; return toLowerCase.call(this); };
  try {
    turns = await turnsDuring(async () => assert.deepEqual(await q('没有的词'), []));
  } finally { String.prototype.toLowerCase = toLowerCase; }
  assert.ok(looked < 100, `没有这个词就不该逐行看，实际看了 ${looked} 行`);
  assert.ok(turns >= 10, `约 11 块，期间别的请求只插进来 ${turns} 次`);
});

await test('搜索：结果多时加大 limit 接着要，跨会话按时间排，要到头一条不漏，一次最多 1000', async () => {
  const rooms = [newRoom(), newRoom()];
  // 排过队的消息，时间会比前一条早
  for (let n = 1; n <= 1200; n += 1) {
    say(rooms[n % 2], n, { text: n <= 230 ? `灯塔 ${n} 码头` : `灯塔 ${n}`, createdAt: START + (n % 10 ? n : n - 7) * 60_000 });
  }
  const ask = (q, limit) => call(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`);
  for (const [q, limit, count, more] of [['码头', 50, 50, true], ['码头', 229, 229, true], ['码头', 230, 230, false], ['灯塔', 9999, 1000, true]]) {
    const page = await ask(q, limit);
    assert.deepEqual([new Set(ids(page.hits)).size, page.more], [count, more], `${q} ${limit}`);
    assert.ok(page.hits.every((h, i, all) => !i || all[i - 1].at >= h.at), `${q} ${limit} 没按时间排`);
  }
});

await test('搜索：命中在长消息中间时，给的是命中处那一段', async () => {
  const room = newRoom();
  say(room, 1, { text: `${'前'.repeat(300)}钥匙在抽屉里${'后'.repeat(300)}` });
  const [hit] = (await call(`/api/search?q=${encodeURIComponent('钥匙')}`)).hits;
  assert.match(hit.text, /^…前+钥匙在抽屉里后+…$/);
  assert.ok(hit.text.length < 120);
});

await test('文件列表：存档里的也列，新的在前，删掉的不列，只带资料库用得到的几项', async () => {
  const room = newRoom();
  const files = [1, 2, 3].map((n) => saveBuffer(Buffer.from(`${n}`), { name: `资料${n}.txt`, relPath: `out/资料${n}.txt`, supersedes: 'f0' }));
  say(room, 1, { attachments: [files[0]] });
  say(room, 2, { attachments: [files[1]] });
  for (let n = 3; n <= 20; n += 1) say(room, n);
  say(room, 21, { attachments: [files[2]] });
  const list = async () => (await call(`/api/rooms/${room.id}/files`)).files;
  const row = ({ id, name, mime, kind, size, relPath }, fromUser) => ({ id, name, mime, kind, size, relPath, fromUser });
  assert.deepEqual(await list(), [row(files[2], true), row(files[1], false), row(files[0], true)]);
  deleteAttachments([files[1].id]);
  assert.deepEqual((await list()).map((f) => f.name), ['资料3.txt', '资料1.txt']);
});

await test('很大的存档里列文件、认附件引用：没带附件的不解析，期间别的请求照样能插进来', async () => {
  const archive = new MessageArchive(fs.mkdtempSync(path.join(home, 'raw-')));
  const files = { 0: ['first'], 1500: ['a', 'b'], 2999: ['last'] };
  archive.append('r', Array.from({ length: 3000 }, (_, n) => ({
    id: `n${n}`, text: '字'.repeat(300), attachments: (files[n] ?? []).map((id) => ({ id, name: `${id}.txt` })),
  })));
  const big = { messages: new Map(), archive, listRooms: () => [{ id: 'r' }] };
  const { parse } = JSON;
  for (const [what, run, wanted] of [
    ['列文件', async () => ids(await roomFiles(big, 'r')), ['last', 'a', 'b', 'first']],
    ['认引用', async () => [...await referencedAttachmentIds(messagesWithFiles(big), ['first', 'b', 'nobody'])], ['b', 'first']],
  ]) {
    let parsed = 0;
    let turns = 0;
    JSON.parse = (...args) => { parsed += 1; return parse(...args); };
    try {
      turns = await turnsDuring(async () => assert.deepEqual(await run(), wanted));
    } finally { JSON.parse = parse; }
    assert.equal(parsed, 3, `${what}：带附件的只有 3 条，解析了 ${parsed} 条`);
    assert.ok(turns >= 10, `${what}：约 11 块，期间别的请求只插进来 ${turns} 次`);
  }
});

await test('删附件：平常不用翻存档；索引里没有的，旧消息里引用着的记成已删，没人引用的照实说没有', async () => {
  const room = newRoom();
  const usual = upload('平常的.txt');
  say(room, 1, { attachments: [{ id: 'lost1', name: '丢了的.txt' }, usual] });
  for (let n = 2; n <= 20; n += 1) say(room, n);
  const files = async () => ids((await call(`/api/rooms/${room.id}/files`)).files);
  const del = async (...wanted) => {
    const headers = { 'x-orbis-nonce': issueNonce('files').nonce };
    const res = await call('/api/files/delete', { method: 'POST', body: JSON.stringify({ ids: wanted }), headers });
    return [res.status, res.deleted, res.missing];
  };
  assert.deepEqual(await files(), ['lost1', usual.id]);
  store.archive.blocks = () => { throw new Error('不该翻存档'); };
  try { assert.deepEqual(await del(usual.id), [200, [usual.id], []]); } finally { delete store.archive.blocks; }
  assert.deepEqual(await del('lost1', 'lost2'), [200, ['lost1'], ['lost2']]);
  assert.deepEqual(await files(), []);
});

await test('清理孤儿附件：存档里引用着的不算孤儿；存档读不出来就整项不清', () => {
  const room = newRoom();
  const kept = upload('还在用.txt');
  const stray = upload('没人用.txt');
  say(room, 1, { attachments: [kept] });
  for (let n = 2; n <= 20; n += 1) say(room, n);
  const sweep = () => runStorageHousekeeping({
    store, runner, dataDir: config.dataDir, scopes: ['orphanUploads'], now: Date.now() + 90 * DAY,
  });
  const uploads = () => fs.readdirSync(path.join(config.dataDir, 'uploads')).join(' ');
  store.archive.blocks = () => { throw new Error('读不出来'); };
  sweep();
  delete store.archive.blocks;
  assert.ok(uploads().includes(stray.id), '有一份存档读不出来，宁可不清');
  sweep();
  assert.ok(uploads().includes(kept.id) && !uploads().includes(stray.id));
});

await test('给旧消息点表情：存得住，也取消得掉，存档文件不用重写', async () => {
  const room = newRoom();
  fill(room, 9);
  assert.ok(store.toggleReaction(room.id, 'm9', { emoji: '👍', actorId: 'user' }).ok);
  for (let n = 10; n <= 25; n += 1) say(room, n);
  const react = (id) => call(`/api/rooms/${room.id}/messages/${id}/reactions`, { method: 'POST', body: '{"emoji":"👍"}' });
  const file = fs.readFileSync(archiveOf(room));
  assert.equal((await react('m7')).ok, true);
  assert.equal((await react('m8')).ok, true);
  assert.equal((await react('m8')).ok, true, '再点一下就是取消');
  assert.equal((await react('m99')).status, 404);
  assert.deepEqual(fs.readFileSync(archiveOf(room)), file);
  const page = await call(`/api/rooms/${room.id}/messages?limit=4&before=m10`);
  assert.deepEqual(page.messages.map((m) => Object.keys(m.reactions ?? {}).join()), ['', '👍', '', '👍']);
  const found = await findMessages(store, room.id, { query: '条' });
  assert.deepEqual(found.find((m) => m.id === 'm7').reactions, { '👍': ['user'] }, '搜到的也是现在的样子');
  assert.equal((await react('m9')).ok, true, '进存档之前点的也能取消');
  assert.deepEqual(Object.keys(store.state.archives[room.id].reactions), ['m7', 'm9'], '取消了、存档里本来也没有的不留');
  const next = await call(`/api/rooms/${room.id}/messages?limit=2&after=m5`);
  assert.deepEqual(next.messages.map((m) => Object.keys(m.reactions ?? {}).join()), ['', '👍']);
  store.saveNow();
  const again = reopen();
  assert.deepEqual(again.archive.find(room.id, 'm7').reactions, { '👍': ['user'] });
  assert.deepEqual(again.archive.find(room.id, 'm9').reactions, {});
  assert.deepEqual(ids([...again.archive.older(room.id)]).reverse(), range(1, 15));
});

await test('Bot 查记录：按词、按时间在全部历史里找，带附件路径', async () => {
  const room = newRoom('文案组');
  const at = new Date(new Date().getFullYear(), 0, 5, 14, 30).getTime() - 365 * DAY;
  say(room, 1, { text: '夏季新品文案定稿', createdAt: at, attachments: [{ id: 'f9', name: '定稿.md', relPath: 'out/定稿.md' }] });
  say(room, 2, { text: '好的，用这版', createdAt: at + 60_000 });
  for (let n = 3; n <= 30; n += 1) say(room, n);
  const tool = buildHistoryTool({ store, roomId: room.id });
  const ask = async (args) => (await tool.execute('t', { groupId: 'here', ...args })).content[0].text;
  const found = await ask({ query: '文案 定稿' });
  assert.match(found, /找到 1 条/);
  assert.match(found, /\[\d{4}-\d{2}-\d{2} 14:30\]用户: 夏季新品文案定稿〔附件：out\/定稿\.md〕/);
  const day = new Date(at);
  const date = `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
  assert.match(await ask({ since: date, until: date }), /找到 2 条[\s\S]*定稿[\s\S]*好的，用这版/);
  assert.match(await ask({ query: '不存在的词' }), /没有找到/);
  assert.match(await ask({ since: '去年夏天' }), /看不懂时间/);
  assert.match(await ask({ limit: 3 }), /最近 3 条：\n[^\n]*第 28 条/);
  assert.match(await ask({ query: '第', limit: 5 }), /找到 5 条（旧的在前，更早的还有/);
});

await test('时间写法：只写日期、不写年份、只写时分都认', () => {
  const now = new Date(2026, 0, 10, 12, 0);
  const local = (...parts) => new Date(...parts).getTime();
  assert.equal(timeOf('2025-11-20', { now }), local(2025, 10, 20));
  assert.equal(timeOf('2025-11-20', { now, end: true }), local(2025, 10, 20, 23, 59, 59, 999));
  assert.equal(timeOf('11-20 14:05', { now }), local(2025, 10, 20, 14, 5), '还没到的日子说的是去年');
  assert.equal(timeOf('01-09', { now }), local(2026, 0, 9));
  assert.equal(timeOf('09:30', { now }), local(2026, 0, 10, 9, 30));
  assert.equal(timeOf('上周', { now }), null);
});

await test('时间范围只读到需要的地方为止', async () => {
  const room = newRoom();
  for (let n = 1; n <= 40; n += 1) say(room, n, { createdAt: START + n * DAY });
  const found = await findMessages(store, room.id, { since: START + 5 * DAY, until: START + 8 * DAY, limit: 99 });
  assert.deepEqual(ids(found), range(5, 8).toReversed());
});

await test('内存模式不写盘；已删会话的存档能被 prune-orphans 列出来', () => {
  const memory = new Store({ memory: true });
  const room = memory.createGroup({ name: '内存', botIds: [] });
  fill(room, 30, memory);
  assert.equal(memory.listMessages(room.id, { limit: 999 }).length, 10);
  assert.ok(!fs.existsSync(archiveOf(room)));

  const dir = fs.mkdtempSync(path.join(home, 'prune-'));
  fs.mkdirSync(path.join(dir, 'rooms'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ rooms: { live: {} } }));
  for (const name of ['live.json', 'live.archive.jsonl', 'gone.json', 'gone.archive.jsonl']) fs.writeFileSync(path.join(dir, 'rooms', name), '');
  assert.deepEqual(findOrphans({ dataDir: dir }).rooms.files.map((f) => [path.basename(f.file), f.roomId]), [['gone.json', 'gone'], ['gone.archive.jsonl', 'gone']]);
});

server.close();
store.dispose();
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n旧消息存档：${passed}/${passed + failed} 通过`);
process.exit(failed ? 1 : 0);
