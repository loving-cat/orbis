/** 以隔离目录和受控生命周期验证设置密文、升级回退与卸载。 */
import assert from 'node:assert/strict';
import { confirmUpdate } from '../fixtures/extension-update.mjs';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createExtensionRegistry } from '../../src/extensions/registry.js';

// Windows 的 TEMP 常是 8.3 短名，macOS 的 /var 是链接。下面要拿路径比较或交给子进程，先换成真实路径。
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-extension-reg-')));
process.once('exit', () => fs.rmSync(tmp, { force: true, recursive: true }));
const secret = crypto.randomUUID();
const settings = {
  source: { type: 'folder', title: '目录', required: true }, code: { type: 'string', secret: true, title: '密钥' },
  visible: { type: 'boolean', title: '显示', default: false },
  count: { type: 'number', title: '上限' },
  format: { type: 'select', title: '输出', options: ['json', 'png'] },
};
function make() {
  const dir = fs.mkdtempSync(path.join(tmp, 'case-'));
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dataDir, 'workspace');
  const folder = path.join(dir, '素材 dir');
  fs.mkdirSync(folder);
  const id = 'media';
  const writePack = (version, extra = {}) => {
    const source = path.join(dir, 'source-' + version);
    fs.mkdirSync(source);
    const pack = { protocol: 1, id, name: '媒体', publisher: 'Demo', version, main: 'main.js', permissions: ['tasks'],
      dataVersion: 1, tools: { find: { title: '查找', effect: 'read' } }, settings, ...extra };
    fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify(pack));
    fs.writeFileSync(path.join(source, 'main.js'), 'throw Error("not run")');
    return source;
  };
  const calls = [];
  let registry, onStart;
  const opts = {
    dataDir, workspace, secretsKey: crypto.randomBytes(32),
    async start(cfg) {
      calls.push('start-' + cfg.version);
      assert.equal(registry.resolve(cfg.id).revision, cfg.revision);
      return onStart?.(cfg);
    },
    async stop(ext) { calls.push('stop-' + ext); },
    onChange(ext) { calls.push('change-' + ext); },
  };
  registry = createExtensionRegistry(opts);
  const cfg = { settings: { source: folder, code: secret }, botIds: ['a'], rooms: ['dm_a'], enabled: true };
  return { dir, id, folder, registry, dataDir, workspace, opts, writePack, calls, cfg,
    hook: fn => { onStart = fn; }, reopen: extra => { registry = createExtensionRegistry({ ...opts, ...extra }); return registry; } };
}

await test('默认停用，授权快照与回调生命周期一致，公开数据无明文密钥', async () => {
  const f = make();
  const { registry, id, cfg, dataDir, folder } = f;
  const first = await registry.install(f.writePack('1.0.0'));
  assert.equal(first.enabled, false);
  assert.equal(registry.get('missing'), null);
  await assert.rejects(registry.enable(id), /目录/);
  await registry.configure(id, cfg);
  const run = registry.resolve(id);
  assert.equal(run.settings.code, secret);
  assert.equal(run.settings.visible, false);
  assert.equal(run.settings.source, fs.realpathSync.native(folder));
  assert.ok(run.readRoots.includes(run.settings.source));
  assert.ok(!run.writeRoots.includes(run.settings.source));
  assert.ok(run.permissionArgs.includes('--allow-fs-read=' + path.join(fs.realpathSync.native(dataDir), 'extension-actions', id, 'snapshots', run.installScope)));
  assert.ok(!run.readRoots.some(r => r.includes('snapshots')));
  assert.ok(run.writeRoots.includes(run.exchangeDir));
  assert.ok(fs.existsSync(path.join(run.exchangeDir, '.gitignore')));
  assert.deepEqual(registry.get(id).secretKeys, ['code']);
  assert.ok(!JSON.stringify(registry.list()).includes(secret));
  for (const file of fs.readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
    if (file.isFile()) assert.ok(!fs.readFileSync(path.join(file.parentPath, file.name), 'utf8').includes(secret));
  }
  f.calls.length = 0;
  await registry.configure(id, { settings: { count: 7, format: 'png' } });
  assert.deepEqual(f.calls, ['stop-media', 'start-1.0.0', 'change-media']);
  const updated = registry.resolve(id);
  assert.equal(updated.settings.code, secret);
  assert.notEqual(updated.grantRevision, run.grantRevision);
  assert.notEqual(updated.approvalRevision, run.approvalRevision);
  assert.equal(updated.snapshotDir, run.snapshotDir);
  await registry.disable(id);
  assert.equal(registry.get(id).enabled, false);
  await registry.enable(id);
  assert.equal(registry.resolve(id).grantRevision, updated.grantRevision);
  await registry.close();
  const reopened = f.reopen();
  await reopened.startAll();
  assert.equal(reopened.resolve(id).settings.code, secret);
  const wrongKey = createExtensionRegistry({ ...f.opts, secretsKey: crypto.randomBytes(32) });
  assert.ok(!JSON.stringify(wrongKey.list()).includes(secret));
  await assert.rejects(wrongKey.configure(id, { settings: { visible: true } }), /密钥|解密/);
  assert.equal(f.reopen().resolve(id).settings.code, secret);
});

