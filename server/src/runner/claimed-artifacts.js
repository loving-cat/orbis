/**
 * 受管任务申请完成时，只把本次工作目录中实际存在的点名文件登记为交付证据。
 * 与自动附图、群产物扫描各自独立，既不发消息，也不修改原来的模型声明。
 */
import fs from 'node:fs';
import path from 'node:path';
import { claimedArchive, inboxScope, saveFromPath, sha256File } from '../attachments.js';
import { assertSafeWorkDir } from '../sandbox.js';
import { ACTION } from '../grants.js';
import { MANAGED, resolveManagedContext, isCompletionCandidate } from '../tasks/task-progress.js';

const MAX_FILE = 100 * 1024 * 1024;
const MAX_TOTAL = 200 * 1024 * 1024;
const MAX_FILES = 50;
const INVALID_REF = /[\0\r\n]|(?:^|[\\/])\.\.(?:[\\/]|$)|^[a-z][a-z0-9+.-]*:\/\/|^[\\/]{2}/i;
const INTERNAL = new Set(['.git', '_extensions', '.orbis-worktrees']);

function permitted(rel, scope, extension = null) {
  if (!rel || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  if (extension) {
    if (parts.length < 3 || parts[0] !== '_extensions' || parts[1] !== extension) return false;
    return !parts.slice(2).some(part => INTERNAL.has(part.toLowerCase()) || part.toLowerCase() === '_inbox');
  }
  if (parts[0] === '..' || parts.some(part => INTERNAL.has(part.toLowerCase()))) return false;
  return parts[0].toLowerCase() !== '_inbox' || (scope && parts[1] === scope);
}

/** 同时约束声明和最终指向。目录外的链接、其他会话的输入、其他任务的独立树都不能借来。 */
function deliveryPath(root, realRoot, scope, ref, extension = null) {
  if (!ref || INVALID_REF.test(ref)) return null;
  const full = path.resolve(root, ref);
  const relative = path.relative(root, full);
  if (!permitted(relative, scope, extension) || (process.platform === 'win32' && relative.includes(':'))) return null;
  const file = fs.realpathSync.native(full);
  if (!permitted(path.relative(realRoot, file), scope, extension)) return null;
  return { file, relPath: relative.split(path.sep).join('/') };
}

/**
 * 工作树里的工具收到扩展给出的绝对路径时，只把主目录的交换区交给下游核验。
 * 此处不读取文件。真正归档前仍须重新检查执行身份、扩展分配、真实路径和读取权限。
 */
function sharedExchangeRoot(root, runner, ref) {
  const workspace = runner.config?.workspace;
  if (!workspace || !root || root === workspace || typeof ref !== 'string' || !path.isAbsolute(ref)
      || INVALID_REF.test(ref)) return null;
  const relative = path.relative(workspace, ref);
  return relative.split(path.sep)[0] === '_extensions' ? workspace : null;
}

export function sharedImageCandidate(runner, laneKey, workDir, ref) {
  if (!runner?.sessions?.get(laneKey)?.managedContext) return null;
  return sharedExchangeRoot(workDir, runner, ref) ? ref : null;
}

/**
 * 只有显式发图才核对交换目录。能不能发，看目录所属的扩展现在有没有分给这个 Bot，不看任务从哪来。
 * 用户在聊天里派的任务、别的扩展提交的任务，都可能要用它找到的图。
 */
function exchangeImage(runner, context, sender, roomId, root, realRoot, ref) {
  if (!sender || runner.taskSignal?.aborted || !ref || INVALID_REF.test(ref)) return null;
  const shared = sharedExchangeRoot(root, runner, ref);
  const base = shared ?? root;
  const [top, id] = path.relative(base, path.resolve(base, ref)).split(path.sep);
  if (top !== '_extensions' || !runner.extensions?.canUse(id, sender.botId)) return null;
  let task, parent;
  const checked = resolveManagedContext(context, {
    actualRoomId: roomId, actualBotId: sender.botId,
    loadTaskRun: taskId => (task = runner.store.taskRuns.read(taskId)),
    loadRootTaskRun: taskId => (parent = runner.store.taskRuns.read(taskId)),
  });
  if (checked.kind !== MANAGED.managed) return null;
  const run = task.taskRun;
  const owner = parent.taskRun;
  if (owner.id !== checked.context.rootTaskId || owner.parentTaskId) return null;
  if (run.worktree?.worktreePath && fs.realpathSync.native(run.worktree.worktreePath) !== realRoot) return null;
  if (shared && !run.worktree?.worktreePath) return null;
  const source = deliveryPath(base, shared ? fs.realpathSync.native(shared) : realRoot, null, ref, id);
  if (!source) return null;
  if (runner.grantGate && (!sender.mode || !runner.grantGate.permits({
    subject: { botId: sender.botId }, mode: sender.mode, roomId, taskId: run.id, action: ACTION.fileRead,
    targets: [{ kind: 'path', ref: source.file }], params: { path: source.file },
  }))) return null;
  return source;
}

/** 自动附件与补登记仍跳过整个交换目录。只有主动发图会传入 sender。 */
export function turnAttachmentSaver(managed, root, roomId, runner, sender = null) {
  if (!managed) return saveFromPath;
  // 注入的 store 可以与启动配置使用不同数据目录，必须与读取交付物的任务宿主一致。
  const archive = runner.store.memory ? null : claimedArchive(runner.store.dataDir ?? runner.config.dataDir);
  return (ref, options) => {
    if (!archive) throw new Error('内存模式无法保存任务附件，请使用持久化数据目录');
    const realRoot = fs.realpathSync.native(root);
    const source = deliveryPath(root, realRoot, inboxScope(roomId), ref)
      ?? exchangeImage(runner, managed, sender, roomId, root, realRoot, ref);
    if (!source) throw new Error('文件不属于本次任务的交付目录');
    const stat = fs.statSync(source.file);
    if (!stat.isFile()) throw new Error('交付目标必须是文件');
    const sha256 = sha256File(source.file);
    options?.checkContent?.(sha256);
    return archive.saveClaimedFile(source.file, {
      relPath: source.relPath, size: stat.size, sha256, supersedes: options?.supersedes,
    });
  };
}

function candidate(root, realRoot, scope, ref, readable) {
  const source = deliveryPath(root, realRoot, scope, ref);
  if (!source || !readable(source.file)) return null;
  const stat = fs.statSync(source.file);
  if (!stat.isFile() || stat.size < 1 || stat.size > MAX_FILE) return null;
  return { ...source, size: stat.size };
}

/** 只查本任务的已结算尝试和这次实际收集的文件。不能因为全局索引有同名/同内容文件就借用。 */
function knownCopies(task, artifacts, archive) {
  const copies = new Map();
  function note(id) {
    const sha = archive.metaFor(id)?.sha256;
    if (sha) copies.set(sha, id);
  }
  for (const attempt of task.attempts ?? []) {
    if (attempt.state !== 'settled' || attempt.taskRunId !== task.id) continue;
    for (const id of attempt.result?.artifacts ?? []) note(id);
  }
  for (const id of artifacts) note(id);
  return copies;
}

function validCopy(id, size, sha256, archive) {
  if (!id) return false;
  try {
    const file = archive.pathFor(id);
    return file && fs.statSync(file).size === size && sha256File(file) === sha256;
  } catch { return false; }
}

/**
 * 完成声明中的 ref 保留原文。只给经过磁盘核对的声明补充 artifactId，
 * 同内容不同路径仍可指向一份存档。失效的任务、失败或等待审批的尝试不产生新文件。
 */
export function registerClaimedArtifacts({ runner, context, roomId, botId, workDir, mode, adapted }) {
  const { phase, artifacts, stop } = adapted;
  if (!phase?.claimedEvidence?.length || !isCompletionCandidate({ stop, phase }).candidate) return;
  // 只接收报告工具的公开字段。模型伪造的 artifactId 永远不能成为结算事实。
  phase.claimedEvidence = phase.claimedEvidence.map(({ ref, note }) => ({ ref, note }));
  if (runner.store.memory) return;
  const load = id => runner.store.taskRuns.read(id);
  let current;
  const checked = resolveManagedContext(context, {
    actualRoomId: roomId, actualBotId: botId, loadTaskRun: id => (current = load(id)), loadRootTaskRun: load,
  });
  if (checked.kind !== MANAGED.managed) return;
  const task = current.taskRun;
  const root = workDir || runner.config.workspace;
  const dataDir = runner.store.dataDir ?? runner.config.dataDir;
  if (!assertSafeWorkDir({ workDir: root, dataDir }).ok) return;
  let realRoot;
  try {
    realRoot = fs.realpathSync.native(root);
    if (task.worktree?.worktreePath && fs.realpathSync.native(task.worktree.worktreePath) !== realRoot) return;
  } catch { return; }

  // 点名只做本机存档。权限预检沿用本次会话的实际模式，限制到本任务和最终路径。
  const readable = file => !runner.grantGate || (mode && runner.grantGate.permits({
    subject: { botId }, mode, roomId, taskId: context.taskRunId, action: ACTION.fileRead,
    targets: [{ kind: 'path', ref: file }], params: { path: file },
  }));
  const scope = inboxScope(roomId);
  const archive = claimedArchive(dataDir);
  const copies = knownCopies(task, artifacts, archive);
  const seen = new Map();
  let total = 0;
  for (const claim of phase.claimedEvidence.slice(0, MAX_FILES)) {
    if (artifacts.length >= 200) break; // AttemptResult 的总上限
    try {
      if (artifacts.includes(claim.ref)) continue;
      const source = candidate(root, realRoot, scope, claim.ref, readable);
      if (!source) continue;
      let id = seen.get(source.file);
      if (!id) {
        if (total + source.size > MAX_TOTAL) continue;
        total += source.size;
        const sha256 = sha256File(source.file);
        id = copies.get(sha256);
        if (!validCopy(id, source.size, sha256, archive)) {
          id = archive.saveClaimedFile(source.file, { ...source, sha256 }).id;
          copies.set(sha256, id);
        }
        seen.set(source.file, id);
      }
      if (!artifacts.includes(id)) artifacts.push(id);
      claim.artifactId = id;
    } catch {
      // 文件消失、读不到或存档失败时不登记。验收层按声明原文报告缺项，不带出主机路径。
    }
  }
}
