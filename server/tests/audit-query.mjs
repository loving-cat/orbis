/**
 * 授权审计检索（路线图 §4 T2.10）：`server/src/audit-query.js` + 网关真的记 roomId。
 *   node tests/audit-query.mjs
 *
 * ## 这个文件守什么
 *
 * 1. **过滤口径**：按房间 / Bot / 动作 / 结果 / 码 / 时间窗（闭区间）组合过滤，
 *    分页与排序都要可用。
 * 2. **老记录不串门**：1.7 之前的审计没有 `roomId`；按房间查时它们必须**不出现**
 *    （宁可少给，也不要把别的房间的事算进来）。
 * 3. **非法过滤要报错**：`from > to`、`limit<=0` 不能变成"查到 0 条" ——
 *    空结果会让人以为真的没记录。
 * 4. **网关真的记了 roomId**：`grant-gate.check({ roomId })` 落库的每条审计都带它，
 *    否则前面三条都是空中楼阁。
 */
import assert from 'node:assert/strict';
import { mock } from 'node:test';

import { queryAudit, summarizeAudit, filterAudit, toMillis, AUDIT_QUERY_MAX_LIMIT } from '../src/audit-query.js';
import { createGrantGate } from '../src/grant-gate.js';
import { createCapabilityService } from '../src/services/capability-service.js';

let pass = 0;
let fail = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`✓ ${name}`);
    pass++;
  } catch (err) {
    console.log(`✗ ${name}\n    ${err?.stack || err}`);
    fail++;
  }
}

const T0 = Date.parse('2026-11-22T00:00:00Z');
const at = (minutes) => T0 + minutes * 60_000;

/** 三条“人话”记录 + 两条老记录（没有 roomId） */
function fixture() {
  return [
    { id: 'a1', at: at(0), roomId: 'r1', botId: 'b1', action: 'write_file', result: 'allow', code: '', grantId: 'g1' },
    { id: 'a2', at: at(10), roomId: 'r1', botId: 'b2', action: 'run_command', result: 'deny', code: 'no_grant' },
    { id: 'a3', at: at(20), roomId: 'r2', botId: 'b1', action: 'write_file', result: 'deny', code: 'revoked' },
    { id: 'old1', at: at(30), botId: 'b3', action: 'write_file', result: 'allow', code: '' },
    { id: 'old2', at: at(40), botId: 'b4', action: 'run_command', result: 'deny', code: 'no_grant' },
  ];
}

test('按 roomId 过滤：只出这个房间的，老记录（没 roomId）不串进来', () => {
  const r = queryAudit(fixture(), { roomId: 'r1' });
  assert.equal(r.total, 2);
  assert.deepEqual(r.items.map((x) => x.id), ['a2', 'a1'], '默认按时间倒序');
});

test('按 botId / action / result / code / grantId 过滤', () => {
  assert.deepEqual(queryAudit(fixture(), { botId: 'b1' }).items.map((x) => x.id), ['a3', 'a1']);
  assert.equal(queryAudit(fixture(), { action: 'run_command' }).total, 2);
  assert.equal(queryAudit(fixture(), { result: 'deny' }).total, 3);
  assert.equal(queryAudit(fixture(), { code: 'revoked' }).total, 1);
  assert.equal(queryAudit(fixture(), { grantId: 'g1' }).total, 1);
});

test('时间窗是闭区间；只给 from / 只给 to 都能用（毫秒与 ISO 都认）', () => {
  const onlyFrom = queryAudit(fixture(), { from: at(10) });
  assert.equal(onlyFrom.total, 4, '含端点 at(10)');
  assert.ok(onlyFrom.items.every((x) => x.at >= at(10)));

  const onlyTo = queryAudit(fixture(), { to: at(10) });
  assert.equal(onlyTo.total, 2);
  assert.ok(onlyTo.items.every((x) => x.at <= at(10)));

  const iso = queryAudit(fixture(), { from: '2026-11-22T00:10:00Z', to: '2026-11-22T00:20:00Z' });
  assert.deepEqual(iso.items.map((x) => x.id), ['a3', 'a2']);
  assert.equal(toMillis('2026-11-22T00:10:00Z'), at(10));
});

test('分页：total 是命中总数，nextOffset 给下一页（null = 到底了）', () => {
  const page1 = queryAudit(fixture(), { limit: 2, offset: 0 });
  assert.equal(page1.total, 5);
  assert.deepEqual(page1.items.map((x) => x.id), ['old2', 'old1']);
  assert.equal(page1.nextOffset, 2);

  const page2 = queryAudit(fixture(), { limit: 2, offset: 2 });
  assert.deepEqual(page2.items.map((x) => x.id), ['a3', 'a2']);
  assert.equal(page2.nextOffset, 4);

  const last = queryAudit(fixture(), { limit: 2, offset: 4 });
  assert.deepEqual(last.items.map((x) => x.id), ['a1']);
  assert.equal(last.nextOffset, null);
});

