/**
 * C4：并发编码的 Git Worktree 自动隔离与合入。
 *   node tests/long-task-worktree.mjs
 *
 * ## 守的是什么
 *
 * Worktree 隔离最容易出事的不是"没建起来"，而是**建起来之后丢代码**：
 *   · 合入冲突没回滚 → 用户主工作树里留下冲突标记与 MERGE_HEAD；
 *   · 主仓有未提交改动却强行 merge → 覆盖用户正在写的东西；
 *   · 取消/改版把**已验收**的分支删了 → 成员的劳动成果凭空消失；
 *   · Critic 在错误目录里评审 → "通过"与"实际交付"完全脱节。
 *
 * 所以这些用例全用**真实临时 git 仓库**跑（`os.tmpdir()`，结束清理干净），
 * 断言的是磁盘上的真实状态（工作树文件、分支、MERGE_HEAD、git status）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-wt-'));
const workspace = path.join(fixture, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
Object.assign(process.env, {
  ORBIS_HOME: path.join(fixture, 'home'),
  ORBIS_WORKSPACE: workspace,
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
});
delete process.env.ORBIS_TASK_WORKTREE;
globalThis.fetch = () => {
  throw new Error('测试期间不允许联网');
};

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { store } = await import(src('store.js'));
const { createTaskRun } = await import(src('tasks/task-run-factory.js'));
const { createChildTask } = await import(src('tasks/task-subtasks.js'));
const { createTaskSupervisor } = await import(src('tasks/task-supervisor.js'));
const { createTaskRuntime } = await import(src('tasks/task-runtime.js'));
const { STATE } = await import(src('tasks/task-contract.js'));
const POLICY = await import(src('tasks/task-worktree-policy.js'));
const { createWorktreeManager } = await import(src('tasks/task-worktree.js'));
const { buildMemberPrompt } = await import(src('tasks/task-prompts.js'));
const { verifyTaskRun } = await import(src('tasks/task-verification.js'));
const { createSessionBuilder } = await import(src('session-factory.js'));
const { sessionLaneKey } = await import(src('runner/session-lanes.js'));

const isWindows = process.platform === 'win32';
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
    console.log(`✗ ${name}: ${err?.message || err}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 直接跑 git（测试自己用；与被测代码无关）。 */
function git(cwd, args) {
  const res = spawnSync('git', ['-c', 'core.pager=cat', '-c', 'user.name=Test', '-c', 'user.email=t@local', ...args], {
    cwd, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANG: 'C' },
  });
  return { ok: res.status === 0, out: String(res.stdout ?? ''), err: String(res.stderr ?? ''), code: res.status };
}

