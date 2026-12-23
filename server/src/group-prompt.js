/**
 * 群聊的**会话层**：谁先开口、每个人能看见什么、提示词怎么拼。
 *
 * 这一层**几乎全是纯逻辑**：
 *   · 输入是房间、成员、消息列表；
 *   · 输出是一个 id 列表或一段字符串。
 * 因此可以直接单测，不需要把 PiRunner 的原型方法整个打桩 ——
 * 例如验"@点名时是不是只叫被点名的"。
 *
 * 唯一的外部依赖是 store（查 bot、查消息游标），没有网络、没有模型、
 * 没有 session，也不写任何东西。
 */
import { store as defaultStore } from './store.js';
import { resolveOpeningDispatch } from './group-mode.js';
import { parseMentions, rosterLine } from './mentions.js';
import { clipMessage, trimTranscript } from './transcript-budget.js';
import { isLeadOfRoom, isDelegatingLead } from './role-tools.js';
import { formatReactionsForContext, normalizeReactionsMap } from './reactions.js';

/** 部门成员（含老大）+ 老大 id。老大的 id 不在名单里时退回第一个 */
export function departmentOf(room, store = defaultStore) {
  const members = room.botIds.map((id) => store.getBot(id)).filter(Boolean);
  const leadId =
    room.leadBotId && members.some((m) => m.id === room.leadBotId)
      ? room.leadBotId
      : (members[0]?.id ?? null);
  return { members, leadId };
}

/**
 * 一条消息进来时，该谁先开口。
 *
 *   · @点名 → 只叫被点名的（@all 就是除自己外全员）
 *   · 否则**部门老大先接**（老大负责把活拆开分下去）
 *   · 部门刚成立（kickoff）→ 直接交给老大安排
 */
function openingPlanOf(room, { text = '', openerBotId = null, kickoff = false, store = defaultStore } = {}) {
  const { members, leadId } = departmentOf(room, store);
  const mentionResult = parseMentions(text, members, { selfId: openerBotId });
  return resolveOpeningDispatch({
    chatMode: room?.chatMode,
    members,
    leadId,
    text,
    openerBotId,
    kickoff,
    mentionResult,
  });
}

/**
 * 这一波谁开口（对外形状仍是 `string[]`，完全兼容既有调用方与单测）。
 *
 * 真正的决策在 `planOpeningWave`（那里还带 broadcast / directMention）。
 */
export function openingSpeakers(
  room,
  { text = '', openerBotId = null, kickoff = false, store = defaultStore } = {},
) {
  return openingPlanOf(room, { text, openerBotId, kickoff, store }).speakers;
}

/**
 * 首波派发计划：说话的人 + 这是不是「全员广播」+ 是不是用户直接点名。
 *
 * 编排器要用后两个标记决定：
 *   · 广播里成员 PASS 就**干净删掉**气泡（不然一群人都留"我不参与"的说明 = 刷屏）；
 *   · 广播首波没人被派活时，不要把负责人再拉进波次复盘 / 收尾总结。
 *
 * @returns {{speakers:string[], broadcast:boolean, directMention:boolean, why:string}}
 */
export function planOpeningWave(
  room,
  { text = '', openerBotId = null, kickoff = false, store = defaultStore } = {},
) {
  return openingPlanOf(room, { text, openerBotId, kickoff, store });
}

/** 同事之间的长结论只留这么多字（保头尾）。派给它的活、用户和上级的话不受这个限制 */
export const PEER_CLIP_CHARS = 1600;

/**
 * 这条消息对「正在读记录的这个 bot」是不是必须看全的：
 *   · 用户说的话 —— 用户是最高权威；
 *   · 部门老大 / 主控说的话 —— 派活和改口径都从这里来；
 *   · 点了它名字（@ 它或 @all）的话 —— 那就是派给它的活。
 * 派活正文被截断，受派人就只能靠猜范围干活；要叫的人的 @ 也可能恰好在被截掉的那段里。
 */
