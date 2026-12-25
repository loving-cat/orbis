/**
 * 从其他空间复制 Bot：收哪些内容，怎么认出同一次提交（纯判断，不碰存储）。
 *
 * 内容由界面提交，服务端不回头读源空间。会话、记忆、群、附件、MCP、扩展和授权都不跟过来。
 */
import { createHash } from 'node:crypto';
import { THINKING_LEVELS } from '../model-thinking.js';

const OP_ID = /^[\w-]{8,64}$/;
const text = (value) => (typeof value === 'string' ? value : '');
const refuse = (code, error) => ({ ok: false, status: 400, code, error });

/** 挑出要带过去的内容。`by` 记在新 Bot 的 `createdBy` 上，重发时靠它认出来。 */
export function planBotCopy(body) {
  const { opId, name, tagline, emoji, avatarShape, avatarColor, persona, skills, model, thinking } = body ?? {};
  if (!OP_ID.test(text(opId))) return refuse('BOT_OP', '缺少操作号。');
  const input = {
    name: text(name).trim().slice(0, 40).trim(),
    tagline: text(tagline),
    emoji: text(emoji).trim().slice(0, 32),
    avatarShape: avatarShape ?? null,
    avatarColor: avatarColor ?? null,
    persona: text(persona),
    skills: (Array.isArray(skills) ? skills : []).map((skill) => ({ title: text(skill?.title), howto: text(skill?.howto) })),
    model: model ?? null,
    ...(THINKING_LEVELS.includes(thinking) && { thinking }),
  };
  if (!input.name) return refuse('NAME_REQUIRED', '需要 name');
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16);
  return { ok: true, input, by: `copy:${opId}:${digest}` };
}

/** 这个操作号建过的 Bot；内容对不上时 `same` 为假。没建过返回 null。 */
export function findCopy(bots, by) {
  const op = by.slice(0, by.lastIndexOf(':') + 1);
  const bot = bots.find((one) => String(one.createdBy).startsWith(op));
  return bot ? { bot, same: bot.createdBy === by } : null;
}
