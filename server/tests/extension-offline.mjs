/** 用户对台账的处置不依赖于扩展能否启动，卸载后也不能丢失待核对的外发事实。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { confirmUpdate } from './fixtures/extension-update.mjs';
import { test } from 'node:test';
import { createExtensionRegistry } from '../src/extensions/registry.js';
import { createActionLedger } from '../src/extensions/action-ledger.js';
import { createExtensionRuntime } from '../src/extensions/runtime.js';

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-offline-')));
process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const phone = { channel: 'device' };
const payload = { type: 'post', target: '测试平台', summary: '测试发送', payload: { title: 'news' } };
async function fixture() {
  const root = fs.mkdtempSync(path.join(dir, 'case-'));
  const dataDir = path.join(root, 'data'), workspace = path.join(root, 'work');
  const source = path.join(root, 'src'), id = 'media';
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify({
    protocol: 1, id, name: '测试', version: '1.0.0', main: 'main.mjs',
    actions: { post: { title: '发布' } }, engines: { orbis: '~2.2.0' },
  }));
  fs.writeFileSync(path.join(source, 'main.mjs'), 'throw Error("不应启动");');
  const registry = createExtensionRegistry({ dataDir, workspace, version: '2.2.0' });
  await registry.install(source, { enabled: true });
  const cfg = registry.resolve(id);
  const cards = new Map();
  const store = {
    dataDir, desktopSettings: () => ({ allowLocalApproval: false }),
    getRoom: () => ({ id: 'room' }),
    getMessage: (_, key) => cards.get(key),
    updateMessage: (_, key, patch) => cards.set(key, patch),
    appendMessage: msg => cards.set(msg.id, msg),
  };
  const seed = createActionLedger({ dataDir, extensionId: id, actions: cfg.manifest.actions,
    revision: cfg.approvalRevision, scope: cfg.installScope,
    execute: async () => { throw Error('模拟平台超时'); }, check: async () => ({status:'unknown'}) });
  function add(key, extra = {}) {
    const item = seed.submit({ ...payload, key, ...extra }, { roomId: 'room' });
    cards.set('ext_' + item.id, { meta: { status: 'pending' } });
    return item.id;
  }
  const waiting = add('waiting');
  const planned = add('planned', { runAt: Date.now() + 3600000 });
  const uncertain = add('unknown');
  seed.decide(planned, 'approve', phone);
  seed.decide(uncertain, 'approve', phone);
  seed.start();
  await seed.tick();
  seed.stop();
  assert.equal(seed.get(uncertain).status, 'unknown');
  await registry.close();
  const reopen = (version = '2.3.0') => createExtensionRuntime({
    store, runner: { config: { workspace } }, version, taskHost: {}, currentProxy: async () => '',
  });
  const runtime = reopen();
  await runtime.start();
  return { runtime, reopen, cards, id, waiting, planned, uncertain, seed, source, dataDir };
}

await test('版本不合不能运行时可以查看和拒绝，人工确认不能绕过手机要求或重发', async () => {
  const { runtime, id, waiting, planned, uncertain, cards } = await fixture();
  try {
    assert.equal(runtime.get(id).status, 'error');
    const records = runtime.ledger(id);
    assert.equal((await records.listAsync({ open: true })).length, 3);
    assert.equal((await records.decideAsync(waiting, 'deny', phone)).status, 'denied');
    assert.equal((await records.decideAsync(planned, 'deny', phone)).status, 'cancelled');
    await assert.rejects(records.decideAsync(uncertain, 'done', {channel:'local'}), { code:'E_PERMISSION' });
    assert.equal((await records.decideAsync(uncertain, 'done', phone)).status, 'done');
    assert.equal(cards.get('ext_' + waiting).meta.status, 'denied');
  } finally { await runtime.close(); }
});

await test('卸载取消待批准和已批准的排期，保留未决记录，重启后仍可结案', async () => {
  const { runtime, reopen, id, waiting, planned, uncertain, cards, seed } = await fixture();
  try {
    await runtime.uninstall(id);
    assert.equal(runtime.get(id), null);
    for (const ref of [waiting, planned]) {
      assert.equal(seed.get(ref).status, 'cancelled');
      assert.equal(cards.get('ext_' + ref).meta.status, 'cancelled');
    }
    assert.equal(seed.get(uncertain).status, 'unknown');
    assert.equal(seed.get(uncertain).manual, true);
  } finally { await runtime.close(); }
  const fresh = reopen();
  try {
    await fresh.start();
    const records = fresh.ledger(id);
    assert.equal((await records.listAsync({ open: true })).length, 1);
    assert.equal((await records.decideAsync(uncertain, 'not_done', phone)).status, 'failed');
    assert.equal((await records.listAsync({ open: true })).length, 0);
    assert.equal(cards.get('ext_' + uncertain).meta.status, 'failed');
  } finally { await fresh.close(); }
});

await test('新版移除最后一个动作时，旧排期取消，无法核对的记录仍可由用户结案', async () => {
  const { runtime, source, id, planned, uncertain } = await fixture();
  try {
    fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify({
      protocol: 1, id, name: '仅查询', version: '2.0.0', main: 'main.mjs',
    }));
    fs.writeFileSync(path.join(source, 'main.mjs'),
      "import { defineExtension } from 'orbis-agent/extension'; defineExtension({});");
    await confirmUpdate(runtime, source, { enabled: true });
    assert.equal(runtime.get(id).status, 'running');
    const records = runtime.ledger(id);
    await records.tick();
    assert.equal(records.get(planned).status, 'cancelled');
    assert.equal(records.get(uncertain).manual, true);
    assert.equal((await records.decideAsync(uncertain, 'not_done', phone)).status, 'failed');
  } finally { await runtime.close(); }
});

await test('已停机、卸载尚未结束时查看待办不得中断卸载', { timeout: 5000 }, async t => {
  const { runtime, reopen, id, planned, seed, dataDir } = await fixture();
  await runtime.close();
  const cold = reopen('2.2.0');
  const wait = Promise.withResolvers(), resume = Promise.withResolvers();
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (dir, ...args) => {
    if (dir === path.join(dataDir, 'extension-actions', id)) {
      wait.resolve();
      await resume.promise;
    }
    return readdir(dir, ...args);
  });
  try {
    assert.equal(cold.get(id).enabled, true);
    const removing = cold.uninstall(id);
    await wait.promise;
    const view = cold.ledger(id);
    resume.resolve();
    const [removed] = await Promise.allSettled([removing, view]);
    assert.equal(removed.status, 'fulfilled', String(removed.reason));
    assert.equal(seed.get(planned).status, 'cancelled');
    assert.equal(cold.get(id), null);
  } finally { resume.resolve(); await cold.close(); }
});

await test('没在运行时查看不改记录，停用前没核对完的仍会自动核对', async () => {
  const { runtime, id, waiting, uncertain, dataDir } = await fixture();
  const file = path.join(dataDir, 'extension-actions', id, uncertain, 'record.json');
  const before = fs.readFileSync(file);
  try {
    assert.equal(JSON.parse(before).item.manual, false);
    const waitingRows = await runtime.waiting();
    assert.ok(waitingRows.some(row => row.id === uncertain), '详情已要求人工核对，等待清单也必须包含它');
    const records = runtime.ledger(id);
    for (const view of [records.get(uncertain), (await records.listAsync()).find(item => item.id === uncertain)]) {
      assert.deepEqual([view.status, view.manual, view.stale], ['unknown', true, undefined], '没人能核对时，先请用户判断');
    }
    assert.deepEqual(fs.readFileSync(file), before);
    // 版本不合也只是暂时不能运行，批准和停用时一样有效。
    assert.equal((await records.decideAsync(waiting, 'approve', phone)).status, 'approved');
  } finally { await runtime.close(); }
});

/** 真扩展进程。数据目录里有 lost 时平台断线，执行拿不到回执。没有 check，结果不明只能问用户。 */
async function live({ checking = false } = {}) {
  const root = fs.mkdtempSync(path.join(dir, 'live-'));
  const dataDir = path.join(root, 'data'), workspace = path.join(root, 'work'), source = path.join(root, 'src');
  const id = 'media';
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify({
    protocol: 1, id, name: '测试', version: '1.0.0', main: 'main.mjs',
    settings: { account: { type: 'string', title: '账号' } }, actions: { post: { title: '发布' } },
  }));
  fs.writeFileSync(path.join(source, 'main.mjs'), `
    import { defineExtension } from 'orbis-agent/extension';
    import fs from 'node:fs';
    import path from 'node:path';
    let dir;
    defineExtension({
      start(ctx) { dir = ctx.dataDir; },
      actions: { post: { async execute(item) {
        if (fs.existsSync(path.join(dir, 'lost'))) throw Error('平台断线');
        fs.appendFileSync(path.join(dir, 'sent'), item.key + ' ');
        return { status: 'done' };
      }${checking ? ", async check() { return { status: 'unknown' }; }" : ''} } },
    });
  `);
  const store = { dataDir, desktopSettings: () => ({ allowLocalApproval: false }), getRoom: () => null };
  const runtime = createExtensionRuntime({ store, runner: { config: { workspace } }, version: '2.2.0',
    taskHost: {}, currentProxy: async () => '' });
  await runtime.install(source, { enabled: true });
  const saved = path.join(dataDir, 'extension-data', id);
  const status = ref => runtime.ledger(id).get(ref).status;
  return { runtime, id, status,
    offline: on => on ? fs.writeFileSync(path.join(saved, 'lost'), '') : fs.unlinkSync(path.join(saved, 'lost')),
    submit: key => runtime.ledger(id).submit({ ...payload, key }).id,
    sent: () => { try { return fs.readFileSync(path.join(saved, 'sent'), 'utf8').trim().split(' ').sort(); } catch { return []; } },
    async until(ref, expected) {
      const end = Date.now() + 8000;
      while (status(ref) !== expected && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(status(ref), expected);
    } };
}

