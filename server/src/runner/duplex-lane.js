/**
 * 全双工双轨旁路与消息入口分流子模块。
 *
 * 收敛：
 *   1. 实时快照构造（`collectLiveSnapshot` / `collectGroupSnapshot`），交给旁路问答（`talk-lane.js`）用；
 *   2. 统一发信分流入口（`sendUserMessage`：私聊全双工三路 / 群聊忙碌旁路问答 / 连发合并 `deliverMerged`）。
 */
import { log } from '../util.js';
import { privateUserInput } from '../privacy-history.js';
import { issuePrivateLogin } from '../private-login.js';
import { shells } from '../shells.js';
import { readForModel } from '../attachments.js';
import { anyoneWorking, deliverGroupAmend, groupAmendTarget, hasGroupWork } from './group-amend.js';
import { parseLaneKey } from './session-lanes.js';
import { modelFailure } from '../model-reply.js';
import { deliverDirectInput } from '../direct-message-delivery.js';
import { askCards } from './ask-cards.js';
import { yieldDmCompactionIfActive } from './idle-compaction.js';
import { decide as decidePoint, shouldUseJev } from '../decision-router.js';
import { asksToo, classifyBusyInputSync, DUPLEX_KIND, joinsRunningWork, routeBusyInput } from '../duplex-router.js';
import {
  buildLiveWorkSnapshot,
  formatLiveWorkSnapshotPrompt,
  buildGroupWorkSnapshot,
  formatGroupWorkSnapshotPrompt,
} from '../live-work-snapshot.js';
import { startNext, waitingRounds } from './round-queue.js';
import { hydrate, sessionKey, sleep } from './runner-utils.js';
import { controlIdleTasks, stopByMessage } from './stop-work.js';
import { settleLiveAfterInsert } from './stream-bubbles.js';
import { answerAside, ASKED_ASIDE, runTalkTurn } from './talk-lane.js';

// 旁路问答已搬到 talk-lane：这里原样转出，外层与既有测试的导入路径不变。
export {
  abortTalkFor, abortTalkInRoom, consumeSideContext, executeTalkItem, recordSideContext, restoreSideContext,
} from './talk-lane.js';

function collectLiveSnapshot(runner, roomId, botId, entry = runner.sessions.get(sessionKey(roomId, botId))) {
  const bot = runner.store.getBot(botId);
  const roomShells = shells.list({ roomId });
  const activeShells = roomShells
    .filter((s) => s.running)
    .slice(0, 3)
    .map((s) => ({
      id: s.id,
      command: s.command,
      running: s.running,
      tail: shells.output(s.id) ?? '',
    }));
  const taskId = entry?.managedContext?.taskRunId ?? null;
  let activeTaskRun = null;
  if (taskId) {
    const readRes = runner.store.taskRuns?.read?.(taskId);
    if (readRes?.status === 'found') activeTaskRun = readRes.taskRun;
  }
  const draftText = typeof entry?.liveDraft === 'function' ? entry.liveDraft() : '';
  return buildLiveWorkSnapshot({
    roomId,
    botId,
    botName: bot?.name ?? botId,
    goalText: entry?.goalText ?? '',
    workMsgId: entry?.liveMsgId ?? null,
    workStartedAt: entry?.startedAt ?? 0,
    nowMs: Date.now(),
    recentSteps: entry?.liveSteps ?? [],
    draftText,
    activeShells,
    sideNotes: entry?.turnAmends ?? [],
    activeTaskRun,
  });
}

function collectGroupSnapshot(runner, room) {
  const memberSnapshots = [];
  for (const [key, entry] of runner.sessions) {
    const { roomId, botId } = parseLaneKey(key);
    if (roomId !== room.id || !room.botIds.includes(botId) || !entry?.busy || entry.compactingOnly) continue;
    memberSnapshots.push(collectLiveSnapshot(runner, room.id, botId, entry));
  }
  return buildGroupWorkSnapshot({
    roomName: room?.name ?? room?.id ?? '',
    leadName: runner.store.getBot(room?.leadBotId)?.name ?? '',
    memberSnapshots,
    queuedCount: (runner.roundQueue.has(room?.id) ? 1 : 0) + waitingRounds(runner, room?.id).length,
  });
}

