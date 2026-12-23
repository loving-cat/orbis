/**
 * 用户这句话在回答哪张询问卡。
 *
 * 为什么要判：
 *   以前不管来了什么话，房间里没答的卡一律填上这句 —— 问一声「现在什么进度了？」，
 *   「颜色？」「尺寸？」两张卡都变成「已回答：现在什么进度了？」，想选也点不了了。
 *   反过来，忙的时候点了选项，卡片却没有记下来；点的选项叫「取消」，还会被当成叫停。
 *
 * 认哪张，按把握从大到小：
 *   1. 客户端带了卡片编号（在卡片上点的、写的）：就是它；
 *   2. 整句就是某张卡上的选项（老客户端点的、照着打的）：最近的那张；
 *   3. 短短一句里只提到其中一张卡的选项（「就用蓝色吧」）：就是它；
 *   4. 都对不上，又确实是在回话：没答的一起收起（卡片是停下来等回话的地方，用户回了事就往下走了）。
 *   只是在问、道声谢、叫停、继续，都不是在回答卡片。
 *
 * 审批和确认卡不归这里管：只认它们自己的按钮。
 */
import { isResumeWord, stopDirective } from '../stop-intent.js';
import { isRemark, readBusyText } from '../work-intent.js';

/** 除了选项本身，最多还带几个字：「就用」「吧」。再长多半是在说别的事，顺带提到这个词。 */
const EXTRA_CHARS = 6;

const labelsOf = (card) => (card.meta?.options ?? []).map((one) => String(one?.label ?? '').trim()).filter(Boolean);

/** 这句话能不能当回答：只是在问、只是一句反应，都不算。「好的」「可以」算。 */
const isReply = (text) => {
  const said = readBusyText(text);
  return (said.demand || !said.asks) && !isRemark(text, { acks: false });
};

// 明确指定的卡在进入任何命令分流前核验。校验与真正落答之间可能异步读附件，
// 此时另一台设备不能再次将同一张卡的选项送进工作会话。
const answering = new WeakMap();
export function withAskTarget(send) {
  return async (runner, roomId, text, options = {}) => {
    const { store } = runner;
    const dm = store.getRoom(roomId)?.kind === 'dm';
    // 旧客户端在抢答时也必须先匹配到已被占用的卡，否则“取消”会变成控制命令。
    const askId = options.askId ?? (dm ? pick(openCards(store, roomId), String(text ?? '').trim())?.id : null);
    if (askId == null) return send(runner, roomId, text, options);
    const card = typeof askId === 'string' && askId && store.getMessage(roomId, askId);
    const pending = answering.get(store) ?? new Set();
    if (card?.kind !== 'ask' || card.roomId !== roomId || !dm
        || card.meta?.answer != null || pending.has(askId)) {
      throw Object.assign(new Error('这张询问卡已回答或不可用，请查看最新消息。'), { code: 'ASK_UNAVAILABLE' });
    }
    answering.set(store, pending);
    pending.add(askId);
    try {
      return await send(runner, roomId, text, { ...options, askId });
    } finally {
      pending.delete(askId);
    }
  };
}

// 老客户端没有卡号。只有明确同意、采用默认值或授权代选才允许一次收多张。
// 其它自由输入仍会作为普通消息送给 Bot，保留卡片让用户能继续选择。
const GENERAL_ANSWER = /^(?:好的?|可以|行|同意|没问题|就这样|都行|ok|👌|(?:你看着办[，, ]*)?(?:都|全部)?(?:用|按)?默认(?:的|值)?|你看着办)[。！!]*$/i;

function openCards(store, roomId) {
  return (store.listMessages?.(roomId, { limit: 200 }) ?? []).filter((m) => m?.kind === 'ask' && m.meta?.answer == null);
}

function pick(open, text) {
  if (!open.length) return null;
  const exact = text && open.findLast((card) => labelsOf(card).includes(text));
  if (exact) return exact;
  if (!isReply(text) || stopDirective(text) || isResumeWord(text)) return null;
  const named = open.filter((card) => labelsOf(card)
    .some((label) => label.length > 1 && text.length <= label.length + EXTRA_CHARS && text.includes(label)));
  return named.length === 1 ? named[0] : null;
}

/**
 * @param {string} text 用户的话（去掉首尾空白）
 * @param {string|null} askId 客户端说在回答哪张
 * @returns {{open:boolean, picked:boolean, settle:(p?:{busy?:boolean})=>object|null}}
 *   open 有没有没答的卡；picked 明确在回答其中一张（那就不是叫停，也不是问进度）；
 *   settle 把答了的收起来。正忙时说的多半是在补充手上的活，没指明哪张就不动
 */
export function askCards(runner, roomId, text, askId = null) {
  const open = openCards(runner.store, roomId);
  const card = askId ? runner.store.getMessage(roomId, askId) : null;
  return {
    open: open.length > 0,
    picked: Boolean(card),
    settle({ busy = false } = {}) {
      if (card) return runner.store.answerPendingAsk(roomId, text, { only: card.id });
      if (busy || !GENERAL_ANSWER.test(text)) return null;
      let latest = null;
      for (const item of open) {
        if (!answering.get(runner.store)?.has(item.id)) {
          latest = runner.store.answerPendingAsk(roomId, text, { only: item.id }) ?? latest;
        }
      }
      return latest;
    },
  };
}