function read(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

/** 读文本并统一换行：本机 git 若开了 core.autocrlf，合入后检出的文件是 CRLF。 */
function readLf(p) {
  const text = read(p);
  return text === null ? null : text.replace(/\r\n/g, '\n');
}

function write(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}

/** 建一个真实仓库（可选：先提交一次）。 */
function makeRepo(dir, { initial = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(git(dir, ['init', '-q']).ok, true, 'git init 应成功');
  if (initial) {
    write(path.join(dir, 'README.md'), '# repo\n');
    assert.equal(git(dir, ['add', '-A']).ok, true);
    assert.equal(git(dir, ['commit', '-q', '-m', 'init']).ok, true, '初始提交应成功');
  }
  return dir;
}

// ---------------------------------------------------------------------------
// 1. 纯策略
// ---------------------------------------------------------------------------

await test('1. resolveWorktreeMode：默认 explicit，off/auto 可指定，垃圾值回落', () => {
  assert.equal(POLICY.resolveWorktreeMode({}), 'explicit');
  assert.equal(POLICY.resolveWorktreeMode({ ORBIS_TASK_WORKTREE: 'OFF' }), 'off');
  assert.equal(POLICY.resolveWorktreeMode({ ORBIS_TASK_WORKTREE: 'auto' }), 'auto');
  assert.equal(POLICY.resolveWorktreeMode({ ORBIS_TASK_WORKTREE: 'zzz' }), 'explicit');
});

await test('2. sanitizeWorktreeId：拦住 ../、空格、引号、参数注入与超长', () => {
  assert.equal(POLICY.sanitizeWorktreeId('tr_abc-1'), 'tr_abc-1');
  assert.equal(POLICY.sanitizeWorktreeId('../../etc/passwd').includes('/'), false);
  assert.equal(POLICY.sanitizeWorktreeId('../../etc/passwd').includes('..'), false);
  assert.equal(POLICY.sanitizeWorktreeId('a b\tc').includes(' '), false);
  assert.equal(POLICY.sanitizeWorktreeId('--upload-pack=evil').startsWith('-'), false, '不能变成 git 参数');
  assert.equal(POLICY.sanitizeWorktreeId('`rm -rf /`').includes('`'), false);
  assert.equal(POLICY.sanitizeWorktreeId('').length > 0, true, '空 id 也要给一个兜底名');
  assert.ok(POLICY.sanitizeWorktreeId('x'.repeat(300)).length <= 80);
});

await test('3. 分支名与落点：orbis/task/<safeId> + <workspace>/.orbis-worktrees/<safeId>', () => {
  assert.equal(POLICY.worktreeBranchOf('tr a/b'), 'orbis/task/tr-a-b');
  assert.equal(POLICY.worktreeRelPathOf('tr a/b'), '.orbis-worktrees/tr-a-b');
  assert.match(POLICY.worktreeBranchOf('tr_1'), /^orbis\/task\/[A-Za-z0-9._-]+$/);
});

await test('4. shouldUseWorktree：根任务恒 false；explicit 只在显式要求时；auto 看代码特征；off 全关', () => {
  const kid = (flags = {}, goal = {}) => ({
    id: 'k1', parentTaskId: 'p1', flags, goal: { requirement: goal.requirement ?? '写个功能', ...goal },
  });
  assert.equal(POLICY.shouldUseWorktree({ taskRun: { id: 'r1', parentTaskId: null, flags: { useWorktree: true } }, mode: 'auto' }), false, '根任务永远不开');
  assert.equal(POLICY.shouldUseWorktree({ taskRun: kid({ useWorktree: true }), mode: 'explicit' }), true);
  assert.equal(POLICY.shouldUseWorktree({ taskRun: kid(), mode: 'explicit' }), false, 'explicit 下不显式要求就不开');
  assert.equal(POLICY.shouldUseWorktree({ taskRun: kid({}, { requirement: '把这份表整理成清单' }), mode: 'auto' }), false, '纯整理不算改代码');
  assert.equal(POLICY.shouldUseWorktree({ taskRun: kid({}, { requirement: '重构并发调度并修 bug' }), mode: 'auto' }), true);
  assert.equal(POLICY.shouldUseWorktree({ taskRun: { ...kid(), fileClaims: ['src/a.js'] }, mode: 'auto' }), true, '声明了文件就算');
  assert.equal(POLICY.shouldUseWorktree({ taskRun: kid({ useWorktree: true }), mode: 'off' }), false);
  assert.equal(POLICY.shouldUseWorktree({ taskRun: kid({ worktreeRepo: 'sub' }), mode: 'explicit' }), true);
});

await test('5. worktreesBypassFileClaims：只有双方都隔离才放宽', () => {
  const iso = { worktree: { status: 'active' } };
  const plain = { flags: {} };
  assert.equal(POLICY.worktreesBypassFileClaims(iso, iso), true);
  assert.equal(POLICY.worktreesBypassFileClaims(iso, plain), false);
  assert.equal(POLICY.worktreesBypassFileClaims(plain, plain), false);
  assert.equal(POLICY.worktreesBypassFileClaims({ worktree: { status: 'merged' } }, { worktree: { status: 'merged' } }), false);
});

await test('6. worktreePromptNote：说清「就在当前目录改、别切分支、别 push」', () => {
  const note = POLICY.worktreePromptNote({ worktreePath: '/w/t1', branch: 'orbis/task/t1' });
  assert.match(note, /\/w\/t1/);
  assert.match(note, /不要切换分支/);
  assert.match(note, /不要 push/);
  assert.equal(POLICY.worktreePromptNote(null), '');
});

// ---------------------------------------------------------------------------
// 2. 真实仓库：prepareWorktree
// ---------------------------------------------------------------------------

const repoDir = makeRepo(path.join(workspace, 'repo'));
const manager = createWorktreeManager({ workspace: repoDir, log: () => {} });

function fakeTaskRun(id, extra = {}) {
  return { id, parentTaskId: extra.parentTaskId === undefined ? 'tr_parent' : extra.parentTaskId, flags: {}, goal: { requirement: '写功能' }, ...extra };
}

await test('7. prepareWorktree：真实建树、info/exclude 幂等、主仓 status 干净、不碰 .gitignore', async () => {
  const run = fakeTaskRun('tr_wt1');
  const out = await manager.prepareWorktree({ taskRun: run });
  assert.equal(out.ok, true, out.text ?? '');
  const note = out.worktree;
  const real = (p) => {
    try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
  };
  assert.equal(real(note.worktreePath), real(path.join(repoDir, '.orbis-worktrees', 'tr_wt1')));
  assert.equal(fs.existsSync(path.join(note.worktreePath, '.git')), true, 'worktree 目录要真的挂接上');
  assert.equal(note.branch, 'orbis/task/tr_wt1');
  assert.equal(git(repoDir, ['rev-parse', '--verify', 'refs/heads/orbis/task/tr_wt1']).ok, true, '分支应存在');

  const exclude = read(path.join(repoDir, '.git', 'info', 'exclude'));
  assert.match(String(exclude), /\.orbis-worktrees\//, '要把落点写进 info/exclude');
  assert.equal(git(repoDir, ['status', '--porcelain']).out.trim(), '', '主仓 status 必须干净');
  assert.equal(fs.existsSync(path.join(repoDir, '.gitignore')), false, '绝不创建/修改 .gitignore');

  // 幂等：再调一次仍然复用同一棵树，且 exclude 不重复追加
  const again = await manager.prepareWorktree({ taskRun: run });
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);
  const exclude2 = read(path.join(repoDir, '.git', 'info', 'exclude'));
  assert.equal((String(exclude2).match(/\.orbis-worktrees\//g) ?? []).length, 1, 'exclude 必须幂等（只写一条）');
});

await test('8. prepareWorktree 复用不丢半成品；空仓与越界 fail-closed', async () => {
  const run = fakeTaskRun('tr_wt_reuse');
  const first = await manager.prepareWorktree({ taskRun: run });
  assert.equal(first.ok, true);
  const half = path.join(first.worktree.worktreePath, 'src', 'half.js');
  write(half, 'export const half = 1;\n');

  const again = await manager.prepareWorktree({ taskRun: run });
  assert.equal(again.reused, true);
  assert.equal(read(half), 'export const half = 1;\n', '返工/续段必须保留半成品，绝不清空');

  // 越界仓库 → 拒绝
  const outside = await manager.prepareWorktree({ taskRun: fakeTaskRun('tr_x'), worktreeRepo: '../outside' });
  assert.equal(outside.ok, false);
  assert.equal(outside.code, 'outside_workspace');

  // 0 提交空仓 → 可解释的拒绝，不崩
  const emptyRepo = makeRepo(path.join(workspace, 'empty-repo'), { initial: false });
  const emptyMgr = createWorktreeManager({ workspace: emptyRepo, log: () => {} });
  const empty = await emptyMgr.prepareWorktree({ taskRun: fakeTaskRun('tr_empty') });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'empty_repo');
  assert.match(String(empty.text), /没有任何提交/);
});

// ---------------------------------------------------------------------------
// 3. 端到端：真 supervisor + 真 git（A/B 改不同文件 → 自动合入）
// ---------------------------------------------------------------------------

const chief = store.mainBot();
const memberA = store.createBot({ name: '编码成员A', persona: 'x' });
const memberB = store.createBot({ name: '编码成员B', persona: 'x' });
const room = store.createGroup({ name: '编码组', botIds: [chief.id, memberA.id, memberB.id], leadBotId: chief.id });
const taskRuns = store.taskRuns;

let seq = 0;
async function makeRoot({ autonomous = true } = {}) {
  seq += 1;
  const id = 'tr_wr' + seq;
  const requestId = 'rq_wr' + seq;
  const built = createTaskRun({
    id, requestId, requesterId: 'local', at: Date.now(),
    origin: { roomId: room.id },
    owner: { departmentId: room.id, leadBotId: chief.id },
    budget: { maxRuns: null },
    goal: { requirement: '一件要分给几个人并行写代码的活', verification: [{ id: 'c1', kind: 'expert', description: '负责人确认' }] },
    autonomous,
    autonomyReason: '测试',
  });
  assert.equal(built.ok, true, built.text ?? '');
  await taskRuns.acceptRequest({
    requesterId: 'local', requestId, fingerprint: 'fp-wr-' + seq, build: () => built.taskRun, at: Date.now(),
  });
  return id;
}

async function addKid(parentId, { botId, useWorktree = true, files = [], requirement = '' } = {}) {
  const parent = taskRuns.read(parentId).taskRun;
  const out = await createChildTask({
    taskRuns,
    parentTaskRun: parent,
    botId,
    files,
    useWorktree,
    goal: {
      requirement: requirement || '写一段代码',
      verification: [{ id: 'v1', kind: 'artifact', description: '交了产物' }],
    },
  });
  assert.equal(out.ok, true, out.text ?? '');
  return out.child.id;
}

/** 让成员在它自己的工作目录里写文件（模拟真实编码）。 */
function codeWriter(script) {
  return async (args) => {
    const dir = args?.workDir ?? repoDir;
    const spec = script(args);
    for (const [rel, text] of Object.entries(spec.files ?? {})) write(path.join(dir, rel), text);
    return { ok: true, stop: 'returned', appliedCompletion: true, artifacts: spec.artifacts ?? [] };
  };
}

function makeSupervisor({
  executeMember, maxPerBot = 3, worktreeManager = manager, worktreeMainRetryMs = 60_000, execute = null,
  verify = async () => ({ passed: true, reason: '机械验收通过' }),
} = {}) {
  return createTaskSupervisor({
    taskRuns,
    maxSteps: 10,
    maxStallRounds: 5,
    execute: execute ?? (async () => ({ ok: true, stop: 'returned' })),
    executeMember,
    maxPerBot,
    worktreeManager,
    worktreeMainRetryMs,
    criticMode: 'off',
    verify,
    access: { stat: async (ref) => ({ exists: Boolean(ref) }), readText: async () => ({ ok: false }), resolveRef: (r) => r },
    clock: () => Date.now(),
    log: () => {},
    botNameOf: (id) => store.getBot(id)?.name ?? '',
  });
}

async function waitFor(sup, ids, predicate, { timeoutMs = 25_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await Promise.race([sup.idle(), sleep(40)]);
    const runs = ids.map((id) => taskRuns.read(id).taskRun);
    if (predicate(runs)) return runs;
    if (Date.now() > deadline) return runs;
    await sleep(40);
  }
}

await test('9. ★ 两个子任务并行写不同文件 → 各自 worktree → 自动合入，主仓同时包含两者', async () => {
  const rootId = await makeRoot();
  const kidA = await addKid(rootId, { botId: memberA.id, requirement: '写 src/a.js' });
  const kidB = await addKid(rootId, { botId: memberB.id, requirement: '写 src/b.js' });

  const starts = new Map();
  const sup = makeSupervisor({
    executeMember: codeWriter((args) => {
      starts.set(args.taskRun.id, Date.now());
      const isA = args.taskRun.id === kidA;
      return { files: { [isA ? 'src/a.js' : 'src/b.js']: `export const ${isA ? 'a' : 'b'} = 1;\n` } };
    }),
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kidA, kidB], (rs) => rs.every((r) => r.state === STATE.completed));
  sup.dispose();

  for (const [i, run] of runs.entries()) {
    assert.equal(run.state, STATE.completed, `第 ${i + 1} 份应交付，实际 ${run.state}（${run.flags?.blockedReason ?? ''}）`);
    assert.equal(run.worktree?.status, 'merged', `worktree 应已合入，实际 ${run.worktree?.status}`);
    assert.ok(run.worktree?.mergedHead, '要记下合入的 commit');
  }
  // 主仓真的同时有两个文件
  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'a.js')), true, '主仓应包含 src/a.js');
  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'b.js')), true, '主仓应包含 src/b.js');
  // ★ 合入文件清单只算**这次合入**带进来的：后合入的那份不能把先合入兄弟的文件也算成自己的
  //   （旧实现用 baseHead..合入后HEAD，B 的清单里会多出 src/a.js）
  const filesOf = Object.fromEntries(runs.map((run) => [run.id, run.worktree?.filesChanged ?? []]));
  assert.deepEqual(filesOf[kidA], ['src/a.js'], `A 的合入清单：${JSON.stringify(filesOf[kidA])}`);
  assert.deepEqual(filesOf[kidB], ['src/b.js'], `B 的合入清单：${JSON.stringify(filesOf[kidB])}`);
  const log = git(repoDir, ['log', '--oneline', '-5']).out;
  assert.match(log, /orbis\(task\)/, '应有 orbis(task) 的合入提交');
  // 临时 worktree 与分支都清理掉了
  const wtList = git(repoDir, ['worktree', 'list']).out;
  assert.equal(wtList.includes('tr_wr'), false, `临时 worktree 应清理干净：${wtList}`);
  assert.equal(git(repoDir, ['rev-parse', '--verify', 'refs/heads/orbis/task/' + kidA]).ok, false, '合入后分支应删除');
  // 黑板有交付记录
  const board = taskRuns.read(rootId).taskRun.blackboard;
  assert.ok((board?.entries ?? []).some((e) => e.kind === 'artifact'), '交付应落黑板');
  assert.ok((board?.entries ?? []).some((e) => e.kind === 'fact' && /已合入主仓/.test(String(e.text))), '合入也要落一条');
});

// ---------------------------------------------------------------------------
// 4. 冲突 / 脏主仓 / 取消清理
// ---------------------------------------------------------------------------

