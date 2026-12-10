/** 群记忆的来源判定、三重材料预算与决策检查点回归。 */
import assert from 'node:assert/strict';
import * as memory from '../src/memory-digest.js';

const {
  buildMemoryDigest, buildMemoryDigestResult, checkpointForDigest, memoryConversation, memoryProgress,
} = memory;
const group = { roomKind: 'group', leadBotId: 'lead' };
const user = (id, text = id) => ({ id, text, authorType: 'user', roomId: 'group' });
const bot = (id, text = id, meta = {}, kind = 'text') => ({
  id, text, meta, kind, roomId: 'group', authorType: 'bot', authorId: 'engineer', authorName: '工程师',
});
const card = (id, meta = {}, text = `确认 ${id}`) => bot(id, text, meta, 'confirmation');
const delegated = (id) => bot(id, '跨部门验收报告', { via: 'message_bot', delegated: true, from: 'lead' }, 'delegated');
const ids = (rows) => rows.map((row) => row.id);
const record = (messages) => {
  const { decisionCheckpoint, lastId, totalTurns } = memoryProgress(messages, null, group);
  return { text: '已有摘要', count: totalTurns, lastId, decisionCheckpoint };
};
let passed = 0;
let failed = 0;
function test(name, run) {
  try {
    run();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`✗ ${name}\n    ${err.stack}`);
  }
}

test('v2.1.3 群内直呼普通成员，游标前的用户消息仍为增量答案提供来源', () => {
  // v2.1.3 写盘形状：meta.text 只是引用文案，re 是用户消息 ID，reFrom 明确为空。
  const request = user('m_request', '@工程师 报出验收结果');
  const answer = bot('m_answer', '验收结果是 31 项通过。', { re: request.id, reFrom: null, text: request.text });
  const all = [request, answer];
  const progress = memoryProgress(all, { text: '已收到验收请求', lastId: request.id, count: 1 }, group);
  assert.deepEqual(ids(progress.conversation), [request.id, answer.id]);
  assert.deepEqual(ids(progress.newMessages), [answer.id]);
  assert.equal(progress.cursorFound, true);
  const digest = buildMemoryDigestResult(progress.newMessages, { ...group, sourceMessages: all });
  assert.equal(digest.text, '工程师：验收结果是 31 项通过。');
  assert.equal(digest.truncated, false);
  assert.equal(buildMemoryDigest(progress.newMessages, { ...group, sourceMessages: all }), digest.text);
});

test('群内协作上的用户决策卡与未读使用相同口径，真正隐藏的卡仍排除', () => {
  const decision = bot('decision', '需要你确认导出', { groupInternal: true }, 'confirmation');
  const hidden = bot('hidden', '成员私聊过程', { internal: true }, 'confirmation');
  const receipt = bot('receipt', '镜像回执', { progress: true }, 'confirmation');
  const rows = [decision, hidden, receipt];
  assert.deepEqual(ids(memoryConversation(rows, group)), ['decision']);
  const saved = record(rows);
  decision.meta.decision = 'denied';
  assert.deepEqual(memoryProgress(rows, saved, group).changedDecisionIds, ['decision']);
});

test('内部标记、父消息和真实投递形状决定来源，引用文案或 delegated 类型不能充当证据', () => {
  const all = [
    user('u'), bot('internal', '派活', { groupInternal: true, groupUserFacing: true }),
    bot('conflict', '内部答复', { re: 'u', reFrom: null, groupInternal: true }),
    bot('wrong-from', '派给同伴', { re: 'u', reFrom: 'peer' }),
    bot('peer-parent', '答同伴', { re: 'internal', reFrom: null }),
    bot('unknown', '无来源', { re: 'absent', reFrom: null, text: '@工程师 报出验收结果' }),
    bot('wrong-room', '跨房引用', { re: 'foreign', reFrom: null }),
    bot('hidden-parent', '引用后台触发', { re: 'hidden-request', reFrom: null }),
    bot('progress', '过程', { progress: true, re: 'u', reFrom: null }),
    bot('fake-mirror', '只有类型', { from: 'lead' }, 'delegated'),
    bot('hidden-card', '内部卡', { internal: true, answer: '已阅' }, 'ask'),
    bot('user-facing', '公开答复', { groupUserFacing: true }),
    { ...bot('lead-reply'), authorId: 'lead' }, delegated('mirror'),
  ];
  const sourceMessages = [...all, { ...user('foreign'), roomId: 'other' }, { ...user('hidden-request'), meta: { internal: true } }];
  assert.deepEqual(ids(memoryConversation(all, { ...group, sourceMessages })), ['u', 'user-facing', 'lead-reply', 'mirror']);
  const result = buildMemoryDigestResult(all, { ...group, sourceMessages });
  assert.equal(result.truncated, false);
  assert.deepEqual(result.selectedIds, ['u', 'user-facing', 'lead-reply', 'mirror']);
});