await test('停用时批准和“没发出，重新发送”都算数，启用后各发一次', async () => {
  const f = await live(), { runtime, id } = f;
  try {
    f.offline(true);
    const unclear = f.submit('unclear');
    await runtime.ledger(id).decideAsync(unclear, 'approve', phone);
    await f.until(unclear, 'unknown');
    const waiting = f.submit('waiting');
    await runtime.disable(id);
    f.offline(false);
    const records = runtime.ledger(id);
    assert.equal((await records.decideAsync(waiting, 'approve', phone)).status, 'approved');
    assert.equal((await records.decideAsync(unclear, 'not_done', phone)).status, 'approved');
    assert.deepEqual(f.sent(), []);
    await runtime.enable(id);
    await f.until(waiting, 'done');
    await f.until(unclear, 'done');
    assert.deepEqual(f.sent(), ['unclear', 'waiting']);
  } finally { await runtime.close(); }
});

await test('停用时批准后又换了账号，启用后退回待批准，不沿用旧批准', async () => {
  const f = await live(), { runtime, id } = f;
  try {
    const waiting = f.submit('waiting');
    await runtime.disable(id);
    const records = runtime.ledger(id);
    assert.equal((await records.decideAsync(waiting, 'approve', phone)).status, 'approved');
    await runtime.configure(id, { settings: { account: '乙' } });
    await runtime.enable(id);
    await f.until(waiting, 'pending');
    assert.deepEqual(f.sent(), []);
  } finally { await runtime.close(); }
});

await test('停用期间把自动核对中的动作交给用户，恢复后自动核对不再列为待办', async () => {
  const f = await live({ checking: true });
  const { runtime, id } = f;
  try {
    await runtime.start();
    f.offline(true);
    const ref = f.submit('checking');
    const ledger = runtime.ledger(id);
    await ledger.decideAsync(ref, 'approve', phone);
    await ledger.tick();
    assert.equal(ledger.get(ref).status, 'unknown');
    assert.equal(ledger.get(ref).manual, false);
    assert.deepEqual(await runtime.waiting(), []);
    await runtime.disable(id);
    assert.deepEqual((await runtime.waiting()).map(r => r.id), [ref]);
    await runtime.enable(id);
    assert.deepEqual(await runtime.waiting(), []);
    assert.equal(runtime.ledger(id).get(ref).manual, false);
  } finally { await runtime.close(); }
});