test('order=asc 正序；limit 超过上限被夹住', () => {
  const asc = queryAudit(fixture(), { order: 'asc', limit: 3 });
  assert.deepEqual(asc.items.map((x) => x.id), ['a1', 'a2', 'a3']);

  const big = queryAudit(fixture(), { limit: 9999 });
  assert.equal(big.filter.limit, AUDIT_QUERY_MAX_LIMIT, 'limit 必须有上限');
});

test('非法过滤直接报 AUDIT_QUERY_INVALID，不能变成“查到 0 条”', () => {
  assert.throws(() => queryAudit(fixture(), { from: at(30), to: at(10) }), /from 不能晚于 to/);
  assert.throws(() => queryAudit(fixture(), { limit: 0 }), (err) => err.code === 'AUDIT_QUERY_INVALID');
  assert.throws(() => queryAudit(fixture(), { offset: -1 }), (err) => err.code === 'AUDIT_QUERY_INVALID');
  assert.throws(() => queryAudit(fixture(), { from: '不是时间' }), (err) => err.code === 'AUDIT_QUERY_INVALID');
});

test('汇总：结果分布 / 动作分布 / 拒绝码分布（按全部命中算，不是当前页）', () => {
  const { hits } = filterAudit(fixture(), { result: 'deny' });
  const s = summarizeAudit(hits);
  assert.equal(s.total, 3);
  assert.deepEqual(s.byResult, { allow: 0, deny: 3 });
  assert.equal(s.byAction.run_command, 2);
  assert.equal(s.denyByCode.no_grant, 2);
  assert.equal(s.lastAt, at(40));
});

test('没有 at 的老记录：给时间窗时被排除（而不是被当成 1970 算进来）', () => {
  const list = [{ id: 'no-at', roomId: 'r1', action: 'x', result: 'allow' }];
  assert.equal(queryAudit(list, { roomId: 'r1' }).total, 1);
  assert.equal(queryAudit(list, { roomId: 'r1', from: at(0) }).total, 0);
});

test('网关真的把 roomId 记进审计（按房间查得到）', () => {
  const state = { grants: [], grantAudit: [] };
  const bus = { emit() {} };
  const store = {
    state,
    scheduleSave() {},
    policyVersion: () => 1,
  };
  const gate = createGrantGate({
    store,
    bus,
    currentPolicyRevision: () => 1,
    currentGeneration: () => 'gen-1',
    // 没有任何授权 → 必定拒绝，并且拒绝也要留痕
    syncGrants: null,
  });

  const verdict = gate.check({
    roomId: 'dm_chief',
    subject: { botId: 'chief', role: 'main' },
    action: 'write_file',
    targets: [{ kind: 'file', ref: 'a.txt' }],
  });
  assert.equal(verdict.ok, false);
  assert.equal(state.grantAudit.length, 1, '拒绝也必须留一条审计');
  assert.equal(state.grantAudit[0].roomId, 'dm_chief', '审计必须带 roomId');

  const found = queryAudit(state.grantAudit, { roomId: 'dm_chief' });
  assert.equal(found.total, 1);
  assert.equal(found.items[0].result, 'deny');
  assert.equal(queryAudit(state.grantAudit, { roomId: '别的房间' }).total, 0);
});

const week = 7 * 24 * 60 * 60 * 1000;
function withHistory(records, verify) {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 });
  const state = { grants: [{ id: 'preserve' }], grantAudit: records };
  let saves = 0;
  const store = { state, scheduleSave() { saves++; } };
  const gate = createGrantGate({ store, currentPolicyRevision: () => 1 });
  const api = createCapabilityService({ store });
  try {
    verify({ state, gate, api, saves: () => saves });
    assert.deepEqual(state.grants, [{ id: 'preserve' }]);
  } finally {
    gate.stop();
    mock.timers.reset();
  }
}

test('满七天的授权判定在启动时清理，先后顺序和放行/拒绝不影响到期判断', () => {
  withHistory([
    { at: T0 - week + 1, id: 'recent', result: 'allow' },
    { at: T0 - week - 1, id: 'old', result: 'deny' },
    { at: T0 - week, id: 'exact', result: 'allow' },
    { at: T0, id: 'latest', result: 'deny' },
  ], ({ state, gate, saves }) => {
    gate.start();
    gate.start();
    assert.deepEqual(state.grantAudit.map(row => row.id), ['recent', 'latest']);
    assert.equal(state.grantAuditPrunedThrough, T0 - week);
    assert.equal(saves(), 1);
  });
});

