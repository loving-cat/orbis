/**
 * 气泡收尾与「换条」的落库逻辑（从 `turn-executor.js` 抽出的自包含部分）。
 *
 * ## 为什么单独一个文件
 *
 * 这两段是单轮执行里**唯一**直接操作消息气泡的收尾逻辑，彼此自包含、
 * 不依赖执行主干的任何闭包变量。它们把 `turn-executor` 撑到了行预算边缘
 * （C3/C4 之后还要往里加东西），抽出来是为了给后续接线留空间 ——
 * 同时从 `turn-executor.js` 原样 re-export，外部导入 100% 兼容。
 *
 * ## 各自的职责
 *
 * · `settleRunningSteps`：把残留的 `running` 步骤收敛成 `error`；
 * · `settleLiveAfterInsert`：用户插话后，把在途气泡挪到那句话下面，或标记「换条」；
 * · `applyPendingReseat`：把「换条」请求执行掉（封口旧气泡、按需新建下一个）；
 * · `finishOrSilenceTurnBubble`：结算本轮气泡（自动续段时静默删掉占位，不刷「这一段用完了」）。
 */
import { DUPLEX_KIND, hasVisibleBody } from '../duplex-router.js';
import { shouldSilenceContinuationBubble } from '../turn-continuation.js';
import { mentionsPeerMember } from './turn-slicing.js';
import { baseBotIdOfKey } from './session-keys.js';
import { log } from '../util.js';

/**
 * 把残留的 `running` 步骤收敛成 `error`（Mac 实机 UX-1）。
 *
 * 模型报错 / 被中止 / 命中步数上限 / 换条封口时，最后一个工具可能**没有**
 * `tool_execution_end`（SDK 抛错、进程被杀、用户中断）。这些步骤会以
 * `status: 'running'` 落库，客户端就一直显示「正在干活…」—— 用户看到一条
 * 永远不动的气泡，重开历史也还是转圈。
 *
 * @param {Array<object>} steps 就地修改（调用方拿到的就是要落库的那个数组）
 * @param {string} reason 写进 `step.error`
 * @returns {Array<object>}
 */
export function settleRunningSteps(steps, reason = '这一步没有返回结果（本轮已结束）') {
  if (!Array.isArray(steps)) return steps;
  const now = Date.now();
  for (const step of steps) {
    if (step?.status !== 'running') continue;
    step.status = 'error';
    step.error = reason;
    step.durationMs = Math.max(0, now - Number(step.startedAt ?? now));
  }
  return steps;
}

/**
 * 工作被叫停时，把这些 Bot 正在写的气泡收好。旁路问答的气泡由旁路自己收。
 *
 * ★ 已经吐出来的正文不许跟着气泡一起消失（App 会把 aborted 整条藏掉）：
 *   从会话拿 liveDraft，pushDelta 有 80ms 节流，最后几个字可能还没落库。
 * ★ 分身并发按 liveMsgId 精确匹配，绝不借用兄弟分身的草稿（只有一条会话且没记 liveMsgId 时才兜底）。
 * ★ doneAt 回填成这条气泡自己的 createdAt：默认的 now() 会让它看起来是刚说完的，
 *   用户在别的设备上看到红点，点进去却没有新内容（假未读）。
 */
export function settleStoppedBubbles(runner, roomId, botIds) {
  if (!botIds.length) return;
  for (const msg of runner.store.listMessages(roomId, { limit: 200 })) {
    if (msg.status !== 'streaming' || !botIds.includes(msg.authorId) || msg.meta?.duplex === DUPLEX_KIND.sideReply) continue;
    const steps = (msg.steps ?? []).map((s) =>
      s?.status === 'running' ? { ...s, status: 'error', error: '已终止' } : s,
    );
    const lanes = [...runner.sessions].filter(([key]) =>
      key.startsWith(`${roomId}:`) && baseBotIdOfKey(roomId, key) === msg.authorId);
    const lane = lanes.find(([, e]) => e?.liveMsgId === msg.id)?.[1]
      ?? (lanes.length === 1 && !lanes[0][1]?.liveMsgId ? lanes[0][1] : null);
    const draft = typeof lane?.liveDraft === 'function' ? lane.liveDraft() : '';
    const savedText = String(draft || msg.text || '').trim();
    runner.store.updateMessage(roomId, msg.id, savedText
      ? { text: savedText, status: 'done', error: null, steps, doneAt: msg.createdAt, meta: { ...(msg.meta ?? {}), interrupted: true } }
      : { status: 'aborted', error: '已按你的要求终止', steps }, { silent: false });
  }
}

/**
 * 用户插过话，接下来这条是在回答用户：去掉进度标记，它就不再折叠、照常算未读，收单时也不会被藏起来。
 * 派活单号留着 —— 派活人照样要拿到这条里的结果和附件。
 */