export function isAddressedToReader(m, { readerId, leadId = null, chiefId = null, members = [] } = {}) {
  if (!m) return false;
  if (m.authorType === 'user') return true;
  if (m.authorId && (m.authorId === leadId || m.authorId === chiefId)) return true;
  if (!readerId || !members.length) return false;
  const { all, found } = parseMentions(m.text ?? '', members, { selfId: m.authorId ?? null });
  return all || found.includes(readerId);
}

/**
 * 某个成员"还没看过"的那段记录 —— 用游标（seenCursor）算位置，
 * 已经说过的、自己说的、没写完的都不给它看。
 *
 * 三重收口：
 *   · 条数（默认 30 条）—— 防止把整个房间倒给它；
 *   · 字数预算（默认 12000 字）—— 真实群聊里单条能有四千多字；
 *   · 同事的长结论按 PEER_CLIP_CHARS 保头尾截断，预算按截断后的长度记。
 * 派给它的活、用户和上级的话不受这三重限制（见 isAddressedToReader）。
 * 其它消息越新越重要，所以预算从新往旧装。
 */
export function transcriptFor(roomId, botId, limit = 30, { maxChars = 12000, store = defaultStore } = {}) {
  const list = store.listMessages(roomId, { limit: 200 });
  const cursor = store.seenCursor(roomId, botId);
  let start = 0;
  if (cursor) {
    const idx = list.findIndex((m) => m.id === cursor);
    if (idx >= 0) start = idx + 1;
  }
  // ★ 自己的回复一律不重读，**但“经备用模型回的那几条”例外**：
  //   那一轮跑的是内存会话（#fb），正常会话的 JSONL 里只有消息、没有上下文。
  //   不放行它们，下一轮切回原模型时就不知道自己已经答过什么，
  //   会把同一件事再回一遍。
  // ★ `selfFallback` 是给**读它的这个 bot 自己**的标记：同一房间里别的同事读到
  //   这条消息时不该看到「你上次…」这种第二人称（那不是他们说的）。所以过滤时按
  //   当前 reader 判定，标注只在 composeGroupPrompt 里按同一个标记加。
  const fresh = list
    .slice(start).filter((m) => m.meta?.waits !== 'round')
    .filter((m) => (m.authorId !== botId || m.meta?.viaFallback === true)
      && !m.meta?.extensionActionId && m.status === 'done' && (m.text ?? '').trim())
    .map((m) => (m.authorId === botId && m.meta?.viaFallback === true
      ? { ...m, selfFallback: true }
      : m));

  const room = store.getRoom(roomId);
  const { members, leadId } = room ? departmentOf(room, store) : { members: [], leadId: null };
  const chiefId = store.mainBot()?.id ?? null;
  const addressed = (m) => m.selfFallback === true
    || isAddressedToReader(m, { readerId: botId, leadId, chiefId, members });
  const { items, dropped } = trimTranscript(fresh, {
    maxChars,
    maxItems: limit,
    mustKeep: addressed,
    capOf: (m) => (addressed(m) ? Infinity : PEER_CLIP_CHARS),
  });
  // 展示时要知道哪些不能截：打上标记（拷贝一份，不动 store 里的消息对象）
  const out = items.map((m) => (addressed(m) ? { ...m, keepFull: true } : m));
  const omittedUnread = countUnreadOutsideWindow(roomId, botId, list.length, store);
  out.droppedCount = dropped + omittedUnread;
  return out;
}

/**
 * 「bot 读到的位置之后、又被窗口挤掉」的条数。
 *
 * 举例：房间 500 条，bot 的 cursor 停在第 400 条（前 400 条都读过），
 * 窗口只留最后 200 条（第 300–500 条）。
 *
 *   未读起点 = cursor 在完整列表里的下标 + 1   （= 400）
 *   窗口起点 = 完整列表长度 - windowSize       （= 300）
 *   被挤掉的未读 = max(0, 窗口起点 - 未读起点)  →  300 - 400 < 0  →  0
 *
 * 房间 300 条、已全部读完 → cursor 是最后一条，未读起点 = 300，
 * 窗口起点 = 100，100 - 300 < 0 → 0（**不虚报**）。
 *
 * 房间 550 条、cursor 停在第 300 条 → 未读起点 300、窗口起点 350，
 * 被挤掉 50 条 —— 这才是"有新内容但看不到"的真实数量。
 *
 * cursor 找不到（消息已被裁掉/删除）时保守返回 0：宁可少报，
 * 也不要让模型以为自己漏看了一大段并不存在的未读。
 *
 * @param {number} windowSize 窗口里保留了多少条（listMessages 的 limit）
 */
