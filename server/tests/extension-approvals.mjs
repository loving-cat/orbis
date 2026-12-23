/** 批准的有效范围和人工收尾。改设置、重装、记录损坏后，动作既不能悄悄作废，也不能沿用旧批准或卡死。 */
import assert from 'node:assert/strict';
import { confirmUpdate } from './fixtures/extension-update.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createActionLedger } from '../src/extensions/action-ledger.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-approval-'));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
const phone = { channel: 'device' };
const input = { key: 'post', type: 'share', target: '示例平台 / 官方号', summary: '分享新品', payload: { text: '周五开售' } };
let seq = 0;

/** open(revision, scope) 相当于改设置或重装后重新打开同一份台账。 */
function fixture(extra = {}) {
  const dataDir = path.join(root, 'case-' + (++seq));
  const own = path.join(dataDir, 'owned');
  fs.mkdirSync(own, { recursive: true });
  let now = 1_800_000_000_000;
  const sent = [], cards = [];
  const base = {
    dataDir, extensionId: 'demo', actions: { share: { timeoutSec: 2 } }, clock: () => now, readRoots: [own],
    execute: async a => { sent.push([a.key, ...a.files.map(f => fs.readFileSync(f, 'utf8'))].join(':')); return { status: 'done' }; },
    onChange: a => cards.push([a.key, a.status, a.message ?? '']), ...extra,
  };
  const open = (revision = '账号甲', scope = 'a'.repeat(64)) => createActionLedger({ ...base, revision, scope });
  const run = async ledger => { ledger.start(); await ledger.tick(); ledger.stop(); };
  return { dataDir, own, sent, cards, open, run, advance: ms => { now += ms; }, get now() { return now; },
    record: id => path.join(dataDir, 'extension-actions', 'demo', id, 'record.json') };
}