function answering(meta) {
  const { progress, ...rest } = meta ?? {};
  return rest;
}

/**
 * 插话之后，把「这一轮的在途气泡」安置到正确位置（P0-2）。
 *
 * 两种情形：
 * - 气泡还没有可见正文 → 直接挪到 userMessage 之后（用户看不到跳动）；
 * - 已经写出半截 → 原地封口，并给这一轮打 `pendingReseat`，
 *   由 turn-executor 在下次输出前另起一条排在 userMessage 之后（FD-0 不破）。
 *
 * @returns {'moved'|'reseat'|'none'}
 */
export function settleLiveAfterInsert(runner, { roomId, entry, userMessage }) {
  const liveMsgId = entry?.liveMsgId;
  if (!liveMsgId || liveMsgId === userMessage?.id) return 'none';
  const live = runner.store.getMessage(roomId, liveMsgId);
  if (!live) return 'none';
  // ★ 不能只看 store（D3 第 2 条）：pushDelta 有 80ms 节流，首包可能是空白
  //   （例如只发了一个空格 / 换行），此时正文还在 entry.liveDraft 的缓冲里没落库。
  //   只判 store 会把“已经写出来了”误判成空占位，直接挪走已显示的气泡（FD-0 破）。
  const draftText = typeof entry?.liveDraft === 'function' ? entry.liveDraft() : '';
  if (hasVisibleBody(live) || hasVisibleBody({ text: draftText })) {
    // 模型异常的 message_end 会先清掉草稿再交给失败收尾，保留用户插话时看到的半句。
    entry.pendingReseat = { afterId: userMessage.id, oldMsgId: liveMsgId, previousText: draftText || live.text };
    return 'reseat';
  }
  if (live.meta?.progress === true) {
    runner.store.updateMessage(roomId, liveMsgId, { meta: answering(live.meta) }, { silent: true });
  }
  runner.store.moveMessageAfter(roomId, liveMsgId, userMessage.id, { touch: true });
  return 'moved';
}

/**
 * 执行一次「换条」：封口旧气泡（带上已产生的步骤），按需新建下一个气泡。
 *
 * @param {object} p
 * @returns {object|null} 新气泡（`createNext === false` 时返回 null）
 */
export function applyPendingReseat({
  store, roomId, entry, botMsgId, render, meta = null, bot, bus = null, log: logFn = () => {},
  resetDraft = null,
  /** 这一轮已产生的工具步骤：封口旧气泡时要一起写进去，否则会被清空丢弃（D1 第 3 条） */
  steps = null,
  /** false = 只封口旧气泡，不新建（收尾兜底用，避免复制出第二份内容） */
  createNext = true,
} = {}) {
  const pending = entry?.pendingReseat;
  if (!pending) return null;
  entry.pendingReseat = null;

  const sealed = typeof render === 'function' ? render() : '';
  // 封口旧气泡时，旧的 running 步骤归旧气泡 —— 一起收敛，别让它在历史里转圈
  if (Array.isArray(steps)) settleRunningSteps(steps, '这条气泡已封口，这一步没有返回结果');
  const oldMsg = store.getMessage(roomId, botMsgId);
  try {
    store.updateMessage(roomId, botMsgId, {
      text: sealed,
      status: 'done',
      // ★ 工具步骤属于这一轮：封口时一并写进去，别让随后的 resetDraft 把它们清丢
      ...(Array.isArray(steps) ? { steps: [...steps] } : {}),
      // 不再另起一条时，这条就是用户能等到的全部回答
      meta: { ...(createNext ? oldMsg?.meta : answering(oldMsg?.meta)), reseatAfterId: pending.afterId },
    }, { silent: false });
  } catch (err) {
    logFn('封口旧气泡失败：', err?.message || err);
  }

  if (typeof resetDraft === 'function') resetDraft();

  // 收尾兜底：只封口，不新建 —— 否则调用方接着把同一份 finalText 写进新气泡就是复制
  if (!createNext) return null;

  let next;
  try {
    next = store.appendMessage({
      roomId,
      authorType: 'bot',
      authorId: bot?.id ?? null,
      authorName: bot?.name ?? '',
      authorEmoji: bot?.emoji ?? null,
      text: '',
      status: 'streaming',
      meta: { ...answering(meta), continuedFrom: botMsgId },
    });
  } catch (err) {
    logFn('插话后新建气泡失败：', err?.message || err);
    return null;
  }
  store.moveMessageAfter(roomId, next.id, pending.afterId, { touch: true });
  entry.liveMsgId = next.id;
  // ★ 不再手动补发 msg.new：store.appendMessage 内部已经发过一次（D3 第 1 条）。
  //   重复广播会让总线 / SDK 订阅者收到两条同样的新建事件。
  bus?.emit?.('event', { t: 'typing', roomId, botId: bot?.id ?? null, active: true, lane: 'work', msgId: next.id });
  return next;
}

