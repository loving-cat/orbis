/** 空间登记表：操作号、工作目录规则、坏了之后只能恢复不能盖掉。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSpaceRegistry } from '../src/spaces/registry.js';

const MODEL = 'mg_a/one';
const op = (n) => `operation-${n}`;

function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-space-registry-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'personal');
  const folder = (...parts) => { const dir = path.join(root, ...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };
  fs.mkdirSync(dataDir);
  folder('personal');
  const open = () => createSpaceRegistry({ dataDir, workspace, hasModel: (slug) => slug === MODEL });
  return { root, dataDir, workspace, folder, open, file: path.join(dataDir, 'spaces', 'registry.json') };
}

const refused = (code, fn) => assert.throws(fn, (err) => err.code === code && err.status >= 400);

test('没建过空间时不生成任何文件', (t) => {
  const { dataDir, open } = setup(t);
  const registry = open();
  assert.deepEqual(registry.list(), []);
  assert.equal(registry.problem, null);
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('同一操作号只建一个，换了内容就报冲突', (t) => {
  const { open } = setup(t);
  const registry = open();
  const first = registry.create({ opId: op(1), name: ' 运营 ', defaultModel: MODEL });
  assert.match(first.id, /^s[0-9a-f]{10}$/);
  assert.equal(first.name, '运营');
  assert.equal(first.commands, false);
  registry.update(first.id, { name: '改过名' });
  assert.equal(registry.create({ opId: op(1), name: ' 运营 ', defaultModel: MODEL }).id, first.id);
  assert.equal(open().create({ opId: op(1), name: ' 运营 ', defaultModel: MODEL }).id, first.id, '重启以后也认');
  refused('SPACE_OP', () => registry.create({ opId: op(1), name: '开发', defaultModel: MODEL }));
  assert.equal(registry.list().length, 1);
});

test('名称、模型和操作号不对时什么都不写', (t) => {
  const { dataDir, open } = setup(t);
  const registry = open();
  refused('SPACE_OP', () => registry.create({ name: '运营', defaultModel: MODEL }));
  refused('SPACE_NAME', () => registry.create({ opId: op(1), name: '  ', defaultModel: MODEL }));
  refused('SPACE_NAME', () => registry.create({ opId: op(1), name: '长'.repeat(31), defaultModel: MODEL }));
  refused('SPACE_MODEL', () => registry.create({ opId: op(1), name: '运营', defaultModel: 'other/x' }));
  refused('SPACE_WORKSPACE', () => registry.create({ opId: op(1), name: '运营', defaultModel: MODEL, workspace: 'relative/dir' }));
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('工作目录不能相同、互相包含，也不能放进数据目录', (t) => {
  const { root, dataDir, workspace, folder, open } = setup(t);
  const registry = open();
  const make = (n, dir) => registry.create({ opId: op(n), name: '空间' + n, defaultModel: MODEL, workspace: dir });
  const taken = make(1, folder('ops', 'site'));
  const bad = {
    个人工作目录: workspace, 个人工作目录里面: folder('personal', 'sub'), 包含个人工作目录: root,
    数据目录: dataDir, 数据目录里面: folder('data', 'spaces', 'x'),
    相同: taken.workspace, 在它里面: folder('ops', 'site', 'inner'), 包含它: path.join(root, 'ops'), 不存在: path.join(root, 'nope'),
  };
  const link = path.join(root, 'link');
  fs.symlinkSync(taken.workspace, link, 'junction');
  bad['链接过去'] = link;
  if (process.platform === 'win32') {
    bad['换大小写'] = taken.workspace.toUpperCase();
    const long = folder('ops-long-directory-name');
    make(2, long);
    const short = execFileSync('cmd.exe', ['/d', '/s', '/c', `for %I in ("${long}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
    if (short === long) t.diagnostic('这个盘没有短路径，这一项没跑');
    else bad['短路径'] = short;
  }
  for (const [what, dir] of Object.entries(bad)) {
    assert.throws(() => make(9, dir), { code: 'SPACE_WORKSPACE' }, `${what} 应该被拒：${dir}`);
  }
  make(3, folder('ops-site')); // 名字相近但不是包含关系
});

test('把整个 spaces 或某个空间用链接挪到别的盘，照样能开', (t) => {
  for (const what of ['spaces', '一个空间']) {
    const { dataDir, folder, open } = setup(t);
    const home = path.join(dataDir, 'spaces');
    const big = folder('big-disk');
    if (what === 'spaces') fs.symlinkSync(big, home, 'junction');
    const registry = open();
    const row = registry.create({ opId: op(1), name: '运营', defaultModel: MODEL });
    if (what !== 'spaces') fs.symlinkSync(big, registry.paths(row.id).root, 'junction');
    registry.checkWorkspace(row);
    const data = registry.paths(row.id).data;
    for (const dir of [data, registry.workspaceOf(row)]) fs.mkdirSync(dir, { recursive: true });
    registry.checkWorkspace(row);
    if (what === 'spaces') {
      refused('SPACE_WORKSPACE', () => registry.create({ opId: op(2), name: '开发', defaultModel: MODEL, workspace: fs.realpathSync.native(data) }));
    }
  }
});

test('默认工作目录换成链接以后，按它真正指向的地方查', (t) => {
  const { root, dataDir, workspace, folder, open } = setup(t);
  const registry = open();
  const [row, other] = [1, 2].map((n) => registry.create({ opId: op(n), name: '空间' + n, defaultModel: MODEL }));
  const own = folder('data', 'spaces', row.id, 'data');
  const dir = registry.workspaceOf(row);
  const to = (target) => { fs.symlinkSync(target, dir, 'junction'); };
  const bad = {
    个人工作目录: workspace, 个人数据目录: dataDir, 自己的数据目录: own,
    别的空间: folder('data', 'spaces', other.id, 'workspace'), 断掉的链接: path.join(root, 'gone'),
  };
  for (const [what, target] of Object.entries(bad)) {
    to(target);
    assert.throws(() => registry.checkWorkspace(row), { code: 'SPACE_WORKSPACE' }, what);
    fs.unlinkSync(dir);
  }
  to(folder('big-disk'));
  registry.checkWorkspace(row);
});

test('登记表坏了就整张停用，恢复出来的是最新那次，坏的那份留着', (t) => {
  const { dataDir, open, file } = setup(t);
  const registry = open();
  const { id } = registry.create({ opId: op(1), name: '运营', defaultModel: MODEL });
  fs.mkdirSync(registry.paths(id).data, { recursive: true });
  registry.update(id, { initialized: true });
  registry.update(id, { enabled: false });
  for (const [text, code] of [['{"version":1,', 'damaged'], ['{"version":1,"spaces":[{"id":"x"}]}', 'damaged'], ['{"version":9,"spaces":[]}', 'newer']]) {
    fs.writeFileSync(file, text);
    const broken = open();
    assert.equal(broken.problem.code, code);
    assert.equal(broken.problem.canRestore, true);
    assert.deepEqual(broken.list(), []);
    refused('SPACE_REGISTRY', () => broken.create({ opId: op(2), name: '开发', defaultModel: MODEL }));
    assert.equal(fs.readFileSync(file, 'utf8'), text, '坏文件一个字节都不能动');
    broken.restore();
    assert.equal(broken.problem, null);
    assert.deepEqual([broken.list()[0].id, broken.list()[0].enabled], [id, false], '停用的不能因为恢复又跑起来');
  }
  fs.rmSync(file);
  assert.equal(open().problem.code, 'missing', '文件没了但有空间留下的目录，不能当成没建过');
  assert.equal(fs.readdirSync(path.join(dataDir, 'spaces')).filter((name) => name.startsWith('registry.bad-')).length, 3);
  fs.writeFileSync(path.join(dataDir, 'spaces', 'registry.backup.json'), 'x');
  refused('SPACE_REGISTRY', () => open().restore());
});

test('S5 主表和备份必须完整校验关键字段、编号与操作号', t => {
  const { file, open, folder } = setup(t);
  const home = folder('data', 'spaces');
  const backup = path.join(home, 'registry.backup.json');
  const row = {
    id: 's1234567890', name: '开发', workspace: '', defaultModel: MODEL,
    enabled: false, initialized: true, commands: false, createdAt: Date.now(),
    op: { id: op(1), digest: 'a'.repeat(64) },
  };
  const other = { ...row, id: 's1234567891', op: { ...row.op, id: op(2) } };
  const encode = spaces => JSON.stringify({ version: 1, spaces });
  const valid = encode([row, other]);
  fs.writeFileSync(file, valid);
  fs.writeFileSync(backup, valid);
  assert.equal(open().list().length, 2);
  for (const invalid of [
    [{ ...row, initialized: undefined }], [{ ...row, enabled: 'false' }], [{ ...row, commands: 0 }],
    [{ ...row, protection: { allowLocalApproval: false } }],
    [{ ...row, protection: { allowLocalApproval: 'false', privacyMasking: true, privacyPersonal: true } }],
    [{ ...row, defaultModel: 'bad' }],
    [{ ...row, createdAt: null }], [{ ...row, id: [row.id] }], [{ ...row, name: '   ' }],
    [{ ...row, workspace: 'relative' }], [{ ...row, defaultModel: '' }], [{ ...row, op: undefined }],
    [{ ...row, op: { id: 'x', digest: row.op.digest } }], [{ ...row, op: { id: op(1), digest: 'bad' } }],
    [row, { ...other, id: row.id }], [row, { ...other, op: row.op }],
  ]) {
    const bad = encode(invalid);
    fs.writeFileSync(file, bad);
    fs.writeFileSync(backup, bad);
    const broken = open();
    assert.equal(broken.problem?.code, 'damaged', bad);
    assert.equal(broken.problem.canRestore, false);
    assert.deepEqual(broken.list(), []);
    refused('SPACE_REGISTRY', () => broken.restore());
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
  fs.writeFileSync(file, valid);
  fs.writeFileSync(backup, valid);
  const upgraded = open();
  upgraded.update(row.id, { enabled: true });
  assert.equal(open().get(row.id).enabled, true);
});