function countUnreadOutsideWindow(roomId, botId, windowSize, store = defaultStore) {
  try {
    const all = store.messages?.get?.(roomId);
    if (!Array.isArray(all) || all.length <= windowSize) return 0;

    const windowStart = all.length - windowSize;
    const cursor = store.seenCursor(roomId, botId);

    // 没有 cursor：从没读过任何一条，窗口外全都是未读
    if (!cursor) return Math.max(0, windowStart);

    const idx = all.findIndex((m) => m.id === cursor);
    if (idx < 0) return 0; // cursor 已不在列表里，不猜

    const unreadStart = idx + 1;
    return Math.max(0, windowStart - unreadStart);
  } catch {
    return 0;
  }
}

/**
 * 房间当前的消息位置（用于标记"本轮从哪里开始"）。
 * @returns {number} 最后一条消息的序号；空房间返回 -1
 */
export function lastDoneIndexAll(roomId, store = defaultStore) {
  const list = store.listMessages(roomId, { limit: 1 });
  return list.length ? store.listMessages(roomId, { limit: 100000 }).length - 1 : -1;
}

export function lastDoneIdOf(roomId, authorIds = [], store = defaultStore) {
  const set = new Set(authorIds);
  if (!set.size) return null;
  const list = store.listMessages(roomId, { limit: 100000 });
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.status !== 'done') continue; // 失败的消息不算"说过话"
    if (m.authorType !== 'bot') continue;
    if (set.has(m.authorId)) return m.id;
  }
  return null;
}

export function isStrictlyAfter(roomId, refId, targetId, store = defaultStore) {
  if (!refId || !targetId) return false;
  return compareMessageOrder(roomId, refId, targetId, store) > 0;
}

function compareMessageOrder(roomId, idA, idB, store = defaultStore) {
  const list = store.listMessages(roomId, { limit: 100000 });
  const ia = list.findIndex((m) => m.id === idA);
  const ib = list.findIndex((m) => m.id === idB);
  if (ia < 0 || ib < 0) return null;
  return ia === ib ? 0 : (ib > ia ? 1 : -1);
}

/** 房间里最后一条消息的 id（推进游标用） */
export function lastMessageId(roomId, store = defaultStore) {
  const list = store.listMessages(roomId, { limit: 1 });
  return list[list.length - 1]?.id ?? null;
}