await test('10. ★ 同一文件同一行冲突：主仓 merge --abort 保持干净，B 的分支与 worktree 保留并阻塞', async () => {
  // 先让主仓有一个共享文件
  write(path.join(repoDir, 'src', 'shared.js'), 'export const v = 1;\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', 'add shared']);

  const rootId = await makeRoot();
  const kidA = await addKid(rootId, {
    botId: memberA.id, requirement: '改 shared 第 1 行（A）', files: ['src/shared.js'],
  });
  const kidB = await addKid(rootId, {
    botId: memberB.id, requirement: '改 shared 第 1 行（B）', files: ['src/shared.js'],
  });

  // 两棵树都基于同一个 HEAD（真实并发开发的前提），各自改同一行
  const prepA = await manager.prepareWorktree({ taskRun: taskRuns.read(kidA).taskRun, taskRuns });
  const prepB = await manager.prepareWorktree({ taskRun: taskRuns.read(kidB).taskRun, taskRuns });
  assert.equal(prepA.ok, true, prepA.text ?? '');
  assert.equal(prepB.ok, true, prepB.text ?? '');
  write(path.join(prepA.worktree.worktreePath, 'src', 'shared.js'), 'export const v = 2; // A\n');
  write(path.join(prepB.worktree.worktreePath, 'src', 'shared.js'), 'export const v = 3; // B\n');

  // A 先合入（成功），B 后合入（必然冲突）
  const mergedA = await manager.mergeWorktree({ taskRun: taskRuns.read(kidA).taskRun, taskRuns, shortTitle: 'A' });
  assert.equal(mergedA.ok, true, `A 应合入成功：${mergedA.text ?? mergedA.code ?? ''}`);
  assert.equal(mergedA.status, 'merged');
  assert.equal(read(path.join(repoDir, 'src', 'shared.js')).includes('v = 2'), true, '主仓应是 A 的版本');

  const mergedB = await manager.mergeWorktree({ taskRun: taskRuns.read(kidB).taskRun, taskRuns, shortTitle: 'B' });
  assert.equal(mergedB.ok, false, 'B 必须撞冲突');
  assert.equal(mergedB.status, 'conflict');
  assert.ok((mergedB.conflictFiles ?? []).includes('src/shared.js'), `冲突文件要记下来：${JSON.stringify(mergedB.conflictFiles)}`);
  // 主仓 100% 干净：无冲突标记、无 MERGE_HEAD、无未合并索引项
  assert.equal(git(repoDir, ['status', '--porcelain']).out.trim(), '', '冲突后主仓必须恢复干净');
  assert.equal(fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD')), false, '不能留下 MERGE_HEAD');
  assert.equal(read(path.join(repoDir, 'src', 'shared.js')).includes('<<<<<<<'), false, '不能留冲突标记');
  // 冲突方的分支与 worktree 必须保留（劳动成果）
  const afterB = taskRuns.read(kidB).taskRun;
  assert.equal(afterB.worktree?.status, 'conflict');
  assert.equal(git(repoDir, ['rev-parse', '--verify', `refs/heads/${afterB.worktree.branch}`]).ok, true, '冲突分支必须保留');
  assert.equal(fs.existsSync(afterB.worktree.worktreePath), true, '冲突的 worktree 也要保留');
  assert.equal(read(path.join(afterB.worktree.worktreePath, 'src', 'shared.js')).includes('v = 3'), true, '成员改动必须还在');

  // 再跑一遍推进器：它会在验收通过后再次尝试合入 → 冲突 → block → 交回负责人
  const sup = makeSupervisor({
    executeMember: async () => ({ ok: true, stop: 'returned', appliedCompletion: true, artifacts: [] }),
  });
  sup.notify(rootId);
  await waitFor(sup, [rootId], (rs) => (rs[0].childHandBacks ?? 0) >= 1, { timeoutMs: 10_000 });
  await sleep(150);
  await sup.idle();
  const rootRun = taskRuns.read(rootId).taskRun;
  sup.dispose();
  assert.ok((rootRun.childHandBacks ?? 0) >= 1 || (rootRun.childFailures ?? []).length >= 1, '应把冲突的分工交回负责人');
});

await test('11. ★ 主仓已跟踪文件有未提交改动：不合并、保留分支、用户改动无损；按可恢复阻塞等，提交后自动合入', async () => {
  const readme = path.join(repoDir, 'README.md');
  const original = read(readme);
  const edited = original + '用户正在写的东西\n';
  write(readme, edited);

  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/feature2.js' });
  const sup = makeSupervisor({
    executeMember: codeWriter(() => ({ files: { 'src/feature2.js': 'export const f2 = 1;\n' } })),
    worktreeMainRetryMs: 150,
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kid], (rs) => rs[0].worktree?.status === 'preserved_dirty_main'
    && rs[0].state === STATE.blocked);
  await sleep(150);
  await sup.idle();
  const waiting = taskRuns.read(kid).taskRun;
  void runs;

  assert.equal(waiting.worktree?.status, 'preserved_dirty_main', `实际 ${waiting.worktree?.status}`);
  assert.equal(waiting.worktree?.waitCode, 'dirty_main');
  assert.equal(waiting.state, STATE.blocked);
  assert.equal(waiting.recoverableBlock, 'worktree_main', '应是可恢复阻塞（到点自动重试），不是永久受阻');
  assert.ok(Number.isFinite(waiting.retryAt), '要排一个到期重试');
  assert.match(String(waiting.flags?.blockedReason ?? ''), /README\.md/, '原因里要点名是哪个文件');
  assert.equal(read(readme), edited, '用户未提交的改动必须丝毫无损');
  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'feature2.js')), false, '没有合并进来');
  assert.equal(git(repoDir, ['rev-parse', '--verify', `refs/heads/${waiting.worktree.branch}`]).ok, true, '分支必须保留');
  assert.equal(fs.existsSync(waiting.worktree.worktreePath), true, 'worktree 应保留');
  // ★ 自主父任务：可恢复等待不能触发「交回负责人」（那会把这份已验收的活取消掉、再派人重做）
  const rootWhileWaiting = taskRuns.read(rootId).taskRun;
  assert.equal(rootWhileWaiting.childHandBacks ?? 0, 0, '等主仓可合入期间不能交回/取消子任务');

  // 用户把自己的改动提交掉 → 到点自动重试 → 合入（不需要任何人再点按钮）
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', 'commit wip']);
  const done = await waitFor(sup, [kid], (rs) => rs[0].state === STATE.completed, { timeoutMs: 10_000 });
  sup.dispose();
  assert.equal(done[0].state, STATE.completed, `主仓干净后应自动合入并交付，实际 ${done[0].state}（${done[0].flags?.blockedReason ?? ''}）`);
  assert.equal(done[0].worktree?.status, 'merged');
  assert.equal(done[0].recoverableBlock ?? null, null, '合入后可恢复记账要清掉');
  assert.equal(readLf(path.join(repoDir, 'src', 'feature2.js')), 'export const f2 = 1;\n');
});

await test('12. ★ 取消活跃 worktree 会清理；清理时成员正好交活或正在验收，也不会记成合入失败', async () => {
  for (const moment of ['交活', '验收']) {
    const rootId = await makeRoot();
    const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/cancel-me.js' });
    const [reached, cleaning] = [Promise.withResolvers(), Promise.withResolvers()];
    /** 走到这一步先停住，等取消那边开始清理再往下走。 */
    const step = async (now) => { if (now === moment) { reached.resolve(); await cleaning.promise; } };
    const sup = makeSupervisor({
      worktreeManager: { ...manager, cleanupWorktree: (args) => { cleaning.resolve(); return manager.cleanupWorktree(args); } },
      executeMember: async (args) => {
        write(path.join(args.workDir ?? repoDir, 'src/cancel-me.js'), 'export const x = 1;\n');
        await step('交活');
        return { ok: true, stop: 'returned', appliedCompletion: true };
      },
      verify: async () => { await step('验收'); return { passed: true, reason: '机械验收通过' }; },
    });
    sup.notify(rootId);
    await Promise.race([reached.promise, sleep(20_000)]);
    const { worktree } = taskRuns.read(kid).taskRun;
    assert.ok(worktree?.worktreePath, '应该已经建好 worktree');
    await sup.cancelTask(kid, { reason: '测试取消' });
    await sleep(300);
    await sup.idle();
    const after = taskRuns.read(kid).taskRun;
    sup.dispose();
    assert.equal(after.state, STATE.cancelled);
    assert.equal(after.worktree.status, 'cleaned', `${moment}时取消后应清理，实际 ${after.worktree.status}`);
    assert.equal(fs.existsSync(worktree.worktreePath), false, 'worktree 目录应删除');
    assert.equal(git(repoDir, ['rev-parse', '--verify', `refs/heads/${worktree.branch}`]).ok, false, '作废分支应删除');
  }
});

await test('12b. 取消时正好在合入：代码已经进了主仓，记录要写已合入，不能写成已清理', async () => {
  const kid = await addKid(await makeRoot(), { botId: memberA.id, requirement: '写 src/just-merged.js' });
  assert.equal((await manager.prepareWorktree({ taskRun: taskRuns.read(kid).taskRun, taskRuns })).ok, true);
  const { taskRun } = taskRuns.read(kid);
  write(path.join(taskRun.worktree.worktreePath, 'src', 'just-merged.js'), 'export const j = 1;\n');
  await Promise.all([manager.mergeWorktree({ taskRun, taskRuns }), manager.cleanupWorktree({ taskRun, taskRuns, reason: '取消任务' })]);
  assert.equal(taskRuns.read(kid).taskRun.worktree.status, 'merged');
  assert.equal(readLf(path.join(repoDir, 'src', 'just-merged.js')), 'export const j = 1;\n');
});

