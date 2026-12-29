/**
 * 主 Bot 用 update_bot 给同事挂 MCP、换模型、调思考强度：新配置从下一句起生效，
 * 聊过的（会话文件、消息）和记忆一样都不能少。
 *   node tests/mcp-attach-keeps-memory.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-mcp-keep-'));
Object.assign(process.env, {
  ORBIS_HOME: root, PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0',
});
globalThis.fetch = () => {
  throw new Error('测试期间不允许联网');
};

const { store } = await import('../src/store.js');
const { PiRunner } = await import('../src/pi-runner.js');
const { modelGroups } = await import('../src/model-groups.js');
const { buildChiefTools } = await import('../src/tools.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const chief = store.mainBot();
const bot = store.createBot({ name: '记忆测试员', persona: '测试' });
const room = store.ensureDm(bot.id);
const key = `${room.id}:${bot.id}`;
const runner = new PiRunner();
const updateBot = buildChiefTools({ runner, health: null, roomId: store.ensureDm(chief.id).id, botId: chief.id })
  .find((tool) => tool.name === 'update_bot');

/** 之前聊过的样子：开着的会话、会话文件、记忆、消息。 */
store.setSessionFile(room.id, bot.id, path.join(root, 'sessions', 'old-session.jsonl'));
store.editMemory(room.id, bot.id, { notes: '先说结论' });
store.setMemorySummary(room.id, bot.id, { text: '之前聊过净值核对', lastId: 'm1', count: 3 });
store.appendMessage({ roomId: room.id, authorType: 'user', authorName: '我', text: '先核一遍持仓', status: 'done' });
const kept = () => structuredClone({
  file: store.sessionFileFor(room.id, bot.id), memory: store.memorySummaryFor(room.id, bot.id), messages: store.listMessages(room.id),
});

/** 改一样东西，看聊过的和记忆还在不在、会话是不是等着按新配置重开。 */
async function change(patch) {
  const entry = { busy: false, dispose() {} };
  runner.sessions.set(key, entry);
  const before = kept();
  const out = await updateBot.execute('call', { botId: bot.id, ...patch });
  assert.match(out.content[0].text, /已更新/, out.content[0].text);
  assert.deepEqual(kept(), before);
  assert.equal(entry.reloadPending ?? !runner.sessions.has(key), true, '下一句要用新配置');
}

await test('挂 MCP', async () => {
  const added = store.addMcpServer({ name: 'r2mcp-test', type: 'stdio', command: 'r2mcp', args: [], enabled: false });
  store.updateMcpServer(added.server.id, { enabled: true });
  await change({ mcpServers: ['r2mcp-test'] });
  assert.deepEqual(store.mcpServersFor(bot.id).map((one) => [one.name, one.enabled]), [['r2mcp-test', true]]);
});

await test('换模型', async () => {
  const { group } = modelGroups.upsert({ name: '测试组', baseUrl: 'https://example.test/v1', api: 'openai-completions', models: ['other'], apiKey: 'k' });
  const slug = group.slugFor('other');
  runner.resolveModel = (want) => (want === slug ? { provider: 'p', id: 'other' } : null);
  await change({ model: slug });
  assert.equal(store.getBot(bot.id).model, slug);
});

await test('调思考强度', async () => {
  await change({ thinking: 'low' });
  assert.equal(store.getBot(bot.id).thinking, 'low');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);

clearTimeout(store.saveTimer);
fs.rmSync(root, { recursive: true, force: true });
process.exitCode = failed.length ? 1 : 0;