async function routeBusyMessage(runner, {
  roomId,
  botId,
  text,
  hasAttachments = false,
  duplexMode = 'auto',
  mode = 'steer',
  roomKind = 'dm',
  workSnapshot = null,
  openAsk = false,
}) {
  const askJev = async () => {
    const settings = (() => {
      try { return runner.store.decisionRoute(); } catch { return {}; }
    })();
    if (!shouldUseJev('busy-intent', settings).use) return null;
    const decision = await decidePoint('busy-intent', {
      message: text,
      goal: workSnapshot?.goalExcerpt ?? '',
      phase: workSnapshot?.phase ?? '',
    }, settings);
    if (!decision?.ok) return null;
    return {
      ok: true,
      kind: decision.values?.intent,
      confidence: decision.confidences?.intent,
      reason: decision.why,
    };
  };
  return routeBusyInput(
    {
      text,
      hasAttachments,
      explicitMode: duplexMode,
      mode,
      workSnapshot,
      roomKind,
      openAsk,
    },
    { askJev },
  );
}

/** 告诉客户端这句话怎么分的流。 */
function emitRouted(runner, { roomId, userMessage, scope, kind, decision, duringMsgId }) {
  runner.bus.emit('event', {
    t: 'duplex.routed', roomId, messageId: userMessage.id, requestId: scope?.requestId ?? null,
    kind, decidedBy: decision.decidedBy, duringMsgId: duringMsgId ?? null,
  });
}

async function replaceDmWorkTurn(runner, { roomId, botId, clean, files, userMessage, request, mode, deliveryEpoch, ready = null }) {
  await ready;
  const deadline = Date.now() + 5000;
  while (
    runner.isBusy(roomId, botId) &&
    Date.now() < deadline &&
    !runner.aborting.has(roomId) &&
    (runner.directDeliveryEpochs.get(roomId) ?? 0) === deliveryEpoch
  ) {
    await sleep(25);
  }
  if (runner.aborting.has(roomId) || (runner.directDeliveryEpochs.get(roomId) ?? 0) !== deliveryEpoch) {
    if (request?.scope) {
      runner.requestLifecycle?.close?.(request.scope, new Error('已终止'), null);
    }
    return;
  }
  const effective = mode === 'followUp' ? 'followUp' : 'steer';
  let scopeSettled = false;
  try {
    await deliverDirectInput({
      prepare: () => runner.buildInput(clean, files, roomId),
      run: async ({ promptText }) => {
        const execute = () => runner.run(roomId, botId, promptText, {
          skipUserMessage: true, attachments: files, human: true,
        });
        if (!request) return execute();
        try {
          const res = await runner.withRequestEnvelope(request, roomId, botId, execute);
          // 忙不是收口：留给排队/重试的 accepted()/catch() 去关回执
          if (res?.code !== 'SESSION_BUSY') scopeSettled = true;
          return res;
        } finally {
          void runner.drainRequestQueue(roomId, botId);
        }
      },
      getEntry: () => runner.sessions.get(sessionKey(roomId, botId)),
      isCancelled: () => runner.aborting.has(roomId)
        || (runner.directDeliveryEpochs.get(roomId) ?? 0) !== deliveryEpoch,
      queue: (session, { promptText }) => session[effective](promptText, files.map(readForModel).filter(Boolean)),
      accepted: (queued) => {
        runner.store.updateMessage(roomId, userMessage.id, {
          meta: { ...(userMessage.meta ?? {}), queued: effective, queuedState: queued ?? 'queued' },
        });
        runner.bus.emit('event', { t: 'steer.accepted', roomId, mode: effective, text: clean, messageId: userMessage.id });
        if (request?.scope) {
          scopeSettled = true;
          runner.requestLifecycle?.close?.(request.scope, null, 'answer');
        }
      },
    });
  } catch (err) {
    if (request?.scope && !scopeSettled) {
      runner.requestLifecycle?.close?.(request.scope, err, null);
    }
    if (err?.name !== 'AbortError') {
      const error = modelFailure(err).error;
      const msg = runner.store.updateMessage(roomId, userMessage.id, { status: 'error', error });
      runner.bus.emit('event', { t: 'msg.error', roomId, msgId: userMessage.id, error, msg });
    }
  }
}

