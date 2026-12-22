/** 升级、数据备份与安装目录生命周期。仅用临时包和本地假宿主。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createExtensionRegistry } from '../../src/extensions/registry.js';
import { copyDirectory } from '../../src/extensions/install.js';

// Windows 的 TEMP 常是 8.3 短名，macOS 的 /var 是链接。下面要拿路径比较，先换成真实路径。
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ext-packages-')));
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
  return { id, dir, home, data, dataDir, workspace, state, make, opened, open, registry: open(), onStart(fn) { hook = fn; } };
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

const program = (registry, id) => fs.readFileSync(path.join(registry.resolve(id).packageDir, 'main.js'), 'utf8');
const programs = f => fs.readdirSync(f.home).filter(v => /^(?:\d|\.slot-)/.test(v)
  && fs.existsSync(path.join(f.home, v, 'main.js'))).map(v => fs.readFileSync(path.join(f.home, v, 'main.js'), 'utf8')).sort();

await test('重装当前版本按新代码启动，复用原授权，改设置与重启后仍指向实际生效的包', async () => {
  const f = fixture();
  const first = await f.registry.install(f.make('1.0.0', 1, 'old'), { enabled: true });
  const firstDir = f.registry.resolve(f.id).packageDir;
  const grant = f.registry.resolve(f.id).approvalRevision;
  const again = await f.registry.install(f.make('1.0.0', 1, 'new'));
  assert.notEqual(first.revision, again.revision);
  assert.equal(again.version, first.version);
  assert.equal(program(f.registry, f.id), 'new');
  assert.equal(f.registry.resolve(f.id).approvalRevision, grant);
  assert.equal(fs.readFileSync(path.join(firstDir, 'main.js'), 'utf8'), 'old');
  await f.registry.configure(f.id, { maxOpen: 6 });
  await f.registry.close();
  const fresh = f.open();
  await fresh.startAll();
  assert.equal(program(fresh, f.id), 'new');
  await fresh.install(f.make('1.0.0', 1, 'third'));
  assert.deepEqual(programs(f), ['new', 'third']);
  await fresh.close();
});

await test('同版重装启动失败仍可原地恢复旧包与原数据格式，不能在新格式上降级', async () => {
  const f = fixture();
  await f.registry.install(f.make('1.0.0', 1, 'old'), { enabled: true });
  fs.writeFileSync(f.state, 'original');
  f.onStart((_cfg, code) => {
    if (code === 'broken') {
      fs.writeFileSync(f.state, 'partial');
      throw Error('模拟迁移失败');
    }
  });
  await assert.rejects(f.registry.install(f.make('1.0.0', 2, 'broken')));
  assert.deepEqual(f.opened, ['old', 'broken', 'old']);
  assert.equal(fs.readFileSync(f.state, 'utf8'), 'original');
  assert.equal(program(f.registry, f.id), 'old');
  await f.registry.install(f.make('1.0.0', 2, 'good'));
  await assert.rejects(f.registry.install(f.make('1.0.0', 1, 'too old')), /降级/);
  assert.equal(program(f.registry, f.id), 'good');
  await f.registry.close();
});

await test('写登记失败时重启仍能找回同版本旧代码，重试同一个安装包可成功', async () => {
  const f = fixture();
  await f.registry.install(f.make('1.0.0', 1, 'old'), { enabled: true });
  await f.registry.install(f.make('1.0.0', 1, 'second'));
  const source = f.make('1.0.0', 1, 'third');
  const orig = fs.renameSync;
  try {
    fs.renameSync = (a,b) => {
      if (b === path.join(f.home, 'registry.json')) throw Object.assign(Error('无法保存'), {code:'EIO'});
      return orig(a,b);
    };
    await assert.rejects(f.registry.install(source));
  } finally { fs.renameSync = orig; }
  assert.equal(program(f.registry, f.id), 'second');
  await f.registry.close();
  const fresh = f.open();
  await fresh.startAll();
  assert.equal(program(fresh, f.id), 'second');
  await fresh.install(source);
  assert.equal(program(fresh, f.id), 'third');
  await fresh.close();
});

await test('停用后升级未启用时可改回已使用数据格式，或先同版替换再启用', async () => {
  const f = fixture();
  await f.registry.install(f.make('1.0.0', 1, 'old'), { enabled: true });
  await f.registry.disable(f.id);
  await f.registry.install(f.make('2.0.0', 2, 'pending'));
  await f.registry.install(f.make('1.0.0', 1, 'back'));
  await f.registry.install(f.make('1.0.0', 1, 'final'));
  await f.registry.close();
  const fresh = f.open();
  await fresh.startAll();
  assert.deepEqual(f.opened, ['old']);
  await fresh.enable(f.id);
  assert.equal(program(fresh, f.id), 'final');
  assert.deepEqual(programs(f), ['final', 'old']);
  await fresh.close();
});

for (const point of ['启动中', '登记后']) {
  await test('同版换包在' + point + '强制退出，代码与数据按已落盘记录恢复', async () => {
    const f = fixture();
    await f.registry.install(f.make('1.0.0', 1, 'old'), { enabled: true });
    fs.writeFileSync(f.state, 'old data');
    await f.registry.close();
    const source = f.make('1.0.0', 2, 'new');
    const entry = new URL('../../src/extensions/registry.js', import.meta.url).href;
    const child = `
      import fs from 'node:fs';
      import path from 'node:path';
      const { createExtensionRegistry } = await import(process.argv[1]);
      const { dataDir, workspace, state, home, source, point } = JSON.parse(process.argv[2]);
      const kill = () => { fs.writeFileSync(path.join(dataDir, 'crash'), point); process.kill(process.pid, 'SIGKILL'); };
      const rename = fs.renameSync;
      fs.renameSync = (a,b) => {
        rename(a,b);
        if (point === '登记后' && b === path.join(home,'registry.json')) kill();
      };
      const registry = createExtensionRegistry({dataDir, workspace, start: async cfg => {
        if (cfg.manifest.dataVersion !== 2) return;
        fs.writeFileSync(state, point === '启动中' ? 'half' : 'new data');
        if (point === '启动中') kill();
      }});
      await registry.startAll();
      await registry.install(source);
    `;
    const { home, dataDir, workspace, state } = f;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', child, entry,
      JSON.stringify({ point, home, dataDir, workspace, state, source })],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.notEqual(run.status, 0);
    assert.equal(run.error, undefined);
    assert.ok(fs.existsSync(path.join(dataDir, 'crash')), run.stderr);
    const fresh = f.open();
    await fresh.startAll();
    assert.equal(program(fresh, f.id), point === '启动中' ? 'old' : 'new');
    assert.equal(fs.readFileSync(f.state, 'utf8'), point === '启动中' ? 'old data' : 'new data');
    await fresh.install(source);
    assert.equal(program(fresh, f.id), 'new');
    await fresh.close();
  });
}

await test('更新前的备份逐个文件写实到磁盘，只读文件也能备份且属性不变', t => {
  const f = fixture();
  const source = path.join(f.dir, 'saved'), target = path.join(f.dir, 'backup'), inner = path.join('sub', 'locked.txt');
  fs.mkdirSync(path.join(source, 'sub'), { recursive: true });
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(source, 'user.txt'), '数据');
  fs.writeFileSync(path.join(source, inner), '只读');
  fs.chmodSync(path.join(source, inner), 0o444);
  const opened = new Map(), flushed = [];
  const open = fs.openSync, sync = fs.fsyncSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => { const fd = open(file, ...rest); opened.set(fd, path.relative(target, String(file))); return fd; });
  t.mock.method(fs, 'fsyncSync', fd => { flushed.push(opened.get(fd)); return sync(fd); });
  copyDirectory(source, target);
  assert.deepEqual(flushed.sort(), [inner, 'user.txt'].sort());
  assert.equal(fs.readFileSync(path.join(target, inner), 'utf8'), '只读');
  assert.equal(fs.statSync(path.join(target, inner)).mode & 0o200, 0);
  for (const dir of [source, target]) fs.chmodSync(path.join(dir, inner), 0o644);
});

await test('临时目录一时清不掉，不能把已经完成的安装、更新和卸载说成失败', async t => {
  const f = fixture();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to).startsWith('.cleanup-')) throw Object.assign(Error('目录被占用'), { code: 'EPERM' });
    return rename(from, to);
  });
  assert.equal((await f.registry.install(f.make('1.0.0'), { enabled: true })).version, '1.0.0');
  assert.equal((await f.registry.install(f.make('2.0.0', 2))).version, '2.0.0');
  const wrapped = path.join(f.dir, 'wrapped');
  fs.mkdirSync(wrapped);
  fs.renameSync(f.make('3.0.0', 2), path.join(wrapped, 'kit'));
  assert.equal((await f.registry.install(wrapped)).version, '3.0.0', '包外多一层文件夹时，安装后会剩下空的临时目录');
  assert.deepEqual(await f.registry.uninstall(f.id), { id: f.id, ok: true });
  assert.equal(f.registry.get(f.id), null);
  await f.registry.close();
});

await test('还原数据时目录被占用不到一秒，等它放开再还原，不用重启 Orbis', async t => {
  const f = fixture();
  await f.registry.install(f.make('1.0.0'), { enabled: true });
  fs.writeFileSync(f.state, 'old');
  f.onStart(cfg => {
    if (cfg.version !== '2.0.0') return;
    fs.writeFileSync(f.state, 'half');
    throw Error('启动失败');
  });
  const rename = fs.renameSync;
  let busy = 6;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('-failed') && busy-- > 0) throw Object.assign(Error('目录被占用'), { code: 'EPERM' });
    return rename(from, to);
  });
  await assert.rejects(f.registry.install(f.make('2.0.0', 2)));
  assert.equal(f.registry.get(f.id).error, undefined);
  assert.equal(f.registry.resolve(f.id).version, '1.0.0');
  assert.equal(fs.readFileSync(f.state, 'utf8'), 'old');
  await f.registry.close();
});