// ---------------------------------------------------------------------------
// 5. Critic 联动 / 会话隔离 / 行预算
// ---------------------------------------------------------------------------

await test('13. ★ C2 Critic 在 worktree 目录里验收（主仓还没有那个文件）；返工仍在同一棵树', async () => {
  const rootId = await makeRoot();
  const kid = await addKid(rootId, {
    botId: memberA.id,
    requirement: '在 worktree 里写 src/feature.js',
    // 需要 expert 条件才会触发 critic
  });
  // 给这份子任务加一个 expert 验收条件
  await taskRuns.mutate(kid, {
    mutate: (cur) => (cur ? {
      ...cur,
      goal: { ...(cur.goal ?? {}), verification: [
        { id: 'v1', kind: 'artifact', description: '交了产物' },
        { id: 'c1', kind: 'expert', description: '功能正确' },
      ] },
      updatedAt: Date.now(),
    } : null),
  });

  const criticCalls = [];
  let round = 0;
  const criticReview = async (args) => {
    criticCalls.push({
      workDir: args?.taskRun?.worktree?.worktreePath ?? null,
      hasFeature: Boolean(read(path.join(args?.taskRun?.worktree?.worktreePath ?? '/nonexistent', 'src', 'feature.js'))),
    });
    round += 1;
    if (round === 1) return { status: 'reviewed', ok: true, verdict: 'failed', summary: '还差点', defects: ['缺少导出'], reviewerModel: 'c', usage: null };
    return { status: 'reviewed', ok: true, verdict: 'passed', summary: '核对过，功能对', defects: [], reviewerModel: 'c', usage: null };
  };

  const sup = createTaskSupervisor({
    taskRuns,
    maxSteps: 12,
    maxStallRounds: 5,
    execute: async () => ({ ok: true, stop: 'returned' }),
    executeMember: codeWriter(() => ({
      files: { 'src/feature.js': 'export const feature = 1;\n' },
      artifacts: ['src/feature.js'],
    })),
    maxPerBot: 3,
    worktreeManager: manager,
    criticReview,
    criticMode: 'auto',
    // ★ 用真实验收器：critic 写入的 expertReviews 必须真的能让条件通过
    verify: async (run) => {
      const v = await verifyTaskRun(run, {
        access: { stat: async (ref) => ({ exists: Boolean(ref) }), readText: async () => ({ ok: false }), resolveRef: (r) => r },
        taskRuns,
        attemptId: null,
      });
      return v;
    },
    access: { stat: async (ref) => ({ exists: Boolean(ref) }), readText: async () => ({ ok: false }), resolveRef: (r) => r },
    clock: () => Date.now(),
    log: () => {},
    botNameOf: (id) => store.getBot(id)?.name ?? '',
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kid], (rs) => [STATE.completed, STATE.blocked].includes(rs[0].state));
  await sleep(150);
  await sup.idle();
  const finalRun = taskRuns.read(kid).taskRun;
  sup.dispose();

  assert.ok(criticCalls.length >= 2, `应审两轮（初次 + 复核），实际 ${criticCalls.length}`);
  for (const call of criticCalls) {
    assert.ok(call.workDir, '评审必须拿到 workDir');
    assert.match(String(call.workDir), /\.orbis-worktrees/, 'workDir 必须是 worktree 目录');
    assert.equal(call.hasFeature, true, '评审员必须能在 worktree 里看到那个文件（主仓此时没有）');
  }
  assert.equal(runs[0].state, STATE.completed, `最终应交付，实际 ${runs[0].state}`);
  assert.equal(finalRun.worktree?.status, 'merged');
  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'feature.js')), true, '合入后主仓才有这个文件');
});

await test('14. ★ session-factory 传 workDir：cwd/沙箱都指向 worktree，且不落盘主会话', async () => {
  const bot = store.createBot({ name: 'worktree 会话', role: 'main' });
  const dm = store.ensureDm(bot.id);
  const workDir = path.join(workspace, '.orbis-worktrees', 'tr_session');
  fs.mkdirSync(workDir, { recursive: true });
  let inMemory = 0;
  let disk = 0;
  let captured = null;
  let shellWorkDir = null;
  const builder = createSessionBuilder({
    runner: {
      config: store.config ?? { workspace, dataDir: path.join(fixture, 'data') },
      store, bus: null,
      modelGroups: { list: () => [], get: () => null },
      breakerFor: () => null,
    },
    health: null,
    resolveModel: () => null,
    modelLabel: () => '',
    sessionApi: {
      getAgentDir: () => process.env.PI_CODING_AGENT_DIR,
      SessionManager: {
        inMemory: () => { inMemory += 1; return {}; },
        create: () => { disk += 1; return {}; },
        open: () => { disk += 1; return {}; },
      },
      DefaultResourceLoader: class {
        constructor(options) { this.options = options; captured = options; }
        async reload() {}
      },
      async createAgentSession(options) {
        captured = { ...(captured ?? {}), agentSession: options };
        return {
          session: {
            model: { provider: 'cloud', id: 'x' },
            sessionFile: path.join(fixture, 'should-not-save.jsonl'),
            settingsManager: { applyOverrides() {} },
            subscribe() { return () => {}; },
            dispose() {},
          },
        };
      },
      createBashTool: () => ({ name: 'bash' }),
      createPowerShellTool: () => ({ name: 'powershell' }),
    },
  });
  await builder(dm.id, bot.id, { workDir, cloneId: 'tr_session', persist: false });
  const real = (p) => {
    try { return fs.realpathSync.native(p); } catch { return path.resolve(String(p)); }
  };
  assert.equal(inMemory >= 1, true, 'worktree 会话必须是内存会话');
  assert.equal(disk, 0, '不得创建/打开磁盘会话');
  const cwd = captured?.agentSession?.cwd ?? captured?.cwd;
  assert.equal(real(cwd), real(workDir), `cwd 应指向 worktree，实际 ${cwd}`);
  assert.equal(store.sessionFileFor(dm.id, bot.id), null, '不得写 store sessionFile');
  void shellWorkDir;
});