for (const [pressure, count, padding] of [['条数', 80, 0], ['总字符', 40, 470]]) {
  test(`纯 bot 的默认${pressure}预算为最新交付、待答和已处理结果各留材料`, () => {
    const all = [
      bot('old-delivery', '往期报告', { groupClosing: true }), card('resolved', { decision: 'denied' }),
      delegated('latest-delivery'),
      ...Array.from({ length: count }, (_, i) => card(`open${i}`, {}, `第 ${i} 个待答事项${'长'.repeat(padding)}`)),
    ];
    const digest = buildMemoryDigest(all, group);
    assert.match(digest, /处理结果：已拒绝/);
    assert.match(digest, /工程师：跨部门验收报告/);
    assert.ok(digest.includes(`第 ${count - 1} 个待答事项`));
    assert.ok(digest.length <= 12000 && digest.split('\n').length <= 60);
    const result = buildMemoryDigestResult(all, group);
    assert.equal(result.text, digest);
    assert.equal(result.truncated, true);
    assert.deepEqual(result.selectedIds, ids(all).filter((id) => result.selectedIds.includes(id)));
    assert.ok(result.coveredDecisionIds.includes('resolved'));
  });
}

test('流式游标前的跨部门交付按 ID 去重，旧摘要补一次，结流后释放清单', () => {
  const live = { ...bot('live', ''), status: 'streaming' };
  const old = delegated('old');
  const newest = delegated('new');
  const hidden = { ...delegated('secret'), meta: { ...old.meta, groupInternal: true } };
  const first = memoryProgress([old, live], null, group);
  assert.deepEqual(first.streamMaterialIds, ['old']);
  const legacy = { text: '旧摘要', lastId: live.id, count: 1 };
  const rows = [old, hidden, newest, live];
  assert.deepEqual(ids(memoryProgress(rows, legacy, group).newMessages), ['old', 'new']);
  const next = memoryProgress(rows, { ...legacy, ...first }, group);
  assert.deepEqual(ids(next.newMessages), ['new']);
  assert.deepEqual(next.streamMaterialIds, ['old', 'new']);
  live.status = 'done';
  const stable = memoryProgress(rows, { ...legacy, ...next }, group);
  assert.deepEqual(stable.newMessages, []);
  assert.equal(stable.streamMaterialIds, null);
  assert.equal(memoryProgress(rows, null).streamMaterialIds, null);
});

test('群摘要在普通成员流式回复中取样，原气泡收尾后仅补入公开答复', () => {
  const request = user('request', '@工程师 验收结果？');
  const live = { ...bot('working', '', { re: request.id, reFrom: null }), status: 'streaming' };
  const peer = { ...bot('peer-live', '', { re: request.id, reFrom: null }), status: 'streaming' };
  const rows = [request, live, peer];
  const first = memoryProgress(rows, null, group);
  const saved = { ...first, text: '等待验收结果', count: first.totalTurns };
  Object.assign(live, { status: 'done', text: '公开验收通过' });
  Object.assign(peer, { status: 'done', text: '内部草稿', meta: { ...peer.meta, groupInternal: true } });
  const updated = memoryProgress(rows, saved, group);
  assert.deepEqual(ids(updated.newMessages), [live.id]);
  const result = buildMemoryDigestResult(updated.newMessages, { ...group, sourceMessages: rows });
  assert.match(result.text, /公开验收通过/);
  assert.doesNotMatch(result.text, /内部草稿/);
  assert.deepEqual(memoryProgress(rows, { ...saved, ...updated }, group).newMessages, []);
});

