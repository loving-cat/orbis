/**
 * SDK 会复用同一条会话。steer / followUp 的排队承诺只属于当次执行：
 * 未送达的旧输入不能让下一次 prompt 顺带取走，已经送达的会话历史不能删。
 */
import { readForModel } from '../attachments.js';
import { log, newId } from '../util.js';
import { sessionKey } from './runner-utils.js';
import { keepSupplement } from './task-notes.js';

const turns = new WeakMap();

export function openTurnInputs(entry) {
  const turn = { writing: 0, closing: false, amends: [] };
  turns.set(entry, turn);
  return turn;
}

/** SDK 入队也会 await 输入处理器。若收尾时仍在写，复用前要换掉旧 SDK 实例。 */
export async function queueTurnInput(entry, mode, text, images) {
  const turn = turns.get(entry);
  if (turn) turn.writing++;
  try {
    return await entry.session[mode](text, images);
  } finally {
    if (turn) turn.writing--;
  }
}

export function finishTurnInputs(runner, roomId, entry) {
  const turn = turns.get(entry);
  if (!turn) return;
  turn.closing = true;
  if (turn.writing) entry.reloadPending = true;
  try {
    const { steering = [], followUp = [] } = entry.session.clearQueue?.() ?? {};
    if (!steering.length && !followUp.length) return;
    const missed = turn.amends.filter((item) => (item.mode === 'steer' ? steering : followUp).includes(item.prompt));
    if (!missed.length) return;
    runner.store.appendMessage({
      roomId, authorType: 'system', authorName: '补充', status: 'done',
      text: missed.every((item) => item.keptIn)
        ? '本轮结束前没读到补充，已记在原任务上。'
        : '本轮结束前没读到补充，未交给下一轮。如仍需要，请重新发送。',
      meta: { via: 'amend_unread', messageIds: missed.map((item) => item.messageId) },
    });
  } catch {
    entry.reloadPending = true;
    log('会话未读输入清理失败，下次使用前重建会话');
  }
}

/** 在意图判断和附件读取之前锁定目标。即使下一轮复用同一 entry，也不允许改投。 */
export function captureDmTurn(runner, roomId, botId) {
  const key = sessionKey(roomId, botId);
  const entry = runner.sessions.get(key);
  return {
    roomId, key, entry, turn: turns.get(entry), session: entry?.session, controller: entry?.turnController,
    taskRunId: entry?.managedContext?.taskRunId, epoch: runner.directDeliveryEpochs.get(roomId) ?? 0,
    duringMsgId: entry?.liveMsgId ?? null, stopping: Boolean(entry?.turnController?.signal?.aborted),
  };
}

/** 意图判定可能比原来的执行还慢，不能让已叫停的补充落进空闲时的新任务入口。 */
export function checkDmRoute(runner, target) {
  if (!target.entry || target.stopping) return;
  try {
    checkTarget(runner, target);
  } catch (err) {
    throw Object.assign(new Error('插话失败：' + err.message), { code: 'STEER_FAILED' });
  }
}

function checkTarget(runner, target) {
  const { entry, turn, controller, session, key, roomId, epoch } = target;
  if (runner.aborting.has(roomId) || (runner.directDeliveryEpochs.get(roomId) ?? 0) !== epoch || controller?.signal.aborted) {
    throw Object.assign(new Error('已终止'), { name: 'AbortError' });
  }
  if (!entry || runner.sessions.get(key) !== entry || turns.get(entry) !== turn || entry.session !== session
      || (entry.busy && entry.turnController !== controller)) throw new Error('原来的执行已结束，请重新发送补充');
  return entry.busy && !turn?.closing;
}

/** 附件准备期间正常收工，私聊靠原消息另起一次回复；受管补充不能变成独立任务。 */
export async function sendDmAmend(runner, target, { text, files, aside, mode, scope, prefix }) {
  const { roomId, entry, taskRunId, turn } = target;
  const messageId = newId('m_');
  const { promptText } = await runner.buildInput(text, files, roomId);
  checkTarget(runner, target);
  const keptIn = await keepSupplement(runner, taskRunId, {
    roomId, text, files, asked: aside, scope, messageId,
  });
  if (!checkTarget(runner, target)) {
    if (!taskRunId) return { messageId, restart: true };
    if (keptIn) return { messageId, keptIn, queued: 'kept' };
    throw new Error('原任务已结束，请检查任务卡后再发送补充');
  }
  const prompt = prefix + promptText;
  const item = { mode, prompt, messageId, keptIn };
  turn?.amends.push(item);
  const queued = await queueTurnInput(entry, mode, prompt, files.map(readForModel).filter(Boolean));
  if (queued === false || queued === 'rejected') throw new Error('会话拒绝了补充');
  if (turn?.closing && queued === 'queued') throw new Error('会话刚结束，无法确认补充是否送达');
  return { messageId, keptIn, queued };
}