await test('16. ★ 首轮成员提示词就带 worktree 说明（快照必须刷新）', async () => {
  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/prompt-note.js' });
  const prompts = [];
  const sup = makeSupervisor({
    executeMember: async (args) => {
      prompts.push({ prompt: String(args?.prompt ?? ''), workDir: args?.workDir ?? null });
      write(path.join(args.workDir ?? repoDir, 'src/prompt-note.js'), 'export const p = 1;\n');
      return { ok: true, stop: 'returned', appliedCompletion: true, artifacts: ['src/prompt-note.js'] };
    },
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kid], (rs) => [STATE.completed, STATE.blocked, STATE.cancelled].includes(rs[0].state));
  sup.dispose();
  assert.equal(runs[0].state, STATE.completed, `应交付，实际 ${runs[0].state}`);
  assert.ok(prompts.length >= 1, '成员应至少跑一轮');
  const first = prompts[0];
  const wt = taskRuns.read(kid).taskRun.worktree;
  assert.match(first.prompt, /独立的 Git worktree/, '第 1 轮就要看到 worktree 说明（旧实现读到的是 prepare 之前的旧快照）');
  assert.match(first.prompt, new RegExp(String(wt.worktreePath).replace(/\\/g, '\\\\')), '提示词里要有真实 worktree 路径');
  assert.match(first.prompt, new RegExp(String(wt.branch).replace(/\//g, '\\/')), '提示词里要有分支名');
  assert.equal(first.workDir, wt.worktreePath, 'workDir 也要是落盘后的值');
});

await test('17. ★ worktreeActive=false 时不放宽 fileClaims（显式 useWorktree 也照旧串行）', async () => {
  const rootId = await makeRoot();
  const kids = [
    await addKid(rootId, { botId: memberA.id, files: ['src/contended.js'], requirement: '改 contended（A）' }),
    await addKid(rootId, { botId: memberB.id, files: ['src/contended.js'], requirement: '改 contended（B）' }),
  ];
  let inflight = 0;
  let max = 0;
  // ★ 不注入 worktreeManager = 关闭隔离：useWorktree 只是标记，两边都在主工作区改同一文件
  const sup = createTaskSupervisor({
    taskRuns,
    maxSteps: 10,
    maxStallRounds: 5,
    execute: async () => ({ ok: true, stop: 'returned' }),
    executeMember: async (args) => {
      inflight += 1;
      max = Math.max(max, inflight);
      await sleep(90);
      write(path.join(repoDir, 'src/contended.js'), `export const who = '${args.taskRun.id}';\n`);
      inflight -= 1;
      return { ok: true, stop: 'returned', appliedCompletion: true };
    },
    maxPerBot: 3,
    worktreeManager: null,
    criticMode: 'off',
    verify: async () => ({ passed: true, reason: '机械通过' }),
    access: { stat: async (ref) => ({ exists: Boolean(ref) }), readText: async () => ({ ok: false }), resolveRef: (r) => r },
    clock: () => Date.now(),
    log: () => {},
    botNameOf: (id) => store.getBot(id)?.name ?? '',
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, kids, (rs) => rs.every((r) => [STATE.completed, STATE.blocked, STATE.cancelled].includes(r.state)));
  sup.dispose();
  for (const run of runs) assert.notEqual(run.state, STATE.blocked, `不应受阻：${run.flags?.blockedReason ?? ''}`);
  assert.equal(max, 1, `关闭 worktree 时同一文件绝不能并发（实测 ${max}）`);
});

await test('18. ★ prepareWorktree 复用保留原 baseHead/createdAt + 半残留恢复 + flags.worktreeRepo', async () => {
  const run = fakeTaskRun('tr_wt_resume');
  const first = await manager.prepareWorktree({ taskRun: run });
  assert.equal(first.ok, true, first.text ?? '');
  const baseHead = first.worktree.baseHead;
  const createdAt = first.worktree.createdAt;
  assert.ok(baseHead && createdAt);

  // 兄弟任务把主仓 HEAD 推进一步
  write(path.join(repoDir, 'sibling.txt'), 'sibling\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', 'sibling advance']);
  const newerHead = git(repoDir, ['rev-parse', 'HEAD']).out.trim();
  assert.notEqual(newerHead, baseHead);

  // 再次 prepare（幂等复用）→ 原 baseHead / createdAt 必须保留
  const stored = { ...run, worktree: first.worktree };
  const again = await manager.prepareWorktree({ taskRun: stored });
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);
  assert.equal(again.worktree.baseHead, baseHead, '复用时不能把 baseHead 换成主仓新 HEAD');
  assert.equal(again.worktree.createdAt, createdAt, '复用时保留最初创建时间');

  // 半残留 1：删掉目录但保留分支 → 应挂回已有分支（不能再 -b）
  const branch = again.worktree.branch;
  const wtPath = again.worktree.worktreePath;
  git(repoDir, ['worktree', 'remove', '--force', wtPath]);
  assert.equal(fs.existsSync(wtPath), false);
  assert.equal(git(repoDir, ['rev-parse', '--verify', `refs/heads/${branch}`]).ok, true, '分支应还在');
  const reattach = await manager.prepareWorktree({ taskRun: { ...stored, worktree: again.worktree } });
  assert.equal(reattach.ok, true, `挂回分支应成功：${reattach.text ?? reattach.code ?? ''}`);
  assert.equal(fs.existsSync(path.join(wtPath, '.git')), true, isWindows ? '目录应重新挂接' : 'worktree 应重新挂接');

  // 半残留 2：目录还在但分支被删 → 补回分支引用（不返回虚假 ok）
  git(repoDir, ['worktree', 'remove', '--force', wtPath]);
  git(repoDir, ['branch', '-D', branch]);
  fs.mkdirSync(wtPath, { recursive: true });
  write(path.join(wtPath, 'half.txt'), 'half\n');
  const restored = await manager.prepareWorktree({ taskRun: { ...stored, worktree: again.worktree } });
  assert.equal(restored.ok, true, `补回分支应成功：${restored.text ?? restored.code ?? ''}`);
  assert.equal(git(repoDir, ['rev-parse', '--verify', `refs/heads/${branch}`]).ok, true, '分支应被补回');

  // 只传 flags.worktreeRepo → 能解析到子仓库
  const subRepo = makeRepo(path.join(repoDir, 'sub-repo'));
  const viaFlags = await manager.prepareWorktree({
    taskRun: { id: 'tr_wt_viaflags', parentTaskId: 'p1', flags: { worktreeRepo: 'sub-repo' }, goal: { requirement: 'x' } },
  });
  assert.equal(viaFlags.ok, true, viaFlags.text ?? '');
  assert.equal(fs.realpathSync.native(viaFlags.worktree.repoDir), fs.realpathSync.native(subRepo), '应解析到 flags.worktreeRepo');
});

await test('19. ★ 只传 workDir 不传 cloneId：主会话不受影响，临时泳道用完即弃', async () => {
  const { executeTurn } = await import(src('runner/turn-executor.js'));
  const bot = store.createBot({ name: '主会话守卫', role: 'main' });
  const dm = store.ensureDm(bot.id);
  const workDir = path.join(workspace, '.orbis-worktrees', 'tr_lane_only');
  fs.mkdirSync(workDir, { recursive: true });
  const mainKey = `${dm.id}:${bot.id}`;
  const mainSession = { id: 'main-session', busy: false, session: { model: { provider: 'cloud', id: 'x' } } };
  const disposed = [];
  let builtKey = null;
  const runner = {
    config: store.config ?? { workspace, dataDir: path.join(fixture, 'data'), runTimeoutMs: 60_000 },
    store,
    bus: { emit: () => {} },
    model: { provider: 'cloud', id: 'x' },
    modelLabel: () => 'cloud/x',
    sessions: new Map([[mainKey, mainSession]]),
    reportScopes: new Map(),
    managedInflight: new Map(),
    dispatching: new Set(),
    aborting: new Set(),
    store_: null,
    ensureSession: async (roomId, botId, opts = {}) => {
      // 与 pi-runner 同样的键规则（这是被验证的部分）
      builtKey = sessionLaneKey({ roomId, botId, cloneId: opts.cloneId, modelOverride: opts.modelOverride });
      const entry = {
        session: {
          model: { provider: 'cloud', id: 'x' },
          subscribe: () => () => {},
          prompt: async () => {},
          dispose: async () => { disposed.push(builtKey); },
        },
        bot: store.getBot(botId),
        laneKey: builtKey,
        managedContext: null,
        unsubscribe: null,
      };
      // 真的登记进池子，`releaseTurnLane` 才有东西可清（与生产一致）
      runner.sessions.set(builtKey, entry);
      return entry;
    },
  };
  runner.flushProviderUpdates = () => {};
  runner.providerUpdates = { withLease: (fn) => fn(null), flush: () => [], has: () => false };
  runner.providerForBot = () => 'cloud';
  runner.groupLimits = () => ({ turnMaxMs: 60_000 });
  runner.registerTurn = () => {};
  runner.unregisterTurn = () => {};
  runner.modelForBot = () => ({ provider: 'cloud', id: 'x' });
  runner.currentTaskContext = () => null;
  runner.candidateDepartmentIds = () => [];
  runner.activateReportScope = (key, c) => { runner.reportScopes.set(key, c); return true; };
  runner.releaseReportScope = (key, c) => { if (runner.reportScopes.get(key) === c) runner.reportScopes.delete(key); };
  runner.modelGroups = { list: () => [], get: () => null };
  runner.resolveModel = () => null;
  // 回合收尾会在 setTimeout 里排空请求队列：假 runner 也要有这个口子，
  // 否则后面还有用例在跑时定时器到点，进程直接崩在 TypeError 上。
  runner.drainRequestQueue = async () => {};

  await executeTurn(runner, dm.id, bot.id, '写一段代码', { workDir, persist: false }).catch(() => null);
  // 主会话必须完好无损（没被替换、没被 dispose）
  assert.equal(runner.sessions.get(mainKey), mainSession, '主会话对象必须原样保留');
  assert.equal(runner.sessions.has(mainKey), true);
  // 临时泳道：用 worktree 任务 id 兜底成 cloneId，结束后被清掉并 dispose
  const laneKey = `${dm.id}:${bot.id}#clone_`;
  const leftover = [...runner.sessions.keys()].filter((k) => k.startsWith(laneKey));
  assert.deepEqual(leftover, [], `临时泳道应已释放，实测 ${JSON.stringify([...runner.sessions.keys()])}`);
  assert.ok(builtKey && builtKey.includes('#clone_'), `应走独立泳道，实际 ${builtKey}`);
  assert.equal(disposed.length, 1, '临时泳道必须 dispose');
});

// ---------------------------------------------------------------------------
// 6. 主仓「此刻能不能安全合入」：只有真会伤到用户的状态才挡，挡了也是可恢复等待
// ---------------------------------------------------------------------------

/** 主仓当前分支名（`git init` 的默认分支随本机配置，不能写死 main/master）。 */
const mainBranchOf = () => git(repoDir, ['symbolic-ref', '--short', 'HEAD']).out.trim();

await test('20. ★ 主仓只有无关的未跟踪文件（草稿 / _inbox 附件副本）：照常合入，那些文件原样不动', async () => {
  const notes = path.join(repoDir, 'notes.txt');
  const inboxFile = path.join(repoDir, '_inbox', 'room1', 'spec.pdf');
  write(notes, '用户草稿\n');
  write(inboxFile, 'pdf bytes\n');

  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/feature3.js' });
  const sup = makeSupervisor({
    executeMember: codeWriter(() => ({ files: { 'src/feature3.js': 'export const f3 = 1;\n' } })),
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kid], (rs) => [STATE.completed, STATE.blocked, STATE.cancelled].includes(rs[0].state));
  sup.dispose();
  assert.equal(runs[0].state, STATE.completed, `无关的未跟踪文件不该挡合入，实际 ${runs[0].state}（${runs[0].flags?.blockedReason ?? ''}）`);
  assert.equal(runs[0].worktree?.status, 'merged');
  assert.deepEqual(runs[0].worktree?.filesChanged, ['src/feature3.js']);
  assert.equal(read(notes), '用户草稿\n', '用户草稿必须原样不动');
  assert.equal(read(inboxFile), 'pdf bytes\n', '附件副本必须原样不动');
  fs.rmSync(notes, { force: true });
  fs.rmSync(path.join(repoDir, '_inbox'), { recursive: true, force: true });
});

await test('21. ★ 未跟踪文件会被这次合入覆盖：不合并、点名是哪个文件、用户文件无损；挪走后自动合入', async () => {
  const userCopy = path.join(repoDir, 'src', 'feature4.js');
  write(userCopy, '// 用户自己的同名草稿\n');

  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/feature4.js' });
  const sup = makeSupervisor({
    executeMember: codeWriter(() => ({ files: { 'src/feature4.js': 'export const f4 = 1;\n' } })),
    worktreeMainRetryMs: 150,
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kid], (rs) => rs[0].worktree?.status === 'preserved_dirty_main');
  const waiting = runs[0];
  assert.equal(waiting.worktree?.waitCode, 'untracked_collision', `实际 ${waiting.worktree?.waitCode}`);
  assert.deepEqual(waiting.worktree?.waitFiles, ['src/feature4.js']);
  assert.equal(waiting.recoverableBlock, 'worktree_main');
  assert.equal(read(userCopy), '// 用户自己的同名草稿\n', '用户的同名文件必须丝毫无损');

  fs.rmSync(userCopy, { force: true });
  const done = await waitFor(sup, [kid], (rs) => rs[0].state === STATE.completed, { timeoutMs: 10_000 });
  sup.dispose();
  assert.equal(done[0].state, STATE.completed, `挪走后应自动合入，实际 ${done[0].state}（${done[0].flags?.blockedReason ?? ''}）`);
  assert.equal(readLf(userCopy), 'export const f4 = 1;\n');
});

await test('22. ★ 主仓停在分离头指针（bisect / rebase 中）：不合入、不删任务分支；回到分支后自动合入到该分支', async () => {
  const mainBranch = mainBranchOf();
  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/feature5.js' });
  let detached = false;
  const sup = makeSupervisor({
    executeMember: async (args) => {
      write(path.join(args.workDir ?? repoDir, 'src/feature5.js'), 'export const f5 = 1;\n');
      // 成员干活期间，用户在主仓开始 bisect：HEAD 变成分离头指针
      if (!detached) {
        git(repoDir, ['checkout', '-q', '--detach', 'HEAD']);
        detached = true;
      }
      return { ok: true, stop: 'returned', appliedCompletion: true, artifacts: [] };
    },
    worktreeMainRetryMs: 150,
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kid], (rs) => rs[0].worktree?.status === 'preserved_dirty_main');
  const waiting = runs[0];
  assert.equal(waiting.worktree?.waitCode, 'detached_head', `实际 ${waiting.worktree?.waitCode}`);
  assert.equal(git(repoDir, ['rev-parse', '--verify', `refs/heads/${waiting.worktree.branch}`]).ok, true,
    '任务分支必须保留（旧实现合进分离头指针后 -d 删掉了它，改动只剩 reflog）');
  assert.equal(git(repoDir, ['symbolic-ref', '-q', 'HEAD']).ok, false, '不能替用户切回分支');

  git(repoDir, ['checkout', '-q', mainBranch]);
  const done = await waitFor(sup, [kid], (rs) => rs[0].state === STATE.completed, { timeoutMs: 10_000 });
  sup.dispose();
  assert.equal(done[0].state, STATE.completed, `回到分支后应自动合入，实际 ${done[0].state}（${done[0].flags?.blockedReason ?? ''}）`);
  const holders = git(repoDir, ['branch', '--contains', done[0].worktree.mergedHead]).out;
  assert.match(holders, new RegExp(`\\b${mainBranch}\\b`), `合入提交必须在用户的分支上：${holders}`);
});

await test('23. ★ 主仓切到了不含这份活起点的分支：不合入（不把无关提交带过去）；切回后自动合入', async () => {
  const mainBranch = mainBranchOf();
  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/feature6.js' });
  let switched = false;
  const sup = makeSupervisor({
    executeMember: async (args) => {
      write(path.join(args.workDir ?? repoDir, 'src/feature6.js'), 'export const f6 = 1;\n');
      // 成员干活期间，用户切到了一条更早的分支（不含这份活的起点）
      if (!switched) {
        git(repoDir, ['checkout', '-q', '-b', 'old-line', 'HEAD~1']);
        switched = true;
      }
      return { ok: true, stop: 'returned', appliedCompletion: true, artifacts: [] };
    },
    worktreeMainRetryMs: 150,
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kid], (rs) => rs[0].worktree?.status === 'preserved_dirty_main');
  assert.equal(runs[0].worktree?.waitCode, 'base_not_in_head', `实际 ${runs[0].worktree?.waitCode}`);
  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'feature6.js')), false, 'old-line 上不能被合进任何东西');

  git(repoDir, ['checkout', '-q', mainBranch]);
  git(repoDir, ['branch', '-q', '-D', 'old-line']);
  const done = await waitFor(sup, [kid], (rs) => rs[0].state === STATE.completed, { timeoutMs: 10_000 });
  sup.dispose();
  assert.equal(done[0].state, STATE.completed, `切回后应自动合入，实际 ${done[0].state}（${done[0].flags?.blockedReason ?? ''}）`);
  assert.equal(readLf(path.join(repoDir, 'src', 'feature6.js')), 'export const f6 = 1;\n');
});

