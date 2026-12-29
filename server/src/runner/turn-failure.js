/**
 * 单轮失败收尾子模块（纯搬迁自 turn-executor.js 的 catch 块，行为零变化）。
 *
 * 为什么切出来：turn-executor.js 的 catch 块把「失败分类 / 续段收口 / 气泡更新 /
 * 诊断与统计记录」四件事写在同一段 160 行里，同时贴着 1350 行预算。搬出来只做
 * 位置移动：判断顺序、日志文案、meta 字段、返回值形状全部逐字保留，调用方
 * （`runWithLease`）只负责把本地上下文装进一个对象、再把三个被写的变量接回去。
 *
 * 三条不变量（改这里之前先读）：
 *   1. `userCancelled` 只认「用户/房间真的取消」，`model-idle` / 软截止的 abort 不算；
 *   2. 步数上限 / 派活收口 / 单次超时 / 软截止硬中断走同一段「让出续段」，四者的
 *      优先级顺序与认证 kind 顺序一致，别调换；
 *   3. 失败分类只在「抛异常」这条路补计，`responseFailure` 已经在 message_end 计过。
 */
import { log } from '../util.js';
import {
  formatFailureDetail, modelFailure, withModelHint,
} from '../model-reply.js';
import { resolveIdleFailure } from './model-idle.js';
import { recordFailure } from '../diagnostics-log.js';
import { isRecoverableFailure } from '../retry-policy.js';
import { endedByOf } from '../run-stats.js';
import { extractContinuation } from '../turn-continuation.js';
import { applyPendingReseat, settleRunningSteps, settleTurnExit } from './stream-bubbles.js';
import { hardCapToolHint } from './turn-slicing.js';
import { artifactPathsOf } from './turn-injection.js';

/**
 * 处理一轮的失败收尾。
 *
 * @param {unknown} err 抛出的异常（可能是 abort / 模型失败 / 上游错误）
 * @param {object} ctx 本地上下文：runner / roomId / botId / botMsg / draft 等（见下方解构）
 * @returns {{ attempt: object, continuationPlan: object|null, nextBeforeFiles: object|null, turnSucceeded: boolean }}
 *   返回值里的 `continuationPlan` / `nextBeforeFiles` / `turnSucceeded` 需要调用方写回本地变量
 *   （`finally` 里据此决定要不要自动续段）。
 */
