/** 升级、数据备份与安装目录生命周期。仅用临时包和本地假宿主。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createExtensionRegistry } from '../../src/extensions/registry.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ext-packages-'));
process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));
function fixture() {
  const dir = fs.mkdtempSync(path.join(tmp, 'test-'));
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dir, 'workspace');
  const id = 'kit';
  const home = path.join(dataDir, 'extensions', id);
  const data = path.join(dataDir, 'extension-data', id);
  const state = path.join(data, 'user.txt');
  let hook;
  const opened = [];
  function make(version, dataVersion = 1, code = version) {
    const source = fs.mkdtempSync(path.join(dir, 'src-'));
    const manifest = { protocol: 1, id, name: '示例', version, dataVersion, main: 'main.js' };
    fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(source, 'main.js'), code);
    return source;
  }
  const open = () => createExtensionRegistry({
    dataDir, workspace, start: async cfg => {
      const code = fs.readFileSync(path.join(cfg.packageDir, 'main.js'), 'utf8');
      opened.push(code);
      return hook?.(cfg, code);
    },
  });
  return { id, dir, home, data, dataDir, state, make, opened, open, registry: open(), onStart(fn) { hook = fn; } };
}

await test('包复制与数据备份不占主线程，只有数据格式升级才复制备份', async () => {
  const f = fixture();
  const first = f.make('1.0.0');
  for (let i = 0; i < 128; i++) fs.writeFileSync(path.join(first, 'file-' + i), 'demo');
  const copy = fs.copyFileSync;
  let copies = 0;
  fs.copyFileSync = (...args) => { copies++; return copy(...args); };
  try {
    const pending = f.registry.install(first, { enabled: true });
    assert.equal(copies, 0, '调用 install 时不能在主线程复制包');
    await pending;
    fs.writeFileSync(f.state, 'original');
    const saved = [];
    f.onStart(() => saved.push(fs.readdirSync(f.home).filter(n => n.startsWith('.rollback-')).length));
    await f.registry.install(f.make('1.1.0'));
    await f.registry.install(f.make('2.0.0', 2));
    assert.deepEqual(saved, [0, 1]);
    assert.equal(copies, 0, '主线程不得同步复制包或备份工作数据');
  } finally {
    fs.copyFileSync = copy;
    await f.registry.close();
  }
});

await test('同数据格式更新不应遍历业务目录，升级有完整副本，失败仍能启动原版', async () => {
  const f = fixture();
  await f.registry.install(f.make('1.0.0'), { enabled: true });
  fs.writeFileSync(f.state, 'old');
  f.onStart(cfg => {
    const snapshots = fs.readdirSync(f.home).filter(name => name.startsWith('.rollback-'));
    if (cfg.version === '1.0.1') assert.deepEqual(snapshots, []);
    if (cfg.version === '2.0.0') {
      assert.equal(snapshots.length, 1);
      assert.equal(fs.readFileSync(path.join(f.home, snapshots[0], 'user.txt'), 'utf8'), 'old');
      fs.writeFileSync(f.state, 'partial');
      throw Error('模拟启动失败');
    }
  });
  await f.registry.install(f.make('1.0.1'));
  await assert.rejects(f.registry.install(f.make('2.0.0', 2)));
  assert.deepEqual(f.opened, ['1.0.0', '1.0.1', '2.0.0', '1.0.1']);
  assert.equal(fs.readFileSync(f.state, 'utf8'), 'old');
  await f.registry.close();
});

await test('停用期间更新在首次启用时比较真正使用的旧数据格式', async () => {
  const f = fixture();
  await f.registry.install(f.make('1.0.0'), { enabled: true });
  fs.writeFileSync(f.state, 'original');
  await f.registry.disable(f.id);
  await f.registry.install(f.make('2.0.0', 2));
  const reopened = f.open();
  const snapshots = () => fs.readdirSync(f.home).filter(name => name.startsWith('.rollback-'));
  let seen;
  f.onStart(() => {
    seen = snapshots();
    fs.writeFileSync(f.state, 'partial');
    throw Error('模拟启动失败');
  });
  const current = reopened.get(f.id);
  await assert.rejects(reopened.enable(f.id));
  assert.deepEqual(seen, ['.rollback-' + current.revision]);
  assert.equal(reopened.get(f.id).version, '1.0.0');
  assert.equal(fs.readFileSync(f.state, 'utf8'), 'original');
  await reopened.close();
});

await test('同一扩展并发安装仍按调用顺序提交，关闭后不残留临时包', async () => {
  const f = fixture();
  const a = f.registry.install(f.make('1.0.0'), { enabled: true });
  const b = f.registry.install(f.make('1.1.0'));
  await Promise.all([a, b]);
  assert.deepEqual(f.opened, ['1.0.0', '1.1.0']);
  await f.registry.close();
  assert.ok(!fs.readdirSync(path.dirname(f.home)).some(n => n.startsWith('.install-')));
});

await test('首次安装启动失败后，异步删除目录不能留下下次启动看见的损坏记录', async () => {
  const f = fixture();
  f.onStart(() => { throw Error('启动失败'); });
  await assert.rejects(f.registry.install(f.make('1.0.0'), { enabled: true }));
  await f.registry.close();
  assert.deepEqual(f.open().list(), []);
});

function versions(f) {
  return fs.readdirSync(f.home).filter(v => /^\d/.test(v) && fs.existsSync(path.join(f.home, v, 'main.js'))).sort();
}

await test('成功更新仅保留当前与上一包，重启和只改设置不删历史副本或用户文件', async () => {
  const f = fixture();
  for (const version of ['1.0.0', '1.1.0']) await f.registry.install(f.make(version), { enabled: true });
  fs.writeFileSync(f.state, 'keep');
  const side = path.join(f.home, '1.2.3');
  fs.mkdirSync(side);
  fs.writeFileSync(path.join(side, 'user.txt'), 'keep');
  const unreadable = path.join(f.home, '.note');
  fs.writeFileSync(unreadable, 'hello');
  const shadow = path.join(f.home, '1.2.4');
  fs.symlinkSync(side, shadow, process.platform === 'win32' ? 'junction' : 'dir');
  await f.registry.install(f.make('1.2.0'));
  await f.registry.configure(f.id, { maxOpen: 5 });
  await f.registry.close();
  const fresh = f.open();
  await fresh.startAll();
  assert.deepEqual(versions(f), ['1.1.0', '1.2.0']);
  assert.equal(fs.readFileSync(f.state, 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(side, 'user.txt'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(unreadable, 'utf8'), 'hello');
  assert.ok(fs.lstatSync(shadow).isSymbolicLink());
  await fresh.close();
});

await test('停用时连续换版保留实际可回滚的旧包，首次启用成功后才允许淘汰', async () => {
  const f = fixture();
  await f.registry.install(f.make('1.0.0'), { enabled: true });
  await f.registry.disable(f.id);
  await f.registry.install(f.make('2.0.0', 2));
  await f.registry.install(f.make('3.0.0', 3));
  await f.registry.close();
  assert.deepEqual(versions(f), ['1.0.0', '3.0.0']);
  const fresh = f.open();
  await fresh.enable(f.id);
  await fresh.install(f.make('3.1.0', 3));
  assert.deepEqual(versions(f), ['3.0.0', '3.1.0']);
  await fresh.close();
});

await test('更新失败不能提前清掉上次成功启用的包', async () => {
  const f = fixture();
  await f.registry.install(f.make('1.0.0'), { enabled: true });
  await f.registry.install(f.make('1.1.0'));
  f.onStart(cfg => { if (cfg.version === '1.2.0') throw Error('未启动'); });
  await assert.rejects(f.registry.install(f.make('1.2.0')));
  assert.deepEqual(versions(f), ['1.0.0', '1.1.0']);
  await f.registry.close();
});