await test('24. ★ 负责人这一轮里派出的活 + 主仓有未提交改动：父任务不交回、不重做；主仓干净后合入并继续', async () => {
  const readme = path.join(repoDir, 'README.md');
  write(readme, read(readme) + '又改了一行\n');
  const rootId = await makeRoot();
  let leadTurns = 0;
  let memberRuns = 0;
  const sup = makeSupervisor({
    // 真实链路：子任务是负责人在**自己这一轮里**派出来的（之后由调度器单独跑）
    execute: async () => {
      leadTurns += 1;
      const live = taskRuns.listAll().taskRuns.filter((r) => r.parentTaskId === rootId && r.state !== STATE.cancelled);
      if (!live.length) await addKid(rootId, { botId: memberB.id, requirement: '写 src/feature7.js（第 ' + leadTurns + ' 次安排）' });
      return { ok: true, stop: 'returned' };
    },
    executeMember: async (args) => {
      memberRuns += 1;
      write(path.join(args.workDir ?? repoDir, 'src/feature7.js'), 'export const f7 = 1;\n');
      return { ok: true, stop: 'returned', appliedCompletion: true, artifacts: [] };
    },
    worktreeMainRetryMs: 150,
  });
  sup.notify(rootId);
  const kidOf = () => taskRuns.listAll().taskRuns.filter((r) => r.parentTaskId === rootId);
  for (let i = 0; i < 200 && !kidOf().some((k) => k.worktree?.status === 'preserved_dirty_main'); i += 1) {
    await Promise.race([sup.idle(), sleep(40)]);
    await sleep(40);
  }
  await sleep(400);
  await sup.idle();
  const whileWaiting = taskRuns.read(rootId).taskRun;
  assert.equal(kidOf().length, 1, `不能交回重派（实测 ${kidOf().length} 份）`);
  assert.equal(whileWaiting.childHandBacks ?? 0, 0, '可恢复等待不能触发交回');
  assert.equal(kidOf()[0].state, STATE.blocked);

  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-q', '-m', 'commit second wip']);
  const kid = kidOf()[0].id;
  const done = await waitFor(sup, [kid], (rs) => rs[0].state === STATE.completed, { timeoutMs: 10_000 });
  sup.dispose();
  assert.equal(done[0].state, STATE.completed, `主仓干净后应自动合入，实际 ${done[0].state}（${done[0].flags?.blockedReason ?? ''}）`);
  assert.equal(memberRuns, 1, `成员只该干一次活，实测 ${memberRuns} 次`);
  assert.equal(readLf(path.join(repoDir, 'src', 'feature7.js')), 'export const f7 = 1;\n');
});

await test('25. ★ 同 HEAD 切到另一条分支（#3 branch_changed）：不合入新分支；切回原分支后自动合入', async () => {
  const mainBranch = mainBranchOf();
  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/feature8.js' });
  let switched = false;
  const sup = makeSupervisor({
    executeMember: async (args) => {
      write(path.join(args.workDir ?? repoDir, 'src/feature8.js'), 'export const f8 = 1;\n');
      if (!switched) {
        git(repoDir, ['checkout', '-q', '-b', 'other-branch']);
        switched = true;
      }
      return { ok: true, stop: 'returned', appliedCompletion: true, artifacts: [] };
    },
    worktreeMainRetryMs: 150,
  });
  sup.notify(rootId);
  const runs = await waitFor(sup, [kid], (rs) => rs[0].worktree?.status === 'preserved_dirty_main');
  assert.equal(runs[0].worktree?.waitCode, 'branch_changed', `实际 ${runs[0].worktree?.waitCode}`);
  assert.equal(runs[0].worktree?.baseBranch, mainBranch);
  assert.equal(runs[0].recoverableBlock, 'worktree_main');
  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'feature8.js')), false, 'other-branch 上绝不能被合进');

  git(repoDir, ['checkout', '-q', mainBranch]);
  git(repoDir, ['branch', '-q', '-D', 'other-branch']);
  const done = await waitFor(sup, [kid], (rs) => rs[0].state === STATE.completed, { timeoutMs: 10_000 });
  sup.dispose();
  assert.equal(done[0].state, STATE.completed, `切回原分支后应自动合入，实际 ${done[0].state}（${done[0].flags?.blockedReason ?? ''}）`);
  assert.equal(done[0].worktree?.status, 'merged');
  const holders = git(repoDir, ['branch', '--contains', done[0].worktree.mergedHead]).out;
  assert.match(holders, new RegExp(`\\b${mainBranch}\\b`), `合入提交必须在原分支 ${mainBranch} 上：${holders}`);
  assert.equal(readLf(path.join(repoDir, 'src', 'feature8.js')), 'export const f8 = 1;\n');
});