test('62 条用户与交付记录受到真实条数限制，完整小窗与仅过滤内部讨论都没有截短', () => {
  const all = [user('rule'), ...Array.from({ length: 60 }, (_, i) => user(`u${i}`)), delegated('delivery')];
  const result = buildMemoryDigestResult(all, group);
  assert.equal(result.selectedIds.length, 60);
  assert.ok(!result.selectedIds.includes('rule'));
  assert.ok(result.selectedIds.includes('delivery'));
  assert.equal(result.truncated, true);
  const small = [all[0], bot('internal', '过程', { groupInternal: true }), all.at(-1)];
  const complete = buildMemoryDigestResult(small, { ...group, maxMessages: 2 });
  assert.equal(complete.truncated, false);
  assert.deepEqual(complete.selectedIds, ['rule', 'delivery']);
});

test('精确报告单条正文、决策结果、换行及总字符的裁剪，等于预算时完整', () => {
  const all = [user('one', '1234'), user('two', '5678')];
  const whole = '用户：1234\n用户：5678';
  const opts = { ...group, maxMessages: 2, maxCharsPerMessage: 4, maxChars: whole.length };
  const exact = buildMemoryDigestResult(all, opts);
  assert.equal(exact.truncated, false);
  assert.equal(exact.text, whole);
  for (const short of [{ maxMessages: 1 }, { maxCharsPerMessage: 3 }, { maxChars: whole.length - 1 }]) {
    const result = buildMemoryDigestResult(all, { ...opts, ...short });
    assert.equal(result.truncated, true);
    assert.ok(result.text.length <= (short.maxChars ?? opts.maxChars));
  }
  const answer = buildMemoryDigestResult([card('long', { answer: '选乙'.repeat(300) })], group);
  assert.equal(answer.truncated, true);
  assert.match(answer.text, /用户回答：选乙/);
  assert.deepEqual(answer.coveredDecisionIds, ['long']);
  for (const opts of [{ maxMessages: 0 }, { maxChars: 0 }]) {
    const none = buildMemoryDigestResult(all, { ...group, ...opts });
    assert.deepEqual([none.text, none.truncated, none.selectedIds], ['', true, []]);
  }
});

test('小字符预算同时保留用户、交付、待答和改过的结果，截短长问题时仍有拒绝事实', () => {
  const all = [
    user('u', '用户红线' + '甲'.repeat(300)), delegated('delivery'), card('resolved', { decision: 'denied' }, '导出' + '乙'.repeat(300)),
    card('open', {}, '发布时间' + '丙'.repeat(300)),
  ];
  const result = buildMemoryDigestResult(all, { ...group, maxChars: 160, changedDecisionIds: ['resolved'] });
  assert.deepEqual(result.selectedIds, ids(all));
  assert.equal(result.truncated, true);
  for (const fact of ['用户红线', '跨部门验收报告', '发布时间', '处理结果：已拒绝']) assert.ok(result.text.includes(fact), fact);
  assert.ok(result.text.length <= 160);
  assert.deepEqual(result.coveredDecisionIds, ['resolved', 'open']);
});

test('只有无标记的旧负责人发言时，总字符上限允许保留最新一条的部分正文', () => {
  const recent = { ...bot('report', '验收完成' + '。'.repeat(30)), authorId: 'lead' };
  const result = buildMemoryDigestResult([recent], { ...group, maxChars: 12 });
  assert.match(result.text, /验收完成/);
  assert.ok(result.text.length <= 12);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.selectedIds, [recent.id]);
});

test('确认卡有长回答和最终决策时两者都能进材料，预算只显示「已」不能确认已拒绝', () => {
  const both = card('both', { answer: '补充解释'.repeat(200), decision: 'denied' });
  const result = buildMemoryDigestResult([both], group);
  assert.match(result.text, /处理结果：已拒绝/);
  assert.match(result.text, /用户回答：补充解释/);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.coveredDecisionIds, ['both']);
  const only = card('only', { decision: 'denied' }, 'Q');
  const tiny = buildMemoryDigestResult([only], { ...group, maxCharsPerMessage: 9 });
  assert.equal(tiny.coveredDecisionIds.includes(only.id), tiny.text.includes('已拒绝'));
});

