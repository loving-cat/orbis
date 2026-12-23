/**
 * 文件改动对比测试。
 *   node tests/change-watch.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const { snapshotWorkspace, diffSnapshots, summarizeChanges } = await import('../src/change-watch.js');
const { collectArtifacts } = await import('../src/artifact-watch.js');
const { WORKTREE_DIR_NAME } = await import('../src/tasks/task-worktree-policy.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-changes-'));
const write = (rel, body) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  return full;
};

await test('新增 / 修改 / 删除都能认出来', () => {
  write('a.txt', 'one');
  write('sub/b.txt', 'two');
  const before = snapshotWorkspace(root);

  write('a.txt', 'one-changed');           // 修改（大小变了）
  fs.unlinkSync(path.join(root, 'sub/b.txt')); // 删除
  write('c.txt', 'three');                 // 新增

  const diff = diffSnapshots(before, snapshotWorkspace(root));
  assert.deepEqual(diff.added.map((x) => x.path), ['c.txt']);
  assert.deepEqual(diff.modified.map((x) => x.path), ['a.txt']);
  assert.deepEqual(diff.removed.map((x) => x.path), ['sub/b.txt']);
  assert.equal(diff.total, 3);
});

await test('没改动就是空', () => {
  const before = snapshotWorkspace(root);
  const diff = diffSnapshots(before, snapshotWorkspace(root));
  assert.equal(diff.total, 0);
  assert.equal(summarizeChanges(diff), null);
});

await test('跳过依赖与构建目录', () => {
  write('node_modules/pkg/index.js', 'x');
  write('.git/HEAD', 'ref');
  write('build/out.bin', 'x');
  write('src/keep.js', 'x');
  const snap = snapshotWorkspace(root);
  assert.ok(snap.has('src/keep.js'));
  assert.ok(!snap.has('node_modules/pkg/index.js'));
  assert.ok(!snap.has('.git/HEAD'));
  assert.ok(!snap.has('build/out.bin'));
});

await test('★ 子任务副本不算主工作区的改动：明细和附件里都没有，也不占扫描名额', () => {
  const copy = `${WORKTREE_DIR_NAME}/ws_1`;
  const before = snapshotWorkspace(root);
  for (let i = 0; i < 20; i++) write(`${copy}/lib/f${i}.js`, 'x');
  write(`${copy}/子任务报告.md`, '还没合并回来');
  write('主工作区报告.md', '这一轮的产出');

  const diff = diffSnapshots(before, snapshotWorkspace(root));
  assert.deepEqual([diff.added.map((x) => x.path), diff.total], [['主工作区报告.md'], 1]);
  assert.deepEqual(collectArtifacts(root, before).map((x) => x.rel), ['主工作区报告.md']);
  // 副本目录排在最前面：以前一份大仓库的副本就能把名额吃光，主工作区的产出反而扫不到
  assert.ok(snapshotWorkspace(root, { maxFiles: 10 }).has('主工作区报告.md'));

  // 子任务自己跑的时候，副本就是它的工作区，照常扫描
  const own = snapshotWorkspace(path.join(root, copy));
  assert.ok(own.has('子任务报告.md') && own.has('lib/f0.js'));
});

await test('大小写不同的工作树容器同样隔离，普通同名前缀目录不受影响', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(root, 'case-')));
  const copy = path.join(dir, '.Orbis-Worktrees', 'task');
  const keep = path.join(dir, '.orbis-worktrees-guide');
  fs.mkdirSync(copy, { recursive: true });
  fs.mkdirSync(keep);
  const before = snapshotWorkspace(dir);
  fs.writeFileSync(path.join(copy, 'private.csv'), 'still editing');
  fs.writeFileSync(path.join(keep, 'guide.md'), 'public');
  assert.deepEqual([...snapshotWorkspace(dir).keys()], ['.orbis-worktrees-guide/guide.md']);
  assert.deepEqual(collectArtifacts(dir, before).map(x => x.rel), ['.orbis-worktrees-guide/guide.md']);
  assert.ok(snapshotWorkspace(copy).has('private.csv'));
});

await test('大量改动时按上限截断并标记', () => {
  const many = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-many-'));
  const before = snapshotWorkspace(many);
  for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(many, `f${i}.txt`), 'x');
  const diff = diffSnapshots(before, snapshotWorkspace(many), { limit: 10 });
  assert.equal(diff.added.length, 10);
  assert.equal(diff.total, 30);
  assert.equal(diff.truncated, true);
  fs.rmSync(many, { recursive: true, force: true });
});

await test('summarizeChanges 只保留界面要用的字段', () => {
  const diff = { added: [{ path: 'a', size: 1 }], modified: [], removed: [], total: 1, truncated: false };
  assert.deepEqual(summarizeChanges(diff), {
    added: [{ path: 'a', size: 1 }],
    modified: [],
    removed: [],
    total: 1,
    truncated: false,
  });
});

fs.rmSync(root, { recursive: true, force: true });

const passed = results.filter((r) => r.ok).length;
console.log('\n================ 文件改动测试 ================');
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n     ${r.err}`}`);
}
console.log(`\n${passed}/${results.length} 通过`);
process.exit(passed === results.length ? 0 : 1);
