/**
 * 群聊模式（Scheme B）与「谁该开口」的纯逻辑：零 IO、零 clock、不引 store/config。
 *
 * ## 为什么要有「全员群聊」模式
 *
 * 老群是 lead 制：用户说一句话，只有负责人接，再由它 @ 成员派活。
 * 对闲聊、表态、开放讨论这类消息，这条路很别扭 —— 用户说一句笑话，
 * 负责人一本正经地拆解分工，或者为了「让大家都参与」把全员 @ 一圈。
 *
 * open 模式下：一条群消息默认所有人都看得到、都可以自然接一句，
 * 谁来接由「用户有没有点名」决定，而不是让负责人转一道手。
 *
 * 但**必须严防误伤**：「大家的 PR 我都看了」不是在呼唤全员，
 * 把这种句子当成广播会让整组人同时开口 —— 比漏掉更糟。所以
 * `hasNaturalGroupCall` 只认很窄的几种呼唤句式，且明确排除定语。
 */

/** 支持的模式。老群没有这个字段 → `lead`。 */
export const GROUP_CHAT_MODES = ['lead', 'open'];

/**
 * 规范化群聊模式。
 *
 * 兼容：老 state.json 没有 `chatMode`、值被写成别的字符串、传 null。
 *
 * @param {unknown} raw
 * @returns {'lead'|'open'}
 */
export function normalizeGroupChatMode(raw) {
  return String(raw ?? '').trim().toLowerCase() === 'open' ? 'open' : 'lead';
}

/** 句首/标点之后的位置（中文标点与空白都算边界）。 */
const LEAD_BOUNDARY = '(?:^|[\\s，,。！？!?;；:：])';

/**
 * 前置条件：这里是不是在**呼唤**全员（而不是在说「大家的东西」）。
 *
 * `(?![的之])` 是这条规则的核心：中文里「大家的 X」「所有人的 Y」
 * 是定语，后面一定跟着「的/之」。把它们排除掉，才不会把
 * 「大家的 PR 我都看了」当成广播。
 */
const CALL_PATTERNS = [
  // 各位 / 大伙(儿) / 全员 / 所有人 —— 后面不能跟「的/之」
  // ★ `儿` 也要排除：正则回溯会让「大伙」(不带儿) 先匹配成功，
  //   于是「大伙儿的意见」被误判成群呼 —— 少这个字符就是真机刷屏。
  new RegExp(`${LEAD_BOUNDARY}(?:各位|大伙(?:儿)?|全员|所有人)(?![的之儿])`),
  // 大家 + 一个明确的呼唤动作
  new RegExp(
    `${LEAD_BOUNDARY}大家(?:都|也|觉得|看看|看下|说|聊|来|点|试试|同意|怎么|有没有|在吗|好|辛苦|早|晚安|一起)`,
  ),
  // 大家 单独成句（「大家。」「大家，」）
  new RegExp(`${LEAD_BOUNDARY}大家(?:[，,。！？!?]?$)`),
  // 你们几个 / 你们各位 / 你们能给我… / 你们看看…
  // ★ 第二段那些动词是「你们 + 动作」的呼唤句式（「你们能给我差评吗」
  //   「你们可以看看吗」）。但「你们的」「你们之」是定语，不能命中 ——
  //   所以这里一个都**不能**包含「的/之」。
  /你们(?:都|几个|各位|大家|全员|每人|各自|一块|一起|能|可以|觉得|怎么|看看|看下|试试|给|来|说|要|会|有)/,
  // 统一给我点赞 / 统一表个态 —— 中文里另一种很明确的群呼（不是「统一的标准」）
  /统一(?:给|点|来|回|表|说|看)/,
];

/** 英文的同类呼唤（大小写不敏感）。 */
const CALL_EN = /(?:^|[\s,!.?])(?:everyone|everybody|all of you|you all|hey guys|hey team)(?:$|[\s,!.?])/i;

/**
 * 这句话是不是在明确呼唤全员？
 *
 * @param {string} text
 * @returns {boolean}
 */
export function hasNaturalGroupCall(text) {
  const s = String(text ?? '');
  if (!s.trim()) return false;
  if (CALL_EN.test(s)) return true;
  return CALL_PATTERNS.some((re) => re.test(s));
}