await test('26. ★ 启动恢复（#8 pruneOrphanWorktrees）：只清理已取消残留，已完成未合入/冲突/活跃一律保留', async () => {
  const pruneRepo = makeRepo(path.join(workspace, 'prune-repo'));
  const pruneMgr = createWorktreeManager({ workspace: pruneRepo, log: () => {} });
  const rootId = await makeRoot();
  const kidCancelled = await addKid(rootId, { botId: memberA.id, requirement: '取消崩溃残留' });
  const kidCompleted = await addKid(rootId, { botId: memberA.id, requirement: '已完成但未合入' });
  const kidConflict = await addKid(rootId, { botId: memberB.id, requirement: '冲突保留' });
  const kidLive = await addKid(rootId, { botId: memberB.id, requirement: '仍在排队' });

  for (const id of [kidCancelled, kidCompleted, kidConflict, kidLive]) {
    const prep = await pruneMgr.prepareWorktree({ taskRun: taskRuns.read(id).taskRun, taskRuns });
    assert.equal(prep.ok, true, prep.text ?? '');
    write(path.join(prep.worktree.worktreePath, `${id}.txt`), `${id}\n`);
  }
  await taskRuns.mutate(kidCancelled, { mutate: (cur) => ({ ...cur, state: STATE.cancelled }) });
  await taskRuns.mutate(kidCompleted, { mutate: (cur) => ({ ...cur, state: STATE.completed }) });
  await taskRuns.mutate(kidConflict, {
    mutate: (cur) => ({ ...cur, state: STATE.blocked, worktree: { ...cur.worktree, status: 'conflict' } }),
  });

  const sup = makeSupervisor({
    executeMember: async () => ({ ok: true, stop: 'returned' }),
    worktreeManager: pruneMgr,
  });
  const report = await sup.recover();
  await sup.idle();
  sup.dispose();

  const wts = report.worktrees ?? {};
  assert.ok((wts.pruned ?? []).includes(kidCancelled), `应清理已取消残留：${JSON.stringify(wts)}`);
  assert.ok((wts.unmerged ?? []).includes(kidCompleted), `已完成未合入只报不删：${JSON.stringify(wts)}`);
  assert.ok((wts.kept ?? []).includes(kidLive), `活跃任务必须保留：${JSON.stringify(wts)}`);

  const rCancelled = taskRuns.read(kidCancelled).taskRun;
  assert.equal(rCancelled.worktree?.status, 'cleaned');
  assert.equal(fs.existsSync(rCancelled.worktree.worktreePath), false, '已取消残留目录应删除');
  assert.equal(git(pruneRepo, ['rev-parse', '--verify', `refs/heads/${rCancelled.worktree.branch}`]).ok, false, '已取消残留分支应删除');

  const rCompleted = taskRuns.read(kidCompleted).taskRun;
  assert.equal(rCompleted.worktree?.status, 'active');
  assert.equal(fs.existsSync(rCompleted.worktree.worktreePath), true, '已完成未合入的 worktree 绝不误删');
  assert.equal(git(pruneRepo, ['rev-parse', '--verify', `refs/heads/${rCompleted.worktree.branch}`]).ok, true);

  const rConflict = taskRuns.read(kidConflict).taskRun;
  assert.equal(fs.existsSync(rConflict.worktree.worktreePath), true, '冲突分支 worktree 必须保留');
  assert.equal(git(pruneRepo, ['rev-parse', '--verify', `refs/heads/${rConflict.worktree.branch}`]).ok, true);

  const rLive = taskRuns.read(kidLive).taskRun;
  assert.equal(fs.existsSync(rLive.worktree.worktreePath), true, '活跃任务 worktree 必须保留');
  assert.equal(git(pruneRepo, ['rev-parse', '--verify', `refs/heads/${rLive.worktree.branch}`]).ok, true);
});

await test('27. ★ 异步 git（#9）：慢 pre-commit hook 期间事件循环不阻塞 + 源码零 spawnSync', async () => {
  const worktreeSrc = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'tasks', 'task-worktree.js'), 'utf8');
  assert.equal(/\bspawnSync\s*\(/.test(worktreeSrc) || /import\b[^;]*\bspawnSync\b/.test(worktreeSrc), false, 'task-worktree.js 不得调用 spawnSync 阻塞事件循环');

  const hookRepo = makeRepo(path.join(workspace, 'hook-repo'));
  const hooksDir = path.join(hookRepo, '.git', 'hooks');
  git(hookRepo, ['config', 'core.hooksPath', hooksDir.replace(/\\/g, '/')]);
  const hookPath = path.join(hooksDir, 'pre-commit');
  write(hookPath, '#!/bin/sh\nsleep 1\n');
  fs.chmodSync(hookPath, 0o755);

  const hookMgr = createWorktreeManager({ workspace: hookRepo, log: () => {} });
  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '慢 hook 异步合入' });
  const prep = await hookMgr.prepareWorktree({ taskRun: taskRuns.read(kid).taskRun, taskRuns });
  assert.equal(prep.ok, true, prep.text ?? '');
  write(path.join(prep.worktree.worktreePath, 'src', 'async-check.js'), 'export const asyncGit = true;\n');

  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 25);
  let merged;
  try {
    merged = await hookMgr.mergeWorktree({ taskRun: taskRuns.read(kid).taskRun, taskRuns, shortTitle: 'async' });
  } finally {
    clearInterval(timer);
  }
  assert.equal(merged.ok, true, merged.text ?? merged.code ?? '');
  assert.equal(merged.status, 'merged');
  assert.equal(readLf(path.join(hookRepo, 'src', 'async-check.js')), 'export const asyncGit = true;\n');
  assert.ok(ticks >= 20, `1 秒 pre-commit hook 期间事件循环必须保持运转（实测 timer ticks=${ticks}）`);
});

await test('28. ★ gitEnv 动态生效 + 超时强杀兜底不锁死仓库队列', async () => {
  const timeoutRepo = makeRepo(path.join(workspace, 'timeout-repo'));
  const hooksDir = path.join(timeoutRepo, '.git', 'hooks');
  git(timeoutRepo, ['config', 'core.hooksPath', hooksDir.replace(/\\/g, '/')]);
  const hookPath = path.join(hooksDir, 'pre-commit');
  const probeFile = path.join(timeoutRepo, '.git', 'env-probe.txt');
  write(
    hookPath,
    '#!/bin/sh\n'
      + 'if [ -n "$ORBIS_WT_ENV_PROBE" ] && [ -n "$ORBIS_WT_ENV_PROBE_FILE" ]; then\n'
      + '  printf "%s" "$ORBIS_WT_ENV_PROBE" > "$ORBIS_WT_ENV_PROBE_FILE"\n'
      + 'fi\n'
      + 'trap "" TERM\n'
      + 'sleep 8\n',
  );
  fs.chmodSync(hookPath, 0o755);

  const timeoutMgr = createWorktreeManager({
    // ★ 1200ms（不是 250ms）：Windows CI 负载高时单次 git status/add 就可能几百毫秒；
    //   稳定的超时点应该是 hook 里的 sleep 8，而不是某个 git命令偶尔慢一点。
    workspace: timeoutRepo, gitTimeoutMs: 1200, killGraceMs: 200, log: () => {},
  });
  const rootId = await makeRoot();
  const kid = await addKid(rootId, { botId: memberA.id, requirement: '超时兜底不锁死' });
  const prep = await timeoutMgr.prepareWorktree({ taskRun: taskRuns.read(kid).taskRun, taskRuns });
  assert.equal(prep.ok, true, prep.text ?? '');
  write(path.join(prep.worktree.worktreePath, 'src', 'timeout-recover.js'), 'export const recovered = true;\n');

  const t0 = Date.now();
  process.env.ORBIS_WT_ENV_PROBE = 'live-env-ok';
  process.env.ORBIS_WT_ENV_PROBE_FILE = probeFile;
  let timedOutMerge;
  try {
    timedOutMerge = await timeoutMgr.mergeWorktree({
      taskRun: taskRuns.read(kid).taskRun, taskRuns, shortTitle: 'timeout',
    });
  } finally {
    delete process.env.ORBIS_WT_ENV_PROBE;
    delete process.env.ORBIS_WT_ENV_PROBE_FILE;
  }
  const elapsed = Date.now() - t0;
  assert.equal(timedOutMerge.ok, false, '超时不能报告成功');
  assert.equal(timedOutMerge.code, 'commit_failed');
  assert.match(String(timedOutMerge.text ?? ''), /超时/);
  assert.ok(elapsed < 6000, `超时 + 宽限强杀应在数秒内返回（实测 ${elapsed}ms）`);
  assert.equal(read(probeFile), 'live-env-ok', '模块加载后新增的 process.env 必须对后续 git 调用生效');

  // 去掉阻塞 hook 后，同一仓库队列与锁必须依然可用，立刻重试能成功合入
  fs.rmSync(hookPath, { force: true });
  // ★ 重试要用**正常超时**的管理器：250ms 的预算只是用来逼出第一次的超时路径，
  //   而一台忙的机器上一次合法的 `git merge --no-ff`（尤其在被强杀过、要修索引
  //   之后）本身就可能超过 250ms。拿它衡量「队列/锁是否死住」会误报。
  //   `repoQueues`（serialized）与 repo-lock 都是按 commonDir 的**进程级**状态，
  //   换一个管理器实例照样共用同一套队列与写锁，守的不变量不变。
  const retryMgr = createWorktreeManager({ workspace: timeoutRepo, gitTimeoutMs: 30_000, log: () => {} });
  const retried = await retryMgr.mergeWorktree({
    taskRun: taskRuns.read(kid).taskRun, taskRuns, shortTitle: 'recover',
  });
  assert.equal(retried.ok, true, `仓库队列与写锁不能锁死：${retried.text ?? retried.code ?? ''}`);
  assert.equal(retried.status, 'merged');
  assert.equal(readLf(path.join(timeoutRepo, 'src', 'timeout-recover.js')), 'export const recovered = true;\n');
});