await test('排期批准后可以反悔，已取消的动作到期或重启都不能发出', async () => {
  const f = fixture(), ledger = f.open();
  const item = ledger.submit({ ...input, runAt: f.now + 1000 });
  ledger.decide(item.id, 'approve', phone);
  const cancelled = ledger.decide(item.id, 'deny', { channel: 'local' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.approvedBy, 'user', '保留原先批准事实');
  assert.equal(ledger.list({ open: true }).length, 0);
  assert.equal(f.cards.at(-1)[1], 'cancelled');
  assert.throws(() => ledger.decide(item.id, 'approve', phone), { code: 'E_STATE' });
  f.advance(2000);
  await f.run(ledger);
  const reopened = f.open();
  await f.run(reopened);
  assert.equal(reopened.get(item.id).status, 'cancelled');
  assert.deepEqual(f.sent, []);
});

await test('账号或权限变了，已批准的排期退回待批准并说明原因，重新批准后用原来的副本只发一次', async () => {
  const f = fixture();
  const file = path.join(f.own, 'cover.txt');
  fs.writeFileSync(file, '批准时的图');
  const first = f.open();
  const item = first.submit({ ...input, files: [file], runAt: f.now + 1000 });
  first.decide(item.id, 'approve', phone);
  await f.run(first);
  fs.writeFileSync(file, '后来改过的图');

  const next = f.open('账号乙');
  f.advance(1500);
  await f.run(next);
  assert.deepEqual(f.sent, []);
  const waiting = next.get(item.id);
  assert.equal(waiting.status, 'pending');
  assert.equal(waiting.approvedBy, null);
  assert.match(waiting.message, /重新确认/);
  assert.equal(waiting.stale, undefined);
  assert.deepEqual(f.cards.at(-1), ['post', 'pending', waiting.message]);

  assert.equal(next.decide(item.id, 'approve', phone).message, '');
  await f.run(next);
  await f.run(f.open('账号乙'));
  assert.deepEqual(f.sent, ['post:批准时的图']);
  assert.equal(next.get(item.id).status, 'done');
});

await test('同一次安装改过设置后，扩展用原编号仍能查到、重交和撤回自己的动作', async () => {
  const f = fixture();
  const first = f.open();
  const done = first.submit(input);
  first.decide(done.id, 'approve', phone);
  await f.run(first);
  const open = first.submit({ ...input, key: 'later' });

  const caller = f.open('账号乙').forCaller();
  assert.equal(caller.get(done.id).status, 'done');
  assert.equal(caller.submit(input).status, 'done');
  assert.throws(() => caller.submit({ ...input, summary: '换了内容' }), { code: 'E_KEY_CONFLICT' });
  assert.deepEqual(caller.list().map(a => a.key).sort(), ['later', 'post']);
  assert.equal(caller.cancel(open.id).status, 'cancelled');
  assert.deepEqual(f.sent, ['post']);
});

await test('卸载重装后，用过的编号只回状态，不回旧内容，也不会再发', async () => {
  const f = fixture();
  const first = f.open();
  const done = first.submit(input);
  first.decide(done.id, 'approve', phone);
  await f.run(first);
  const planned = first.submit({ ...input, key: 'plan', runAt: f.now + 1000 });
  first.decide(planned.id, 'approve', phone);

  const next = f.open('账号甲', 'b'.repeat(64));
  await f.run(next);
  const caller = next.forCaller();
  assert.deepEqual(caller.submit(input), { id: done.id, key: 'post', type: 'share', status: 'done' });
  assert.deepEqual(caller.list(), []);
  assert.throws(() => caller.get(done.id), { code: 'E_NOT_FOUND' });
  assert.throws(() => caller.cancel(planned.id), { code: 'E_NOT_FOUND' });
  // 用户仍能看到完整的旧记录。没执行的不再执行，并写明原因。
  assert.deepEqual(next.get(done.id).payload, input.payload);
  assert.equal(next.get(planned.id).status, 'cancelled');
  assert.match(next.get(planned.id).message, /重新安装/);
  f.advance(1500);
  await f.run(next);
  assert.deepEqual(f.sent, ['post']);
});

await test('结果不明时改设置，交给用户判断。选“没发出”后重新确认才会再发', async () => {
  for (const choice of ['done', 'not_done']) {
    let fail = true;
    const f = fixture({
      execute: async a => { if (fail) throw Error('平台返回 403：账号登录已过期'); f.sent.push(a.key); return { status: 'done' }; },
      check: async () => ({ status: 'unknown' }),
    });
    const first = f.open();
    const item = first.submit(input);
    first.decide(item.id, 'approve', phone);
    await f.run(first);
    const unclear = first.get(item.id);
    assert.equal(unclear.status, 'unknown');
    assert.equal(unclear.manual, false);
    assert.equal(unclear.message, '平台返回 403：账号登录已过期');

    fail = false;
    const next = f.open('账号乙');
    await f.run(next);
    assert.equal(next.get(item.id).manual, true);
    const decided = next.decide(item.id, choice, phone);
    assert.equal(decided.status, choice === 'done' ? 'done' : 'pending');
    await f.run(next);
    assert.deepEqual(f.sent, []);
    if (choice === 'done') { assert.equal(decided.message, ''); continue; }
    assert.match(decided.message, /重新确认/);
    next.decide(item.id, 'approve', phone);
    await f.run(next);
    assert.deepEqual(f.sent, ['post']);
  }
});

await test('提交中途出错不占用编号。只读附件能提交，留下的半份副本会重做', async () => {
  const f = fixture();
  const file = path.join(f.own, 'cover.png');
  fs.writeFileSync(file, 'original');
  fs.chmodSync(file, 0o444);
  const body = { ...input, files: [file] };
  const ledger = f.open();
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (/xa_[0-9a-f]{64}$/.test(to)) throw Object.assign(Error('disk'), { code: 'EIO' });
    return rename(from, to);
  };
  try { assert.throws(() => ledger.submit(body), { code: 'E_INTERNAL' }); } finally { fs.renameSync = rename; }
  assert.deepEqual(ledger.list(), []);
  const item = ledger.submit(body);
  assert.equal(item.status, 'pending');
  assert.equal(ledger.submit(body).id, item.id);
  ledger.decide(item.id, 'approve', phone);
  await f.run(ledger);
  assert.deepEqual(f.sent, ['post:original']);
  fs.chmodSync(file, 0o644);
  const left = fs.readdirSync(path.dirname(path.dirname(f.record(item.id))));
  assert.deepEqual(left.sort(), ['snapshots', item.id].sort());
});

await test('损坏的记录由用户据实结案，编号仍算用过，原文件留着备查', async () => {
  for (const choice of ['done', 'not_done']) {
    const f = fixture();
    const ledger = f.open();
    const item = ledger.submit(input);
    fs.writeFileSync(f.record(item.id), '{"version":1,');
    assert.equal(ledger.get(item.id).status, 'unknown');
    for (const wrong of ['approve', 'deny']) assert.throws(() => ledger.decide(item.id, wrong, phone), { code: 'E_STATE' });
    assert.equal(ledger.decide(item.id, choice, phone).status, choice === 'done' ? 'done' : 'failed');
    assert.deepEqual(ledger.list({ open: true }), []);
    const again = f.open('账号乙');
    assert.equal(again.forCaller().submit(input).status, choice === 'done' ? 'done' : 'failed');
    assert.throws(() => again.decide(item.id, choice, phone), { code: 'E_STATE' });
    await f.run(again);
    assert.deepEqual(f.sent, []);
    const kept = fs.readdirSync(path.dirname(f.record(item.id))).filter(name => name.startsWith('damaged-'));
    assert.equal(kept.length, 1);
  }
});

