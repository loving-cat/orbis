/**
 * 忙时意图路由器（纯逻辑、零 IO、不读时钟）。
 *
 * 解决什么问题：
 *   当后台 Work 会话正在执行工具或长命令时，用户新发一条消息，
 *   系统需要瞬间判别这是：
 *     · side_reply    —— 问进度、追问原因、闲聊（旁路只读秒回，后台零中断）
 *     · amend         —— 补充约束、顺手微调（口头确认 + steer 注入后台）
 *     · abort_replace —— 明确叫停、作废重来（精确中断并按新需求重开）
 *
 * 设计约束（对齐 SPEC-FULL-DUPLEX-V1 §3.1 与 DECISION-ROUTER.md）：
 *   1. 两段式路由：确定性规则能直接拍板时同步返回，绝不 await 让出事件循环，
 *      以免“停下”指令慢半拍生效。
 *   2. 保守安全兜底：不确定、模型超时或低置信度时，fallback 永远不返回
 *      `abort_replace`，宁可旁路先答一句或温和追加，也绝不误掐长耗时任务。
 */

import { mentionsStop, STOP_ACT, stopDirective } from './stop-intent.js';
import { hasConstraint, isRemark, readBusyText } from './work-intent.js';

export const DUPLEX_KIND = Object.freeze({
  sideReply: 'side_reply',
  amend: 'amend',
  abortReplace: 'abort_replace',
});

const VALID_KINDS = new Set(Object.values(DUPLEX_KIND));

/** 群里点着名用命令的口气问：「@张三 查一下日志？」多半是在派活，交给判定器。 */
const IMPERATIVE_MENTION_RE = /^@\S+\s+(?:把|帮我|去|改|写|跑|做|查|删)/;

/**
 * 同步预判忙时用户意图（不 await）。
 * 拿到明确结果时直接返回 `{ kind, decidedBy, confidence, reason }`；
 * 拿不准时返回 `kind: null`，交由外层决定是否询问 Jev 或走 `fallbackBusyInput`。
 */
export function classifyBusyInputSync({
  text = '',
  hasAttachments = false,
  explicitMode = 'auto',
  mode = 'steer',
  workSnapshot = null,
  roomKind = 'dm',
  openAsk = false,
} = {}) {
  const modeClean = String(explicitMode ?? 'auto').trim();
  if (modeClean && modeClean !== 'auto' && VALID_KINDS.has(modeClean)) {
    return {
      kind: modeClean,
      decidedBy: 'explicit',
      confidence: 1,
      reason: 'explicit_mode',
      // 明确选了「停下并替换」：话里没说停也算，原来那件不要了，改做这句话说的
      ...(modeClean === DUPLEX_KIND.abortReplace
        ? stopDirective(text) ?? { act: STOP_ACT.replace, cancel: true, rest: String(text ?? '').trim() } : {}),
    };
  }

  // 兼容既有显式 followUp 语义：明确排在当前轮次之后吸收，不走旁路只读
  if (mode === 'followUp') {
    return {
      kind: DUPLEX_KIND.amend,
      decidedBy: 'explicit',
      confidence: 1,
      reason: 'follow_up_mode',
    };
  }

  const clean = String(text ?? '').trim();
  // 停 / 取消 / 重来 / 换成别的：怎么算叫停见 stop-intent.js。act 决定停完还做不做事
  const stop = stopDirective(clean);
  if (stop) {
    return {
      kind: DUPLEX_KIND.abortReplace,
      decidedBy: 'rules',
      confidence: 0.96,
      reason: 'stop_phrase',
      ...stop,
      // 「先停一下，看这个」还带了文件：停完要看，不能只停
      ...(hasAttachments && stop.act === STOP_ACT.stop && stop.rest ? { act: STOP_ACT.replace } : {}),
    };
  }

  if (hasAttachments) {
    return {
      kind: null,
      decidedBy: 'rules',
      confidence: 0,
      reason: 'has_attachments',
    };
  }

  if (!clean) {
    return {
      kind: DUPLEX_KIND.sideReply,
      decidedBy: 'rules',
      confidence: 0.85,
      reason: 'empty_text',
    };
  }

  // 群里的一句反应由旁路接一句（说不清哪里不对的，顺便问清楚）。有卡片在等回答时，「可以」是在回答它
  if (roomKind === 'group' && !openAsk && isRemark(clean)) {
    return {
      kind: DUPLEX_KIND.sideReply,
      decidedBy: 'rules',
      confidence: 0.9,
      reason: 'remark',
    };
  }

  // 只在问、没提要求，才整句交给旁路。「进度怎么样了？不要提交」两样都有，要求必须送进正在干的那一轮
  const said = readBusyText(clean);
  if (!said.demand && !said.unsure) {
    if (said.progress) {
      return {
        kind: DUPLEX_KIND.sideReply,
        decidedBy: 'rules',
        confidence: 0.92,
        reason: 'status_or_question',
      };
    }

    const isGroupImperative = roomKind === 'group' && IMPERATIVE_MENTION_RE.test(clean);
    if (said.asks && !isGroupImperative && /[?？]\s*$/.test(clean) && clean.length <= 80) {
      return {
        kind: DUPLEX_KIND.sideReply,
        decidedBy: 'rules',
        confidence: 0.88,
        reason: 'short_question',
      };
    }
  }

  // 若快照阶段无信息且仍无法确认，保留 null 交给 Jev / fallback
  void workSnapshot;
  return {
    kind: null,
    decidedBy: 'rules',
    confidence: 0,
    reason: 'undecided',
  };
}