test('DM 保持聊天顺序与原字符串末尾裁剪，只报告在预算中出现的行', () => {
  const all = [user('u', '规则'), bot('b', '内部仍是私聊材料', { groupInternal: true }), bot('c', '最新答复')];
  const full = '用户：规则\n工程师：内部仍是私聊材料\n工程师：最新答复';
  const limit = 11;
  assert.equal(buildMemoryDigest(all), full);
  const result = buildMemoryDigestResult(all, { maxChars: limit });
  assert.equal(result.text, full.slice(-limit));
  assert.equal(result.truncated, true);
  assert.deepEqual(result.selectedIds, ['b', 'c']);
  assert.equal(buildMemoryDigestResult(all, { maxChars: full.length }).truncated, false);
  assert.equal(buildMemoryDigestResult(all, { maxCharsPerMessage: 2 }).truncated, true);
  const p = memoryProgress(all, { text: '私聊摘要', count: 1, lastId: 'c' });
  assert.deepEqual(p.newMessages, []);
  assert.deepEqual(p.changedDecisionIds, []);
});

test('同 ID 同毫秒的状态和正文修改以聊天顺序与新消息合并，历史决策不增加轮数', () => {
  const first = { ...bot('a', '哪天发货？', { answer: '周一' }, 'ask'), updatedAt: 100 };
  const second = { ...card('b'), updatedAt: 100 };
  const head = [first, second, user('cursor')];
  const cached = record(head);
  first.meta.answer = '私密回答周四';
  second.meta.decision = 'denied';
  let progress = memoryProgress(head, cached, group);
  assert.deepEqual(progress.changedDecisionIds, ['a', 'b']);
  assert.deepEqual(ids(progress.newMessages), ['a', 'b']);
  assert.equal(progress.totalTurns, cached.count);
  const tail = [...head, user('late'), delegated('delivered')];
  progress = memoryProgress(tail, cached, group);
  assert.deepEqual(ids(progress.newMessages), ['a', 'b', 'late', 'delivered']);
  assert.equal(progress.totalTurns, cached.count + 1);
  const digest = buildMemoryDigestResult(progress.newMessages, { ...group, sourceMessages: tail, changedDecisionIds: progress.changedDecisionIds });
  assert.match(digest.text, /用户回答：私密回答周四/);
  assert.match(digest.text, /处理结果：已拒绝/);
  const decisionCheckpoint = checkpointForDigest(progress, cached.decisionCheckpoint, digest);
  assert.equal(decisionCheckpoint.v, 1);
  assert.deepEqual(decisionCheckpoint.cards.map(([id]) => id), ['a', 'b']);
  for (const [, hash] of decisionCheckpoint.cards) assert.match(hash, /^[\da-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(decisionCheckpoint), /私密|发货|周一|周四|denied/);
  const saved = { ...cached, lastId: progress.lastId, decisionCheckpoint };
  assert.deepEqual(memoryProgress(tail, saved, group).newMessages, []);
  first.text = '哪天开工？';
  assert.deepEqual(memoryProgress(tail, saved, group).changedDecisionIds, ['a']);
});

test('检查点绑定可见卡的语义，不随对象身份、时间戳、清单或卡片排序产生增量', () => {
  const a = card('a', { decision: 'rejected' });
  const b = card('b', { answer: '周五 下午' });
  const hidden = card('hidden', { internal: true });
  const cached = record([a, hidden, b]);
  assert.deepEqual(cached.decisionCheckpoint.cards.map(([id]) => id), ['a', 'b']);
  cached.decisionCheckpoint.cards.reverse();
  const same = [{ ...b, meta: { answer: ' 周五\n下午 ' }, updatedAt: 99 }, { ...a, meta: { decision: 'DENIED' } }, hidden];
  hidden.meta.answer = '内部回复';
  const p = memoryProgress(same, cached, group);
  assert.deepEqual(p.newMessages, []);
  assert.deepEqual(p.changedDecisionIds, []);
  assert.equal(p.totalTurns, cached.count);
  const shrunk = memoryProgress([user('tail')], cached, group);
  assert.equal(shrunk.cursorFound, false);
  assert.deepEqual(shrunk.changedDecisionIds, []);
  assert.deepEqual(shrunk.decisionCheckpoint.cards, []);
  assert.deepEqual(ids(shrunk.newMessages), ['tail']);
});

test('页外只追踪一窗可见卡，已改答的卡按原聊天顺序补进材料并保留轮数', () => {
  const early = [card('old'), card('a'), card('b'), card('hidden', { internal: true }), user('unrelated')];
  const opts = { ...group, earlierMessages: early };
  const rows = [user('cursor'), bot('internal', '回执', { progress: true })];
  const snapshot = memoryProgress(rows, null, opts);
  assert.deepEqual(ids(snapshot.conversation), ['cursor']);
  assert.deepEqual(snapshot.decisionCheckpoint.cards.map(([id]) => id), ['a', 'b']);
  const saved = { ...snapshot, text: '已有摘要', count: snapshot.totalTurns };
  early[1].meta.answer = '周一';
  early[2].meta.decision = 'denied';
  early[3].meta.answer = '内部事项';
  const next = memoryProgress(rows, saved, opts);
  assert.deepEqual(ids(next.newMessages), ['a', 'b']);
  assert.deepEqual(ids(next.conversation), ['a', 'b', 'cursor']);
  assert.equal(next.totalTurns, saved.count);
  assert.doesNotMatch(JSON.stringify(next.decisionCheckpoint), /周一|内部事项/);
});

test('旧摘要及未知版本一次补齐历史已决卡，旧待答卡与随后纯内部讨论保持 fresh', () => {
  const all = [card('done', { decision: 'approved' }), card('open'), user('cursor'), bot('peer', '过程', { groupInternal: true })];
  for (const prior of [undefined, { v: 2, cards: [] }]) {
    const old = { text: '旧摘要', count: 1, lastId: 'cursor', decisionCheckpoint: prior };
    const p = memoryProgress(all, old, group);
    assert.deepEqual(ids(p.newMessages), ['done']);
    assert.deepEqual(p.changedDecisionIds, ['done']);
    const digest = buildMemoryDigestResult(p.newMessages, group);
    const decisionCheckpoint = checkpointForDigest(p, prior, digest);
    assert.deepEqual(decisionCheckpoint.cards.map(([id]) => id), ['done', 'open']);
    assert.deepEqual(memoryProgress(all, { ...old, decisionCheckpoint }, group).newMessages, []);
    assert.deepEqual(memoryProgress(all.slice(1), old, group).newMessages, []);
  }
});

test('一批变更超过可送条数时，只确认本次呈现的状态，后续增量能收完剩余卡', () => {
  const rows = Array.from({ length: 5 }, (_, i) => card(`c${i}`));
  let saved = record(rows);
  rows.forEach((row) => { row.meta.decision = 'denied'; });
  const delivered = new Set();
  for (const remaining of [5, 3, 1]) {
    const p = memoryProgress(rows, saved, group);
    assert.equal(p.changedDecisionIds.length, remaining);
    // 全窗口（手动重整）也要优先未覆盖的变更，不能每次都重新选到同两张「最新」卡。
    const digest = buildMemoryDigestResult(rows, { ...group, maxMessages: 2, changedDecisionIds: p.changedDecisionIds });
    const covered = digest.coveredDecisionIds.filter((id) => p.changedDecisionIds.includes(id));
    assert.equal(covered.length, Math.min(2, remaining));
    for (const id of covered) { assert.ok(!delivered.has(id)); delivered.add(id); }
    saved = { ...saved, decisionCheckpoint: checkpointForDigest(p, saved.decisionCheckpoint, digest) };
  }
  assert.equal(delivered.size, rows.length);
  assert.deepEqual(memoryProgress(rows, saved, group).newMessages, []);
});

test('首次摘要推迟的卡会补齐，模型取样后就地改答仍对保存的检查点可见', () => {
  const rows = [card('a'), card('b'), card('c')];
  const first = memoryProgress(rows, null, group);
  const material = buildMemoryDigestResult(first.newMessages, { ...group, maxMessages: 1 });
  const saved = {
    text: '初次摘要', count: first.totalTurns, lastId: first.lastId,
    decisionCheckpoint: checkpointForDigest(first, null, material),
  };
  assert.deepEqual(saved.decisionCheckpoint.cards.map(([id]) => id), ['c']);
  const deferred = memoryProgress(rows, saved, group);
  assert.deepEqual(deferred.changedDecisionIds, ['a', 'b']);
  const next = buildMemoryDigestResult(deferred.newMessages, group);
  rows[0].meta.answer = '模型返回前改答';
  saved.decisionCheckpoint = checkpointForDigest(deferred, saved.decisionCheckpoint, next);
  const changed = memoryProgress(rows, saved, group);
  assert.deepEqual(changed.changedDecisionIds, ['a']);
  assert.equal(changed.totalTurns, saved.count);
});

console.log(`\n记忆材料与决策检查点：${passed}/${passed + failed} 通过`);
if (failed) process.exitCode = 1;