await test('加 Bot、换会话、调额度和权限没变的更新沿用批准，设置、密钥、权限和重装都不沿用', async () => {
  const f = make();
  const { registry, id, writePack } = f;
  await registry.install(writePack('1.0.0'), f.cfg);
  const first = registry.resolve(id);
  const keep = async change => { await change(); assert.equal(registry.resolve(id).approvalRevision, first.approvalRevision); };
  await keep(() => registry.configure(id, { botIds: ['a', 'b'] }));
  await keep(() => registry.configure(id, { rooms: ['dm_b'], maxOpen: 5 }));
  await keep(() => registry.install(writePack('1.0.1')));
  await keep(async () => { await registry.disable(id); await registry.enable(id); });
  assert.notEqual(registry.resolve(id).grantRevision, first.grantRevision);
  assert.equal(registry.resolve(id).snapshotDir, first.snapshotDir);

  const seen = new Set([first.approvalRevision]);
  for (const change of [
    () => registry.configure(id, { settings: { count: 7 } }),
    () => registry.configure(id, { settings: { code: crypto.randomUUID() } }),
    () => confirmUpdate(registry, writePack('1.1.0', { actions: { share: { title: '发文' } } })),
    () => confirmUpdate(registry, writePack('1.2.0', { permissions: ['tasks', 'workspace'], actions: { share: { title: '发文' } } })),
  ]) {
    await change();
    const { approvalRevision, installScope } = registry.resolve(id);
    assert.ok(!seen.has(approvalRevision));
    assert.equal(installScope, first.installScope);
    seen.add(approvalRevision);
  }
  await registry.uninstall(id);
  await registry.install(writePack('1.0.2'), f.cfg);
  const fresh = registry.resolve(id);
  assert.ok(!seen.has(fresh.approvalRevision));
  assert.notEqual(fresh.snapshotDir, first.snapshotDir);
  assert.ok(!fresh.permissionArgs.some(p => p.includes(first.snapshotDir)));
});