/**
 * 这句话是「给正在干的活补一句」还是「又来一件新活」？
 *
 * 为什么要分：群聊里用户插话，补充约束（"范围收窄到 A 股"）应该
 * 直接送到负责人正在跑的一轮里，不打断其他成员；而"第二轮需求""改个需求"
 * 是新任务，必须走正常的轮次排队（原有的「插话 = 打断重来」契约）。
 *
 * 判据刻意保守：短句 + 出现约束类词才算补充；拿不准一律当新任务
 * （宁可多开一轮，也不能把真正的新需求当成小补充吃掉）。
 */
const SUPPLEMENT_HINT_RE =
  /(顺便|顺带|补一句|补充|追加|再加|加上|加一条|改成|改为|换成|删掉|去掉|别动|别改|不要动|不要改|记得|别忘了|注意|只(?:看|要|算|保留|用)|收窄|限制|范围|口径|格式|先别|先按|对了|另外|还有|忘说了|提醒|背景|账号|参数)/;

/**
 * 「换题」信号：出现就**不是**补充，而是新需求 / 推翻重来。
 *
 * 为什么必须单独列：补充词表里有「另外」「还有」这类口语连接词，
 * 一旦有人用「另外，改个需求」「第二轮需求…」开头，只看补充词就会
 * 把一次整轮重做当成小补充吃掉 —— 那比多开一轮贵得多。
 */
const REQUEST_RESET_RE =
  /(?:第[二三四五六七八九十\d]+轮需求|改个需求|换个需求|新需求|重新开始|推翻|重做整个|全部重来)/;

/**
 * 这条在途消息是否已经写出**用户看得见的正文**（只有思考/工具过程不算）。
 *
 * 为什么需要这个判定：忙时插话之后，针对插话的回复必须落在消息流最底部。
 * 但"怎么落"取决于旧气泡有没有内容：
 *
 * | 旧气泡状态 | 做法 | 理由 |
 * |---|---|---|
 * | 还没有一个字 | 直接把气泡挪到插话之后 | 用户看不到任何跳动 |
 * | 已经写出半截 | 原位封口 + 插话之后另起一条 | 挪走会让读过的文字从上方消失（FD-0） |
 *
 * 判据只看 `text`：`steps` 是工具过程，`status: 'streaming'` 只说明它还在跑。
 */
export function hasVisibleBody(msg) {
  return String(msg?.text ?? '').trim().length > 0;
}

export function looksLikeSupplement(text) {
  const clean = String(text ?? '').trim();
  if (!clean) return false;
  // ★ 上限从 60 放宽到 300：真机上"忙的时候补一句"经常是带背景、账号、
  //   口径的一整段话（100+ 字），按 60 字判会把它们全当成新需求另起一轮，
  //   结果同一件事被做了两遍。300 字以内且是补充语气，就按补充处理。
  if (REQUEST_RESET_RE.test(clean)) return false;
  // 明确禁止操作或要求事前确认时，背景材料再长也必须赶上正在执行的那一轮。
  if (hasConstraint(clean)) return true;
  if (clean.length > 300) return false;
  if (SUPPLEMENT_HINT_RE.test(clean)) return true;
  // 「到哪了？标题用蓝色」：问的是手上这件，后面跟的也就是它的要求
  const said = readBusyText(clean);
  return said.asks && said.demand;
}

