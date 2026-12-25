/**
 * 私聊开场那一轮：打个招呼、弹张卡片就停，等用户说要做什么（纯逻辑 + 具名扩展）。
 *
 * 用户没开口之前只放行弹卡片，不去翻共用的工作目录；他的话一进到这一轮，就按普通一轮干活。
 * 状态只有一份，挂在会话条目上（`entry.opening`）：执行器更新，工具和扩展只读。
 */
const CARD_TOOL = 'ask_user';
const WAIT_REASON = '用户还没说要做什么。这一轮只打招呼、弹一张卡片，等他开口再动手。';

/** 每一轮开始时调用；是不是开场，看这一轮的 meta。 */
export function beginOpening(entry, meta) {
  entry.opening = meta?.opening === true ? { inputs: 0 } : null;
}

/** 会话每读进一条用户输入就调用一次：第一条是开场说明本身，再来的就是用户开口了。 */
export function hearInput(entry) {
  if (entry?.opening && ++entry.opening.inputs > 1) entry.opening = null;
}

/** 服务端自己补问一句时，要发的话先过这里：这一句不算用户开口。 */
export function ownWords(entry, text) {
  if (entry?.opening) entry.opening.inputs = 0;
  return text;
}

export const isOpening = (entry) => Boolean(entry?.opening);

/** @param {() => object|undefined} entryOf 现取会话条目：同一个会话先开场、后干活 */
export function createOpeningExtension(entryOf) {
  return Object.freeze({
    name: 'orbis-opening-turn',
    hidden: true,
    factory: (pi) => {
      pi.on('tool_call', (event) => (event?.toolName !== CARD_TOOL && isOpening(entryOf())
        ? { block: true, reason: WAIT_REASON } : undefined));
    },
  });
}
