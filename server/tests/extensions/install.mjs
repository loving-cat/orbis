/** 构造本地 ZIP 和文件夹，不含可执行测试包的安装脚本。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { createExtensionRegistry } from '../../src/extensions/registry.js';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ext-install-')));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const manifest = { protocol: 1, id: 'sample', name: '示例', version: '1.0.0',
  engines: { orbis: '>=2.1.5' }, main: 'src/入口.js', dataVersion: 1 };
let serial = 0;
function setup() {
  const dir = path.join(root, 'test-' + (++serial));
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dir, 'work');
  const registry = createExtensionRegistry({ dataDir, workspace, start: () => assert.fail('安装时不得启动') });
  const src = path.join(dir, 'package');
  fs.mkdirSync(path.join(src, 'src'), { recursive: true });
  fs.writeFileSync(path.join(src, 'orbis-extension.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(src, manifest.main), 'throw Error("不应执行")');
  return { registry, src, dataDir, workspace, dir };
}

function zip(file, contents) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, text, flags = {}] of contents) {
    const filename = Buffer.from(name), original = Buffer.from(text);
    const packed = flags.store ? original : deflateRawSync(original);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags.utf8 === false ? 0 : 0x800, 6);
    header.writeUInt16LE(flags.store ? 0 : 8, 8);
    header.writeUInt32LE(flags.crc ?? crc32(original), 14);
    header.writeUInt32LE(packed.length, 18);
    header.writeUInt32LE(flags.size ?? original.length, 22);
    header.writeUInt16LE(filename.length, 26);
    locals.push(header, filename, packed);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE(flags.link ? 0xa1ff0000 : flags.directory ? 0x41ed0000 : 0x81a40000, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, filename);
    offset += header.length + filename.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(contents.length, 8);
  end.writeUInt16LE(contents.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...locals, directory, end]));
}

const base = [['orbis-extension.json', JSON.stringify(manifest), { store: true }], [manifest.main, '/* 原文 */']];

await test('允许完整文件夹、包根 ZIP 和仅包一层的 ZIP，安装后默认不运行', async () => {
  for (const prefix of [null, '', 'sample/']) {
    const { registry, src, dataDir, dir } = setup();
    const file = path.join(dir, 'sample.zip');
    if (prefix !== null) zip(file, base.map(([name, ...rest]) => [prefix + name, ...rest]));
    const installed = await registry.install(prefix === null ? src : file);
    assert.equal(installed.enabled, false);
    assert.deepEqual(installed.botIds, []);
    assert.deepEqual(installed.rooms, []);
    const entry = path.join(dataDir, 'extensions', 'sample', '1.0.0', manifest.main);
    assert.ok(fs.existsSync(entry));
    if (prefix !== null) assert.equal(fs.readFileSync(entry, 'utf8'), '/* 原文 */');
    assert.ok(!fs.existsSync(path.join(path.dirname(entry), 'node_modules')));
  }
});

await test('PowerShell 和 .NET 的反斜杠目录分隔符与未标记的 UTF-8 中文入口', async () => {
  const { registry, dir, dataDir } = setup();
  const file = path.join(dir, 'dotnet.zip');
  zip(file, [['包\\src\\', '', { directory: true, store: true }],
    ...base.map(([name, text]) => ['包\\' + name.replaceAll('/', '\\'), text, { utf8: false }])]);
  await registry.install(file);
  assert.equal(fs.readFileSync(path.join(dataDir, 'extensions', 'sample', '1.0.0', manifest.main), 'utf8'), '/* 原文 */');
});

await test('访达的 __MACOSX 和 .DS_Store 不遮挡单层包，不写入安装目录', async () => {
  const { registry, dir, dataDir } = setup();
  const file = path.join(dir, 'finder.zip');
  zip(file, [['__MACOSX/', '', { directory: true, store: true }],
    ['__MACOSX/包/._main.js', 'extra'], ['.DS_Store', 'root'], ['包/src/.DS_Store', 'inner'],
    ...base.map(([name, text]) => ['包/' + name, text])]);
  await registry.install(file);
  const folder = path.join(dataDir, 'extensions', 'sample', '1.0.0');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['orbis-extension.json', 'src']);
  assert.deepEqual(fs.readdirSync(path.join(folder, 'src')), ['入口.js']);
});

