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
import { stopDirective } from '../stop-intent.js';
import { isRemark, readBusyText } from '../work-intent.js';

/** 除了选项本身，最多还带几个字：「就用」「吧」。再长多半是在说别的事，顺带提到这个词。 */
const EXTRA_CHARS = 6;

const labelsOf = (card) => (card.meta?.options ?? []).map((one) => String(one?.label ?? '').trim()).filter(Boolean);

/** 这句话能不能当回答：只是在问、只是一句反应，都不算。「好的」「可以」算。 */
const isReply = (text) => {
  const said = readBusyText(text);
  return (said.demand || !said.asks) && !isRemark(text, { acks: false });
};

function pick(open, text, askId) {
  // 带了编号就只认它：那张已经在别的设备上答过的，不能拿另一张顶上
  if (askId) return open.find((card) => card.id === askId) ?? null;
  const exact = text && open.findLast((card) => labelsOf(card).includes(text));
  if (exact) return exact;
  if (!isReply(text) || stopDirective(text)) return null;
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
  const open = (runner.store.listMessages?.(roomId, { limit: 200 }) ?? []).filter((m) => m?.kind === 'ask' && m.meta?.answer == null);
  const card = open.length ? pick(open, text, askId) : null;
  return {
    open: open.length > 0,
    picked: Boolean(card),
    settle({ busy = false } = {}) {
      if (card) return runner.store.answerPendingAsk(roomId, text, { only: card.id });
      return busy || askId || !isReply(text) ? null : runner.store.answerPendingAsk(roomId, text);
    },
  };
}
