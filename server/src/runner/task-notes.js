/**
 * 用户对正在跑的任务补充的要求，记到任务自己身上。
 *
 * 为什么：以前补充只送进当时那一轮会话。那一轮没来得及看就停了、换下一段、评审打回、
 * 服务端重启，任务就照最初的目标接着做，用户说过的「不要提交」没了。
 *
 * 记在根任务的共享黑板上：负责人、成员、评审每一轮开头都会读到，任务卡上也看得见。
 * 不升版本 —— 补充不是换目标，已经做的不作废；要换目标走改版。
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { inboxPath } from '../attachments.js';
import { appendEntry, BY_USER } from '../tasks/task-blackboard.js';
import { isTerminal, STATE } from '../tasks/task-contract.js';
import { log, newId } from '../util.js';
import { saysWhatToDo } from '../work-intent.js';
import { hydrate, readRun } from './runner-utils.js';

/** 设备之间允许重复使用 requestId；旧客户端用本次发送的消息编号。 */
function noteId(scope, messageId) {
  if (!scope?.requesterId || !scope.requestId) return messageId || newId('bb_u_');
  // 不把设备标识带进黑板。稳定键只供本地按次去重。
  return 'bb_u_' + createHash('sha256').update(scope.requesterId).update('\0').update(scope.requestId).digest('hex');
}

/** 无法把新要求完整传给每一轮时停在用户可见的状态，其他任务不受影响。 */
async function pauseFullTask(runner, rootId, roomId) {
  const root = readRun(runner, rootId);
  if (!root || isTerminal(root.state)) return;
  const paused = root.state === STATE.paused_user || Boolean((await runner.taskRuntime?.onPause({ taskRunId: rootId }))?.ok);
  runner.store.appendMessage({
    roomId: roomId ?? root.owner?.departmentId ?? root.origin?.roomId, authorType: 'system', authorName: '任务', status: 'done',
    // 用户接着说「继续」时靠它认出是哪个任务
    ...(paused ? { meta: { via: 'user_stop', taskRunIds: [rootId] } } : {}),
    text: '补充要求太长或太多，这一条未记入任务。' + (paused
      ? '任务已暂停。请先说「继续」，再把要求写短一些重发，内容长就存成文件发来。'
      : '未能确认任务暂停，请立即检查任务状态。'),
  });
}

/** 把用户的一句话记到这个任务的根上。@returns {Promise<string|null>} 根任务编号；没记成是 null */
export async function noteForTask(runner, taskRunId, text, ref = '', {
  scope, messageId, roomId, attachmentIds,
} = {}) {
  const run = readRun(runner, taskRunId);
  if (!run) return null;
  const rootId = run.rootTaskId ?? run.id;
  const id = noteId(scope, messageId);
  let there = false;
  let full = false;
  try {
    const out = await runner.store.taskRuns.mutate(rootId, { mutate: (cur) => {
      if (!cur || isTerminal(cur.state)) return null;
      const next = appendEntry(cur.blackboard, { id, kind: 'constraint', text, ref, attachmentIds, authorName: BY_USER });
      full = Boolean(next.full);
      there = Boolean(next.entry);
      return next.added ? { ...cur, blackboard: next.blackboard } : null;
    } });
    if (!full) return out?.ok && there ? rootId : null;
    // 等 mutate 释放任务写锁之后再暂停。不能在锁内重入任务控制。
    await pauseFullTask(runner, rootId, roomId);
  } catch (err) {
    log('用户的要求没能记进任务：', rootId, err?.message || err);
  }
  // 群聊由原有投递回执结算；私聊会直接调用 steer，必须在这里退出。
  if (full && roomId && runner.store.getRoom(roomId)?.kind === 'dm') throw new Error('补充超出容量，未记入任务');
  return null;
}

/**
 * 送给受管执行的补充，另外记一份在任务上。普通聊天没有任务可记，返回 null。
 *
 * @param {object} p
 * @param {string} p.text 用户原话
 * @param {string[]} [p.files] 附件编号
 * @param {boolean} [p.asked] 话里的提问由旁路另行回答
 */
export async function keepSupplement(runner, taskRunId, {
  roomId, text, files = [], asked = false, scope, messageId,
}) {
  const clean = String(text ?? '').trim();
  if (!taskRunId || (clean ? !saysWhatToDo(clean) : !files.length)) return null;
  const sent = hydrate(files);
  if (sent.length !== files.length) return null;
  // 完整引用与发送时的附件编号同时保留，同名文件也能让后续执行和评审找到正确版本。
  const ref = sent.map((one) => {
    const file = inboxPath(one.id, roomId);
    return file ? path.relative(runner.config.workspace, file).replace(/\\/g, '/') : null;
  });
  if (ref.some(file => !file)) return null;
  return noteForTask(runner, taskRunId, `${clean || '补发了附件'}${asked ? '（问的部分另行回答）' : ''}`, ref.join('、'), {
    roomId, messageId, scope, attachmentIds: sent.map(one => one.id),
  });
}
