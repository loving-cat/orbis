/**
 * 记忆摘要的"材料挑选"：纯函数，方便单测。
 *
 * 只挑真正有信息量的对话内容 —— 进度回执（"接到活/做完了"）、系统提示、
 * 引用指针、压缩提示条都不进摘要，否则几百条回执会把结论挤掉。
 */

import { createHash } from 'node:crypto';
import { countTurns } from './memory-policy.js';
import { isDecisionMessage } from './unread.js';

const DECISION_LABELS = {
  approved: '已批准',
  denied: '已拒绝',
  rejected: '已拒绝',
  expired: '已过期',
  consumed: '已执行',
};

function singleLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function decisionState(message) {
  const answer = singleLine(message.meta?.answer);
  const raw = singleLine(message.meta?.decision);
  const key = raw.toLowerCase();
  const decision = key === 'pending' ? '' : (Object.hasOwn(DECISION_LABELS, key) ? DECISION_LABELS[key] : raw);
  return { answer, decision };
}

export function isMemoryMaterial(message) {
  if (!message) return false;
  if (!(message.text ?? '').trim()) return false;
  if (message.kind === 'ref' || message.kind === 'compact') return false;
  if (message.authorType === 'system') return false;
  const meta = message.meta;
  // 派活没交成时图片留给用户查看，但不能把退还的图注当成私聊记忆。
  // 旧记录只有 progress: false，插话后的正常回复移除了该字段，仍应保留。
  if (meta?.progress === true || meta?.undelivered === true || meta?.waits === 'round') return false;
  if (meta?.dispatchId && (message.status === 'error' || message.status === 'aborted'
    || (meta.via === 'send_image' && meta.progress === false))) return false;
  return true;
}

/** 群聊一次索引整个来源窗口。增量里可能只有 v2.1.3 的答复，父用户消息在游标之前。 */
function sourceIndex(messages) {
  return new Map(messages.filter((m) => m?.id).map((m) => [m.id, m]));
}

function hiddenInGroup(message) {
  const meta = message.meta ?? {};
  return meta.internal === true || meta.progress === true || (meta.groupInternal === true && !isDecisionMessage(message));
}

function isDelegatedDelivery(message) {
  return message.kind === 'delegated' && message.meta?.via === 'message_bot' && message.meta.delegated === true;
}

function isLiveReply(message) {
  return message?.authorType === 'bot' && (message.status === 'streaming' || message.status === 'retrying');
}

function materialRole(message, sources, leadBotId) {
  if (!isMemoryMaterial(message)) return null;
  const meta = message.meta ?? {};
  // 群里的可见性和最终正文在收尾时才确定。占位和草稿不能确认成交付。
  if (sources && (hiddenInGroup(message) || isLiveReply(message))) return null;
  if (message.authorType === 'user') return 'user';
  if (isDecisionMessage(message)) return 'decision';
  if (!sources) return 'other'; // 私聊沿用原有材料范围。
  if (meta.groupClosing === true || meta.groupUserFacing === true) return 'delivery';
  if (isDelegatedDelivery(message)) return 'delivery';
  if (meta.reFrom != null) return null;
  const parent = sources.get(meta.re);
  if (parent) {
    const fromUser = parent.authorType === 'user' && parent.roomId === message.roomId && !hiddenInGroup(parent);
    return fromUser ? 'delivery' : null;
  }
  return leadBotId && message.authorId === leadBotId ? 'other' : null;
}

export function isGroupMemoryMaterial(message, { leadBotId = null, sourceMessages = [] } = {}) {
  return materialRole(message, sourceIndex(sourceMessages), leadBotId) !== null;
}

function materialRows(messages, { roomKind, leadBotId, sourceMessages = messages }, earlierMessages = []) {
  const sources = roomKind === 'group' ? sourceIndex(sourceMessages) : null;
  const rows = [];
  // 页外只比对同房可见卡，额外指纹最多为一个窗口。读旧到新的聊天顺序，优先保留最近的卡。
  if (sources && earlierMessages.length) {
    for (let i = earlierMessages.length - 1; i >= 0 && rows.length < messages.length; i--) {
      const message = earlierMessages[i];
      if (isDecisionMessage(message) && materialRole(message, sources, leadBotId) === 'decision') {
        rows.push({ index: -1, message, role: 'decision' });
      }
    }
    rows.reverse();
  }
  for (const [index, message] of messages.entries()) {
    const role = materialRole(message, sources, leadBotId);
    if (role) rows.push({ index, message, role });
  }
  return rows;
}

export function memoryConversation(messages = [], opts = {}) {
  return materialRows(messages, opts).map((row) => row.message);
}

function checkpointMap(checkpoint) {
  if (checkpoint?.v !== 1 || !Array.isArray(checkpoint.cards)) return null;
  const cards = new Map();
  for (const entry of checkpoint.cards) {
    if (!Array.isArray(entry)) return null;
    const [id, hash] = entry;
    if (typeof id !== 'string' || typeof hash !== 'string' || !/^[\da-f]{64}$/.test(hash)) return null;
    cards.set(id, hash);
  }
  return cards;
}