/** 服务端以「关着」重新启动，装配走真的那一份。 */
function restartOff() {
  process.env.ORBIS_TASK_WORKTREE = 'off';
  try {
    return createTaskRuntime({
      taskRuns, runner: { store, isBusy: () => false, runRound: async () => ({}) },
      routeOf: () => ({ roomId: room.id, botId: chief.id, kind: 'group' }),
      verify: async () => ({ passed: true, reason: '机械验收通过' }), emit: () => {},
    }).supervisor;
  } finally { delete process.env.ORBIS_TASK_WORKTREE; }
}

await test('29. 独立工作树中途被关掉：不当成交付完成，说清改动在哪里；再打开后能接着合入，收回的也不删', async () => {
  const later = (run) => path.join(run.worktree.worktreePath, 'src', 'half-way.js');
  const merged = path.join(repoDir, 'src', 'half-way.js');
  const kids = [];
  for (const autonomous of [false, true]) {
    const rootId = await makeRoot({ autonomous });
    const kid = await addKid(rootId, { botId: memberA.id, requirement: '写 src/half-way.js' });
    kids.push(kid);
    // 成员已经在自己那棵树里写完，验收到一半服务端换成了关着的
    const { taskRun: run } = taskRuns.read(kid);
    assert.equal((await manager.prepareWorktree({ taskRun: run, taskRuns })).ok, true);
    write(later(taskRuns.read(kid).taskRun), 'export const h = 1;\n');
    await taskRuns.mutate(kid, { mutate: (cur) => ({ ...cur, state: STATE.verifying, flags: { ...cur.flags, verifyingAt: Date.now() } }) });
    const off = restartOff();
    off.notify(kid);
    const [stuck] = await waitFor(off, [kid], ([now]) => now.worktree.status === 'preserved_off'
      && now.state === (autonomous ? STATE.cancelled : STATE.blocked));
    off.dispose();
    assert.equal(stuck.state, autonomous ? STATE.cancelled : STATE.blocked, '自主任务会收回，交给负责人重新安排');
    const told = autonomous ? taskRuns.read(rootId).taskRun.childFailures[0].reason : stuck.flags.blockedReason;
    assert.ok(told.slice(0, 80).includes('.orbis-worktrees/' + path.basename(stuck.worktree.worktreePath)), told);
    assert.equal(fs.existsSync(merged), false);
  }
  await manager.pruneOrphanWorktrees({ taskRuns });
  assert.equal(readLf(later(taskRuns.read(kids[1]).taskRun)), 'export const h = 1;\n', '重新打开时的残留清理不删它');

  const on = makeSupervisor({ executeMember: async () => { throw Error('不用重做'); } });
  await on.onControl(kids[0], { type: 'unblock', reason: '用户打开了' });
  const [done] = await waitFor(on, [kids[0]], ([run]) => run.state === STATE.completed);
  on.dispose();
  assert.equal(done.worktree.status, 'merged', done.flags?.blockedReason);
  assert.equal(readLf(merged), 'export const h = 1;\n');
});

await test('15. 行预算：pi-runner ≤ 850、turn-executor ≤ 1350', () => {
  const count = (rel) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', rel), 'utf8').split(/\r?\n/).length;
  assert.ok(count('pi-runner.js') <= 850, `pi-runner.js ${count('pi-runner.js')} > 850`);
  assert.ok(count('runner/turn-executor.js') <= 1350, `turn-executor.js ${count('runner/turn-executor.js')} > 1350`);
});

// ---------------------------------------------------------------------------

await test('16. ★ buildCommonTools 绑 workDir：读文件/发文件/开后台全落在 worktree 里（Finding #4）', async () => {
  const { buildCommonTools } = await import(src('tools.js'));
  const { config } = await import(src('config.js'));
  const { shells } = await import(src('shells.js'));

  const workDir = path.join(workspace, '.orbis-worktrees', 'tr_tools');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'report.txt'), 'I AM THE WORKTREE COPY');
  // 主工作区里放同名文件与另一个文件：工具若绑错目录，就会读到它们
  fs.writeFileSync(path.join(workspace, 'report.txt'), 'I AM THE MAIN WORKSPACE COPY');
  path.join(workspace, 'only-main');
  fs.mkdirSync(path.join(workspace, 'only-main'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'only-main', 'secret.txt'), 'MAIN ONLY');

  const wtBot = store.createBot({ name: 'worktree 工具成员', persona: '测试' });
  const room = store.ensureDm(wtBot.id);
  const botId = wtBot.id;
  const sent = [];
  const runner = {
    bus: { emit() {}, on() {}, off() {} },
    store,
    sendImage: ({ filePath }) => {
      sent.push(filePath);
      return { meta: { id: 'att_1', name: path.basename(filePath), kind: 'file', size: 4 } };
    },
    currentTaskContext: () => null,
    escalate: async () => {},
  };
  const tools = buildCommonTools({
    runner, roomId: room.id, botId, isMain: false, store, config, bus: runner.bus, workDir,
  });
  const byName = (n) => tools.find((t) => t.name === n);

  // ① extract_file：相对路径必须在 worktree 里解析（同名文件读到的应该是 worktree 那版）
  const read = await byName('extract_file').execute('c1', { path: 'report.txt' });
  assert.equal(read.isError, undefined, read.content?.[0]?.text);
  assert.match(read.content[0].text, /I AM THE WORKTREE COPY/);
  assert.ok(!read.content[0].text.includes('MAIN WORKSPACE'), '绝不能读到主工作区那份');

  // ② 只存在于主工作区的文件：在 worktree 视角下必须「不存在 / 不能读」
  const denied = await byName('extract_file').execute('c2', { path: 'only-main/secret.txt' });
  assert.equal(denied.isError, true, '主工作区的文件不该从 worktree 里读到');
  assert.ok(!String(denied.content?.[0]?.text ?? '').includes('MAIN ONLY'));

  // ③ send_image：交给发送层的绝对路径也必须是 worktree 里的那个
  fs.writeFileSync(path.join(workDir, 'chart.png'), 'PNG');
  const sentRes = await byName('send_image').execute('c3', { path: 'chart.png' });
  assert.equal(sentRes.isError, undefined, sentRes.content?.[0]?.text);
  assert.equal(sent.length, 1);
  assert.equal(path.resolve(sent[0]), path.resolve(path.join(workDir, 'chart.png')), '发出去的必须是 worktree 里的文件');

  // ④ run_background：省略 cwd 时，后台进程的工作目录就是 worktree
  const bg = await byName('run_background').execute('c4', { command: 'echo hi' });
  assert.equal(bg.isError, undefined, bg.content?.[0]?.text);
  const shellId = bg.details?.shellId;
  assert.ok(shellId, '应当拿到 shellId');
  const entry = shells.shells.get(shellId);
  assert.ok(entry, '后台进程应当登记在案');
  assert.equal(path.resolve(entry.cwd), path.resolve(workDir), '省略 cwd 时必须落在 worktree');
  try { shells.kill?.(shellId, { force: true }); } catch { /* 已结束 */ }
});

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\nlong-task-worktree：${passed}/${results.length} 通过`);
// 清理临时仓库（Windows 上句柄可能还没放，失败就留给系统）
try {
  fs.rmSync(fixture, { recursive: true, force: true });
} catch { /* 留给系统清理 */ }
if (failed) {
  for (const r of results.filter((x) => !x.ok)) console.log(`  · ${r.name}\n    ${r.err}`);
  process.exit(1);
}
process.exit(0);
