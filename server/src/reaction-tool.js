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
 */
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  QUICK_REACTION_EMOJIS,
  botActorId,
  normalizeEmoji,
} from './reactions.js';

/**
 * 选一条值得表态的消息。
 *
 * 优先级：显式 messageId → 触发本轮的来源消息 → 房间里最新一条「别人的、
 * 有内容的」消息。跳过 system 提示、空占位和自己的发言。
 *
 * @param {{store:object, roomId:string, botId:string, messageId?:string|null, item?:object|null}} p
 * @returns {object|null}
 */
export function resolveReactionTarget({ store, roomId, botId, messageId = null, item = null }) {
  const mine = (msg) => msg && (msg.authorId === botId || msg.authorType === 'system');
  if (messageId) {
    const hit = store.getMessage(roomId, messageId);
    if (hit && !mine(hit)) return hit;
    return null;
  }
  const preferred = item?.sourceMessageId;
  if (preferred) {
    const hit = store.getMessage(roomId, preferred);
    if (hit && !mine(hit)) return hit;
  }
  const list = store.listMessages(roomId, { limit: 50 });
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (mine(msg)) continue;
    if (!(msg.text ?? '').trim() && !(msg.attachments?.length)) continue;
    return msg;
  }
  return null;
}

/**
 * 给目标消息 add 一个表态并广播。返回目标消息 id（没找到返回 null）。
 *
 * @param {object} p
 * @param {object} p.store
 * @param {object} [p.bus]
 * @param {string} p.roomId
 * @param {string} p.botId
 * @param {string} p.emoji
 * @param {string|null} [p.messageId]
 * @param {object|null} [p.item] 编排器的队列项（含 sourceMessageId）
 */
export function reactToTriggerMessage({
  store,
  bus = null,
  roomId,
  botId,
  emoji,
  messageId = null,
  item = null,
}) {
  const clean = normalizeEmoji(emoji);
  if (!clean) return null;
  const target = resolveReactionTarget({ store, roomId, botId, messageId, item });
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
  return target.id;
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
        '给某条消息点一个表情（表态），不打断对话、也不会触发新一轮执行。' +
        `常用：${quick}。` +
        '只表示「收到 / 赞同 / 好笑 / 有疑问」而不用真的回一句话时用它 —— ' +
        '比再发一条「收到」更像活人。',
      parameters: Type.Object({
        emoji: Type.String({ description: `表情（1 个）。常用：${quick}` }),
        messageId: Type.Optional(
          Type.String({
            description:
              '目标消息 id；不填 = 本房间最新一条别人发的有内容的消息',
          }),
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
        const targetId = reactToTriggerMessage({
          store,
          bus,
          roomId,
          botId,
          emoji,
          messageId: params?.messageId ?? null,
        });
        if (!targetId) {
          return {
            isError: true,
            content: [{ type: 'text', text: '没找到可以表态的消息。' }],
          };
        }
        return {
          content: [{ type: 'text', text: `已对那条消息点了 ${emoji}。` }],
        };
      },
    }),
  ];
}
