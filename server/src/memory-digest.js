/**
 * 记忆摘要的"材料挑选"：纯函数，方便单测。
 *
 * 只挑真正有信息量的对话内容 —— 进度回执（"接到活/做完了"）、系统提示、
 * 引用指针、压缩提示条都不进摘要，否则几百条回执会把结论挤掉。
 */

import { countTurns } from './memory-policy.js';

const DECISION_LABELS = {
  approved: '已批准',
  denied: '已拒绝',
  rejected: '已拒绝',
  expired: '已过期',
  consumed: '已执行',
};

function isDecisionCard(message) {
  if (!message) return false;
  return (
    message.kind === 'approval' || message.kind === 'ask'
    || message.kind === 'confirmation' || message.meta?.needsUser === true
  );
}

function decisionOutcome(message) {
  const answer = String(message?.meta?.answer ?? '').replace(/\s+/g, ' ').trim();
  if (answer) return { resolved: true, note: `用户回答：${answer}` };
  const decision = String(message?.meta?.decision ?? '').trim();
  if (decision && decision.toLowerCase() !== 'pending') {
    const label = DECISION_LABELS[decision.toLowerCase()] ?? decision;
    return { resolved: true, note: `处理结果：${label}` };
  }
  return { resolved: false, note: '' };
}

export function isMemoryMaterial(message) {
  if (!message) return false;
  if (!(message.text ?? '').trim()) return false;
  if (message.kind === 'ref' || message.kind === 'compact') return false;
  if (message.authorType === 'system') return false;
  if (message.meta?.progress === true) return false;
  return true;
}

/**
 * 群聊记忆材料过滤：只保留用户发言、主流程结论与待用户决策项。
 *
 * 过滤掉群内 bot 之间的中间派活/讨论（`meta.groupInternal === true`），
 * 对升级前落盘、尚未带新标记的历史消息也按 `meta.reFrom` 与是否负责人回复兜底过滤，
 * 避免几十轮成员内部争论把用户要求和主目标挤出记忆摘要。
 */
export function isGroupMemoryMaterial(message, { leadBotId = null } = {}) {
  if (!isMemoryMaterial(message)) return false;
  if (message.authorType === 'user') return true;
  if (isDecisionCard(message)) return true;
  if (message.meta?.groupClosing === true || message.meta?.groupUserFacing === true) return true;
  if (message.meta?.groupInternal === true) return false;
  if (message.meta?.reFrom) return false;
  if (leadBotId) return message.authorId === leadBotId;
  return true;
}

export function memoryConversation(messages = [], { roomKind = null, leadBotId = null } = {}) {
  if (roomKind === 'group') {
    return messages.filter((m) => isGroupMemoryMaterial(m, { leadBotId }));
  }
  return messages.filter(isMemoryMaterial);
}

/** 用已处理消息 ID 定位增量；游标不在窗口时处理当前可见材料，避免窗口滑动后停更。 */
export function memoryProgress(messages = [], summary = null, opts = {}) {
  const conversation = memoryConversation(messages, opts);
  const cursor = summary?.lastId;
  const index = cursor ? messages.findIndex((message) => message.id === cursor) : -1;
  const newMessages = memoryConversation(index >= 0 ? messages.slice(index + 1) : messages, opts);
  const previousTurns = Math.max(0, Number(summary?.count) || 0);
  return {
    conversation,
    newMessages,
    lastId: messages.at(-1)?.id ?? null,
    totalTurns: summary?.text ? previousTurns + countTurns(newMessages) : countTurns(conversation),
  };
}


/**
 * 拼「让模型更新记忆」的提示词。纯函数，方便单测。
 *
 * 两种形态：
 *   · 有 previousText（已有摘要）：在旧摘要上**增量更新** ——
 *     模型只需要并入新信息、修正过时结论，不必从零重写。
 *     整份重写的代价是：上一版里仍然成立的结论容易在重写中丢失。
 *   · 没有 previousText（首次）：只用对话材料。
 *
 * 注意：要点 1–3 的措辞改过，第 4 条「重要的文件路径或系统状态」
 * 和「总长不超过 500 字」保持原文 —— 那两条还没拍板。
 */
