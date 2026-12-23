/** 扩展工具入口和现有策略共同决定权限，验证轮换、只读、单次批准与并发身份。 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-tools-ext-')));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, { ORBIS_HOME: root, ORBIS_WORKSPACE: path.join(root, 'work'),
  PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_PROBE: '0' });
const { store } = await import('../src/store.js');
const { createPolicyExtension } = await import('../src/policy-hook.js');
const { createExtensionTools } = await import('../src/extensions/tool-bindings.js');

const a = store.createBot({ name: '编辑', persona: '写作' });
const b = store.createBot({ name: '审稿', persona: '审阅' });
const rooms = [store.ensureDm(a.id), store.ensureDm(b.id)];
const item = {
  id: 'assets', revision: 1, enabled: true, botIds: [a.id, b.id],
  manifest: { name: '素材库', tools: { find: { title: '查素材', effect: 'read' },
    edit: { title: '登记素材', effect: 'write' }, send: { title: '分享', effect: 'outbound' } } },
};
const registry = { list: () => [item], get: id => id === item.id ? item : null };
const history = [];
let redactions = 0;
const host = {
  redact(id, text) {
    assert.equal(id, 'assets');
    redactions++;
    return text.replaceAll('fixture-value', '[已隐藏]').replaceAll('private'.repeat(12), '[已隐藏]');
  },
  get: () => ({ status: 'running', tools: ['find','edit','send','hidden'].map(name =>
    ({ name, description: '用法', inputSchema: { type: 'object', properties: {} } })) }),
  async call(id, name, input, { caller }) {
    const context = tools.lookupCall(id, caller.callId);
    assert.equal(context.botId, caller.botId);
    history.push({ name, caller, context });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(tools.lookupCall(id, caller.callId).roomId, caller.roomId);
    return { content: [{ type: 'text', text: caller.botName }] };
  },
};
const tools = createExtensionTools({ registry, host, store });
function session(bot, room, lane = false) {
  const bindings = tools.bind({ roomId: room.id, botId: bot.id, isolated: lane, isChief: bot.role === 'main',
    managed: () => null });
  let handler;
  createPolicyExtension({ bot, roomId: room.id, talkLane: lane, extensionTools: bindings }).factory({
    on(name, fn) { if (name === 'tool_call') handler = fn; },
  });
  const invoke = async (name, callId, input = {}) => {
    const toolName = 'ext__assets__' + name;
    const check = await handler({ toolName, toolCallId: callId, input });
    if (check?.block) return check;
    return bindings.tools.find(t => t.name === toolName)?.execute(callId, input);
  };
  return { bindings, invoke };
}

await test('未启用、未分配、隐藏工具、Talk 和评审通道不获得业务能力', () => {
  const chief = store.mainBot();
  const normal = session(chief, store.ensureDm(chief.id));
  assert.equal(normal.bindings.tools.length, 0);
  assert.ok(normal.bindings.guide.includes(a.name));
  assert.equal(session(a, rooms[0], true).bindings.tools.length, 0);
  const enabled = session(a, rooms[0]);
  assert.equal(enabled.bindings.tools.length, 3);
  assert.ok(enabled.bindings.tools.every(t => !t.name.includes('hidden')));
  item.enabled = false;
  assert.equal(enabled.bindings.current(), false);
  assert.equal(session(a, rooms[0]).bindings.tools.length, 0);
  item.enabled = true;
});

await test('同名调用编号并发时，宿主分别记录两位 Bot 的真实房间，模型不能冒充', async () => {
  store.updatePolicy({ dangerous: 'allow' });
  const first = session(a, rooms[0]), second = session(b, rooms[1]);
  await Promise.all([first.invoke('find', 'same', { botId: b.id }), second.invoke('find', 'same')]);
  const [x, y] = history;
  assert.deepEqual([x.caller.botId,y.caller.botId], [a.id,b.id]);
  assert.notEqual(x.caller.callId, y.caller.callId);
  assert.equal(tools.lookupCall(item.id, x.caller.callId), null);
  item.revision++;
  assert.ok((await first.invoke('find','expired')).block);
  assert.equal(history.length, 2);
});

await test('只读只给 read，ask 写入须逐次批准，outbound 只提交待批准动作', async () => {
  store.updatePolicy({ dangerous: 'deny' });
  const readonly = session(a, rooms[0]);
  assert.deepEqual(readonly.bindings.tools.map(t => t.name), ['ext__assets__find']);
  assert.equal((await readonly.invoke('find', 'r')).content[0].text, a.name);
  assert.ok((await readonly.invoke('edit','x')).block);
  store.updatePolicy({ dangerous: 'ask' });
  const active = session(a, rooms[0]);
  const input = { title: '新品海报', tags: ['不回显', '标签'], memo: 'fixture-value', password: '不要记录原始参数' };
  assert.equal(redactions, 0);
  store.grantApproval({ roomId: rooms[0].id, botId: a.id });
  assert.ok((await active.invoke('edit', 'e1', input)).block);
  const pending = store.listApprovals({ roomId: rooms[0].id, status: 'pending' }).at(-1);
  assert.match(pending.summary, /素材库.*登记素材/);
  assert.match(pending.summary, /title=新品海报, tags=\[2 项\]/);
  assert.doesNotMatch(JSON.stringify(pending), /fixture-value|不要记录原始参数|不回显/);
  const afterRequest = redactions;
  assert.ok(afterRequest > 0);
  store.decideApproval(pending.id, { approved: true });
  assert.equal((await active.invoke('edit', 'e2', input)).content[0].text, a.name);
  assert.equal(redactions, afterRequest, '消费已有许可不再生成参数摘要');
  const show = active.bindings.describe('ext__assets__edit').summary;
  assert.doesNotMatch(show({ ['x'.repeat(370) + 'private'.repeat(12)]: '内容' }), /private/);
  assert.doesNotMatch(show({ ['private'.repeat(12)]: '不能显示这个值' }), /不能显示这个值/);
  assert.ok((await active.invoke('edit', 'e3', input)).block);
  assert.equal((await active.invoke('send','s1')).content[0].text, a.name);
});
await test('工具报错时 Bot 看得到具体原因，能据此换个查法', async () => {
  const original = host.call;
  host.call = async () => { throw Error('没有找到「新品海报」，可用分类：海报、短视频'); };
  try {
    const reply = await session(a, rooms[0]).invoke('find', 'lost');
    assert.equal(reply.isError, true);
    assert.equal(reply.content[0].text, '没有找到「新品海报」，可用分类：海报、短视频');
  } finally { host.call = original; }
});
await test('扩展根目录临时不可读时已有句柄失效，普通会话仍能建立并继续对话', () => {
  const first = session(a, rooms[0]);
  const offline = () => { throw Object.assign(Error('unavailable'), { code: 'EACCES' }); };
  const prior = { ...registry };
  registry.list = registry.get = offline;
  try {
    assert.equal(first.bindings.current(), false);
    assert.equal(first.bindings.describe('ext__assets__find'), null);
    const plain = session(a, rooms[0]);
    assert.deepEqual(plain.bindings.tools, []);
    assert.equal(plain.bindings.guide, '');
  } finally { Object.assign(registry, prior); }
});
await test('执行中撤权或中止时，旧调用的回连身份失效，迟到结果不交给模型', async () => {
  store.updatePolicy({ dangerous: 'allow' });
  const original = host.call;
  try {
    for (const cause of ['member', 'policy', 'abort', 'task']) {
      const pending = Promise.withResolvers(), done = Promise.withResolvers();
      const ctl = new AbortController();
      let task = { taskRunId: 'tr_1', revision: 1, attemptId: 'a1' };
      host.call = async (_id, _name, _args, { caller }) => {
        pending.resolve(caller);
        await done.promise;
        return { content: [{ type: 'text', text: '不应回传' }] };
      };
      const current = tools.bind({ roomId: rooms[0].id, botId: a.id, managed: () => task });
      const action = current.tools.find(t => t.name.endsWith('__send'));
      const result = action.execute('revoked', {}, ctl.signal);
      const caller = await pending.promise;
      const ids = rooms[0].botIds;
      if (cause === 'member') rooms[0].botIds = [];
      if (cause === 'policy') store.updatePolicy({ dangerous: 'deny' });
      if (cause === 'abort') ctl.abort();
      if (cause === 'task') task = { ...task, attemptId: 'a2' };
      const context = tools.lookupCall(item.id, caller.callId);
      done.resolve();
      const reply = await result;
      rooms[0].botIds = ids;
      store.updatePolicy({ dangerous: 'allow' });
      assert.equal(context, null, cause);
      assert.equal(reply.isError, true, cause);
      assert.doesNotMatch(JSON.stringify(reply), /不应回传/);
    }
  } finally { host.call = original; }
});
await test('撤回分配后到达的异常不能把业务细节带给旧 Bot', async () => {
  const old = item.botIds, original = host.call;
  const called = Promise.withResolvers(), result = Promise.withResolvers();
  try {
    host.call = async (_id, _name, _params, { caller }) => {
      called.resolve(caller);
      return result.promise;
    };
    const pending = session(a, rooms[0]).invoke('find', 'later');
    const caller = await called.promise;
    item.botIds = [b.id];
    result.reject(Error('未发布活动的客户专属素材'));
    const response = await pending;
    assert.equal(response.isError, true);
    assert.doesNotMatch(JSON.stringify(response), /客户专属素材/);
    assert.match(response.content[0].text, /授权已改变/);
    assert.equal(tools.lookupCall(item.id, caller.callId), null);
  } finally { item.botIds = old; host.call = original; }
});

await test('并发生成的扩展交换文件不自动挂到普通会话，外部注入的快照同样过滤', async () => {
  const { snapshotWorkspace } = await import('../src/change-watch.js');
  const { snapshotImages } = await import('../src/image-watch.js');
  const { collectArtifacts } = await import('../src/artifact-watch.js');
  const work = path.join(root, 'watch');
  for (const dir of ['_extensions/assets', '_Extensions/exports', 'reports']) {
    fs.mkdirSync(path.join(work, dir), { recursive: true });
    for (const name of ['note.md', 'cover.png']) fs.writeFileSync(path.join(work, dir, name), 'sample');
  }
  const snap = snapshotWorkspace(work);
  assert.deepEqual([...snap.keys()].sort(), ['reports/cover.png', 'reports/note.md']);
  assert.deepEqual([...snapshotImages(work).keys()], [path.join(work, 'reports','cover.png')]);
  snap.set('_extensions/assets/note.md', { size: 6, mtime: Date.now() });
  const files = collectArtifacts(work, new Map(), { after: snap });
  assert.deepEqual(files.map(f => f.rel), ['reports/note.md']);
});
store.dispose();
