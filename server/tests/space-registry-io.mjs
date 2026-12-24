/** 登记表事务在进程退出和磁盘故障下的行为。子进程只操作本例的临时目录。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSpaceRegistry } from '../src/spaces/registry.js';

const model = 'mg_a/one';
const create = { opId: 'test-create', name: '旧名称', defaultModel: model };
const open = root => createSpaceRegistry({
  dataDir: root, workspace: path.join(root, 'workspace'), hasModel: slug => slug === model,
});
const fixture = t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-space-io-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'spaces');
  return { root, dir, primary: path.join(dir, 'registry.json'), backup: path.join(dir, 'registry.backup.json') };
};
const read = file => fs.readFileSync(file, 'utf8');
const ioFailure = fn => assert.throws(fn, { code: 'SPACE_REGISTRY_WRITE', status: 503 });

if (process.argv[2] === 'interrupted') {
  const [root, step] = process.argv.slice(3);
  const reg = open(root);
  const rename = fs.renameSync;
  let replaced = 0;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (++replaced === Number(step)) process.exit(85);
  };
  reg.update(reg.list()[0].id, { enabled: false });
  process.exit(0);
}

for (const side of ['primary', 'backup']) {
  test('S2 首次写入 ' + side + ' 失败，同号重试可创建', t => {
    const f = fixture(t);
    const reg = open(f.root);
    const blocker = f[side] + '.tmp-' + process.pid;
    fs.mkdirSync(blocker, { recursive: true });
    ioFailure(() => reg.create(create));
    assert.deepEqual(reg.list(), []);
    fs.rmdirSync(blocker);
    assert.deepEqual(open(f.root).list(), []);
    const saved = reg.create(create);
    const again = open(f.root);
    assert.equal(again.create(create).id, saved.id);
    assert.equal(again.list().length, 1);
    assert.equal(read(f.primary), read(f.backup));
  });

  test('S3 停用写入 ' + side + ' 失败不提前发布，重试成功后备份不能复活旧状态', t => {
    const f = fixture(t);
    const reg = open(f.root);
    const { id } = reg.create(create);
    reg.update(id, { initialized: true });
    const before = read(f.primary);
    const blocker = f[side] + '.tmp-' + process.pid;
    fs.mkdirSync(blocker);
    ioFailure(() => reg.update(id, { enabled: false }));
    assert.equal(reg.get(id).enabled, true);
    fs.rmdirSync(blocker);
    assert.equal(read(f.primary), before);
    assert.equal(read(f.backup), before);
    reg.update(id, { enabled: false });
    const latest = read(f.backup);
    assert.equal(read(f.primary), latest);
    fs.writeFileSync(f.primary, '{');
    fs.writeFileSync(f.backup, before);
    const broken = open(f.root);
    assert.equal(broken.problem.canRestore, false, '不能按旧代次恢复已停用的空间');
    assert.throws(() => broken.restore(), { code: 'SPACE_REGISTRY' });
    fs.writeFileSync(f.backup, latest);
    broken.restore();
    assert.equal(open(f.root).get(id).enabled, false);
  });
}

test('S5 提交前中断回退，提交后中断保留，重复启动及备份恢复不变', t => {
  for (const step of [1, 2, 3, 4]) {
    const f = fixture(t);
    const reg = open(f.root);
    const { id } = reg.create(create);
    reg.update(id, { initialized: true });
    const child = spawnSync(process.execPath, [import.meta.filename, 'interrupted', f.root, String(step)],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(child.status, 85, '没有执行到第 ' + step + ' 次原子改名：' + child.stderr);
    for (const recovery of [1, 2]) {
      const next = open(f.root);
      assert.equal(next.problem, null);
      assert.equal(next.get(id).enabled, step < 4, step + ' / ' + recovery);
      assert.equal(read(f.primary), read(f.backup));
    }
    fs.writeFileSync(f.primary, '{');
    const broken = open(f.root);
    broken.restore();
    assert.equal(broken.get(id).enabled, step < 4);
  }
});

test('新旧登记恢复必须核对提交记录，不能用无法证明代次的启用记录恢复', t => {
  const f = fixture(t);
  const reg = open(f.root);
  const { id } = reg.create(create);
  const legacy = JSON.parse(read(f.backup));
  delete legacy.generation;
  reg.update(id, { enabled: false });
  const marker = path.join(f.dir, 'registry.commit.json');
  const latest = read(marker);
  const pair = read(f.backup);
  fs.writeFileSync(f.primary, '{');
  for (const damage of ['{', '{"version":1}', null]) {
    if (damage === null) fs.unlinkSync(marker);
    else fs.writeFileSync(marker, damage);
    const blocked = open(f.root);
    assert.equal(blocked.problem.canRestore, false);
    assert.throws(() => blocked.restore(), { code: 'SPACE_REGISTRY' });
  }
  fs.writeFileSync(f.backup, JSON.stringify(legacy));
  const old = open(f.root);
  assert.equal(old.problem.canRestore, true);
  assert.match(old.problem.text, /恢复后.*停用/);
  old.restore();
  assert.equal(old.get(id).enabled, false);
  assert.equal(old.get(id).name, create.name);
  assert.equal(read(f.primary), read(f.backup));
  assert.equal(open(f.root).get(id).enabled, false);
  fs.writeFileSync(f.primary, '{');
  fs.writeFileSync(f.backup, pair);
  fs.writeFileSync(marker, latest);
  const recovered = open(f.root);
  recovered.restore();
  assert.equal(recovered.get(id).enabled, false);
});

test('两份表已替换、提交与立即回滚都失败时，解除故障同进程可重试', t => {
  const f = fixture(t);
  const reg = open(f.root);
  const { id } = reg.create(create);
  reg.update(id, { enabled: false });
  const rename = fs.renameSync;
  let writes = 0;
  try {
    fs.renameSync = (from, to) => {
      if (++writes >= 4) throw Object.assign(new Error('模拟磁盘故障'), { code: 'ENOSPC' });
      rename(from, to);
    };
    ioFailure(() => reg.update(id, { enabled: true, commands: true }));
  } finally { fs.renameSync = rename; }
  assert.equal(reg.get(id).enabled, false);
  assert.equal(reg.get(id).commands, false);
  assert.equal(JSON.parse(read(f.primary)).spaces[0].enabled, true, '模拟故障点在两次改名之后');
  const reopened = open(f.root);
  assert.equal(reopened.get(id).enabled, false);
  assert.equal(reopened.get(id).commands, false);
  reg.update(id, { enabled: true, commands: true });
  assert.equal(read(f.primary), read(f.backup));
  const saved = open(f.root);
  assert.equal(saved.get(id).enabled, true);
  assert.equal(saved.get(id).commands, true);
});

test('缺上次备份时，备份暂时写不了不应导致永久无法重试', t => {
  const f = fixture(t);
  const reg = open(f.root);
  const { id } = reg.create(create);
  fs.unlinkSync(f.backup);
  const blocker = f.backup + '.tmp-' + process.pid;
  fs.mkdirSync(blocker);
  ioFailure(() => reg.update(id, { commands: true }));
  fs.rmdirSync(blocker);
  assert.equal(open(f.root).problem, null);
  reg.update(id, { commands: true });
  assert.equal(read(f.primary), read(f.backup));
  assert.equal(open(f.root).get(id).commands, true);
});
