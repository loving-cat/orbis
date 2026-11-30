/**
 * 表态（reaction）的纯逻辑真源：表情规范化、情绪分类、增删判定、上下文格式化。
 *
 * ## 为什么单独一个模块
 *
 * 表情表态有三处消费者：HTTP 接口（用户点）、工具 `react_message`（Bot 点）、
 * 群聊「只回一个表情就自动转表态」。三处必须用**同一套**校验与分类，
 * 否则会出现「工具能存、接口存不进去」「统计说 positive、界面标 skeptical」
 * 这种分裂。这里不读盘、不碰 store、不取时间，全部输入 → 输出。
 *
 * ## actorId 一律是稳定 ID
 *
 *   · 用户：`'user'`
 *   · Bot：`'bot:<botId>'`
 *
 * 绝不存显示名 —— Bot 改名后，界面的 tooltip、模型读到的上下文都要现查名字
 * （见 `formatReactionsForContext` 的 resolveActorName）。
 *
 * ## 存储结构
 *
 *   `{ [emoji]: actorId[] }`，例如 `{ '👍': ['user', 'bot:b_front'] }`。
 *   最多 24 种表情 / 每种最多 64 人；空数组直接删键，避免历史消息越存越胖。
 */

/** 常用快捷表情（工具描述、界面快捷行共用同一顺序）。 */
export const QUICK_REACTION_EMOJIS = ['👍', '👎', '🐶', '🙄', '😂', '🔥', '❤️', '🤔'];

/** 单条消息最多几种表情 / 每种最多几个人。 */
export const MAX_REACTION_KINDS = 24;
export const MAX_REACTION_ACTORS = 64;

/**
 * 情绪分类表：与 app 端 `reaction_palette.dart` 保持一致。
 *
 * Phase 2 的头像微表情直接吃这个分类，所以「新增一个常用表情」只改这里
 * （以及 app 侧那份真源），不要在调用点散落 if/else。
 */
const MOOD_TABLE = {
  positive: ['👍', '🔥', '❤️', '🎉', '👏', '✅', '🙌', '💯'],
  playful: ['🐶', '😂', '🤣', '👀', '😎', '🤝', '🫶', '✨'],
  skeptical: ['🙄', '🤔', '😅', '😬', '🤨'],
  negative: ['👎', '😢', '😭', '💢', '😤'],
};

const MOOD_BY_EMOJI = new Map();
for (const [mood, list] of Object.entries(MOOD_TABLE)) {
  for (const emoji of list) MOOD_BY_EMOJI.set(emoji, mood);
}

/**
 * 表情 → 情绪。未收录的合法表情一律 `neutral`。
 *
 * @param {string} emoji
 * @returns {'positive'|'playful'|'skeptical'|'negative'|'neutral'}
 */
export function reactionMoodOf(emoji) {
  return MOOD_BY_EMOJI.get(String(emoji ?? '').trim()) ?? 'neutral';
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ASCII_ALNUM = /[A-Za-z0-9]/;
const MARKUP_CHARS = /[<>{}[\]\\/"'`]/;
const HAS_PICTOGRAPH = /\p{Extended_Pictographic}/u;

/**
 * 规整一个表情：允许带 VS16 / ZWJ / 肤色修饰符，长度 1..16。
 *
 * 拒绝：空串、超长文本、控制字符、ASCII 字母数字（防止把 HTML / 脚本 /
 * 一长段话塞进 emoji 字段）、纯标点（`!!`、`**`）。
 *
 * @param {unknown} raw
 * @returns {string|null} 合法返回规整后的表情，否则 null
 */
export function normalizeEmoji(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  if ([...text].length > 16) return null;
  if (CONTROL_CHARS.test(text)) return null;
  if (ASCII_ALNUM.test(text)) return null;
  if (MARKUP_CHARS.test(text)) return null;
  if (!HAS_PICTOGRAPH.test(text)) return null;
  return text;
}

/**
 * 规范化存储结构：去重 actorId、删空键、限种类数与人数。
 *
 * 老消息没有这个字段时调用返回 `{}`，调用方按需决定要不要写回。
 *
 * @param {unknown} raw
 * @returns {Record<string, string[]>}
 */
export function normalizeReactionsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let kinds = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (kinds >= MAX_REACTION_KINDS) break;
    const emoji = normalizeEmoji(key);
    if (!emoji) continue;
    const source = Array.isArray(value) ? value : [];
    const actors = out[emoji] ?? [];
    for (const item of source) {
      const actor = typeof item === 'string' ? item.trim() : '';
      if (!actor || actors.includes(actor)) continue;
      if (actors.length >= MAX_REACTION_ACTORS) break;
      actors.push(actor);
    }
    if (!actors.length) continue;
    if (!out[emoji]) {
      out[emoji] = actors;
      kinds += 1;
    }
  }
  return out;
}

/**
 * 一次表态的增删判定（纯函数，不改入参）。
 *
 * @param {Record<string, string[]>|null|undefined} current
 * @param {{emoji?:string, actorId?:string, mode?:'toggle'|'add'|'remove'}} change
 * @returns {{changed:boolean, added:boolean, reactions:Record<string, string[]>}}
 */