test('空闲时也清理，查询、分页、统计和旧接口在定时器触发前就排除过期项', () => {
  withHistory([
    { at: T0 - week + 100, id: 'expired', result: 'deny' },
    { at: T0, id: 'keep', result: 'allow' },
  ], ({ state, gate, api, saves }) => {
    gate.start();
    mock.timers.tick(101);
    assert.equal(api.queryAudit({ from: 1, limit: 1 }).total, 1);
    assert.equal(api.queryAudit({ limit: 1 }).nextOffset, null);
    assert.equal(api.auditSummary({}).total, 1);
    assert.equal(api.auditSummary({ result: 'deny' }).total, 0);
    assert.deepEqual(gate.recentAudit().map(x => x.id), ['keep']);
    assert.equal(saves(), 0, '只读查询不写入');
    mock.timers.tick(60000);
    assert.equal(state.grantAudit.length, 1);
    assert.equal(saves(), 1);
    mock.timers.tick(60000);
    assert.equal(saves(), 1, '没有记录到期则不落盘');
    gate.stop();
    mock.timers.tick(week);
    assert.equal(state.grantAudit.length, 1, '停机释放定时器');
    gate.start();
    assert.equal(state.grantAudit.length, 0);
    assert.equal(state.grantAuditPrunedThrough, T0);
  });
});

test('写入判定也清理旧项，超过 500 条仍淘汰最早一条并记录边界', () => {
  withHistory([{ at: T0 - week - 5, result: 'deny' }], ({ state, gate }) => {
    const record = n => gate.check({
      roomId: 'r' + n, subject: { botId: 'example' }, action: 'write_file',
      targets: [{kind:'file',ref:'example.txt'}],
    });
    record(0);
    assert.equal(state.grantAudit.length, 1);
    assert.equal(state.grantAuditPrunedThrough, T0 - week - 5);
    for (let i = 1; i <= 500; i++) {
      mock.timers.tick(1);
      record(i);
    }
    assert.equal(state.grantAudit.length, 500);
    assert.equal(state.grantAudit[0].roomId, 'r1');
    assert.equal(state.grantAudit.at(-1).roomId, 'r500');
    assert.equal(state.grantAuditPrunedThrough, T0);
  });
});

test('新库第 500 条没有触发裁剪，重启后不会误判成旧版满表', () => {
  withHistory(Array.from({ length: 499 }, () => ({ at: T0 - 1 })), ({ gate, state, saves }) => {
    gate.start();
    gate.check({ subject: { botId: 'test' }, action: 'write_file', targets: [] });
    assert.equal(state.grantAudit.length, 500);
    assert.equal(state.grantAuditPrunedThrough, 0);
    gate.stop();
    gate.start();
    assert.equal(saves(), 1);
    assert.equal(state.grantAuditPrunedThrough, 0);
  });
});

test('不合法的时间不能破坏清理或被当成可安全续跑的证据', () => {
  withHistory([null, { at: 'not-a-date' }, { at: {} }, { at: T0 }], ({ gate, state }) => {
    gate.start();
    assert.deepEqual(state.grantAudit, [{ at: T0 }]);
    assert.equal(state.grantAuditPrunedThrough, T0);
  });
});

test('旧版日期和数字字符串在查询与恢复前统一为毫秒，不返回失真的时间', () => {
  withHistory([{ at: new Date(T0).toISOString() }, { at: String(T0 - 1) }, { at: 1e40 }], ({ state, gate, api }) => {
    assert.deepEqual(api.queryAudit().items.map(row => row.at), [T0, T0 - 1]);
    gate.start();
    assert.deepEqual(state.grantAudit.map(row => row.at), [T0, T0 - 1]);
    assert.equal(state.grantAuditPrunedThrough, T0);
  });
  withHistory([{ at: String(T0) }], ({ state, gate, saves }) => {
    gate.start();
    assert.equal(state.grantAudit[0].at, T0);
    assert.equal(saves(), 1);
    assert.equal(state.grantAuditPrunedThrough, undefined);
  });
});

test('损坏的记录集合必须留下不完整标记，旧库缺省则正常初始化', () => {
  for (const invalid of [null, 'bad', {}]) {
    withHistory(invalid, ({ state, gate, saves }) => {
      gate.start();
      assert.deepEqual(state.grantAudit, []);
      assert.equal(state.grantAuditPrunedThrough, T0);
      assert.equal(saves(), 1);
    });
    withHistory(invalid, ({ state, gate }) => {
      gate.check({ subject: { botId: 'test' }, action: 'write_file', targets: [] });
      assert.equal(state.grantAudit.length, 1);
      assert.equal(state.grantAuditPrunedThrough, T0);
    });
  }
  withHistory(undefined, ({ state, gate, saves }) => {
    gate.start();
    assert.equal(saves(), 0);
    assert.equal(state.grantAuditPrunedThrough, undefined);
  });
});

test('旧版满表迁移不假设此前记录完整，已知清理边界不能倒退', () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ at: T0 - 500 + i }));
  withHistory(rows, ({ gate, state }) => {
    gate.start();
    assert.equal(state.grantAudit.length, 500);
    assert.equal(state.grantAuditPrunedThrough, T0 - 500);
    state.grantAudit.push({ at: T0 - week - 1 });
    mock.timers.tick(60000);
    assert.equal(state.grantAuditPrunedThrough, T0 - 500);
  });
});

console.log(`\naudit-query: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