export function buildSummarizePrompt({
  botName = '', previousText = '', digest = '', roomKind = null, roomName = '',
} = {}) {
  const hasPrevious = Boolean(String(previousText ?? '').trim());
  if (roomKind === 'group') {
    const label = roomName || botName || '该团队群';
    const gHead = hasPrevious
      ? `下面是团队群「${label}」已有的记忆和最近筛选后的主流程对话记录（已过滤成员间内部讨论）。请在已有记忆上更新，同时清理之前误混入的成员内部参数/过程细节：`
      : `下面是团队群「${label}」的用户发言与主流程结论记录（已过滤成员间内部讨论）。请整理成一份“团队记忆摘要”：`;
    const gRules = [
      '1) 用户的核心目标、明确偏好、红线与拍板决定（以用户发言为准）；',
      '2) 主流程阶段进展与已向用户交付的里程碑结论；',
      '3) 待用户拍板的事项、当前卡点与下一步；',
      '4) 重要交付物路径或系统状态。',
    ];
    const gConstraints = [
      '要求：要点式中文，每行一条，总长不超过 500 字；严禁记录 bot 之间的内部争论、试错过程、临时数值权重或未经用户确认的细枝末节；不要复述原话，不要寒暄。',
    ];
    if (hasPrevious) {
      gConstraints.push(
        '相互矛盾时以用户更正为准，只保留现行结论；已有记忆中如果混入了 bot 内部讨论的中间数字或细节，本次必须删掉，只保留用户决定与主流程结论。',
      );
    }
    const gParts = [gHead, ...gRules, ...gConstraints];
    if (hasPrevious) gParts.push('', '【已有记忆】', String(previousText).trim());
    gParts.push('', hasPrevious ? '【新增主流程记录】' : '', digest);
    return gParts.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  }

  const head = hasPrevious
    ? `下面是「${botName}」已有的记忆和最近新增的对话记录。请在已有记忆上更新，不要整份重写：`
    : `下面是「${botName}」与用户最近的对话记录。请把它整理成一份"记忆摘要"：`;

  const rules = [
    '1) 用户长期关注什么、有什么偏好与要求；',
    '2) 已经确定的结论/数据/口径（保留关键数字）；',
    '3) 还没做完的事与下一步；',
    '4) 重要的文件路径或系统状态。',
  ];

  const constraints = [
    '要求：要点式中文，每行一条，总长不超过 500 字；不要复述原话，不要寒暄。',
  ];
  if (hasPrevious) {
    constraints.push(
      '相互矛盾时以用户更正为准，只保留现行结论，不要并列两份相反事实；已有记忆中仍成立的结论和数字必须保留。',
    );
  }

  const parts = [head, ...rules, ...constraints];
  if (hasPrevious) {
    parts.push('', '【已有记忆】', String(previousText).trim());
  }
  parts.push('', hasPrevious ? '【新增对话】' : '', digest);
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function formatDigestLine(m, { roomKind = null, maxCharsPerMessage = 500 } = {}) {
  const name = m.authorType === 'user' ? '用户' : (m.authorName || 'bot');
  const decisionCard = m.authorType !== 'user' && isDecisionCard(m);
  const outcome = decisionCard ? decisionOutcome(m) : { resolved: false, note: '' };
  let who = name;
  if (roomKind === 'group' && m.authorType !== 'user') {
    if (decisionCard) {
      who = outcome.resolved ? `用户已决策（${name}）` : `待用户决策（${name}）`;
    } else if (m.meta?.groupClosing === true) {
      who = `团队汇报（${name}）`;
    }
  }
  const suffix = outcome.resolved
    ? `【${outcome.note.slice(0, Math.max(20, maxCharsPerMessage - 2))}】`
    : '';
  const bodyCap = suffix ? Math.max(20, maxCharsPerMessage - suffix.length) : maxCharsPerMessage;
  const body = String(m.text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, bodyCap);
  return `${who}：${body}${suffix}`;
}

/** 拼成给模型的摘要材料；按条数/单条/总字数三重截断（群聊预留最新待决策与交付，再优先保护用户原话）。 */
export function buildMemoryDigest(
  messages = [],
  { roomKind = null, leadBotId = null, maxMessages = 60, maxCharsPerMessage = 500, maxChars = 12000 } = {},
) {
  const conv = memoryConversation(messages, { roomKind, leadBotId });
  if (roomKind !== 'group') {
    const picked = conv.slice(-maxMessages);
    const text = picked
      .map((m) => formatDigestLine(m, { maxCharsPerMessage }))
      .join('\n');
    return text.length <= maxChars ? text : text.slice(-maxChars);
  }

  const items = conv.map((m, idx) => {
    const isUser = m.authorType === 'user';
    const decisionCard = !isUser && isDecisionCard(m);
    return {
      idx,
      isUser,
      isPendingDecision: decisionCard && !decisionOutcome(m).resolved,
      isDelivery: !isUser && !decisionCard && (m.meta?.groupClosing === true || m.meta?.groupUserFacing === true),
      line: formatDigestLine(m, { roomKind, maxCharsPerMessage }),
    };
  });
  const selected = [];
  const taken = new Set();
  let usedChars = 0;
  const tryTake = (item, { slotCap = maxMessages, charCap = maxChars } = {}) => {
    if (taken.has(item.idx) || selected.length >= slotCap) return false;
    const extra = (selected.length ? 1 : 0) + item.line.length;
    if (usedChars + extra <= charCap) {
      taken.add(item.idx);
      selected.push(item);
      usedChars += extra;
      return true;
    }
    if (charCap === maxChars && selected.length === 0 && maxChars > 0) {
      taken.add(item.idx);
      selected.push({ ...item, line: item.line.slice(0, maxChars) });
      usedChars = Math.min(item.line.length, maxChars);
      return true;
    }
    return false;
  };

  // 先为最近待用户拍板事项与最新交付结论留出少量席位和字符预算，避免纯聊天把尾部结论全部挤出窗口。
  const hasUser = items.some((item) => item.isUser);
  const reserveSlotCap = !hasUser
    ? maxMessages
    : (maxMessages > 1 ? Math.min(maxMessages - 1, Math.max(1, Math.min(Math.floor(maxMessages / 4), 6))) : 0);
  const pendingSlotCap = !hasUser ? maxMessages : Math.max(1, Math.ceil(reserveSlotCap / 2));
  const reserveCharCap = hasUser ? Math.floor(maxChars * 0.4) : maxChars;

  let pendingTaken = 0;
  for (let i = items.length - 1; i >= 0 && pendingTaken < pendingSlotCap && selected.length < reserveSlotCap; i -= 1) {
    if (items[i].isPendingDecision && tryTake(items[i], { slotCap: reserveSlotCap, charCap: reserveCharCap })) {
      pendingTaken += 1;
    }
  }
  for (let i = items.length - 1; i >= 0 && selected.length < reserveSlotCap; i -= 1) {
    if (items[i].isDelivery) tryTake(items[i], { slotCap: reserveSlotCap, charCap: reserveCharCap });
  }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].isUser) tryTake(items[i]);
  }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (!items[i].isUser) tryTake(items[i]);
  }
  selected.sort((a, b) => a.idx - b.idx);
  return selected.map((item) => item.line).join('\n');
}
