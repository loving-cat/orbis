/** TaskRun 的同步查询索引，磁盘是事实源，内存只复用已校验的记录。 */
import fs from 'node:fs';
import path from 'node:path';
import { readRequestOwner } from './task-request-owner.js';

const stateIsActive = (run) => run.state !== 'completed' && run.state !== 'cancelled';
const problem = (status, id = null) => ({ id, status });

const TASK_FILE = /^[A-Za-z0-9_-]{1,80}$/;
/** 子任务的文件名是「父任务 id + `_c<目标版本>_<派工指纹>`」（见 task-subtasks），内容坏了也认得出归属。 */
const CHILD_SUFFIX = /(?:_c\d+_[0-9a-f]{8})+$/;
export const rootOf = (issue) => issue.rootId ?? issue.id?.replace(CHILD_SUFFIX, '') ?? null;
const isUnder = (id, parent) => id !== parent && id.startsWith(parent) && !id.slice(parent.length).replace(CHILD_SUFFIX, '');

/** 目录里可能混进别的 JSON（笔记、系统做的副本）。任务都叫 `tr_…`，别的名字要内容像任务才算。 */
function isTaskFile(store, id) {
  if (id.startsWith('tr_') || readRequestOwner(store.dir, id)) return true;
  try { return /"taskRun"\s*:/.test(fs.readFileSync(path.join(store.dir, id + '.json'), 'utf8')); } catch { return false; }
}

// 存储的直接扫描与增量查询共享目录读取及异常口径。仅直接扫描收集完整数组。
// `lastKnown(id)` = 读坏之前的记录，归属以它为准，没有才看文件名。
function scanDirectory(store, visit, lastKnown) {
  let names;
  try {
    names = fs.readdirSync(store.dir);
  } catch (err) {
    if (err?.code === 'ENOENT') return { skipped: 0, problems: [], complete: true };
    return { skipped: 0, problems: [{ ...problem('dir_read_failed'), detail: err?.message }], complete: false };
  }
  const problems = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!TASK_FILE.test(id)) continue;
    const result = visit(id);
    const known = result && lastKnown(id);
    // 枚举之后文件消失也不能把此次扫描标为完整。下一轮再确认是否已删除。
    if (known || (result && isTaskFile(store, id))) problems.push({ id, status: result.status, detail: result.detail, rootId: rootOf({ id, rootId: known?.rootTaskId }) });
  }
  return { skipped: problems.length, problems, complete: !problems.length };
}

/** listAll 仍逐条读盘，去重与事务检查不经查询缓存。 */
export function scanTaskRuns(store, lastKnown = () => null) {
  if (store.memory) {
    return { taskRuns: [...store.cache.values()].map((r) => structuredClone(r)), skipped: 0, problems: [], complete: true };
  }
  const taskRuns = [];
  const status = scanDirectory(store, (id) => {
    const result = store.read(id);
    if (result.status !== 'found') return result;
    taskRuns.push(result.taskRun);
  }, lastKnown);
  return { taskRuns, ...status };
}

