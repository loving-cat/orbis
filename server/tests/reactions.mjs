/**
 * 表态（reaction）：纯逻辑真源 + store 持久化 + HTTP/WS + Bot 的两种表态路径。
 *
 * 守的几件事：
 *   1. 表情校验挡住长文本/HTML/ASCII（不许把一整段话塞进 emoji 字段）；
 *   2. reactions 是消息**顶层字段**，绝不写进 meta（meta 会被多处整块覆写）；
 *   3. 用户点一次 = toggle，重复点取消；add/remove 各自幂等；
 *   4. HTTP 只广播 `msg.reactions`，不触发新一轮执行；
 *   5. actorId 存稳定 ID（'user' / 'bot:<id>'），展示名现查（Bot 改名同步）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-react-'));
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
globalThis.fetch = () => {
  throw new Error('no net');
};

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  QUICK_REACTION_EMOJIS,
  reactionMoodOf,
  normalizeEmoji,
  normalizeReactionsMap,
  applyReactionToggle,
  parseSingleEmojiReaction,
  formatReactionsForContext,
  formatReactionNote,
  MAX_REACTION_ACTORS,
  MAX_REACTION_KINDS,
  isReactionOnlySteps,
} = await import(src('reactions.js'));
const { store } = await import(src('store.js'));
const { createHttpServer } = await import(src('http.js'));
const { Pairing } = await import(src('pairing.js'));
const { buildReactionTools, resolveReactionTarget, reactToTriggerMessage } = await import(
  src('reaction-tool.js')
);

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
  } catch (err) {
    results.push({ ok: false, name, err: err?.stack || String(err) });
  }
}

// ---------------------------------------------------------------- 纯逻辑

await test('快捷表情真源：8 个、去重、每个都能判出情绪', () => {
  assert.equal(QUICK_REACTION_EMOJIS.length, 8);
  assert.equal(new Set(QUICK_REACTION_EMOJIS).size, 8);
  for (const emoji of QUICK_REACTION_EMOJIS) {
    assert.ok(normalizeEmoji(emoji), emoji);
    assert.notEqual(reactionMoodOf(emoji), undefined);
  }
  assert.equal(reactionMoodOf('👍'), 'positive');
  assert.equal(reactionMoodOf('🐶'), 'playful');
  assert.equal(reactionMoodOf('🙄'), 'skeptical');
  assert.equal(reactionMoodOf('👎'), 'negative');
  assert.equal(reactionMoodOf('🦄'), 'neutral');
});

await test('normalizeEmoji：合法表情通过，长文本/HTML/ASCII/控制字符拒绝', () => {
  assert.equal(normalizeEmoji('  👍  '), '👍');
  assert.equal(normalizeEmoji('❤️'), '❤️');
  assert.equal(normalizeEmoji('👨‍👩‍👧'), '👨‍👩‍👧');
  assert.equal(normalizeEmoji(''), null);
  assert.equal(normalizeEmoji('收到'), null, '汉字不是表情');
  assert.equal(normalizeEmoji('ok'), null, 'ASCII 字母拒绝');
  assert.equal(normalizeEmoji('42'), null);
  assert.equal(normalizeEmoji('<b>x</b>'), null);
  assert.equal(normalizeEmoji('👍'.repeat(20)), null, '超长拒绝');
  assert.equal(normalizeEmoji('👍\u0007'), null, '控制字符拒绝');
  assert.equal(normalizeEmoji(null), null);
});

await test('normalizeReactionsMap：去空键、去重、限人数/种类', () => {
  assert.deepEqual(normalizeReactionsMap(null), {});
  assert.deepEqual(normalizeReactionsMap({ '👍': ['user', 'user', 'bot:b1'] }), {
    '👍': ['user', 'bot:b1'],
  });
  assert.deepEqual(normalizeReactionsMap({ '👍': [], '收到': ['user'] }), {});
  const many = normalizeReactionsMap({
    '👍': Array.from({ length: MAX_REACTION_ACTORS + 10 }, (_, i) => `bot:b${i}`),
  });
  assert.equal(many['👍'].length, MAX_REACTION_ACTORS);
  const kinds = {};
  for (let i = 0; i < MAX_REACTION_KINDS + 5; i += 1) {
    kinds[String.fromCodePoint(0x1f400 + i)] = ['user'];
  }
  assert.equal(Object.keys(normalizeReactionsMap(kinds)).length, MAX_REACTION_KINDS);
});

await test('applyReactionToggle：toggle / add / remove / 幂等', () => {
  let r = applyReactionToggle({}, { emoji: '👍', actorId: 'user' });
  assert.equal(r.changed, true);
  assert.equal(r.added, true);
  assert.deepEqual(r.reactions, { '👍': ['user'] });

  r = applyReactionToggle(r.reactions, { emoji: '👍', actorId: 'user' });
  assert.equal(r.changed, true);
  assert.equal(r.added, false);
  assert.deepEqual(r.reactions, {}, '取消后空键要删掉');

  r = applyReactionToggle({ '👍': ['user'] }, { emoji: '👍', actorId: 'user', mode: 'add' });
  assert.equal(r.changed, false, 'add 幂等');
  assert.deepEqual(r.reactions, { '👍': ['user'] });

  r = applyReactionToggle({ '👍': ['user'] }, { emoji: '👍', actorId: 'bot:b1', mode: 'remove' });
  assert.equal(r.changed, false, 'remove 幂等');

  const source = { '👍': ['user'] };
  applyReactionToggle(source, { emoji: '🔥', actorId: 'bot:b1' });
  assert.deepEqual(source, { '👍': ['user'] }, '不能改入参');

  assert.equal(applyReactionToggle({}, { emoji: 'ok', actorId: 'user' }).changed, false);
});

await test('parseSingleEmojiReaction：纯单表情才算，带字/多表情/[PASS] 不算', () => {
  assert.equal(parseSingleEmojiReaction('👍'), '👍');
  assert.equal(parseSingleEmojiReaction('  ❤️ '), '❤️');
  assert.equal(parseSingleEmojiReaction('👍🏽'), '👍🏽');
  assert.equal(parseSingleEmojiReaction('👍👍'), null);
  assert.equal(parseSingleEmojiReaction('好的 👍'), null);
  assert.equal(parseSingleEmojiReaction('👍!'), null);
  assert.equal(parseSingleEmojiReaction('[PASS]'), null);
  assert.equal(parseSingleEmojiReaction('PASS'), null);
  assert.equal(parseSingleEmojiReaction(''), null);
});

await test('formatReactionsForContext：按 ID 现查名字（Bot 改名同步），空表态零噪音', () => {
  const names = { 'bot:b1': '前端' };
  const fmt = (actorId) => (actorId === 'user' ? '用户' : names[actorId] ?? '');
  assert.equal(formatReactionsForContext(null, fmt), '');
  assert.equal(
    formatReactionsForContext({ '👍': ['user'], '🔥': ['bot:b1'] }, fmt),
    '[表态: 用户👍 / 前端🔥]',
  );
  names['bot:b1'] = '小明';
  assert.equal(
    formatReactionsForContext({ '🔥': ['bot:b1'] }, fmt),
    '[表态: 小明🔥]',
    '改名后立刻同步',
  );
  assert.equal(formatReactionNote(['👍']), '（注：用户对你上一条回复点了 👍）');
  assert.equal(formatReactionNote([]), '');
});

// ---------------------------------------------------------------- store

const chief = store.mainBot();
const dm = store.ensureDm(chief.id);
const msg = store.appendMessage({
  roomId: dm.id,
  authorType: 'bot',
  authorId: chief.id,
  authorName: chief.name,
  text: '先这样，你看行吗',
  status: 'done',
  reactions: { '👍': ['user'] },
  meta: { seed: 1 },
});

await test('appendMessage：reactions 是顶层字段，不写进 meta', () => {
  assert.deepEqual(msg.reactions, { '👍': ['user'] });
  assert.equal(msg.meta.reactions, undefined);
  assert.deepEqual(msg.meta, { seed: 1 });
  const plain = store.appendMessage({ roomId: dm.id, text: 'x' });
  assert.equal(plain.reactions, undefined, '空表态不落字段');
});

await test('store.toggleReaction：校验 / 增删 / 不污染 meta / 落盘重读', async () => {
  const bad = store.toggleReaction(dm.id, msg.id, { emoji: 'ok', actorId: 'user' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'BAD_EMOJI');
  assert.equal(store.toggleReaction(dm.id, 'm_missing', { emoji: '👍', actorId: 'user' }).ok, false);

  const added = store.toggleReaction(dm.id, msg.id, { emoji: '🎉', actorId: 'bot:b1', mode: 'add' });
  assert.equal(added.ok, true);
  assert.equal(added.changed, true);
  assert.deepEqual(added.reactions, { '👍': ['user'], '🎉': ['bot:b1'] });
  const after = store.getMessage(dm.id, msg.id);
  assert.deepEqual(after.meta, { seed: 1 }, 'meta 必须原封不动');
  assert.deepEqual(after.reactions, added.reactions);

  store.saveNow();
  const file = path.join(store.dataDir, 'rooms', `${dm.id}.json`);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  const saved = onDisk.find((m) => m.id === msg.id);
  assert.deepEqual(saved.reactions, { '👍': ['user'], '🎉': ['bot:b1'] });

  // 重开一个 store 读同一份数据：老消息/带表态消息都要平滑读出
  const { Store } = await import(src('store.js'));
  const reopened = new Store({ dataDir: store.dataDir });
  assert.deepEqual(
    reopened.getMessage(dm.id, msg.id)?.reactions,
    { '👍': ['user'], '🎉': ['bot:b1'] },
  );
});

await test('DM 表态：给下一轮留一句提示，取走即清', () => {
  store.takeReactionNotes(dm.id, chief.id); // 清掉之前的
  store.toggleReaction(dm.id, msg.id, { emoji: '🔥', actorId: 'user', mode: 'add' });
  assert.deepEqual(store.takeReactionNotes(dm.id, chief.id), ['🔥']);
  assert.deepEqual(store.takeReactionNotes(dm.id, chief.id), [], '只提示一次');
});

await test('DM 表态：点了又取消，待提示同步撤回；回执带规范化 emoji', () => {
  store.takeReactionNotes(dm.id, chief.id);
  // 先确保这条消息上没有用户的 👍
  store.toggleReaction(dm.id, msg.id, { emoji: '👍', actorId: 'user', mode: 'remove' });
  store.takeReactionNotes(dm.id, chief.id);

  const hit = store.toggleReaction(dm.id, msg.id, {
    emoji: ' 👍 ',
    actorId: 'user',
    mode: 'add',
  });
  assert.equal(hit.emoji, '👍', '回执里的 emoji 要规范化');
  assert.deepEqual(store.takeReactionNotes(dm.id, chief.id), ['👍']);

  store.toggleReaction(dm.id, msg.id, { emoji: '👍', actorId: 'user', mode: 'add' });
  store.toggleReaction(dm.id, msg.id, { emoji: '👍', actorId: 'user', mode: 'remove' });
  assert.deepEqual(
    store.takeReactionNotes(dm.id, chief.id),
    [],
    '取消表态后不能再留着待提示',
  );
});
// ---------------------------------------------------------------- Bot 表态

await test('react_message：选目标（不指向自己）并广播', async () => {
  const events = [];
  const bus = { emit: (kind, payload) => events.push(payload) };
  const room = store.createGroup({ name: '表态测试组', botIds: [chief.id], leadBotId: chief.id });
  const userMsg = store.appendMessage({
    roomId: room.id,
    authorType: 'user',
    authorName: '我',
    text: '这个方案行不行',
  });
  const tools = buildReactionTools({ runner: {}, roomId: room.id, botId: chief.id, store, bus });
  const tool = tools.find((t) => t.name === 'react_message');
  assert.ok(tool, '工具必须注册');
  assert.match(tool.description, /👍/);

  const target = resolveReactionTarget({ store, roomId: room.id, botId: chief.id });
  assert.equal(target.id, userMsg.id, '默认选最新一条别人的消息');

  // 显式 messageId
  const result = await tool.execute('call-1', { emoji: '🔥', messageId: userMsg.id });
  assert.equal(result.isError, undefined);
  assert.deepEqual(store.getMessage(room.id, userMsg.id).reactions, { '🔥': [`bot:${chief.id}`] });
  const broadcast = events.find((e) => e.t === 'msg.reactions');
  assert.equal(broadcast.actorId, `bot:${chief.id}`);
  assert.equal(broadcast.added, true);

  // 非法表情 → 工具报错，不落库
  const bad = await tool.execute('call-2', { emoji: '收到', messageId: userMsg.id });
  assert.equal(bad.isError, true);

  // 自己的消息不能当目标
  const own = store.appendMessage({ roomId: room.id, authorType: 'bot', authorId: chief.id, authorName: chief.name, text: '我说的' });
  assert.equal(
    reactToTriggerMessage({ store, roomId: room.id, botId: chief.id, emoji: '👍', messageId: own.id }),
    null,
  );
});

await test("★ target='user'：表情点给用户那条，而不是房间里最新的同事消息", async () => {
  const events = [];
  const bus = { emit: (kind, payload) => events.push(payload) };
  const lead2 = store.createBot({ name: '表态负责人', persona: 't' });
  const room = store.createGroup({ name: '指向测试组', botIds: [lead2.id], leadBotId: lead2.id });
  const userMsg = store.appendMessage({
    roomId: room.id, authorType: 'user', authorName: '我', text: '这版我觉得挺好',
  });
  // 之后同事又说了一句：默认 target 会点给同事
  const peerMsg = store.appendMessage({
    roomId: room.id, authorType: 'bot', authorId: lead2.id, authorName: lead2.name, text: '我也觉得',
  });
  const mine = store.createBot({ name: '旁观成员', persona: 't' });

  assert.equal(
    resolveReactionTarget({ store, roomId: room.id, botId: mine.id }).id,
    peerMsg.id,
    '默认取房间最新一条"别人发的"（这里恰好是同事那条）',
  );
  // 让最新一条变成别人（另一个 bot）的，默认就会指向它，而 'user' 仍指向用户
  const other = store.createBot({ name: '另一个同事', persona: 't' });
  const otherMsg = store.appendMessage({
    roomId: room.id, authorType: 'bot', authorId: other.id, authorName: other.name, text: '我这边也 ok',
  });
  assert.equal(
    resolveReactionTarget({ store, roomId: room.id, botId: mine.id }).id !== userMsg.id,
    true,
    '默认目标已经变成同事那条',
  );
  assert.equal(
    resolveReactionTarget({ store, roomId: room.id, botId: mine.id, target: 'user' }).id,
    userMsg.id,
    '★ target=user 必须精准命中用户那条',
  );

  const tools = buildReactionTools({ runner: {}, roomId: room.id, botId: mine.id, store, bus });
  const tool = tools.find((t) => t.name === 'react_message');
  const res = await tool.execute('call-user', { emoji: '👍', target: 'user' });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /用户那条消息/);
  assert.deepEqual(store.getMessage(room.id, userMsg.id).reactions, { '👍': [`bot:${mine.id}`] });
  assert.equal(store.getMessage(room.id, otherMsg.id).reactions, undefined, '不能点到同事身上');
});

await test('isReactionOnlySteps：只有成功的 react_message 才算纯表态', () => {
  assert.equal(isReactionOnlySteps([{ tool: 'react_message', status: 'done' }]), true);
  assert.equal(isReactionOnlySteps([
    { tool: 'react_message', status: 'done' },
    { tool: 'react_message', status: 'done' },
  ]), true);
  assert.equal(isReactionOnlySteps([]), false, '什么都没做不是纯表态');
  assert.equal(isReactionOnlySteps(null), false);
  assert.equal(isReactionOnlySteps([{ tool: 'react_message', status: 'failed' }]), false, '失败不算');
  assert.equal(isReactionOnlySteps([
    { tool: 'react_message', status: 'done' },
    { tool: 'read', status: 'done' },
  ]), false, '中间读了文件就不是纯表态');
});

await test('群聊单表情回复：命中就转表态并删占位气泡（源码接线）', () => {
  const source = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'src', 'runner', 'group-orchestrator.js'),
    'utf8',
  );
  assert.match(source, /parseSingleEmojiReaction\(passText\)/);
  assert.match(source, /reactToTriggerMessage\(\{ store: runner\.store/);
  assert.match(source, /runner\.store\.deleteMessage\(roomId, res\.messageId\)/);
});

// ---------------------------------------------------------------- HTTP + WS

const runner = {
  store,
  bus: store.bus,
  modelLabel: () => 'test',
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
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const { token } = store.addDevice('表态测试机');

function request(pathname, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {
      authorization: `Bearer ${token}`,
      'x-orbis-client': 'test',
      ...(body ? { 'content-type': 'application/json' } : {}),
    };
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers },
      (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => {
          let json = {};
          try {
            json = JSON.parse(text);
          } catch {
            /* 非 JSON */
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

