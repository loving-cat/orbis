/** 同名只读命令、失败的写入和受管自动收件。用真实收尾与附件存储复核来源。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ownership-')));
process.once('exit', () => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
const root = path.join(home, 'work');
fs.mkdirSync(root);
Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  ORBIS_HOME: path.join(home, 'data'), ORBIS_PROBE: '0', ORBIS_WORKSPACE: root,
  PI_CODING_AGENT_DIR: path.join(home, 'agent'), ORBIS_WATCH_CHANGES: '1' });
const { openTurnFiles } = await import('../src/runner/turn-artifacts.js');

const runner = () => ({
  config: { workspace: root, autoAttachImages: true, autoAttachArtifacts: true },
  store: { dataDir: process.env.ORBIS_HOME, listMessages: () => [] },
});
let call = 0;
function observe(t, host, name, managed = false, parentWrites = null) {
  let emit;
  const entry = { session: { subscribe(fn) { emit = fn; } },
    managedContext: managed ? { taskRunId: name, rootTaskId: name, attemptId: 'try-' + name, revision: 1 } : null };
  const files = openTurnFiles({ runner: host, lane: name + ':bot', roomId: name, isManaged: managed, entry, parentWrites });
  const stop = files.watch(() => {});
  t.after(stop);
  files.start();
  return {
    entry, stop,
    tool(toolName, args) {
      const toolCallId = 'step-' + ++call;
      emit({ type: 'tool_execution_start', toolName, toolCallId, args });
      return (isError = false) => emit({ type: 'tool_execution_end', toolName, toolCallId, isError });
    },
    names: () => files.collect([]).all.map(f => f.name).sort(),
    changes: () => files.changes()?.added.map(f => f.path) ?? [],
  };
}

for (const command of ['cat docs/report.csv', 'sleep 1.6; cat docs/report.csv', 'echo report.csv', 'cat report.csv']) {
  await test('只提及文件名不能抢走脚本的输出：' + command, t => {
    const file = path.join(root, 'report.csv');
    fs.rmSync(file, { force: true });
    const host = runner(), writer = observe(t, host, 'writer'), reader = observe(t, host, 'reader');
    const reading = reader.tool('bash', { command });
    const writing = writer.tool('bash', { command: 'node build.mjs' });
    fs.writeFileSync(file, '属于甲');
    writing(); reading();
    assert.deepEqual(writer.names(), ['report.csv']);
    assert.deepEqual(writer.changes(), ['report.csv']);
    assert.deepEqual(reader.names(), []);
    assert.deepEqual(reader.changes(), []);
  });
}
for (const tool of ['edit', 'write']) {
  await test('失败的 ' + tool + ' 不能抢走别人的产物', t => {
    const host = runner(), writer = observe(t, host, 'writer'), failed = observe(t, host, 'failed');
    const file = tool + '.csv';
    const writing = writer.tool('bash', { command: 'node export.mjs' });
    const attempt = failed.tool(tool, { path: file });
    fs.writeFileSync(path.join(root, file), '甲');
    attempt(true); writing();
    assert.deepEqual(writer.names(), [file]);
    assert.deepEqual(failed.names(), []);
    assert.deepEqual(failed.changes(), []);
  });
}

await test('★ 命令报错退出前写出的文件仍是自己的，也不会挂到旁边的 Bot 上', t => {
  for (const command of ['node export.mjs && node check.mjs', 'node export.mjs > failed-run.csv']) {
    const file = path.join(root, 'failed-run.csv');
    fs.rmSync(file, { force: true });
    const host = runner(), writer = observe(t, host, 'writer'), other = observe(t, host, 'other');
    const waiting = other.tool('bash', { command: 'sleep 4' });
    const writing = writer.tool('bash', { command });
    fs.writeFileSync(file, '生成好了，后面的检查没过');
    writing(true); waiting();
    assert.deepEqual(writer.names(), ['failed-run.csv'], command);
    assert.deepEqual(writer.changes(), ['failed-run.csv'], command);
    assert.deepEqual(other.names(), [], command);
  }
});

await test('命令返回后才落盘的文件，不算当时只在读文件的 Bot 写的', async t => {
  const host = runner(), writer = observe(t, host, 'writer'), reader = observe(t, host, 'reader');
  writer.tool('bash', { command: 'node build.mjs &' })();
  await sleep(200);
  const reading = reader.tool('bash', { command: 'sleep 9' });
  fs.writeFileSync(path.join(root, 'late-build.csv'), '晚到');
  assert.deepEqual(writer.names(), ['late-build.csv']);
  reading();
});

await test('受管执行不能把命令行里的输入文件或待确认输出算成自己的附件', t => {
  const host = runner(), writer = observe(t, host, 'writer'), reader = observe(t, host, 'reader', true);
  const checking = reader.tool('bash', { command: 'node inspect.js private.csv' });
  const writing = writer.tool('bash', { command: 'node batch.js' });
  fs.writeFileSync(path.join(root, 'private.csv'), '只给甲');
  writing(); checking();
  assert.deepEqual(writer.names(), ['private.csv']);
  assert.deepEqual(reader.names(), []);
  assert.deepEqual(reader.changes(), []);
});

await test('受管回合只有自己时也不把外来文件自动归档，自己的写入可交付', t => {
  const job = observe(t, runner(), 'managed', true);
  const write = job.tool('write', { path: 'owned.csv', content: 'ok' });
  fs.writeFileSync(path.join(root, 'owned.csv'), 'ok');
  write();
  fs.writeFileSync(path.join(root, 'outside.csv'), 'not mine');
  fs.writeFileSync(path.join(root, 'outside.svg'), '<svg/>');
  assert.deepEqual(job.names(), ['owned.csv']);
});

await test('同名文件在写入完成后被替换，不能冒用这次写入收件', t => {
  const job = observe(t, runner(), 'managed', true);
  const write = job.tool('edit', { path: 'swap.csv' });
  fs.writeFileSync(path.join(root, 'swap.csv'), 'mine');
  write();
  fs.writeFileSync(path.join(root, 'swap.csv'), 'not mine');
  assert.deepEqual(job.names(), []);
});

await test('派活失败，已发的图仅能留在成员侧，父轮不能自动带走；没发过的文档仍归父轮', t => {
  const host = runner(), parent = observe(t, host, 'chief');
  const worker = observe(t, host, 'worker', false, parent.entry.writes);
  const file = path.join(root, 'undelivered.svg');
  fs.writeFileSync(file, '<svg/>');
  worker.entry.sentFiles = new Set([file]);
  const write = worker.tool('write', { path: 'half-done.csv' });
  fs.writeFileSync(path.join(root, 'half-done.csv'), '1');
  write();
  worker.stop();
  assert.deepEqual(parent.names(), ['half-done.csv']);
});

await test('上一轮取消后，成员还没结束就发出的图片、写好的文档，不能被新一轮自动接收', t => {
  const host = runner(), parent = observe(t, host, 'chief');
  const worker = observe(t, host, 'worker', false, parent.entry.writes);
  parent.stop();
  const next = observe(t, host, 'chief');
  const file = path.join(root, 'late.svg');
  fs.writeFileSync(file, '<svg/>');
  worker.entry.writes.noteSent?.(file);
  const write = worker.tool('write', { path: 'late.csv' });
  fs.writeFileSync(path.join(root, 'late.csv'), '上一单的');
  write();
  assert.deepEqual(next.names(), []);
  assert.deepEqual(next.changes(), []);
});

await test('受管回合点名写出的附件不能被同时写同一路径的另一个内容顶替', t => {
  const host = runner(), first = observe(t, host, 'one', true), second = observe(t, host, 'two', true);
  const file = 'collision.csv';
  const a = first.tool('write', { path: file, content: 'mine' });
  fs.writeFileSync(path.join(root, file), 'mine');
  const b = second.tool('write', { path: file, content: 'peer' });
  fs.writeFileSync(path.join(root, file), 'peer');
  b(); a();
  assert.deepEqual(first.names(), []);
  assert.deepEqual(second.names(), [file]);
});

await test('独立树成员再委派给共享目录里的 Bot，不把独立目录信任传给下一级', t => {
  const host = runner();
  const dir = path.join(root, '.orbis-worktrees', 'tr_delegate');
  fs.mkdirSync(dir, { recursive: true });
  host.store.taskRuns = { read: () => ({ taskRun: { worktree: { worktreePath: dir } } }) };
  const entry = { session: { subscribe: () => () => {} },
    managedContext: { taskRunId: 'tr_delegate', rootTaskId: 'parent' } };
  const files = openTurnFiles({ runner: host, entry, roomId: 'team', lane: 'team:b', isManaged: true, workDir: dir });
  t.after(files.watch(() => {}));
  files.start();
  const child = observe(t, host, 'helper', false, entry.writes);
  fs.writeFileSync(path.join(root, 'external.csv'), 'other');
  assert.deepEqual(child.names(), []);
});

await test('同一轮反复发送同一路径时，最后一个版本也不能被另一会话捡走', t => {
  const host = runner(), a = observe(t, host, 'writer'), b = observe(t, host, 'other');
  const file = path.join(root, 'resent.csv');
  fs.writeFileSync(file, 'A1');
  a.entry.writes.noteSent(file);
  fs.writeFileSync(file, 'A final');
  a.entry.writes.noteSent(file);
  assert.deepEqual(b.names(), []);
});

for (const command of ['grep -o label input.csv', 'echo "try > input.csv now"',
  'node convert.mjs -o result.csv input.csv', 'cat > result.csv input.csv']) {
  await test('命令的输入或引号中的文字不能抢走输出：' + command, t => {
    const file = path.join(root, 'input.csv');
    fs.rmSync(file, { force: true });
    const host = runner(), writer = observe(t, host, 'a'), reader = observe(t, host, 'b');
    const read = reader.tool('bash', { command });
    const build = writer.tool('bash', { command: 'node export.mjs' });
    fs.writeFileSync(file, 'owner');
    build(); read();
    assert.deepEqual(writer.names(), ['input.csv']);
    if (command.startsWith('grep') || command.startsWith('echo') || command.startsWith('cat')) {
      assert.deepEqual(reader.names(), []);
    }
  });
}

await test('edit 的回执晚于另一轮对同一路径的写入时，不能认领覆盖后的版本', t => {
  const host = runner(), editor = observe(t, host, 'editor', true), other = observe(t, host, 'other', true);
  const file = 'edited.csv';
  const edit = editor.tool('edit', { path: file });
  fs.writeFileSync(path.join(root, file), 'editor');
  const write = other.tool('write', { path: file, content: 'newest' });
  fs.writeFileSync(path.join(root, file), 'newest');
  write(); edit();
  assert.deepEqual(editor.names(), []);
  assert.deepEqual(other.names(), [file]);
});

for (const kind of [null, 'extension', 'sdk', 'client']) {
  await test('按根任务来源区分旧聊天的单独执行和结构化提交：' + (kind ?? '旧聊天'), t => {
    const host = runner();
    host.store.taskRuns = { read: id => ({ status: 'found', taskRun: { id, ...(kind ? { source: { kind } } : {}) } }) };
    const job = observe(t, host, 'owner', true);
    const name = 'generated-' + (kind ?? 'legacy') + '.csv';
    fs.writeFileSync(path.join(root, name), 'generated by a script');
    assert.deepEqual(job.names(), kind ? [] : [name]);
  });
}
for (const [mine, theirs, owner] of [
  ['node report.mjs', 'node scan.mjs', '说不清'], // 并发且说不清：不推断归属，用户仍可在工作目录核对
  ['node report.mjs > job-report.csv', 'node scan.mjs', '自己'],
  ['node report.mjs', 'sleep 5', '自己'],
  ['node scan.mjs', 'node report.mjs > job-report.csv', '别人'],
]) {
  await test('★ 聊天派活只自动收取能归属自己的并发产物：' + mine + ' / ' + theirs, t => {
    const host = runner();
    host.store.taskRuns = { read: id => ({ status: 'found', taskRun: { id } }) };
    const file = path.join(root, 'job-report.csv');
    fs.rmSync(file, { force: true });
    const job = observe(t, host, 'owner', true), peer = observe(t, host, 'outside');
    const helper = observe(t, host, 'helper', false, job.entry.writes);
    const beside = peer.tool('bash', { command: theirs });
    const work = helper.tool('bash', { command: mine }); // 任务里同步派出去的成员也照这一条
    fs.writeFileSync(file, '报表');
    work(); beside();
    const has = owner === '自己' ? ['job-report.csv'] : [];
    assert.deepEqual([job.names(), helper.names()], [has, has]);
    assert.deepEqual(peer.names(), owner === '自己' ? [] : ['job-report.csv']);
    if (owner === '说不清') assert.equal(fs.readFileSync(file, 'utf8'), '报表');
  });
}

await test('旧聊天与其他 Bot 并发时不能靠没有 source 接收他人的脚本产物', t => {
  const host = runner();
  host.store.taskRuns = { read: id => ({ status: 'found', taskRun: { id } }) };
  const old = observe(t, host, 'owner', true);
  const peer = observe(t, host, 'outside');
  const start = old.tool('bash', { command: 'node scan.mjs' });
  const build = peer.tool('bash', { command: 'node build.mjs' });
  fs.writeFileSync(path.join(root, 'peer-output.csv'), 'peer');
  build(); start();
  assert.deepEqual(old.names(), []);
  assert.deepEqual(peer.names(), ['peer-output.csv']);
});