export function handleTurnFailure(err, ctx) {
  const {
    runner, roomId, botId, bot, groupTurn, botMsg, draft, timedOut, idle, entry,
    turnController, responseFailure, started, meter, timing, steps, usage, stepCapHit,
    toolCalls, isManaged, autoContinueOn, leadDispatch, claimOrder, beforeFiles, afterFiles,
    collectedArtifacts, taskRunId, attemptIndex, modelOverride, retryManaged, hardCapToolStreak,
    getAfterFiles,
    withAttempt, changes,
  } = ctx;
  let continuationPlan = ctx.continuationPlan ?? null;
  let nextBeforeFiles = ctx.nextBeforeFiles ?? null;
  let turnSucceeded = false;
  const result = (attempt) => ({
    attempt, continuationPlan, nextBeforeFiles, turnSucceeded,
  });

  // ★ 区分「用户/房间真的取消」与「我们自己为 model-idle / 软截止 abort」：
  //   后者不是取消 —— 按取消处理会让 model-idle 不重试、还给用户弹「已终止」。
  const userCancelled = runner.aborting.has(roomId)
    || (turnController?.signal?.aborted === true && !timedOut && idle?.fired !== true && !entry.stallNotified);
  let failure = userCancelled ? modelFailure(turnController?.signal?.reason ?? { name: 'AbortError' })
    : responseFailure ?? modelFailure(err);
  failure = resolveIdleFailure(idle, userCancelled, failure) ?? failure;
  // 初始化阶段（建气泡之前）就炸了：也要落一条错误气泡，busy 交给 finally 归还。
  if (!botMsg) {
    const text = withModelHint(failure.error, runner.store.getBot(botId)?.model || runner.modelLabel?.() || '');
    const row = runner.store.appendMessage({
      roomId, authorType: 'bot', authorId: bot?.id ?? botId, authorName: bot?.name ?? botId,
      text: '', status: 'error', error: text,
    });
    runner.bus.emit('event', { t: 'msg.error', roomId, msgId: row.id, error: text, msg: row });
    return result(withAttempt({ ok: false, text: '', ms: Date.now() - started, error: text, messageId: row.id }, {}));
  }
  const current = runner.store.getMessage(roomId, botMsg.id);
  let message = failure.aborted && (current?.error === '已按你的要求终止' || (current?.status === 'error' && current?.error))
    ? current.error
    : withModelHint(failure.error, runner.store.getBot(botId)?.model || runner.modelLabel?.() || '');
  const partial = draft ? draft.partialText() : '';
  const interruptPartial = draft ? draft.interruptText() : '';
  const sysAbort = timedOut || failure.timedOut === true || idle?.fired === true
    || entry.stallNotified === true || current?.status === 'error';
  // ★ 已保留正文（meta.interrupted）或用户取消时已有正文：绝不覆写回 aborted；硬超时/心跳断/报错必须保持 error
  const preserved = !sysAbort && (current?.meta?.interrupted === true || (userCancelled && interruptPartial !== ''));
  const keepAborted = userCancelled && current?.status === 'aborted';
  // ★ 单次请求超时（≠轮次墙钟、也≠model-idle 真停滞）：做了 47 步只因最后一步超时就整轮记死
  //   等于成果全丢。有产出时让它「让出续段」；model-idle 仍如实报（endedBy 有人消费）。
  const timeoutYield = failure.timedOut === true && !timedOut && idle?.fired !== true
    && !keepAborted && !userCancelled && !isManaged && autoContinueOn
    && (toolCalls > 0 || Boolean(partial.trim()));
  // ★ 软截止的硬中断：**不是**模型故障。有实际进展就复用「让出续段」接着跑；
  //   受管 / 关了续段 / 零产出时落到下面如实报错（kind 仍是 slice-hard-cap）。
  const sliceHardCap = failure.sliceHardCap === true;
  // ★ 硬中断时**工具还在跑**（前台 dev server / watch / 等输入）单独一档：
  //   这类命令每一段都会跑满，按原逻辑会一路续到 autoContinueMax（私聊 ~6h / 群聊 15 段）。
  //   所以只给一次续段机会，并在续段 prompt 里明确要求改用 run_background；第二次再跑满就停。
  const hardCapTools = sliceHardCap && failure.toolsActive === true;
  const hardCapStreak = Math.max(0, Number(hardCapToolStreak) || 0);
  const hardCapStopped = hardCapTools && hardCapStreak >= 1;
  if (hardCapStopped) {
    const mins = Math.max(1, Math.round((Number(failure.elapsedSec) || 0) / 60));
    message = `命令连续两次跑满单段上限（每次约 ${mins} 分钟）仍未结束，已停止这一段。`
      + '这通常是长驻进程（dev server / watch / 等输入）被放在前台执行；改用 run_background 放到后台运行即可。';
  }
  // ★ 不能用 cancelled()：硬中断就是我们自己 abort 的（signal 已 aborted），
  //   用它判断会让这条分支永远走不到。只排除「用户/房间真的要求终止」。
  // ★ 工具还在跑本身就是"有进展"的证据：第一条前台长命令跑满时 toolCalls 可能还是 0
  //   （那个工具没结束就没有 tool_execution_end），不能因此把它判成零产出。
  const sliceContinue = sliceHardCap && !hardCapStopped && !isManaged && autoContinueOn && !runner.aborting.has(roomId)
    && !keepAborted && (toolCalls > 0 || Boolean(partial.trim()) || hardCapTools);
  const dispatchSettled = leadDispatch?.isSettled?.() === true;
  if (stepCapHit || dispatchSettled || timeoutYield || sliceContinue) {
    // ★ 步数到上限 / 负责人派活后又自转到被打断（dispatch-settle）共用这段：
    //   派活收口必须立刻以 done 落进群聊，编排器才能解析 @ 唤醒被派的同事。
    const dispatchSettle = dispatchSettled;
    settleRunningSteps(steps, sliceContinue ? '这一段跑满上限，自动续段继续'
      : timeoutYield ? '单次请求超时，自动续段继续' : dispatchSettle ? '已发出派活，等待同事响应' : '步数到上限，这一步没有返回结果');
    // 步数硬上限：受管由推进器按「让出」续跑；非受管（没关续段的）自动接着跑下一段
    const capContinue = sliceContinue || (!dispatchSettle && !isManaged && autoContinueOn && !userCancelled);
    // ★ 只有「硬中断且工具还在跑」这一种续段带提示与计数；其它续段不带，下一次自动归零。
    if (capContinue) {
      continuationPlan = {
        reason: sliceContinue || timeoutYield ? 'time' : 'steps',
        ...(hardCapTools && sliceContinue
          ? { hardCapToolStreak: 1, prompt: hardCapToolHint(failure.elapsedSec) } : {}),
      };
    }
    const capChanged = changes();
    const capPartial = extractContinuation(partial).text;
    const groupInternal = Boolean(groupTurn && (isManaged || capContinue || dispatchSettle));
    const groupUserFacing = Boolean(groupTurn && !groupInternal);
    const capSettled = settleTurnExit({
      store: runner.store, bus: runner.bus, roomId, botId, msgId: botMsg.id, groupTurn,
      continuing: isManaged || capContinue, artifacts: collectedArtifacts.length, steps, usage,
      hasVisibleText: Boolean(capPartial),
      text: (isManaged || capContinue || dispatchSettle) ? capPartial : `${capPartial || '（这一轮先收住）'}\n\n_（已达到本轮步数上限，回复「继续」可接着做）_`,
      // ★ afterFiles 必须取「changes() 刚拍完的那一份」：按值传进来的是调用前的旧值
      claimOrder: capPartial ? claimOrder : null, beforeFiles,
      afterFiles: getAfterFiles?.() ?? afterFiles, continuationPlan,
      meta: {
        ...(botMsg.meta ?? {}),
        ...(capChanged ? { changed: capChanged } : {}),
        ...(groupInternal ? { groupInternal: true } : {}),
        ...(groupUserFacing ? { groupUserFacing: true } : {}),
      },
    });
    nextBeforeFiles = capSettled.nextBeforeFiles;
    runner.recordRun({ roomId, botId, startedAt: started, ok: true, usage: meter.snapshot(),
      taskRunId, attemptIndex, sdkRetries: meter.retries, timing, modelOverride,
      kind: sliceContinue ? 'slice-hard-cap' : timeoutYield ? 'request-timeout' : dispatchSettle ? 'dispatch-settle' : 'step-cap',
    });
    // 轮数到上限也算"跑完了"（真实落出了回复），只是被收住 —— 照样可以评估
    turnSucceeded = true;
    return {
      ...result(withAttempt({
        ok: true, text: capPartial, ms: Date.now() - started,
        ...capSettled.tail,
        work: { files: Number(capChanged?.total ?? 0), tools: toolCalls },
      }, {
        usage: meter.snapshot(), artifacts: artifactPathsOf(collectedArtifacts), stepCapHit: !dispatchSettle && !timeoutYield,
      })),
      groupInternal,
    };
  }
  const changedOnce = changes();
  const recoverable = retryManaged && !keepAborted && !userCancelled
    && isRecoverableFailure({ error: message, status: failure.status ?? null });
  // ★ 报错 / 中止 / 待重试：最后一个工具不会有 tool_execution_end，
  //   不收敛就会留下一条永远「正在干活…」的气泡（客户端 isLive 只是第二道闸）。
  settleRunningSteps(steps, recoverable ? '本轮要在重试，这一步没有返回结果' : '本轮中断，这一步没有结果');
  // 插话后还没等到下一次 message_start 就出错。把原来的半句留在原气泡，
  // 用正常换条流程为用户留一个可见的错误，不让它继续跟着派活进度折叠。
  const pending = entry.pendingReseat;
  const split = pending?.oldMsgId === botMsg.id && !userCancelled
    && (current?.meta?.progress === true || current?.meta?.dispatchId);
  const failureBubble = split ? applyPendingReseat({
    store: runner.store, roomId, entry, botMsgId: botMsg.id, bot, bus: runner.bus, log,
    render: () => partial || pending.previousText || current.text,
    resetDraft: () => draft?.reset(),
    steps, meta: current.meta,
  }) : null;
  const target = failureBubble ?? botMsg;
  const msg = runner.store.updateMessage(
    roomId,
    target.id,
    {
      text: failureBubble ? '' : preserved
        ? (interruptPartial || current?.text || partial || '')
        : recoverable ? (partial || '接口临时不稳定，正在重试…')
          : partial || (groupTurn ? '' : draft.brokenText()), // 私聊里已经给用户看过的字留着
      status: preserved ? 'done' : keepAborted ? 'aborted' : (recoverable ? 'retrying' : 'error'),
      error: preserved || recoverable ? null : message,
      steps: failureBubble ? [] : steps,
      usage,
      meta: {
        ...(target.meta ?? {}),
        ...(changedOnce ? { changed: changedOnce } : {}),
        ...(recoverable ? { retrying: true } : {}),
        ...(recoverable ? { retryPlaceholder: !partial } : {}),
        ...(preserved ? { interrupted: true } : {}),
      },
    },
    { silent: true },
  );
  runner.bus.emit('event', {
    t: preserved || keepAborted || recoverable ? 'msg.updated' : 'msg.error',
    roomId,
    msgId: target.id,
    error: message,
    msg,
  });
  // ★ 真实上游原因优先取 responseFailure 上的 detail：`message_end` 报 error 时抛出的
  //   只是给人看的那句话，没有上游原文 —— 以前 detail/log 都只剩「接口详情已隐藏」，
  //   用户照提示去看日志还是那句。现在两条路都带脱敏 detail。
  const diagDetail = responseFailure?.detail || failure.detail || formatFailureDetail(err);
  const diagCode = responseFailure?.code || err?.code || err?.cause?.code || '';
  log(`模型本轮出错：${message}${diagDetail ? ` [${diagDetail}]` : ''}`);
  recordFailure(runner.diagnostics ?? null, {
    phase: 'turn',
    roomId,
    roomName: runner.store.getRoom(roomId)?.name ?? '',
    botId: bot.id,
    botName: bot.name,
    model: runner.store.getBot(botId)?.model || runner.modelLabel?.() || '',
    status: failure.status ?? null,
    code: diagCode,
    summary: message,
    detail: diagDetail,
    ms: Date.now() - started,
  });
  // 失败分类：`responseFailure` 已经在 message_end 计过（auth/quota/aborted/model），
  // 只有"抛出来的异常"这一条路还没计 —— 补上，否则 failKinds 永远只有 sdk-retry。
  // ★ 软截止硬中断**不是**上游超时：它会在 turn-executor 里把 timedOut 置 true，
  //   如果照旧算 stall，就会既记一次假失败、又让 endedBy 判成超时（还可能进熔断）。
  const stalled = !sliceHardCap && (timedOut || failure.timedOut === true);
  const wasAborted = !stalled && (keepAborted || failure.aborted === true);
  if (!responseFailure) {
    timing?.countFail(sliceHardCap ? 'slice-hard-cap' : idle?.fired ? 'model-idle' : stalled ? 'stall' : wasAborted ? 'abort'
      : failure.auth ? 'auth' : failure.quota ? 'quota'
        : recoverable ? 'transient' : 'error');
  }
  runner.recordRun({
    roomId, botId, startedAt: started, ok: false, usage: meter?.snapshot?.() ?? null,
    taskRunId, attemptIndex, sdkRetries: meter?.retries ?? 0, timing, modelOverride,
    kind: sliceHardCap ? 'slice-hard-cap' : idle?.fired ? 'model-idle' : (recoverable ? 'retrying' : 'error'),
    // kind 保持兼容（外面还在按它判 retrying/error），真实结局单独给它
    endedBy: endedByOf({
      ok: false,
      kind: sliceHardCap ? 'slice-hard-cap' : idle?.fired ? 'model-idle' : (recoverable ? 'retrying' : 'error'),
      timedOut: stalled,
      aborted: wasAborted,
      auth: failure.auth === true,
      quota: failure.quota === true,
    }),
  });
  const outcome = result(withAttempt({
    ok: false,
    text: partial,
    ms: Date.now() - started,
    error: message,
    status: failure.status ?? null,
    messageId: target.id,
  }, {
    cancelled: (userCancelled || keepAborted) && !timedOut,
    aborted: failure.aborted === true && !timedOut,
    timedOut: !sliceHardCap && (timedOut || failure.timedOut === true),
    usage: meter?.snapshot?.() ?? null,
    artifacts: artifactPathsOf(collectedArtifacts),
  }));
  if (failureBubble) outcome.failureBubble = failureBubble;
  return outcome;
}
