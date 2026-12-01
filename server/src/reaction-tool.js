/**
 * Bot 的表态工具 `react_message`，以及「群聊只回一个表情 → 转成表态」共用的
 * 目标解析逻辑。
 *
 * ## 为什么单独一个文件
 *
 * `tools.js` 已经很大，而且这个工具只有二十来行；同一条「选哪条消息表态」
 * 的规则还要给编排器用（单表情回复自动转表态），放一起才不会两边各写一套
 * （一边指向用户消息、一边指向自己的占位气泡）。
 *
 * ## 铁律
 *
 *   · 表态**不触发新一轮执行**：这里只写 `msg.reactions` 并广播，不排队、不 @。
 *   · actorId 存 `bot:<id>`，不存名字；展示与上下文都按 ID 现查。
 *   · 绝不指向自己的消息（自己刚发的回复/占位气泡不能成为目标）。
 *   · ★ **默认指向用户最新那条**：误点负责人比漏点更糟 —— 用户看到的是
 *     「我说话没人理，他们互相点赞」。
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  QUICK_REACTION_EMOJIS,
  botActorId,
  normalizeEmoji,
} from './reactions.js';

/** 这条消息能不能当表态目标（非空、不是我的、不是系统提示）。 */
function usableTarget(msg, botId) {
  if (!msg) return false;
  if (msg.authorId === botId || msg.authorType === 'system') return false;
  return Boolean(String(msg.text ?? '').trim() || msg.attachments?.length);
}

/**
 * 把外部传进来的 target 规范化：认不出来的（含省略）一律按 `'user'`。
 * @param {unknown} raw
 * @returns {'user'|'peer'|'latest'}
 */
export function normalizeReactionTargetKind(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'peer' || v === 'latest' ? v : 'user';
}

/**
 * 选一条值得表态的消息。
 *
 * 默认策略是「**用户优先，绝不误点负责人**」：
 *
 *   1. 显式 `messageId` 优先（排除自己的消息 / 系统提示）；
 *   2. `target='user'`（也是**默认**）：房间里最新一条**用户**消息。
 *      整个房间还没有用户消息时才安全回落 —— 先看 `item.sourceMessageId`，
 *      再退到最新一条别人的消息；
 *   3. `target='peer'` / `'latest'`：先看 `item.sourceMessageId`（本轮是谁叫的），
 *      再看最新一条别人的消息 —— 给同事/负责人点时**必须显式**传它。
 *
 * ★ 为什么默认是 user
 *
 *   真机上反复出现：用户说了句话，成员只回了一个 👍，结果表情落到了负责人的
 *   气泡上。把默认锁死在用户那条上，误点就变成需要**显式选择**才会发生。
 *
 * @param {{store:object, roomId:string, botId:string, messageId?:string|null, item?:object|null, target?:'user'|'peer'|'latest'|null}} p
 * @returns {object|null}
 */
export function resolveReactionTarget({
  store, roomId, botId, messageId = null, item = null, target = 'user',
}) {
  if (messageId) {
    const hit = store.getMessage(roomId, messageId);
    return usableTarget(hit, botId) ? hit : null;
  }
  if (normalizeReactionTargetKind(target) === 'user') {
    const list = store.listMessages(roomId, { limit: 50 });
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i];
      if (msg?.authorType !== 'user') continue;
      if (!usableTarget(msg, botId)) continue;
      return msg;
    }
    // 房间里还没有用户消息：安全回落（这是「没有用户可点」，不是「点歪了」）
  }
  const preferred = item?.sourceMessageId;
  if (preferred) {
    const hit = store.getMessage(roomId, preferred);
    if (usableTarget(hit, botId)) return hit;
  }
  const list = store.listMessages(roomId, { limit: 50 });
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!usableTarget(msg, botId)) continue;
    return msg;
  }
  return null;
}

/**
 * 给目标消息 add 一个表态并广播。
 *
 * @param {object} p
 * @param {object} p.store
 * @param {object} [p.bus]
 * @param {string} p.roomId
 * @param {string} p.botId
 * @param {string} p.emoji
 * @param {string|null} [p.messageId]
 * @param {object|null} [p.item] 编排器的队列项（含 sourceMessageId）
 * @param {'user'|'peer'|'latest'|null} [p.targetKind]
 * @returns {{id:string, changed:boolean, emoji:string}|null}
 *   没找到目标消息 / 表情非法 / store 拒绝时返回 null。
 */