/** 旧摘要缺指纹时补算已决卡，普通待答卡随下次写入建立基线。 */
export function memoryProgress(messages = [], summary = null, opts = {}) {
  const cursor = summary?.lastId;
  const cursorIndex = cursor ? messages.findIndex((message) => message.id === cursor) : -1;
  const group = opts.roomKind === 'group';
  const previous = group ? checkpointMap(summary?.decisionCheckpoint) : null;
  // 活跃气泡可原地收尾，message_bot 也可插在它之前。在这种快照里登记已定稿的可见材料。
  const streamMaterialIds = group && messages.some(isLiveReply) ? [] : null;
  const previousMaterials = group && Array.isArray(summary?.streamMaterialIds) ? new Set(summary.streamMaterialIds) : null;
  const cards = [];
  const changedDecisionIds = [];
  const conversation = [];
  const added = [];
  const newMessages = [];
  for (const { index, message, role } of materialRows(messages, opts, opts.earlierMessages)) {
    const outside = index < 0;
    let isNew = !outside && index > cursorIndex;
    let changed = false;
    if (group && role !== 'decision' && message.id) {
      streamMaterialIds?.push(message.id);
      if (previousMaterials) isNew = !previousMaterials.has(message.id);
      else if (!previous && cursorIndex >= 0 && isLiveReply(messages[cursorIndex]) && isDelegatedDelivery(message)) {
        // 老摘要未登记派活交付；流式游标前的可见交付随首次增量补齐。
        isNew = true;
      }
    }
    if (group && role === 'decision' && message.id) {
      const { answer, decision } = decisionState(message);
      const fields = [message.kind ?? 'text', singleLine(message.text), answer, decision];
      const hash = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
      cards.push([message.id, hash]);
      if (previous?.has(message.id)) {
        isNew = false; // 聊天顺序可因插队/移位变化，已经见过的卡不能再算一轮。
        changed = previous.get(message.id) !== hash;
      } else if (summary?.text) {
        // v1 游标之前缺卡意味着上批漏选。旧格式没有明细，只能补算可能已写成「待定」的结果。
        const historical = index <= cursorIndex;
        changed = previous && !outside ? historical : (historical || cursorIndex < 0) && Boolean(answer || decision);
      }
      if (changed) changedDecisionIds.push(message.id);
    }
    if (!outside || changed) conversation.push(message);
    if (isNew) added.push(message);
    if (isNew || changed) newMessages.push(message);
  }
  const previousTurns = Math.max(0, Number(summary?.count) || 0);
  return {
    conversation, newMessages, changedDecisionIds,
    cursorFound: cursorIndex >= 0,
    decisionCheckpoint: group ? { v: 1, cards } : null,
    streamMaterialIds,
    lastId: messages.at(-1)?.id ?? null,
    totalTurns: summary?.text ? previousTurns + countTurns(added) : countTurns(conversation),
  };
}