await test('错误设置、未声明权限、危险授权目录与链接均拒绝，不干扰原实例', async () => {
  const { registry, writePack, id, cfg, dataDir, dir, calls, folder } = make();
  await registry.install(writePack('1.0.0'), cfg);
  const alias = path.join(dir, 'link');
  fs.symlinkSync(folder, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const original = registry.get(id);
  calls.length = 0;
  for (const value of [
    { visible: 'true' }, { count: '10' }, { format: 'zip' }, { hiddenField: true },
    { source: dataDir }, { source: dir }, { source: path.join(dataDir, 'extensions') },
    { source: alias }, { source: '*invalid' },
  ]) await assert.rejects(registry.configure(id, { settings: value }));
  assert.deepEqual(calls, []);
  assert.deepEqual(registry.get(id), original);
  await assert.rejects(registry.install(writePack('2.0.0', { permissions: ['processes'] })), /确认/);
  await assert.rejects(registry.install(writePack('2.0.1', { permissions: ['admin'] }), { confirm: true }));
  await assert.rejects(registry.install(writePack('2.0.2', { actions: { share: { title: '发文' } } })), /确认/);
  assert.deepEqual(calls, []);
});

await test('升级失败回滚数据、配置与启用版本，卸载不删除数据与动作', async () => {
  const f = make();
  const { registry, writePack, id, cfg, dataDir } = f;
  await registry.install(writePack('1.0.0'), cfg);
  const run = registry.resolve(id);
  const state = path.join(run.dataDir, 'records.json');
  fs.writeFileSync(state, 'old');
  const action = path.join(dataDir, 'extension-actions', id, 'history.json');
  fs.writeFileSync(action, 'kept');
  f.calls.length = 0;
  f.hook(cfg => {
    if (cfg.version === '1.1.0') {
      fs.writeFileSync(state, 'new');
      throw new Error('error ' + secret);
    }
  });
  await assert.rejects(registry.install(writePack('1.1.0', { dataVersion: 2 })), e => !String(e).includes(secret));
  assert.equal(registry.get(id).version, '1.0.0');
  assert.equal(registry.resolve(id).settings.code, secret);
  assert.equal(fs.readFileSync(state, 'utf8'), 'old');
  assert.ok(f.calls.includes('start-1.0.0'));
  await registry.close();
  const fresh = f.reopen();
  assert.equal(fresh.get(id).version, '1.0.0');
  await fresh.startAll();
  await fresh.install(writePack('1.2.0', { dataVersion: 2 }));
  assert.equal(fresh.get(id).version, '1.2.0');
  await fresh.uninstall(id);
  assert.equal(fresh.get(id), null);
  assert.equal(fs.readFileSync(state, 'utf8'), 'old');
  assert.equal(fs.readFileSync(action, 'utf8'), 'kept');
});

await test('启动失败的原因交给用户，只放行宿主打过码的说法', async () => {
  const f = make();
  const { registry, id, cfg } = f;
  const fail = extra => f.hook(() => { throw Object.assign(Error('平台没连上'), extra); });
  fail({ redacted: true });
  await assert.rejects(registry.install(f.writePack('1.0.0'), cfg), /平台没连上/);
  fail();
  await assert.rejects(registry.install(f.writePack('1.0.1'), cfg), err => !err.message.includes('平台没连上'));
  f.hook(null);
  await registry.install(f.writePack('1.0.2'), cfg);
  await registry.close();
  const reopened = f.reopen();
  fail({ redacted: true });
  await reopened.startAll();
  assert.match(reopened.get(id).error, /平台没连上/);
});

await test('一个已安装包损坏时仍能启动其它扩展，不启用篡改后的清单', async () => {
  const f = make();
  const { registry, writePack, id, cfg } = f;
  await registry.install(writePack('1.0.0'), cfg);
  await registry.install(writePack('1.2.0', { id: 'another' }), cfg);
  await registry.close();
  const json = path.join(registry.resolve(id).packageDir, 'orbis-extension.json');
  const manifest = JSON.parse(fs.readFileSync(json, 'utf8'));
  manifest.permissions.push('files');
  fs.writeFileSync(json, JSON.stringify(manifest));
  const second = f.reopen();
  f.calls.length = 0;
  await second.startAll();
  assert.deepEqual(f.calls.filter(c => c.startsWith('start-')), ['start-1.2.0']);
});

await test('升级 Orbis 后版本不合的扩展仍列出来，能停用、更新和卸载，装上适配版本后设置还在', async () => {
  const f = make();
  const { id, cfg } = f;
  const pack = (version, orbis) => f.writePack(version, { engines: { orbis } });
  const old = f.reopen({ version: '2.2.0' });
  await old.install(pack('1.0.0', '~2.2.0'), cfg);
  await old.close();

  let registry = f.reopen({ version: '2.3.0' });
  f.calls.length = 0;
  await registry.startAll();
  assert.ok(!f.calls.some(c => c.startsWith('start-')));
  const [listed] = registry.list();
  assert.equal(listed.version, '1.0.0');
  assert.match(listed.error, /~2\.2\.0.*2\.3\.0/);
  assert.equal(registry.resolve(id), null);
  await assert.rejects(registry.configure(id, { maxOpen: 5 }), /2\.3\.0/);
  await registry.disable(id);
  assert.equal(registry.get(id).enabled, false);
  assert.match(registry.get(id).error, /2\.3\.0/, '停用后仍要说明为什么不能启用');
  await registry.close();

  registry = f.reopen({ version: '2.3.0' });
  await registry.install(pack('1.1.0', '>=2.2.0'), { enabled: true });
  assert.equal(registry.get(id).error, undefined);
  assert.equal(registry.resolve(id).settings.code, secret);
  await registry.close();
  registry = f.reopen({ version: '1.9.0' });
  assert.match(registry.get(id).error, />=2\.2\.0/);
  await registry.uninstall(id);
  assert.deepEqual(registry.list(), []);
});

await test('安装记录损坏的扩展仍列出来，重装保留数据，重装失败恢复原样，也能直接卸载', async () => {
  const f = make();
  const { id, cfg } = f;
  await f.registry.install(f.writePack('1.0.0'), cfg);
  const { dataDir } = f.registry.resolve(id);
  fs.writeFileSync(path.join(dataDir, 'records.json'), 'mine');
  await f.registry.close();
  const packages = path.join(f.dataDir, 'extensions');
  const damage = () => fs.writeFileSync(path.join(packages, id, 'registry.json'), '{"id":');
  damage();

  let registry = f.reopen();
  await registry.startAll();
  const [listed] = registry.list();
  assert.deepEqual([listed.id, listed.damaged, listed.enabled, listed.botIds], [id, true, false, []]);
  assert.ok(listed.error);
  assert.deepEqual(Object.keys(listed.manifest.tools), []);
  f.hook(() => { throw Error('启动不了'); });
  await assert.rejects(registry.install(f.writePack('1.0.1'), cfg));
  assert.equal(registry.get(id).damaged, true);
  assert.ok(fs.existsSync(path.join(packages, id, '1.0.0', 'main.js')));
  f.hook(null);
  // 同一个版本也能重装：原来的目录已经挪开。
  await registry.install(f.writePack('1.0.0+again', { version: '1.0.0' }), cfg);
  assert.equal(registry.get(id).damaged, undefined);
  assert.equal(registry.get(id).error, undefined);
  assert.equal(fs.readFileSync(path.join(registry.resolve(id).dataDir, 'records.json'), 'utf8'), 'mine');
  assert.equal(fs.readdirSync(packages).filter(name => name.startsWith('.damaged-')).length, 1);
  await registry.close();

  damage();
  registry = f.reopen();
  await registry.uninstall(id);
  assert.deepEqual(registry.list(), []);
  assert.ok(!fs.existsSync(path.join(packages, id)));
  assert.equal(fs.readFileSync(path.join(dataDir, 'records.json'), 'utf8'), 'mine');
});

await test('工作目录不得包含主数据目录，运行权限的准备失败时不启动', async () => {
  const f = make();
  const registry = createExtensionRegistry({ ...f.opts, workspace: f.dir });
  await assert.rejects(registry.install(f.writePack('1.0.0'), f.cfg), /目录/);
  assert.ok(!f.calls.some(c => c.startsWith('start-')));
});

await test('选中目录被移走时仍然能停用，未提交凭据不因此丢失', async () => {
  const f = make();
  await f.registry.install(f.writePack('1.0.0'), f.cfg);
  fs.renameSync(f.folder, f.folder + '-moved');
  await f.registry.disable(f.id);
  assert.equal(f.registry.get(f.id).enabled, false);
  assert.equal(f.calls.at(-2), 'stop-media');
  assert.deepEqual(f.registry.get(f.id).secretKeys, ['code']);
  fs.renameSync(f.folder + '-moved', f.folder);
  await f.registry.enable(f.id);
  assert.equal(f.registry.resolve(f.id).settings.code, secret);
});

await test('以真实 Node 权限启动，包和快照只能读，扩展数据和交换目录能写，台账和主数据拒绝读取', async () => {
  const f = make();
  await f.registry.install(f.writePack('1.0.0'), f.cfg);
  const cfg = f.registry.resolve(f.id);
  const readable = [cfg.packageDir, cfg.snapshotDir, f.folder];
  const writable = [cfg.dataDir, cfg.exchangeDir];
  const forbidden = [f.dataDir, path.dirname(cfg.snapshotDir), path.join(f.workspace, '_extensions', 'else')];
  for (const dir of [...readable, ...writable, ...forbidden]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'test'), 'ok');
  }
  const run = spawnSync(process.execPath, [...cfg.permissionArgs, '-e', [
    'const fs=require("node:fs"), path=require("node:path"), assert=require("node:assert/strict");',
    'const [read,write,deny]=JSON.parse(process.argv[1]);',
    'const file=dir=>path.join(dir,"test");',
    'for (const dir of [...read,...write]) assert.equal(fs.readFileSync(file(dir),"utf8"),"ok");',
    'for (const dir of write) fs.writeFileSync(file(dir),"changed");',
    'for (const dir of [...read,...deny]) assert.throws(()=>fs.writeFileSync(file(dir),"forbidden"),{code:"ERR_ACCESS_DENIED"});',
    'for (const dir of deny) assert.throws(()=>fs.readFileSync(file(dir)),{code:"ERR_ACCESS_DENIED"});',
  ].join('\n'), JSON.stringify([readable, writable, forbidden])],
  { encoding: 'utf8', windowsHide: true, env: {}, cwd: cfg.packageDir, timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr);
});