await test('无标记且不是 UTF-8 的文件名按系统编码读取，显式 UTF-8 错误不准回退', async () => {
  const { registry, dir, dataDir } = setup();
  const file = path.join(dir, 'local.zip');
  const previous = process.env.LC_ALL;
  const raw = Buffer.concat([Buffer.from('src/'), Buffer.from('c8ebbfda', 'hex'), Buffer.from('.js')]);
  try {
    // Windows 按这台机器的实际 ANSI 代码页，Unix 进程在隔离测试里指定编码。
    const win = process.platform === 'win32';
    const code = win ? execFileSync(path.join(process.env.SYSTEMROOT, 'System32', 'reg.exe'),
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
      { windowsHide: true, encoding: 'utf8' }).match(/\bACP\s+REG_SZ\s+(\d+)/i)?.[1] : null;
    if (!win) process.env.LC_ALL = 'zh_CN.GBK';
    zip(file, [base[0], [raw, 'opaque']]);
    await assert.rejects(registry.install(file), err => Boolean(err.code));
    zip(file, [base[0], [raw, 'opaque', { utf8: false }]]);
    if (!win || code === '936') {
      await registry.install(file);
      assert.equal(fs.readFileSync(path.join(dataDir, 'extensions', 'sample', '1.0.0', manifest.main), 'utf8'), 'opaque');
    } else {
      await assert.rejects(registry.install(file), err => Boolean(err.code));
    }
  } finally {
    if (previous === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = previous;
  }
});

await test('ZIP 严格校验真实长度、CRC、目录边界、软链接和同名路径冲突', async () => {
  const { registry, dir, dataDir } = setup();
  const file = path.join(dir, 'sample.zip');
  for (const extra of [
    ['../escaped.txt', 'no'], ['..\\outside', 'no'], ['nested/../../escape', 'no'],
    ['C:/escaped.txt', 'no'], ['/escape', 'no'], ['file:stream', 'no'], ['nul.txt', 'no'],
    ['ORBiS-extension.json', 'shadow'], ['src/入口.js', 'duplicate'],
    ['link', '../other', { link: true }], ['big', 'x', { size: 200 * 1024 * 1024 }],
    ['src\\入口.js', 'separator collision'], ['src\\..\\escape', 'traversal'],
    ['__MACOSX\\..\\escape', 'hidden traversal'], ['__MACOSX/._link', 'hidden link', { link: true }],
    ['.DS_Store', 'corrupt hidden file', { crc: 0 }],
    ['bad', 'abc', { crc: 0 }], ['liar', 'x'.repeat(1024 * 32), { size: 1 }],
  ]) {
    zip(file, [...base, extra]);
    await assert.rejects(registry.install(file), err => Boolean(err.code));
    assert.deepEqual(registry.list(), []);
    assert.equal(fs.existsSync(path.join(dataDir, 'extensions', 'sample', '1.0.0')), false);
  }
  zip(file, base);
  const bytes = fs.readFileSync(file);
  bytes[30] ^= 1;
  fs.writeFileSync(file, bytes);
  await assert.rejects(registry.install(file));
  fs.writeFileSync(file, bytes.subarray(0, 80));
  await assert.rejects(registry.install(file));
});

await test('文件夹不接受缺失入口、符号链接和超出总量的文件', async () => {
  const { registry, src, dir } = setup();
  const target = path.join(dir, 'other');
  fs.mkdirSync(target);
  const link = path.join(src, 'alias');
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(registry.install(src), /链接/);
  fs.unlinkSync(link);
  const large = path.join(src, 'data.bin');
  fs.writeFileSync(large, '');
  fs.truncateSync(large, 200 * 1024 * 1024);
  await assert.rejects(registry.install(src), /200/);
  fs.unlinkSync(large);
  fs.unlinkSync(path.join(src, manifest.main));
  await assert.rejects(registry.install(src), /入口/);
  assert.deepEqual(registry.list(), []);
});

await test('安装目录与交换目录的父级若被替换成链接，不能向外部写入', async () => {
  for (const under of ['extensions', '_extensions']) {
    const { registry, dataDir, workspace, src, dir } = setup();
    const target = path.join(dir, 'outside');
    fs.mkdirSync(target);
    const parent = under === 'extensions' ? dataDir : workspace;
    fs.mkdirSync(parent, { recursive: true });
    fs.symlinkSync(target, path.join(parent, under), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(registry.install(src, { enabled: true }));
    assert.deepEqual(fs.readdirSync(target), []);
  }
});

await test('ZIP 中的问题路径可定位到原始文件', async () => {
  const { registry, dir } = setup();
  const file = path.join(dir, 'bad.zip');
  zip(file, [...base, ['assets/../bad-name.js', '']]);
  await assert.rejects(registry.install(file), /bad-name\.js/);
});

await test('文件夹和 ZIP 记录来源，重启和设置更新不会丢失', async () => {
  const { registry, src, dir, dataDir, workspace } = setup();
  const first = await registry.install(src);
  assert.deepEqual(first.source, { path: src, kind: 'folder' });
  const file = path.join(dir, 'release.zip');
  zip(file, base);
  await registry.install(file, { expect: manifest.id });
  await registry.configure(manifest.id, { maxOpen: 8 });
  await registry.close();
  const fresh = createExtensionRegistry({ dataDir, workspace });
  assert.deepEqual(fresh.get(manifest.id).source, { path: file, kind: 'zip' });
  await fresh.close();
});

await test('更新确认只对看过的权限有效，换包、布尔确认和选错扩展都不放行', async () => {
  const { registry, src } = setup();
  await assert.rejects(registry.install(src, { expect: 'different' }), /sample/);
  assert.deepEqual(registry.list(), []);
  await registry.install(src);
  const save = extra => fs.writeFileSync(path.join(src, 'orbis-extension.json'), JSON.stringify({ ...manifest, ...extra }));
  async function challenge(confirm, permissions) {
    let fingerprint;
    await assert.rejects(registry.install(src, { confirm }), err => {
      assert.equal(err.status, 403);
      assert.equal(err.code, 'E_CONFIRM');
      assert.deepEqual(err.manifest.permissions, permissions);
      assert.match(err.fingerprint, /^[0-9a-f]{64}$/);
      fingerprint = err.fingerprint;
      return true;
    });
    return fingerprint;
  }
  save({ permissions: ['workspace'] });
  const first = await challenge(undefined, ['workspace']);
  assert.equal(await challenge(true, ['workspace']), first);
  save({ permissions: ['files'] });
  const next = await challenge(first, ['files']);
  assert.notEqual(first, next);
  assert.deepEqual(registry.get(manifest.id).manifest.permissions, []);
  const approved = await registry.install(src, { confirm: next, expect: manifest.id });
  assert.deepEqual(approved.manifest.permissions, ['files']);
});