/**
 * 决定这一波谁开口。
 *
 * 优先级（顺序本身就是语义，不能换）：
 *   1. 开群仪式（kickoff）：只叫负责人；
 *   2. 明确 @all：除发言者之外全员 + 标记 broadcast；
 *   3. 点名若干人：就是那几个人（用户自己发的消息算 directMention）；
 *   4. open 模式且这句是用户说的：全员 + broadcast；
 *   5. 用户自然呼唤（"各位"/"大家都来看看"）：全员 + broadcast；
 *   6. 兜底：负责人（老 lead 模式的行为，一个字都没变）。
 *
 * @param {object} p
 * @param {string} [p.chatMode]
 * @param {Array<{id:string}>} [p.members]
 * @param {string|null} [p.leadId]
 * @param {string} [p.text]
 * @param {string|null} [p.openerBotId] 这句话是哪个 bot 说的（null = 用户说的）
 * @param {boolean} [p.kickoff]
 * @param {{all?:boolean, found?:string[]}|null} [p.mentionResult]
 * @returns {{speakers:string[], broadcast:boolean, directMention:boolean, why:string}}
 */
export function resolveOpeningDispatch({
  chatMode = 'lead',
  members = [],
  leadId = null,
  text = '',
  openerBotId = null,
  kickoff = false,
  mentionResult = null,
} = {}) {
  const list = Array.isArray(members) ? members : [];
  const others = list.filter((m) => m?.id && m.id !== openerBotId);
  const everyone = () => others.map((m) => m.id);
  const fallback = leadId && leadId !== openerBotId ? leadId : others[0]?.id ?? null;

  if (kickoff) {
    return {
      speakers: fallback ? [fallback] : [],
      broadcast: false,
      directMention: false,
      why: 'kickoff',
    };
  }

  const all = mentionResult?.all === true;
  if (all) {
    return { speakers: everyone(), broadcast: true, directMention: false, why: 'mention_all' };
  }

  const named = (mentionResult?.found ?? []).filter((id) => id && id !== openerBotId);
  if (named.length) {
    return {
      speakers: named,
      broadcast: false,
      // 用户自己发的消息点名 = 直接点名；同事点名只是派活
      directMention: !openerBotId,
      why: 'named',
    };
  }

  if (!openerBotId) {
    if (normalizeGroupChatMode(chatMode) === 'open') {
      return { speakers: everyone(), broadcast: true, directMention: false, why: 'open_mode' };
    }
    if (hasNaturalGroupCall(text)) {
      return { speakers: everyone(), broadcast: true, directMention: false, why: 'natural_group_call' };
    }
  }

  return {
    speakers: fallback ? [fallback] : [],
    broadcast: false,
    directMention: false,
    why: 'lead_default',
  };
}

/**
 * 全员广播的首波跑完之后，还要不要负责人再多讲一轮？
 *
 * 关键场景：open 模式下用户随口说一句，全员各回一句自然话。这时负责人
 * **没有派活**（没 @ 任何人）—— 强拉它做一次「波次复盘」或「收尾总结」，
 * 就是把闲聊变成汇报会。所以：广播首波且它没派活 → 不要。
 *
 * 其余情况完全沿用 `planClosing` 的语义（这里不重复实现，由调用方传入
 * 已经算好的两项，调用 planClosing 得到同样的结论）。
 *
 * @param {object} p
 * @param {boolean} [p.broadcastOpening]
 * @param {boolean} [p.leadDelegated]
 * @param {boolean} [p.leadSpokeThisRound]
 * @param {boolean} [p.memberSpokeAfterLead]
 * @returns {{needed:boolean, why:string}}
 */
export function shouldRunLeadFollowUp({
  broadcastOpening = false,
  leadDelegated = false,
  leadSpokeThisRound = false,
  memberSpokeAfterLead = false,
} = {}) {
  if (broadcastOpening && !leadDelegated) {
    return { needed: false, why: '全员广播首波未派活，自然收口' };
  }
  // 与 planClosing 一字不差的语义（保持既有行为；不在这里引它，避免循环依赖）
  if (!leadSpokeThisRound) return { needed: false, why: '老大这一轮还没发过言' };
  if (!memberSpokeAfterLead) return { needed: false, why: '老大已经收口了' };
  return { needed: true, why: '老大说完之后还有人交作业，需要它汇总收口' };
}