await test('密钥改为公开字段时不得自动承接旧值，更新后授权变更要二次确认', async () => {
  const f = make();
  await f.registry.install(f.writePack('1.0.0'), f.cfg);
  const target = f.writePack('1.1.0', { settings: { ...settings, code: { title: '新名称', type: 'string' } } });
  await assert.rejects(f.registry.install(target), /确认/);
  await confirmUpdate(f.registry, target);
  assert.ok(!JSON.stringify(f.registry.list()).includes(secret));
  assert.equal(f.registry.resolve(f.id).settings.code, undefined);
  assert.deepEqual(f.registry.get(f.id).secretKeys, []);
});

/** 只在临时数据根重建断电后的磁盘布局。重启时只认已持久化的安装记录。 */
async function interrupted() {
  const f = make();
  const first = await f.registry.install(f.writePack('1.0.0'), f.cfg);
  const home = path.join(f.dataDir, 'extensions', f.id);
  const data = f.registry.resolve(f.id).dataDir;
  const state = path.join(data, 'version.txt');
  fs.writeFileSync(state, 'old');
  const source = f.writePack('2.0.0', { dataVersion: 2 });
  const snapshot = path.join(home, '.rollback-' + first.revision);
  const content = () => fs.readFileSync(state, 'utf8');
  const copy = () => fs.cpSync(data, snapshot, { recursive: true });
  return { ...f, first, home, data, state, source, snapshot, copy, content };
}

