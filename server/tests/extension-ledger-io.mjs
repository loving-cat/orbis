/** 动作附件走真实磁盘。用异步检查点控制并发、撤权和损坏时序。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createActionLedger } from '../src/extensions/action-ledger.js';
import { renameWithRetry } from '../src/util.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ledger-io-'));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
const actions = { share: { timeoutSec: 2 } };
const payload = { text: '确认过的稿件' };
const input = { key: 'a', type: 'share', summary: '发文', target: '本地平台', payload };
const phone = { channel: 'device' };

function fixture(extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(root, 'case-'));
  const own = path.join(dataDir, 'assets');
  fs.mkdirSync(own);
  const file = path.join(own, 'cover.png');
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 1));
  const sent = [];
  const config = { dataDir, extensionId: 'demo', revision: 'r1', actions,
    readRoots: [own], execute: async action => { sent.push(action.id); return { status: 'done' }; }, ...extra };
  return {
    ledger: createActionLedger(config), config, sent, file, dataDir,
    request: { ...input, files: [file] },
    record: id => path.join(dataDir, 'extension-actions', 'demo', id, 'record.json'),
  };
}

function pause(t, method) {
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const original = fs.promises[method];
  const mock = t.mock.method(fs.promises, method, async (...args) => {
    waiting.resolve();
    await release.promise;
    return original(...args);
  });
  return { waiting: waiting.promise, resume() { mock.mock.restore(); release.resolve(); } };
}

await test('提交、批准、下载副本、正式执行全程不在主线程复制或读取大文件', async t => {
  const f = fixture();
  const { ledger: l } = f;
  const read = fs.readSync;
  const sync = t.mock.method(fs, 'readSync', (...args) => read(...args));
  const large = () => sync.mock.calls.filter(c => c.arguments[1]?.length >= 65536).length;
  const copy = t.mock.method(fs, 'copyFileSync', fs.copyFileSync);
  const a = l.submitAsync ? await l.submitAsync(f.request) : l.submit(f.request);
  const b = l.decideAsync ? await l.decideAsync(a.id, 'approve', phone) : l.decide(a.id, 'approve', phone);
  assert.equal(b.status, 'approved');
  const file = l.fileAsync ? await l.fileAsync(a.id, 0) : l.file(a.id, 0);
  assert.equal(fs.statSync(file).size, 1024 * 1024);
  l.start(); await l.tick(); l.stop();
  assert.deepEqual(f.sent, [a.id]);
  assert.equal(copy.mock.callCount(), 0);
  assert.equal(large(), 0);
});

await test('重启后异步预热一次，列表、批准和执行不重扫历史目录', async t => {
  const f = fixture();
  const a = f.ledger.submit(input);
  f.ledger.decide(a.id, 'approve', phone);
  f.ledger.start(); await f.ledger.tick(); f.ledger.stop();
  const b = f.ledger.submit({ ...input, key: 'next' });
  const history = f.record(a.id);
  const sync = t.mock.method(fs, 'readFileSync', fs.readFileSync);
  const list = t.mock.method(fs, 'readdirSync', fs.readdirSync);
  const l = createActionLedger(f.config);
  if (l.ready) await Promise.all([l.ready(), l.ready()]);
  const views = await (l.listAsync ? l.listAsync() : l.list());
  assert.equal(views.length, 2);
  l.decide(b.id, 'approve', phone);
  l.start(); await l.tick(); l.stop();
  assert.equal(l.list().filter(item => item.status === 'done').length, 2);
  assert.equal(sync.mock.calls.filter(c => c.arguments[0] === history).length, 0);
  assert.equal(list.mock.callCount(), 0);
});

await test('同号并发、冲突和不同请求共用上限，不覆盖胜出者的副本', async () => {
  const f = fixture();
  const ext = f.ledger.forCaller({ async: true });
  const a = await Promise.all(Array.from({ length: 6 }, () => ext.submit(f.request)));
  assert.equal(new Set(a.map(x => x.id)).size, 1);
  assert.equal((await ext.list()).length, 1);
  await assert.rejects(async () => ext.submit({ ...f.request, summary: '变更' }), { code: 'E_KEY_CONFLICT' });
  assert.deepEqual(fs.readFileSync(f.ledger.file(a[0].id, 0)), fs.readFileSync(f.file));
  const results = await Promise.allSettled(Array.from({ length: 100 }, (_, i) =>
    ext.submit({ ...input, key: 'item-' + i })));
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 99);
  assert.equal(results.find(x => x.status === 'rejected').reason.code, 'E_LIMIT');
});

await test('副本复制中停止或撤销权限，不落过期记录，仍可用同号重试', { timeout: 5000 }, async t => {
  for (const revoked of [false, true]) {
    const f = fixture(), l = f.ledger;
    const wait = pause(t, 'copyFile');
    let permitted = true;
    const result = l.submitAsync(f.request, { canWrite: () => permitted });
    await wait.waiting;
    if (revoked) permitted = false;
    else l.stop();
    wait.resume();
    await assert.rejects(result, { code: 'E_STATE' });
    assert.deepEqual(l.list(), []);
    const next = await l.submitAsync(f.request);
    assert.equal(next.status, 'pending');
  }
});

await test('在途批准期间用户拒绝、实例关闭、记录改坏或过期都不得沿用旧决定', { timeout: 5000 }, async t => {
  for (const cause of ['deny', 'stop', 'corrupt', 'expired']) {
    let now = 1_800_000_000_000;
    const f = fixture({ clock: () => now }), l = f.ledger;
    const a = await l.submitAsync({ ...f.request, expiresAt: now + 50 });
    const wait = pause(t, 'open');
    const pending = l.decideAsync(a.id, 'approve', phone);
    await wait.waiting;
    if (cause === 'deny') l.decide(a.id, 'deny', phone);
    if (cause === 'stop') l.stop();
    if (cause === 'corrupt') fs.writeFileSync(f.record(a.id), '{');
    if (cause === 'expired') now += 60;
    wait.resume();
    await assert.rejects(pending, { code: 'E_STATE' });
    assert.equal(l.get(a.id).status, { deny: 'denied', stop: 'pending', corrupt: 'unknown', expired: 'expired' }[cause]);
    l.start(); await l.tick(); l.stop();
    assert.deepEqual(f.sent, []);
  }
});

await test('缓存预热后记录损坏也不能执行，副本被改写时不允许审批', async () => {
  const f = fixture(), l = f.ledger;
  const a = await l.submitAsync(f.request);
  await l.decideAsync(a.id, 'approve', phone);
  fs.writeFileSync(f.record(a.id), '{');
  const b = await l.submitAsync({ ...f.request, key: 'b' });
  fs.writeFileSync(l.file(b.id, 0), 'changed');
  await assert.rejects(l.decideAsync(b.id, 'approve', phone), { code: 'E_STATE' });
  l.start(); await l.tick(); l.stop();
  assert.deepEqual(f.sent, []);
  assert.equal(l.get(a.id).status, 'unknown');
});

await test('目录不可读时预热失败而且允许修好后重试，损坏记录仍能由用户核对', async () => {
  const f = fixture();
  const action = f.ledger.submit(input);
  const ledger = createActionLedger(f.config);
  const file = f.record(action.id);
  const dir = path.dirname(path.dirname(file));
  renameWithRetry(dir, dir + '-kept');
  fs.writeFileSync(dir, 'unavailable');
  await assert.rejects(ledger.ready(), { code: 'E_INTERNAL' });
  fs.unlinkSync(dir);
  renameWithRetry(dir + '-kept', dir);
  fs.writeFileSync(file, '{');
  await ledger.ready();
  assert.deepEqual((await ledger.listAsync({ open: true })).map(r => r.status), ['unknown']);
  assert.deepEqual(await ledger.forCaller({ async: true }).list({ open: true }), []);
  assert.equal((await ledger.decideAsync(action.id, 'done', phone)).status, 'done');
  assert.deepEqual(await ledger.listAsync({ open: true }), []);
});

await test('执行前异步核验期间停用会中止调用。未知结果不得直接重发', { timeout: 5000 }, async t => {
  const f = fixture(), l = f.ledger;
  const a = await l.submitAsync(f.request);
  await l.decideAsync(a.id, 'approve', phone);
  const wait = pause(t, 'open');
  l.start();
  const done = l.tick();
  await wait.waiting;
  l.stop();
  wait.resume();
  await done;
  assert.equal(l.get(a.id).status, 'unknown');
  assert.deepEqual(f.sent, []);
  const next = createActionLedger(f.config);
  next.start(); await next.tick(); next.stop();
  assert.equal(next.get(a.id).status, 'unknown');
  assert.deepEqual(f.sent, []);
});

await test('预热后恢复同序号的取消记录，不执行、不核对、不改写已结案动作', async () => {
  let checks = 0;
  const f = fixture({ check: async () => { checks++; return { status: 'unknown' }; } });
  const alternate = fixture();
  const a = f.ledger.submit(input);
  f.ledger.decide(a.id, 'approve', phone);
  const same = alternate.ledger.submit(input);
  alternate.ledger.cancel(same.id);
  const saved = fs.readFileSync(alternate.record(same.id));
  assert.equal(JSON.parse(saved).item.sequence, JSON.parse(fs.readFileSync(f.record(a.id))).item.sequence);
  fs.writeFileSync(f.record(a.id), saved);
  f.ledger.start();
  try { await f.ledger.tick(); } finally { f.ledger.stop(); }
  assert.equal(checks, 0);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(fs.readFileSync(f.record(a.id)), saved);
  assert.equal(f.ledger.get(a.id).status, 'cancelled');
});

await test('批准等待文件核验时恢复同序号、不同内容的记录，旧决定不得批准新稿', { timeout: 5000 }, async t => {
  const f = fixture(), alternate = fixture();
  const a = await f.ledger.submitAsync(f.request);
  const b = alternate.ledger.submit({ ...alternate.request, summary: '另一份稿件' });
  const saved = fs.readFileSync(alternate.record(b.id));
  const wait = pause(t, 'open');
  const result = f.ledger.decideAsync(a.id, 'approve', phone);
  await wait.waiting;
  fs.writeFileSync(f.record(a.id), saved);
  wait.resume();
  await assert.rejects(result, { code: 'E_STATE' });
  assert.deepEqual(fs.readFileSync(f.record(a.id)), saved);
});

await test('复制期间授权根被替换为内容一致的外部目录链接，提交前必须复核', { timeout: 5000 }, async t => {
  const f = fixture();
  const owned = path.dirname(f.file);
  const renamed = path.join(f.dataDir, 'outside');
  const wait = pause(t, 'copyFile');
  const result = f.ledger.submitAsync(f.request);
  await wait.waiting;
  renameWithRetry(owned, renamed);
  fs.symlinkSync(renamed, owned, 'junction');
  wait.resume();
  await assert.rejects(result, { code: 'E_PERMISSION' });
  assert.deepEqual(f.ledger.list(), []);
});

await test('另一个台账冷启动时不得持有必须由主线程释放的记录句柄，用户可立即拒绝', async t => {
  const f = fixture();
  const a = f.ledger.submit(input);
  const file = f.record(a.id);
  let reading = false, result;
  const rename = fs.renameSync, read = fs.promises.readFile;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (reading && dst === file) throw Object.assign(Error('记录还被打开'), { code: 'EPERM' });
    return rename(src, dst);
  });
  const deny = () => {
    try { result = f.ledger.decide(a.id, 'deny', phone); }
    catch (err) { result = err; }
  };
  t.mock.method(fs.promises, 'readFile', async (name, opts) => {
    if (name !== file) return read(name, opts);
    reading = true;
    try { deny(); return await read(name, opts); }
    finally { reading = false; }
  });
  const boot = createActionLedger(f.config).ready();
  await new Promise(resolve => setImmediate(resolve));
  await boot;
  if (!result) deny();
  assert.equal(result.status, 'denied');
  assert.equal(createActionLedger(f.config).get(a.id).status, 'denied');
});

/** 让文件暂时读不出来，返回恢复函数。相当于被杀毒或备份软件占着。 */
function block(file) {
  if (process.platform !== 'win32') { fs.chmodSync(file, 0); return () => fs.chmodSync(file, 0o600); }
  const icacls = (...args) => assert.equal(spawnSync('icacls', [file, ...args], { windowsHide: true }).status, 0);
  icacls('/deny', '*S-1-1-0:(RD)');
  return () => icacls('/remove:d', '*S-1-1-0');
}

