/**
 * 派活的**交付落点**（规格之外，产品决定 2026-11-16）。
 *
 * ## 问题
 *
 * `message_bot` 派活时，执行用的房间是 `dm.<成员>` —— 也就相当于
 * **成员在自己的私聊里跟用户说话**。于是同一件事用户会看到两遍：
 *
 *   1. 成员私聊里：它说的话、它发的图（过程 + 交付物）；
 *   2. 派活人的私聊里：又总结一遍。
 *
 * 而第一处**没有上下文**：那里没有用户说的话（是模型写的工作说明书），
 * 所以打开就是一堵自言自语。
 *
 * ## 决定
 *
 * 消息出现在哪个房间，应该跟"谁在跟你说话"一致：
 *
 * | 情形 | 落在哪 |
 * |---|---|
 * | 用户直接问某个 bot | 那个 bot 的私聊 |
 * | 某个 bot 被派活 | **派活的那个房间**，作者是干活的 bot |
 *
 * 所以这里做两件事：
 *
 *   1. 把这次执行的产出（最终答复 + 附件）**搬到派活房间**；
 *   2. 把成员那边的那一份标成 `internal`（还在磁盘/接口里可查，但默认不推给用户）。
 *
 * ## 为什么"搬"而不是"复制"
 *
 * 附件是**按 id 引用**的（文件本身只有一份）。所以这里只把 attachment id
 * 挂到新消息上，不复制文件、也不重新上传 —— 搬完两边引用的是同一份。
 *
 * ## 怎么认出"这次执行"的消息
 *
 * 每次派活有一个单号（`meta.dispatchId`），这次执行写出来的消息都带着它，搬和标只认它。
 *
 * ★ 不按「谁写的、什么时候写的」猜：执行就跑在成员自己的私聊里，用户随时可能在那儿说话。
 *   成员先忙完用户的事再接活、干活途中用户问一句或插一句，都会落进同一个时间窗 ——
 *   以前用户要的图因此交给了派活人，成员回用户的话活一干完就消失。
 */
import { log } from './util.js';

/**
 * 这一轮是在替谁干活：派活的单号，以及它此刻是不是折叠起来的进度。用户自己发起的轮次是空的。
 *
 * 这一轮里额外落的消息（单独发的图、转手派出去的结果）跟着它走，否则会冒到用户面前。
 */
export function runIdentity(store, roomId, entry) {
  const meta = store.getMessage?.(roomId, entry?.liveMsgId)?.meta ?? entry?.liveBubble?.meta ?? {};
  // 问话只交还一段文字。没有附件接收方时，独立发图留给用户直接查看。
  if (meta.progress && meta.via === 'reply_bot' && !meta.dispatchId) return { undelivered: true };
  return {
    ...(meta.progress === true ? { progress: true } : {}),
    ...(meta.dispatchId ? { dispatchId: meta.dispatchId } : {}),
  };
}

/** 交接跟着执行走。房间会裁掉旧消息，不能把聊天页当作这次派活的回执。 */
export function recordDelivery(receipt, msg) {
  if (receipt && msg?.meta?.dispatchId === receipt.dispatchId) receipt.messages.set(msg.id, msg);
}

/** Store.updateMessage 会原地更新气泡，用户插话换条后继续跟踪新气泡。 */
export function trackTurnBubble(entry, receipt, msg) {
  entry.liveBubble = msg;
  entry.delegation = receipt;
  recordDelivery(receipt, msg);
  if (receipt) receipt.live = msg;
}

/** 兼容只提供消息存储的宿主。正式执行拿自己的回执，不依赖分页或时间范围。 */
function receiptMessages(store, roomId, receipt) {
  if (receipt?.messages.size) return [...receipt.messages.values()];
  return store.listMessages?.(roomId, { limit: Number.MAX_SAFE_INTEGER }) ?? [];
}

/** 某一单写出来的消息。没有单号就一条都不认，不退回去按时间猜。 */
function messagesOf(messages, dispatchId) {
  if (!dispatchId) return [];
  return (Array.isArray(messages) ? messages : []).filter((m) => m?.meta?.dispatchId === dispatchId);
}

