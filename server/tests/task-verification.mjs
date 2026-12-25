/**
 * 任务产出验收门禁测试（W4b 第 8 步）。
 *   node tests/task-verification.mjs
 *
 * ## 为什么这块必须单独测
 *
 * `tasks/task-verification.js`（795 行）此前零直接单测，它守住两条上线底线：
 *   1. `expert` 专业验收必须有同任务/同版本/同条件的负责人审核记录；普通完成文本不能蒙混过关（输出 `needs_review`）；
 *   2. 缺失或不可读文件必须阻断/不通过（`blocked` 或 `failed`），绝不把“文件不存在”当成合法交付内容。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-w4b-verify-'));
Object.assign(process.env, {
  ORBIS_HOME: fixture,
  ORBIS_WORKSPACE: path.join(fixture, 'workspace'),
  PI_CODING_AGENT_DIR: path.join(fixture, 'agent'),
  ORBIS_PROBE: '0',
  ORBIS_LESSON_REFLECT: '0',
  ORBIS_TASK_INTAKE: '0',
});
for (const d of [process.env.ORBIS_HOME, process.env.ORBIS_WORKSPACE, process.env.PI_CODING_AGENT_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}
globalThis.fetch = () => { throw new Error('测试期间不允许联网'); };

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  VERDICT,
  verifyTaskRun,
  checkMechanical,
  canMarkCompleted,
  revalidateEvidenceForRevision,
} = await import(src('tasks/task-verification.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

function makeRun({ id = 'tr_v1', revision = 1, verification = [], attempts = [], expertReviews = [], delivery = null } = {}) {
  return {
    id,
    revision,
    goal: { requirement: '交付测试报告', verification },
    attempts,
    expertReviews,
    delivery,
  };
}

function makeAttempt({ attemptId = 'att_1', taskRunId = 'tr_v1', revision = 1, state = 'settled', artifacts = [], phase = null } = {}) {
  return {
    attemptId,
    taskRunId,
    revision,
    botId: 'b_lead',
    state,
    result: {
      status: 'returned',
      artifacts,
      ...(phase ? { completionSelection: phase.selection, phaseKind: phase.kind } : {}),
    },
  };
}

function makeFsAccess(files = {}) {
  return {
    async stat(ref) {
      return Object.prototype.hasOwnProperty.call(files, ref)
        ? { exists: true, size: String(files[ref]).length }
        : { exists: false };
    },
    async readText(ref) {
      if (!Object.prototype.hasOwnProperty.call(files, ref)) {
        const err = new Error(`文件不存在：${ref}`);
        err.code = 'B07_FILE_MISSING';
        throw err;
      }
      return { text: String(files[ref]) };
    },
  };
}

// ---------------------------------------------------------------------------
// 1. expert 专业验收：没有判断记录 → needs_review，普通文本无效
// ---------------------------------------------------------------------------

await test('1. ★ expert 条件没有负责人审核记录 → needs_review（普通交付文本无效）', async () => {
  const run = makeRun({
    verification: [{ id: 'c_exp', kind: 'expert', description: '负责人确认结论质量', required: true }],
    attempts: [makeAttempt({ artifacts: ['report.md'] })],
    delivery: { summary: '模型自称已经全部审核通过！' },
  });
  const res = await verifyTaskRun(run, { access: makeFsAccess({ 'report.md': 'ok' }) });
  assert.equal(res.passed, false);
  assert.equal(res.verdicts[0].verdict, VERDICT.needsReview);
  assert.equal(res.needsReview.length, 1);
  assert.equal(canMarkCompleted(res).ok, false);
});

await test('2. expert 条件有同任务/同版本/同条件 passed 记录才能通过', async () => {
  const cond = { id: 'c_exp', kind: 'expert', description: '负责人专业验收', required: true };
  const wrongRev = makeRun({
    revision: 2,
    verification: [cond],
    expertReviews: [{ taskRunId: 'tr_v1', revision: 1, conditionId: 'c_exp', verdict: 'passed', note: '旧版通过' }],
  });
  assert.equal((await verifyTaskRun(wrongRev, { access: makeFsAccess() })).verdicts[0].verdict, VERDICT.needsReview);

  const failedRev = makeRun({
    revision: 2,
    verification: [cond],
    expertReviews: [{ taskRunId: 'tr_v1', revision: 2, conditionId: 'c_exp', verdict: 'failed', note: '数据口径不对' }],
  });
  const failedRes = await verifyTaskRun(failedRev, { access: makeFsAccess() });
  assert.equal(failedRes.passed, false);
  assert.equal(failedRes.verdicts[0].verdict, VERDICT.failed);
  assert.equal(failedRes.unmet.length, 1);

  const okRev = makeRun({
    revision: 2,
    verification: [cond],
    expertReviews: [{ taskRunId: 'tr_v1', revision: 2, conditionId: 'c_exp', verdict: 'passed', note: '口径已修正' }],
  });
  const okRes = await verifyTaskRun(okRev, { access: makeFsAccess() });
  assert.equal(okRes.passed, true);
  assert.equal(canMarkCompleted(okRes).ok, true);
});

// ---------------------------------------------------------------------------
// 2. 缺失文件与不可信证据声明：绝不放行
// ---------------------------------------------------------------------------

await test('3. ★ kind=format 缺失文件 → blocked（不把「文件不存在」当正文）', async () => {
  const run = makeRun({
    verification: [
      { id: 'c_fmt', kind: 'format', description: 'JSON 结构报告', spec: { format: 'json', requiredFields: ['summary'] }, required: true },
    ],
    attempts: [makeAttempt({ artifacts: ['missing-report.json'] })],
  });
  const res = await verifyTaskRun(run, { access: makeFsAccess({}) });
  assert.equal(res.passed, false);
  assert.equal(res.verdicts[0].verdict, VERDICT.blocked);
  assert.equal(res.blocked.length, 1);
  assert.equal(canMarkCompleted(res).ok, false);
});

await test('4. kind=artifact 与 count 缺失产物文件或账本为空 → failed（unmet）', async () => {
  const run = makeRun({
    verification: [
      { id: 'c_art', kind: 'artifact', description: '输出报告文件', spec: { count: 1 }, required: true },
    ],
    attempts: [makeAttempt({ artifacts: ['nonexistent.md'] })],
  });
  const res = await verifyTaskRun(run, { access: makeFsAccess({}) });
  assert.equal(res.passed, false);
  assert.equal(res.verdicts[0].verdict, VERDICT.failed);
  assert.equal(res.unmet.length, 1);
});

await test('5. kind=format 同时校验 format(json) + requiredFields + mustContain，通过与否严格区分', async () => {
  const cond = {
    id: 'c_json',
    kind: 'format',
    description: '有效汇总 JSON',
    spec: { format: 'json', requiredFields: ['total', 'status'], mustContain: ['ok'] },
    required: true,
  };
  const goodRun = makeRun({
    verification: [cond],
    attempts: [makeAttempt({ artifacts: ['out.json'] })],
  });
  const passRes = await verifyTaskRun(goodRun, {
    access: makeFsAccess({ 'out.json': JSON.stringify({ total: 5, status: 'ok' }) }),
  });
  assert.equal(passRes.passed, true);

  const missingFieldRes = await verifyTaskRun(goodRun, {
    access: makeFsAccess({ 'out.json': JSON.stringify({ total: 5 }) }),
  });
  assert.equal(missingFieldRes.passed, false);
  assert.equal(missingFieldRes.verdicts[0].verdict, VERDICT.failed);
});

await test('6. ★ 完成申请引用不在可信账本池中的文件 → 返还具体缺项，不把条件全部判 blocked', async () => {
  const run = makeRun({
    verification: [{ id: 'c_art', kind: 'artifact', description: '有产物', required: true }],
    attempts: [
      makeAttempt({
        attemptId: 'att_done',
        artifacts: ['real.md'],
        phase: {
          kind: 'apply_completion',
          selection: ['fake-unregistered.md'],
        },
      }),
    ],
  });
  const res = await verifyTaskRun(run, { access: makeFsAccess({ 'real.md': 'hi', 'fake-unregistered.md': 'fake' }) });
  assert.equal(res.passed, false);
  assert.equal(res.blocked.length, 0);
  assert.match(res.unmet[0], /fake-unregistered\.md.*没有登记.*100 MB/);
  assert.ok(res.claimErrors?.length >= 1);
});

await test('7. 显式指定无效或未结算 attemptId → 全部条件（含 expert）判 blocked', async () => {
  const run = makeRun({
    verification: [{ id: 'c_exp', kind: 'expert', description: '审阅', required: true }],
    attempts: [makeAttempt({ attemptId: 'att_open', state: 'registered', artifacts: [] })],
    expertReviews: [{ taskRunId: 'tr_v1', revision: 1, conditionId: 'c_exp', attemptId: 'att_open', verdict: 'passed' }],
  });
  const res = await verifyTaskRun(run, { access: makeFsAccess(), attemptId: 'att_open' });
  assert.equal(res.passed, false);
  assert.equal(res.explicitAttemptInvalid, true);
  assert.equal(res.verdicts[0].verdict, VERDICT.blocked);
});

await test('8. 条件写得不够机器去查：不放行、也不算没过，交给复核；只认对着这次产出做的复核', async () => {
  const loose = [
    { kind: 'format' }, { kind: 'format', spec: {} }, { kind: 'format', spec: { format: 'xml' } },
    { kind: 'artifact', spec: { count: 0 } }, { kind: 'count', spec: { count: '三份' } }, { kind: 'receipt', spec: { count: 1.5 } },
  ];
  const ctx = { allowedRefs: ['a.txt'], access: makeFsAccess({ 'a.txt': 'x' }), ledger: { attempts: [{ attemptId: 'at_2' }] } };
  const review = (attemptId, more = {}) => ({ conditionId: 'c1', source: 'critic_review', verdict: 'passed', reason: '核对过', attemptId, ...more });
  for (const one of loose) {
    const condition = { id: 'c1', description: '写明口径', ...one };
    const name = JSON.stringify(one);
    assert.equal((await checkMechanical(condition, ctx)).verdict, VERDICT.needsReview, name);
    assert.equal((await checkMechanical(condition, { ...ctx, expertReviews: [review('at_1')] })).verdict, VERDICT.needsReview, '上一次产出的复核不算：' + name);
    assert.equal((await checkMechanical(condition, { ...ctx, expertReviews: [review('at_2')] })).verdict, VERDICT.passed, name);
  }
  // 写清了查什么，照旧由机器查
  const strict = await checkMechanical({ id: 'c1', kind: 'format', spec: { mustContain: ['没有的字'] } }, { ...ctx, expertReviews: [review('at_2')] });
  assert.equal(strict.verdict, VERDICT.failed);
});

await test('9. revalidateEvidenceForRevision 将旧版本证据标记为 pending / staleForRevision', () => {
  const run = {
    ...makeRun({ revision: 2 }),
    progress: {
      evidence: [
        { ref: 'old.md', revision: 1, verdict: 'passed', verifiedAt: 1000 },
        { ref: 'cur.md', revision: 2, verdict: 'passed', verifiedAt: 2000 },
      ],
    },
  };
  const out = revalidateEvidenceForRevision(run);
  assert.equal(out.ok, true);
  assert.equal(out.staleCount, 1);
  assert.equal(out.evidence[0].verdict, 'pending');
  assert.equal(out.evidence[0].staleForRevision, true);
  assert.equal(out.evidence[1].verdict, 'passed');
});

await test('10. 未登记文件与有效文件混合时保留有效项，不让旧产物兜底放行', async () => {
  const selection = ['报告完成', 'real.md', 'missing.md'];
  const run = makeRun({
    verification: [{ id: 'art', kind: 'artifact', description: '有产物' }],
    attempts: [makeAttempt({ artifacts: ['real.md'], phase: { kind: 'apply_completion', selection } })],
  });
  const res = await verifyTaskRun(run, { access: makeFsAccess({ 'real.md': 'ok' }) });
  assert.equal(res.passed, false);
  assert.equal(res.verdicts[0].verdict, VERDICT.passed);
  assert.equal(res.blocked.length, 0);
  assert.deepEqual(res.evidenceSources.map(e => e.ref), ['real.md']);
  assert.equal(res.unmet.length, 1);
  assert.match(res.unmet[0], /missing\.md/);
  assert.deepEqual(run.attempts[0].result.completionSelection, selection);
});

await test('11. 缺检查入口时 test / receipt 经评审复核，跨尝试、跨任务的复核不能放行', async () => {
  const verification = [
    { id: 't1', kind: 'test', description: '有测试输出' },
    { id: 'r1', kind: 'receipt', description: '有回执', spec: { count: 2 } },
  ];
  const run = makeRun({ verification, attempts: [makeAttempt()] });
  const review = { taskRunId: run.id, revision: run.revision, source: 'critic_review',
    attemptId: 'att_1', verdict: 'passed', note: '已核对原始输出' };
  run.expertReviews = [
    { ...review, conditionId: 't1', attemptId: 'old' },
    { ...review, conditionId: 'r1', taskRunId: 'other' },
  ];
  const check = () => verifyTaskRun(run, { access: makeFsAccess() });
  const pending = await check();
  assert.equal(pending.passed, false);
  assert.deepEqual(pending.needsReview.map(v => v.id), ['t1', 'r1']);
  assert.deepEqual(pending.blocked, []);
  run.expertReviews.push({ ...review, conditionId: 't1', verdict: 'failed', note: '请补测试输出' });
  assert.match((await check()).unmet[0], /请补测试输出/);
  run.expertReviews.push(...verification.map(c => ({ ...review, conditionId: c.id })));
  const passed = await check();
  assert.equal(passed.passed, true);
  assert.deepEqual(passed.verdicts.map(x => x.source), ['critic_review', 'critic_review']);
});

await test('11a. test / receipt 降级只接受本次已结算执行的独立复核，原 expert 保留版本内判断', async () => {
  const { registerAttempt, settleAttempt } = await import(src('tasks/attempt-ledger.js'));
  const verification = ['test', 'receipt', 'expert'].map(kind => ({ id: kind, kind, description: '核对交付' }));
  const run = makeRun({ verification });
  const review = { taskRunId: run.id, revision: run.revision, source: 'critic_review', verdict: 'passed', note: '已核对' };
  const old = { taskRunId: run.id, revision: run.revision, attemptId: 'prev', botId: 'worker', startedAt: 1 };
  const current = { ...old, attemptId: 'next', startedAt: 3 };
  const check = async (extra, expected, attemptId = null) => {
    run.expertReviews = verification.map(({ id }) => id === 'expert'
      ? { ...review, source: 'lead_review', conditionId: id, attemptId: old.attemptId }
      : { ...review, conditionId: id, ...extra });
    const result = await verifyTaskRun(run, { access: makeFsAccess(), attemptId });
    assert.deepEqual(result.needsReview.map(item => item.id), expected, JSON.stringify(extra));
    assert.equal(result.passed, !expected.length);
  };
  const settle = (entry) => {
    const pending = registerAttempt(run.attempts, entry);
    assert.equal(pending.ok, true);
    const done = settleAttempt(pending.attempts, { ...entry, stop: 'returned', phase: { kind: 'apply_completion' } },
      { at: entry.startedAt + 1 });
    assert.equal(done.ok, true);
    run.attempts = done.attempts;
  };
  const missing = ['test', 'receipt'];
  await check({ attemptId: old.attemptId }, missing);
  settle(old);
  await check({ attemptId: old.attemptId }, []);
  settle(current);
  await check({}, missing);
  await check({ attemptId: old.attemptId }, missing);
  await check({ attemptId: current.attemptId, source: 'lead_review' }, missing);
  await check({ attemptId: current.attemptId, revision: 2 }, missing);
  await check({ attemptId: current.attemptId, taskRunId: 'foreign' }, missing);
  await check({ attemptId: current.attemptId }, []);
  await check({ attemptId: old.attemptId }, [], old.attemptId);
});

await test('12. 真实入口失败不降级，评审记录不能代替机械检查', async () => {
  const verification = [
    { id: 't1', kind: 'test', description: '运行测试', spec: { id: 'unit' } },
    { id: 'r1', kind: 'receipt', description: '校验回执' },
  ];
  const expertReviews = verification.map(c => ({ taskRunId: 'tr_v1', revision: 1, conditionId: c.id, verdict: 'passed' }));
  const run = makeRun({ verification, attempts: [makeAttempt()], expertReviews });
  const throwing = () => { throw new Error('失败'); };
  const errors = await verifyTaskRun(run, { access: { runTest: throwing, listReceipts: throwing } });
  assert.equal(errors.blocked.length, 2);
  const bad = await verifyTaskRun(run, { access: {
    runTest: () => ({ passed: false }),
    listReceipts: () => ({ receipts: [{ id: 'rx', source: 'runtime', status: 'confirmed', taskRunId: 'other', revision: 1, attemptId: 'att_1' }] }),
  } });
  assert.equal(bad.passed, false);
  assert.equal(bad.verdicts[0].verdict, VERDICT.failed);
  assert.notEqual(bad.verdicts[1].verdict, VERDICT.passed);
  assert.equal(bad.needsReview.length, 0);
  const good = await verifyTaskRun(makeRun({ verification, attempts: [makeAttempt()] }), { access: {
    runTest: spec => ({ passed: spec.id === 'unit' }),
    listReceipts: () => ({ receipts: [{ id: 'rx', source: 'runtime', status: 'confirmed', taskRunId: run.id, revision: 1, attemptId: 'att_1' }] }),
  } });
  assert.equal(good.passed, true);
});

await test('13. 完成选择字段损坏不退回默认选择', async () => {
  const run = makeRun({
    verification: [{ id: 'a', kind: 'artifact', description: '有文件' }],
    attempts: [makeAttempt({ artifacts: ['real.md'], phase: { kind: 'apply_completion', selection: { refs: ['real.md'] } } })],
  });
  const res = await verifyTaskRun(run, { access: makeFsAccess({ 'real.md': 'ok' }) });
  assert.equal(res.passed, false);
  assert.equal(res.blocked.length, 1);
  assert.equal(res.evidenceSources.length, 0);
});

await test('14. 真实附件只在当前任务查重名，评审用工作目录中内容一致的文件，否则只用存档', async () => {
  const { saveBuffer } = await import(src('attachments.js'));
  const { createTaskAccess } = await import(src('bootstrap/task-host.js'));
  const workspace = process.env.ORBIS_WORKSPACE;
  const access = createTaskAccess({ workspace });
  const relPath = 'out/report.md';
  const opts = { name: 'report.md', relPath };
  const ref = saveBuffer(Buffer.from('this task'), opts).id;
  saveBuffer(Buffer.from('another task'), opts);
  const run = makeRun({
    verification: [{ id: 'a', kind: 'artifact', description: '有文件' }],
    attempts: [makeAttempt({ artifacts: [ref], phase: { kind: 'apply_completion', selection: ['report.md'] } })],
  });
  const res = await verifyTaskRun(run, { access });
  assert.equal(res.passed, true);
  assert.deepEqual(res.evidenceSources.map(e => e.ref), [ref]);
  const file = path.join(workspace, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { path: archive, sha256 } = access.describe(ref);
  assert.ok(path.isAbsolute(archive) && sha256);
  const reviewPath = (workDir) => access.describe(ref, { review: true, workDir }).reviewPath;
  assert.equal(reviewPath(), archive);
  fs.writeFileSync(file, 'this task');
  assert.equal(reviewPath(), relPath);
  fs.writeFileSync(file, 'different');
  assert.equal(reviewPath(), archive);
  const worktree = path.join(workspace, 'tree');
  fs.mkdirSync(path.join(worktree, 'out'), { recursive: true });
  fs.writeFileSync(path.join(worktree, relPath), 'this task');
  assert.equal(reviewPath(worktree), relPath);
  assert.equal(fs.readFileSync(archive, 'utf8'), 'this task');
  const alternate = path.join(fixture, 'outside');
  fs.mkdirSync(alternate);
  fs.writeFileSync(path.join(alternate, 'report.md'), 'this task');
  fs.renameSync(path.dirname(file), path.join(workspace, 'original'));
  fs.symlinkSync(alternate, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(reviewPath(), archive, '即使内容相同也不能把越界链接交给评审员打开');
});

await test('独立 SDK 数据根中的点名文件可经新宿主重读，同名文件不写到默认目录', async () => {
  const { createTaskAccess } = await import(src('bootstrap/task-host.js'));
  const { claimedArchive, sha256File, metaFor } = await import(src('attachments.js'));
  const dataDir = path.join(fixture, 'sdk-root');
  const workspace = process.env.ORBIS_WORKSPACE;
  const original = path.join(workspace, 'sdk-output.txt');
  fs.writeFileSync(original, 'isolated file');
  const access = createTaskAccess({ dataDir, workspace });
  const { id } = claimedArchive(dataDir).saveClaimedFile(original, {
    relPath: 'sdk-output.txt', size: fs.statSync(original).size, sha256: sha256File(original),
  });
  assert.equal(metaFor(id), null);
  assert.equal(access.describe(id, { review: true }).reviewPath, 'sdk-output.txt');
  fs.unlinkSync(original);
  const fresh = createTaskAccess({ dataDir, workspace });
  assert.equal(fresh.describe(id, { review: true }).reviewPath, fresh.describe(id).path);
  assert.equal((await fresh.readText(id)).text, 'isolated file');
  assert.equal(createTaskAccess({ dataDir: path.join(fixture, 'other-root'), workspace }).describe(id), null);
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
console.log(`${results.length - failed.length}/${results.length} 通过`);
fs.rmSync(fixture, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
