/**
 * 生产任务宿主装配：一个 TaskRuntime + 默认验收 access + 恢复/关闭生命周期。
 *
 * 只做薄装配：路由、执行、调度、预算都在既有 runtime/supervisor 内；
 * 这里不复制调度规则，也不替调用方挑任务。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createTaskRuntime } from '../tasks/task-runtime.js';
import { createTaskService } from '../services/task-service.js';
import { scopedTaskRuns, stopTaskSessions, taskToolStore } from './task-lifetime.js';
import { resumeAdmission } from '../coordination/task-admission.js';
import { restoreWaitingRounds } from '../runner/round-queue.js';
import { claimedArchive, sha256File } from '../attachments.js';
import { isInside } from '../data-migration.js';
import { config } from '../config.js';

/** 只在评审时校验工作区原件。被覆盖、移走、越界或没有指纹时只让评审看存档。 */
function reviewLocation(meta, archive, workspace, workDir) {
  if (!workspace || !meta.relPath || !meta.sha256 || path.isAbsolute(meta.relPath)) return archive;
  try {
    const root = fs.realpathSync(workspace);
    const dir = workDir ? fs.realpathSync(workDir) : root;
    if (!isInside(dir, root)) return archive;
    const original = fs.realpathSync(path.resolve(dir, meta.relPath));
    if (!isInside(original, dir)) return archive;
    const stat = fs.statSync(original);
    if (stat.isFile() && stat.size === meta.size && sha256File(original) === meta.sha256) return meta.relPath;
  } catch { /* 旧文件或 worktree 可能已经移除，保留登记时的内容。 */ }
  return archive;
}

/** 真实文件验收入口：只按落盘附件 id 查，不暴露任意路径读写。 */
export function createTaskAccess({ workspace = config.workspace, dataDir = config.dataDir } = {}) {
  const { pathFor, metaFor } = claimedArchive(dataDir);
  return {
    workspace,
    async stat(ref) {
      const file = pathFor(String(ref ?? ''));
      if (!file) return { exists: false, size: 0 };
      const stat = fs.statSync(file);
      return { exists: true, size: stat.size };
    },
    /** ref 来自任务账本。只按 ID 取元数据，按名称挑选由纯逻辑完成。 */
    describe(ref, { review = false, workDir = null } = {}) {
      const meta = metaFor(ref);
      if (!meta) return null;
      const { id, name, relPath = null, mime, size, sha256 = null } = meta;
      // 匹配时只读取名称，避免给历史候选逐条做文件系统查询。
      const info = { id, name, relPath, mime, size, sha256 };
      if (!review) return { ...info, get path() { return pathFor(ref); } };
      const archive = pathFor(ref);
      return { ...info, path: archive, reviewPath: reviewLocation(meta, archive, workspace, workDir) };
    },
    async readText(ref) {
      const file = pathFor(String(ref ?? ''));
      // 访问契约：读不到必须走失败通道（抛错），不能把错误文案当正文。
      if (!file) throw Object.assign(new Error('文件不存在'), { code: 'B07_FILE_MISSING' });
      return { text: fs.readFileSync(file, 'utf8').slice(0, 200_000) };
    },
    // 没有 runTest/listReceipts 时交给独立评审核对真实输出，不默认通过。
  };
}

/** 按任务真实归属解析执行房间：部门群优先，私聊 direct 落回原会话。 */
export function taskRouteOf(store, taskRun) {
  const owner = taskRun?.owner ?? {};
  const origin = taskRun?.origin ?? {};
  const roomId = owner.departmentId ?? origin.roomId ?? null;
  const room = roomId ? store.getRoom(roomId) : null;
  const kind = room?.kind === 'group' ? 'group' : 'dm';
  const botId = owner.leadBotId
    ?? (kind === 'dm' ? room?.botIds?.[0] ?? store.mainBot()?.id ?? null : room?.leadBotId ?? null);
  return { roomId, botId, kind };
}

function belongsToSdk(run) {
  return !run.parentTaskId && (!run.rootTaskId || run.rootTaskId === run.id)
    && run.request?.requesterId === 'sdk' && run.source?.kind === 'sdk';
}

// 共享目录不能把其他任务标识、磁盘路径或底层异常带回嵌入方。
function recoveryUnavailable() {
  throw Object.assign(new Error('任务恢复暂时无法读写，请稍后重试'), { code: 'E_INTERNAL', retryable: true });
}