/**
 * 群里正忙，这句话既不是叫停、旁路也答不了：塞给正在干的那一个（true），还是排一轮新的（false）？
 * 两种都不打断别人，差别只是「现在就听到」和「做完再开始」。
 *
 * @param {object} p
 * @param {object} p.decision 分流结果
 * @param {string} p.text
 * @param {boolean} [p.direct] 该谁听没有疑问：负责人正在说话，或者用户点了名、那个人正在干
 */
export function joinsRunningWork({ decision, text, direct = false }) {
  if (decision?.kind !== DUPLEX_KIND.amend) return false;
  // 用户自己选的、判定器有把握的，直接生效；剩下的是兜底，自己再看一眼
  if (decision.decidedBy !== 'fallback') return true;
  if (REQUEST_RESET_RE.test(String(text ?? ''))) return false;
  return direct || looksLikeSupplement(text);
}

/** 保守安全兜底：永远不返回 `abort_replace`。 */
export function fallbackBusyInput({ text = '', hasAttachments = false } = {}) {
  const said = readBusyText(text);
  if (!hasAttachments && said.asks && !said.demand) {
    return {
      kind: DUPLEX_KIND.sideReply,
      decidedBy: 'fallback',
      confidence: 0.65,
      reason: 'question_fallback',
    };
  }
  return {
    kind: DUPLEX_KIND.amend,
    decidedBy: 'fallback',
    confidence: 0.6,
    reason: 'amend_fallback',
  };
}

/** 要求已经送进正在干的那一轮，话里还问了什么：旁路要另外答一句。用户自己选了「补充」的不算。 */
export const asksToo = ({ decision, text }) => decision?.kind === DUPLEX_KIND.amend && decision.decidedBy !== 'explicit'
  && readBusyText(text).asks;

/**
 * 忙时意图分流统一入口。
 *
 * 1. 先跑同步预判：确定则直接返回（零 await）；
 * 2. 未定且注入了 `askJev` 时，查询快速决策器并做合法性 + 置信度（>= 0.72）校验；
 * 3. 失败或低置信度时落回保守 `fallbackBusyInput`。
 *
 * @param {object} input
 * @param {{askJev?: ((input:object)=>Promise<{ok?:boolean,kind?:string,confidence?:number,reason?:string}|null>)|null, minConfidence?: number}} [opts]
 */
export async function routeBusyInput(input = {}, { askJev = null, minConfidence = 0.72 } = {}) {
  const sync = classifyBusyInputSync(input);
  if (sync.kind !== null) return sync;

  if (typeof askJev === 'function') {
    try {
      const jev = await askJev(input);
      const kind = jev?.kind ?? jev?.values?.intent ?? null;
      const confidence = Number(
        jev?.confidence ?? jev?.confidences?.intent ?? 0,
      );
      // 判定器说要停，话里却没提停：不采信（误停一个跑了半小时的任务最贵）。
      // 判定器说只是在问，话里却明明有要求：也不采信，旁路只会答一句，活不会照着改
      const trusted = kind === DUPLEX_KIND.abortReplace ? mentionsStop(input.text)
        : kind !== DUPLEX_KIND.sideReply || !readBusyText(input.text).demand;
      if (jev?.ok !== false && VALID_KINDS.has(kind) && confidence >= minConfidence && trusted) {
        return {
          kind,
          decidedBy: 'jev',
          confidence,
          reason: String(jev?.reason || 'jev_classified'),
          // 停得不够明确，原来那件先放着（还能继续），再按这句话开始
          ...(kind === DUPLEX_KIND.abortReplace ? { act: STOP_ACT.replace, cancel: false } : {}),
        };
      }
    } catch {
      // 决策器异常一律安静落回保守 fallback，不阻断用户输入
    }
  }

  return fallbackBusyInput(input);
}