/**
 * 从一段消息里挑出"这次执行的交付物"。
 *
 *   · 最终答复 = 运行结果里的正文，没有才取这一单最后一条有正文的
 *     （`delegated` 是转手派出去的人说的话，不能当成它的答复）；
 *   · 附件 = 这一单所有消息上的附件，保持出现顺序，同一份（id 或内容相同）只留一次。
 *
 * @param {object} p
 * @param {Array} p.messages 该房间的全部消息（按时间序）
 * @param {string} p.dispatchId 派活单号
 * @param {string} [p.finalText] 运行结果里的最终正文（优先用它，它比消息更完整）
 * @returns {{text:string, attachments:Array, picked:number}}
 */
export function collectDelegatedArtifacts({ messages = [], dispatchId = '', finalText = '' } = {}) {
  const mine = messagesOf(messages, dispatchId);
  const attachments = [];
  const seen = new Set();
  for (const a of mine.flatMap((m) => (Array.isArray(m.attachments) ? m.attachments : []))) {
    if (!a?.id || seen.has(a.id) || (a.sha256 && seen.has(a.sha256))) continue;
    seen.add(a.id);
    if (a.sha256) seen.add(a.sha256);
    attachments.push(a);
  }
  const texts = [...mine.filter((m) => m.kind !== 'delegated').map((m) => m.text), finalText];
  const text = texts.map((t) => String(t ?? '').trim()).filter(Boolean).at(-1) ?? '';
  return { text, attachments, picked: mine.length };
}

/**
 * 把交付物搬到派活房间，并把成员那边标成 internal。
 *
 * @param {object} p
 * @param {object} p.store
 * @param {string} p.callerRoomId 派活的房间（用户看的那一处）
 * @param {string} p.workerRoomId 成员私聊（执行发生的地方）
 * @param {object} p.worker 干活的 bot（`{id, name, emoji}`）
 * @param {string} p.callerId 派活的人（bot id）
 * @param {string} p.dispatchId 派活单号
 * @param {object} [p.identity] 派活人自己也在替别人干活时，它那一轮的 `runIdentity`
 * @param {string} [p.finalText]
 * @returns {{messageId:string|null, attachments:number, marked:number, text:string}}
 */
export function mirrorDelegatedResult({
  store, callerRoomId, workerRoomId, worker, callerId, dispatchId, identity = {}, finalText = '', receipt, parentReceipt,
} = {}) {
  const empty = { messageId: null, attachments: 0, marked: 0, text: '' };
  if (!store || !callerRoomId || !workerRoomId || !worker?.id) return empty;

  const inWorkerRoom = receiptMessages(store, workerRoomId, receipt);
  const art = collectDelegatedArtifacts({ messages: inWorkerRoom, dispatchId, finalText });

  // 派活房间已接手，才可以隐藏原件。作者仍是干活的人。
  if (!art.text && !art.attachments.length) return empty;
  const msg = store.appendMessage?.({
    roomId: callerRoomId,
    authorType: 'bot',
    authorId: worker.id,
    authorName: worker.name ?? worker.id,
    authorEmoji: worker.emoji ?? null,
    kind: 'delegated',
    text: art.text,
    attachments: art.attachments,
    status: 'done',
    meta: { via: 'message_bot', delegated: true, from: callerId, ...identity },
  },
  // ★ 直投的这条**必须落在当前流式气泡之前**。
  //   否则它会插到主控正在流式的那个空「|」光标下面，一条回复被劈成两段。
  { beforeStreaming: true });
  if (!msg) return empty;
  recordDelivery(parentReceipt, msg);
  //   ★ 只标仍是进度的。用户插过话的那条是在回答用户（见 stream-bubbles），藏掉等于没回他。
  let marked = 0;
  for (const m of messagesOf(inWorkerRoom, dispatchId)) {
    if (m.meta.progress !== true || m.meta.internal === true) continue;
    store.updateMessage?.(workerRoomId, m.id, { meta: { ...m.meta, internal: true } }, { silent: true });
    marked += 1;
  }

  return {
    messageId: msg?.id ?? null,
    attachments: art.attachments.length,
    marked,
    text: art.text,
  };
}