await test('记录一时被占用会先显示损坏，能读后自动恢复，已批准的照常发一次', async t => {
  for (const when of ['开机时', '到点要执行时']) {
    let now = Date.now();
    const f = fixture({ clock: () => now });
    const a = f.ledger.submit({ ...input, runAt: now + 1000 });
    f.ledger.decide(a.id, 'approve', phone);
    const l = createActionLedger(f.config);
    let free = when === '开机时' ? block(f.record(a.id)) : null;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      l.start();
      await l.tick();
      free ??= block(f.record(a.id));
      now += 2000;
      await l.tick();
      assert.equal((await l.listAsync({ open: true }))[0].corrupt, true, when);
      assert.deepEqual(f.sent, []);
      free();
      t.mock.timers.tick(30_000);
      await l.tick();
      assert.deepEqual(f.sent, [a.id], when);
    } finally { l.stop(); t.mock.timers.reset(); }
  }
});

await test('占用结束后，用户再看一次列表就恢复原样，不会被当成损坏结案', async () => {
  const f = fixture();
  const a = f.ledger.submit(input);
  const free = block(f.record(a.id));
  const l = createActionLedger(f.config);
  assert.equal((await l.listAsync())[0].corrupt, true);
  free();
  assert.equal((await l.listAsync())[0].status, 'pending');
  await assert.rejects(l.decideAsync(a.id, 'not_done', phone), { code: 'E_STATE' });
  assert.equal((await l.decideAsync(a.id, 'approve', phone)).status, 'approved');
});
