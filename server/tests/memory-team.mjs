/**
 * 群聊团队记忆「一个群一份」的回归。
 *   node tests/memory-team.mjs
 *
 *   1. 群里两个成员读到的是同一份记录；私聊仍按 bot 各一份；
 *   2. 房间不存在时回退到 per-bot 键（不猜）；
 *   3. 旧 per-bot 记录一次性提升：人工优先，其次最新；提升只做一次，清空后不复活；
 *   4. 编辑（PUT）与全量刷新（POST /refresh 的 full 分支）都让全群会话重建；
 *   5. 重置单个成员（resetSessionForBot）不清团队记忆；
 *   6. N 个成员轮流触发总结只跑一次（单飞键是记忆键）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.ORBIS_HOME = path.join(process.cwd(), 'data', '_unit_test_memory_team');
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true });

const { store } = await import('../src/store.js');
const { memoryKeyFor, reloadMemorySessions } = await import('../src/memory-persistence.js');
const { summarizeMemory } = await import('../src/runner/memory-compactor.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.stack || err?.message || String(err) });
  }
}

let seq = 0;
function group() {
  seq += 1;
  const lead = store.createBot({ name: `团队组长${seq}`, persona: '统筹' });
  const dev = store.createBot({ name: `团队开发${seq}`, persona: '写代码' });
  const room = store.createGroup({ name: `团队记忆组${seq}`, botIds: [lead.id, dev.id], leadBotId: lead.id });
  return { lead, dev, room };
}

await test('群里两个成员共用一份；私聊仍按 bot', () => {
  const { lead, dev, room } = group();
  store.setMemorySummary(room.id, lead.id, { text: '用户要离线工具', at: 1 });
  assert.equal(store.memorySummaryFor(room.id, dev.id)?.text, '用户要离线工具', '另一个成员要读到同一份');
  assert.equal(memoryKeyFor(store.state, room.id, dev.id), `${room.id}:team`);
  const dm = store.ensureDm(dev.id);
  store.setMemorySummary(dm.id, dev.id, { text: '私聊记忆', at: 1 });
  assert.equal(memoryKeyFor(store.state, dm.id, dev.id), `${dm.id}:${dev.id}`);
  assert.equal(store.memorySummaryFor(dm.id, dev.id)?.text, '私聊记忆');
});

await test('房间不存在：回退到 per-bot 键', () => {
  assert.equal(memoryKeyFor(store.state, 'r_missing', 'b_x'), 'r_missing:b_x');
  assert.equal(memoryKeyFor(null, 'r_missing', 'b_x'), 'r_missing:b_x');
});

await test('旧记录一次性提升：人工优先、其次最新；只提升一次，清空后不复活', () => {
  const { lead, dev, room } = group();
  // 模拟升级前的 per-bot 存法（直接写 state，绕过新键）
  store.state.memorySummaries[`${room.id}:${lead.id}`] = { text: '较新的自动摘要', at: 200 };
  store.state.memorySummaries[`${room.id}:${dev.id}`] = { text: '用户改过的人工版', at: 100, manual: true };
  assert.equal(store.memorySummaryFor(room.id, lead.id)?.text, '用户改过的人工版', '人工记录优先提升');
  assert.ok(store.state.memorySummaries[`${room.id}:${lead.id}`], '旧键原地保留（便于回滚）');
  store.clearMemorySummary(room.id, dev.id);
  assert.equal(store.memorySummaryFor(room.id, lead.id), null, '清空团队记忆后，旧副本不能被再次提升复活');
  const other = group();
  store.state.memorySummaries[`${other.room.id}:${other.lead.id}`] = { text: '旧A', at: 1 };
  store.state.memorySummaries[`${other.room.id}:${other.dev.id}`] = { text: '旧B', at: 2 };
  assert.equal(store.memorySummaryFor(other.room.id, other.lead.id)?.text, '旧B', '都是自动的就取最新');
});

await test('重置单个成员不清团队记忆；重置整个房间才清', () => {
  const { lead, dev, room } = group();
  store.setMemorySummary(room.id, lead.id, { text: '团队结论', at: 1 });
  store.clearMemorySummariesForBot(dev.id);
  assert.equal(store.memorySummaryFor(room.id, lead.id)?.text, '团队结论');
  store.clearMemorySummariesForRoom(room.id);
  assert.equal(store.memorySummaryFor(room.id, lead.id), null);
});

await test('改了记忆：群让全群会话重建，私聊只重建这个 bot', () => {
  const { lead, dev, room } = group();
  const sessions = new Map([
    [`${room.id}:${lead.id}`, { busy: false }],
    [`${room.id}:${dev.id}`, { busy: false }],
    [`${room.id}:${dev.id}#clone_x`, { busy: false }],
    [`r_other:${dev.id}`, { busy: false }],
  ]);
  let botReloads = 0;
  const runner = { sessions, reloadSessionForBot: () => { botReloads += 1; return 1; } };
  assert.equal(reloadMemorySessions(runner, room, lead.id), 3);
  assert.equal(sessions.get(`${room.id}:${dev.id}`).reloadPending, true, '另一个成员也要重建');
  assert.equal(sessions.get(`r_other:${dev.id}`).reloadPending, undefined, '别的房间不动');
  const dm = store.ensureDm(lead.id);
  reloadMemorySessions(runner, dm, lead.id);
  assert.equal(botReloads, 1, '私聊沿用 reloadSessionForBot');
});

await test('全量刷新（POST /refresh）对群也让全群重建，且 N 个成员只总结一次', async () => {
  const { lead, dev, room } = group();
  store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '用户', text: '目标：只做离线工具，必须离线验收', status: 'done' });
  const sessions = new Map([[`${room.id}:${lead.id}`, { busy: false }], [`${room.id}:${dev.id}`, { busy: false }]]);
  let calls = 0;
  const runner = {
    store, sessions, config: { memoryRecursive: true },
    flushProviderUpdates: () => {},
    withBackgroundSlot: async (_name, fn) => fn(),
    providerUpdates: { withLease: async (fn) => fn({ restrictTo: () => {} }) },
    resolveModel: () => null, model: { provider: 'p', id: 'm' },
    modelRuntime: { completeSimple: async () => { calls += 1; await new Promise((r) => setTimeout(r, 20)); return { role: 'assistant', content: [{ type: 'text', text: '- 只做离线工具' }] }; } },
    reloadSessionForBot: () => assert.fail('群聊不该只重建一个 bot'),
  };
  const [a, b] = await Promise.all([
    summarizeMemory(runner, room.id, lead.id, { force: true }),
    summarizeMemory(runner, room.id, dev.id, { force: true }),
  ]);
  assert.equal(calls, 1, `两个成员同时触发只该总结一次，实际 ${calls} 次`);
  assert.equal(a.text, b.text);
  assert.equal(sessions.get(`${room.id}:${dev.id}`).reloadPending, true, '全量刷新后全群重建');
});

let failed = 0;
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n    ${r.err}`}`);
  if (!r.ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} 通过`);
clearTimeout(store.saveTimer);
fs.rmSync(process.env.ORBIS_HOME, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