export function applyReactionToggle(current, { emoji, actorId, mode = 'toggle' } = {}) {
  const map = normalizeReactionsMap(current);
  const cleanEmoji = normalizeEmoji(emoji);
  const actor = typeof actorId === 'string' ? actorId.trim() : '';
  if (!cleanEmoji || !actor) {
    return { changed: false, added: false, reactions: map };
  }
  const actors = map[cleanEmoji] ?? [];
  const present = actors.includes(actor);
  const wantAdd = mode === 'remove' ? false : mode === 'add' ? true : !present;
  if (wantAdd === present) {
    return { changed: false, added: false, reactions: map };
  }
  const reactions = { ...map };
  if (wantAdd) {
    if (!reactions[cleanEmoji] && Object.keys(reactions).length >= MAX_REACTION_KINDS) {
      return { changed: false, added: false, reactions: map };
    }
    if (actors.length >= MAX_REACTION_ACTORS) {
      return { changed: false, added: false, reactions: map };
    }
    reactions[cleanEmoji] = [...actors, actor];
  } else {
    const next = actors.filter((item) => item !== actor);
    if (next.length) reactions[cleanEmoji] = next;
    else delete reactions[cleanEmoji];
  }
  return { changed: true, added: wantAdd, reactions };
}

/**
 * 私聊提示里的一句极短背景：`（注：用户对你上一条回复点了 👍）`。
 *
 * 一次取走即清（store.takeReactionNotes），不重复刷。
 *
 * @param {string[]|null|undefined} emojis
 * @returns {string}
 */
export function formatReactionNote(emojis) {
  const list = (Array.isArray(emojis) ? emojis : [])
    .map((item) => normalizeEmoji(item))
    .filter(Boolean);
  if (!list.length) return '';
  return `（注：用户对你上一条回复点了 ${list.join(' ')}）`;
}

const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\uFE0F|\u200D)+$/u;

/** 按「用户感知的一个字符」切（ZWJ 家族 / 肤色修饰符不会拆开）。 */
const GRAPHEMES = new Intl.Segmenter('und', { granularity: 'grapheme' });

/**
 * 整条回复是不是「只有一个表情」。
 *
 * 命中时群聊会把它转成对触发消息的表态并删掉占位气泡（不落废气泡、
 * 也不触发下一跳 @）。带字、带标点、多个表情、`[PASS]` 一律不算。
 *
 * @param {string} text
 * @returns {string|null}
 */
export function parseSingleEmojiReaction(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed || trimmed.length > 32) return null;
  if (/\s/.test(trimmed)) return null;
  if (/[A-Za-z0-9@#*`<>[\](){}\\/"']/.test(trimmed)) return null;
  if (!EMOJI_ONLY.test(trimmed)) return null;
  // 两个以上「字素簇」= 多个表情（👍👍），不算单表情
  if ([...GRAPHEMES.segment(trimmed)].length !== 1) return null;
  return normalizeEmoji(trimmed);
}

/**
 * 把一条消息上的表态压成简短中文标注：`[表态: 用户👍 / 前端🔥]`。
 *
 * `resolveActorName(actorId)` 负责把稳定 ID 解析成**当前**名字 ——
 * 传 store 的查名函数即可让 Bot 改名实时生效。空表态返回 `''`（零噪音）。
 *
 * @param {Record<string, string[]>|null|undefined} reactions
 * @param {(actorId:string)=>string|null|undefined} [resolveActorName]
 * @returns {string}
 */
export function formatReactionsForContext(reactions, resolveActorName) {
  const map = normalizeReactionsMap(reactions);
  const parts = [];
  for (const [emoji, actors] of Object.entries(map)) {
    for (const actorId of actors) {
      let name = '';
      try {
        name = String(resolveActorName?.(actorId) ?? '').trim();
      } catch {
        name = '';
      }
      if (!name) {
        name = actorId === 'user'
          ? '用户'
          : actorId.replace(/^bot:/, '');
      }
      parts.push(`${name}${emoji}`);
    }
  }
  if (!parts.length) return '';
  return `[表态: ${parts.join(' / ')}]`;
}

/** actorId → 是不是人（用户）。 */
export function isUserActor(actorId) {
  return actorId === 'user';
}

/** botId → 稳定 actorId。 */
/**
 * 这一轮是不是「纯表态」：只成功点了表情，一句话都没说。
 *
 * ★ 为什么需要一个独立判定
 *
 *   群里有人只是在说笑、或者只是通报一声，成员想表达「收到 / 好笑」
 *   —— 正确做法就是点个表情、不发言。可是「不发言」在这条链路上等于
 *   `finalText` 为空，会被当成**空回复故障**：追问模型「请用一句话说明」
 *   、标 error、弹恢复提示 —— 一个很自然的动作被系统当成事故。
 *
 *   判定条件刻意很窄：每一步都得是**成功**的 `react_message`。中途有别的
 *   工具、或表态失败了，就还是正常的空回复处理。
 *
 * @param {Array<{tool?:string, status?:string}>} steps
 * @returns {boolean}
 */
export function isReactionOnlySteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return false;
  return steps.every((step) => step?.tool === 'react_message' && step?.status === 'done');
}

export function botActorId(botId) {
  return `bot:${String(botId ?? '')}`;
}
