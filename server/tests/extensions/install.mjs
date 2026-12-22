/** 构造本地 ZIP 和文件夹，不含可执行测试包的安装脚本。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { createExtensionRegistry } from '../../src/extensions/registry.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ext-install-'));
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
    header.writeUInt16LE(0x800, 6);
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
    record.writeUInt32LE(flags.link ? 0xa1ff0000 : 0x81a40000, 38);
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

await test('ZIP 严格校验真实长度、CRC、目录边界、软链接和同名路径冲突', async () => {
  const { registry, dir, dataDir } = setup();
  const file = path.join(dir, 'sample.zip');
  for (const extra of [
    ['../escaped.txt', 'no'], ['..\\outside', 'no'], ['nested/../../escape', 'no'],
    ['C:/escaped.txt', 'no'], ['/escape', 'no'], ['file:stream', 'no'], ['nul.txt', 'no'],
    ['ORBiS-extension.json', 'shadow'], ['src/入口.js', 'duplicate'],
    ['link', '../other', { link: true }], ['big', 'x', { size: 200 * 1024 * 1024 }],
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