const room2 = store.createGroup({ name: 'HTTP 表态组', botIds: [chief.id], leadBotId: chief.id });
const msg2 = store.appendMessage({
  roomId: room2.id,
  authorType: 'user',
  authorName: '我',
  text: '点个赞试试',
});

await test('HTTP POST reactions：加/取消/广播/非法与不存在', async () => {
  const events = [];
  const listener = (event) => {
    if (event?.t === 'msg.reactions') events.push(event);
  };
  store.bus.on('event', listener);

  const pathname = `/api/rooms/${room2.id}/messages/${msg2.id}/reactions`;
  const first = await request(pathname, { method: 'POST', body: { emoji: '👍' } });
  assert.equal(first.status, 200);
  assert.equal(first.json.added, true);
  assert.deepEqual(first.json.reactions, { '👍': ['user'] });
  assert.equal(events.length, 1);
  assert.equal(events[0].actorId, 'user');
  assert.equal(events[0].msgId, msg2.id);

  const second = await request(pathname, { method: 'POST', body: { emoji: '👍' } });
  assert.equal(second.status, 200);
  assert.equal(second.json.added, false);
  assert.deepEqual(second.json.reactions, {});

  const badEmoji = await request(pathname, { method: 'POST', body: { emoji: '收到' } });
  assert.equal(badEmoji.status, 400);
  assert.equal(badEmoji.json.code, 'BAD_EMOJI');

  const missing = await request(
    `/api/rooms/${room2.id}/messages/m_missing/reactions`,
    { method: 'POST', body: { emoji: '👍' } },
  );
  assert.equal(missing.status, 404);

  const missingRoom = await request(`/api/rooms/r_missing/messages/${msg2.id}/reactions`, {
    method: 'POST',
    body: { emoji: '👍' },
  });
  assert.equal(missingRoom.status, 404);

  store.bus.off?.('event', listener);
});

server.close();

for (const result of results) {
  console.log(`${result.ok ? '✓' : '✗'} ${result.name}${result.ok ? '' : ' —— ' + result.err}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n表态：${results.length - failed}/${results.length} 通过`);
if (failed) process.exitCode = 1;