/**
 * 一次派活跑成之后，把结果交还给派活人。
 *
 * ★ mirror=false：不进"直投一条 delegated 气泡"的路径。
 *   主控私聊里派活要的是「一轮一条汇总」，直投会把同一件事劈成两段。
 *   这里仍然算一次产出（附件要被主控本轮回复带上），只是不落盘成独立消息，
 *   也不把成员私聊原稿标 internal（用户点 refs 要能看到完整原稿）。
 *
 * @returns {{mirrored: object, artifacts: object|null}} artifacts 只在 mirror=false 时有
 */
export function deliverDelegated({
  store, mirror = true, callerRoomId, workerRoomId, worker, callerId, dispatchId, identity = {}, finalText = '', receipt, parentReceipt,
}) {
  if (mirror !== false) {
    return {
      mirrored: mirrorDelegatedResult({
        store, callerRoomId, workerRoomId, worker, callerId, dispatchId, identity, finalText, receipt, parentReceipt,
      }),
      artifacts: null,
    };
  }
  let artifacts = { text: '', attachments: [] };
  try {
    artifacts = collectDelegatedArtifacts({
      messages: receiptMessages(store, workerRoomId, receipt), dispatchId, finalText,
    });
  } catch (err) {
    log('收集派活产物失败：', err?.message || err);
  }
  return {
    mirrored: { messageId: null, attachments: artifacts.attachments.length, marked: 0, text: artifacts.text },
    artifacts,
  };
}

/** 派活没跑成：已经发出来的图没有人接手，留在成员私聊里让用户看得到（折叠的进度不显示附件）。 */
export function keepUndelivered({ store, workerRoomId, dispatchId, receipt }) {
  const source = messagesOf(receiptMessages(store, workerRoomId, receipt), dispatchId)
    .filter(m => m.meta.progress === true && m.meta.internal !== true && m.attachments?.length);
  if (receipt && store.getRoom?.(workerRoomId) && source.some(m => !store.getMessage(workerRoomId, m.id))) {
    // 旧页已经裁掉。用一条可见消息归还整单的附件，避免逐个补发又把别的图挤出房间。
    const { authorId, authorName, authorEmoji } = receipt.live ?? source[0];
    const { attachments } = collectDelegatedArtifacts({ messages: source, dispatchId });
    store.appendMessage({
      roomId: workerRoomId, authorType: 'bot', authorId, authorName, authorEmoji, attachments,
      text: '这些附件还没有交给派活人，已保留在这里。', status: 'done',
      meta: { via: 'send_image', dispatchId, undelivered: true },
    });
    return;
  }
  for (const m of source) {
    store.updateMessage?.(workerRoomId, m.id, { meta: { ...m.meta, progress: false, undelivered: true } });
  }
}

/** 异步汇总有附件上限。只把账本没接手、成员处又没有显示的那部分还给用户。 */
export function keepSummaryRemainder(store, roomId, receipt, attachments, accepted) {
  const picked = new Set(accepted.map(a => a.id));
  if (attachments.every(a => picked.has(a.id)) || !store.getRoom?.(roomId)) return;
  for (const msg of receipt.messages.values()) {
    if (msg.meta?.progress || msg.meta?.internal || !store.getMessage(roomId, msg.id)) continue;
    for (const a of msg.attachments ?? []) picked.add(a.id);
  }
  const extra = attachments.filter(a => !picked.has(a.id));
  if (!extra.length) return;
  const { authorId, authorName, authorEmoji } = receipt.live ?? {};
  store.appendMessage({
    roomId, authorType: 'bot', authorId, authorName, authorEmoji, attachments: extra,
    text: '这些附件未放入主控汇总，已保留在这里。', status: 'done',
    meta: { via: 'send_image', dispatchId: receipt.dispatchId, undelivered: true },
  });
}

/** 主控借到图后还会请求模型。只有图实际挂进回复，才算已经交给用户。 */
export function releaseDelivery(store, roomId, entry) {
  const pending = entry.borrowedReceipts;
  entry.borrowedReceipts = null;
  entry.liveBubble = null;
  entry.delegation = null;
  if (!pending?.length) return;
  const posted = store.getMessage?.(roomId, entry.liveMsgId);
  const matches = a => posted?.status === 'done' && posted.attachments?.some(b =>
    b.id === a.id || (a.sha256 && b.sha256 === a.sha256));
  for (const { attachments, recover } of pending) {
    if (!attachments.every(matches)) {
      try { recover(); }
      catch (err) { log('恢复未交付附件失败：', err?.message || err); }
    }
  }
}