/** 只确认实际表达过的变化。跳过的卡保留旧指纹；超出观察范围或已删除的卡释放指纹。 */
export function checkpointForDigest(progress, previousCheckpoint, digestResult) {
  if (!progress.decisionCheckpoint) return null;
  const previous = checkpointMap(previousCheckpoint);
  const updates = new Set(progress.newMessages.map((m) => m.id));
  const covered = new Set(digestResult.coveredDecisionIds);
  const cards = [];
  for (const [id, current] of progress.decisionCheckpoint.cards) {
    const hash = !updates.has(id) || covered.has(id) ? current : previous?.get(id);
    if (hash) cards.push([id, hash]);
  }
  return { v: 1, cards };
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

function describeLine({ message, role, index }, group) {
  const name = role === 'user' ? '用户' : (message.authorName || 'bot');
  let who = name;
  let note = '';
  let category = role;
  let requiredNoteChars = 0;
  if (role === 'decision') {
    const { answer, decision } = decisionState(message);
    const reply = answer ? `用户回答：${answer}` : '';
    const verdict = decision ? `处理结果：${decision}` : '';
    note = group ? [verdict, reply].filter(Boolean).join('；') : (reply || verdict);
    category = note ? 'resolved' : 'pending';
    // 「已」不能代替「已拒绝」。自由回答可截短，但必须留下实质内容；两者都有时先送固定结论。
    requiredNoteChars = !answer && Object.values(DECISION_LABELS).includes(decision)
      ? note.length : note.length - (answer || decision).length + 1;
    if (group) who = `${note ? '用户已决策' : '待用户决策'}（${name}）`;
  } else if (group && role === 'delivery' && message.meta?.groupClosing === true) {
    who = `团队汇报（${name}）`;
  }
  return { index, id: message.id, category, prefix: `${who}：`, body: singleLine(message.text), note, requiredNoteChars };
}

function fitLine(item, group, perMessage, lineCap = Infinity) {
  const { prefix, body, note } = item;
  const cap = Math.min(perMessage, Math.max(0, lineCap - prefix.length));
  // 群里一条卡的预算包含问题与结果。长问题让出结论的位置，长回答也留一小段问题供模型辨认。
  // 私聊沿用原字符串 API 对决策卡正文的 20 字保留量。
  const reservedBody = Math.min(20, body.length, Math.floor(cap / 3));
  const noteCap = group ? Math.max(0, cap - reservedBody - 2) : Math.max(20, cap - 2);
  const shownNote = note.slice(0, noteCap);
  const suffix = shownNote ? `【${shownNote}】` : '';
  const bodyCap = !group && suffix ? Math.max(20, cap - suffix.length) : cap - suffix.length;
  const shownBody = body.slice(0, bodyCap);
  const line = (prefix + shownBody + suffix).slice(0, lineCap);
  const covered = item.category === 'pending' ? shownBody.length > 0
    : item.category === 'resolved' && shownNote.length >= item.requiredNoteChars;
  return { ...item, line, covered, clipped: shownBody !== body || shownNote !== note };
}

function digestResult(items, count, text, clipped = false) {
  return {
    text,
    truncated: clipped || items.length < count || items.some((item) => item.clipped),
    selectedIds: items.map((item) => item.id).filter(Boolean),
    coveredDecisionIds: items.filter((item) => item.covered).map((item) => item.id).filter(Boolean),
  };
}

function dmDigest(rows, maxMessages, maxChars, perMessage) {
  const tail = maxMessages > 0 ? rows.slice(-maxMessages) : [];
  const selected = tail.map((row) => fitLine(describeLine(row, false), false, perMessage));
  const full = selected.map((item) => item.line).join('\n');
  const start = Math.max(0, full.length - maxChars);
  let offset = 0;
  const kept = [];
  for (const item of selected) {
    const end = offset + item.line.length;
    if (end > start) kept.push(offset < start ? { ...item, covered: false } : item);
    offset = end + 1;
  }
  return digestResult(kept, rows.length, full.slice(start), start > 0);
}

function groupDigest(items, { maxMessages, maxChars, perMessage, changedDecisionIds }) {
  const latest = items.slice().reverse();
  const changedIds = new Set(changedDecisionIds);
  const changed = latest.filter((item) => changedIds.has(item.id));
  const latestOf = (category) => changed.find((item) => item.category === category)
    ?? latest.find((item) => item.category === category);
  const priorities = ['user', 'delivery', 'pending', 'resolved'].map(latestOf).filter(Boolean);
  if (!priorities.length && latest.length) priorities.push(latest[0]);
  const reserved = priorities.slice(0, Math.min(maxMessages, Math.ceil(maxChars / 2)));
  // 先满足短记录，剩余字符均分给较长的必选项。换行和作者标签也占预算。
  reserved.sort((a, b) => a.line.length - b.line.length);
  let available = maxChars - Math.max(0, reserved.length - 1);
  const selected = new Map();
  for (const [i, item] of reserved.entries()) {
    const share = Math.floor(available / (reserved.length - i));
    const fitted = item.line.length <= share ? item : fitLine(item, true, perMessage, share);
    selected.set(item.index, fitted);
    available -= fitted.line.length;
  }
  const take = (item) => {
    if (selected.has(item.index) || selected.size >= maxMessages) return;
    const extra = item.line.length + (selected.size ? 1 : 0);
    if (extra > available) return;
    selected.set(item.index, item);
    available -= extra;
  };
  for (const item of latest) if (item.category === 'user') take(item);
  for (const item of changed) take(item);
  for (const item of latest) take(item);
  const ordered = Array.from(selected.values()).sort((a, b) => a.index - b.index);
  return digestResult(ordered, items.length, ordered.map((item) => item.line).join('\n'));
}

function budget(value, fallback) {
  const limit = Number(value ?? fallback);
  return Number.isNaN(limit) ? fallback : Math.max(0, Math.floor(limit));
}

/** 给调用方返回实际选材及三个预算的截断事实；被可见性过滤的消息不算截断。 */
export function buildMemoryDigestResult(messages = [], opts = {}) {
  const maxMessages = budget(opts.maxMessages, 60);
  const maxChars = budget(opts.maxChars, 12000);
  const perMessage = budget(opts.maxCharsPerMessage, 500);
  const rows = materialRows(messages, opts);
  if (opts.roomKind !== 'group') return dmDigest(rows, maxMessages, maxChars, perMessage);
  const items = rows.map((row) => fitLine(describeLine(row, true), true, perMessage));
  return groupDigest(items, { maxMessages, maxChars, perMessage, changedDecisionIds: opts.changedDecisionIds });
}

export function buildMemoryDigest(messages = [], opts = {}) {
  return buildMemoryDigestResult(messages, opts).text;
}
