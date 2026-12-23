/** 扩展清单和权限推导。无模型、无外部连接。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateManifest, permissionArgs } from '../../src/extensions/manifest.js';

const sample = {
  protocol: 1, id: 'asset-library', name: '素材库', version: '1.0.1',
  publisher: 'Studio', description: '整理素材', engines: { orbis: '>=2.2.0' }, main: 'main.js',
  permissions: ['tasks'], dataVersion: 1,
  settings: { folder: { type: 'folder', title: '素材', required: true } },
  tools: { search: { title: '查找', effect: 'read', timeoutSec: 35 } },
  actions: { share: { title: '分享' } },
};
const parse = (more, version = '2.2.0') => validateManifest({ ...sample, ...more }, version);

await test('清单只保留协议字段，不改调用方的原始数据', () => {
  const out = parse({ future: { unknown: true } });
  assert.equal(out.id, sample.id);
  assert.equal(out.tools.search.timeoutSec, 35);
  assert.ok(!Object.hasOwn(out, 'future'));
  assert.deepEqual(sample.actions.share, { title: '分享' });
  assert.equal(out.actions.share.timeoutSec, 300);
  assert.equal(parse({ tools: { read: { title: '读取', effect: 'read' } } }).tools.read.timeoutSec, 60);
});

await test('版本必须满足，未知权限和不受支持的协议在启动前拒绝', () => {
  assert.throws(() => parse({}, '2.1.5'), /版本|升级/);
  assert.throws(() => parse({}, '2.2.0-rc.1'));
  assert.ok(parse({ engines: { orbis: '>=2.2.0 <3.0.0' } }, '2.10.1'));
  assert.throws(() => parse({ engines: { orbis: '^2.2.0' } }, '3.0.0'));
  for (const change of [
    { protocol: 2 }, { protocol: '1' }, { protocol: 0 }, { id: 'a' }, { id: 'all_tasks' },
    { id: 'Foo' }, { id: 'x'.repeat(25) }, { version: '../../' }, { dataVersion: -1 },
    { permissions: 'files' }, { permissions: ['admin'] }, { permissions: ['tasks', 'tasks'] },
    { permissions: null }, { engines: { orbis: 'newest' } },
  ]) assert.throws(() => parse(change), err => Boolean(err.code));
});

await test('拒绝路径穿越、保留名、超限工具、无效的效果与设置类型', () => {
  for (const file of ['../x.js', '..\\x.js', '/x.js', 'C:/x.js', 'src/../../x', 'src//x.js', 'a\0.js', 'nul.js']) {
    assert.throws(() => parse({ main: file }));
  }
  const read = { title: '读取', effect: 'read' };
  for (const change of [
    { tools: { orbis_start: read } }, { tools: { ['x'.repeat(33)]: read } },
    { tools: { example: { ...read, effect: 'shell' } } },
    { tools: { example: { ...read, timeoutSec: 601 } } },
    { tools: Object.fromEntries(Array.from({ length: 21 }, (_, i) => ['x' + i, read])) },
    { tools: JSON.parse('{"__proto__":{"title":"工具","effect":"read"}}') },
    { actions: { ['../a']: { title: '外发' } } },
    { settings: { invalid: { type: 'hidden', title: '输入' } } },
    { settings: { secret: { type: 'string', title: '密钥', secret: true, default: 'unsafe' } } },
    { settings: { path: { type: 'string', title: '值', write: true } } },
    { settings: { path: { type: 'folder', title: '值', write: 'yes' } } },
    { settings: { choice: { type: 'select', title: '选项', options: [] } } },
  ]) assert.throws(() => parse(change), err => Boolean(err.code));
});

await test('权限通过独立参数传入，只允许读取动作副本，files 与 processes 分开校验', () => {
  const paths = { readRoots: ['pkg', 'data', 'folder a'], writeRoots: ['data'], snapshotDir: 'snapshots' };
  const args = permissionArgs({ ...paths, manifest: parse({}) }, new Set());
  assert.deepEqual(args, ['--permission', '--allow-fs-read=pkg', '--allow-fs-read=data',
    '--allow-fs-read=folder a', '--allow-fs-read=snapshots', '--allow-fs-write=data']);
  const processArgs = permissionArgs({ ...paths, manifest: parse({ permissions: ['processes'] }) });
  assert.ok(processArgs.includes('--allow-child-process'));
  assert.ok(!processArgs.includes('--allow-fs-write=*'));
  const unrestricted = permissionArgs({ ...paths, manifest: parse({ permissions: ['files'] }),
    readRoots: ['*'], writeRoots: ['*'] });
  assert.ok(!unrestricted.includes('--allow-child-process'));
  assert.ok(unrestricted.includes('--allow-fs-read=*') && unrestricted.includes('--allow-fs-write=*'));
});

await test('仅支持独立网络权限的 Node 传入 --allow-net，其他文件与进程权限保持一致', () => {
  const runtime = { manifest: parse({}), readRoots: ['pkg'], writeRoots: ['data'], snapshotDir: 'snapshots' };
  const before = permissionArgs(runtime, new Set(['--permission']));
  const after = permissionArgs(runtime, new Set(['--permission', '--allow-net']));
  assert.ok(!before.includes('--allow-net'));
  assert.equal(after.filter(arg => arg === '--allow-net').length, 1);
  assert.deepEqual(after.filter(arg => arg !== '--allow-net'), before);
  assert.deepEqual(permissionArgs(runtime), process.allowedNodeEnvironmentFlags.has('--allow-net') ? after : before);
});

await test('清单接受相对入口、空发布者与多行说明，其他控制字符和穿越仍拒绝', () => {
  assert.equal(parse({ main: './main.js' }).main, 'main.js');
  assert.equal(parse({ publisher: '' }).publisher, '');
  assert.equal(parse({ description: '第一行\n第二行' }).description, '第一行\n第二行');
  assert.throws(() => parse({ description: '坏\0说明' }));
  assert.throws(() => parse({ main: './../private.js' }));
});

await test('区分不支持的版本写法和实际版本不合，允许比较符后空格', () => {
  assert.ok(parse({ engines: { orbis: '>= 2.2.0 < 3.0.0' } }));
  assert.throws(() => parse({ engines: { orbis: '>= 2.3.0' } }), /需要 Orbis/);
  for (const orbis of ['2.x', '* || 2.x', '>= 2.2.0 ||']) {
    assert.throws(() => parse({ engines: { orbis } }), /不支持.*>=\d+\.\d+\.\d+/);
  }
});