// 不单看目录时间。覆盖原地等长改写、保留 mtime 的替换以及权限变化。
function fileStamp(store, id) {
  try {
    const stat = fs.statSync(path.join(store.dir, id + '.json'), { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
  } catch { return null; }
}

// 查询记录可被多个投影共享，禁止借查询结果反写事务外状态。
function freezeRecord(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeRecord(child);
  }
  return value;
}

// 原子替换之前完成快照准备。不能让复制错误把已落盘的事务误报为失败。
export function taskSnapshot(run) {
  return freezeRecord(structuredClone(run));
}

/** 分桶内用 id 覆盖，更新一个任务时无需复制同部门所有历史记录。 */
class Buckets {
  #groups = new Map();
  get size() { return this.#groups.size; }
  keys() { return this.#groups.keys(); }
  has(key) { return this.#groups.has(key); }
  get(key) { return this.has(key) ? [...this.#groups.get(key).values()] : undefined; }
  move(previous, next, record) {
    if (previous && previous !== next) {
      const group = this.#groups.get(previous);
      group?.delete(record.id);
      if (!group?.size) this.#groups.delete(previous);
    }
    if (!next) return;
    let group = this.#groups.get(next);
    if (!group) this.#groups.set(next, (group = new Map()));
    group.set(record.id, record);
  }
}

const parentKey = (id, revision) => `${id}:${revision}`;
const parentOf = (r) => r?.parentTaskId && parentKey(r.parentTaskId, r.parentRevision ?? r.revision);
const activeDepartment = (r) => r && stateIsActive(r) ? r.owner?.departmentId : null;
const filesOf = (r) => Array.isArray(r?.fileClaims) ? r.fileClaims : [];

// Object.freeze(Map) 仍能 delete/set，查询方只拿只读接口。
function lookup(source) {
  return Object.freeze({
    get size() { return source.size; },
    get: (key) => source.get(key),
    has: (key) => source.has(key),
    keys: () => source.keys(),
    *values() { for (const key of source.keys()) yield source.get(key); },
    *entries() { for (const key of source.keys()) yield [key, source.get(key)]; },
    [Symbol.iterator]() { return this.entries(); },
  });
}

/** 查询视图随成功写入同步更新。跨 await 的状态决定仍由事务直读并复验版本。 */
class RunIndex {
  byId = new Map();
  byParent = new Buckets();
  byParentRevision = new Buckets();
  byRoot = new Buckets();
  byDepartment = new Buckets();
  activeDepartments = new Buckets();
  byClaim = new Buckets();
  claimants = new Map();
  complete = true;
  /** 目录本身列得出来。只有它不成立时才是「谁都不能动」，单个坏文件只影响自己那棵树。 */
  listed = true;
  skipped = 0;
  problems = Object.freeze([]);
  /** 读坏之前最后一次的记录：靠它认归属、请求和文件占用，不参与调度。 */
  lost = new Map();
  #all = null;

  constructor() {
    const index = this;
    this.view = Object.freeze({
      byId: lookup(this.byId), byParent: lookup(this.byParent), byParentRevision: lookup(this.byParentRevision),
      byRoot: lookup(this.byRoot), byDepartment: lookup(this.byDepartment), activeDepartments: lookup(this.activeDepartments),
      byClaim: lookup(this.byClaim), claimants: lookup(this.claimants),
      childrenOf: (parent) => index.childrenOf(parent), descendantsOf: (id) => index.descendantsOf(id),
      within: (run) => index.within(run), damagedUnder: (id) => index.damagedUnder(id),
      get lost() { return [...index.lost.values()]; },
      get taskRuns() { return index.taskRuns; },
      get complete() { return index.complete; },
      get listed() { return index.listed; },
      get skipped() { return index.skipped; },
      get problems() { return index.problems; },
    });
  }

  get taskRuns() { return this.#all ??= Object.freeze([...this.byId.values()]); }

  replace(id, run) {
    const old = this.byId.get(id);
    if (old === run) return;
    // 留在原桶内的项原位替换，避免一次进度刷新改变同优先级子任务的调度顺序。
    const record = run ?? old;
    this.byParent.move(old?.parentTaskId, run?.parentTaskId, record);
    this.byParentRevision.move(parentOf(old), parentOf(run), record);
    this.byRoot.move(old?.rootTaskId ?? old?.id, run?.rootTaskId ?? run?.id, record);
    this.byDepartment.move(old?.owner?.departmentId, run?.owner?.departmentId, record);
    this.activeDepartments.move(activeDepartment(old), activeDepartment(run), record);
    const files = filesOf(run);
    for (const file of filesOf(old)) if (!files.includes(file)) this.byClaim.move(file, null, record);
    for (const file of files) this.byClaim.move(null, file, record);
    if (files.length) this.claimants.set(id, run);
    else this.claimants.delete(id);
    if (run) this.byId.set(id, run);
    else this.byId.delete(id);
    this.#all = null;
  }

  status(scan) {
    this.problems = Object.freeze((scan.problems ?? []).map((issue) => Object.freeze({ ...issue })));
    this.skipped = scan.skipped ?? this.problems.length;
    this.complete = scan.complete !== false && !this.problems.length && this.skipped === 0;
    this.listed = this.complete || (this.problems.length > 0 && this.problems.every((issue) => issue.id != null));
    return this.view;
  }

  /** 只看一棵任务树有没有读全。目录列不出来、或者说不清坏的是谁时，谁都不算读全。 */
  within(run) {
    if (this.complete || !this.listed) return this.view;
    const problems = this.problems.filter((issue) => rootOf(issue) === (run.rootTaskId ?? run.id));
    return Object.create(this.view, {
      problems: { value: Object.freeze(problems) }, skipped: { value: problems.length }, complete: { value: !problems.length },
    });
  }

  childrenOf(parent) {
    return this.byParentRevision.get(parentKey(parent.id, parent.revision)) ?? [];
  }

  /** 这个任务下面读不出来的子任务 id：取消时照样要停掉它们的执行。 */
  damagedUnder(id) {
    return this.problems.map((issue) => issue.id).filter((bad) => bad && isUnder(bad, id));
  }

  descendantsOf(id) {
    // 中间一层读不出来，也要走到它下面的
    const stack = [id, ...this.damagedUnder(id)];
    const seen = new Set(stack);
    const result = [];
    while (stack.length) {
      for (const kid of this.byParent.get(stack.pop()) ?? []) {
        if (seen.has(kid.id)) continue;
        seen.add(kid.id);
        result.push(kid);
        stack.push(kid.id);
      }
    }
    return result;
  }
}

export class TaskRunQuery {
  #index = new RunIndex();
  #stamps = new Map();
  #round = null;

  lastKnown = (id) => this.#index.byId.get(id) ?? this.#index.lost.get(id);

  // 仅在原子替换成功后发布。文件元数据取不到就留给下一次查询重读。
  saved(store, record) {
    if (store.memory) store.cache.set(record.id, record);
    else this.#stamps.set(record.id, fileStamp(store, record.id));
    this.#index.replace(record.id, record);
  }

  view(store, { reuse = false } = {}) {
    if (store.memory || (reuse && this.#round && this.#index.listed)) return this.#index.view;
    const seen = new Set();
    const scan = scanDirectory(store, (id) => {
      const stamp = fileStamp(store, id);
      if (stamp && stamp === this.#stamps.get(id) && this.#index.byId.has(id)) {
        seen.add(id);
        return;
      }
      const loaded = store.read(id);
      if (loaded.status !== 'found') return loaded;
      seen.add(id);
      this.#stamps.set(id, stamp);
      this.#index.replace(id, freezeRecord(loaded.taskRun));
    }, this.lastKnown);
    for (const [id, run] of this.#index.byId) {
      if (seen.has(id)) continue;
      this.#index.lost.set(id, run);
      this.#index.replace(id, null);
      this.#stamps.delete(id);
    }
    // 修好了、或者文件已被删掉：不再需要旧记录。目录列不出来时先留着。
    const bad = new Set(scan.problems.map((issue) => issue.id));
    if (!bad.has(null)) for (const id of this.#index.lost.keys()) if (!bad.has(id)) this.#index.lost.delete(id);
    // 仅显式选择复用的内部通知/并发估算可共享本轮。HTTP、恢复和准入默认重新核对。
    this.#round ??= setImmediate(() => { this.#round = null; }).unref();
    return this.#index.status(scan);
  }
}

/**
 * 兼容旧宿主的裸数组和带元数据的 listAll，无数据源或抛错都不能假定为空。
 *
 * 只关心某个任务时传 `of: 任务`：`complete` 只反映它所在的那棵树，别的坏文件不影响它。
 */
export function taskQuery(taskRuns, { of = null, ...options } = {}) {
  const view = openView(taskRuns, options);
  return of ? view.within(of) : view;
}

function openView(taskRuns, options) {
  try {
    if (typeof taskRuns?.queryView === 'function') return taskRuns.queryView(options);
    const scan = taskRuns?.listAll?.();
    const list = Array.isArray(scan) ? scan : scan?.taskRuns;
    if (Array.isArray(list)) {
      const index = new RunIndex();
      for (const run of list) index.replace(run.id, run);
      return index.status(scan);
    }
  } catch { /* 查询失败时拒绝根据缺失放行，不向客户端回显路径或原始内容。 */ }
  return new RunIndex().status({ complete: false, skipped: 0, problems: [problem('scan_failed')] });
}

/** 保持原数组遍历、序列化和 deepEqual 契约，额外暴露来源完整性。 */
export function queryList(items, source) {
  return Object.defineProperties(items, {
    complete: { value: source.complete }, skipped: { value: source.skipped }, problems: { value: source.problems },
  });
}

export function incompleteScan(source) {
  const file = source.problems?.find((issue) => issue.id)?.id;
  return { ok: false, code: 'scan_incomplete', retryable: true, skipped: source.skipped,
    text: file ? scanIssueText(file + '.json') : '部分任务记录无法读取，请修复后重试。' };
}

/** 停在坏文件上时给人看的原因：说清是哪个文件、修好以后会怎样。 */
export function scanIssueText(file) {
  return `任务文件 ${file} 读不出来，这个任务先停在这里。修好或删掉数据目录 taskruns 里的这个文件，就会自动继续。`;
}

/**
 * 对外只返回问题类别和数量，避免暴露磁盘路径和解析错误上下文。
 *
 * `unreadable` 是例外：根任务的文件坏了就没有卡片可以写原因，只能把文件名（也就是任务 id）给界面。
 */
export function scanMeta(view) {
  const counts = new Map();
  for (const issue of view.problems) {
    const status = SAFE_STATUSES.has(issue.status) ? issue.status : 'scan_failed';
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return { sourceComplete: view.complete, skipped: view.skipped,
    unreadable: view.problems.filter((issue) => issue.id && rootOf(issue) === issue.id).map((issue) => issue.id).slice(0, 20),
    problems: [...counts].map(([status, count]) => ({ status, count })) };
}
const SAFE_STATUSES = new Set(['missing', 'dir_read_failed', 'corrupt', 'unsupported_version', 'identity_mismatch', 'read_failed']);
