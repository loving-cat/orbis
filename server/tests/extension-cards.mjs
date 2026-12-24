/** 用真实消息存储、台账、HTTP 和双端 WS 验证卡片与等待清单，不调用用户或外部平台。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import WebSocket from 'ws';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-cards-')));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT'].includes(key.toUpperCase())) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'), ORBIS_HOME: path.join(root, 'home'),
  ORBIS_WORKSPACE: path.join(root, 'work'), ORBIS_PROBE: '0',
});
const { countWaiting, watchCounts } = await import('../src/spaces/counts.js');
const { Store } = await import('../src/store.js');
const { config } = await import('../src/config.js');
const { createExtensionRuntime } = await import('../src/extensions/runtime.js');
const { actionStorage, actionId } = await import('../src/extensions/action-storage.js');
const { transcriptFor } = await import('../src/group-prompt.js');
const { attachWs } = await import('../src/ws.js');
const { createHttpServer } = await import('../src/http.js');
const { Pairing } = await import('../src/pairing.js');
const id = 'library';
const title = '分享素材', name = '素材库', summary = '分享新品图', target = '示例平台 / 官方号';
const phone = { channel: 'device' };
const input = key => ({ type: 'share', key, summary, target, payload: { text: '不应公开的完整内容' } });
const source = path.join(root, 'src');
fs.mkdirSync(source);
fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify({
  id, name, main: 'main.mjs', protocol: 1, version: '1.0.0', actions: { share: { title } },
  settings: { account: { title: '账号', type: 'string' } },
}));
fs.writeFileSync(path.join(source, 'main.mjs'),
  "import { defineExtension } from 'orbis-agent/extension';" +
  "defineExtension({actions:{share:{async execute(){return {status:'done', url:'https://example.org/done'}}}}});");

async function setup(t, install = true) {
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(root, 'case-')));
  const cfg = { ...config, workspace: path.join(dataDir, 'workspace'), dataDir };
  const runner = {
    config: cfg, availableModels: [], modelLabel: () => 'fixture', contextUsage: () => ({}),
    sessions: new Map(), isBusy: () => false, modelGroups: { listPublic: () => [] },
  };
  const f = { dataDir, runner };
  const close = async () => {
    await f.runtime?.close();
    f.store?.flushNow();
  };
  t.after(close);
  f.reopen = async (boot = true) => {
    await close();
    runner.bus = new EventEmitter();
    runner.store = f.store = new Store({ config: cfg, bus: runner.bus });
    f.dm = f.store.ensureDm(f.store.mainBot().id);
    runner.extensions = f.runtime = createExtensionRuntime({
      store: f.store, runner, taskHost: {}, currentProxy: async () => '',
    });
    if (boot) await f.runtime.start();
  };
  await f.reopen();
  if (install) await f.runtime.install(source);
  f.records = () => f.runtime.ledger(id);
  f.card = (a, room = f.dm) => f.store.getMessage(room.id, 'ext_' + a.id);
  f.count = (room = f.dm) => f.store.roomSummary(room).unreadCount;
  return f;
}

async function serve(t, f) {
  const server = createHttpServer({ runner: f.runner, pairing: new Pairing() });
  const wss = attachWs(server, { runner: f.runner });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const device = f.store.addDevice('手机').token;
  const computer = f.store.addDevice('旁观端').token;
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    await new Promise(resolve => server.close(resolve));
  });
  async function http(api, body, nonce) {
    const headers = { authorization: 'Bearer ' + device, 'x-orbis-client': 'test', 'content-type': 'application/json' };
    if (nonce) headers['x-orbis-nonce'] = nonce;
    const result = await fetch('http://' + host + api, {
      method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(6000),
    });
    const value = await result.json();
    assert.equal(result.status, 200, value.error);
    return value;
  }
  async function connect(token) {
    const socket = new WebSocket('ws://' + host + '/ws?token=' + token);
    const events = [];
    socket.on('message', raw => events.push(JSON.parse(String(raw))));
    await once(socket, 'message', { signal: AbortSignal.timeout(5000) });
    return events;
  }
  return {
    state: () => http('/api/state'),
    extensions: () => http('/api/extensions'),
    approve: async a => {
      const { nonce } = await http('/api/local-nonce', { purpose: 'mcp' });
      return http('/api/extensions/' + id + '/actions/' + a.id + '/decide', { decision: 'approve' }, nonce);
    },
    connect: () => Promise.all([connect(device), connect(computer)]),
  };
}

await test('操作卡片留在群里，正文可直接读，未读与系统消息分开，不进下一位 Bot 的上下文', async t => {
  const f = await setup(t);
  const group = f.store.createGroup({ name: '项目' });
  f.store.appendMessage({ roomId: group.id, authorType: 'system', text: '普通提示' });
  const a = f.records().submit(input('group'), { roomId: group.id });
  const card = f.card(a, group);
  const context = transcriptFor(group.id, 'other', 30, { store: f.store });
  assert.deepEqual(context.map(m => m.text), ['普通提示']);
  assert.equal(card.authorType, 'system');
  assert.equal(card.authorName, name);
  assert.deepEqual(card.text.split('\n'), ['待批准：' + summary, name + ' · ' + target, '请用新版 App，或在电脑的扩展页处理']);
  assert.deepEqual(card.meta, {
    extensionActionId: a.id, extensionId: id, name, title, target, summary,
    status: 'pending', manual: false, needsUser: true, message: '', url: '', runAt: a.runAt, expiresAt: a.expiresAt,
  });
  assert.equal(f.count(group), 1);
  assert.equal(f.card(a), null);
  f.records().decide(a.id, 'approve', phone);
  assert.equal(f.count(group), 0);
  await f.runtime.enable(id);
  await f.records().tick();
  assert.equal(f.card(a, group).meta.url, 'https://example.org/done');
  assert.equal(f.card(a, group).meta.status, 'done');
  assert.equal(f.store.listMessages(group.id).length, 2);
});

await test('后台动作、隐藏会话都用主控私聊，重启后不重复发，原会话重新显示也不搬卡片', async t => {
  const f = await setup(t);
  const group = f.store.createGroup({ name: '隐藏' });
  f.store.updateRoom(group.id, { hidden: true });
  const a = f.records().submit(input('background'));
  const b = f.records().submit(input('hidden'), { roomId: group.id });
  assert.equal(f.count(), 2);
  assert.equal(f.card(b, group), null);
  const early = await f.runtime.waiting();
  assert.equal(early.length, 2);
  assert.ok(early.every(r => r.roomId === f.dm.id));
  f.store.markRoomRead(f.dm.id);
  f.store.updateRoom(group.id, { hidden: false });
  await f.reopen();
  assert.deepEqual(await f.runtime.waiting(), early);
  assert.equal(f.count(), 0);
  f.records().decide(b.id, 'deny', phone);
  assert.equal(f.card(b).meta.status, 'denied');
  assert.equal(f.card(b, group), null);
  assert.deepEqual((await f.runtime.waiting()).map(r => r.id), [a.id]);
});

await test('先读再批准，更换账号导致重新确认时同一张卡片再次未读，丢失时能补发', async t => {
  const f = await setup(t);
  const a = f.records().submit({ ...input('repeat'), runAt: Date.now() + 120000 }, { roomId: f.dm.id });
  f.store.markRoomRead(f.dm.id);
  f.records().decide(a.id, 'approve', phone);
  await f.runtime.configure(id, { enabled: true, settings: { account: '新账号' } });
  await f.records().tick();
  assert.equal(f.card(a).meta.status, 'pending');
  assert.ok(f.card(a).doneAt > f.dm.lastReadAt);
  assert.equal(f.count(), 1);
  assert.equal(f.store.listMessages(f.dm.id).length, 1);
  f.store.deleteMessage(f.dm.id, 'ext_' + a.id);
  await f.reopen();
  assert.equal(f.card(a).meta.status, 'pending');
  assert.equal(f.count(), 1);
});

await test('删除会话后启动恢复到主控，未读和等待清单指向补发位置，处理完成后不再补发', async t => {
  const f = await setup(t);
  const room = f.store.createGroup({ name: '解散' });
  const a = f.records().submit(input('deleted'), { roomId: room.id });
  f.store.deleteRoom(room.id);
  await f.reopen();
  assert.equal(f.card(a)?.meta.status, 'pending');
  assert.equal((await f.runtime.waiting())[0].roomId, f.dm.id);
  assert.equal(f.count(), 1);
  f.records().decide(a.id, 'deny', phone);
  assert.equal(f.count(), 0);
  f.store.deleteMessage(f.dm.id, 'ext_' + a.id);
  await f.reopen();
  assert.equal(f.card(a), null);
});

await test('hello 声明能力，两台设备都收到动作变化，手机批准时清单和事件的未读归零', async t => {
  const f = await setup(t);
  const api = await serve(t, f);
  const screens = await api.connect();
  for (const view of screens) {
    assert.equal(view[0].capabilities.presence, true);
    assert.equal(view[0].capabilities.extensions, true);
  }
  const a = f.records().submit({ ...input('api'), summary: '画'.repeat(300), target: '号'.repeat(190) });
  const state = await api.state();
  assert.deepEqual(state.extensionActions, [{
    extensionId: id, id: a.id, name, roomId: f.dm.id, summary: '画'.repeat(250),
    status: 'pending', expiresAt: a.expiresAt,
  }]);
  assert.equal(f.card(a).meta.target.length, 120);
  assert.equal(state.rooms.find(r => r.id === f.dm.id).unreadCount, 1);
  assert.ok(!JSON.stringify(state.extensionActions).includes('不应公开'));
  const listed = await api.extensions();
  assert.deepEqual(listed.extensionActions, state.extensionActions, '连上时只读扩展列表，也能拿到同一份清单');
  assert.deepEqual(listed.extensions.map(e => e.id), [id]);
  await api.approve(a);
  const deadline = Date.now() + 3000;
  const decisions = events => events.filter(e => e.t === 'extension.action');
  while (screens.some(view => decisions(view).length < 2) && Date.now() < deadline) await wait(20);
  for (const view of screens) {
    const [pending, approved] = decisions(view);
    assert.deepEqual(pending, { t: 'extension.action', ...state.extensionActions[0], needsUser: true, message: '', unreadCount: 1 });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.roomId, f.dm.id);
    assert.equal(approved.needsUser, false);
    assert.equal(approved.unreadCount, 0);
  }
  assert.deepEqual((await api.state()).extensionActions, []);
});

await test('扩展重复上报同一状态不推送，需要处理的说明变了才推送', async t => {
  const f = await setup(t, false);
  const dir = path.join(root, 'report');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'orbis-extension.json'),
    JSON.stringify({ id: 'report', name: '日报', main: 'main.mjs', protocol: 1, version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'main.mjs'), `import { defineExtension } from 'orbis-agent/extension';
    const steps = [['ok', '1/3'], ['ok', '2/3'], ['attention', '请重新登录'], ['attention', '请重新登录'],
      ['attention', '请换账号'], ['ok', ''], ['ok', '3/3']];
    defineExtension({ async start(ctx) { for (const [state, message] of steps) await ctx.status({ state, message }); } });`);
  const seen = [];
  f.runner.bus.on('event', e => {
    if (e.t === 'extension.changed' && ['ok', 'attention'].includes(e.status)) seen.push(e.status);
  });
  await f.runtime.install(dir, { enabled: true });
  assert.deepEqual(seen, ['attention', 'attention', 'ok']);
  assert.deepEqual(f.runtime.get('report').activity, { state: 'ok', message: '3/3' });
});

await test('启动扫描已卸载扩展，遗留 executing 与损坏项能处理，结案后重启也不再计入', async t => {
  const f = await setup(t);
  const a = f.records().submit(input('interrupted'));
  const bad = f.records().submit(input('broken'));
  const storage = actionStorage({ dataDir: f.dataDir, extensionId: id });
  storage.write({ ...storage.read(a.id), status: 'executing' });
  fs.writeFileSync(path.join(f.dataDir, 'extension-actions', id, bad.id, 'record.json'), '{');
  await f.reopen();
  const rows = await f.runtime.waiting();
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.id === bad.id).roomId, null);
  assert.equal(f.card(bad), null);
  assert.equal(f.card(a).meta.manual, true);
  assert.equal(f.count(), 1);
  await f.runtime.uninstall(id);
  const before = await f.runtime.waiting();
  await f.reopen();
  assert.deepEqual(await f.runtime.waiting(), before);
  assert.equal(before.length, 2);
  assert.equal(f.card(a).meta.name, name);
  f.records().decide(a.id, 'done', phone);
  f.records().decide(bad.id, 'not_done', phone);
  assert.equal(f.count(), 0);
  assert.deepEqual(await f.runtime.waiting(), []);
  await f.reopen();
  assert.deepEqual(await f.runtime.waiting(), []);
});

await test('记录在运行中损坏，用户结案后旧卡片和未读一起撤掉，不用等重启', async t => {
  const f = await setup(t);
  const a = f.records().submit(input('damaged-live'));
  const b = f.records().submit({ ...input('damaged-planned'), runAt: Date.now() + 3600000 });
  f.records().decide(b.id, 'approve', phone);
  for (const item of [a, b]) {
    fs.writeFileSync(path.join(f.dataDir, 'extension-actions', id, item.id, 'record.json'), '{');
    assert.equal(f.records().decide(item.id, 'not_done', phone).status, 'failed');
    assert.equal(f.card(item), null);
  }
  assert.equal(f.count(), 0);
  assert.deepEqual(await f.runtime.waiting(), []);
});

await test('启动时记录被别的程序占用，放开后刷新清单就恢复原来的卡片和摘要', async t => {
  const f = await setup(t);
  const a = f.records().submit(input('locked'));
  const file = path.join(f.dataDir, 'extension-actions', id, a.id, 'record.json');
  const saved = fs.readFileSync(file);
  fs.writeFileSync(file, '');
  await f.reopen();
  const seen = [];
  f.runner.bus.on('event', e => { if (e.t === 'extension.action') seen.push(e); });
  assert.equal((await f.runtime.waiting())[0].status, 'unknown');
  assert.equal(seen.length, 0, '还读不出来时，刷新不重复发事件');
  fs.writeFileSync(file, saved);
  const [row] = await f.runtime.waiting();
  assert.deepEqual([row.status, row.summary, row.roomId], ['pending', summary, f.dm.id]);
  assert.equal(f.card(a).meta.needsUser, true);
  assert.equal(f.count(), 1);
  await f.runtime.waiting();
  assert.deepEqual(seen.map(e => e.status), ['pending']);
  f.records().decide(a.id, 'deny', phone);
  assert.equal(f.card(a).meta.status, 'denied');
});

await test('群在运行中被删，下一次刷新就补到主控私聊，清单不指向已删的会话', async t => {
  const f = await setup(t);
  const group = f.store.createGroup({ name: '临时' });
  const a = f.records().submit(input('gone'), { roomId: group.id });
  f.store.deleteRoom(group.id);
  assert.equal((await f.runtime.waiting())[0].roomId, f.dm.id);
  assert.equal(f.card(a).meta.status, 'pending');
  assert.equal(f.count(), 1);
});

await test('旧 App 的卡片有原因时，也写明去哪里处理', async t => {
  const f = await setup(t);
  const a = f.records().submit({ ...input('reason'), runAt: Date.now() + 120000 });
  f.records().decide(a.id, 'approve', phone);
  await f.runtime.configure(id, { enabled: true, settings: { account: '新账号' } });
  await f.records().tick();
  const lines = f.card(a).text.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[2], /请重新确认.*扩展页处理/);
});

await test('不安装扩展不创建消息，启动时目录损坏也不能把清单误报为空', async t => {
  const f = await setup(t, false);
  const api = await serve(t, f);
  const snapshot = await api.state();
  assert.deepEqual(snapshot.extensionActions, []);
  assert.equal(f.store.listMessages(f.dm.id).length, 0);
  assert.ok(Array.isArray(snapshot.pendingApprovalIds));
  assert.ok(Array.isArray(snapshot.pendingConfirmationIds));
  fs.writeFileSync(path.join(f.dataDir, 'extension-actions'), 'unreadable');
  await f.reopen();
  const next = await serve(t, f);
  assert.ok(!Object.hasOwn(await next.state(), 'extensionActions'));
});

await test('空间待处理数按全量计算：两份扩展共 104 → 103 → 0，重启后相同', async t => {
  const f = await setup(t);
  const other = 'pictures';
  const folder = path.join(root, other);
  fs.mkdirSync(folder);
  fs.copyFileSync(path.join(source, 'main.mjs'), path.join(folder, 'main.mjs'));
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'orbis-extension.json'), 'utf8'));
  fs.writeFileSync(path.join(folder, 'orbis-extension.json'), JSON.stringify({ ...manifest, id: other }));
  await f.runtime.install(folder);
  const reports = [];
  let stop = watchCounts(f.runner, value => reports.push(value.pending));
  t.after(() => stop());
  const records = [];
  for (const ext of [id, other]) {
    for (let i = 0; i < 52; i++) records.push([ext, f.runtime.ledger(ext).submit(input('a-' + i)).id]);
  }
  async function verify(total) {
    const deadline = Date.now() + 6000;
    while (reports.at(-1) !== total && Date.now() < deadline) await wait(25);
    assert.equal(reports.at(-1), total);
    assert.equal((await f.runtime.waiting()).length, Math.min(total, 100));
    stop();
    await f.reopen();
    assert.equal((await countWaiting(f.runner)).pending, total);
    assert.equal((await f.runtime.waiting()).length, Math.min(total, 100));
    stop = watchCounts(f.runner, value => reports.push(value.pending));
  }
  const deny = ([ext, ref]) => f.runtime.ledger(ext).decide(ref, 'deny', phone);
  await verify(104);
  deny(records.pop());
  await verify(103);
  for (const entry of records) deny(entry);
  await verify(0);
});

await test('空间总数不套用审批明细的 200 条上限，已处理和过期确认不算', async t => {
  const f = await setup(t, false);
  // 正常新增审批只保留最近 200 条；历史导入的记录可能更多。
  f.store.state.approvals = Array.from({ length: 202 }, (_, i) => ({
    id: 'approval-' + i, status: i < 201 ? 'pending' : 'approved', createdAt: i,
  }));
  f.store.state.confirmations = [
    { id: 'expired', decision: null, expiresAt: Date.now() - 1000 },
    { id: 'fresh', decision: null, expiresAt: Date.now() + 60000 },
  ];
  const api = await serve(t, f);
  assert.equal((await api.state()).pendingApprovalIds.length, 200);
  assert.equal((await countWaiting(f.runner)).pending, 202);
});

await test('等待清单按创建时间取最新 100 条，过期待批准不占位，清单等待后台扫描结束', async t => {
  const f = await setup(t);
  const storage = actionStorage({ dataDir: f.dataDir, extensionId: id });
  const ids = [], now = Date.now();
  const sample = f.records().submit(input('template'));
  const saved = storage.read(sample.id);
  f.records().decide(sample.id, 'deny', phone);
  for (let i = 0; i < 102; i++) {
    const key = 'many-' + i;
    ids.push(actionId(id, key));
    storage.reserve({ ...saved, key, id: ids.at(-1), createdAt: now - 500 + i,
      expiresAt: i === 101 ? now - 1 : saved.expiresAt }, []);
  }
  await f.reopen(false);
  const api = await serve(t, f);
  const boot = f.runtime.start();
  const first = await api.state();
  await boot;
  assert.deepEqual(first.extensionActions.map(r => r.id), ids.slice(1, 101).reverse());
  assert.deepEqual(first.extensionActions, await f.runtime.waiting());
});

await test('台账先于卡片落盘，启动时按记录结案；没有待办时不重发终态卡片', async t => {
  const f = await setup(t);
  const a = f.records().submit(input('done'));
  const storage = actionStorage({ dataDir: f.dataDir, extensionId: id });
  storage.write({ ...storage.read(a.id), status: 'failed', message: '⚠'.repeat(450) });
  assert.equal(f.card(a).meta.status, 'pending');
  await f.reopen();
  assert.equal(f.card(a).meta.status, 'failed');
  assert.equal(f.card(a).meta.message.length, 300);
  assert.equal(f.count(), 0);
  assert.deepEqual(await f.runtime.waiting(), []);
});

await test('停用中等待批准的卡片到期后，刷新状态时未读和清单一起消失', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = await setup(t);
  const api = await serve(t, f);
  const a = f.records().submit({ ...input('expire'), expiresAt: now + 200 });
  assert.equal(f.count(), 1);
  now += 230;
  const view = await api.state();
  assert.deepEqual(view.extensionActions, []);
  assert.equal(view.rooms.find(r => r.id === f.dm.id).unreadCount, 0);
  assert.equal(f.card(a).meta.status, 'expired');
});

await test('启动读盘期间的用户决定优先，不会被旧投影覆盖', { timeout: 8000 }, async t => {
  const f = await setup(t);
  const a = f.records().submit(input('race'));
  await f.reopen(false);
  const gate = Promise.withResolvers(), scheduled = Promise.withResolvers();
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (dir, ...args) => {
    const result = await readdir(dir, ...args);
    if (dir === path.join(f.dataDir, 'extension-actions', id)) {
      scheduled.resolve();
      await gate.promise;
    }
    return result;
  });
  const boot = f.runtime.start();
  try {
    await scheduled.promise;
    f.records().decide(a.id, 'deny', phone);
  } finally { gate.resolve(); }
  await boot;
  assert.deepEqual(await f.runtime.waiting(), []);
  assert.equal(f.card(a).meta.status, 'denied');
  assert.equal(f.count(), 0);
});