await test('附件副本坏了，用户仍能把结果不明的动作结案', async () => {
  const f = fixture();
  const file = path.join(f.own, 'cover.png');
  fs.writeFileSync(file, 'original');
  const ledger = f.open();
  const item = ledger.submit({ ...input, files: [file] });
  ledger.decide(item.id, 'approve', phone);
  fs.writeFileSync(ledger.file(item.id, 0), 'damaged');
  await f.run(ledger);
  assert.equal(ledger.get(item.id).manual, true);
  const closed = ledger.decide(item.id, 'not_done', phone);
  assert.equal(closed.status, 'failed');
  assert.match(closed.message, /附件/);
  assert.deepEqual(f.sent, []);
});

await test('没等到结果时写明原因，中断和超时说法不同', async () => {
  const f = fixture({ actions: { share: { timeoutSec: 1 } }, execute: () => new Promise(() => {}) });
  const ledger = f.open();
  const slow = ledger.submit(input);
  ledger.decide(slow.id, 'approve', phone);
  await f.run(ledger);
  assert.match(ledger.get(slow.id).message, /1 秒/);
  const cut = ledger.submit({ ...input, key: 'cut' });
  ledger.decide(cut.id, 'approve', phone);
  ledger.start();
  while (ledger.get(cut.id).status !== 'executing') await new Promise(resolve => setImmediate(resolve));
  ledger.stop();
  assert.equal(ledger.get(cut.id).status, 'unknown');
  assert.match(ledger.get(cut.id).message, /中断/);
});

async function assignedExtension() {
  const { createExtensionRegistry } = await import('../src/extensions/registry.js');
  const f = fixture();
  const source = path.join(f.dataDir, 'source');
  const workspace = f.own;
  const manifest = { id: 'demo', name: '示例', version: '1.0.0', main: 'main.js', protocol: 1,
    settings: { account: { type: 'string', title: '账号' }, folder: { type: 'folder', title: '素材' } },
    actions: { share: { title: '分享' } } };
  fs.mkdirSync(source);
  const pack = () => fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify(manifest));
  pack();
  fs.writeFileSync(path.join(source, 'main.js'), '');
  const open = () => createExtensionRegistry({ dataDir: f.dataDir, workspace });
  const ledger = reg => {
    const cfg = reg.resolve('demo');
    return f.open(cfg.approvalRevision, cfg.installScope);
  };
  const reg = open();
  await reg.install(source, { enabled: true, settings: { account: '甲', folder: f.own } });
  const old = ledger(reg);
  const planned = old.submit({ ...input, runAt: f.now + 1000 });
  old.decide(planned.id, 'approve', phone);
  old.stop();
  return { ...f, registry: reg, reopen: open, manifest, pack, source, ledger, planned };
}

await test('停用期间换账号又换回，哪怕中间重启也不能复活原批准', async () => {
  const f = await assignedExtension();
  await f.registry.disable('demo');
  await f.registry.configure('demo', { settings: { account: '乙' } });
  await f.registry.close();
  const restored = f.reopen();
  await restored.configure('demo', { settings: { account: '甲' } });
  await restored.enable('demo');
  const resumed = f.ledger(restored);
  f.advance(1500);
  await f.run(resumed);
  assert.equal(resumed.get(f.planned.id).status, 'pending');
  assert.deepEqual(f.sent, []);
  resumed.decide(f.planned.id, 'approve', phone);
  await f.run(resumed);
  assert.deepEqual(f.sent, ['post']);
  await restored.close();
});

await test('素材目录从只读改成可写时，原批准必须退回待确认', async () => {
  const f = await assignedExtension();
  f.manifest.version = '1.0.1';
  f.manifest.settings.folder.write = true;
  f.pack();
  await confirmUpdate(f.registry, f.source);
  const live = f.registry.resolve('demo');
  assert.ok(live.writeRoots.includes(fs.realpathSync.native(f.own)));
  const ledger = f.ledger(f.registry);
  f.advance(2000);
  await f.run(ledger);
  assert.equal(ledger.get(f.planned.id).status, 'pending');
  assert.deepEqual(f.sent, []);
  ledger.decide(f.planned.id, 'approve', phone);
  await f.run(ledger);
  assert.deepEqual(f.sent, ['post']);
  await f.registry.close();
});