/** 摘录：先按字素簇切，别把 emoji 劈成孤立代理（Node 里是按码点） */
function excerpt(text, max) {
  const chars = [...String(text ?? '').replace(/\s+/g, ' ').trim()];
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max).join('')}…`;
}

/**
 * 用户最新那条消息上的**表态现状**（一行客观事实，给负责人的游标盲区用）。
 *
 * ★ 为什么需要它
 *
 *   成员对用户的话只想表示「收到 / 好笑」时，正确做法是**只点表情、不发文字**
 *   （纯表态会静默收口，气泡都不留）。可这让负责人产生了**游标盲区**：它的
 *   未读游标停在用户那条之前，`fresh` 里看不到用户那条、也看不到谁点过 ——
 *   于是它以为「用户说了没人理」，转头又把全员催一遍。
 *
 *   这里不看游标，直接从房间里捞用户最新那条的 `reactions`，说清“谁点了几个”。
 *   哪怕 fresh 是空的，这行也会出现。用户那条已经在 fresh 里时返回 `''`
 *   ——那一行本来就带了 `[表态: …]`，不重复输出。
 *
 * @param {{messages?:Array<object>|null, roomId?:string|null, fresh?:Array<object>, members?:Array<object>, store?:object}} p
 * @returns {string}
 */
export function latestUserReactionSummary({
  messages = null,
  roomId = null,
  fresh = [],
  members = [],
  store = defaultStore,
} = {}) {
  const list = Array.isArray(messages)
    ? messages
    : (roomId ? store.listMessages(roomId, { limit: 50 }) : []);
  // 「有内容」= 有正文，或有附件（纯附件消息也是用户说的话，不能跳过）
  const hasBody = (m) => Boolean(String(m?.text ?? '').trim())
    || (Array.isArray(m?.attachments) && m.attachments.length > 0);
  let latestUser = null;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (msg?.authorType !== 'user' || msg.meta?.waits === 'round') continue;
    if (!hasBody(msg)) continue;
    latestUser = msg;
    break;
  }
  if (!latestUser) return '';
  const reactions = normalizeReactionsMap(latestUser.reactions);
  const emojis = Object.keys(reactions);
  if (!emojis.length) return '';
  // 已经在这批未读里了：那一行自带 [表态: …]，不再重复
  if (Array.isArray(fresh) && fresh.some((m) => m?.id === latestUser.id)) return '';

  const nameById = new Map();
  for (const member of members) {
    const id = String(member?.id ?? '').trim();
    const name = String(member?.name ?? '').trim();
    if (id && name) nameById.set(id, name);
  }
  const resolveActorName = (actorId) => {
    if (actorId === 'user') return '用户';
    const id = String(actorId).replace(/^bot:/, '');
    return nameById.get(id) || store.getBot?.(id)?.name || '';
  };
  const note = formatReactionsForContext(reactions, resolveActorName);
  if (!note) return '';
  const actors = new Set();
  for (const emoji of emojis) {
    for (const actorId of reactions[emoji]) actors.add(actorId);
  }
  // 纯附件消息没有正文：摘录用一句固定说明，别显示成空引号
  const body = String(latestUser.text ?? '').trim() ? excerpt(latestUser.text, 40) : '（附件消息）';
  return `【用户最新消息的表态现状】「${body}」 ${note}（共 ${actors.size} 人）`;
}

/** 给某个成员看的提示词：我是谁、同事是谁、老大是谁、现在轮到我了 */
export function composeGroupPrompt(
  room,
  bot,
  fresh,
  {
    isLead = false,
    reason = '',
    members = [],
    leadId = null,
    order = null,
    closing = false,
    managed = false,
    // 这一轮是不是**用户直接点名**（不是同事派活）。用户点名时不许诱导它回 [PASS]。
    userAddressed = false,
    // 这一轮是**全员广播**（open 模式 / @all / 用户自然呼唤全员）：
    // 所有人都同时看到了用户这句话，不需要谁再转述或组织。
    broadcast = false,
    // 记录被裁掉了几条：由 transcriptFor 给出；没传就看数组上挂的属性
    droppedCount = null,
  } = {},
) {
  const lead = members.find((m) => m.id === leadId) ?? null;
  const peers = members.filter((m) => m.id !== bot.id);
  const roleRoom = {
    ...room,
    kind: room.kind ?? 'group',
    botIds: room.botIds ?? members.map((member) => member.id),
    leadBotId: room.leadBotId ?? leadId,
  };
  const soloLead = isLead && bot.role !== 'main' && !isLeadOfRoom(roleRoom, bot.id);

  const head = [
    `【部门】${room.name}${room.topic ? ` —— ${room.topic}` : ''}`,
    lead
      ? `【部门老大】${lead.emoji ?? ''}${lead.name}${lead.id === bot.id ? '（就是你）' : ''}`
      : '',
    `【同事】${peers.map((m) => rosterLine(m, { isLead: m.id === leadId })).join('、') || '（暂时没有）'}`,
    '',
    // 发言顺序与并发：被叫的顺序就是老大 @ 的顺序（老大定先后）。
    // 同时要说清"你们是并行的"，不然它们会以为得排队等人说完。
    order ? `你是这一轮**第 ${order.index} 个**被叫到的（顺序由部门老大决定）。` : '',
    '同一批被叫到的人**同时开干**（各干各的，不用等人）；谁先干完谁先发言。',
    '你可以 @ 别人接着做 —— 那就是下一波。',
    '',
    // 群里要连续推进任务：卡片会让人停下来等，任务就卡住了。
    isDelegatingLead(roleRoom, bot)
      ? '★ 群里收到活先拆解并派给成员，收到结果后核对交付。'
      : '★ 群里收到活就**先执行**：需要确认的事写在回复正文里，然后继续把能做的部分做完。',
    '  不要用询问卡片（ask_user）停下来等用户点 —— 那张卡是私聊里才用的。',
    '',
    // ★ 受管执行是单目标：这一轮只跑负责人本人。
    //   但负责人正文里的 @ 会被系统解析成持久子任务，成员随后被真正唤醒。
    //   所以 @ 就是派活；一次 @ 一个名字，并写清要它做什么。
    isDelegatingLead(roleRoom, bot) && order !== null
      ? '★ @ 同事就是派活：系统会为它建一份子任务并唤醒它。一次 @ 一个名字，写清要它做什么、交付什么。'
      : '',
    '规则：写「@同事名字」就是把这件事交给它（它会接着干、交回来）；',
    '只写名字不带 @ 就只是提到它，不会派活。',
    // ★ 对话与派活是两件事。没有这一条，模型遇到不确定的地方只会
    //   闷头猜（或者干脆停在那里），而不是问一句。
    '★ 同事的话里有你判断不了的地方（缺前提、前提打架、范围不清）就先问，别猜着往下做：',
    '  用 reply_bot（就近回一句，对方直接答，不开工），或在群里 @ 它 + 问句。',
    '  问要具体：说清你卡在哪一步、需要它给什么。',
    '  反过来，同事问你的也要答 —— 一句话说清就行，不要借机重新汇报。',
  ].filter(Boolean);

  const parts = [head.join('\n')];

  // ★ 负责人游标盲区：成员只是纯表态（没发文字气泡）时，负责人的未读游标
  //   停在更早的位置，fresh 里根本没有这条、也没有谁点过 —— 它会以为
  //   “用户说了没人理”再把全员催一遍。这里不看游标，无条件补一行客观现状；
  //   fresh 为空时也看得到。
  const userReactionSummary = latestUserReactionSummary({
    roomId: room.id, fresh, members, store: defaultStore,
  });
  if (userReactionSummary) parts.push('', userReactionSummary);

  if (fresh?.length) {
    // ★ 发言人名字按 authorId 现查最新花名册：Bot 刚改完名时，未读记录里的
    //   authorName 还是旧快照 —— 不查的话同一轮里同事称呼前后不一致。
    const nameById = new Map();
    for (const member of members) {
      const id = String(member?.id ?? '').trim();
      const name = String(member?.name ?? '').trim();
      if (id && name) nameById.set(id, name);
    }
    const lines = fresh.map((m) => {
      const freshName = m.authorType === 'bot' && m.authorId
        ? (nameById.get(String(m.authorId)) ?? '')
        : '';
      const who = m.authorType === 'user'
        ? '用户'
        : (freshName || m.authorName);
      const body = (m.text ?? '').trim();
      // 派给它的活、用户和上级的话原文照给（keepFull 由 transcriptFor 标记）；
      // 同事的长结论保头尾：结论和数字常在末尾，只留开头会砍掉最关键的
      const shown = m.keepFull ? body : clipMessage(body, PEER_CLIP_CHARS);
      const gap = m.gapBefore ? `（中间省略 ${m.gapBefore} 条）\n` : '';
      // ★ 自己经备用模型回的那条要**标明**：那不是「同事说的」，是「你上次说的」。
      //   不标的话下一轮模型会把它当成别人的输出，重复回答或者否定自己。
      const fallbackNote = m.selfFallback === true ? ' [你上次经备用模型已回复]' : '';
      // 表态：按稳定 ID 现查当前名字（Bot 改名后这里立刻同步）
      const reactionNote = formatReactionsForContext(m.reactions, (actorId) => {
        if (actorId === 'user') return '用户';
        const id = String(actorId).replace(/^bot:/, '');
        // 本部门成员优先（含刚改名的最新花名册），再兜底 store
        return nameById.get(id) || defaultStore.getBot?.(id)?.name || '';
      });
      return `${gap}${who}${fallbackNote}: ${shown}${reactionNote ? ` ${reactionNote}` : ''}`;
    });
    const dropped = Number(droppedCount ?? fresh?.droppedCount ?? 0);
    parts.push(
      '',
      dropped > 0
        ? `【群里刚刚发生的事（补给你的记录，更早的 ${dropped} 条已省略）】`
        : '【群里刚刚发生的事（补给你的记录）】',
      ...lines,
    );
  }

  const rules = soloLead && !closing
    ? [
        `你是「${room.name}」当前唯一的执行成员，直接完成用户交办的任务。`,
        '没有其他成员可派活时，按现有工具和审批规则自行查询、执行并提交结果。',
        '不要向不存在的同事派活；无法完成时说明已尝试的步骤和具体阻塞。',
      ]
    : isLead
    ? closing
      ? [
          `你是「${room.name}」的**部门老大**，现在给大家这次讨论收个尾。`,
          '',
          '所有人都交完结果了，直接用自然的话向用户汇报清楚：',
          '1. 先说总结论（做成了什么 / 还卡在哪里），别写周报腔。',
          '2. 有下一步建议就顺口提一两句最重要的，按轻重排好。',
          '3. 不要复述成员原文，不要客套，不要再派活，不要再 @ 任何人。',
          '4. 这就是最后一条回复，用户看完就知道结论与取舍。',
        ]
      : [
        `你是「${room.name}」的**部门老大**。这个部门收到的活，由你先接。`,
        '',
        '★ 你是**多人部门的负责人**：默认**先派活** —— 把活**派给对应的专职成员**，你负责拆解 / 验收 / 汇总。',
        '  **边界要说清楚**：',
        '  · 自己直接做：纯问答；只读查一眼确认状态；极小的一句确认；',
        '    用户明确说「你直接改 / 你自己弄」；或成员失败无人可接时的兜底；',
        '  · 默认派给对应的专职成员（**哪怕只需 1 个人**）：凡涉及写新功能、改代码、补测试、',
        '    写脚本、长耗时跑全量验证、专项调研 —— 都拆给专职成员做；',
        '    ★ 不要因为「只需要一个人」或「自己顺手能改」就替成员干了。',
        '  · 只有你手上才有那个上下文（刚看过的屏幕 / 刚读到的报错）时，才自己上；',
        '  ★ 自己干完要说一句「这件事我直接做了，因为 …」，让用户看得见发生了什么。',
        '    不要默默接手后当成别人的交付汇报 —— 那会把掉链子的事故掩盖掉。',
        '  ★ **git 提交纪律**：除非用户明确要求提交，否则**不得擅自 `git commit`**（改动留在工作区等验收 / 确认后再提交）。',
        '',
        '你的做法：',
        '1. 先在心里把需求拆成具体的分工，想清楚每件活交给谁。',
        '2. **就在这个群里直接 @同事名字 沟通分工**——被 @ 的人会接着干活并在群里回复。',
        '   像真人在工作群里带团队那样沟通：自然、简练、有对话感，对每个被 @ 的同事用一两句自然的话交代清要做什么、交回什么和验收标准就行。',
        '   ★ 不要给每个人复制粘贴「做什么：/ 交回：/ 验收标准：」这种填表模板，也不要提及任何系统内部术语、工具名或底层调度细节。',
        '   需要自己先查资料就静静查完，想清楚了再一次发出来。',
        '   ★ 一旦在正文里 @ 同事派完活，就**立刻结束本轮发言**、不要再继续调工具自转——只有你结束本轮，这条派活消息才会发到群里并唤醒被 @ 的同事。',
        '   ★ 必须用 @ 在群里派，**不要用 message_bot 私信派活**：用户要看得见谁领了什么活。',
        '   message_bot 只用于「跨部门找人」；私信本部门同事会被拒绝。',
        '   ★ 你缺信息（数据、代码、文件内容、口径）时 —— 能派就先派给该查的人，',
        '     但如果只是查一眼的事，自己查完继续推进就行，别为了一次 ls 多等一轮。',
        '',
        '★ 有同事没交作业时（没动静 / 失败了），按这个顺序：',
        '   ① 先 @ 它再追问或补齐要求，把要做什么、怎么算通过讲明白；',
        '   ② 还不行就 @ 另一个同事接手，并在群里说清是谁没完成；',
        '   ③ 还是没人能接，**你自己上** —— 但必须在群里明说「因为 X 没完成，这活我接手了」。',
        '   不许悄悄干完当成别人的交付：用户会以为全员都交付了，掉链子的事故就被掩盖了。',
        '4. 大家交完结果后，用几句自然的话给用户一个结论（别再复述他们的原文）。',
        '5. 如果这条消息只是闲聊、确认、或者根本不用动手，就直接回答，不要派活。',
        managed
          ? '6. 这是受管任务，不要输出 [PASS]；全部做完用 task_report 报 apply_completion，缺少必须由用户提供的信息请报 need_input。'
          : '6. 不需要你接就只输出 [PASS]。',
        broadcast
          // ★ 全员广播时负责人**不是主持人**：它不该替大家组织发言，
          //   更不该为了"让大家都说一句"把全员再 @ 一遍（那就是刷屏）。
          ? '★ 全员已经同时看到这条消息了：如果是闲聊、表态或开放讨论，'
            + '像普通群成员一样直接自然回应或点个表情就行；'
            + '不要为了"让大家都说一句 / 点个赞"把全员再 @ 一遍；'
            + '只有确实需要拆解工程分工、跟进交付时，才 @ 具体成员派活。'
          : '',
      ].filter(Boolean)
    : [
        `你是「${room.name}」的成员，不是老大——**只做别人派给你的事**。`,
        '',
        '你的做法：',
        '1. 负责人或同事 @ 你，就把事干完再在群里直接同步结果。',
        '2. 像真人在工作群里跟同事碰头一样说话：先用一两句人话直说核心结论或发现，再按需附上文件路径或关键数字；不要套「交付文件：/ 结论：/ 主要证据：/ 校验通过 sha256 为…」这类公文式模板报告，不复述别人的话、不客套、不总结全场。',
        '3. 需要别人配合、发现前提矛盾或结论会影响其他同事时，直接 @ 对方在群里聊。',
        managed
          ? '4. 这是受管子任务：完成后直接说明结果并按任务要求交回，不要输出 [PASS]。'
          : broadcast
          // ★ 全员广播：每个人都能看到用户的话，能不能自然接一句由它自己判断。
          //   「和你无关就别插话」写清楚，避免全员抢话；同时给出表态这条安静的出口。
          ? '4. 这是**全员群聊**消息，所有人都直接看得到用户的话：'
            + "按你的专长自然回一两句人话，或者直接用 react_message(target='user') 给用户那条点个表情，然后安静结束"
            + '（输出 [PASS] 或不再发文字）。和你无关就不必插话，只输出 [PASS]；不要复读别人的话、不要抢话。'
          : userAddressed
            // ★ 用户直接点名时不能诱导它 [PASS]：那份回复会被静默删掉，
            //   用户看到的是"我 @ 了它，它原地消失"（Mac 实机 UX-3 根因 3）。
            ? '4. 这条是**用户直接点名**你的：必须给出可见回应（哪怕只有一句话）。'
              + '只有当你确实不该介入（例如用户 @ 了两个人、这件活明确是另一个人的）才输出 [PASS]。'
            : '4. 不需要你出手就只输出 [PASS]，不要输出其他任何字。',
      ];

  parts.push(
    '',
    closing
      ? `【现在轮到你收尾：${bot.emoji ?? ''}${bot.name}】${reason ? `（${reason}）` : ''}`
      : `【现在轮到你：${bot.emoji ?? ''}${bot.name}】${reason ? `（${reason}）` : ''}`,
    ...rules,
  );
  return parts.join('\n');
}