export function reactToMessageDetailed({
  store,
  bus = null,
  roomId,
  botId,
  emoji,
  messageId = null,
  item = null,
  targetKind = null,
}) {
  const clean = normalizeEmoji(emoji);
  if (!clean) return null;
  const target = resolveReactionTarget({ store, roomId, botId, messageId, item, target: targetKind });
  if (!target) return null;
  const actorId = botActorId(botId);
  const result = store.toggleReaction(roomId, target.id, {
    emoji: clean,
    actorId,
    mode: 'add',
  });
  if (!result.ok) return null;
  if (result.changed) {
    bus?.emit?.('event', {
      t: 'msg.reactions',
      roomId,
      msgId: target.id,
      reactions: result.reactions,
      actorId,
      emoji: clean,
      added: true,
    });
  }
  return { id: target.id, changed: Boolean(result.changed), emoji: clean };
}

/**
 * 兼容旧调用方：只要目标消息 id（编排器「单表情 → 表态」用的就是它）。
 *
 * @returns {string|null}
 */
export function reactToTriggerMessage(args) {
  return reactToMessageDetailed(args)?.id ?? null;
}

/**
 * 工具集：所有 bot 都有（群聊、私聊都可用）。
 *
 * @param {{runner:object, roomId:string, botId:string, store:object, bus:object}} p
 */
export function buildReactionTools({ roomId, botId, store, bus }) {
  const quick = QUICK_REACTION_EMOJIS.join(' ');
  return [
    defineTool({
      name: 'react_message',
      label: '给消息点个表情',
      description:
        '给某条消息点一个表情（表态），不打断对话、也不会触发新一轮执行。'
        + `常用：${quick}。`
        + '只表示「收到 / 赞同 / 好笑 / 有疑问」而不用真的回一句话时用它 —— '
        + '比再发一条「收到」更像活人。'
        + '★ 不传 target 时默认点给**用户最新那条消息**（防止误点同事/负责人）；'
        + "只有要给同事或负责人点时才传 target='peer'。",
      parameters: Type.Object({
        emoji: Type.String({ description: `表情（1 个）。常用：${quick}` }),
        messageId: Type.Optional(
          Type.String({
            description: '目标消息 id；不填则用 target 决定',
          }),
        ),
        target: Type.Optional(
          Type.Union(
            [Type.Literal('user'), Type.Literal('peer'), Type.Literal('latest')],
            {
              description:
                "'user'（默认）= 给**用户**最新那条消息点；"
                + "'peer' = 给同事/负责人点（本轮叫你的人，或房间里最新一条别人的消息）；"
                + "'latest' 与 'peer' 等价，兼容旧写法",
            },
          ),
        ),
      }),
      async execute(_toolCallId, params) {
        const emoji = normalizeEmoji(params?.emoji);
        if (!emoji) {
          return {
            isError: true,
            content: [{ type: 'text', text: '这个表情不合法，只传一个表情字符。' }],
          };
        }
        const targetKind = normalizeReactionTargetKind(params?.target ?? 'user');
        const res = reactToMessageDetailed({
          store,
          bus,
          roomId,
          botId,
          emoji,
          messageId: params?.messageId ?? null,
          targetKind,
        });
        if (!res) {
          return {
            isError: true,
            content: [{ type: 'text', text: '没找到可以表态的消息。' }],
          };
        }
        // ★ 表态是 add 语义（幂等）：重复点同一条同一种不会再产生任何变化，
        //   必须明确说清，否则模型会以为点成功了、反复重试。
        if (!res.changed) {
          return {
            content: [{ type: 'text', text: `你已经对这条消息点过 ${emoji} 了，不重复点。` }],
          };
        }
        // ★ 按**实际命中的消息**判断，不按入参 targetKind：房间里还没有用户消息时
        //   会安全回落到同事那条，按入参判断就会误报「已对用户那条消息点了」。
        const actual = store.getMessage(roomId, res.id);
        const where = actual?.authorType === 'user'
          ? '已对用户那条消息点了'
          : `已对 ${actual?.authorName || '那条消息'} 的消息点了`;
        return {
          content: [{ type: 'text', text: `${where} ${emoji}。` }],
        };
      },
    }),
  ];
}
