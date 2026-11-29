/**
 * Bot 改名/改人设的全队同步（P0 体验）：
 *   node tests/bot-rename-sync.mjs
 *
 * 守两件事：
 *   1. 改名 / 人设 / 签名 / 技能变更会触发 reloadSessionForBot（重建内存会话
 *      套新 systemPrompt），但**绝不** reset 清空历史；
 *   2. 群聊提示词里未读记录的发言人按 authorId 现查最新名字 —— 刚改完名时，
 *      旧 authorName 快照不会继续出现在同事称呼里。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rename-sync-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
  ORBIS_TASK_INTAKE: '0',
});
for (const d of [process.env.ORBIS_HOME, process.env.ORBIS_WORKSPACE, process.env.PI_CODING_AGENT_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}
globalThis.fetch = () => { throw new Error('测试期间不允许联网'); };

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { createBotService } = await import(src('services/bot-service.js'));
const { composeGroupPrompt } = await import(src('group-prompt.js'));

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const reloaded = [];
const reset = [];
const runner = {
  reloadSessionForBot: (id) => reloaded.push(id),
  resetSessionForBot: (id) => reset.push(id),
  health: null,
  model: {},
  resolveModel: () => ({}),
  availableModels: [],
};
const service = createBotService({ store, runner });

const lead = store.createBot({ name: 'Arill', persona: '旧人设', tagline: '旧签名' });
const peer = store.createBot({ name: '同事', persona: '' });
const room = store.createGroup({ name: '测试部门', botIds: [lead.id, peer.id], leadBotId: lead.id });

test('★ 改名触发 reloadSessionForBot，绝不 reset 历史', () => {
  const r = service.bots.update(lead.id, { name: '新主控' });
  assert.equal(r.ok, true);
  assert.deepEqual(reloaded, [lead.id], '改名必须热重载内存会话');
  assert.deepEqual(reset, [], '改名不能走 reset（会清空历史）');
  assert.equal(store.getBot(lead.id).name, '新主控');
});

test('★ 人设 / 签名 / 技能变更同样热重载', () => {
  reloaded.length = 0;
  service.bots.update(lead.id, { persona: '新人设' });
  service.bots.update(lead.id, { tagline: '新签名' });
  service.bots.update(lead.id, { skills: [] });
  assert.deepEqual(reloaded, [lead.id, lead.id, lead.id]);
  assert.deepEqual(reset, []);
});

test('★ composeGroupPrompt：未读记录里的发言人用最新名字，不用旧快照', () => {
  const fresh = [
    { authorType: 'bot', authorId: lead.id, authorName: 'Arill', text: '我已经改好了。', keepFull: true },
    { authorType: 'user', authorName: '用户', text: '继续', keepFull: true },
  ];
  const prompt = composeGroupPrompt(room, store.getBot(peer.id), fresh, {
    members: [store.getBot(lead.id), store.getBot(peer.id)],
    leadId: lead.id,
  });
  assert.ok(prompt.includes('新主控: 我已经改好了。'), prompt);
  assert.equal(prompt.includes('Arill: 我已经改好了。'), false, '旧快照名字不该再出现');
});

test('查不到最新名字（已删 Bot）才回落到消息里的 authorName', () => {
  const fresh = [
    { authorType: 'bot', authorId: 'b_gone', authorName: '离职同事', text: '我先跑了。', keepFull: true },
  ];
  const prompt = composeGroupPrompt(room, store.getBot(peer.id), fresh, {
    members: [store.getBot(lead.id), store.getBot(peer.id)],
    leadId: lead.id,
  });
  assert.ok(prompt.includes('离职同事: 我先跑了。'), prompt);
});

for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`bot-rename-sync：${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(fixture, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