await test('更新途中掉电，先还原旧数据，残留的新包不阻止重装', async () => {
  const f = await interrupted();
  await f.registry.close();
  f.copy();
  fs.writeFileSync(f.state, 'half');
  fs.cpSync(f.source, path.join(f.home, '2.0.0'), { recursive: true });
  const opened = [];
  f.hook(cfg => opened.push([cfg.version, f.content()]));
  const fresh = f.reopen();
  await fresh.startAll();
  assert.deepEqual(opened, [['1.0.0', 'old']]);
  await fresh.install(f.source);
  assert.equal(fresh.get(f.id).version, '2.0.0');
  await fresh.close();
});

await test('复制到一半的草稿不能覆盖原件', async () => {
  const f = await interrupted();
  await f.registry.close();
  const draft = path.join(f.home, '.copying-interrupted');
  fs.mkdirSync(draft);
  fs.writeFileSync(path.join(draft, 'version.txt'), 'half');
  await f.reopen().startAll();
  assert.equal(f.content(), 'old');
  assert.equal(fs.existsSync(draft), false);
});

await test('还原时已移走半成品但未换回副本，重启接续还原', async () => {
  const f = await interrupted();
  await f.registry.close();
  f.copy();
  fs.writeFileSync(f.state, 'half');
  fs.renameSync(f.data, f.snapshot + '-failed');
  const fresh = f.reopen();
  await fresh.startAll();
  assert.equal(f.content(), 'old');
  assert.equal(fs.existsSync(f.snapshot + '-failed'), false);
});