/**
 * 结算单轮结束时的气泡：正常落库并广播 `msg.done`；若这一段只是无结论的自动续跑
 * 占位（`silent === true`），直接删掉占位消息并回滚游标，不在群里刷「这一段步数用完了」。
 *
 * @param {object} p
 * @returns {{messageId:string, silentContinue:boolean, msg:object|null}}
 */
export function finishOrSilenceTurnBubble({ store, bus, roomId, msgId, silent = false, claimOrder = null, update = null }) {
  if (silent) {
    store.deleteMessage(roomId, msgId);
    return { messageId: '', silentContinue: true, msg: null };
  }
  if (typeof claimOrder === 'function') claimOrder();
  const msg = store.updateMessage(roomId, msgId, update, { silent: true });
  bus.emit('event', { t: 'msg.done', msg });
  return { messageId: msgId, silentContinue: false, msg };
}

/**
 * 结算本轮气泡的**判定 + 执行**（自动续段时可能整条撤掉）。
 *
 * 判定放这里而不是执行器里：`shouldSilenceContinuationBubble` 只有拿到
 * 「正文里有没有 @ 同事」才判得对（有 @ = 派活，绝不能当半成品删），
 * 而算这个需要 store/roomId/botId —— 一并收在这儿，调用点只剩传参。
 */
export function settleTurnBubble({
  store, bus, roomId, botId, msgId, groupTurn = false,
  continuing = false, artifacts = 0, hasVisibleText = false, text = '',
  claimOrder = null, update = null,
}) {
  const silent = Boolean(continuing) && artifacts === 0
    && shouldSilenceContinuationBubble({
      groupTurn,
      continuing: true,
      hasVisibleText,
      mentionsPeer: mentionsPeerMember({ store, roomId, botId, text }),
    });
  // 群里不发中间态是对的（刷屏比丢一句进度更烦），但**必须留痕**：
  // 出问题时得能从日志里查到"它这一段干到哪了、说的是什么"。
  if (silent && hasVisibleText) {
    log(`[${botId}] 续段中间态不进群（无 @ 同事），正文 ${String(text).length} 字：${String(text).slice(0, 200)}`);
  }
  return finishOrSilenceTurnBubble({ store, bus, roomId, msgId, silent, claimOrder, update });
}

/**
 * 单轮出口的公共尾巴：**结算气泡 → 算下一段基线 → 拼返回字段**。
 *
 * 正常出口与 `stepCapHit` 出口这三步完全一样（以前两边各写一遍，还把续段字段
 * 压成了嵌套展开的单行）。差异只在文末兜底句、附件与 meta —— 那些由调用方传进来。
 *
 * @param {object} args 解构参数：store/bus/roomId/botId/msgId/groupTurn 交给 `settleTurnBubble`；
 *   text/steps/usage/attachments/meta 写进这一条气泡；beforeFiles/afterFiles/continuationPlan 算下一段基线；
 *   continuing/artifacts/hasVisibleText/claimOrder 决定静默与游标。
 * @returns {{bubble:object, nextBeforeFiles:any, tail:object}}
 *   `tail` 直接展开进 `withAttempt` 的返回对象（含 messageId 与续段字段）。
 */
export function settleTurnExit({
  store, bus, roomId, botId, msgId, groupTurn = false,
  continuing = false, artifacts = 0, hasVisibleText = false, text = '',
  claimOrder = null, steps = null, usage = null, attachments = null, meta = null,
  beforeFiles = null, afterFiles = null, continuationPlan = null,
}) {
  const bubble = settleTurnBubble({
    store, bus, roomId, botId, msgId, groupTurn, continuing, artifacts, hasVisibleText, text, claimOrder,
    update: {
      text,
      status: 'done',
      steps,
      usage,
      // ★ 不给就不写这个键（步数上限出口本来就不带附件，别凭空多一个 null）
      ...(attachments ? { attachments } : {}),
      meta,
    },
  });
  // 静默续段（占位已删）按开跑前的基线重算；可见续段滚到这一段结束
  const nextBeforeFiles = bubble.silentContinue ? beforeFiles : (afterFiles ?? beforeFiles);
  const tail = {
    messageId: bubble.messageId,
    ...(bubble.silentContinue || continuationPlan
      ? { ...(bubble.silentContinue ? { silentContinue: true } : {}), beforeFiles: nextBeforeFiles }
      : {}),
    ...(continuationPlan ? { continuation: continuationPlan } : {}),
  };
  return { bubble, nextBeforeFiles, tail };
}