/** 合并后的投递（由 MergeQueue 在静默窗口到期时调用） */
export async function deliverMerged(runner, roomId, merged) {
  const room = runner.store.getRoom(roomId);
  if (!room) return;
  const botId = room.leadBotId ?? room.botIds?.[0];
  if (!botId) return;
  const deliveryEpoch = runner.directDeliveryEpochs.get(roomId) ?? 0;
  try {
    await deliverDirectInput({
      prepare: () => runner.buildInput(merged, [], roomId),
      run: ({ promptText }) =>
        runner.run(roomId, botId, promptText, { skipUserMessage: true, attachments: [] }),
      getEntry: () => runner.sessions.get(sessionKey(roomId, botId)),
      isCancelled: () =>
        runner.aborting.has(roomId) ||
        (runner.directDeliveryEpochs.get(roomId) ?? 0) !== deliveryEpoch,
      queue: (session, { promptText }) => session.followUp(promptText),
      accepted: () => {},
    });
  } catch (err) {
    if (err?.name === 'AbortError') return;
    log(`合并消息投递失败：${err?.message ?? err}`);
  }
}

/** 用户发消息总入口（私聊 / 群聊、全双工三路分流、插话 / 合并）。 */
export async function sendUserMessage(
  runner,
  roomId,
  text,
  { mode = 'steer', attachments = [], flushMerge = true, request = null, groupScope = null, duplexMode = 'auto', askId = null } = {},
) {
  const room = runner.store.getRoom(roomId);
  if (!room) throw Object.assign(new Error('会话不存在'), { code: 'NO_ROOM' });
  const files = (attachments ?? []).filter(Boolean);
  if (!String(text ?? '').trim() && !files.length) throw Object.assign(new Error('消息为空'), { code: 'EMPTY' });
  const botId = runner.targetBotFor(room);
  if (!botId) throw Object.assign(new Error('这个会话里没有 bot'), { code: 'NO_BOT' });
  const bot = runner.store.getBot(botId);
  if (request) {
    runner.assertRequestEnvelope(request);
    if (room.kind === 'group') throw Object.assign(new Error('群聊暂不支持首次接单请求'), { code: 'REQUEST_GROUP_UNSUPPORTED' });
  }
  ({ text, request, groupScope } = privateUserInput({
    runner, room, roomId, botId, text, files, flushMerge, request, groupScope, issue: issuePrivateLogin,
  }));
  const clean = text.trim();
  const cards = askCards(runner, roomId, clean, askId);
  // 叫停、继续只有这一个出口；停完要做别的，就按这句话重新开始一轮
  const control = {
    room, bot, clean, attachments: files, scope: request?.scope ?? groupScope ?? null,
    restart: (userMessage, { instead = null, ready = null } = {}) => (room.kind === 'group'
      ? startNext(runner, roomId, { text: instead?.text ?? clean, files: instead?.files ?? files, ready })
      : void replaceDmWorkTurn(runner, {
          roomId, botId, clean, files, userMessage, request, mode, ready, deliveryEpoch: runner.directDeliveryEpochs.get(roomId) ?? 0,
        })),
  };
  const idle = runner.fullDuplexEnabled && !cards.picked && (duplexMode === 'auto' || duplexMode === DUPLEX_KIND.abortReplace)
    ? controlIdleTasks(runner, control) : null;
  if (idle) return idle;
  // ---------------------------------------------------------------- 私聊忙碌：全双工三路分流 / 兼容队列
  if (room.kind !== 'group' && runner.isBusy(roomId, botId) && !yieldDmCompactionIfActive(runner, roomId, botId)) {
    const snapshot = runner.fullDuplexEnabled ? collectLiveSnapshot(runner, roomId, botId) : null;
    const decision = runner.fullDuplexEnabled
      ? await routeBusyMessage(runner, {
          roomId,
          botId,
          text: clean,
          hasAttachments: files.length > 0,
          // 在回答卡片：交给正在干的那一轮，哪怕选项叫「取消」、写的是个问句
          duplexMode: cards.picked && duplexMode === 'auto' ? DUPLEX_KIND.amend : duplexMode,
          mode,
          roomKind: 'dm',
          workSnapshot: snapshot,
        })
      : { kind: DUPLEX_KIND.amend, decidedBy: 'rules', confidence: 1, reason: 'duplex_disabled' };

    if (runner.isBusy(roomId, botId)) {
      const entry = runner.sessions.get(sessionKey(roomId, botId));
      const duringMsgId = snapshot?.workMsgId ?? entry?.liveMsgId ?? null;

      if (runner.fullDuplexEnabled && decision.kind === DUPLEX_KIND.sideReply) {
        runner.aborting.delete(roomId);
        const userMessage = runner.store.appendMessage({
          roomId,
          authorType: 'user',
          authorName: '我',
          text: clean,
          status: 'done',
          meta: {
            duplex: DUPLEX_KIND.sideReply,
            decidedBy: decision.decidedBy,
            duringMsgId,
            ...(request ? { requestId: request.scope.requestId } : {}),
          },
          attachments: hydrate(files),
        });
        emitRouted(runner, { roomId, userMessage, scope: request?.scope, kind: DUPLEX_KIND.sideReply, decision, duringMsgId });
        void runTalkTurn(runner, {
          roomId, botId, userMessage, cleanText: clean, duringMsgId, scope: request?.scope ?? null,
          snapshotPrompt: formatLiveWorkSnapshotPrompt(snapshot),
        });
        return { userMessage, bot, duplex: DUPLEX_KIND.sideReply, scopeHandled: Boolean(request?.scope) };
      }

      if (runner.fullDuplexEnabled && decision.kind === DUPLEX_KIND.abortReplace) {
        return stopByMessage(runner, { ...control, decision, duringMsgId });
      }

      // ★ 正在退出中的旧轮不能再塞 steer：它已经 abort 了，steer 进去会跟着旧会话
      //   一起消失（用户以为发出去了）。等它退出后，用这句话起一个干净的新轮。
      if (runner.fullDuplexEnabled && entry?.turnController?.signal?.aborted) {
        runner.aborting.delete(roomId);
        const userMessage = runner.store.appendMessage({
          roomId, authorType: 'user', authorName: '我', text: clean, status: 'done', attachments: hydrate(files),
          meta: { duplex: DUPLEX_KIND.amend, decidedBy: decision.decidedBy, ...(request ? { requestId: request.scope.requestId } : {}) },
        });
        cards.settle();
        emitRouted(runner, { roomId, userMessage, scope: request?.scope, kind: DUPLEX_KIND.amend, decision, duringMsgId });
        control.restart(userMessage);
        return { userMessage, bot, duplex: DUPLEX_KIND.amend, scopeHandled: Boolean(request?.scope) };
      }

      if (request && runner.taskIntakeEnabled && !runner.fullDuplexEnabled) {
        const userMessage = runner.store.appendMessage({
          roomId, authorType: 'user', authorName: '我', text: clean, status: 'done',
          meta: { queued: 'request', requestId: request.scope.requestId },
          attachments: hydrate(files),
        });
        cards.settle({ busy: true });
        runner.enqueueRequest(roomId, { request, text: clean, files, messageId: userMessage.id });
        runner.bus.emit('event', {
          t: 'request.queued', roomId, requestId: request.scope.requestId,
          requesterId: request.scope.requesterId, messageId: userMessage.id,
        });
        return { userMessage, bot, queued: true, requestId: request.scope.requestId };
      }

      // ★ 上一轮 terminate 留下的 aborting 只属于上一轮：新的一句话是新一轮，
      //   不清掉会在这里直接抛「插话失败：已终止」（真机：终止后怎么插话都不进去）。
      runner.aborting.delete(roomId);
      if (!entry?.session) {
        throw Object.assign(new Error('会话还没就绪，稍后再发'), { code: 'NOT_READY' });
      }
      const effective = mode === 'followUp' ? 'followUp' : 'steer';
      const aside = runner.fullDuplexEnabled && asksToo({ decision, text: clean });
      let queued;
      try {
        const { promptText } = await runner.buildInput(clean, files, roomId);
        if (runner.aborting.has(roomId)) throw Object.assign(new Error('已终止'), { name: 'AbortError' });
        queued = await entry.session[effective](aside ? `${ASKED_ASIDE}\n${promptText}` : promptText, files.map(readForModel).filter(Boolean));
      } catch (err) {
        throw Object.assign(new Error(`插话失败：${modelFailure(err).error}`), { code: 'STEER_FAILED' });
      }
      if (entry.turnAmends) entry.turnAmends.push(clean.slice(0, 160));
      const userMessage = runner.store.appendMessage(
        {
          roomId,
          authorType: 'user',
          authorName: '我',
          text: clean,
          status: 'done',
          meta: {
            queued: effective,
            queuedState: queued ?? 'queued',
            ...(runner.fullDuplexEnabled ? {
              duplex: DUPLEX_KIND.amend,
              decidedBy: decision.decidedBy,
              duringMsgId: entry.liveMsgId ?? null,
            } : {}),
            ...(request ? { requestId: request.scope.requestId } : {}),
          },
          attachments: hydrate(files),
        },
        {},
      );
      runner.bus.emit('event', {
        t: 'steer.accepted',
        roomId,
        mode: effective,
        text: clean,
        messageId: userMessage.id,
      });
      cards.settle({ busy: true });
      // ★ 不管全双工开没开，在途气泡都要安置到插话之后（P0-2）。
      //
      //   以前全双工开着就完全跳过这一步（为了 FD-0「不挪已写出的文字」），
      //   结果连**空占位**（还在思考、一个字没写）也不挪 —— 于是回复排到了
      //   用户插话的上面。现在交给 settleLiveAfterInsert 按“有没有正文”分流。
      settleLiveAfterInsert(runner, { roomId, entry, userMessage });
      if (runner.fullDuplexEnabled) {
        emitRouted(runner, { roomId, userMessage, scope: request?.scope, kind: DUPLEX_KIND.amend, decision, duringMsgId: entry.liveMsgId });
      }
      if (aside) {
        answerAside(runner, { roomId, botId, userMessage, cleanText: clean, files, snapshotPrompt: formatLiveWorkSnapshotPrompt(snapshot), duringMsgId });
      }
      if (request?.scope) {
        runner.requestLifecycle?.close?.(request.scope, null, 'answer');
      }
      return {
        userMessage,
        bot,
        steered: effective,
        ...(runner.fullDuplexEnabled ? { duplex: DUPLEX_KIND.amend } : {}),
        scopeHandled: Boolean(request?.scope),
      };
    }
  }

  // 群聊补充不能因意图识别或附件读取期间换轮，落到下一位执行者或触发整轮中断。
  const explicitAmend = duplexMode === DUPLEX_KIND.amend || (duplexMode === 'auto' && mode === 'followUp');
  if (room.kind === 'group' && (explicitAmend || (runner.fullDuplexEnabled && hasGroupWork(runner, roomId)))) {
    const target = groupAmendTarget(runner, room, room.leadBotId ?? bot.id, clean);
    const groupSnap = collectGroupSnapshot(runner, room);
    // 带附件的进度提问也只读，不能被 has_attachments 的默认 amend 当成新活打断群轮。
    const query = files.length && clean
      ? classifyBusyInputSync({ text: clean, explicitMode: duplexMode, mode, roomKind: 'group' }) : null;
    const decision = query?.kind === DUPLEX_KIND.sideReply ? query : await routeBusyMessage(runner, {
      roomId,
      botId,
      text: clean,
      hasAttachments: files.length > 0,
      duplexMode,
      mode,
      roomKind: 'group',
      workSnapshot: groupSnap.members[0] ?? null,
      openAsk: cards.open,
    });
    if (runner.fullDuplexEnabled && decision.kind === DUPLEX_KIND.abortReplace) {
      return stopByMessage(runner, { ...control, decision, duringMsgId: groupSnap.members[0]?.workMsgId ?? null });
    }
    const duringMsgId = groupSnap.members[0]?.workMsgId ?? null;
    if (joinsRunningWork({ decision, text: clean, direct: target?.direct }) && (explicitAmend || target || anyoneWorking(runner, roomId))) {
      const aside = runner.fullDuplexEnabled && asksToo({ decision, text: clean });
      const out = await deliverGroupAmend(runner, {
        room, bot, target, text, files, mode, groupScope, decision, settleLiveAfterInsert, aside,
      });
      if (aside && !out.duplicate) {
        answerAside(runner, {
          roomId, botId, userMessage: out.userMessage, cleanText: clean, files, snapshotPrompt: formatGroupWorkSnapshotPrompt(groupSnap), duringMsgId,
        }, out.amendStatus);
      }
      return out;
    }
    if (decision.kind === DUPLEX_KIND.sideReply) {
      const userMessage = runner.store.appendMessage({
        roomId,
        authorType: 'user',
        authorName: '我',
        text: clean,
        status: 'done',
        meta: {
          duplex: DUPLEX_KIND.sideReply,
          decidedBy: decision.decidedBy,
          ...(groupScope ? { requestId: groupScope.requestId } : {}),
        },
        attachments: hydrate(files),
      });
      emitRouted(runner, { roomId, userMessage, scope: groupScope, kind: DUPLEX_KIND.sideReply, decision, duringMsgId });
      void runTalkTurn(runner, {
        roomId,
        botId,
        userMessage,
        cleanText: clean,
        files,
        snapshotPrompt: formatGroupWorkSnapshotPrompt(groupSnap),
        duringMsgId,
        scope: groupScope ?? null,
      });
      return {
        userMessage,
        bot,
        group: true,
        duplex: DUPLEX_KIND.sideReply,
        scopeHandled: Boolean(groupScope),
      };
    }
  }

  // 群里没有明说停下，就不打断正在干的：能马上开始就开始，否则排在后面并告诉用户
  const working = room.kind === 'group' && hasGroupWork(runner, roomId);
  runner.aborting.delete(roomId);
  const userMessage = runner.store.appendMessage({
    roomId,
    authorType: 'user',
    authorName: '我',
    text: clean,
    status: 'done',
    attachments: hydrate(files),
  });

  cards.settle();
  if (room.kind === 'group') {
    runner.dispatchGroupRound(roomId, clean, files, {
      patient: runner.fullDuplexEnabled, messageId: working ? userMessage.id : null,
    }).catch((err) => log('runRound 异常：', err?.stack || err));
  } else {
    if (!runner.isBusy(roomId, botId) && !files.length && !flushMerge) {
      runner.mergeQueue.push(roomId, clean);
      return { userMessage, bot, group: false, merging: true };
    }
    if (flushMerge && runner.mergeQueue.hasPending(roomId)) {
      runner.mergeQueue.push(roomId, clean);
      await runner.mergeQueue.flushAll();
      return { userMessage, bot, group: false, merging: false };
    }

    const effective = mode === 'followUp' ? 'followUp' : 'steer';
    const deliveryEpoch = runner.directDeliveryEpochs.get(roomId) ?? 0;
    let scopeSettled = false;
    deliverDirectInput({
      prepare: () => runner.buildInput(clean, files, roomId),
      run: async ({ promptText }) => {
        const execute = () => runner.run(roomId, botId, promptText, { skipUserMessage: true, attachments: files, human: true });
        if (!request) return execute();
        try {
          const res = await runner.withRequestEnvelope(request, roomId, botId, execute);
          if (res?.code !== 'SESSION_BUSY') scopeSettled = true;
          return res;
        } finally {
          void runner.drainRequestQueue(roomId, botId);
        }
      },
      getEntry: () => runner.sessions.get(sessionKey(roomId, botId)),
      isCancelled: () => runner.aborting.has(roomId)
        || (runner.directDeliveryEpochs.get(roomId) ?? 0) !== deliveryEpoch,
      queue: (session, { promptText }) => session[effective](promptText, files.map(readForModel).filter(Boolean)),
      accepted: (queued) => {
        runner.store.updateMessage(roomId, userMessage.id,
          { meta: { ...(userMessage.meta ?? {}), queued: effective, queuedState: queued ?? 'queued' } });
        runner.bus.emit('event', { t: 'steer.accepted', roomId, mode: effective, text: clean, messageId: userMessage.id });
        // ★ 竞态路径同样要安置（原来只在全双工关闭时做）。
        settleLiveAfterInsert(runner, {
          roomId,
          entry: runner.sessions.get(sessionKey(roomId, botId)),
          userMessage,
        });
        if (request?.scope) {
          scopeSettled = true;
          runner.requestLifecycle?.close?.(request.scope, null, 'answer');
        }
      },
    }).catch((err) => {
      if (request?.scope && !scopeSettled) {
        runner.requestLifecycle?.close?.(request.scope, err, null);
      }
      const error = modelFailure(err).error;
      const msg = runner.store.updateMessage(roomId, userMessage.id, { status: 'error', error });
      runner.bus.emit('event', { t: 'msg.error', roomId, msgId: userMessage.id, error, msg });
    });
  }
  return { userMessage, bot, group: room.kind === 'group' };
}