await test('新记录落盘后断电，旧副本不能回盖新版数据', async () => {
  const f = await interrupted();
  await f.registry.install(f.source);
  await f.registry.close();
  f.copy();
  fs.writeFileSync(f.state, 'new');
  const fresh = f.reopen();
  await fresh.startAll();
  assert.equal(f.content(), 'new');
  assert.equal(fresh.get(f.id).version, '2.0.0');
  assert.equal(fs.existsSync(f.snapshot), false);
});

await test('停用时更新，首次启用中断，按实际持久化的停用版本恢复', async () => {
  const f = await interrupted();
  await f.registry.disable(f.id);
  const pending = await f.registry.install(f.source);
  await f.registry.close();
  fs.cpSync(f.data, path.join(f.home, '.rollback-' + pending.revision), { recursive: true });
  fs.writeFileSync(f.state, 'half');
  f.calls.length = 0;
  const fresh = f.reopen();
  await fresh.startAll();
  assert.deepEqual(f.calls, []);
  assert.equal(f.content(), 'old');
  await fresh.enable(f.id);
  assert.equal(fresh.get(f.id).version, '2.0.0');
});

await test('退回同一数据格式的旧版本后重启，不能重放此前残留的旧副本', async () => {
  const f = await interrupted();
  await f.registry.install(f.writePack('1.1.0'));
  f.copy();
  fs.writeFileSync(f.state, 'latest');
  await f.registry.install(path.join(f.dir, 'source-1.0.0'));
  await f.registry.close();
  const fresh = f.reopen();
  await fresh.startAll();
  assert.equal(fresh.get(f.id).version, '1.0.0');
  assert.equal(f.content(), 'latest');
  assert.equal(fs.existsSync(f.snapshot), false);
});

await test('还原被占用时禁止运行、改配置、重装和卸载，释放后可重启恢复', async () => {
  const f = await interrupted();
  await f.registry.close();
  f.copy();
  fs.writeFileSync(f.state, 'half');
  const rename = fs.renameSync;
  const fresh = f.reopen();
  f.calls.length = 0;
  try {
    fs.renameSync = (a, b) => {
      if (a === f.snapshot) throw Object.assign(Error('in use'), { code: 'EIO' });
      return rename(a, b);
    };
    await fresh.startAll();
    assert.deepEqual(f.calls, []);
    assert.match(fresh.get(f.id).error, /占用.*重启/);
    assert.equal(fresh.resolve(f.id), null);
    for (const action of [() => fresh.enable(f.id), () => fresh.disable(f.id),
      () => fresh.install(f.source), () => fresh.uninstall(f.id)]) {
      await assert.rejects(action, /占用.*重启/);
    }
    assert.equal(fs.readFileSync(path.join(f.snapshot, 'version.txt'), 'utf8'), 'old');
  } finally { fs.renameSync = rename; }
  await f.reopen().startAll();
  assert.equal(f.content(), 'old');
});

await test('损坏扩展重装已握手但安装记录落盘失败，原目录和当前占位仍可见', async () => {
  const f = make();
  await f.registry.install(f.writePack('1.0.0'), f.cfg);
  await f.registry.close();
  const home = path.join(f.dataDir, 'extensions', f.id);
  const record = path.join(home, 'registry.json');
  fs.writeFileSync(record, '{');
  const fresh = f.reopen();
  const old = fresh.get(f.id);
  assert.equal(old.damaged, true);
  const source = f.writePack('1.1.0');
  const rename = fs.renameSync;
  try {
    fs.renameSync = (a, b) => {
      if (b === record) throw Object.assign(Error('write failed'), { code: 'EIO' });
      return rename(a, b);
    };
    await assert.rejects(fresh.install(source, f.cfg), { code: 'E_INTERNAL' });
  } finally { fs.renameSync = rename; }
  assert.deepEqual(fresh.list(), [old]);
  assert.equal(fs.readFileSync(record, 'utf8'), '{');
  assert.ok(fs.existsSync(path.join(home, '1.0.0', 'main.js')));
  assert.equal((await fresh.install(source, f.cfg)).version, '1.1.0');
  await fresh.close();
});
