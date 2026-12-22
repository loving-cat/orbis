/** 只回收验收期后的终态动作副本和中断留下的临时目录。记录、来源文件、未决动作和损坏记录均保留。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { createActionLedger } from '../src/extensions/action-ledger.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-actions-age-'));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
const DAY = 86_400_000;
const phone = { channel: 'device' };

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const file = path.join(dataDir, 'photo.png');
  fs.writeFileSync(file, '保留原件');
  let now = 1_800_000_000_000;
  const sent = [];
  const open = () => createActionLedger({
    extensionId: 'demo', revision: 'r1', scope: 'a'.repeat(64), dataDir, clock: () => now,
    actions: { post: { timeoutSec: 2 } }, readRoots: [dataDir],
    execute: async item => {
      sent.push(item.key);
      if (item.key === 'unknown') throw Error('没有回执');
      return { status: item.key === 'failed' ? 'failed' : 'done' };
    },
  });
  const ledger = open();
  const input = key => ({ key, type: 'post', target: '官方号', summary: '内容', payload: { text: key }, files: [file],
    expiresAt: now + 40 * DAY });
  const capture = (key, fields = {}) => {
    const item = ledger.submit({ ...input(key), ...fields });
    const copy = ledger.file(item.id, 0);
    return { id: item.id, copy, dir: path.dirname(path.dirname(copy)),
      record: path.join(dataDir, 'extension-actions', 'demo', item.id, 'record.json') };
  };
  const advance = delta => { now += delta; };
  return { dataDir, ledger, capture, sent, file, open, input, advance, get now() { return now; } };
}

await test('7 天前只保留记录和原件，清理后同 key 重试不能新建或重发', async () => {
  const f = fixture(), l = f.ledger;
  const input = f.input('done');
  const done = f.capture('done');
  l.decide(done.id, 'approve', phone);
  l.start(); await l.tick(); l.stop();
  const bytes = fs.readFileSync(done.record);
  f.advance(7 * DAY - 1);
  await l.pruneSnapshots();
  assert.ok(fs.existsSync(done.copy));
  f.advance(2);
  await l.pruneSnapshots();
  assert.ok(!fs.existsSync(done.dir), '超过七天的副本应释放');
  assert.deepEqual(fs.readFileSync(done.record), bytes);
  const fresh = f.open();
  assert.equal(fresh.get(done.id).status, 'done');
  assert.deepEqual(await fresh.pruneSnapshots(), { removed: 0, failed: 0 });
  assert.equal((await fresh.submitAsync(input)).id, done.id);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '保留原件');
  fresh.start(); await fresh.tick(); fresh.stop();
  assert.deepEqual(f.sent, ['done']);
  await assert.rejects(fresh.fileAsync(done.id, 0), { code: 'E_NOT_FOUND' });
});

await test('并发清理只删已结案，未到期、已批准、未知、损坏和当前安装的其他副本不动', async () => {
  const f = fixture(), l = f.ledger;
  const pending = f.capture('future');
  const scheduled = f.capture('scheduled', { runAt: f.now + 20 * DAY });
  const unknown = f.capture('unknown');
  const failed = f.capture('failed');
  const denied = f.capture('denied');
  const cancelled = f.capture('cancelled');
  const expired = f.capture('expired', { expiresAt: f.now + DAY });
  const bad = f.capture('broken');
  for (const a of [scheduled, unknown, failed]) l.decide(a.id, 'approve', phone);
  l.decide(denied.id, 'deny', phone);
  l.cancel(cancelled.id); l.cancel(bad.id);
  fs.writeFileSync(bad.record, '{');
  l.start(); await l.tick(); l.stop();
  f.advance(DAY);
  assert.equal(l.get(expired.id).status, 'expired');
  f.advance(7 * DAY + 1);
  const recent = f.capture('recent');
  l.cancel(recent.id);
  const [first, second] = await Promise.all([l.pruneSnapshots(), l.pruneSnapshots()]);
  assert.equal(first.removed, 4);
  assert.equal(second.removed, 4);
  for (const item of [pending,scheduled,unknown,bad,recent]) assert.ok(fs.existsSync(item.copy));
  for (const item of [failed,denied,cancelled,expired]) assert.ok(!fs.existsSync(item.copy));
  assert.equal(l.get(unknown.id).status, 'unknown');
  assert.equal(l.get(bad.id).corrupt, true);
});

await test('启动后自动清理旧副本，不能跟随被替换的目录链接删除原件', async () => {
  const f = fixture(), l = f.ledger;
  const old = f.capture('old'), unsafe = f.capture('unsafe');
  l.cancel(old.id); l.cancel(unsafe.id);
  const saved = unsafe.dir + '-old';
  fs.renameSync(unsafe.dir, saved);
  fs.symlinkSync(saved, unsafe.dir, 'junction');
  f.advance(8 * DAY);
  const fresh = f.open();
  fresh.start();
  try {
    await fresh.tick();
    for (let i = 0; i < 60 && fs.existsSync(old.dir); i++) await wait(10);
    assert.ok(!fs.existsSync(old.dir));
    assert.equal(fs.readFileSync(unsafe.copy, 'utf8'), '保留原件');
    assert.equal(fs.readFileSync(f.file, 'utf8'), '保留原件');
  } finally { fresh.stop(); }
});

await test('卸载后的扩展无需再启动也会清理终态快照，未决副本保持可用', async () => {
  const { createExtensionRuntime } = await import('../src/extensions/runtime.js');
  const f = fixture();
  const closed = f.capture('closed'), pending = f.capture('pending');
  f.ledger.decide(closed.id, 'deny', phone);
  const runtime = createExtensionRuntime({ store: { dataDir: f.dataDir }, runner: {config: {workspace: f.own}},
    taskHost: {}, clock: () => f.now + 8 * DAY });
  try {
    await runtime.start();
    const until = Date.now() + 1000;
    while (fs.existsSync(closed.copy) && Date.now() < until) await wait(20);
    assert.ok(!fs.existsSync(closed.copy));
    assert.ok(fs.existsSync(closed.record));
    assert.ok(fs.existsSync(pending.copy));
  } finally { await runtime.close(); }
});

await test('强制结束留下的临时目录下次启动时清掉，本次正在用的、留给用户的和链接指向的不动', async () => {
  const { createExtensionRuntime } = await import('../src/extensions/runtime.js');
  const { dataDir } = fixture();
  const packages = path.join(dataDir, 'extensions'), home = path.join(packages, 'demo');
  const actions = path.join(dataDir, 'extension-actions', 'demo');
  const age = dir => fs.utimesSync(dir, new Date(2020, 1), new Date(2020, 1));
  const put = (dir, name, fresh = false) => {
    const target = path.join(dir, name);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'data.bin'), '内容');
    if (!fresh) age(target);
    return target;
  };
  const left = [put(packages, '.install-a1'), put(packages, '.uninstall-b2'), put(packages, '.failed-demo-c3'),
    put(packages, '.cleanup-d4'), put(home, '.cleanup-e5', true), put(actions, 'tmp-files-f6'), put(actions, 'tmp-07')];
  const kept = [put(packages, '.install-now', true), put(actions, 'tmp-files-now', true), put(packages, '.damaged-demo-g8'),
    put(home, '1.0.0'), put(path.join(packages, 'tmp-kit'), '1.0.0'), put(path.join(dataDir, 'extension-actions', 'tmp-kit'), 'snapshots')];
  // 扩展编号可以叫 tmp-kit，不能当成临时目录。
  for (const dir of [packages, path.dirname(actions)]) age(path.join(dir, 'tmp-kit'));
  const own = put(dataDir, 'own');
  fs.symlinkSync(own, path.join(packages, '.cleanup-link'), 'junction');
  const runtime = createExtensionRuntime({ store: { dataDir }, runner: { config: { workspace: path.join(dataDir, 'work') } }, taskHost: {} });
  try {
    await runtime.start();
    const until = Date.now() + 2000;
    while (left.some(dir => fs.existsSync(dir)) && Date.now() < until) await wait(20);
    assert.deepEqual(left.filter(dir => fs.existsSync(dir)), []);
    for (const dir of [...kept, own]) assert.ok(fs.existsSync(path.join(dir, 'data.bin')), dir);
  } finally { await runtime.close(); }
});
