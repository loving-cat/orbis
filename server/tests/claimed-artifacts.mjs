/** 完成申请经过真实报告收集、尝试适配和附件存档，原文与已核验的登记保持分离。 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';

// macOS 的 /var 是链接。还没建的数据目录换算不了，测试先给真实路径，才能判断它在不在工作目录里。
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-claimed-')));
const workspace = path.join(home, 'workspace');
fs.mkdirSync(workspace);
Object.assign(process.env, {
  ORBIS_HOME: home, ORBIS_WORKSPACE: workspace, ORBIS_PROBE: '0',
  PI_CODING_AGENT_DIR: path.join(home, 'agent'),
});
globalThis.fetch = () => { throw new Error('测试禁止联网'); };
after(() => fs.rmSync(home, { force: true, recursive: true }));
const { createReportCollector } = await import('../src/tasks/task-report.js');
const { createAttemptBuilder } = await import('../src/runner/turn-attempt.js');
const { pathFor, metaFor, saveFromPath, listAttachmentMeta } = await import('../src/attachments.js');

function file(name, text = name, base = workspace) {
  const f = path.join(base, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
}

function submit(refs, { workDir, previous = [], artifacts = [], state = 'running', roomId = 'room1',
  phase = 'apply_completion', facts = {}, approvals = [], grantGate = null, memory = false, dataDir = home } = {}) {
  const context = { taskRunId: 'tr_1', revision: 1, attemptId: 'at_2', botId: 'bot_a' };
  const run = {
    id: context.taskRunId, state, revision: 1, origin: { roomId: 'room1' },
    ...(workDir ? { worktree: { worktreePath: workDir } } : {}),
    attempts: [
      { ...context, attemptId: 'at_1', state: 'settled', result: { artifacts: previous } },
      { ...context, state: 'registered' },
    ],
    attemptSlots: { slot: { ...context, phase: 'started' } },
  };
  const reports = createReportCollector();
  const evidence = refs.map((ref) => ({ ref, note: '说明', artifactId: 'not_trusted' }));
  assert.equal(reports.accept({ phase, evidence }).ok, true);
  const runner = {
    config: { workspace, dataDir: home }, grantGate,
    store: { memory, dataDir, state: { approvals }, taskRuns: { read: () => ({ status: 'found', taskRun: run }) } },
  };
  const build = createAttemptBuilder({
    runner, workDir, managed: { context, kind: 'managed' }, reports, roomId,
    botId: context.botId, approvalsAtStart: new Set(),
  });
  const result = build({ ok: true, text: '交付完成' }, { artifacts, ...facts });
  assert.ok(result.attemptEvent, result.attemptEventSkipped);
  return result.attemptEvent.attempt;
}

test('相对路径、绝对路径、旧文件和未被自动发现的源码按原始内容登记，不读整文件', () => {
  const paths = [file('src/a.py'), file('out/site.html'), file('prior.txt')];
  const previousChat = saveFromPath(paths[2]);
  const refs = ['src/a.py', paths[1], 'prior.txt'];
  const read = fs.readFileSync;
  let wholeReads = 0;
  fs.readFileSync = function (target, ...rest) {
    if (paths.includes(target)) wholeReads++;
    return read.call(this, target, ...rest);
  };
  let result;
  try { result = submit(refs); } finally { fs.readFileSync = read; }
  assert.equal(wholeReads, 0);
  assert.equal(result.artifacts.length, 3);
  assert.ok(!result.artifacts.includes(previousChat.id), '不能借用任务外的同名附件');
  assert.deepEqual(result.phase.claimedEvidence.map(x => x.ref), refs);
  for (const [i, id] of result.artifacts.entries()) {
    const copy = fs.readFileSync(pathFor(id));
    assert.deepEqual(copy, fs.readFileSync(paths[i]));
    assert.equal(metaFor(id).sha256, crypto.createHash('sha256').update(copy).digest('hex'));
    assert.equal(metaFor(id).relPath, path.relative(workspace, paths[i]).replaceAll('\\', '/'));
  }
});

test('同任务同内容只存一次，别名保留本次匹配，文件变化后建立新快照', () => {
  const refs = ['out/one.py', 'out/two.py'];
  for (const ref of refs) file(ref, 'first');
  const first = submit([refs[0]]);
  const count = listAttachmentMeta().length;
  const again = submit(refs, { previous: first.artifacts });
  assert.equal(again.artifacts.length, 1);
  assert.deepEqual(again.artifacts, first.artifacts);
  assert.equal(listAttachmentMeta().length, count);
  assert.equal(again.phase.claimedEvidence[1].artifactId, first.artifacts[0]);
  file(refs[1], 'second');
  const changed = submit([refs[1]], { previous: first.artifacts });
  assert.equal(changed.artifacts.length, 1);
  assert.notEqual(changed.artifacts[0], first.artifacts[0]);
  assert.equal(fs.readFileSync(pathFor(first.artifacts[0]), 'utf8'), 'first');
  assert.equal(fs.readFileSync(pathFor(changed.artifacts[0]), 'utf8'), 'second');
});

test('同轮已收集的附件与点名文件合并，不重复存档或伪造登记', () => {
  const ref = 'shown.png';
  const existing = saveFromPath(file(ref));
  const count = listAttachmentMeta().length;
  const result = submit([ref, 'missing.png'], { artifacts: [existing.id] });
  assert.deepEqual(result.artifacts, [existing.id]);
  assert.equal(listAttachmentMeta().length, count);
  assert.equal(result.phase.claimedEvidence[1].artifactId, undefined);
});

test('子任务只从自己的 worktree 取文件，主目录同名文件不可代替', () => {
  const workDir = path.join(workspace, '.orbis-worktrees', 'tr_1');
  file('report.py', 'main');
  file('report.py', 'branch', workDir);
  const result = submit(['report.py', path.join(workspace, 'report.py')], { workDir });
  assert.equal(result.artifacts.length, 1);
  assert.equal(fs.readFileSync(pathFor(result.artifacts[0]), 'utf8'), 'branch');
  assert.equal(metaFor(result.artifacts[0]).relPath, 'report.py');
});

test('越界、跨房间、内部目录、外链、空文件及过大文件不登记', () => {
  const outside = file('outside/not-mine.py', 'not-mine', home);
  const src = file('inside/secret.py');
  const inbox = file('_inbox/room2/chat.txt');
  const extension = file('_extensions/other/output.txt');
  fs.symlinkSync(path.dirname(outside), path.join(workspace, 'other'), 'junction');
  fs.symlinkSync(path.dirname(inbox), path.join(workspace, 'alias'), 'junction');
  const over = file('huge.zip');
  fs.truncateSync(over, 100 * 1024 * 1024 + 1);
  const count = listAttachmentMeta().length;
  const result = submit([outside, '../outside/not-mine.py', 'inside/../inside/secret.py', 'other/not-mine.py',
    inbox, 'alias/chat.txt', extension, file('empty.md', ''), over, path.dirname(src), 'https://example.org/a.py']);
  assert.deepEqual(result.artifacts, []);
  assert.equal(listAttachmentMeta().length, count);
});

test('等待审批、取消、超时、普通进度和失效身份均不补登记', () => {
  const ref = file('wait.py');
  const count = listAttachmentMeta().length;
  for (const opts of [
    { approvals: [{ id: 'ap_1', roomId: 'room1', status: 'pending' }] },
    { facts: { cancelled: true } }, { facts: { timedOut: true } },
    { phase: 'progress' }, { state: 'cancelled' }, { roomId: 'room2' },
  ]) assert.deepEqual(submit([ref], opts).artifacts, []);
  assert.equal(listAttachmentMeta().length, count);
});

test('文件读取授权按本次执行模式、任务和真实路径复核，收回后不再归档', async () => {
  const { createGrantGate } = await import('../src/grant-gate.js');
  const { ensureLegacyGrant } = await import('../src/migration-grants.js');
  const store = { state: {} };
  ensureLegacyGrant({ store, policy: { dangerous: 'allow' }, policyRevision: 'rev', botIds: ['bot_a'] });
  const grantGate = createGrantGate({ store, currentPolicyRevision: () => 'rev' });
  const refs = [file('public/report.py'), file('private/report.py')];
  const options = { grantGate, facts: { execMode: 'project' } };
  const grant = store.state.grants[0];
  grant.resources = [{ kind: 'path', ref: fs.realpathSync.native(path.dirname(refs[0])) }];
  grant.taskId = 'tr_1';
  const attempt = submit(refs, options);
  assert.equal(attempt.artifacts.length, 1);
  assert.equal(metaFor(attempt.artifacts[0]).relPath, 'public/report.py');
  assert.deepEqual(submit(refs, { grantGate, facts: { execMode: 'host' } }).artifacts, []);
  grant.taskId = 'tr_other';
  assert.deepEqual(submit(refs, options).artifacts, []);
  grant.taskId = 'tr_1';
  grant.revokedAt = Date.now();
  const before = listAttachmentMeta().length;
  assert.deepEqual(submit(refs, options).artifacts, []);
  assert.equal(listAttachmentMeta().length, before);
});

test('单轮最多登记 50 个，原文件全部保留', () => {
  const refs = Array.from({ length: 51 }, (_, i) => file('batch/' + i + '.py'));
  assert.equal(submit(refs).artifacts.length, 50);
  assert.ok(refs.every(name => fs.existsSync(name)));
});

test('内存模式不补登记，独立数据目录不写默认索引', () => {
  const ref = file('standalone.py');
  const count = listAttachmentMeta().length;
  assert.deepEqual(submit([ref], { memory: true }).artifacts, []);
  assert.equal(listAttachmentMeta().length, count);
  const unsafeRoot = path.join(workspace, 'private-home');
  assert.deepEqual(submit([ref], { dataDir: unsafeRoot }).artifacts, []);
  assert.ok(!fs.existsSync(unsafeRoot));
  const dataDir = path.join(home, 'separate-store');
  const archived = submit([ref], { dataDir }).artifacts;
  assert.equal(archived.length, 1);
  assert.equal(listAttachmentMeta().length, count);
  assert.equal(metaFor(archived[0]), null);
});

test('受管 send_image 禁止从别的房间、独立树或它们的链接发图，不改变普通聊天', async () => {
  const { PiRunner } = await import('../src/pi-runner.js');
  const { buildCommonTools } = await import('../src/tools.js');
  const runner = new PiRunner();
  const botId = runner.store.mainBot().id;
  const roomId = runner.store.ensureDm(botId).id;
  const laneKey = roomId + ':' + botId + '#clone_02';
  const entry = { managedContext: { taskRunId: 'tr_02' } };
  runner.sessions.set(laneKey, entry);
  const tool = buildCommonTools({ runner, roomId, botId, isMain: true, laneKey }).find(t => t.name === 'send_image');
  const send = path => tool.execute('tc_image', { path });
  const inbox = file('_inbox/other/doc.png');
  const tree = file('.orbis-worktrees/tr_other/doc.png');
  fs.symlinkSync(path.dirname(tree), path.join(workspace, 'other_work'), 'junction');
  fs.symlinkSync(path.dirname(inbox), path.join(workspace, 'other_inbox'), 'junction');
  const count = listAttachmentMeta().length;
  for (const target of [inbox, tree, 'other_work/doc.png', 'other_inbox/doc.png']) {
    assert.equal((await send(target)).isError, true);
  }
  assert.equal(listAttachmentMeta().length, count);
  assert.ok(!(await send(file('_inbox/' + roomId + '/doc.png'))).isError);
  entry.managedContext = null;
  assert.ok(!(await send(inbox)).isError);
  runner.store.saveNow();
});

test('受管 worktree 只收集本树新增的文档与图片，不复用主仓快照', async () => {
  const { PiRunner } = await import('../src/pi-runner.js');
  const { snapshotWorkspace } = await import('../src/change-watch.js');
  const runner = new PiRunner();
  const bot = runner.store.mainBot();
  const room = runner.store.ensureDm(bot.id);
  const workDir = path.join(workspace, '.orbis-worktrees', 'tr_auto');
  file('old.txt', 'old', workDir);
  const context = { taskRunId: 'tr_auto', attemptId: 'at_auto', botId: bot.id, revision: 1 };
  const task = {
    id: context.taskRunId, state: 'running', revision: 1, origin: { roomId: room.id },
    worktree: { worktreePath: workDir },
    attempts: [{ ...context, state: 'registered' }],
    attemptSlots: { slot: { ...context, phase: 'started' } },
  };
  const original = runner.store.taskRuns.read;
  runner.store.taskRuns.read = id => id === task.id ? { status: 'found', taskRun: task } : original.call(runner.store.taskRuns, id);
  const model = { provider: 'fixture', id: 'fake', contextWindow: 100_000, reasoning: false, input: ['text'] };
  let emit;
  const session = {
    model, isStreaming: false, isCompacting: false,
    getContextUsage: () => ({ percent: 0, tokens: 0, contextWindow: model.contextWindow }),
    subscribe(callback) { emit = callback; return () => {}; },
    dispose() {}, async abort() {},
    async prompt() {
      file('auto.txt', 'main');
      file('pic.png', 'outside');
      file('auto.txt', 'branch', workDir);
      file('pic.png', 'inside', workDir);
      emit({ type: 'message_start', message: { role: 'assistant' } });
      emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已交付' }] } });
    },
  };
  runner.model = model;
  runner.__buildSession = async () => ({ session, bot });
  runner.config = { ...runner.config, autoAttachImages: true, autoAttachArtifacts: true, lessonReflect: false };
  try {
    const out = await runner.run(room.id, bot.id, '只写本次副本', {
      workDir, managedContext: context, beforeFilesSnapshot: snapshotWorkspace(workspace),
    });
    assert.ok(out.ok, out.error);
    const delivered = out.attemptEvent.attempt.artifacts.map(id => fs.readFileSync(pathFor(id), 'utf8'));
    assert.deepEqual(delivered.sort(), ['branch', 'inside']);
    assert.equal(out.work.files, 2);
  } finally {
    runner.store.taskRuns.read = original;
    runner.store.saveNow();
  }
});

test('同一房间分身和临时模型的 send_image 只交付给自己的会话', async () => {
  const { PiRunner } = await import('../src/pi-runner.js');
  const { buildCommonTools } = await import('../src/tools.js');
  const runner = new PiRunner();
  const botId = runner.store.mainBot().id;
  const roomId = runner.store.ensureDm(botId).id;
  const main = roomId + ':' + botId;
  const keys = [main, main + '#clone_01', main + '#fb'];
  const before = runner.store.listMessages(roomId).length;
  await Promise.all(keys.map(async (laneKey, i) => {
    runner.sessions.set(laneKey, { managedContext: { taskRunId: 'tr_lane_' + i } });
    const tool = buildCommonTools({ runner, roomId, botId, isMain: true, laneKey }).find(t => t.name === 'send_image');
    const shot = file('lane/' + i + '.png');
    const response = await tool.execute('tc_' + i, { path: shot });
    assert.ok(!response.isError);
  }));
  assert.equal(runner.store.listMessages(roomId).length - before, 3);
  for (const [i, key] of keys.entries()) {
    const sent = runner.sessions.get(key).sentMetas;
    assert.equal(sent?.length, 1, key);
    assert.equal(sent[0].relPath, 'lane/' + i + '.png');
  }
  runner.store.saveNow();
});

test('独立任务存档按数据目录读，缺失 ID 不去默认聊天附件库补位', async () => {
  const { createTaskAccess } = await import('../src/bootstrap/task-host.js');
  const id = saveFromPath(file('default-only.png')).id;
  const independent = createTaskAccess({ dataDir: path.join(home, 'other-instance'), workspace });
  assert.equal(independent.describe(id), null);
  assert.equal((await independent.stat(id)).exists, false);
  await assert.rejects(independent.readText(id), { code: 'B07_FILE_MISSING' });
  assert.equal(createTaskAccess().describe(id).id, id);
});

for (const memory of [false, true]) {
  test((memory ? '内存' : '独立目录') + '任务手动发图和自动附图、附文档均不写入默认附件库', async () => {
    const { createStore } = await import('../src/store.js');
    const { PiRunner } = await import('../src/pi-runner.js');
    const { createTaskAccess } = await import('../src/bootstrap/task-host.js');
    const { buildCommonTools } = await import('../src/tools.js');
    const dataDir = path.join(home, memory ? 'in-memory' : 'sdk-root');
    const dir = path.join(home, memory ? 'memory-work' : 'sdk-work');
    fs.mkdirSync(dir);
    const store = createStore({ dataDir, memory });
    const runner = new PiRunner({ store });
    runner.config = { ...runner.config, workspace: dir, autoAttachImages: true, autoAttachArtifacts: true, lessonReflect: false };
    const bot = store.mainBot();
    const roomId = store.ensureDm(bot.id).id;
    const context = { taskRunId: 'tr_image', attemptId: 'at_image', botId: bot.id, revision: 1 };
    const task = {
      id: context.taskRunId, state: 'running', revision: 1, origin: { roomId },
      attempts: [{ ...context, state: 'registered' }],
      attemptSlots: { slot: { ...context, phase: 'started' } },
    };
    store.taskRuns.read = () => ({ status: 'found', taskRun: task });
    const model = { provider: 'fixture', id: 'fake', contextWindow: 100_000, reasoning: false, input: ['text'] };
    const laneKey = roomId + ':' + bot.id;
    const send = buildCommonTools({ runner, roomId, botId: bot.id, isMain: true, laneKey }).find(t => t.name === 'send_image');
    let emit;
    let response;
    const session = {
      model, isStreaming: false, isCompacting: false,
      getContextUsage: () => ({ percent: 0, tokens: 0, contextWindow: model.contextWindow }),
      subscribe(callback) { emit = callback; return () => {}; },
      dispose() {}, async abort() {},
      async prompt() {
        file('auto.txt', 'stream file', dir);
        file('auto.png', 'stream image', dir);
        file('manual.png', 'manual image', dir);
        response = await send.execute('tc', { path: 'manual.png' });
        emit({ type: 'message_start', message: { role: 'assistant' } });
        emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已处理' }] } });
      },
    };
    runner.model = model;
    runner.__buildSession = async () => ({ session, bot });
    const before = listAttachmentMeta().length;
    const out = await runner.run(roomId, bot.id, '导出文件', { managedContext: context });
    assert.ok(out.ok, out.error);
    const ids = out.attemptEvent.attempt.artifacts;
    assert.equal(listAttachmentMeta().length, before, '默认附件索引必须保持不变');
    if (memory) {
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /内存/);
      assert.deepEqual(ids, []);
      assert.ok(!fs.existsSync(path.join(dataDir, 'uploads')));
    } else {
      assert.ok(!response.isError);
      assert.equal(ids.length, 3);
      assert.ok(ids.includes(response.details.attachmentId));
      const fresh = createTaskAccess({ dataDir, workspace: dir });
      const other = createTaskAccess({ dataDir: path.join(home, 'sdk-root-b'), workspace: dir });
      const files = [];
      for (const id of ids) {
        assert.equal(pathFor(id), null);
        assert.equal(other.describe(id), null);
        const meta = fresh.describe(id);
        assert.equal(path.dirname(meta.path), path.join(dataDir, 'uploads'));
        files.push(fs.readFileSync(meta.path, 'utf8'));
      }
      assert.deepEqual(files.sort(), ['manual image', 'stream file', 'stream image']);
    }
    store.saveNow();
  });
}

for (const child of [false, true]) {
  test('受管 send_image 能发 Bot 分到的扩展交换目录里的文件，不看任务从哪来' + (child ? '（子任务 worktree）' : '（根任务）'), async () => {
    const { createStore } = await import('../src/store.js');
    const { PiRunner } = await import('../src/pi-runner.js');
    const { buildCommonTools } = await import('../src/tools.js');
    const { turnAttachmentSaver } = await import('../src/runner/claimed-artifacts.js');
    const store = createStore({ dataDir: home });
    const runner = new PiRunner({ store });
    const botId = store.mainBot().id;
    const roomId = store.ensureDm(botId).id;
    const laneKey = roomId + ':' + botId + '#clone_03';
    const workDir = child ? path.join(workspace, '.orbis-worktrees', 'tr_exchange') : workspace;
    const context = { taskRunId: child ? 'tr_exchange' : 'tr_root', attemptId: 'at_03', revision: 1, botId };
    const root = {
      id: 'tr_root', state: 'running', revision: 1, origin: { roomId }, request: { requesterId: 'user' },
      attemptSlots: { one: { ...context, phase: 'started' } },
    };
    const run = child ? {
      id: context.taskRunId, rootTaskId: root.id, parentTaskId: root.id, parentRevision: 1, revision: 1,
      state: 'running', request: root.request, origin: root.origin, worktree: { worktreePath: workDir },
    } : root;
    run.attempts = [{ ...context, state: 'registered' }];
    store.taskRuns.read = id => ({ status: 'found', taskRun: id === run.id ? run : root });
    const entry = { managedContext: context, execMode: 'project' };
    runner.sessions.set(laneKey, entry);
    let assigned = ['asset'];
    runner.extensions = { canUse: (id, bot) => bot === botId && assigned.includes(id) };
    const tool = buildCommonTools({ runner, roomId, botId, isMain: true, laneKey, workDir })
      .find(t => t.name === 'send_image');
    const send = p => tool.execute('image', { path: p });
    const shot = file('_extensions/asset/renders/cover.png', 'new cover', workDir);
    const foreign = file('_extensions/other/cover.png', 'other', workDir);
    const other = file('normal/cover.png', 'unrelated', workDir);
    const link = (dir, name) => fs.symlinkSync(dir, path.join(workDir, name), 'junction');
    link(path.dirname(foreign), '_extensions/asset/foreign');
    link(path.dirname(other), '_extensions/asset/escape');
    link(path.dirname(shot), 'exchange_alias');
    try {
      const before = store.listMessages(roomId).length;
      const first = await send(shot);
      assert.ok(!first.isError, '聊天派的任务：' + first.content[0].text);
      assert.equal(entry.sentMetas[0].relPath, '_extensions/asset/renders/cover.png');
      assert.equal(fs.readFileSync(pathFor(entry.sentMetas[0].id), 'utf8'), 'new cover');
      // 核心只在主工作目录创建交换区。真实扩展返回绝对路径，不能用工作树里的同名文件顶替。
      if (child) {
        const actual = file('_extensions/asset/renders/campaign.png', 'from extension', workspace);
        file('_extensions/asset/renders/campaign.png', 'different file in worktree', workDir);
        const allowed = await send(actual);
        assert.ok(!allowed.isError, allowed.content[0].text);
        assert.equal(fs.readFileSync(pathFor(entry.sentMetas.at(-1).id), 'utf8'), 'from extension');
        const outside = file('primary-only/no.png', 'not an exchange', workspace);
        const foreignActual = file('_extensions/other/a.png', 'different extension', workspace);
        const redirect = path.join(workspace, '_extensions', 'asset', 'redirect');
        fs.symlinkSync(path.dirname(outside), redirect, 'junction');
        for (const denied of [outside, foreignActual, path.join(redirect, 'no.png'), path.relative(workDir, actual)]) {
          assert.equal((await send(denied)).isError, true, denied);
        }
        assigned = [];
        assert.equal((await send(actual)).isError, true, '主工作目录中的扩展已撤权');
        assigned = ['asset'];
        runner.grantGate = { permits: () => false };
        assert.equal((await send(actual)).isError, true, '真实目录读取授权被撤销');
        runner.grantGate = null;
        const owned = run.worktree.worktreePath;
        run.worktree.worktreePath = workspace;
        assert.equal((await send(actual)).isError, true, '执行目录不一致');
        run.worktree.worktreePath = owned;
        entry.managedContext = null;
        assert.equal((await send(actual)).isError, true, '普通会话不能借用工作树例外');
        entry.managedContext = context;
        assert.throws(() => turnAttachmentSaver(true, workDir, roomId, runner)(actual), /不属于/);
      }
      const origins = [['asset', 'ext_asset'], ['campaign', 'ext_campaign']];
      for (const [id, requesterId] of origins) {
        root.source = { kind: 'extension', id };
        root.request.requesterId = requesterId;
        const reply = await send(file('_extensions/asset/renders/for-' + id + '.png', 'for ' + id, workDir));
        assert.ok(!reply.isError, id + ' 提交的任务：' + reply.content[0].text);
      }
      for (const target of [foreign, '_extensions/asset/foreign/cover.png', '_extensions/asset/escape/cover.png',
        'exchange_alias/cover.png', file('_extensions/asset/.git/cover.png', 'private', workDir)]) {
        assert.equal((await send(target)).isError, true, target);
      }
      assert.throws(() => turnAttachmentSaver(true, workDir, roomId, runner)(shot), /不属于/);
      assert.deepEqual(submit([shot], { workDir }).artifacts, []);
      runner.grantGate = { permits: () => false };
      assert.equal((await send(shot)).isError, true, '收回读取权限');
      runner.grantGate = null;
      assigned = [];
      assert.equal((await send(shot)).isError, true, '扩展停用或不再分给这个 Bot');
      assigned = ['asset'];
      root.attemptSlots.one.phase = 'settled';
      assert.equal((await send(shot)).isError, true, '已结算尝试');
      assert.equal(store.listMessages(roomId).length, before + 1 + origins.length + Number(child));
      assert.equal(entry.sentMetas.length, 1 + origins.length + Number(child));
    } finally { store.dispose(); }
  });
}
