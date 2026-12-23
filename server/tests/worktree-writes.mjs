/** 真实 Git 合入的文档和图片只属于任务本身，不该出现在另一个会话的收尾快照里。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-tree-scope-')));
process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
const root = path.join(dir, 'workspace');
const home = path.join(dir, 'data');
for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key];
Object.assign(process.env, {
  HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, ORBIS_HOME: home, ORBIS_WORKSPACE: root,
  ORBIS_PROBE: '0', PI_CODING_AGENT_DIR: path.join(dir, 'agent'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(dir, 'no-config'),
});
globalThis.fetch = () => { throw Error('测试期间不允许联网'); };
const { createWorktreeManager } = await import('../src/tasks/task-worktree.js');
const { openTurnFiles } = await import('../src/runner/turn-artifacts.js');
const manager = createWorktreeManager({ workspace: root });
const runner = { config: { workspace: root, autoAttachImages: true, autoAttachArtifacts: true },
  store: { dataDir: home, listMessages: () => [] } };

function init(folder) {
  fs.mkdirSync(folder, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=t@local', ...args],
    { cwd: folder, windowsHide: true });
  git('init', '-q');
  fs.writeFileSync(path.join(folder, 'README.md'), 'initial\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'fixture');
}

function observe(t, rootTaskId = null, inherited) {
  const entry = { session: { subscribe: () => () => {} }, managedContext: rootTaskId && { rootTaskId } };
  const scan = openTurnFiles({ runner, lane: 'room:b', roomId: 'room', entry, isManaged: !!rootTaskId });
  const stop = scan.watch(() => {});
  t.after(stop);
  scan.start(inherited);
  return { scan, stop, names: () => scan.collect([]).reply.map(x => x.name).sort() };
}

async function prepare(id, repo = '') {
  const taskRun = { id, parentTaskId: 'parent-' + id, rootTaskId: 'parent-' + id };
  const out = await manager.prepareWorktree({ taskRun, worktreeRepo: repo });
  assert.equal(out.ok, true, out.text);
  return { ...taskRun, worktree: out.worktree };
}

init(root);

await test('工作树合入主目录后，旁边聊天不带合入的文件，负责人仍能交自己的产物', async t => {
  const task = await prepare('single');
  const other = observe(t), lead = observe(t, task.rootTaskId);
  fs.writeFileSync(path.join(task.worktree.worktreePath, '产物.csv'), 'data');
  fs.writeFileSync(path.join(task.worktree.worktreePath, 'chart.svg'), '<svg></svg>');
  assert.equal((await manager.mergeWorktree({ taskRun: task })).status, 'merged');
  assert.deepEqual(lead.names(), ['chart.svg', '产物.csv']);
  assert.deepEqual(other.names(), []);
  assert.equal(other.scan.changes(), null);
});

await test('子仓的合入只排除对应路径，不丢本轮自己的同名文件', async t => {
  const repo = '子仓 space';
  init(path.join(root, repo));
  const task = await prepare('nested', repo);
  const other = observe(t);
  fs.writeFileSync(path.join(task.worktree.worktreePath, 'note.csv'), 'theirs');
  assert.equal((await manager.mergeWorktree({ taskRun: task })).status, 'merged');
  fs.writeFileSync(path.join(root, 'note.csv'), 'mine');
  assert.deepEqual(other.names(), ['note.csv']);
  assert.deepEqual(other.scan.changes().added.map(x => x.path), ['note.csv']);
});

await test('合入中和回滚中的路径不外发；成功后只认同一根、同一版，另写的同名文件不受影响', async () => {
  const { observeWorktreeMerge, trackWorktreeWrites } = await import('../src/worktree-writes.js');
  const file = 'receipt.csv', target = path.join(root, file);
  const stamp = () => {
    const stat = fs.statSync(target);
    return { mtime: stat.mtimeMs, ctime: stat.ctimeMs };
  };
  const task = { rootTaskId: 'main' };
  const lead = trackWorktreeWrites(root, 'main');
  const other = trackWorktreeWrites(root, 'other');
  let mid;
  await observeWorktreeMerge(root, task, [file], async () => {
    fs.writeFileSync(target, 'pending');
    mid = trackWorktreeWrites(root);
    assert.equal(lead.owns(file, stamp()), false);
    assert.equal(lead.foreign(file, stamp()), true);
    assert.equal(mid.foreign(file, stamp()), true);
    return { status: 'merged', files: [file] };
  });
  assert.equal(lead.owns(file, stamp()), true);
  assert.equal(other.foreign(file, stamp()), true);
  assert.equal(mid.foreign(file, stamp()), true);
  // 当前路径被后续工具改写，不能继续算作原合入的文件，哪怕调用方递过来的快照还没更新。
  const old = stamp();
  fs.renameSync(target, target + '.old');
  fs.writeFileSync(target, 'replacement');
  assert.equal(lead.owns(file, old), false);
  fs.utimesSync(target, 5, 5);
  assert.equal(lead.owns(file, stamp()), false);
  assert.equal(other.foreign(file, stamp()), false);
  await observeWorktreeMerge(root, task, [file], async () => {
    fs.writeFileSync(target, 'conflict');
    assert.equal(other.foreign(file, stamp()), true);
    fs.writeFileSync(target, 'replacement');
    return { status: 'conflict' };
  });
  assert.equal(lead.owns(file, stamp()), false);
  assert.equal(lead.foreign(file, stamp()), true);
  assert.equal(other.foreign(file, stamp()), true);
});

await test('合入和下一段之间的快照复用不会漏掉第 201 个文件，原有展示上限仍为 200', async t => {
  const task = await prepare('many');
  const first = observe(t);
  const inherited = first.scan.before;
  first.stop();
  const dir = path.join(task.worktree.worktreePath, 'texts');
  fs.mkdirSync(dir);
  for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(dir, 'code-' + i + '.js'), 'test');
  fs.writeFileSync(path.join(dir, 'z-last.csv'), 'data');
  const merged = await manager.mergeWorktree({ taskRun: task });
  assert.equal(merged.status, 'merged');
  assert.equal(merged.files.length, 200);
  assert.ok(!merged.files.includes('texts/z-last.csv'));
  const continued = observe(t, null, inherited);
  assert.deepEqual(continued.names(), []);
  assert.equal(continued.scan.changes(), null);
});

await test('同内容重复合入导致 HEAD 前进但文件未变时，不改签上一份文件归属', async () => {
  const { observeWorktreeMerge, trackWorktreeWrites } = await import('../src/worktree-writes.js');
  const file = 'unchanged.csv', target = path.join(root, file);
  const first = trackWorktreeWrites(root, 'first');
  const second = trackWorktreeWrites(root, 'second');
  await observeWorktreeMerge(root, { rootTaskId: 'first' }, [file], async () => {
    fs.writeFileSync(target, 'one copy');
    return { status: 'merged', files: [file] };
  });
  await observeWorktreeMerge(root, { rootTaskId: 'second' }, [file],
    async () => ({ status: 'merged', files: [] }));
  const stat = fs.statSync(target);
  const info = { mtime: stat.mtimeMs, ctime: stat.ctimeMs };
  assert.equal(first.owns(file, info), true);
  assert.equal(second.owns(file, info), false);
  assert.equal(second.foreign(file, info), true);
});
