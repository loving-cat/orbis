/**
 * 真 SDK 会话回归，使用 pi-ai 内置 faux 流，不连接模型服务。
 *   node tests/sdk-session-isolation.mjs
 * 覆盖从 Orbis 建会话到下一次发给模型的上下文，分别检查落盘与纯内存通道。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-sdk-isolation-'));
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'),
  ORBIS_HOME: path.join(root, 'data'), ORBIS_WORKSPACE: path.join(root, 'workspace'),
  ORBIS_PROBE: '0', ORBIS_EXTENSIONS: '0', ORBIS_MCP: '0', ORBIS_SKILLS: '0',
  ORBIS_AUTO_COMPACT: '1', ORBIS_COMPACT_AT_PERCENT: '0.6',
});
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
fs.mkdirSync(process.env.ORBIS_WORKSPACE);
let networkAttempts = 0;
function blockNetwork() {
  networkAttempts++;
  throw new Error('离线会话测试禁止联网');
}
globalThis.fetch = blockNetwork;
net.Socket.prototype.connect = blockNetwork;

const { createFauxCore, fauxAssistantMessage } = await import('@earendil-works/pi-ai/providers/faux');
const { DefaultResourceLoader } = await import('@earendil-works/pi-coding-agent');
const { config } = await import('../src/config.js');
const { createStore } = await import('../src/store.js');
const { createSessionBuilder } = await import('../src/session-factory.js');
const { estimateUsagePercent, readContext } = await import('../src/context-budget.js');

const sessionsDir = path.join(config.dataDir, 'sessions');
const model = { id: 'demo', contextWindow: 128000, maxTokens: 2048 };
const directMemory = 'DM_MEMORY_741';
const teamMemory = 'TEAM_MEMORY_541';
const store = createStore({ config });
const a = store.createBot({ name: '甲', model: 'offline/demo' });
const b = store.createBot({ name: '乙', model: 'offline/demo' });
store.updateBot(a.id, { keepRecentTokens: 128 });
store.updateBot(b.id, { keepRecentTokens: 256 });
const dm = store.ensureDm(a.id);
const group = store.createGroup({ name: '测试组', botIds: [a.id, b.id], leadBotId: a.id });
store.setMemorySummary(dm.id, a.id, { text: directMemory, manual: true });
store.setMemorySummary(group.id, a.id, { text: teamMemory, manual: true });

const lanes = [
  { room: dm.id, bot: a.id, tag: 'DM_A', compact: 'manual' },
  { room: group.id, bot: a.id, tag: 'GROUP_A', compact: 'threshold' },
  { room: group.id, bot: b.id, tag: 'GROUP_B' },
];
const files = new Map();

// 同群成员共享团队记忆，原文和压缩摘要始终按 (room, bot) 隔离。独立评审看不到记忆。
function checkContext(body, lane, critic, persisted) {
  const { room, tag } = lane;
  assert.equal(body.includes(directMemory), room === dm.id && !critic, tag + ' 私聊记忆');
  assert.equal(body.includes(teamMemory), room === group.id && !critic, tag + ' 群记忆');
  for (const other of lanes) {
    if (other === lane && persisted) continue;
    assert.ok(!body.includes('HISTORY_' + other.tag), tag + ' 收到其他会话原文 ' + other.tag);
    assert.ok(!body.includes('SUMMARY_' + other.tag), tag + ' 收到其他会话摘要 ' + other.tag);
  }
}

async function withSession(current, lane, options, run) {
  const faux = createFauxCore({ provider: 'offline', models: [model] });
  const requests = [];
  const modelRuntime = {
    hasConfiguredAuth: () => true,
    getModel: (_, id) => faux.getModel(id),
    streamSimple(selected, ctx, opts) {
      requests.push(JSON.stringify(ctx.messages));
      return faux.streamSimple(selected, ctx, opts);
    },
  };
  const runner = {
    store: current, model: faux.getModel(), modelRuntime, config,
    resourceLoaderFactory: (defaults) => new DefaultResourceLoader({ ...defaults, noContextFiles: true }),
  };
  const build = createSessionBuilder({ runner, resolveModel: () => runner.model, modelLabel: () => 'offline/demo' });
  const { session } = await build(lane.room, lane.bot, options);
  const reply = (text) => faux.appendResponses([fauxAssistantMessage(text)]);
  async function prompt(text) {
    const index = requests.length;
    reply('已收到');
    await session.prompt(text);
    const body = requests[index];
    assert.ok(body?.includes(text), lane.tag + ' 没有发出本轮请求');
    checkContext(body, lane, options.criticLane, session.sessionFile);
    return body;
  }
  try {
    await run(session, prompt, reply);
  } finally {
    session.dispose();
  }
}

async function seed(lane) {
  await withSession(store, lane, {}, async (session, prompt, reply) => {
    const settings = session.settingsManager;
    assert.equal(settings.getCompactionSettings(session.model).keepRecentTokens, lane.bot === a.id ? 128 : 256);
    files.set(lane.tag, session.sessionFile);
    await prompt('HISTORY_' + lane.tag + '旧材料'.repeat(600));
    const tokens = readContext(session).tokens;
    assert.ok(tokens > 0);
    if (!lane.compact) return;
    // 用首轮实测占用设阈值，第二轮追加的材料足以触发自动压缩。
    if (lane.compact === 'threshold') {
      const budget = { reserveTokens: model.contextWindow - tokens - 256 };
      settings.applyOverrides({ compaction: { modelOverrides: { 'offline/demo': budget } } });
    }
    const events = [];
    const off = session.subscribe((event) => {
      if (event.type === 'compaction_start') reply('SUMMARY_' + lane.tag);
      if (event.type.startsWith('compaction_')) events.push(event);
    });
    await prompt('近期材料'.repeat(1200));
    if (lane.compact === 'manual') await session.compact();
    off();
    assert.deepEqual(events.map((e) => e.type), ['compaction_start', 'compaction_end']);
    assert.equal(events[1].reason, lane.compact);
    assert.ok(events[1].result?.summary.includes('SUMMARY_' + lane.tag));
    assert.equal(readContext(session).percent, null);
    assert.ok(estimateUsagePercent(session) > 0);
  });
}

function snapshot() {
  return fs.readdirSync(sessionsDir).sort().map((name) => [name, fs.readFileSync(path.join(sessionsDir, name))]);
}

let reopened;
try {
  for (const lane of lanes) await seed(lane);
  assert.equal(new Set(files.values()).size, lanes.length);
  store.dispose();
  reopened = createStore({ config });
  for (const lane of lanes) {
    const file = files.get(lane.tag);
    assert.equal(reopened.sessionFileFor(lane.room, lane.bot), file);
    await withSession(reopened, lane, {}, async (session, prompt) => {
      assert.equal(session.sessionFile, file);
      assert.equal(session.sessionManager.getSessionDir(), sessionsDir);
      const body = await prompt('重开后继续');
      assert.ok(body.includes((lane.compact ? 'SUMMARY_' : 'HISTORY_') + lane.tag), lane.tag + ' 未恢复');
      if (lane.compact) assert.ok(!body.includes('HISTORY_' + lane.tag), '压缩后仍携带被替换的原文');
      assert.ok(readContext(session).tokens > 0);
    });
  }
  const before = snapshot();
  assert.equal(before.length, lanes.length);
  const lead = lanes[1];
  for (const options of [
    { talkLane: true }, { criticLane: true },
    { cloneId: 'probe', persist: false }, { modelOverride: 'offline/demo', persist: false },
  ]) {
    await withSession(reopened, lead, options, async (session, prompt) => {
      assert.ok(!session.sessionFile, '临时会话打开了主会话文件');
      await prompt('临时会话');
      assert.equal(session.messages.at(-1).stopReason, 'stop');
    });
    assert.equal(reopened.sessionFileFor(lead.room, lead.bot), files.get(lead.tag));
  }
  assert.deepEqual(snapshot(), before, '临时会话写入了主会话目录');
  assert.equal(networkAttempts, 0);
  console.log('✓ sdk-session-isolation：私聊与群记忆、双 Bot、主动和自动压缩、重开、四条临时通道');
} finally {
  (reopened ?? store).dispose();
  fs.rmSync(root, { recursive: true, force: true });
}
