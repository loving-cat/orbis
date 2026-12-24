/** 登记表在写到一半断掉、文件损坏和磁盘写不进时的行为。只动本例的临时目录。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSpaceRegistry } from '../src/spaces/registry.js';

const model = 'mg_a/one';
const request = { opId: 'test-create', name: '旧名称', defaultModel: model };
const open = (root) => createSpaceRegistry({ dataDir: root, workspace: path.join(root, 'personal'), hasModel: (slug) => slug === model });
const read = (file) => fs.readFileSync(file, 'utf8');
const notSaved = (fn) => assert.throws(fn, { code: 'SPACE_REGISTRY_WRITE', status: 503 });

if (process.argv[2] === 'interrupted') {
  const [root, step] = process.argv.slice(3);
  const registry = open(root);
  const rename = fs.renameSync;
  let replaced = 0;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (++replaced === Number(step)) process.exit(85);
  };
  registry.update(registry.list()[0].id, { enabled: false });
  process.exit(0);
}

function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-space-io-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name) => path.join(root, 'spaces', name);
  return { root, files: { 登记表: file('registry.json'), 备份: file('registry.backup.json') } };
}

/** 建一个空间，留下启动过就会有的目录。 */
function started(root) {
  const registry = open(root);
  const { id } = registry.create(request);
  fs.mkdirSync(registry.paths(id).data, { recursive: true });
  return { registry, id };
}

/** 占住临时文件的名字，这份就写不进去。返回解除的办法。 */
function block(file) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.mkdirSync(tmp, { recursive: true });
  return () => fs.rmdirSync(tmp);
}

for (const side of ['登记表', '备份']) {
  test(`S2 第一次建空间时${side}写不进，算没建过，同一操作号再试只有一个`, (t) => {
    const { root, files } = setup(t);
    const registry = open(root);
    const release = block(files[side]);
    notSaved(() => registry.create(request));
    assert.deepEqual(registry.list(), []);
    release();
    const again = open(root);
    assert.equal(again.problem, null, '没建成就是没建过，不能说登记表不见了');
    assert.deepEqual(again.list(), []);
    const { id } = registry.create(request);
    assert.equal(open(root).create(request).id, id);
    assert.equal(open(root).list().length, 1);
    assert.equal(read(files.登记表), read(files.备份));
  });

  test(`S3 停用时${side}写不进，就还是启用；写成以后哪一份坏了都不会再启用`, (t) => {
    const { root, files } = setup(t);
    const { registry, id } = started(root);
    const before = read(files.登记表);
    const release = block(files[side]);
    notSaved(() => registry.update(id, { enabled: false }));
    release();
    assert.equal(registry.get(id).enabled, true);
    assert.equal(read(files.登记表), before);
    assert.equal(open(root).get(id).enabled, true);
    assert.equal(read(files.备份), before, '备份跟着登记表');
    registry.update(id, { enabled: false });
    for (const file of Object.values(files)) {
      for (const damage of ['', '{', null]) {
        if (damage === null) fs.rmSync(file);
        else fs.writeFileSync(file, damage);
        const next = open(root);
        if (next.problem) next.restore();
        assert.equal(next.problem, null);
        assert.equal(next.get(id).enabled, false);
        assert.equal(read(files.登记表), read(files.备份), '两份都补齐了');
      }
    }
  });
}

test('S5 两次写入中间断掉：登记表没换就不算，换了就算，再开几次都一样', (t) => {
  for (const [step, enabled] of [[1, true], [2, false]]) {
    const { root, files } = setup(t);
    const { id } = started(root);
    const child = spawnSync(process.execPath, [import.meta.filename, 'interrupted', root, String(step)],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(child.status, 85, `没有停在第 ${step} 次换名：` + child.stderr);
    for (let round = 0; round < 2; round++) {
      const next = open(root);
      assert.equal(next.problem, null);
      assert.equal(next.get(id).enabled, enabled, `第 ${step} 次换名后断掉`);
      assert.equal(read(files.登记表), read(files.备份));
    }
  }
});

test('写到一半断掉留下的临时文件，不挡住下一次写', (t) => {
  const { root, files } = setup(t);
  const { registry, id } = started(root);
  for (const file of Object.values(files)) fs.writeFileSync(`${file}.tmp-${process.pid}`, '{"version":1,');
  registry.update(id, { name: '新名称' });
  assert.equal(open(root).get(id).name, '新名称');
});

test('备份没了又暂时写不进：空间照用，能写以后补上', (t) => {
  const { root, files } = setup(t);
  const { registry, id } = started(root);
  fs.rmSync(files.备份);
  const release = block(files.备份);
  assert.equal(open(root).problem, null);
  notSaved(() => registry.update(id, { commands: true }));
  release();
  assert.equal(open(root).get(id).commands, false);
  registry.update(id, { commands: true });
  assert.equal(open(root).get(id).commands, true);
  assert.equal(read(files.登记表), read(files.备份));
});
