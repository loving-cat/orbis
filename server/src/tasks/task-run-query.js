/** TaskRun 的同步查询索引，磁盘是事实源，内存只复用已校验的记录。 */
import fs from 'node:fs';
import path from 'node:path';

const stateIsActive = (run) => run.state !== 'completed' && run.state !== 'cancelled';
const problem = (status, id = null) => ({ id, status });

// 存储的直接扫描与增量查询共享目录读取及异常口径。仅直接扫描收集完整数组。
function scanDirectory(store, visit) {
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
    const result = visit(id);
    // 枚举之后文件消失也不能把此次扫描标为完整。下一轮再确认是否已删除。
    if (result) problems.push({ id, status: result.status, detail: result.detail });
  }
  return { skipped: problems.length, problems, complete: !problems.length };
}

/** listAll 仍逐条读盘，去重与事务检查不经查询缓存。 */
export function scanTaskRuns(store) {
  if (store.memory) {
    return { taskRuns: [...store.cache.values()].map((r) => structuredClone(r)), skipped: 0, problems: [], complete: true };
  }
  const taskRuns = [];
  const status = scanDirectory(store, (id) => {
    const result = store.read(id);
    if (result.status !== 'found') return result;
    taskRuns.push(result.taskRun);
  });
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
  skipped = 0;
  problems = Object.freeze([]);
  #all = null;

  constructor() {
    const index = this;
    this.view = Object.freeze({
      byId: lookup(this.byId), byParent: lookup(this.byParent), byParentRevision: lookup(this.byParentRevision),
      byRoot: lookup(this.byRoot), byDepartment: lookup(this.byDepartment), activeDepartments: lookup(this.activeDepartments),
      byClaim: lookup(this.byClaim), claimants: lookup(this.claimants),
      childrenOf: (parent) => index.childrenOf(parent), descendantsOf: (id) => index.descendantsOf(id),
      get taskRuns() { return index.taskRuns; },
      get complete() { return index.complete; },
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
    return this.view;
  }

  childrenOf(parent) {
    return this.byParentRevision.get(parentKey(parent.id, parent.revision)) ?? [];
  }

  descendantsOf(id) {
    const seen = new Set([id]);
    const stack = [id];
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

  // 仅在原子替换成功后发布。文件元数据取不到就留给下一次查询重读。
  saved(store, record) {
    if (store.memory) store.cache.set(record.id, record);
    else this.#stamps.set(record.id, fileStamp(store, record.id));
    this.#index.replace(record.id, record);
  }

  view(store, { reuse = false } = {}) {
    if (store.memory || (reuse && this.#round && this.#index.complete)) return this.#index.view;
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
    });
    for (const id of this.#index.byId.keys()) {
      if (seen.has(id)) continue;
      this.#index.replace(id, null);
      this.#stamps.delete(id);
    }
    // 仅显式选择复用的内部通知/并发估算可共享本轮。HTTP、恢复和准入默认重新核对。
    this.#round ??= setImmediate(() => { this.#round = null; }).unref();
    return this.#index.status(scan);
  }
}

/** 兼容旧宿主的裸数组和带元数据的 listAll，无数据源或抛错都不能假定为空。 */
export function taskQuery(taskRuns, options) {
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
  return { ok: false, code: 'scan_incomplete', retryable: true, skipped: source.skipped,
    text: '部分任务记录无法读取，请修复后重试。' };
}

/** 对外只返回问题类别和数量，避免暴露任务文件名、磁盘路径和解析错误上下文。 */
export function scanMeta(view) {
  const counts = new Map();
  for (const issue of view.problems) {
    const status = SAFE_STATUSES.has(issue.status) ? issue.status : 'scan_failed';
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return { sourceComplete: view.complete, skipped: view.skipped,
    problems: [...counts].map(([status, count]) => ({ status, count })) };
}
const SAFE_STATUSES = new Set(['missing', 'dir_read_failed', 'corrupt', 'unsupported_version', 'identity_mismatch', 'read_failed']);