async function recoverPendingAdmissions({ store, taskRuns, isClosed, recoverableRoot, log }) {
  const scan = taskRuns.listAll();
  if (recoverableRoot && scan?.problems?.some(issue => issue.id == null)) recoveryUnavailable();
  const all = scan?.taskRuns ?? [];
  const pending = all.filter(t => (!recoverableRoot || recoverableRoot(t)) &&
    (t?.admission?.status === 'pending_handoff' || t?.admission?.status === 'handoff_failed'));
  const resumed = [];
  for (const taskRun of pending) {
    if (isClosed()) break;
    let out;
    try {
      out = await resumeAdmission({
        store, taskRuns, taskRun,
        // routeSpec 已含完整冻结部门规格；这里只满足既有 resume 的入口检查。
        prepareSpec: () => ({ ok: true }),
      });
    } catch (error) {
      out = { ok: false, code: 'recover_threw', text: String(error?.message ?? error) };
    }
    if (recoverableRoot && (out?.persisted === false ||
        ['write_failed', 'admission_persist_failed', 'recover_threw', 'read_failed'].includes(out?.code))) {
      recoveryUnavailable();
    }
    resumed.push({ taskRunId: taskRun.id, ok: out?.ok === true, code: out?.code ?? null, outcome: out?.outcome ?? null, departmentId: out?.departmentId ?? null, leadBotId: out?.leadBotId ?? null, text: out?.text ?? null });
    log('任务交接恢复', taskRun.id, out?.ok ? '已继续' : '未完成：' + (out?.text ?? out?.code ?? 'unknown'));
  }
  return { scanned: pending.length, resumed };
}

export function createTaskHost({ store, runner, clock = () => Date.now(), log = () => {}, embedded = false }) {
  if (!store?.taskRuns) throw new Error('任务宿主需要 TaskRunStore');
  const lifetime = new AbortController();
  const isClosed = () => lifetime.signal.aborted;
  const taskRuns = embedded ? scopedTaskRuns(store.taskRuns, lifetime.signal) : store.taskRuns;
  const recoverableRoot = embedded ? belongsToSdk : null;
  if (embedded) {
    runner.taskSignal = lifetime.signal;
    runner.taskToolStore = taskToolStore(store, taskRuns);
  }

  // ★ runner 必须能拿到应用 store。
  //
  //   task-runtime / task-supervisor 里有 7 处 runner.store 读取
  //   （查房间、查成员、查 Bot 名），但 PiRunner 从来没有 store 属性 ——
  //   全仓零赋值。后果是负责人回合正文里的 @ 根本查不到成员名单，
  //   一条子任务都不会建；任务终态回报也发不出去。
  //   生产装配下「@ 派活」等于完全失效，任务第一次执行就卡死。
  //
  //   在这里补上（只在缺失时写，不覆盖宿主已有的注入）。
  if (runner && !runner.store) {
    try {
      Object.defineProperty(runner, 'store', {
        value: store, writable: true, configurable: true, enumerable: false,
      });
    } catch {
      runner.store = store;
    }
  }
  const access = createTaskAccess({
    workspace: runner?.config?.workspace ?? store.config?.workspace,
    dataDir: store.dataDir ?? runner?.config?.dataDir,
  });
  let tasks;
  const runtime = createTaskRuntime({
    taskRuns,
    runner,
    isClosed, recoverableRoot,
    onTaskChanged: run => tasks?.observe(run),
    ...(runner.bus ? { emit: event => { if (!isClosed()) runner.bus.emit('event', event); } } : {}),
    routeOf: (taskRun) => taskRouteOf(store, taskRun),
    access,
    clock,
    log,
  });
  tasks = createTaskService({ store, taskRuns, runtime, access, clock, isClosed });
  runtime.tasks = tasks;
  let recovery;
  return {
    runtime, tasks, taskRuns,
    access,
    routeOf: (taskRun) => taskRouteOf(store, taskRun),
    async recover() {
      if (recovery) {
        await recovery;
        return { ok: true, already: true };
      }
      // 先按持久冻结意图恢复“已准入但组织/owner 未完成”的交接；不依赖用户重发。
      recovery = (async () => {
        const admissions = await recoverPendingAdmissions({ store, taskRuns, isClosed, recoverableRoot, log });
        lifetime.signal.throwIfAborted();
        const taskRecovery = await runtime.recover();
        if (embedded && taskRecovery?.code === 'scan_incomplete') recoveryUnavailable();
        if (!embedded) restoreWaitingRounds(runner); // 重启前排在后面、还没轮到的群消息
        return embedded ? { ok: true, already: false } : { ...taskRecovery, admissions };
      })();
      try { return await recovery; } catch (err) { recovery = null; throw err; }
    },
    dispose() {
      if (isClosed()) return;
      lifetime.abort();
      tasks.dispose();
      try { runtime.supervisor?.dispose?.(); } catch {}
      if (embedded) stopTaskSessions(runner);
    },
  };
}
