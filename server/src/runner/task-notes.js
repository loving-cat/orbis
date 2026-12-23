/**
 * 用户对正在跑的任务补充的要求，记到任务自己身上。
 *
 * 为什么：以前补充只送进当时那一轮会话。那一轮没来得及看就停了、换下一段、评审打回、
 * 服务端重启，任务就照最初的目标接着做，用户说过的「不要提交」没了。
 *
 * 记在根任务的共享黑板上：负责人、成员、评审每一轮开头都会读到，任务卡上也看得见。
 * 不升版本 —— 补充不是换目标，已经做的不作废；要换目标走改版。
 */
import path from 'node:path';
import { inboxPath } from '../attachments.js';
import { appendEntry, BY_USER } from '../tasks/task-blackboard.js';
import { isTerminal } from '../tasks/task-contract.js';
import { log } from '../util.js';
import { saysWhatToDo } from '../work-intent.js';
import { hydrate, readRun } from './runner-utils.js';

/** 把用户的一句话记到这个任务的根上。@returns {Promise<string|null>} 根任务编号；没记成是 null */
export async function noteForTask(runner, taskRunId, text, ref = '') {
  const run = readRun(runner, taskRunId);
  if (!run) return null;
  const rootId = run.rootTaskId ?? run.id;
  let there = false;
  try {
    const out = await runner.store.taskRuns.mutate(rootId, { mutate: (cur) => {
      if (!cur || isTerminal(cur.state)) return null;
      const next = appendEntry(cur.blackboard, { kind: 'constraint', text, ref, authorName: BY_USER });
      there = Boolean(next.entry);
      return next.added ? { ...cur, blackboard: next.blackboard } : null;
    } });
    return out?.ok && there ? rootId : null;
  } catch (err) {
    log('用户的要求没能记进任务：', rootId, err?.message || err);
    return null;
  }
}

/**
 * 送给受管执行的补充，另外记一份在任务上。普通聊天没有任务可记，返回 null。
 *
 * @param {object} p
 * @param {string} p.text 用户原话
 * @param {string[]} [p.files] 附件编号
 * @param {boolean} [p.asked] 话里的提问已经由旁路另外回答
 */
export async function keepSupplement(runner, taskRunId, { roomId, text, files = [], asked = false }) {
  const clean = String(text ?? '').trim();
  if (!taskRunId || (clean ? !saysWhatToDo(clean) : !files.length)) return null;
  const sent = hydrate(files);
  // 文档在工作目录里有一份，后面的轮次能自己去读；图片只能看当时那一次
  const ref = sent.map((one) => {
    const file = one.kind === 'image' ? null : inboxPath(one.id, roomId);
    return file ? path.relative(runner.config.workspace, file).replace(/\\/g, '/') : one.name;
  }).join('、');
  return noteForTask(runner, taskRunId, `${clean || '补发了附件'}${asked ? '（问的部分已经另外答过）' : ''}`, ref);
}
