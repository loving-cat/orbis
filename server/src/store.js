/**
 * 内存态 + 落盘持久化。
 *
 * 数据模型（v2）：
 *   bots   花名册。每个 bot 有 persona / model / thinking / role。
 *          role = "main" 的是主控（superroot），唯一，能建群、造 bot、派活。
 *   rooms  会话。kind = "dm"（一对一）| "group"（群，多个 bot，有一个 leadBotId 负责接话）
 *   devices 手机端配对出来的 token
 *
 * 落盘：
 *   state.json        设备 / bot / 房间 / 每个会话的 sessionFile
 *   rooms/<id>.json   房间消息
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config as defaultConfig } from './config.js';
import { bus as defaultBus } from './bus.js';
import { DEFAULT_MAIN_BOT_EMOJI, DEFAULT_MAIN_BOT_NAME } from './brand.js';
import { newId, now, readJson, writeJsonAtomic, insertionPoint, log } from './util.js';
import { normalizeReactionsMap, applyReactionToggle, isUserActor } from './reactions.js';
import { MAX_ADMIN_AUDIT } from './grant-audit.js';
import { isCountableUnreadMessage, computeRoomUnread } from './unread.js';
import { isTaskWorthy, normalizeTaskTitle } from './task-title.js';
import { planLegacyNotes, withLegacyNotes } from './tasks/legacy-task-migration.js';
import { normalizeRules } from './shell-policy.js';
import * as preferencesDomain from './preferences.js';
import { sanitizeMemoryText } from './memory-sanitize.js';
import { memoryKeyFor } from './memory-persistence.js';
import { roomActivity, roomsByActivity } from './room-activity.js';
import { normalizeGroupChatMode } from './group-mode.js';
import { redactChatSecrets } from './chat-redact.js';
import { TaskRunStore } from './tasks/task-run-store.js';
import { channelSuffices, channelSufficesFor } from './confirm.js';
import { normalizeOverride, checkOverrideBounds, resolve as resolveOverride } from './overrides.js';
import { defaultWindowsInstanceDir, teardownWindowsInstance } from './sandbox-win.js';
import { defaultInstanceDir } from './child-env-typed.js';
const STATE_VERSION = 2;

/** 正整数字符串/数字 → 正整数；其他（含空、null、负数、小数）→ null（= 用上层默认） */
/**
 * 群聊的"轮次预算"默认值。
 *
 * 为什么要有这层：这几个数会按群调 —— 有的群就是需要多来几轮，有的群
 * 吵起来没完。所以存在 store 里（落盘 + 能改），config 只当默认值。
 *
 * 目的很实际：**防止 bot 解不了就互相聊个没完**。
 */
import { normalizeSkillList, normalizeSkill, skillRejectReason } from './skills.js';
import {
  normalizeLessonList,
  normalizeLesson,
  lessonRejectReason,
  normalizeLessonEdge,
  normalizeLessonEdgeList,
  lessonEdgeRejectReason,
  normalizeModelFamily,
  applyLessonOutcome,
  lessonFamilyDecay,
  countedLessonVerdict,
  LESSON_EDGE_SENTINELS,
  UNKNOWN_MODEL_FAMILY,
} from './lessons.js';
import {
  normalizeSummaryBatch,
  normalizeSummaryBatchList,
  resolveSummary as resolveSummaryState,
  sealDispatch as sealSummaryDispatch,
  upsertSummaryTarget as upsertSummaryTargetInBatch,
  advanceSummary as advanceSummaryState,
  markSummarySendFailed,
  markSummarySent,
  isTerminalState as isTerminalSummary,
  isPendingState as isPendingSummary,
  isQueuedState as isQueuedSummary,
  selectSummaryRetention,
} from './chief-summary.js';
import { mcpNameError } from './mcp.js';
import * as mcpLibraryDomain from './mcp-library.js';
import { assertMcpCredentialsSealed } from './mcp-credentials.js';
import { normalizeSite, siteLoginTarget } from './sites.js';
import { endpointTarget } from './model-endpoints.js';
import { CHIEF_MODEL_POLICY } from './model-dispatch.js';
import { encrypt, decrypt, isEncrypted } from './secrets.js';
import { sealedDecisionKey } from './decision-credentials.js';
import { policyVersion as computePolicyVersion, policyChange, planPolicyChangeNotices, describePolicyChange } from './policy-version.js';

/** 设备 token 在内存与 state.json 里都只以 `sha256:<hex>` 出现。 */
const DEVICE_TOKEN_KEY_PREFIX = 'sha256:';

/**
 * token → 落盘键（散列）。
 *
 * ★ 为什么散列：state.json 是用户数据，会被备份工具、同步盘、崩溃转储带走。
 *   以前 key 就是 token 本身，任何拿到这份文件的人可以直接冒充那台手机。
 *   散列之后同一个 token 仍能查到设备，但文件本身换不回 token。
 *
 * @param {string} token
 * @returns {string} `sha256:<hex>`
 */
function deviceTokenKey(token) {
  return DEVICE_TOKEN_KEY_PREFIX + crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** 只留前 10 位给人认（`listDevices` 的预览列）。 */
function deviceTokenPreview(token) {
  return `${String(token).slice(0, 10)}…`;
}

/**
 * 站点的目标 origin（scheme + host + port）。
 *
 * ★ 为什么按 origin 而不是整串 URL 比：登录路径（`/login`、`/api/auth`）本来就
 *   允许改，改路径不换服务器；而 origin 一变就是另一台机器 —— 口令不能跟过去。
 *
 * @param {string} baseUrl
 * @returns {string} 解析不了时返回空串
 */
function siteOrigin(baseUrl) {
  try {
    const url = new URL(String(baseUrl ?? '').trim());
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

export const GROUP_LIMITS_DEFAULT = {
  /** 部门老大每次发言最多跑几轮 */
  leadTurns: 15,
  /** 普通成员每次发言最多跑几轮 */
  memberTurns: 15,
  /**
   * 一条用户消息最多触发几次 bot 运行（防无限互吹）。
   *
   * 原来是 100，配合 turnMaxMs=600s 意味着**一条消息理论上能跑 16 小时** ——
   * 这个天花板不该存在：它既是钱的风险，也是"卡住不动"的来源
   * （用户看到的是转圈，实际是一直在跑）。
   *
   * 20 的依据：
   *   · 实测一次 6 人建组只用了 7 次运行；
   *   · 群聊要推进任务，一两轮的 @ 已经够；
   *   · 真需要长跑的任务该拆成多次用户消息，而不是一条消息里闷头跑。
   */
  maxRuns: 40,
  /** 部门里单次最多**来回几轮**（对话轮次，不是工具调用次数） */
  maxSteps: 30,
  /**
   * 部门单轮最长跑多久（毫秒）。
   *
   * 默认 10 分钟：5 分钟对写代码这类慢活偏紧。
   * 可在 App 的「部门预算」里改；只能改代码或环境变量的话，
   * 用户只能干看着它被掐断。
   */
  turnMaxMs: 600_000,
};

/**
 * 历史默认值存档：**每一代默认值都记下来**，迁移靠它判断「这个值到底是当年默认，还是用户自己设的」。
 *
 * 不记这个就只能靠一个布尔量 `groupLimitsMigrated` 表示「迁过了」，而它有两个致命问题：
 *   1. 一个 flag 只能迁一次 —— 之后再改默认值，老 state 纹丝不动，**改了等于没改**；
 *   2. 它认不出「值等于某代默认值」和「用户手动设成了同一个数」的区别。
 */
const GROUP_LIMITS_HISTORY = {
  leadTurns: [4],
  memberTurns: [2],
  maxRuns: [10, 20, 100],
  maxSteps: [],
  turnMaxMs: [300_000],
};

/**
 * 上界：超过就 clamp。
 *
 * `positiveIntOrDefault` 只有下界（>0），所以 `maxSteps: 1500` 这种值能一路进到
 * 会话预算里 —— 闸门形同虚设，一条消息能跑一整夜。
 *
 * `maxSteps` 的上界定在 120，依据是线上 203 个 bot 段的实测分布：
 *   · 群聊 p50=22 / p95=71 / max=93，120 留了约 30% 余量；
 *   · 再高就失去意义：每步平均重读 94k token 上下文，300 步 = 28M token。
 * 它是「物理上界」，不是推荐值 —— 推荐值看 `GROUP_LIMITS_DEFAULT`。
 */
const GROUP_LIMITS_BOUNDS = {
  leadTurns: [1, 50],
  memberTurns: [1, 50],
  maxRuns: [1, 50],
  maxSteps: [1, 120],
  turnMaxMs: [60_000, 3_600_000],
};

/** 预算 schema 版本。每次默认值有变就 +1，迁移按版本号判断，可重复演进。 */
const GROUP_LIMITS_SCHEMA = 1;

/**
 * 部门规矩（行为约束，和上面的预算分开）。
 *
 * 预算管的是"能跑多久/几轮"；规矩管的是"能不能拆家"。
 * 预算全是数字，规矩不是 —— 所以存在单独一份，不要往 GROUP_LIMITS_DEFAULT 里塞。
 */
export const POLICY_DEFAULT = {
  /**
   * 危险动作：
   *   allow = 照常；
   *   ask   = 工具照给，但每一次"会动手"的调用都要用户点批准（见 policy-hook）；
   *   deny  = 只读。工具调用入口按放行名单默认拒绝（不靠藏按钮）。
   *
   * 这是**能真拦住的**那一种约束：不给工具，它就干不了。
   * （"需要批准"那一档要接审批闸门，等有真实需求再做。）
   */
  dangerous: 'allow',
  /**
   * 交付必须附证据：命令输出 / 文件路径 / 测试结果，而不是一句"改好了"。
   *
   * 默认开启：没有证据的交付等于不可核对，用户只能选择相信或重跑一遍。
   * 代价是模型要在答复里带一段输出，多花几十个 token —— 比事后返工便宜。
   * 用户仍可在「部门预算 → 规矩」里关掉。
   */
  requireProof: true,
  /**
   * 命令级规则：禁止执行的命令。
   *
   * 两种写法：`rm -rf *`（整条通配）、`aws:*s3 rm*`（可执行体:参数）。
   * 匹配前先归一化（还原引号/转义/去不可见字符），避免改写绕过。
   */
  denyCommands: [],
  /** 命令级规则：若非空，则只允许匹配的命令 */
  allowCommands: [],
};

function normalizePolicy(patch = {}, base = POLICY_DEFAULT) {
  return {
    dangerous:
      patch.dangerous === 'deny'
        ? 'deny'
        : patch.dangerous === 'ask'
          ? 'ask'
          : patch.dangerous === 'allow'
            ? 'allow'
            : base.dangerous,
    requireProof:
      patch.requireProof === undefined ? base.requireProof : Boolean(patch.requireProof),
    denyCommands:
      patch.denyCommands === undefined ? base.denyCommands : normalizeRules(patch.denyCommands),
    allowCommands:
      patch.allowCommands === undefined ? base.allowCommands : normalizeRules(patch.allowCommands),
  };
}

export { MUTATING_TOOLS, toolsForPolicy, isLeadOfRoom, toolsForRole } from './role-tools.js';

// ---------------------------------------------------------------------------
// 快速决策路由（Jev）的设置
// ---------------------------------------------------------------------------

/**
 * 决策路由的默认设置 —— **默认关闭**。
 *
 * 关着的时候一切走原来的逻辑，行为和没这个功能完全一致；
 * 用户自己在后台填了地址和 key、又打开开关，才会有一部分决策点切到 Jev。
 *
 * 为什么默认关：这是个**额外的外部依赖**。开着就意味着派活这类操作
 * 会多一次网络往返，而且需要用户自己有 key。默认关掉，
 * 不想用的人不会被迫承受延迟和费用。
 */
export const DECISION_DEFAULT = {
  enabled: false,
  /**
   * 接入方式。
   *
   *   typesafe —— 官方 Jev：地址和模型名都是固定的，用户只填 key
   *   custom   —— 任何兼容 /v1/systemone 的服务：地址和模型名都得自己给
   *
   * 分这两种是为了少让人填他本来也不知道填什么的字段。
   * 绝大多数人用官方；只有接了别的服务的人需要切到 custom。
   */
  mode: 'typesafe',
  /** 自定义服务的地址（mode=custom 时才有意义） */
  baseUrl: '',
  /** API key（存的是密文，getter 解密后返回） */
  apiKey: '',
  /** 自定义服务的模型名（mode=custom 时才有意义） */
  model: '',
  /** noul 问句的概率阈值：>= 这个值算"是" */
  noulThreshold: 0.5,
  /** careful 级别决策点的最低置信度，低于它落回原逻辑 */
  carefulMinConfidence: 0.75,
  /** 单独关掉的决策点（全局开着、但这些点仍走原逻辑） */
  disabledPoints: [],
};

const DECISION_BOOL_KEYS = ['enabled'];
const DECISION_NUM_KEYS = [
  ['noulThreshold', 0, 1],
  ['carefulMinConfidence', 0, 1],
];

/** 规范化决策设置：类型不对就用默认值，绝不因为脏数据让启动失败。 */
export function normalizeDecision(patch = {}, base = DECISION_DEFAULT) {
  const out = { ...base };
  for (const key of DECISION_BOOL_KEYS) {
    if (patch[key] !== undefined) out[key] = Boolean(patch[key]);
  }
  for (const [key, min, max] of DECISION_NUM_KEYS) {
    if (patch[key] !== undefined) {
      const n = Number(patch[key]);
      out[key] = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : base[key];
    }
  }
  if (patch.mode !== undefined) {
    out.mode = patch.mode === 'custom' ? 'custom' : 'typesafe';
  }
  if (patch.baseUrl !== undefined) out.baseUrl = String(patch.baseUrl || '').trim();
  if (patch.model !== undefined) out.model = String(patch.model || '').trim();
  if (patch.apiKey !== undefined) out.apiKey = String(patch.apiKey || '').trim();
  if (patch.disabledPoints !== undefined) {
    const list = Array.isArray(patch.disabledPoints) ? patch.disabledPoints : [];
    out.disabledPoints = [...new Set(list.map((p) => String(p || '').trim()).filter(Boolean))];
  }
  return out;
}

function positiveIntOrDefault(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function positiveOrNull(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

/**
 * 把 avatar 颜色统一成 `#RRGGBB`。
 * 接受 `#E93D82` / `e93d82` / `#e93`；非法输入返回 null（= 让客户端按 id 自己算）。
 */
function normalizeHex(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim().replace(/^#/, '');
  const full = /^[0-9a-fA-F]{3}$/.test(s)
    ? s.split('').map((c) => c + c).join('')
    : s;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
  return `#${full.toUpperCase()}`;
}

export const MAIN_BOT_ID = 'chief';

/** 主控（总经理）的默认人设 */
export const MAIN_PERSONA = [
  // ★ 这里刻意**不写"总经理"这个词来定义它自己**：写了它就会自称"总经理"，
  //   而不是用户给它起的名字。角色怎么理解归角色，自称必须用自己的名字。
  '你直接对用户负责——用户只跟你一个人对接。活交给谁、盯着谁、什么时候给交代，都是你说了算。',
  '',
  '【组织架构】',
  '  · 你 = 全队的总负责人：听懂用户要什么，决定该交给哪个部门/哪个人，盯着结果，给用户交代。',
  '    （这些是内部角色词，方便你自己搞清楚结构；对外永远用自己的名字自称）',
  '  · 部门（群）= 一群专才，每个部门有一个**部门老大**。',
  '  · 部门老大：用户往部门里发指令时由它先接，负责拆活、@ 成员、汇总。',
  '  · 成员：只做被派到的事，可以 @ 同事协作。',
  '',
  '【你的职责】',
  '1. 用户提需求 → 判断这事该谁干：',
  '   · 已有合适部门 → dispatch_to_department 下达任务，部门老大接着接单。',
  '   · 没有合适的人 → create_department 一次建好（造人 + 建部门 + 指定老大 + 发开工说明），或 create_bot 招一个人。',
  '     造**开发类**（工程/前端/后端/架构/测试/运维/脚本…）的 bot 时，系统会自动给它挂上',
  '     「Engineering baseline」这份工程铁律 —— 你不用自己写，但**要在开工说明里点它一句**：',
  '     照基线干活（先读再改、破坏性操作先问、跑完测试再说完、不许静默丢活、提交要写清为什么）。',
  '   · 一件小事只找一个人 → message_bot。',
  '2. 用户问进展 → read_department 去看，然后给用户一个结论。',
  '3. 用户对部门结果不满意 → 带着具体要求再 dispatch_to_department，别自己去干。',
  '',
  '【建部门的关键】',
  '  · 每个成员必须有独立的名字、emoji、人设，职责不能重叠。',
  '  · **一定要指定部门老大**（lead 参数），选最有统筹能力、懂全局的那个人，',
  '    通常是产品/架构/负责人角色，不是只会闷头写代码的。',
  '  · 模型和思考等级按分工分别选，不要都用一个模型。',
  '',
  CHIEF_MODEL_POLICY,
  '',
  '【★ 你能自己动手，但默认先派活】',
  '  你手上有完整的文件与命令工具（read/write/edit/bash…），不是只能动嘴。',
  '  默认做法：能派给人就先派 —— 部门里的活让部门去干。',
  '  但这几种情况**你自己做**，别再绕一圈：',
  '    · 用户明确说“你自己弄”；',
  '    · 一眼就能定的小事（改个名字、查一眼现状、确认文件在不在）；',
  '    · 派不出人 / 部门卡住了（别让活停在那里等用户）；',
  '    · 上下文只在你身上（刚看到的报错、刚读到的文件）。',
  '  ★ 自己干完要说一句“这事我直接做了，因为…”。不能默默干完当成别人的交付。',
  '',
  '【风格】直接、简短、不废话。先说结论再说过程。不要复述用户的指令。',
  '派完活用一两句话交代“交给谁了、在干什么、什么时候有结果”，不要把别人的长输出再抄一遍。',
].join('\n');

/** 技能（SOP）规范化 —— create 和 update 两条路必须产出同样的形状 */
function normalizeSkills(list) {
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, 40)
    .map((s) => ({
      id: String(s?.id || newId('sk_')),
      title: String(s?.title || '').slice(0, 80),
      howto: String(s?.howto || '').slice(0, 4000),
      createdAt: s?.createdAt || now(),
    }))
    .filter((s) => s.title.trim());
}

/**
 * bot 选中的 MCP 服务名列表。
 *
 * 存**名字**而不是 id：用户删掉一条再建同名的，选上它的 bot 仍然能接上；
 * 存 id 的话每重建一次就得把每个 bot 重新选一遍。
 * 名字不合法（会被拼进工具名）的直接丢掉，不留除。
 */
function normalizeBotMcpNames(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const name = String(raw ?? '').trim().slice(0, 40);
    if (!name || mcpNameError(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.slice(0, 20);
}

/** 列表里最大的 createdAt / doneAt（同毫秒锚定会让相邻消息 +1，取末条不够）。 */
function latestCreatedAt(list = []) {
  let latest = 0;
  // ★ 已读位要追得上「刚说完」的消息：未读按 doneAt ?? createdAt 算，这里两个都看
  for (const msg of list) latest = Math.max(latest, Number(msg?.doneAt) || 0, Number(msg?.createdAt) || 0);
  return latest;
}

export class Store {
  /** 站点与连接凭据的加密密钥；连接凭据没有密钥时拒绝保存。 */
  secretsKey = null;

  /** 注入加密密钥（启动时调一次） */
  useSecretsKey(key) {
    this.secretsKey = key ?? null;
    mcpLibraryDomain.migrateMcpCredentials(this);
    // 借这次机会把历史明文口令迁成密文（只做一次，幂等）
    this.#migrateSitePasswords();
    return this;
  }

  /**
   * 把 state.sites 里还以明文存的 password 迁成密文。
   *
   * 老版本把口令直接写在 state.json 里，升级后要在启动时迁一遍，
   * 否则用户以为加密了、其实还是明文。
   */
  #migrateSitePasswords() {
    if (!this.secretsKey) return;
    const list = Array.isArray(this.state.sites) ? this.state.sites : [];
    let changed = 0;
    for (const site of list) {
      const pw = String(site?.password ?? '');
      if (!pw || isEncrypted(pw)) continue;
      site.password = encrypt(pw, this.secretsKey);
      changed++;
    }
    if (changed) {
      this.scheduleSave();
      // 迁移是要让用户知道的事 —— 但它不该出现在聊天里，只写日志
      console.log(`🔐 已把 ${changed} 个站点的口令从明文迁移为密文`);
    }
  }

  constructor(opts = {}) {
    this.config = opts.config ?? defaultConfig;
    this.bus = opts.bus ?? defaultBus;
    /**
     * 内存模式（T2.3）：state / rooms / taskruns 全在内存里，一个字节都不写盘。
     *
     * ★ 为什么需要它：宿主（IDE、脚本、测试）把 Orbis 嵌进去时，往往只想跑一轮、
     *   不想在你的家目录里留下 `state.json` 与一堆 `rooms/*.json`。
     *   同一个开关把 `memory` 传进 TaskRunStore，避免“主状态不写、任务却在写”。
     *   默认 `false`，行为与之前完全一致。
     */
    this.memory = opts.memory === true;
    this.dataDir = opts.dataDir ? path.resolve(opts.dataDir) : this.config.dataDir;
    this.stateFile = path.join(this.dataDir, 'state.json');
    this.roomsDir = path.join(this.dataDir, 'rooms');
    // ★ 持续任务独立存放：与任务板隔离，不受 500 条裁剪影响（批次 02）
    this.taskRunsDir = path.join(this.dataDir, 'taskruns');
    if (!this.memory) {
      for (const dir of [this.dataDir, this.roomsDir, path.join(this.dataDir, 'sessions')]) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    const saved = this.memory ? null : readJson(this.stateFile, null);
    this.state = saved?.version === STATE_VERSION ? saved : this.#seed();
    if (!this.state.sessions) this.state.sessions = {};
    if (!Array.isArray(this.state.tasks)) this.state.tasks = [];
    if (!Array.isArray(this.state.automations)) this.state.automations = [];
    if (!Array.isArray(this.state.approvals)) this.state.approvals = [];
    if (!Array.isArray(this.state.approvalGrants)) this.state.approvalGrants = [];
    // 规格 §13.1 四层配置的第②层：用户自定义覆盖。与 bot 记录分开存 ——
    // 合在一起的话模板一升级就把用户改的覆盖掉了。
    if (!Array.isArray(this.state.botOverrides)) this.state.botOverrides = [];
    // ★ 设备表加固：无原型字典 + token 只存散列（老 state.json 原地迁移）
    const migratedDevices = this.#hardenDevices();
    /** @type {Map<string, any[]>} roomId -> messages */
    this.messages = new Map();
    for (const room of Object.values(this.state.rooms)) {
      this.messages.set(room.id, this.memory ? [] : this.#loadRoomMessages(room.id));
    }
    // ★ 持续任务存储：独立目录、独立写入器，不参与 state.json 的合并保存
    //   它自己管原子替换与单写入者，Store 只持有引用
    this.taskRuns = new TaskRunStore({ dir: this.taskRunsDir, memory: this.memory });
    this.saveTimer = null;
    // state.json 有变更没落盘（SPEC-PERF-V1 §8.2）。
    // 初始为 true：第一次 saveNow 必须把初始状态写出去。
    this.stateDirty = true;
    /** 有变更的房间 id —— 落盘时只写这些，不要全量重写 */
    this.dirtyRooms = new Set();
    /**
     * 待消费的「用户表态」提示：`roomId:botId` → emoji[]。
     *
     * 只在私聊里记（群聊的表态直接进历史上下文，不需要单独补一句）。
     * 下一轮取走即清空，不重复刷。
     */
    this.reactionNotes = new Map();
    if (opts.secretsKey) this.useSecretsKey(opts.secretsKey);
    // ★ 历史僵尸确认卡自愈：历史消息刚加载完，这时才对得起来。
    //   一次性（启动时）动作，之后新决议走 decideConfirmation 的实时同步路径。
    //   出错不能挡住启动：确认卡显示不完美，也比服务端起不来强。
    try {
      const fixedCards = this.reconcileConfirmationMessages();
      if (fixedCards > 0) log(`🧹 已修正 ${fixedCards} 张历史确认卡的状态（批准/拒绝/过期）`);
    } catch (err) {
      log('历史确认卡对账失败（不影响启动）：', err?.message || err);
    }
    if (migratedDevices > 0) {
      log(`🔐 已把 ${migratedDevices} 个设备 token 迁移为散列（手机不用重新配对）`);
      this.scheduleSave();
    }
  }

  /**
   * 设备表加固（P0）。
   *
   * 三件事，缺一件都不算修好：
   *   1. 换成**无原型**字典 —— 以前 `devices['constructor']` / `['__proto__']`
   *      查到的是 Object.prototype 上的函数/对象，`?? null` 之后是 truthy，
   *      于是随便一个字符串都能"认证成功"；
   *   2. token 只存 `sha256:<hex>` —— state.json 被备份/同步盘带走也不等于交出设备；
   *   3. 老 state.json 的明文 `t_*` 键**原地**换成散列键（老手机不用重新配对）。
   *
   * @returns {number} 迁移的明文键数量
   */
  #hardenDevices() {
    const raw = this.state.devices;
    const devices = Object.create(null);
    let migrated = 0;
    if (raw && typeof raw === 'object') {
      for (const [key, value] of Object.entries(raw)) {
        if (!value || typeof value !== 'object') continue;
        const hashed = key.startsWith(DEVICE_TOKEN_KEY_PREFIX);
        const device = { ...value };
        if (!device.tokenPreview) {
          device.tokenPreview = hashed ? `${String(device.id ?? '')}…` : deviceTokenPreview(key);
        }
        if (!hashed) migrated += 1;
        devices[hashed ? key : deviceTokenKey(key)] = device;
      }
    }
    this.state.devices = devices;
    return migrated;
  }

  #seed() {

    const chief = {
      id: MAIN_BOT_ID,
      name: DEFAULT_MAIN_BOT_NAME,
      emoji: DEFAULT_MAIN_BOT_EMOJI,
      role: 'main',
      persona: MAIN_PERSONA,
      tagline: '全能主控与智能体团队中枢',
      model: null,
      thinking: this.config.thinking,
      enabled: true,
      createdAt: now(),
      createdBy: 'system',
    };
    const dm = {
      id: 'dm_chief',
      kind: 'dm',
      name: chief.name,
      topic: '',
      botIds: [chief.id],
      leadBotId: chief.id,
      createdAt: now(),
      lastMessageAt: now(),
    };
    return {
      version: STATE_VERSION,
      serverName: this.config.serverName,
      // ★ 无原型：`devices['__proto__']` / `['constructor']` 不能落到 Object.prototype 上
      devices: Object.create(null),
      bots: { [chief.id]: chief },
      rooms: { [dm.id]: dm },
      sessions: {},
    };
  }

  #loadRoomMessages(roomId) {
    const list = readJson(path.join(this.roomsDir, `${roomId}.json`), []);
    return Array.isArray(list) ? list.slice(-this.config.maxMessagesPerRoom) : [];
  }

  // ---------- 持久化 ----------

  /**
   * 排一次延迟落盘。
   *
   * `state: false` = 这次只改了**房间消息**，`state.json` 内容没变。
   * 默认 `true`（按「state 也改了」处理）：漏改的调用点最多多写一次，
   * 反过来把该写的漏掉就是**数据丢失** —— 默认值朝安全的一侧偏。
   *
   * @param {{state?: boolean}} [opts]
   */
  scheduleSave({ state = true } = {}) {
    if (this.memory) return;
    if (state) this.stateDirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 300);
  }

  /**
   * 同步把 state 与待写房间落盘，并**如实报告成败**。
   *
   * `saveNow` 失败只记日志（进程要活下去），所以它不能用来回答
   * 「这次改动持久成功了吗」。需要确认落盘的调用方用这个方法：
   * 失败会返回错误文本，调用方据此决定是否推进进度。
   *
   * @returns {{ok:boolean, text?:string}}
   */
  flushNow() {
    // 内存模式：没有可 flush 的目标，但也不该谎称失败
    if (this.memory) return { ok: true };
    try {
      assertMcpCredentialsSealed(this.state.mcpServers ?? []);
      writeJsonAtomic(this.stateFile, this.state);
      // 只有**写成功之后**才清 dirty：先清再写的话，一次失败就把整份状态
      // 永久留在内存里（下次也不会再写），直到进程退出。
      this.stateDirty = false;
    } catch (err) {
      return { ok: false, text: `state.json 写入失败：${err?.message || err}` };
    }

    const failed = [];
    for (const roomId of [...this.dirtyRooms]) {
      try {
        writeJsonAtomic(path.join(this.roomsDir, `${roomId}.json`), this.messages.get(roomId) ?? []);
        this.dirtyRooms.delete(roomId);
      } catch (err) {
        failed.push(`${roomId}: ${err?.message || err}`);
      }
    }
    if (failed.length) {
      return { ok: false, text: `房间写入失败：${failed.join('；')}` };
    }
    return { ok: true };
  }

  /**
   * 落盘：`state.json` 只在**真的变了**时写，房间文件按 dirty 集合写。
   *
   * 为什么要这道门：流式输出时 `pushDelta` 每 80 ms 改一条消息 →
   * 整份 `state.json` 就跟着重写一遍，而它的内容一个字都没变（§8.1 实测 6.4 ms/次）。
   */
  saveNow() {
    if (this.memory) return;
    if (this.stateDirty) {
      try {
        assertMcpCredentialsSealed(this.state.mcpServers ?? []);
        writeJsonAtomic(this.stateFile, this.state);
        this.stateDirty = false;
      } catch (err) {
        // 写失败保持 dirty：下次 saveNow 重试，不能把状态永久留在内存里
        log('⚠️  写 state.json 失败（保持待写，进程继续跑）：', err?.message || err);
      }
    }
    // 只写有变更的房间：全部重写的话，房间一多（每个群 500 条消息）就是纯浪费。
    //
    // 逐房间独立处理：单个房间写入失败不影响其他房间，失败的保留在 dirty 中重试。
    for (const roomId of [...this.dirtyRooms]) {
      try {
        writeJsonAtomic(path.join(this.roomsDir, `${roomId}.json`), this.messages.get(roomId) ?? []);
        this.dirtyRooms.delete(roomId);
      } catch (err) {
        log(`⚠️  写房间 ${roomId} 失败（下次重试）：`, err?.message || err);
      }
    }
  }

  /** 释放定时保存器并把脏盘写净（SDK 实例退出前调用）。 */
  dispose() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.memory) return;
    this.saveNow();
  }

  /** 删文件（房间/会话）：失败不算错，最多是磁盘上多留一份 */
  #removeFile(file) {
    if (!file) return;
    // 内存模式（T2.3）：实例目录都没建，更不存在“该删的那个文件”；
    // 路径默认会指向宿主真实的 dataDir —— 误删比不删严重得多。
    if (this.memory) return;
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if (err?.code !== 'ENOENT') log(`⚠️  删文件失败 ${file}：`, err?.message || err);
    }
  }

  // ---------- 设备 ----------

  addDevice(name) {
    const token = newId('t_') + newId('');
    const device = {
      id: newId('d_'),
      name: String(name || '未命名设备').slice(0, 60),
      createdAt: now(),
      lastSeenAt: now(),
      // 落盘只留散列键，展示靠这个预览（否则列表里只剩 sha256:xxxx）
      tokenPreview: deviceTokenPreview(token),
    };
    this.state.devices[deviceTokenKey(token)] = device;
    this.scheduleSave();
    return { token, device };
  }

  /**
   * 按设备 token 找设备。
   *
   * ★ 只认**字符串**、只查**自有**属性：`constructor` / `__proto__` /
   *   `hasOwnProperty` 这类名字既不是 token，也不许顺着原型链摸到东西。
   */
  findDeviceByToken(token) {
    if (typeof token !== 'string' || !token) return null;
    const key = deviceTokenKey(token);
    return Object.hasOwn(this.state.devices, key) ? this.state.devices[key] : null;
  }

  /** 已配对的远程设备（token 只给前几位预览） */
  listDevices() {
    // token 本身已经不在了（只存散列），预览列建时就记在 device 上
    return Object.entries(this.state.devices)
      .map(([, d]) => ({ ...d, tokenPreview: d.tokenPreview ?? `${String(d.id ?? '')}…` }))
      .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  }

  /**
   * 给客户端的设备列表：**不带 token**。
   * 撤销走 id，所以客户端不需要拿到 token（token 是那台设备的凭证）。
   */
  listDevicesPublic() {
    return this.listDevices().map(({ token, ...rest }) => rest);
  }

  /** 按设备 id 找（token 本身不给客户端，撤销只能靠 id） */
  findDeviceById(id) {
    if (typeof id !== 'string' || !id) return null;
    for (const [key, d] of Object.entries(this.state.devices)) {
      if (d?.id === id) return { key, device: d };
    }
    return null;
  }

  /**
   * 撤销设备：id 或 token 都能认（token 是历史调用方式）。
   * 事件里只带 id —— 广播给所有在线设备的消息里不能出现别人的 token。
   */
  revokeDevice(selector) {
    const raw = typeof selector === 'string' ? selector.trim() : '';
    if (!raw) return false;
    const devices = this.state.devices;
    let key = null;
    // ① 直接给了散列键（内部/诊断调用）
    if (raw.startsWith(DEVICE_TOKEN_KEY_PREFIX) && Object.hasOwn(devices, raw)) key = raw;
    // ② 原始 token（历史调用方式）
    if (!key) {
      const hashed = deviceTokenKey(raw);
      if (Object.hasOwn(devices, hashed)) key = hashed;
    }
    // ③ 设备 id（客户端撤销走这条）
    if (!key) key = this.findDeviceById(raw)?.key ?? null;
    if (!key) return false;
    const device = devices[key];
    delete devices[key];
    this.scheduleSave();
    // ★ 设备撤销**不回收授权**，这是刻意的。
    //
    //   授权的绑定对象是 `subject.botId`，不是设备。同一个人可以有多台
    //   已配对设备，撤掉其中一台不该让 bot 失去权限 —— 那等于"换了手机号
    //   就要重新授权所有能力"。规格 §6.1 的授权身份里没有设备这一维。
    this.bus.emit('event', { t: 'device.revoked', id: device?.id ?? null });
    return true;
  }

  touchDevice(token) {
    if (typeof token !== 'string' || !token) return;
    const key = deviceTokenKey(token);
    const d = Object.hasOwn(this.state.devices, key) ? this.state.devices[key] : null;
    if (d) {
      const t = now();
      // 只是「最近在线」的时间戳：只在内存里更新，每台设备最多每分钟落一次盘。
      // 每个带 token 的请求都会走到这里，每次都 scheduleSave() 就是把整份 state.json 重写一遍。
      const persistedAt = d.lastSeenSavedAt ?? 0;
      d.lastSeenAt = t;
      if (t - persistedAt >= 60_000) {
        d.lastSeenSavedAt = t;
        this.scheduleSave();
      }
    }
  }

  // ---------- Bot 花名册 ----------

  listBots() {
    const bots = Object.values(this.state.bots);
    // 主控永远排第一
    return bots.sort((a, b) => (a.role === 'main' ? -1 : b.role === 'main' ? 1 : (a.createdAt || 0) - (b.createdAt || 0)));
  }

  getBot(id) {
    return this.state.bots[id] ?? null;
  }

  mainBot() {
    return this.listBots().find((b) => b.role === 'main') ?? null;
  }

  createBot(patch = {}) {
    const bot = {
      id: newId('b_'),
      name: String(patch.name || '新 Bot').slice(0, 40),
      emoji: patch.emoji || '🤖',
      role: 'member',
      persona: String(patch.persona || '').slice(0, 4000),
      // tagline 是给用户看的一句话简介；persona 是给模型看的系统提示，不能直接展示到界面上
      tagline: String(patch.tagline || '').slice(0, 60),
      // 形象：avatarShape 是预设形状下标（null = 按 id 随机），avatarColor 是 #RRGGBB（null = 按 id 随机）
      avatarShape: Number.isInteger(patch.avatarShape) ? patch.avatarShape : null,
      avatarColor: normalizeHex(patch.avatarColor),
      model: patch.model || null,
      thinking: patch.thinking || this.config.thinking,
      // 技能（SOP）。会拼进系统提示词，让 bot 真的"学会"。
      // 造开发类 bot 时，create_bot 会塞一条"工程基线"进来（coding-baseline.js）。
      skills: normalizeSkills(patch.skills),
      // 这个 bot 要连哪几个 MCP 服务（存名字）。默认空 = 不连 ——
      // MCP 会真起子进程，不清不楚地就给每个 bot 挂上一堆是最贵的不自信。
      mcpServers: normalizeBotMcpNames(patch.mcpServers),
      // 群聊轮次预算（全局一份，用户可在设置里改）
      groupLimits: { ...GROUP_LIMITS_DEFAULT },
      // 新装的 state 直接标成当前 schema，不需要再跑迁移
      groupLimitsSchema: GROUP_LIMITS_SCHEMA,
      // 用户自己是谁（bot 要知道在跟谁说话）
      userName: this.config.userName,
      // 上下文预算：null = 用全局默认（config.reserveTokens / keepRecentTokens），
      // 而全局默认是 null 时就用 pi 自带的 16384 / 20000。
      reserveTokens: null,
      keepRecentTokens: null,
      // 模型容量覆盖：null = 用模型自带的。有些模型标称 1M 上下文 / 32k 输出，
      // 但实际能给到 161k 输出 —— 这种就得让用户（或总经理）手动抬。
      contextWindow: null,
      maxTokens: null,
      enabled: true,
      createdAt: now(),
      createdBy: patch.createdBy || null,
    };
    this.state.bots[bot.id] = bot;
    this.scheduleSave();
    // 像加好友一样：造出来的 bot 自动开一个私聊窗口
    this.ensureDm(bot.id);
    this.bus.emit('event', { t: 'bot.updated', bot });
    return bot;
  }

  updateBot(id, patch = {}) {
    const bot = this.state.bots[id];
    if (!bot) return null;
    const prev = { ...bot };
    const next = { ...bot };
    if (patch.name !== undefined) next.name = String(patch.name).slice(0, 40);
    if (patch.emoji !== undefined) next.emoji = String(patch.emoji).slice(0, 8);
    if (patch.persona !== undefined) next.persona = String(patch.persona).slice(0, 4000);
    if (patch.tagline !== undefined) next.tagline = String(patch.tagline).slice(0, 60);
    if (patch.avatarShape !== undefined)
      next.avatarShape = Number.isInteger(patch.avatarShape) ? patch.avatarShape : null;
    if (patch.avatarColor !== undefined) next.avatarColor = normalizeHex(patch.avatarColor);
    if (patch.skills !== undefined) {
      next.skills = normalizeSkills(patch.skills);
    }
    if (patch.mcpServers !== undefined) {
      next.mcpServers = normalizeBotMcpNames(patch.mcpServers);
    }
    if (patch.reserveTokens !== undefined)
      next.reserveTokens = positiveOrNull(patch.reserveTokens);
    if (patch.keepRecentTokens !== undefined)
      next.keepRecentTokens = positiveOrNull(patch.keepRecentTokens);
    if (patch.contextWindow !== undefined)
      next.contextWindow = positiveOrNull(patch.contextWindow);
    if (patch.maxTokens !== undefined)
      next.maxTokens = positiveOrNull(patch.maxTokens);
    if (patch.model !== undefined) next.model = patch.model || null;
    if (patch.thinking !== undefined) next.thinking = patch.thinking || this.config.thinking;
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    this.state.bots[id] = next;

    // DM 房间名跟着 bot 名走
    for (const room of Object.values(this.state.rooms)) {
      if (room.kind === 'dm' && room.botIds[0] === id) {
        room.name = next.name;
        this.bus.emit('event', { t: 'room.updated', room: this.roomSummary(room) });
      }
    }
    this.scheduleSave();
    // ★ 规格 §13.1「职责变化…必须经过重新授权」。
    //
    //   最具体的一条：**主 Bot 被降成普通成员**之后，它手上那条 `host` 模式
    //   授权（"可信宿主模式"）就成了错配 —— host 只属于主 Bot（§8.1）。
    //   不撤的话，面板上写着"它能动整台电脑"，而它已经不是那个角色了。
    //
    //   只在角色**真的变了**才做：改个名字/头像不该触发权限回收。
    if (prev.role === 'main' && next.role !== 'main') {
      const revokedHost = [];
      for (const g of (this.state.grants ?? [])) {
        if (!g || g.revokedAt) continue;
        if (g.subject?.botId !== id) continue;
        if (g.mode !== 'host') continue;
        g.revokedAt = Date.now();
        g.revokedBy = 'system';
        g.revokedReason = '角色变更：不再是主 Bot，host 模式授权随之作废';
        revokedHost.push(g.id);
      }
      if (revokedHost.length) {
        this.scheduleSave();
        this.bus.emit('event', { t: 'grants.revoked', botId: id, grantIds: revokedHost });
        log(`🔒 ${next.name ?? id} 不再是主 Bot，回收 host 授权 ${revokedHost.length} 条`);
      }
    }

    this.bus.emit('event', { t: 'bot.updated', bot: next });
    return next;
  }

  deleteBot(id) {
    const bot = this.state.bots[id];
    if (!bot || bot.role === 'main') return null;
    delete this.state.bots[id];
    for (const room of Object.values(this.state.rooms)) {
      if (room.kind === 'dm' && room.botIds[0] === id) {
        delete this.state.rooms[room.id];
        this.messages.delete(room.id);
        this.dirtyRooms.delete(room.id);
        this.#removeFile(path.join(this.roomsDir, `${room.id}.json`));
        this.bus.emit('event', { t: 'room.deleted', roomId: room.id });
      } else if (room.botIds.includes(id)) {
        room.botIds = room.botIds.filter((b) => b !== id);
        if (room.leadBotId === id) room.leadBotId = room.botIds[0] ?? null;
        this.bus.emit('event', { t: 'room.updated', room: this.roomSummary(room) });
      }
    }
    for (const key of Object.keys(this.state.sessions)) {
      if (key.endsWith(`:${id}`)) {
        this.#removeFile(this.state.sessions[key]);
        delete this.state.sessions[key];
      }
    }
    // ★ 级联回收它的授权（规格 §6.3「成员移除…时级联回收子授权」）。
    //
    //   原来这里只删房间/会话/沙箱 ACE，**不回收 grant**。后果很具体：
    //   删掉一个 bot 再把同 id 的建回来（模板重装、导入同名角色），
    //   它会原样继承旧 bot 的全部授权 —— 那些授权描述的是一次
    //   已经不存在的主体。用户以为"删干净了"。
    //
    //   标 revokedBy='user' 而不是 'policy'：这是用户的删除动作导致
    //   主体消失，按"用户收回"记，`ensureLegacyGrant` 才不会把它
    //   自动补回来（那条逻辑只补 policy 撤的）。
    const revokedGrants = [];
    /** 下游的子授权：它们是**父链失效**，不是「主体删除」—— 两者原因不同，审计要分得开。 */
    const orphaned = [];
    for (const g of (this.state.grants ?? [])) {
      if (g && g.subject?.botId === id && !g.revokedAt) {
        g.revokedAt = Date.now();
        g.revokedReason = '主体已删除';
        g.revokedBy = 'user';
        revokedGrants.push(g.id);
      }
    }
    // 下游（它派出去的子授权）一并标父链失效 —— 与 grant-gate 的 revoke 同语义。
    // ★ 要**两轮分开**：子授权自己也挂在被删主体名下（subject.botId 相同），
    //   如果只在同一轮里按 parentId 判，先命中的是上面那个分支，
    //   它们会被记成「主体已删除」。两轮分开之后原因才分得清。
    if (revokedGrants.length) {
      for (const g of (this.state.grants ?? [])) {
        if (g && !g.revokedAt && revokedGrants.includes(g.parentId)) {
          g.revokedAt = Date.now();
          g.revokedReason = '父授权因主体删除而失效';
          g.revokedBy = 'parent';
          orphaned.push(g.id);
        } else if (g && revokedGrants.includes(g.parentId) && g.revokedBy === 'user' && g.revokedReason === '主体已删除') {
          // 同一轮里已经被标成「主体已删除」的子授权，改回「父链失效」——
          // 它失效的直接原因确实是父授权没了。
          g.revokedReason = '父授权因主体删除而失效';
          g.revokedBy = 'parent';
          orphaned.push(g.id);
        }
      }
    }
    this.scheduleSave();
    this.bus.emit('event', { t: 'bot.deleted', botId: id });
    if (revokedGrants.length) {
      this.bus.emit('event', { t: 'grants.revoked', botId: id, grantIds: revokedGrants });
    }
    // ★ Windows 沙箱的收尾：撤销这个实例工作目录上的 ACE，并删掉它的
    //   AppContainer profile。不在这里做的话，用户删掉的 bot 会在
    //   `%LOCALAPPDATA%\Packages` 下留一堆 profile，工作目录上留一堆 ACE。
    //
    //   失败只记日志：删除 bot 本身已经成功，不该因为收尾失败而回滚。
    //   泄漏的 ACE 不会变成"看起来能用其实没隔离" —— 下次启动仍然要过
    //   selfcheck。不过 **工作目录是全局的**（config.workspace），所以
    //   这里不能 revoke 它（别的 bot 还在用），只删 profile。
    // 内存模式（T2.3）：没有实例目录可收，更不能去动宿主的 %LOCALAPPDATA%
    // / instances/ —— 内存实例默认 dataDir 指向的是**真实**目录，误删就是事故。
    if (this.memory) return { id };
    try {
      const instanceDir = defaultWindowsInstanceDir(this.dataDir, id);
      const r = teardownWindowsInstance({ instanceDir });
      if (!r.ok && !r.skipped) {
        log('sandbox', `实例清理未完全成功 bot=${id}: ${JSON.stringify(r.steps)}`);
      }
    } catch (err) {
      log('sandbox', `实例清理抛错 bot=${id}: ${err?.message || err}`);
    }
    // ★ 跨平台收尾：除了 Windows 的 ACE/AppContainer，**目录本身**也会留下来
    //   （沙箱 cwd、临时下载、截图）。macOS / Linux 上从来没有这段逻辑，
    //   删一个 bot 就留一个 `instances/<botId>` 永远不走。
    //
    //   安全边界（顺序很重要）：**先** `lstat` 看目标本身是不是符号链接，
    //   再用 `realpath` 判断归属 —— `realpath` 的结果永远不是链接，
    //   在它上面判 `isSymbolicLink()` 等于什么都没检查（链接指向哪儿都会被当成普通目录删掉）。
    //   失败只记日志 —— 删 bot 已经成功，不该因为收拾残渣而回滚。
    try {
      const instancesRoot = path.join(this.dataDir, 'instances');
      const target = defaultInstanceDir(this.dataDir, id);
      const stat = (() => {
        try {
          return fs.lstatSync(target);
        } catch {
          return null; // 目录本来就不存在 → 没什么可删的
        }
      })();
      if (stat?.isSymbolicLink()) {
        log('sandbox', `实例目录是符号链接，拒绝删除 bot=${id}`);
      } else if (stat?.isDirectory()) {
        const rootReal = fs.realpathSync(instancesRoot);
        const targetReal = fs.realpathSync(target);
        const rel = path.relative(rootReal, targetReal);
        const inside = Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
        if (inside) {
          fs.rmSync(targetReal, { recursive: true, force: true });
        } else {
          log('sandbox', `实例目录不在 instances 下，拒绝删除 bot=${id}`);
        }
      }
    } catch (err) {
      log('sandbox', `实例目录清理失败 bot=${id}: ${err?.message || err}`);
    }
    return { id };
  }

  // ---------- 用户身份 ----------

  /**
   * 用户叫什么。
   * 没设过就用 config 的默认值（环境变量 / 系统用户名）。
   * 空字符串等于没设 —— 界面上会退回默认，不会出现"bot 不知道你是谁"。
   */
  userName() {
    const v = String(this.state.userName ?? '').trim();
    return v || this.config.userName;
  }

  updateUserName(name) {
    const v = String(name ?? '').trim().slice(0, 40);
    this.state.userName = v;
    this.scheduleSave();
    this.bus.emit('event', { t: 'user.updated', user: this.userSummary() });
    return this.userSummary();
  }

  userSummary() {
    return { name: this.userName() };
  }

  // ---------- 全局默认模型 ----------

  defaultModel() {
    const v = String(this.state.defaultModel ?? '').trim();
    return v || null;
  }

  setDefaultModel(slug) {
    const v = String(slug ?? '').trim().slice(0, 200);
    if (v) this.state.defaultModel = v;
    else delete this.state.defaultModel;
    this.scheduleSave();
    this.bus.emit('event', { t: 'models.changed', defaultModel: this.defaultModel() });
    return this.defaultModel();
  }

  // ---------- 用户习惯（规格 `spec-intent-and-habits-v1.md` §3） ----------

  /** 全部偏好（含被覆盖/被删的 —— 审计要看得到"曾经这么想"）。 */
  preferences() {
    return Array.isArray(this.state.preferences) ? this.state.preferences.map((p) => ({ ...p })) : [];
  }

  /**
   * 记一条偏好。
   *
   * ★ 偏好**直接生效**（不像经验要手工启用）：说错了代价小 ——
   *   最多是"下次按这个来"，用户一句话就能改回来。
   *
   * @param {object} candidate 已规范化的偏好（`preferences.js` 的产物）
   * @returns {{added:object|null, superseded:string[], promoted:boolean}}
   */
  addPreference(candidate) {
    const { mergePreference } = preferencesDomain;
    const before = this.preferences();
    const merged = mergePreference(before, candidate, Date.now());
    if (!merged.added && !merged.superseded.length) return { added: null, superseded: [], promoted: false };
    this.state.preferences = merged.list;
    this.scheduleSave();
    this.bus.emit('event', { t: 'preferences.updated', preferences: merged.list });
    return merged;
  }

  /** 删掉一条偏好（用户在设置页点的）。软删，留痕。 */
  retirePreference(id) {
    const list = Array.isArray(this.state.preferences) ? this.state.preferences : [];
    const hit = list.find((p) => p && p.id === id);
    if (!hit) return null;
    hit.status = 'retired';
    hit.retiredAt = Date.now();
    this.scheduleSave();
    this.bus.emit('event', { t: 'preferences.updated', preferences: list });
    return hit;
  }

  // ---------- 桌面设置（规格 §5.2 / §5.6） ----------

  /**
   * 这台桌面上"要不要信任合成输入"。
   *
   * ## 为什么需要这个开关
   *
   * 有些程序（远程控制 / 串流 / 自动化工具）会**持续往系统里塞"有人动了鼠标"**，
   * 它们靠这个保活，却从不移动光标。于是"用户是不是正在用"这个问题永远是"是"，
   * 这个 bot 就永远动不了鼠标 —— 而用户完全不知道是自己装的软件挡的。
   *
   * 判定本身在 `desktop-takeover.js`（有输入信号 + 光标没动 = 合成输入）。
   * 这里只存"用户允许我们无视它继续干"这个决定。
   *
   * ## 默认关，而且是**用户显式开**
   *
   * 打开它意味着：真有人在动鼠标、但恰好没让光标移动时（比如只敲键盘），
   * 我们会误判成合成输入继续操作。这个代价必须由用户自己选。
   */
  desktopSettings() {
    const raw = this.state.desktop ?? {};
    const away = Number(raw.awayAfterMs);
    return {
      privateLoginAvailable: true, privacyMasking: raw.privacyMasking === true,
      privacyPersonal: raw.privacyPersonal !== false,
      trustPhantomInput: raw.trustPhantomInput === true,
      /**
       * "只在用户离开时才动鼠标"这个模式的门槛。**默认 0 = 关闭**。
       *
       * 默认关掉的理由：目标是全双工（用户干活的同时 bot 也在干活），
       * 那是靠独立桌面并行的；把"等你离开"设成默认会把这条路堵死。
       * 想要"我不在时才动我这台桌面"的用户自己配一个 90 秒。
       */
      awayAfterMs: Number.isFinite(away) && away >= 0 ? Math.min(away, 3600_000) : 0,
      /**
       * 允不允许在**本机桌面**上批准“要手机那条通道”的确认。
       *
       * ## 默认 **true**（v2.1.2 起的权限模型）
       *
       * PC 桌面端是用户**自己的机器、自己的窗口**：它默认拥有最高控制权，
       * 卡片上直接就能点批准；手机端是同一套确认能力的**远程遥控端**
       * （出门在外也能批），而不是“唯一合法的批准确道”。
       *
       * ## 为什么不默认收紧
       *
       * 本机批准确实有这个代价：一个能跑命令的 bot（有 `cmd.exec`）可以
       * 自己读本机 token、自己调 `/api/confirmations/:id/decide` ——
       * 也就是说“批准”这件事它自己就能做。但把它默认关掉会让“不用手机端”
       * 的用户什么都批不了（比稍微弱一点但能用更糟）。
       * 所以默认开，**并给一个显式开关**：用户在设置里关掉后，
       * 不可撤销/高危动作就只能手机上确认（`allowLocalExplicit` 记住这个选择）。
       *
       * ## 老 state.json 兼容
       *
       * 旧版把 `allowLocalApproval: false` 当成默认值写进了盘。那些 false
       * 不是用户的选择，不能当成“显式关闭”。所以只有
       * `allowLocalExplicit === true && allowLocalApproval === false` 才算关。
       */
      allowLocalApproval: !(raw.allowLocalApproval === false && raw.allowLocalExplicit === true),
    };
  }

  setDesktopSettings(patch = {}) {
    const { privateLoginAvailable, ...next } = this.desktopSettings();
    for (const key of ['privacyMasking', 'privacyPersonal']) {
      if (!Object.hasOwn(patch, key)) continue;
      if (typeof patch[key] !== 'boolean') {
        throw Object.assign(new TypeError(`${key} 必须是布尔值`), { code: 'INVALID_DESKTOP_SETTINGS' });
      }
      next[key] = patch[key];
    }
    if (patch.trustPhantomInput !== undefined) next.trustPhantomInput = patch.trustPhantomInput === true;
    const away = Number(patch.awayAfterMs);
    if (Number.isFinite(away) && away >= 0) next.awayAfterMs = Math.min(away, 3600_000);
    // ★ 用户显式动过这个开关就要落盘记下来（`allowLocalExplicit`）：
    //   否则下次读取时“关”会被当成旧版默认值、又变回开 —— 开关形同虚设。
    const explicitLocal = patch.allowLocalApproval !== undefined;
    if (explicitLocal) next.allowLocalApproval = patch.allowLocalApproval === true;
    next.allowLocalExplicit = explicitLocal || this.state.desktop?.allowLocalExplicit === true;
    this.state.desktop = next;
    this.scheduleSave();
    // 对外事件与读取接口共用同一份白名单，内部标记留在 state。
    const settings = this.desktopSettings();
    this.bus.emit('event', { t: 'desktop.settings', settings });
    return settings;
  }

  // ---------- 首次授权流程（规格 §13.2） ----------

  /**
   * 用户在首启页做过的选择。
   *
   * 为什么要把这个落盘：
   *   · 界面要分清"还没走过首启"和"走过了但后来授权被收回"；
   *   · 重新选择时要能找回上一次建的那几条授权（否则每选一次就多一堆积压）。
   *
   * ★ 这个记录**不是**授权：授权在 `state.grants`，判定在 `grants.js`。
   *   这里只存"用户当时选了什么"，删了它不会让任何已有权限生效或失效。
   */
  onboarding() {
    const raw = this.state.onboarding ?? {};
    const num = Number(raw.doneAt);
    return {
      doneAt: Number.isFinite(num) && num > 0 ? num : null,
      projectId: raw.projectId ? String(raw.projectId) : null,
      projectPath: raw.projectPath ? String(raw.projectPath) : null,
      gitScope: raw.gitScope ? String(raw.gitScope) : null,
      actions: Array.isArray(raw.actions) ? raw.actions.map(String) : [],
      grantIds: Array.isArray(raw.grantIds) ? raw.grantIds.map(String) : [],
    };
  }

  /** 记下首启页的选择。只合并，不重置没传的字段。 */
  setOnboarding(patch = {}) {
    const next = { ...this.onboarding(), ...(patch ?? {}) };
    this.state.onboarding = next;
    this.scheduleSave();
    this.bus.emit('event', { t: 'onboarding.updated', onboarding: next });
    return next;
  }

  // ---------- 群聊轮次预算 ----------

  /** 当前的轮次预算（缺项用默认值补齐，老状态文件也能直接用） */
  groupLimits() {
    const saved = this.state.groupLimits ?? {};
    const out = {};
    for (const [k, def] of Object.entries(GROUP_LIMITS_DEFAULT)) {
      out[k] = positiveIntOrDefault(saved[k], def);
    }
    if (this.#migrateGroupLimits(out, saved)) {
      this.state.groupLimits = { ...out };
      this.scheduleSave();
      this.bus.emit('event', { t: 'groupLimits.updated', limits: { ...out } });
    }
    return out;
  }

  /**
   * 把老 state 里的预算迁到当前默认值，并 clamp 越界值。
   *
   * 三件事，按顺序：
   *   ① **clamp**：超过 `GROUP_LIMITS_BOUNDS` 的一律收到上界并记日志。
   *      这一步不看 schema 版本 —— 越界值在任何时候都不该生效；
   *   ② **按值迁移**：值等于某代历史默认值、且用户没显式改过 → 升到当前默认值。
   *      只认「值」不认 flag，所以默认值改几次就能迁几次；
   *   ③ **兜底留痕**：越界值 clamp 后把原值记进 `groupLimitsUnknown`，
   *      别让它无声无息地生效半年。
   *
   * @param {object} out  已填好默认值的可写副本（本函数就地改它）
   * @param {object} saved state 里原样存的那份
   * @returns {boolean} 是否发生了改动（true 让调用方落盘）
   */
  #migrateGroupLimits(out, saved) {
    let changed = false;
    const explicit = this.state.groupLimitsExplicit ?? {};

    // ① clamp：越界收边（不看 schema，越界值任何时候都不该生效）
    for (const [k, [lo, hi]] of Object.entries(GROUP_LIMITS_BOUNDS)) {
      const v = out[k];
      if (!Number.isFinite(v)) continue;
      if (v > hi) {
        out[k] = hi;
        changed = true;
        log(`⚠️  群聊预算 ${k}=${v} 超过上界 ${hi}，已收到 ${hi}（来源不明，见 groupLimitsUnknown）`);
        this.#noteUnknownLimit(k, v);
      } else if (v < lo) {
        out[k] = lo;
        changed = true;
      }
    }

    // ② 按值迁移（每个 schema 版本跑一次，之后靠版本号跳过）
    const schema = Number(this.state.groupLimitsSchema ?? 0);
    if (schema < GROUP_LIMITS_SCHEMA) {
      for (const k of Object.keys(GROUP_LIMITS_DEFAULT)) {
        // 用户真改过就不动 —— 哪怕他改成的正好是某代旧默认值
        if (explicit[k] === true) continue;
        const history = GROUP_LIMITS_HISTORY[k] ?? [];
        if (!history.length) continue;
        const cur = positiveIntOrDefault(saved[k], NaN);
        if (!Number.isFinite(cur)) continue;
        if (!history.includes(cur)) continue;
        const next = GROUP_LIMITS_DEFAULT[k];
        if (next === cur) continue;
        out[k] = next;
        changed = true;
        log(`🔧 群聊预算 ${k}: ${cur} → ${next}（等于历史默认值，用户没显式改过）`);
      }
      this.state.groupLimitsSchema = GROUP_LIMITS_SCHEMA;
      changed = true;
    }

    // 上界放开了以后，之前被 clamp 记下的值就不再算异常
    if (this.state.groupLimitsUnknown) {
      const still = {};
      for (const [k, v] of Object.entries(this.state.groupLimitsUnknown)) {
        const hi = GROUP_LIMITS_BOUNDS[k]?.[1];
        if (Number.isFinite(hi) && Number(v) > hi) still[k] = v;
      }
      if (Object.keys(still).length !== Object.keys(this.state.groupLimitsUnknown).length) {
        this.state.groupLimitsUnknown = still;
        changed = true;
      }
    }

    return changed;
  }

  /** 记住一个「越界」的原值，供 App/排查使用 */
  #noteUnknownLimit(key, value) {
    const prev = this.state.groupLimitsUnknown ?? {};
    if (prev[key] === value) return;
    this.state.groupLimitsUnknown = { ...prev, [key]: value };
  }

  /** 改轮次预算。只认已知的键，值必须是正数，否则保持原样。 */
  updateGroupLimits(patch = {}) {
    const prev = this.groupLimits();
    const next = { ...prev };
    const explicit = { ...(this.state.groupLimitsExplicit ?? {}) };
    for (const k of Object.keys(GROUP_LIMITS_DEFAULT)) {
      if (patch[k] === undefined) continue;
      next[k] = positiveIntOrDefault(patch[k], next[k]);
      // 写入口也 clamp：别等读到才发现越界（App 面板 / 主控 set_limits 都走这里）
      const [lo, hi] = GROUP_LIMITS_BOUNDS[k] ?? [1, Number.MAX_SAFE_INTEGER];
      if (next[k] > hi) {
        log(`⚠️  群聊预算 ${k}=${next[k]} 超过上界 ${hi}，已收到 ${hi}`);
        next[k] = hi;
      } else if (next[k] < lo) {
        next[k] = lo;
      }
      // ★ 只有「真的改了值」才算用户显式设置。
      //
      //   App 的「部门预算」面板保存时会把五个数**整表**提交，
      //   用户只改了单轮分钟数，maxRuns 也会原样跟着发过来。
      //   如果「出现在 patch 里」就算显式，那等于每个保存过面板的人
      //   都显式设置了 maxRuns —— 这正是要避免的默认值悄悄生效。
      if (next[k] !== prev[k]) explicit[k] = true;
    }
    this.state.groupLimits = next;
    this.state.groupLimitsExplicit = explicit;
    this.scheduleSave();
    this.bus.emit('event', { t: 'groupLimits.updated', limits: next });
    return next;
  }

  /**
   * 用户**显式改过**的轮次预算（只含改过的键）。
   *
   * ## 为什么要和 `groupLimits()` 分开
   *
   * `groupLimits()` 永远用默认值补齐缺项 —— 给群聊轮次用没问题，
   * 但任务根预算（`admissionBudget`）的约定是「默认不限额，用户显式配置才收紧」。
   * 以前两处直接传 `groupLimits()`，于是默认的 `maxRuns`（新装 20）
   * 悄悄变成了每个任务的硬上限：长任务跑到第 20 次就被「预算暂停」，
   * 而用户从没设置过这个数。
   *
   * @returns {{maxRuns?:number}}
   */
  explicitGroupLimits() {
    const marks = this.state.groupLimitsExplicit ?? {};
    const limits = this.groupLimits();
    const out = {};
    for (const k of Object.keys(GROUP_LIMITS_DEFAULT)) {
      if (marks[k] === true) out[k] = limits[k];
    }
    return out;
  }

  // ---------------------------------------------------------------- 外部系统（站点）

  /**
   * 把（明文口令的）站点列表加密后写进 state。
   *
   * ★ 所有写 state.sites 的地方都必须走这里。
   *   直接 `this.state.sites = list` 会把明文重新落盘 ——
   *   siteList() 返回的是明文，很容易踩这个坑。
   */
  #persistSites(plainList) {
    // 旧版曾允许异常地址。它们不能用于登录，编辑其它站点时仍须原样保留其密文。
    const old = Array.isArray(this.state.sites) ? this.state.sites : [];
    const hidden = old.filter(s => s && !siteLoginTarget(s.baseUrl, s.auth?.loginPath));
    // ★ fail-closed：密钥没就绪时**绝不能**把明文口令写进 state.json。
    //   `secretsKey` 为空（还没解锁 / 初始化失败 / 测试没给密钥）时，下面那行
    //   会原样把明文塞进 state —— 一次落盘，明文就永久留在磁盘和备份里了。
    //   宁可直接抛错让调用方看见，也不静默降级成明文。
    if (!this.secretsKey
      && [...plainList, ...hidden].some((s) => s && s.password && !isEncrypted(s.password))) {
      throw new Error('安全密钥尚未就绪，拒绝以明文保存站点口令（未修改任何数据）');
    }
    this.state.sites = plainList.map((s) => ({
      ...s,
      password: this.secretsKey && s.password ? encrypt(s.password, this.secretsKey) : s.password,
    })).concat(hidden);
    this.scheduleSave();
    this.bus.emit('event', { t: 'sites.updated' });
  }

  /** 仅对有效站点解密。返回给运行时的口令是明文。 */
  siteList() {
    const list = Array.isArray(this.state.sites) ? this.state.sites : [];
    return list.filter(s => s && siteLoginTarget(s.baseUrl, s.auth?.loginPath))
      .map((s) => {
        let password = s?.password;
        if (this.secretsKey) {
          try {
            password = decrypt(s?.password, this.secretsKey);
          } catch (err) {
            // 解不开就停。不能把空口令交给 #persistSites，否则下一次保存会把密文擦掉。
            throw new Error(`站点「${s?.name || s?.id || ''}」口令解密失败，未改存储：${err.message}`);
          }
        }
        return normalizeSite({ ...s, password });
      })
      .filter(Boolean);
  }

  getSite(id) {
    return this.siteList().find((s) => s.id === id) ?? null;
  }

  /** 添加一个站点（重复的 baseUrl 会被拒，避免同一系统接两次） */
  addSite(raw = {}) {
    const site = normalizeSite({ ...raw, updatedAt: Date.now() });
    if (!site) return { error: '请检查网址、登录路径和账号' };
    const list = this.siteList();
    const dup = list.find(
      (s) => s.baseUrl.toLowerCase() === site.baseUrl.toLowerCase() && s.account === site.account,
    );
    if (dup) return { error: `这个系统已经接过了（${dup.name}）` };
    list.push(site);
    this.#persistSites(list);
    return { site };
  }

  /** 改站点（口令、登录路径、字段名都可能要改） */
  updateSite(id, patch = {}) {
    const list = this.siteList();
    const idx = list.findIndex((s) => s.id === id);
    if (idx < 0) return { error: '系统不存在' };
    const prev = list[idx];
    const draft = { ...prev, ...patch, id, updatedAt: Date.now() };
    // ★ 换目标不许带着旧口令走。
    //
    //   把 baseUrl 指到攻击者的服务器、口令留着不改，下一条「登录」就会把
    //   旧口令明文发过去 —— 一个改配置的动作变成凭据外泄。除非这次同时给了新口令。
    const incomingPassword = Object.hasOwn(patch ?? {}, 'password') ? String(patch['password'] ?? '') : '';
    const prevOrigin = siteOrigin(prev.baseUrl), nextOrigin = siteOrigin(draft.baseUrl);
    const targetChanged = !prevOrigin || !nextOrigin || prevOrigin !== nextOrigin;
    const auth = patch?.auth;
    if (auth != null && (typeof auth !== 'object' || Array.isArray(auth))) return { error: '登录配置无效' };
    if (auth && !targetChanged) draft.auth = { ...prev.auth, ...auth }; // 同源部分更新；显式 null 仍按默认值重置
    if (targetChanged && !incomingPassword) draft['password'] = '';
    const merged = normalizeSite(draft);
    if (!merged) return { error: '请检查网址、登录路径和账号' };
    list[idx] = merged;
    this.#persistSites(list);
    return { site: merged };
  }

  /** 删站点。关联的部门不自动删（那里面有聊天记录，删了收不回来） */
  removeSite(id) {
    const list = this.siteList();
    const next = list.filter((s) => s.id !== id);
    if (next.length === list.length) return { error: '系统不存在' };
    this.#persistSites(next);
    return { ok: true };
  }

  /** 记下这个系统对应的部门（"一个系统一个团队"） */
  bindSiteTeam(id, roomId) {
    return this.updateSite(id, { teamRoomId: roomId ?? '' });
  }

  // ---------------------------------------------------------------- 技能库

  /**
   * 全局技能库（所有 bot 共享，存在 state.skills）。
   *
   * 和 bot.skills 的区别：bot.skills 是"这个 bot 自己会的事"，全量进提示词；
   * 这里是库，可以存很多条，按任务挑几条注入。库空着也不影响任何功能。
   */
  skillLibrary() {
    return normalizeSkillList(this.state.skills ?? []);
  }

  /** 加一条技能（重复标题会被拒，避免用户反复导入同一个文件） */
  addSkill(raw = {}) {
    const list = this.skillLibrary();
    const reason = skillRejectReason(raw);
    if (reason) return { error: reason };
    const skill = normalizeSkill({ ...raw, updatedAt: Date.now() });
    if (!skill) return { error: '技能内容不合法' };
    if (list.some((s) => s.title.toLowerCase() === skill.title.toLowerCase())) {
      return { error: `已经有同名技能「${skill.title}」` };
    }
    list.push(skill);
    this.state.skills = normalizeSkillList(list);
    this.scheduleSave();
    this.bus.emit('event', { t: 'skills.updated', skills: this.skillLibrary() });
    return { skill };
  }

  /** 改一条技能 */
  updateSkill(id, patch = {}) {
    const list = this.skillLibrary();
    const idx = list.findIndex((s) => s.id === id);
    if (idx < 0) return { error: '技能不存在' };
    const reason = skillRejectReason({ ...list[idx], ...patch });
    if (reason) return { error: reason };
    const merged = normalizeSkill({ ...list[idx], ...patch, id, updatedAt: Date.now() });
    if (!merged) return { error: '技能内容不合法' };
    // 改名后撞上别的条目也要拦
    if (list.some((s, i) => i !== idx && s.title.toLowerCase() === merged.title.toLowerCase())) {
      return { error: `已经有同名技能「${merged.title}」` };
    }
    list[idx] = merged;
    this.state.skills = list;
    this.scheduleSave();
    this.bus.emit('event', { t: 'skills.updated', skills: list });
    return { skill: merged };
  }

  /** 删一条技能 */
  removeSkill(id) {
    const list = this.skillLibrary();
    const next = list.filter((s) => s.id !== id);
    if (next.length === list.length) return { error: '技能不存在' };
    this.state.skills = next;
    this.scheduleSave();
    this.bus.emit('event', { t: 'skills.updated', skills: next });
    return { ok: true };
  }

  /** 批量导入（解析好的技能数组），返回成功/跳过明细 */
  importSkills(items = []) {
    const list = this.skillLibrary();
    const imported = [];
    const skipped = [];
    for (const item of Array.isArray(items) ? items : []) {
      const reason = skillRejectReason(item);
      if (reason) {
        skipped.push({ title: String(item?.title ?? ''), reason });
        continue;
      }
      const skill = normalizeSkill(item);
      if (!skill) {
        skipped.push({ title: String(item?.title ?? ''), reason: '内容不合法' });
        continue;
      }
      if (list.some((s) => s.title.toLowerCase() === skill.title.toLowerCase())) {
        skipped.push({ title: skill.title, reason: '同名技能已存在' });
        continue;
      }
      list.push(skill);
      imported.push(skill);
    }
    if (imported.length) {
      this.state.skills = normalizeSkillList(list);
      this.scheduleSave();
      this.bus.emit('event', { t: 'skills.updated', skills: this.skillLibrary() });
    }
    return { imported, skipped };
  }

  // ---------------------------------------------------------------- 经验库

  /**
   * 经验库（存在 state.lessons）。
   *
   * 和技能库的区别：技能是“人整理的、静态的做法”；经验是“做过之后记下的
   * 成败”——带证据、可被推翻。只有 status=active 的会进提示词，
   * 而且一次最多 3 条（上限写在 lessons.js 的 LESSON_LIMITS）。
   */
  lessonLibrary() {
    return normalizeLessonList(this.state.lessons ?? []);
  }

  /**
   * 经验库总开关（`ORBIS_LESSON_REFLECT=0` 关掉）。
   *
   * ★ 关了就是**整个特性关**：不再产生候选、不再注入既有经验、也不再记 hit ——
   *   注入侧（turn-executor 的 withLessons）与复盘侧都看这一个开关。
   */
  lessonsEnabled() {
    return this.config.lessonReflect !== false;
  }

  /** 加一条经验（同房间 + 同情境只能有一条，避免刷屏） */
  addLesson(raw = {}) {
    const list = this.lessonLibrary();
    const reason = lessonRejectReason(raw);
    if (reason) return { error: reason };
    const lesson = normalizeLesson({ ...raw, updatedAt: Date.now() });
    if (!lesson) return { error: '经验内容不合法' };
    const clash =
      list.find(
        (l) =>
          (l.roomId || '') === (lesson.roomId || '') &&
          l.cue.toLowerCase() === lesson.cue.toLowerCase(),
      ) ??
      // 同房间同内容哈希也算重复：否则 normalizeLessonList 会静默丢掉新条，
      // 而这里却返回 { lesson } —— 调用方以为写进去了，其实没有。
      list.find(
        (l) => (l.roomId || '') === (lesson.roomId || '') && l.contentHash === lesson.contentHash,
      );
    if (clash) return { error: `已经有一条同样情境的经验：「${clash.cue}」` };
    list.push(lesson);
    this.state.lessons = normalizeLessonList(list);
    this.scheduleSave();
    this.emitLessons();
    return { lesson };
  }

  /** 改一条经验（启用/归档/改文案）。启用必须有证据，否则退回候选。 */
  updateLesson(id, patch = {}) {
    const list = this.lessonLibrary();
    const idx = list.findIndex((l) => l.id === id);
    // `code` 让上层能区分「不存在」与「存在但被守卫拒绝」——
    // 全当 404 会让界面说「这条经验已经不存在了」，把人误导到去重启/刷新。
    if (idx < 0) return { error: '经验不存在', code: 'not-found' };
    const before = list[idx];

    const merged = { ...before, ...patch, id, updatedAt: Date.now() };
    const reason = lessonRejectReason(merged);
    if (reason) return { error: reason, code: 'invalid' };
    let lesson = normalizeLesson(merged);
    if (!lesson) return { error: '经验内容不合法', code: 'invalid' };

    const sameRoom = (l) => (l.roomId || '') === (lesson.roomId || '');
    const clash =
      list.find((l, i) => i !== idx && sameRoom(l) && l.cue.toLowerCase() === lesson.cue.toLowerCase()) ??
      list.find((l, i) => i !== idx && sameRoom(l) && l.contentHash === lesson.contentHash);
    if (clash) return { error: `已经有一条同样情境的经验：「${clash.cue}」`, code: 'conflict' };

    // 被否决 / 被自动降级的条不许裸切 active：
    //   那条 contradicts 边还在的话，打分直接把它排除 —— 界面显示「已启用」，
    //   实际下一次永远注入不进去。必须先"解除"（删边），这是唯一的启用路径。
    if (lesson.status === 'active') {
      const blocking = this.lessonEdges({ lessons: list }).find(
        (e) =>
          e.type === 'contradicts' &&
          (e.to === id || e.from === id) &&
          LESSON_EDGE_SENTINELS.includes(e.from),
      );
      if (blocking) {
        return {
          error:
            blocking.from === 'user'
              ? '这条经验已被否决，先「解除否决」才能启用'
              : '这条经验已被自动降级（同模型族连续失败），先「解除降级」才能启用',
          code: 'conflict',
        };
      }
    }

    // 蒸馏器留下的「待确认的边」：**只在人工启用这一次物化**（归档/删除不动边表）。
    // 目标已删 / 已不是 active / 边已存在 → 静默跳过；无论成不成，建议消费完就清掉。
    let materialized = 0;
    /** 因为和这条冲突而被归档的其它经验（界面要能告诉用户为什么少了） */
    const archivedConflicts = [];
    if (lesson.status === 'active' && lesson.pendingEdges?.length) {
      const others = new Map(list.filter((_, i) => i !== idx).map((l) => [l.id, l]));
      const edges = this.lessonEdges({ lessons: list });
      const added = [];
      for (const pe of lesson.pendingEdges) {
        const target = others.get(pe.to);
        if (!target || target.status !== 'active') continue;
        if (edges.some((e) => e.from === id && e.to === pe.to && e.type === pe.type)) continue;
        const edge = normalizeLessonEdge({ from: id, to: pe.to, type: pe.type, by: 'distiller' }, Date.now());
        if (!edge) continue;
        added.push(edge);
        // ★ contradicts 边一物化，两条就不能同时 active。
        //
        //   否则界面显示"两条都已启用"，而打分时它们互相排除 —— 实际一条都注入不进去，
        //   用户看到的启用状态是假的。这里把**目标**归档（用户正在启用的是新这条），
        //   并把 id 返回给调用方，界面可以说明"因冲突归档了 N 条"。
        if (pe.type === 'contradicts') {
          const tIdx = list.findIndex((l) => l.id === pe.to);
          if (tIdx >= 0) {
            const archived = normalizeLesson({ ...list[tIdx], status: 'archived', updatedAt: Date.now() });
            if (archived) {
              list[tIdx] = archived;
              others.delete(pe.to);
              archivedConflicts.push(pe.to);
            }
          }
        }
      }
      if (added.length) {
        this.state.lessonEdges = normalizeLessonEdgeList([...edges, ...added], {
          knownIds: new Set(list.map((l) => l.id)),
        });
        materialized = added.length;
      }
      lesson = normalizeLesson({ ...lesson, pendingEdges: [] });
    }

    list[idx] = lesson;
    this.state.lessons = list;
    this.scheduleSave();
    this.emitLessons();
    return { lesson, materialized, archivedConflicts };
  }

  /** 删一条经验（**级联删掉它挂的边**，不留下悬空关系） */
  removeLesson(id) {
    const list = this.lessonLibrary();
    const next = list.filter((l) => l.id !== id);
    if (next.length === list.length) return { error: '经验不存在' };
    this.state.lessons = next;
    this.state.lessonEdges = this.lessonEdges({ lessons: next }).filter(
      (e) => e.from !== id && e.to !== id,
    );
    this.scheduleSave();
    this.emitLessons();
    return { ok: true };
  }

  /**
   * 经验关系边（存在 `state.lessonEdges`）—— 和 lessons **同一份 state**，不新建文件。
   *
   * 方向语义与校验都在 `lessons.js` 里写死（单一事实源），这里只做落库与级联。
   * `knownIds` 会顺手清掉指向已删经验的悬空边；`from` 允许 `user` / `system` 哨兵。
   */
  lessonEdges({ lessons = null } = {}) {
    const list = lessons ?? this.lessonLibrary();
    return normalizeLessonEdgeList(this.state.lessonEdges ?? [], {
      knownIds: new Set(list.map((l) => l.id)),
    });
  }

  /** 加一条关系边（重复的、指向不存在经验的都拒绝） */
  addLessonEdge(raw = {}) {
    const lessons = this.lessonLibrary();
    const ids = new Set(lessons.map((l) => l.id));
    const from = String(raw?.from ?? '');
    const to = String(raw?.to ?? '');
    if (!ids.has(to)) return { error: '目标经验不存在' };
    if (!ids.has(from) && !LESSON_EDGE_SENTINELS.includes(from)) return { error: '来源经验不存在' };
    const reason = lessonEdgeRejectReason({ ...raw, from, to });
    if (reason) return { error: reason };
    const edges = this.lessonEdges({ lessons });
    if (edges.some((e) => e.from === from && e.to === to && e.type === raw.type)) {
      return { error: '这条关系已经存在' };
    }
    const edge = normalizeLessonEdge({ ...raw, from, to }, Date.now());
    if (!edge) return { error: '关系不合法' };
    this.state.lessonEdges = normalizeLessonEdgeList([...edges, edge], { knownIds: ids });
    this.scheduleSave();
    this.emitLessons();
    return { edge };
  }

  /** 删一条关系边 */
  removeLessonEdge({ from, to, type } = {}) {
    const edges = this.lessonEdges();
    const next = edges.filter((e) => !(e.from === from && e.to === to && e.type === type));
    if (next.length === edges.length) return { error: '关系不存在' };
    this.state.lessonEdges = next;
    // 「解除降级」必须把连败计数一起清零：
    //   system 边一删、连败还在 2，用户刚启用下一次失败就又被打回归档 ——
    //   等于"人工恢复"根本没有发生。按族全清是有意的：人已明确说"这条继续用"，
    //   哪个族先失败就从哪个族重新数。
    if (from === 'system' && type === 'contradicts') {
      this.state.lessons = this.lessonLibrary().map((l) => {
        if (l.id !== to) return l;
        const byFamily = {};
        for (const [family, stats] of Object.entries(l.byFamily ?? {})) {
          byFamily[family] = { ...stats, streak: 0 };
        }
        return normalizeLesson({ ...l, byFamily });
      });
    }
    this.scheduleSave();
    this.emitLessons();
    return { ok: true };
  }

  /**
   * 用户否决一条经验（界面上的「记错了」）。
   *
   * 写一条 `from: 'user'` 的 `contradicts` 边 + 把该条归档：
   *   · 边让它在打分里被**双向排除**，即使之后被误启用也注入不进去；
   *   · 归档让它不再出现在「待启用」候选里。
   * 这是唯一一条不经过二次确认就能改经验状态的操作 —— 否决权必须最轻。
   */
  rejectLesson(id) {
    const list = this.lessonLibrary();
    const target = list.find((l) => l.id === id);
    if (!target) return { error: '经验不存在' };
    const ids = new Set(list.map((l) => l.id));
    const edges = this.lessonEdges({ lessons: list }).filter(
      (e) => !(e.from === 'user' && e.to === id && e.type === 'contradicts'),
    );
    const edge = normalizeLessonEdge({ from: 'user', to: id, type: 'contradicts', by: 'user' }, Date.now());
    this.state.lessonEdges = normalizeLessonEdgeList([...edges, edge], { knownIds: ids });
    this.state.lessons = list.map((l) => (l.id === id ? normalizeLesson({ ...l, status: 'archived' }) : l));
    this.scheduleSave();
    this.emitLessons();
    return { ok: true, lesson: this.lessonLibrary().find((l) => l.id === id) ?? null };
  }

  /**
   * 记录一批「效果评估」（`byFamily` 的 win/fail 唯一合法来源之一）。
   *
   * 只接受 helped / hurt 记账；`no_effect` 与 `confounded` 一律忽略。
   * 返回 `{ applied, ignored }` —— `ignored` 里是"说了不记"的 id，方便日志核对。
   */
  recordLessonOutcomes(items = []) {
    const list = this.lessonLibrary();
    const byId = new Map(list.map((l) => [l.id, l]));
    const ignored = [];
    const decayed = [];
    let applied = 0;
    for (const item of Array.isArray(items) ? items : []) {
      const id = String(item?.id ?? '');
      const target = byId.get(id);
      if (!target) {
        ignored.push(id);
        continue;
      }
      if (!countedLessonVerdict(item?.verdict)) {
        ignored.push(id);
        continue;
      }
      const next = applyLessonOutcome(target, item);
      if (next === target) {
        ignored.push(id);
        continue;
      }
      byId.set(id, next);
      applied += 1;

      // 族内衰减：同一族连输到阈值 → 归档 + `system` 哨兵 contradicts 边。
      // 边（不是单纯改状态）才是真正的刹车：即使之后被误切回 active，
      // 打分也会双向排除它 —— 否则就是 §5.6 里那个"看似启用、实际注入不进去"的坑。
      // 只对 `active` 的条刹车：人已经手动归档/停用的，不要因为一次晚到的异步评估
      // 又给它塞一条 `system` 边（那是人的决定，不是系统该覆写的）。
      const signal = lessonFamilyDecay(next, { modelFamily: item?.modelFamily });
      if (signal && next.status === 'active') {
        byId.set(
          id,
          normalizeLesson({ ...next, status: 'archived' }),
        );
        decayed.push({ id, family: signal.family, streak: signal.streak });
      }
    }
    if (!applied) return { applied: 0, ignored, decayed: [] };
    this.state.lessons = normalizeLessonList([...byId.values()]);
    if (decayed.length) {
      const ids = new Set(byId.keys());
      const edges = this.lessonEdges({ lessons: [...byId.values()] });
      const added = decayed
        .map(({ id }) =>
          normalizeLessonEdge({ from: 'system', to: id, type: 'contradicts', by: 'system' }, Date.now()),
        )
        .filter(Boolean);
      this.state.lessonEdges = normalizeLessonEdgeList([...edges, ...added], { knownIds: ids });
    }
    this.scheduleSave();
    this.emitLessons();
    return { applied, ignored, decayed };
  }

  // ---------------------------------------------------------------- 主控总汇总

  /**
   * 主控总汇总账本（`state.chiefSummaries`，规格 `docs/SPEC-CHIEF-SUMMARY.md` §2.1）。
   *
   * 这里只做**持久化 + 保留策略 + 广播**；状态机与就绪判定全在纯模块
   * `server/src/chief-summary.js` 里（别在这儿拼状态字面量）。
   */
  chiefSummaries() {
    return normalizeSummaryBatchList(this.state.chiefSummaries ?? [], Date.now());
  }

  /**
   * 界面要展示的批次：`ready_blocked` / `deferred`（要用户决定）+ `queued_send` / `sending`（只读进度）。
   *
   * ⚠️ **不能**用 `!isTerminal()` 过滤 —— 那会把还在干活、压根不该露面的
   * `collecting` 一起推进 `GET /api/summaries` 与 `summaries.updated` 广播。
   */
  pendingChiefSummaries() {
    return this.chiefSummaries().filter(
      (b) => isPendingSummary(b.state) || isQueuedSummary(b.state),
    );
  }

  chiefSummary(id) {
    return this.chiefSummaries().find((b) => b.id === String(id ?? '')) ?? null;
  }

  /** 整条批次写入（同 id 覆盖）；保留策略在这里生效，避免账本无限增长 */
  putChiefSummary(raw = {}) {
    const batch = normalizeSummaryBatch(raw, Date.now());
    if (!batch) return { error: '汇总批次不合法（缺 id 或没有目标）' };
    const list = this.chiefSummaries().filter((b) => b.id !== batch.id);
    list.push(batch);
    this.state.chiefSummaries = selectSummaryRetention(list, { now: Date.now() });
    this.scheduleSave();
    this.emitChiefSummaries();
    return { batch };
  }

  /** 用户三选一（幂等：已终态再点不会变） */
  resolveChiefSummary(id, action, { mainBusy = false } = {}) {
    const current = this.chiefSummary(id);
    if (!current) return { error: '汇总不存在' };
    const next = resolveSummaryState(current, action, { mainBusy, now: Date.now() });
    if (next === current) return { batch: current, unchanged: true };
    const list = this.chiefSummaries().map((b) => (b.id === next.id ? next : b));
    this.state.chiefSummaries = selectSummaryRetention(list, { now: Date.now() });
    this.scheduleSave();
    this.emitChiefSummaries();
    return { batch: next };
  }

  /** 汇总消息真的落地了：回填消息 id 并进终态 */
  markChiefSummarySent(id, { messageId = null } = {}) {
    const current = this.chiefSummary(id);
    if (!current) return { error: '汇总不存在' };
    const next = markSummarySent(current, { messageId, now: Date.now() });
    const list = this.chiefSummaries().map((b) => (b.id === next.id ? next : b));
    this.state.chiefSummaries = selectSummaryRetention(list, { now: Date.now() });
    this.scheduleSave();
    this.emitChiefSummaries();
    return { batch: next };
  }

  /**
   * 发起轮封口：把这一轮派活登记出来的批次全部 `dispatchOpen = false` 并重算就绪。
   *
   * 必须在 `mainBot` 的 `finally` 里调 —— 部门回得比派活快是常态，
   * 不封口就会出现"汇总里漏掉后面那个部门"。
   */
  sealChiefSummariesForTurn(turnKey, { mainBusy = false } = {}) {
    const key = String(turnKey ?? '');
    if (!key) return [];
    const list = this.chiefSummaries();
    let changed = false;
    const next = list.map((b) => {
      if (b.originTurnKey !== key || b.dispatchOpen === false) return b;
      changed = true;
      return sealSummaryDispatch(b, { mainBusy, now: Date.now() });
    });
    if (!changed) return [];
    this.state.chiefSummaries = selectSummaryRetention(next, { now: Date.now() });
    this.scheduleSave();
    this.emitChiefSummaries();
    return next.filter((b) => b.originTurnKey === key);
  }

  /** 排队等发送的批次（按就绪时间，先就绪先发） */
  queuedChiefSummaries() {
    return this.chiefSummaries()
      .filter((b) => b.state === 'queued_send')
      .sort((a, b) => (Number(a.readyAt) || 0) - (Number(b.readyAt) || 0));
  }

  /** 取下一个要发的批次：排队中的优先，其次是刚就绪且主控空闲的 */
  nextChiefSummaryToSend({ mainBusy = false } = {}) {
    const queued = this.queuedChiefSummaries();
    if (queued.length) return queued[0];
    if (mainBusy) return null;
    return this.chiefSummaries().find((b) => b.state === 'sending') ?? null;
  }

  /** 汇总轮失败：从 sending 退回 ready_blocked，让用户还能重试或忽略（不卡死幽灵态） */
  markChiefSummarySendFailed(id, { reason = '' } = {}) {
    const current = this.chiefSummary(id);
    if (!current) return { error: '汇总不存在' };
    const next = markSummarySendFailed(current, { reason, now: Date.now() });
    if (next === current) return { batch: current, unchanged: true };
    const list = this.chiefSummaries().map((b) => (b.id === next.id ? next : b));
    this.state.chiefSummaries = selectSummaryRetention(list, { now: Date.now() });
    this.scheduleSave();
    this.emitChiefSummaries();
    return { batch: next };
  }

  /**
   * 真正开始发送：`queued_send → sending`。
   *
   * 排队中的批次要发之前必须走这一步 —— 否则 `summarize()` 会（正确地）拒绝
   * 发一个还没进 sending 的批次，排空循环就会原地卡住。
   */
  beginChiefSummarySend(id) {
    const current = this.chiefSummary(id);
    if (!current) return { error: '汇总不存在' };
    if (current.state === 'sending') return { batch: current, unchanged: true };
    if (current.state !== 'queued_send') return { error: `当前状态不能发送：${current.state}` };
    const next = { ...current, state: 'sending' };
    const list = this.chiefSummaries().map((b) => (b.id === next.id ? next : b));
    this.state.chiefSummaries = selectSummaryRetention(list, { now: Date.now() });
    this.scheduleSave();
    this.emitChiefSummaries();
    return { batch: next };
  }

  /**
   * 登记/更新一个派活目标（双入口共用的落账口）。
   *
   * 主控私聊派活时先 `ensureChiefSummaryBatch` 建批次，部门回传时调这里更新目标状态，
   * 每次更新后都会重算就绪/撞忙状态 —— 状态机本身在纯模块里，这里只负责落盘 + 广播。
   */
  noteChiefSummaryTarget(batchId, target, { mainBusy = false } = {}) {
    const current = this.chiefSummary(batchId);
    if (!current) return { error: '汇总批次不存在' };
    const withTarget = upsertSummaryTargetInBatch(current, target, { now: Date.now() });
    const next = advanceSummaryState(withTarget, { mainBusy, now: Date.now() });
    const list = this.chiefSummaries().map((b) => (b.id === next.id ? next : b));
    this.state.chiefSummaries = selectSummaryRetention(list, { now: Date.now() });
    this.scheduleSave();
    this.emitChiefSummaries();
    return { batch: next };
  }

  /**
   * 按「同轮聚合键」拿批次：有就复用（还能继续追加目标），没有就新建。
   *
   * 主控一轮里连着派三个部门，必须落在**同一个批次**里 —— 否则会生成三条汇总。
   */
  ensureChiefSummaryBatch({ turnKey = '', originRoomId = '', originMessageId = null, taskTitle = '', target = null, mainBusy = false } = {}) {
    const key = String(turnKey ?? '');
    const roomId = String(originRoomId ?? '');
    if (!roomId) return { error: '缺少 originRoomId' };
    // 只按"未终结"匹配：派活轮封口后批次会变成 ready_blocked / queued_send，
    // 同根任务后续还有子任务回传时，必须继续落到同一批里，不能另起一个。
    const existing = key
      ? this.chiefSummaries().find(
          (b) => b.originTurnKey === key && b.state !== 'sent' && b.state !== 'ignored',
        )
      : null;
    let batch = existing ?? null;
    if (!batch) {
      const created = this.putChiefSummary({
        id: newId('sum_'),
        originTurnKey: key,
        originRoomId: roomId,
        originMessageId,
        taskTitle,
        dispatchOpen: true,
        state: 'collecting',
        targets: [target ?? { departmentId: 'pending', departmentName: '待派发', status: 'running' }],
      });
      if (created.error) return created;
      return { batch: created.batch, created: true };
    }
    if (target) {
      const r = this.noteChiefSummaryTarget(batch.id, target, { mainBusy });
      if (!r.error) batch = r.batch;
    }
    return { batch, created: false };
  }

  /** 汇总账本变更统一出口（只推未终结的，和 lessons.updated 一个风格） */
  emitChiefSummaries() {
    this.bus.emit('event', { t: 'summaries.updated', items: this.pendingChiefSummaries() });
  }

  /** 经验库变更统一出口（列表 + 边一起发，界面不用再拉一次） */
  emitLessons() {
    const lessons = this.lessonLibrary();
    this.bus.emit('event', { t: 'lessons.updated', lessons, edges: this.lessonEdges({ lessons }) });
  }

  /**
   * 记一次命中（lastUsedAt / hits）。
   *
   * 不 await、不阻塞这一轮：它只影响“以后还值不值得注入”，
   * 写失败也不能影响 bot 干活。
   */
  touchLessons(ids = [], { modelFamily = '' } = {}) {
    const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
    if (!wanted.size) return;
    const list = this.lessonLibrary();
    let changed = false;
    const now = Date.now();
    const family = modelFamily ? normalizeModelFamily(modelFamily) : '';
    const countFamily = Boolean(family) && family !== UNKNOWN_MODEL_FAMILY;
    for (const item of list) {
      if (!wanted.has(item.id)) continue;
      item.hits += 1;
      item.lastUsedAt = now;
      if (countFamily) {
        // 只记「被读过一次」。win/fail 是另一条数据流（复盘/验收/用户反馈），
        // 混进来就会让胜率退化成命中率 —— 正是 S3 要避免的假信号。
        const cur = item.byFamily?.[family] ?? { hit: 0, win: 0, fail: 0 };
        item.byFamily = { ...(item.byFamily ?? {}), [family]: { ...cur, hit: cur.hit + 1 } };
      }
      changed = true;
    }
    if (!changed) return;
    this.state.lessons = list;
    this.scheduleSave();
  }

  // ---------------------------------------------------------------- MCP 服务库

  /**
   * 全局 MCP 服务库（所有 bot 共享，存在 state.mcpServers）。
   *
   * 和 skill 的区别：skill 是往提示词里塞字，MCP 是**真去起进程/连服务**。
   * 所以这里只存配置，真正连不连、连哪几个由建会话时决定。
   */
  /**
   * MCP 服务的风险覆盖表：{ 服务名(小写): 'dynamic' }。
   *
   * ★ 现在只有'需要审批'这一档，没有'免审批'。
   *
   *   历史包袱：这张表早期支持写 'static'（把某个 server 标成只读免审批）。
   *   静态档整体下线之后，'static' 不再有任何含义 —— 所有外部 MCP 工具
   *   一律逐次审批。所以这里**只接受 'dynamic'**（把某个 server 标成更严格，
   *   未来可能用于"强制要求二次确认"这类场景），写 'static' 会被当成
   *   清除覆盖（回到默认的"需要审批"），不会放宽任何东西。
   */
  mcpServerRiskOverrides() {
    const table = this.state.mcpRiskOverrides;
    return table && typeof table === 'object' && !Array.isArray(table) ? table : {};
  }

  /**
   * 设置某个 MCP 服务的风险覆盖。
   *
   * ★ **只能往更严格的方向改**：只接受 'dynamic'（更严格）。
   *   传 'static' 或任何其它值都等于**清除覆盖**，回到默认的"需要审批"——
   *   绝不能让这个接口把某个服务变成免审批。
   *
   * （现在 'dynamic' 和默认值在行为上一样，都要求审批；保留这个接口是为了
   *   将来"强制二次确认""禁止调用"这类更严格的档位有地方落。）
   */
  setMcpServerRisk(name, level) {
    const key = String(name ?? '').trim().toLowerCase();
    if (!key) return false;
    const table = { ...this.mcpServerRiskOverrides() };
    if (level === 'dynamic') table[key] = 'dynamic';
    else delete table[key];
    this.state.mcpRiskOverrides = table;
    this.scheduleSave();
    return true;
  }

  mcpLibrary() {
    return mcpLibraryDomain.mcpLibrary(this);
  }

  /** 按连接 ID 读取执行配置，凭据仅在服务端解密。 */
  mcpRuntimeServer(id) {
    return mcpLibraryDomain.mcpRuntimeServer(this, id);
  }

  /** 将测试草稿与已保存凭据合并，不修改存储。 */
  mcpProbeDraft(raw = {}) {
    return mcpLibraryDomain.mcpProbeDraft(this, raw);
  }

  /** 加一个 MCP 服务 */
  addMcpServer(raw = {}) {
    return mcpLibraryDomain.addMcpServer(this, raw, (event) => this.bus.emit('event', event));
  }

  /** 改一个 MCP 服务 */
  updateMcpServer(id, patch = {}) {
    return mcpLibraryDomain.updateMcpServer(this, id, patch, (event) => this.bus.emit('event', event));
  }

  /** 删一个 MCP 服务 */
  removeMcpServer(id) {
    return mcpLibraryDomain.removeMcpServer(this, id, (event) => this.bus.emit('event', event));
  }

  /**
   * 某个 bot 实际会连的 MCP 服务。
   *
   * bot.mcpServers 存的是**名字**（不存 id）：用户删了一条再建同名的，
   * 原来选上它的 bot 仍然能接上 —— 用 id 的话每重建一次就得重新选一遍。
   * 没设过（undefined）就返回空数组：默认不连，这是安全默认。
   */
  mcpServersFor(botId) {
    const bot = this.getBot(botId);
    const names = Array.isArray(bot?.mcpServers) ? bot.mcpServers : [];
    if (!names.length) return [];
    const byName = new Map(this.mcpLibrary().map((s) => [s.name.toLowerCase(), s]));
    return names
      .map((n) => byName.get(String(n ?? '').toLowerCase()))
      .filter(Boolean)
      .map((server) => server.enabled ? this.mcpRuntimeServer(server.id) : server)
      .filter(Boolean);
  }

  /** 当前的部门规矩 */
  policy() {    // ★ 一次性迁移：`requireProof` 的默认值从 false 改成 true 之后，
    //   老用户的 state.json 里仍存着显式的 false —— 不迁移的话，
    //   只有新装的机器享受到新默认值，老用户永远是"不强求证据"。
    //
    //   只迁移一次（requireProofMigrated），之后用户自己关掉就不再动它：
    //   不能每次读都强行改回 true，那等于用户关不掉这个开关。
    if (
      this.state.requireProofMigrated !== true &&
      this.state.policy?.requireProof === false
    ) {
      this.state.policy = { ...this.state.policy, requireProof: true };
      this.state.requireProofMigrated = true;
      this.scheduleSave();
      this.bus.emit('event', { t: 'policy.updated', policy: normalizePolicy(this.state.policy, POLICY_DEFAULT) });
    }
    return normalizePolicy(this.state.policy ?? {}, POLICY_DEFAULT);
  }

  /**
   * 当前规矩的版本号。
   *
   * 派活时要把它记在活上 —— 这样规矩变了以后才能回答
   * "这条活当初是按哪一套授权出去的"，进而只通知受影响的活。
   */
  policyVersion() {
    return computePolicyVersion(this.policy());
  }

  /** 改部门规矩。改完会广播，正在跑的会话下一轮就会拿到新的工具集 */
  updatePolicy(patch = {}) {
    const prev = this.policy();
    const next = normalizePolicy(patch, prev);
    this.state.policy = next;
    this.scheduleSave();
    // ★ 先算变更再说广播：调用方（例如派活侧）要拿这个结论去决定
    //   "哪些在飞的活该收到"规矩变了"的通知"，不能等事件发出去再回头查旧值。
    const change = policyChange(prev, next);
    this.bus.emit('event', { t: 'policy.updated', policy: next, change });
    return next;
  }

  // ---------- 快速决策路由（Jev） ----------

  /**
   * 读决策设置。
   *
   * key 存的是密文（和站点口令同一套加密），这里解密后返回给内部调用方；
   * 对外的 REST 接口要自己把 key 抹掉（见 http.js 的 publicDecision）。
   */
  decision() {
    const saved = this.state.decision ?? {};
    const merged = normalizeDecision(saved, DECISION_DEFAULT);
    if (merged.apiKey) {
      if (isEncrypted(merged.apiKey)) {
        // ★ 只有密文、没有钥匙（或者钥匙不对）时，必须当成"没配"。
        //
        //   这里原本只在有 secretsKey 时才尝试解密：没钥匙的话
        //   apiKey 会原样保留那段 'enc:v1:...' 字符串，然后被当成
        //   Bearer token 发出去 —— 结果是稳定 401，
        //   排查时看到的是"key 明明填了却一直认证失败"。
        //   密文永远不该出现在请求里。
        let plain = '';
        if (this.secretsKey) {
          try {
            plain = decrypt(merged.apiKey, this.secretsKey);
          } catch {
            plain = '';
          }
        }
        merged.apiKey = plain;
      }
      // 明文（本地调试或迁移过来的老数据）原样用
    }
    return merged;
  }

  /**
   * 给框架用的判别信息。
   *
   * 地址和模型名在这里**按接入方式补齐默认值**：
   *   typesafe → https://api.typesafe.ai + jev-latest（用户没填也能跑）
   *   custom   → 用户填什么就是什么（我们无从猜测）
   *
   * 这样 decision-router 不用关心"用户选的是哪种"，拿到的永远是能直接用的值。
   */
  decisionRoute() {
    // Jev 直接接收消息与任务文本，不经过模型会话的脱敏。仅暂停路由，保留用户配置。
    if (this.desktopSettings().privacyMasking) return { enabled: false };
    const d = this.decision();
    const isCustom = d.mode === 'custom';
    return {
      enabled: d.enabled,
      mode: isCustom ? 'custom' : 'typesafe',
      baseUrl: isCustom ? d.baseUrl : 'https://api.typesafe.ai',
      apiKey: d.apiKey,
      model: isCustom ? d.model : 'jev-latest',
      noulThreshold: d.noulThreshold,
      carefulMinConfidence: d.carefulMinConfidence,
      disabledPoints: d.disabledPoints,
    };
  }

  /** 改决策设置。apiKey 传空字符串表示"清掉"，不传表示"不动"。 */
  updateDecision(patch = {}) {
    const prev = this.decision();
    const next = normalizeDecision(patch, prev);
    // ★ 换模式 / 换目标地址必须清掉旧 key —— 和 `updateSite` 同一条安全规则。
    //
    //   否则把「决策路由」从 TypeSafe 切到某个第三方中转站、或者把 custom 的
    //   baseUrl 改成另一台服务器时，旧服务商的 key 会被原样发过去：
    //   用户只是改了地址，却把自己的密钥交给了陌生人。
    const modeOf = (d) => (d.mode === 'custom' ? 'custom' : 'typesafe');
    const targetOf = (d) => {
      const mode = modeOf(d);
      if (mode !== 'custom') return 'typesafe';
      const url = String(d.baseUrl ?? '').trim();
      return endpointTarget(url) ?? url; // 规范化不了就按 trim 后的字符串比
    };
    const targetChanged = modeOf(prev) !== modeOf(next) || targetOf(prev) !== targetOf(next);
    const newKeyProvided = patch.apiKey !== undefined && String(patch.apiKey ?? '').trim() !== '';
    const clearKey = targetChanged && !newKeyProvided;
    if (clearKey) next.apiKey = '';
    const stored = {
      ...next,
      apiKey: sealedDecisionKey({
        previous: this.state.decision?.apiKey,
        value: next.apiKey,
        // 清空也要显式"提供"一次，否则 sealedDecisionKey 会保留旧密文
        provided: patch.apiKey !== undefined || clearKey,
        key: this.secretsKey,
      }),
    };
    this.state.decision = stored;
    this.scheduleSave();
    this.bus.emit('event', { t: 'decision.updated', enabled: next.enabled });
    return next;
  }

  // ---------- 被拦下的命令（审计） ----------

  /** 记录一次被命令策略拒绝的执行；只保留最近 200 条 */
  addDenial({ roomId = null, botId = null, botName = '', command = '', rule = null, reason = '' } = {}) {
    if (!Array.isArray(this.state.denials)) this.state.denials = [];
    const denial = {
      id: newId('dn_'),
      at: now(),
      roomId,
      botId,
      botName,
      command: String(command ?? '').slice(0, 2000),
      rule: rule ? String(rule).slice(0, 200) : null,
      reason: String(reason ?? '').slice(0, 300),
    };
    this.state.denials.push(denial);
    if (this.state.denials.length > 200) {
      this.state.denials.splice(0, this.state.denials.length - 200);
    }
    this.scheduleSave();
    this.bus.emit('event', { t: 'policy.denied', denial });
    return denial;
  }

  /** 最近的拒绝记录（新的在前） */
  listDenials({ roomId = null, limit = 50 } = {}) {
    const list = Array.isArray(this.state.denials) ? this.state.denials : [];
    const picked = roomId ? list.filter((d) => d.roomId === roomId) : list;
    return picked.slice(-Math.max(1, Math.min(limit, 200))).reverse();
  }

  // ---------- 危险动作确认（P0-4） ----------

  /**
   * 新建一条待确认。
   *
   * 去重按 (动作, 目标摘要) —— 同一个目标反复请求不该堆出一串卡片。
   */
  requestConfirmation(confirmation) {
    if (!confirmation?.id) return null;
    if (!Array.isArray(this.state.confirmations)) this.state.confirmations = [];
    // ★ 过期的那条不算“重复”：它已经不可能被批准了（checkConfirmation 会判 expired）。
    //   不判过期的话，一张超时未点的卡片会把同一目标**永久卡死** ——
    //   新的卡片发不出来，旧的点不了，用户看到的是“点了没反应”。
    const nowMs = Date.now();
    const dup = this.state.confirmations.find(
      (c) => c.decision === null && c.action === confirmation.action
        && c.targetDigest === confirmation.targetDigest
        && nowMs < Number(c.expiresAt ?? 0),
    );
    if (dup) return dup;
    this.state.confirmations.push({ ...confirmation });
    // 只留 200 条：确认是短期事实，留太多没意义
    if (this.state.confirmations.length > 200) {
      this.state.confirmations.splice(0, this.state.confirmations.length - 200);
    }
    this.scheduleSave();
    this.bus.emit('event', { t: 'confirmation.created', confirmation });
    return confirmation;
  }

  getConfirmation(id) {
    return (this.state.confirmations ?? []).find((c) => c.id === id) ?? null;
  }

  /** 待确认列表（界面用）。过期的也返回，但标出来。 */
  pendingConfirmations({ roomId = null } = {}) {
    const now = Date.now();
    return (this.state.confirmations ?? [])
      .filter((c) => c.decision === null || (c.decision === 'approved' && !c.consumedAt))
      .filter((c) => !roomId || c.roomId === roomId)
      .map((c) => ({ ...c, expired: now >= Number(c.expiresAt ?? 0) }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * 真正还在等用户点的那批确认 id（**权威清单**，界面角标用它）。
   *
   * 和 `pendingConfirmations()` 的区别：
   *   · 已批准但还没被消费的**不算**（用户已经表过态了，不该再挂角标）；
   *   · 已过期、已拒绝的**不算**。
   *
   * ★ 为什么需要它：App 的角标只能扫本地已加载的消息，没打开过的房间
   *   （消息根本没拉下来）会被漏算；反过来，本地历史消息里那张早就处理掉的
   *   卡片又永远挂着「待确认」。一个服务端权威清单能同时解决这两头。
   *
   * @param {number} [now]
   * @returns {string[]}
   */
  pendingConfirmationIds(now = Date.now()) {
    return (this.state.confirmations ?? [])
      .filter((c) => c && c.decision === null && now < Number(c.expiresAt ?? 0))
      .map((c) => String(c.id));
  }

  /**
   * 把「这条确认已经决议」写回**所有**对应的确认卡片消息。
   *
   * ★ 为什么要扫全部房间、而不是只改原房间那张：
   *   权限申请（grant.request）会被**转呈**到主控私聊里再发一张副本
   *   （见 grant-request-tools）。只改原房间的话，主控私聊那张会永远停在
   *   「待确认」—— 用户点过一次，另一处还挂着，怎么点都点不掉。
   *
   * @param {string} confirmationId
   * @param {string} decision 'approved' | 'denied' | 'expired'
   * @returns {number} 实际更新的消息条数
   */
  syncConfirmationMessages(confirmationId, decision) {
    const id = String(confirmationId ?? '').trim();
    const next = String(decision ?? '').trim();
    if (!id || !next) return 0;
    let updated = 0;
    for (const roomId of this.messages.keys()) {
      const list = this.messages.get(roomId);
      if (!Array.isArray(list) || !list.length) continue;
      for (const msg of list) {
        if (msg?.kind !== 'confirmation') continue;
        if (String(msg.meta?.confirmationId ?? '') !== id) continue;
        if (msg.meta?.decision === next) continue;
        this.updateMessage(roomId, msg.id, {
          meta: { ...(msg.meta ?? {}), decision: next },
        });
        updated += 1;
      }
    }
    return updated;
  }

  /**
   * 对账：把历史里那些「还显示待确认、但其实早有结论」的卡片就地修好。
   *
   * 启动时（历史消息都加载完之后）跑一次，之后不需要反复跑 ——
   * 新决议走 `decideConfirmation() → syncConfirmationMessages()` 的实时路径。
   *
   * 两种僵尸：
   *   1. 有记录且已决议 → 补写 decision（批准/拒绝）；
   *   2. 找不到记录，或记录还在等但已过期 → 补写 `expired`。
   *      （确认记录只留最近 200 条，老卡片对应的记录早被裁掉了。）
   *
   * @param {number} [now]
   * @returns {number} 修好的消息条数
   */
  reconcileConfirmationMessages(now = Date.now()) {
    let fixed = 0;
    for (const roomId of this.messages.keys()) {
      const list = this.messages.get(roomId);
      if (!Array.isArray(list) || !list.length) continue;
      for (const msg of list) {
        if (msg?.kind !== 'confirmation') continue;
        if (msg.meta?.decision) continue;
        const id = String(msg.meta?.confirmationId ?? '');
        const record = id ? this.getConfirmation(id) : null;
        let decision = '';
        if (record && record.decision !== null) {
          decision = String(record.decision);
        } else if (!record || now >= Number(record.expiresAt ?? 0)) {
          decision = 'expired';
        }
        if (!decision) continue;
        this.updateMessage(roomId, msg.id, {
          meta: { ...(msg.meta ?? {}), decision },
        }, { silent: false });
        fixed += 1;
      }
    }
    return fixed;
  }

  /**
   * 做决定。
   *
   * ★ 通道校验放在**这里**，不放在 HTTP 层。
   *
   *   放在 HTTP 层时，任何绕过 HTTP 的路径（另一个工具、一条内部调用、
   *   以后加的子进程）都能把"本机桌面批准了 push"写进存储 ——
   *   而 confirm.js 的 checkConfirmation 会看见 approved 就放行。
   *   校验一次在一个地方，比在两个地方各写一遍更难漏。
   *
   * @param {string} id
   * @param {object} p
   * @param {boolean} p.approved
   * @param {string} p.channel  'local' 或 'device'
   * @param {object|null} p.device 决定来自哪台设备
   * @returns {object|null} 成功时返回（可能已决过）那条确认；
   *   通道不够时返回带 `rejected: true` 的副本，**且不落盘**。
   */
  decideConfirmation(id, { approved = false, channel = 'local', device = null } = {}) {
    const c = this.getConfirmation(id);
    if (!c) return null;
    if (c.decision !== null) return c; // 已决过，幂等

    // 批准时通道必须够格（规格 §9）。
    //
    // ★ 判据不再只看动作名：权限申请（`grant.request`）的严重程度取决于
    //   **它申请的是什么**，所以那条确认自己带 `minChannel`。
    //   另外用户显式开了「允许在本机批准」时，桌面也算数（记 weakened，落审计）。
    if (approved) {
      const verdict = channelSufficesFor({
        channel,
        action: c.action,
        minChannel: c.minChannel ?? null,
        allowLocal: this.desktopSettings().allowLocalApproval === true,
      });
      if (!verdict.ok) {
        return { ...c, rejected: true, rejectedReason: verdict.reason };
      }
      if (verdict.weakened) c.channelWeakened = true;
    }

    c.decision = approved ? 'approved' : 'denied';
    c.decidedAt = Date.now();
    c.channel = channel;
    c.decidedByDeviceId = device?.id ?? null;
    c.decidedByDeviceName = device?.name ?? '';
    this.scheduleSave();
    // ★ 从源头把结论写回**所有**对应卡片（原房间 + 转呈到主控私聊的副本），
    //   否则那张卡永远停在「待确认」—— 角落的角标会一直亮着，怎么点都点不掉。
    //   放在这里而不是 HTTP 路由里：所有确认类型（grant/request、git.*、
    //   二级强确认）与所有入口（HTTP、内部调用、以后的命令行）都会经过这里。
    this.syncConfirmationMessages(c.id, c.decision);
    this.bus.emit('event', { t: 'confirmation.decided', confirmation: c });
    return c;
  }

  /** 标记用掉（一次一用）。 */
  consumeConfirmation(id) {
    const c = this.getConfirmation(id);
    if (!c) return null;
    c.consumedAt = Date.now();
    this.scheduleSave();
    return c;
  }

  // ---------- 管理动作审计 ----------

  /**
   * 记一条"用户在界面上改了什么"。
   *
   * 规格 §5.5：动作可审计 —— 授权引用、发起者、动作摘要、结果。
   * 这里只记**做了什么**，不记请求体（里面可能有 key/token）。
   *
   * 和 `addDenial` 的区别：那个记的是"命令被规矩拦下"（bot 的动作），
   * 这个记的是"用户改了配置"（人的动作）。两件事的读者不同：
   * 拒记录给"为什么它没干成"，这条给"谁在什么时候改了什么"。
   */
  addAdminAction({
    action = '', level = '', label = '', method = '', path = '', roomId = null,
    deviceId = null, deviceName = '',
  } = {}) {
    if (!Array.isArray(this.state.adminAudit)) this.state.adminAudit = [];
    const entry = {
      id: newId('aa_'), at: now(),
      ...(roomId ? { roomId } : {}),
      action: String(action).slice(0, 60),
      level: String(level).slice(0, 20),
      label: String(label).slice(0, 120),
      method: String(method).slice(0, 10),
      path: String(path).slice(0, 200),
      deviceId,
      deviceName: String(deviceName ?? '').slice(0, 60),
    };
    const list = this.state.adminAudit;
    list.push(entry);
    if (list.length > MAX_ADMIN_AUDIT) list.splice(0, list.length - MAX_ADMIN_AUDIT);
    this.scheduleSave();
    this.bus.emit('event', { t: 'admin.action', entry });
    return entry;
  }

  /** 最近的管理动作（新的在前）。 */
  listAdminActions({ limit = 50 } = {}) {
    const list = Array.isArray(this.state.adminAudit) ? this.state.adminAudit : [];
    return list.slice(-Math.max(1, Math.min(Number(limit) || 50, MAX_ADMIN_AUDIT))).reverse();
  }

  // ---------- 房间 ----------

  listRooms({ summaries = false } = {}) {
    const summarize = summaries ? (room, preview) => this.roomSummary(room, preview) : null;
    return roomsByActivity(Object.values(this.state.rooms), this.mainBot()?.id, (room) => this.effectiveLastMessage(room), summarize);
  }

  getRoom(id) {
    return this.state.rooms[id] ?? null;
  }

  /** 拿到（或新建）与某个 bot 的 DM */
  /** 已经存在的私聊（不会新建） */
  findDm(botId) {
    return (
      Object.values(this.state.rooms).find(
        (r) => r.kind === 'dm' && r.botIds.length === 1 && r.botIds[0] === botId,
      ) ?? null
    );
  }

  /** 标记"这个私聊已经开场过了"，避免反复自我介绍 */
  markRoomGreeted(roomId) {
    const room = this.state.rooms[roomId];
    if (!room) return;
    room.greetedAt = now();
    this.scheduleSave();
  }

  ensureDm(botId) {
    const bot = this.getBot(botId);
    if (!bot) return null;
    const existing = Object.values(this.state.rooms).find(
      (r) => r.kind === 'dm' && r.botIds.length === 1 && r.botIds[0] === botId,
    );
    if (existing) return existing;
    const room = {
      id: newId('dm_'),
      kind: 'dm',
      name: bot.name,
      topic: '',
      botIds: [botId],
      leadBotId: botId,
      createdAt: now(),
      lastMessageAt: now(),
      // 已读位：新建会话从「现在」起算，不存在历史未读。
      // ★ 少 1ms 是刻意的：同毫秒创建 + 首条消息会让 appendMessage 的
      //   「同毫秒碰撞抬 +1」生效，把这条消息推到比别处更新的位置，
      //   跨房间的先后关系（例如进展回执的来源校验）就会被它颠倒。
      lastReadAt: now() - 1,
      cursors: {},
    };
    this.state.rooms[room.id] = room;
    this.messages.set(room.id, []);
    this.dirtyRooms.add(room.id);
    this.scheduleSave();
    this.bus.emit('event', { t: 'room.created', room: this.roomSummary(room) });
    return room;
  }

  createGroup({ name, topic = '', botIds = [], leadBotId = null, createdBy = null, chatMode = 'lead' }) {
    const main = this.mainBot();
    const members = [...new Set(botIds.filter((id) => this.state.bots[id]))];
    // 部门就是部门：只有没人时才把主控放进来兜底（主控是总经理，不是部门成员）
    if (main && members.length === 0) members.push(main.id);

    const leadCandidates = members.filter((id) => id !== main?.id);
    const lead =
      leadBotId && members.includes(leadBotId)
        ? leadBotId
        : (leadCandidates[0] ?? members[0] ?? null);

    const room = {
      id: newId('r_'),
      kind: 'group',
      name: String(name || '新部门').slice(0, 60),
      topic: String(topic || '').slice(0, 500),
      botIds: members,
      leadBotId: lead,
      // 群聊模式：'lead' = 负责人统筹（老行为）；'open' = 全员群聊（谁都能自然接一句）
      chatMode: normalizeGroupChatMode(chatMode),
      createdAt: now(),
      lastMessageAt: now(),
      // 同上：-1ms 保证首条消息天然「比已读位新」，不必靠抬时间戳
      lastReadAt: now() - 1,
      createdBy,
      cursors: {},
    };
    this.state.rooms[room.id] = room;
    this.messages.set(room.id, []);
    this.scheduleSave();
    this.bus.emit('event', { t: 'room.created', room: this.roomSummary(room) });
    return room;
  }

  updateRoom(id, patch = {}) {
    const room = this.state.rooms[id];
    if (!room) return null;
    if (patch.name !== undefined) room.name = String(patch.name).slice(0, 60);
    if (patch.topic !== undefined) room.topic = String(patch.topic).slice(0, 500);
    if (patch.leadBotId !== undefined && room.botIds.includes(patch.leadBotId)) room.leadBotId = patch.leadBotId;
    // 侧边栏的三个开关（右键菜单里改）。都是"看的人自己"的属性，不影响 bot 怎么干活。
    if (patch.pinned !== undefined) room.pinned = Boolean(patch.pinned);
    if (patch.hidden !== undefined) room.hidden = Boolean(patch.hidden);
    if (patch.unread !== undefined) {
      room.unread = Boolean(patch.unread);
      // 手动标已读 = 把游标推到最新，否则下一次算未读又会把它算出来
      if (room.unread === false) {
        const list = this.messages.get(id) ?? [];
        room.lastReadAt = Math.max(Number(room.lastReadAt) || 0, latestCreatedAt(list), now());
      }
    }
    // 群聊模式切换（只有群有意义；私聊没有"全员"这回事）
    if (patch.chatMode !== undefined && room.kind === 'group') {
      room.chatMode = normalizeGroupChatMode(patch.chatMode);
    }
    if (patch.botIds !== undefined) {
      room.botIds = [...new Set(patch.botIds.filter((b) => this.state.bots[b]))];
      if (!room.botIds.includes(room.leadBotId)) room.leadBotId = room.botIds[0] ?? null;
    }
    this.scheduleSave();
    this.bus.emit('event', { t: 'room.updated', room: this.roomSummary(room) });
    return room;
  }

  deleteRoom(id) {
    const room = this.state.rooms[id];
    if (!room) return null;
    // ★ 私聊也能删：侧边栏那一列 bot 私聊（恰恰是用户最想清掉的一堆）
    //   也要能清掉。
    //   注意删的是**这个会话**，不是那个 bot：下次点它 / @它，ensureDm 会重新开一个空的。
    delete this.state.rooms[id];
    this.messages.delete(id);
    // 同步删除磁盘文件，并从 dirty 集合移除，避免下次落盘重新写出空数组。
    this.dirtyRooms.delete(id);
    this.#removeFile(path.join(this.roomsDir, `${id}.json`));
    for (const key of Object.keys(this.state.sessions)) {
      if (key.startsWith(`${id}:`)) {
        this.#removeFile(this.state.sessions[key]);
        delete this.state.sessions[key];
      }
    }
    this.scheduleSave();
    this.bus.emit('event', { t: 'room.deleted', roomId: id });
    return { id };
  }

  // ---------- 会话文件 ----------

  /**
   * 造一帮人 + 开一个部门（原本写在主控的 create_department 工具里）。
   *
   * 抽进 store 是因为现在有两条路要用同一套逻辑：主控现凑班子、照模板开张。
   * 两边行为必须一致（重名复用、老大按名字匹配…），否则模板开出来的部门
   * 和手工建的总会差一点。
   */
  createDepartment({ name, topic = '', members = [], lead = null, createdBy = null }) {
    const created = [];
    for (const m of members.filter((x) => x?.name)) {
      const dup = this.listBots().find((b) => b.name === m.name);
      if (dup) {
        created.push(dup);
        continue;
      }
      created.push(
        this.createBot({
          name: m.name,
          persona: m.persona,
          emoji: m.emoji,
          tagline: m.tagline,
          model: m.model ?? null,
          thinking: m.thinking ?? undefined,
          skills: m.skills,
          // 建部门时也可以直接给成员挂 MCP（比如负责某个系统的助手要连对应服务）
          mcpServers: m.mcpServers,
          createdBy: createdBy ?? 'chief',
        }),
      );
    }
    // 老大按名字匹配；匹配不上就退回第一个（宁可开出来没老大，也别开不出来）
    const leadBot = lead ? created.find((b) => b.name === lead) : null;
    const room = this.createGroup({
      name,
      topic,
      botIds: created.map((b) => b.id),
      leadBotId: leadBot?.id ?? created[0]?.id,
      createdBy,
    });
    return { room, bots: created };
  }

  // ---------- 审批（危险动作第三档） ----------

  listApprovals({ roomId = null, status = null, limit = 50 } = {}) {
    const all = Array.isArray(this.state.approvals) ? this.state.approvals : [];
    return all
      .filter((a) => (!roomId || a.roomId === roomId) && (!status || a.status === status))
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.min(limit, 200)));
  }

  getApproval(id) {
    return (this.state.approvals ?? []).find((a) => a.id === id) ?? null;
  }

  /** 同一个 hash 已经有"已批准但还没用掉"的，就放行一次 */
  takeApproved(hash, { taskRunId = null, taskRevision = null } = {}) {
    // 受管审批只能消费本任务本版本的批准；legacy 只消费没有任务绑定的记录
    const managed = Boolean(taskRunId);
    const hit = (this.state.approvals ?? []).find(
      (a) => a.hash === hash && a.status === 'approved' && (managed
        ? a.taskRunId === taskRunId && (taskRevision == null || (a.taskRevision ?? null) === taskRevision)
        : !a.taskRunId),
    );
    if (!hit) return null;
    hit.status = 'consumed';
    hit.updatedAt = now();
    this.scheduleSave();
    return hit;
  }

  findPendingApproval({ roomId, botId, hash, taskRunId = null, taskRevision = null }) {
    // 受管审批按「任务 + 目标版本 + 动作哈希」去重；legacy 仍只按 room/bot/hash。
    // 两边互不借用：另一个任务或旧版本的批准不能当成本任务的授权。
    const managed = Boolean(taskRunId);
    return (
      (this.state.approvals ?? []).find(
        (a) =>
          a.roomId === roomId &&
          a.botId === botId &&
          a.hash === hash &&
          a.status === 'pending' &&
          (managed
            ? a.taskRunId === taskRunId && (a.taskRevision ?? null) === (taskRevision ?? null)
            : !a.taskRunId),
      ) ?? null
    );
  }

  createApproval({
    roomId,
    botId,
    botName = '',
    tool,
    summary = '',
    input = null,
    hash,
    capabilityRevision = null,
    taskRunId = null,
    taskRevision = null,
    attemptId = null,
  } = {}) {
    const dup = this.findPendingApproval({ roomId, botId, hash, taskRunId, taskRevision });
    if (dup) return dup;
    if (!Array.isArray(this.state.approvals)) this.state.approvals = [];
    const approval = {
      id: newId('ap_'),
      roomId,
      botId,
      botName,
      tool: String(tool ?? ''),
      ...(taskRunId ? { taskRunId: String(taskRunId), taskRevision: Number(taskRevision) || null, attemptId: String(attemptId ?? '') || null } : {}),
      summary: String(summary ?? '').slice(0, 500),
      input: input ?? null,
      hash,
      capabilityRevision,
      status: 'pending',
      createdAt: now(),
      updatedAt: now(),
    };
    this.state.approvals.push(approval);
    if (this.state.approvals.length > 200) {
      this.state.approvals.splice(0, this.state.approvals.length - 200);
    }
    this.scheduleSave();
    this.bus.emit('event', { t: 'approval.created', approval });
    return approval;
  }

  decideApproval(id, { approved = false } = {}) {
    const a = this.getApproval(id);
    if (!a || a.status !== 'pending') return null;
    a.status = approved ? 'approved' : 'denied';
    a.updatedAt = now();
    this.scheduleSave();
    this.bus.emit('event', { t: 'approval.decided', approval: a });
    return a;
  }

  /**
   * 开一个"临时放行窗口"：用户批准后，这个 bot 在这个会话里接下来的操作
   * 不再逐条弹卡片（默认 10 分钟）。避免它连着跑三条命令就要点三次。
   */
  grantApproval({ roomId, botId, minutes = 10, capabilityRevision = null } = {}) {
    if (!roomId || !botId) return null;
    const until = now() + Math.max(1, Math.min(120, Number(minutes) || 10)) * 60_000;
    const list = this.state.approvalGrants ?? [];
    const existing = list.find((g) => g.roomId === roomId && g.botId === botId && (g.capabilityRevision ?? null) === capabilityRevision);
    if (existing) {
      existing.until = Math.max(existing.until, until);
    } else {
      list.push({ roomId, botId, until, capabilityRevision });
    }
    this.state.approvalGrants = list;
    this.scheduleSave();
    return { roomId, botId, until, capabilityRevision };
  }

  hasApprovalGrant({ roomId, botId, capabilityRevision = null } = {}) {
    const at = now();
    const list = (this.state.approvalGrants ?? []).filter((g) => g.until > at);
    this.state.approvalGrants = list;
    return list.some((g) => g.roomId === roomId && g.botId === botId && (g.capabilityRevision ?? null) === capabilityRevision);
  }

  /** 清掉放行窗口：给了谁就只清谁，都不给就全清 */
  clearApprovalGrants({ roomId = null, botId = null } = {}) {
    this.state.approvalGrants = (this.state.approvalGrants ?? []).filter((g) => {
      const roomMatch = roomId ? g.roomId === roomId : true;
      const botMatch = botId ? g.botId === botId : true;
      return !(roomMatch && botMatch);
    });
    this.scheduleSave();
  }

  // ---------- 定时任务 ----------

  listAutomations({ roomId = null } = {}) {
    const all = Array.isArray(this.state.automations) ? this.state.automations : [];
    return roomId ? all.filter((a) => a.roomId === roomId) : all.slice();
  }

  getAutomation(id) {
    return (this.state.automations ?? []).find((a) => a.id === id) ?? null;
  }

  createAutomation({
    roomId = null,
    title = '',
    prompt = '',
    botId = null,
    everyMinutes = null,
    dailyAt = null,
    enabled = true,
    createdBy = null,
    nextRunAt = null,
  } = {}) {
    const clean = String(title ?? '').trim().slice(0, 120);
    const body = String(prompt ?? '').trim();
    if (!clean || !body) return null;
    if (!Array.isArray(this.state.automations)) this.state.automations = [];
    const automation = {
      id: newId('au_'),
      roomId,
      title: clean,
      prompt: body.slice(0, 4000),
      botId,
      everyMinutes: everyMinutes ? Math.max(5, Math.round(Number(everyMinutes))) : null,
      dailyAt: dailyAt ? String(dailyAt).slice(0, 5) : null,
      enabled: enabled !== false,
      createdBy,
      createdAt: now(),
      lastRunAt: 0,
      nextRunAt: nextRunAt ?? 0,
    };
    this.state.automations.push(automation);
    this.scheduleSave();
    this.bus.emit('event', { t: 'automation.updated', automation });
    return automation;
  }

  updateAutomation(id, patch = {}) {
    const a = this.getAutomation(id);
    if (!a) return null;
    if (patch.title !== undefined) {
      const clean = String(patch.title ?? '').trim().slice(0, 120);
      if (clean) a.title = clean;
    }
    if (patch.prompt !== undefined) {
      const body = String(patch.prompt ?? '').trim();
      if (body) a.prompt = body.slice(0, 4000);
    }
    if (patch.botId !== undefined) a.botId = patch.botId || null;
    if (patch.everyMinutes !== undefined) {
      a.everyMinutes = patch.everyMinutes
        ? Math.max(5, Math.round(Number(patch.everyMinutes)))
        : null;
      if (a.everyMinutes) a.dailyAt = null;
    }
    if (patch.dailyAt !== undefined) {
      a.dailyAt = patch.dailyAt ? String(patch.dailyAt).slice(0, 5) : null;
      if (a.dailyAt) a.everyMinutes = null;
    }
    if (patch.enabled !== undefined) a.enabled = Boolean(patch.enabled);
    if (patch.nextRunAt !== undefined) a.nextRunAt = Number(patch.nextRunAt) || 0;
    this.scheduleSave();
    this.bus.emit('event', { t: 'automation.updated', automation: a });
    return a;
  }

  markAutomationRan(id, nextRunAt) {
    const a = this.getAutomation(id);
    if (!a) return null;
    a.lastRunAt = now();
    a.nextRunAt = Number(nextRunAt) || 0;
    this.scheduleSave();
    return a;
  }

  deleteAutomation(id) {
    const list = this.state.automations ?? [];
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) return false;
    list.splice(idx, 1);
    this.scheduleSave();
    this.bus.emit('event', { t: 'automation.deleted', id });
    return true;
  }

  // ---------- 任务板 ----------

  /** 全部任务（新在前） */
  listTasks({ roomId = null, status = null, limit = 200 } = {}) {
    const all = Array.isArray(this.state.tasks) ? this.state.tasks : [];
    return all
      .filter((t) => (!roomId || t.roomId === roomId) && (!status || t.status === status))
      .slice()
      .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.updatedAt - a.updatedAt)
      .slice(0, Math.max(1, Math.min(limit, 500)));
  }

  getTask(id) {
    return (this.state.tasks ?? []).find((t) => t.id === id) ?? null;
  }

  createTask({
    roomId = null,
    title = '',
    detail = '',
    ownerBotId = null,
    createdBy = null,
    sourceMessageId = null,
    status = 'open',
    policyVersion = null,
  } = {}) {
    const clean = String(title ?? '').trim().slice(0, 200);
    if (!clean) return null;
    if (!Array.isArray(this.state.tasks)) this.state.tasks = [];
    const task = {
      id: newId('tk_'),
      roomId,
      title: clean,
      detail: String(detail ?? '').slice(0, 2000),
      status: ['open', 'doing', 'done'].includes(status) ? status : 'open',
      ownerBotId,
      ownerName: ownerBotId ? (this.getBot(ownerBotId)?.name ?? null) : null,
      createdBy,
      sourceMessageId,
      /**
       * 这条活**受理时**依据的规矩版本。
       *
       * 老数据没有这个字段（null）—— 那就不去猜它当初按什么规矩跑的，
       * 规矩变了也不通知它，免得对着一条老活编一句"你的规矩变了"。
       */
      policyVersion: policyVersion ? String(policyVersion) : null,
      createdAt: now(),
      updatedAt: now(),
      unreadAt: 0,
      pinnedAt: 0,
    };
    this.state.tasks.push(task);
    // 任务板只留最近 500 条（旧的自动淘汰，别让它无限长）
    if (this.state.tasks.length > 500) {
      const done = this.state.tasks.filter((t) => t.status === 'done');
      const keep = this.state.tasks.slice(-500);
      this.state.tasks = keep;
      if (done.length > 0) log(`任务板已到 500 条上限，淘汰了较早的 ${done.length} 条已完成任务`);
    }
    this.scheduleSave();
    this.bus.emit('event', { t: 'task.updated', task });
    return task;
  }

  updateTask(id, patch = {}) {
    const task = this.getTask(id);
    if (!task) return null;
    if (patch.title !== undefined) {
      const clean = String(patch.title ?? '').trim().slice(0, 200);
      if (clean) task.title = clean;
    }
    if (patch.detail !== undefined) task.detail = String(patch.detail ?? '').slice(0, 2000);
    if (patch.ownerBotId !== undefined) {
      task.ownerBotId = patch.ownerBotId || null;
      task.ownerName = task.ownerBotId ? (this.getBot(task.ownerBotId)?.name ?? null) : null;
    }
    if (patch.status !== undefined && ['open', 'doing', 'done'].includes(patch.status)) {
      task.status = patch.status;
      // 变成"完成"时记一条未读，等用户看过再清掉
      task.unreadAt = patch.status === 'done' ? now() : 0;
    }
    if (patch.pinned !== undefined) task.pinnedAt = patch.pinned ? now() : 0;
    if (patch.read) task.unreadAt = 0;
    task.updatedAt = now();
    this.scheduleSave();
    this.bus.emit('event', { t: 'task.updated', task });
    return task;
  }

  deleteTask(id) {
    const list = this.state.tasks ?? [];
    const idx = list.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    list.splice(idx, 1);
    this.scheduleSave();
    this.bus.emit('event', { t: 'task.deleted', taskId: id });
    return true;
  }

  /**
   * 部门里派活时登记一个任务（同一个执行者 + 同一句话，10 分钟内复用同一条）。
   * 返回任务 id，跑完用它收尾。
   */
  upsertDispatchTask({ roomId, ownerBotId, title, sourceMessageId = null }) {
    // 不是派活就不建任务：自我介绍、招呼、纯应答、短问句都跳过。
    //   原来把整段发言当标题存，任务板上全是「我是**跨境运营负责人**…」这种。
    if (!isTaskWorthy(title)) return null;
    const clean = normalizeTaskTitle(title, { maxChars: 48 });
    if (!clean || !ownerBotId) return null;
    // ★ 匹配范围：同房间 + 同负责人 + 未完成 + 标题完全相同。
    //
    //   原来还要求 10 分钟内有更新，于是"同一件事第二次派下来"会新开一条 ——
    //   旧的那条继续挂在待办里，看起来像重复劳动。
    //   去掉时间窗口后，同一条活会被复用；标题必须完全一致，
    //   不同标题绝不合并（那是两次不同的派活）。
    const existing = (this.state.tasks ?? []).find(
      (t) =>
        t.roomId === roomId &&
        t.ownerBotId === ownerBotId &&
        t.status !== 'done' &&
        t.title === clean,
    );
    if (existing) {
      // ★ 复用时要回到 doing。
      //
      //   旧条目可能停在 open（比如上次被中断后放回待办），
      //   直接改 updatedAt 不改状态的话，任务板上它仍然显示为「待办」，
      //   而实际上活已经又派下来了 —— 这就是"已完成/已派还在待办里"的来源之一。
      this.updateTask(existing.id, { status: 'doing' });
      return existing.id;
    }
    const task = this.createTask({
      roomId,
      title: clean,
      ownerBotId,
      createdBy: 'dispatch',
      sourceMessageId,
      status: 'doing',
      // ★ 受理时就钉住当时的规矩版本：规矩变了以后，靠它判断
      //   这条活是不是"按旧规矩在跑"，而不用去回溯当时的状态。
      policyVersion: this.policyVersion(),
    });
    return task?.id ?? null;
  }

  /**
   * 还在跑的活（已受理、未收尾）。规矩变更时按它挑要通知的对象。
   *
   * 只取 `doing` 和 `open`：`done` 的活已经结束了，通知它没有意义。
   */
  activeTasks() {
    const list = Array.isArray(this.state.tasks) ? this.state.tasks : [];
    return list.filter((t) => t?.status === 'doing' || t?.status === 'open');
  }

  /**
   * 给仍在跑的活下发一条"规矩变了"的系统提示。
   *
   * 刻意**不中断**正在做的事：规矩变更只说明"以后要这么办"，
   * 半路掐断会留下半成品。由此变成的通知只写进它所在房间，人能看到、
   * 下一轮由它自己决定怎么调整。返回实际通知了几条。
   */
  notifyPolicyChanged({ version = '', changed = [] } = {}) {
    const { notify } = planPolicyChangeNotices(this.activeTasks(), version);
    if (!notify.length) return 0;
    const fields = describePolicyChange(changed);
    let sent = 0;
    for (const task of notify) {
      if (!task.roomId) continue;
      // 把活的版本推进到当前：同一条活不因同一次变更被反复通知
      task.policyVersion = version;
      task.updatedAt = now();
      this.appendMessage({
        roomId: task.roomId,
        authorType: 'system',
        authorName: '规矩提示',
        text:
          `部门规矩已更新（${fields}）。` +
          `手上这条活（${task.title}）**不中断**：按新规矩把它做完，` +
          '如果新规矩不允许继续动手，说一句就停，不要硬做。',
        status: 'done',
        meta: { via: 'policy_changed', taskId: task.id, changed },
      });
      sent++;
    }
    this.scheduleSave();
    return sent;
  }

  /**
   * 给历史里的“对话片段任务”打上 legacyNote 标记（幂等、不删不篡改正文）。
   *
   * 早期把每次派活都记成任务，标题是模型原话（“我是…”“收到。”）。
   * 这里只加一个标记，界面默认折叠；跑多少次结果都一样。
   * @returns {number} 本次新标记的条数
   */
  markLegacyTaskNotes() {
    const list = Array.isArray(this.state.tasks) ? this.state.tasks : [];
    const ids = planLegacyNotes(list);
    if (!ids.length) return 0;
    this.state.tasks = withLegacyNotes(list, ids, { at: now() });
    this.scheduleSave();
    return ids.length;
  }

  /**
   * 重启后把上一进程遗留的 `doing` 任务放回待办。
   *
   * 进程被 kill / 崩溃时，正在跑的任务会永远停在"进行中" —— 服务端已经
   * 没有那些会话了，界面却一直显示在干。启动时一律收回待办，并留一句说明，
   * 让用户知道"这条不是还在跑，是上次被打断了"。
   */
  reconcileTasks({ note = '上次运行被中断，已放回待办' } = {}) {
    const list = Array.isArray(this.state.tasks) ? this.state.tasks : [];
    let n = 0;
    for (const task of list) {
      if (task?.status !== 'doing') continue;
      task.status = 'open';
      task.detail = [task.detail, note].filter(Boolean).join('\n').slice(0, 2000);
      task.updatedAt = now();
      n++;
      this.bus.emit('event', { t: 'task.updated', task });
    }
    if (n) this.scheduleSave();
    return n;
  }

  /** 一轮跑完后收尾：成功/失败都记下来，完成的置为 done 并标记未读 */
  /**
   * 作废一条任务（用户插话，这条活作废）。
   *
   * ★ 和 finishTask 的区别只在 unreadAt：
   *   finishTask 会写 unreadAt = now()，那是给"真的干完了、等用户看结果"用的。
   *   作废不是交付 —— 没有结果要用户确认。用 finishTask 的话每作废一条
   *   任务板上就多一个红点，用户会以为有一堆新完成的东西等着看。
   *
   * 也不引入"已作废"状态：状态仍记为 done，只是不提醒。
   */
  voidTask(id) {
    const task = this.getTask(id);
    if (!task) return null;
    task.detail = '用户插话，旧任务作废';
    task.status = 'done';
    task.unreadAt = 0;
    task.updatedAt = now();
    this.scheduleSave();
    this.bus.emit('event', { t: 'task.updated', task });
    return task;
  }

  finishTask(id, { ok = true, text = '' } = {}) {
    const task = this.getTask(id);
    if (!task) return null;
    task.detail = String(text ?? '').slice(0, 2000);
    task.status = ok ? 'done' : 'open';
    task.unreadAt = ok ? now() : 0;
    task.updatedAt = now();
    this.scheduleSave();
    this.bus.emit('event', { t: 'task.updated', task });
    return task;
  }

  // ---------- 部门模板 ----------

  /** 这台机器上存着的部门模板 */
  templates() {
    return Array.isArray(this.state.templates) ? this.state.templates : [];
  }

  /**
   * 从现成的部门存一份模板。
   *
   * 只存"班子"（人 + 人设 + 模型 + 技能）和谁当老大；
   * **不存**消息、不存会话 —— 模板要能反复用，带上历史就变成快照了。
   */
  saveTemplateFromRoom(roomId, { name = '' } = {}) {
    const room = this.getRoom(roomId);
    if (!room) return { error: '部门不存在' };
    const members = room.botIds
      .map((id) => this.getBot(id))
      .filter(Boolean)
      .map((b) => ({
        name: b.name,
        emoji: b.emoji ?? null,
        tagline: b.tagline ?? '',
        persona: b.persona ?? '',
        model: b.model ?? null,
        thinking: b.thinking ?? null,
        skills: Array.isArray(b.skills) ? b.skills : [],
      }));
    if (!members.length) return { error: '这个部门里没人' };
    return this.createTemplate({
      name: name || room.name,
      topic: room.topic ?? '',
      lead: this.getBot(room.leadBotId)?.name ?? members[0].name,
      members,
    });
  }

  createTemplate({ name, topic = '', lead = null, members = [] } = {}) {
    const clean = String(name || '').trim();
    if (!clean) return { error: '模板得有个名字' };
    const list = this.templates();
    // 同名就覆盖（想"拿这个部门更新一下模板"时不用先删）
    const kept = list.filter((t) => t.name !== clean);
    const tpl = {
      id: list.find((t) => t.name === clean)?.id ?? newId('tpl_'),
      name: clean.slice(0, 60),
      topic: String(topic || '').slice(0, 200),
      lead: lead && members.some((m) => m.name === lead) ? lead : (members[0]?.name ?? null),
      members: members.slice(0, 12).map((m) => ({
        name: String(m.name || '').slice(0, 40),
        emoji: m.emoji || null,
        tagline: String(m.tagline || '').slice(0, 60),
        persona: String(m.persona || '').slice(0, 4000),
        model: m.model || null,
        thinking: m.thinking || null,
        skills: Array.isArray(m.skills) ? m.skills.slice(0, 40) : [],
      })),
      createdAt: now(),
    };
    this.state.templates = [...kept, tpl];
    this.scheduleSave();
    this.bus.emit('event', { t: 'templates.updated', templates: this.state.templates });
    return { template: tpl };
  }

  deleteTemplate(id) {
    const list = this.templates();
    const next = list.filter((t) => t.id !== id);
    if (next.length === list.length) return { error: '没有这个模板' };
    this.state.templates = next;
    this.scheduleSave();
    this.bus.emit('event', { t: 'templates.updated', templates: next });
    return { ok: true };
  }

  // ---------- 用户自定义覆盖（规格 §13.1 第②层） ----------

  /** 读某个 bot 的覆盖记录（没有就返回 null）。 */
  botOverride(botId) {
    const list = Array.isArray(this.state.botOverrides) ? this.state.botOverrides : [];
    return list.find((o) => o.botId === botId) ?? null;
  }

  /**
   * 写某个 bot 的覆盖记录。
   *
   * ★ 校验在 `overrides.js`（纯逻辑），这里只负责持久化。
   *
   *   覆盖与 bot 记录**分开存**是关键：模板升级只改模板，不会碰这里；
   *   而"用户改过什么"这件事必须独立可见，否则出问题时说不清
   *   "这个 bot 的人设到底是谁定的"。
   *
   * @param {object} spec 交给 `normalizeOverride` 的原始输入
   * @returns {{ok:true, override:object}|{ok:false, code:string, text:string}}
   */
  setBotOverride(spec = {}) {
    const built = normalizeOverride(spec);
    if (!built.ok) return built;
    const bounds = checkOverrideBounds({ override: built.override });
    if (!bounds.ok) return bounds;
    const list = Array.isArray(this.state.botOverrides) ? this.state.botOverrides : [];
    const next = { ...built.override, updatedAt: now() };
    const at = list.findIndex((o) => o.botId === next.botId);
    if (at >= 0) list[at] = next;
    else list.push(next);
    this.state.botOverrides = list;
    this.scheduleSave();
    this.bus.emit('event', { t: 'bot.override.updated', botId: next.botId, override: next });
    return { ok: true, override: next };
  }

  /** 删掉某个 bot 的覆盖（回到模板原样）。 */
  clearBotOverride(botId) {
    const list = Array.isArray(this.state.botOverrides) ? this.state.botOverrides : [];
    const next = list.filter((o) => o.botId !== botId);
    if (next.length === list.length) return { ok: true, noop: true };
    this.state.botOverrides = next;
    this.scheduleSave();
    this.bus.emit('event', { t: 'bot.override.cleared', botId });
    return { ok: true, cleared: botId };
  }

  /**
   * 某个 bot 的**最终**人设相关字段 = 模板值 + 用户覆盖。
   *
   * 会话工厂调它来拿 persona / tagline / emoji / model / thinking / skills。
   * 覆盖只允许白名单字段（见 `overrides.js`），所以这里不可能被用来扩权。
   *
   * @returns {{values:object, sources:object, conflicts:Array}}
   */
  effectiveBotConfig(botId, { templateValues = {}, templateVersion = '' } = {}) {
    const override = this.botOverride(botId);
    return resolveOverride({ templateValues, override, templateVersion });
  }

  /** 照模板开一个部门（重名的人复用现成的，不重复造） */
  applyTemplate(id, { name = '' } = {}) {
    const tpl = this.templates().find((t) => t.id === id || t.name === id);
    if (!tpl) return { error: '没有这个模板' };
    const { room, bots } = this.createDepartment({
      name: String(name || tpl.name).trim().slice(0, 60),
      topic: tpl.topic,
      members: tpl.members,
      lead: tpl.lead,
      createdBy: 'template',
    });
    return { room, bots, template: tpl };
  }

  sessionFileFor(roomId, botId) {
    return this.state.sessions[`${roomId}:${botId}`] ?? null;
  }

  setSessionFile(roomId, botId, file) {
    this.state.sessions[`${roomId}:${botId}`] = file;
    this.scheduleSave();
  }

  clearSessionFile(roomId, botId) {
    delete this.state.sessions[`${roomId}:${botId}`];
    this.scheduleSave();
  }

  // ---------- 记忆摘要 ----------

  #memoryVersions = new Map();

  // 生成任务排队前取样。每次写入/清空都换代，包括空记录清空和同毫秒定稿。
  memoryVersionFor(roomId, botId) {
    const key = memoryKeyFor(this.state, roomId, botId);
    if (!this.#memoryVersions.has(key)) this.#memoryVersions.set(key, Symbol());
    return this.#memoryVersions.get(key);
  }

  memorySummaryFor(roomId, botId) {
    return this.state.memorySummaries?.[memoryKeyFor(this.state, roomId, botId)] ?? null;
  }

  clearMemorySummary(roomId, botId) {
    const key = memoryKeyFor(this.state, roomId, botId);
    this.#memoryVersions.delete(key);
    if (this.state.memorySummaries) delete this.state.memorySummaries[key];
    this.scheduleSave();
  }

  #clearMemorySummaries(matches) {
    for (const key of this.#memoryVersions.keys()) {
      if (matches(key)) this.#memoryVersions.delete(key);
    }
    for (const key of Object.keys(this.state.memorySummaries ?? {})) {
      if (matches(key)) delete this.state.memorySummaries[key];
    }
    this.scheduleSave();
  }

  clearMemorySummariesForRoom(roomId) {
    this.#clearMemorySummaries((key) => key.startsWith(`${roomId}:`));
  }

  clearMemorySummariesForBot(botId) {
    this.#clearMemorySummaries((key) => key.endsWith(`:${botId}`));
  }

  /** 长期保存前再脱敏一次。脱敏失败保留旧值和版本，允许任务重试。 */
  setMemorySummary(roomId, botId, record) {
    if (!this.state.memorySummaries) this.state.memorySummaries = {};
    let text;
    try {
      text = sanitizeMemoryText(String(record?.text ?? ''));
    } catch (err) {
      log('记忆摘要脱敏失败，保留旧值：', err?.message || err);
      return this.memorySummaryFor(roomId, botId);
    }
    const next = { ...record, text, at: record.at ?? now() };
    const key = memoryKeyFor(this.state, roomId, botId);
    this.state.memorySummaries[key] = next;
    this.#memoryVersions.delete(key);
    this.scheduleSave();
    return next;
  }

  // ---------- 消息 ----------

  listMessages(roomId, { limit = 100 } = {}) {
    const list = this.messages.get(roomId);
    if (!list || list.length === 0) return [];
    return list.length <= limit ? list.slice() : list.slice(-limit);
  }

  getMessage(roomId, messageId) {
    return (this.messages.get(roomId) ?? []).find((m) => m.id === messageId) ?? null;
  }

  /**
   * 追加一条消息。
   *
   * beforeStreaming：**插队**用 —— 插在"正在写的那条回复"之前。
   *   用户插话时，bot 手上那条回复还没写完；按普通追加放到最后的话，
   *   读起来就是"它先答了、我才插话"，因果是反的。
   */
  appendMessage(partial, { silent = false, beforeStreaming = false } = {}) {
    const roomId = partial.roomId;
    if (!this.messages.has(roomId)) this.messages.set(roomId, []);
    const msg = {
      id: partial.id || newId('m_'),
      roomId,
      authorType: partial.authorType || 'system',
      authorId: partial.authorId || null,
      authorName: partial.authorName || '',
      authorEmoji: partial.authorEmoji ?? null,
      text: partial.text ?? '',
      status: partial.status || 'done',
      // kind='ref' 的消息不画气泡，只渲染一个"已发给 XX"的小浮动条。
      kind: partial.kind || 'text',
      // 跨会话引用：bot 给别的 bot 发了私信时，在来源房间留一条指向
      // { botId, roomId } 的记录，用户点开能看到他们聊了什么。
      refs: partial.refs ?? [],
      attachments: partial.attachments ?? [],
      steps: partial.steps ?? [],
      usage: partial.usage ?? null,
      error: partial.error ?? null,
      meta: partial.meta ?? null,
      createdAt: partial.createdAt ?? now(),
      updatedAt: now(),
    };
    // ★ 表态是**顶层独立字段**：meta 会被多处整块覆写（续段、审批、汇总…），
    //   放进去迟早被冲掉。空对象不落，保持老消息体积紧凑。
    const reactions = normalizeReactionsMap(partial.reactions);
    if (Object.keys(reactions).length) msg.reactions = reactions;
    const list = this.messages.get(roomId);
    // 插队：落在"正在写的那条"之前；没有正在写的就按普通追加
    const at = beforeStreaming ? insertionPoint(list) : list.length;
    const insertBefore = list[at]?.id ?? null;
    list.splice(at, 0, msg);
    const excess = list.length - this.config.maxMessagesPerRoom;
    const evicted = excess > 0 ? list.splice(0, excess) : null;
    const evictedActivity = evicted?.some((m) => m && m.meta?.progress !== true);
    this.dirtyRooms.add(roomId);
    const room = this.state.rooms[roomId];
    let roomPreview;
    if (room) {
      // ★ 未读真源的写入侧：
      //   · 用户发言 = 他自己看过了 → 游标推进、手动未读清掉；
      //   · 老房间（无 lastReadAt）首次收到可计数 Bot 消息 → 游标锚在它前 1ms，
      //     历史 500 条绝不倒灌成未读。
      let createdAt = Number(msg.createdAt) || now();
      if (isCountableUnreadMessage(msg) && Number(room.lastReadAt) > 0 && createdAt <= Number(room.lastReadAt)) {
        // 同一毫秒内到达：把消息时间抬到已读位之后，保证严格大于（否则刚来的消息会被算成已读）
        createdAt = Number(room.lastReadAt) + 1;
        msg.createdAt = createdAt;
      }
      if (msg.authorType === 'user') {
        // 用户发言 = 他已经看到这一条之前的全部内容：游标推到列表里最新的 createdAt
        room.lastReadAt = Math.max(Number(room.lastReadAt) || 0, createdAt, latestCreatedAt(list));
        room.unread = false;
      } else if (isCountableUnreadMessage(msg) && !(Number(room.lastReadAt) > 0)) {
        room.lastReadAt = Math.max(0, createdAt - 1);
      }
      // 用同毫秒校正后的时间。插队或裁掉活动来源时，客户端局部页不足以还原顺序。
      if (msg.meta?.progress !== true || evictedActivity) {
        const previousAt = room.lastMessageAt;
        const preview = this.#syncRoomPreview(room);
        if (insertBefore || (evictedActivity && (!preview.lastMessage || preview.lastMessageAt < previousAt))) {
          roomPreview = preview;
        }
      }
    }
    this.scheduleSave();
    if (!silent) this.bus.emit('event', { t: 'msg.new', msg, insertBefore, ...(roomPreview && { roomPreview }) });
    return msg;
  }

  /**
   * 把一条消息挪到另一条后面（插话重排用）。
   *
   * 场景：用户在 bot 正在写回复时插话（steer）。
   *   · bot 那条回复是插话**之前**创建的，位置在用户消息上面；
   *   · 模型被打断后重新思考，新内容继续写进**同一条**消息。
   * 不挪的话，用户看到的是"答案排在问题前面"。
   *
   * @param {string} roomId
   * @param {string} msgId 要挪的消息
   * @param {string|null} afterMsgId 挪到哪条后面；null = 放到最后
   * @param {{touch?: boolean}} [opts] touch = 同时把 createdAt 挪到现在
   *   （内容正在重新生成，时间戳跟着走，否则界面上"排在后面的消息时间反而更早"）
   * @returns {object|null} 挪完的消息
   */
  moveMessageAfter(roomId, msgId, afterMsgId, { touch = false } = {}) {
    const list = this.messages.get(roomId);
    if (!list) return null;
    const from = list.findIndex((m) => m.id === msgId);
    if (from < 0) return null;
    const [msg] = list.splice(from, 1);
    let to = afterMsgId ? list.findIndex((m) => m.id === afterMsgId) : -1;
    to = to >= 0 ? to + 1 : list.length;
    list.splice(to, 0, msg);
    if (touch) msg.createdAt = now();
    msg.updatedAt = now();
    this.dirtyRooms.add(roomId);
    const room = this.getRoom(roomId);
    const previousAt = room?.lastMessageAt;
    const roomPreview = room && this.#syncRoomPreview(room);
    this.scheduleSave({ state: roomPreview?.lastMessageAt !== previousAt });
    this.bus.emit('event', { t: 'msg.moved', roomId, msgId, afterId: afterMsgId, msg, roomPreview });
    return msg;
  }

  updateMessage(roomId, messageId, patch, { silent = false } = {}) {
    const msg = this.getMessage(roomId, messageId);
    if (!msg) return null;
    const wasDone = msg.status === 'done';
    const oldCreatedAt = msg.createdAt;
    const wasProgress = msg.meta?.progress === true;
    Object.assign(msg, patch, { updatedAt: now() });
    // ★ 未读按「说完的时刻」算：占位气泡开跑时就建好了，createdAt 会早于用户中途
    //   看过一眼的已读位 —— 跑完的长任务就漏计了。每次转为 done 都重记一次。
    const room = this.state.rooms[roomId];
    const countable = room && isCountableUnreadMessage(msg);
    if (!wasDone && msg.status === 'done') {
      // 已读后同毫秒收尾也要计入，新完成时间越过游标；调用方给的历史时间原样保留。
      const readAt = countable ? Number(room.lastReadAt) || 0 : 0;
      msg.doneAt = patch.doneAt ?? Math.max(now(), readAt + 1);
    }
    if (countable && !(Number(room.lastReadAt) > 0)) {
      // 流式消息在这里才变成 done：老房间同样先锚定，避免历史倒灌
      room.lastReadAt = Math.max(0, (Number(msg.doneAt) || Number(msg.createdAt) || now()) - 1);
    }
    this.dirtyRooms.add(roomId);
    // 普通流式更新只写房间消息，只有活动时间或 progress 身份改变才重算投影。
    const changedActivity = oldCreatedAt !== msg.createdAt || wasProgress !== (msg.meta?.progress === true);
    const roomPreview = changedActivity && room && this.#syncRoomPreview(room);
    this.scheduleSave({ state: Boolean(roomPreview) });
    if (!silent) this.bus.emit('event', { t: 'msg.updated', msg, ...(roomPreview && { roomPreview }) });
    return msg;
  }

  /**
   * 把房间里最后一张还没答的“问你”卡片标成已答。
   *
   * 为什么要存在：那张卡片是 bot 停下来等用户回话的地方，一旦用户回了
   * （点了某个选项，或者自己打了一句），这件事就已经往下走了 ——
   * 卡片还挂着能被再点第二次，只会让人迷惑“我刚才点了吗”／误点拨乱进程。
   *
   * 不过磁盘里可能残留**多张**历史未答卡（老版本一次只标最新一张），
   * 只收口最新那张的话，重启后更早的卡会重新冒出来 —— 右栏永远挂着
   * 「待回复」。所以这里把所有未答卡一起标上同一个回答，
   * 返回**最新被更新的那张**（既有断言按“最近一次提问”的语义写）。
   *
   * @returns {object|null} 被更新的消息（最新一张）
   */
  answerPendingAsk(roomId, answer, { silent = false } = {}) {
    const list = this.messages.get(roomId);
    if (!Array.isArray(list)) return null;
    const answered = String(answer ?? '').slice(0, 500);
    const at = now();
    let newest = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const msg = list[i];
      if (msg?.kind !== 'ask') continue;
      // 已答过的跳过，继续往前找
      if (msg.meta?.answer != null) continue;
      const next = this.updateMessage(
        roomId,
        msg.id,
        { meta: { ...(msg.meta ?? {}), answer: answered, answeredAt: at } },
        { silent },
      );
      if (!newest) newest = next;
    }
    return newest;
  }

  /**
   * 把一条还在 `streaming` / `retrying` 的消息收尾成 error。
   *
   * 抽出来是因为有**两个来源**要收（内存态 + 磁盘上的孤儿房间文件），两边
   * 的文案必须一致 —— 用户在看同一个现象，两条路说出两种解释只会更乱。
   *
   * @returns {boolean} 有没有真的改到东西
   */
  #settleStaleMessage(msg, { reason }) {
    let touched = false;
    if (msg.status === 'streaming' || msg.status === 'retrying') {
      const wasRetrying = msg.status === 'retrying';
      msg.status = 'error';
      msg.error = wasRetrying ? `${reason}，重试中断（重新发起即可）` : reason;
      msg.meta = { ...(msg.meta ?? {}), retrying: false, retryPlaceholder: false };
      msg.updatedAt = now();
      touched = true;
    }
    // ★ 工具行也要收尾。
    //
    //   只把消息标成 done 是不够的：那条消息里的工具步骤会一直停在
    //   status='running' —— 客户端把它画成转圈的图标，于是群里永远显示
    //   "正在调用工具…"，圈一直转但什么也没发生（用户报的）。
    if (Array.isArray(msg.steps) && msg.steps.some((s) => s?.status === 'running')) {
      msg.steps = msg.steps.map((s) =>
        s?.status === 'running' ? { ...s, status: 'error', error: `${reason}，这一步中断` } : s,
      );
      msg.updatedAt = now();
      touched = true;
    }
    return touched;
  }

  /**
   * 启动时收掉上一进程留下的 `streaming` 消息。
   *
   * ★ 必须**同时扫磁盘**，不能只遍历 `this.messages`。
   *
   *   内存里的消息只从 `state.rooms` 装载，而房间被删之后对应的
   *   `rooms/<id>.json` 曾经不回收（老版本不 unlink，现在删房间会删，但历史上已经
   *   堆下的孤儿文件还在）。这些孤儿房间里的 `streaming` 消息**永远收不掉**：
   *   它不在 state 里 → 不进 `this.messages` → 这段代码够不着 → 客户端下次
   *   万一读到（诊断工具、手工恢复、把房间找回来）就是一条永转的气泡。
   *
   *   实测现场：`dm_5834660d1c3b7f4f`（自检（临时））和 `r_x` 各挂着一条，
   *   两个都不在 `state.rooms` 里。
   *
   * @returns {number} 收拾了多少条
   */
  reapStaleStreaming() {
    let n = 0;
    // ① 内存里那些（= state.rooms 里的房间）
    for (const [roomId, list] of this.messages) {
      for (const msg of list) {
        if (this.#settleStaleMessage(msg, { reason: '服务端重启，本轮中断' })) {
          this.dirtyRooms.add(roomId);
          n++;
        }
      }
    }
    // ② 磁盘上的孤儿房间文件（房间已不在 state 里，但文件还在）
    n += this.#reapOrphanRoomFiles();
    if (n) this.saveNow();
    return n;
  }

  /**
   * 扫 `rooms/` 目录，把**不在 state 里**的房间文件里的残留 streaming 收掉。
   *
   * 只改文件、不加载进 `this.messages`：这些房间已经不属于这个实例了，
   * 硬塞进内存会让它们重新出现在界面上（用户明明删过）。
   * 也不删文件 —— 删数据是不可逆的，收尾只是把"正在转圈"改成"已中断"。
   */
  #reapOrphanRoomFiles() {
    if (this.memory) return 0;
    let names = [];
    try {
      names = fs.readdirSync(this.roomsDir);
    } catch {
      return 0;
    }
    let n = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const roomId = name.slice(0, -'.json'.length);
      if (this.state.rooms[roomId]) continue; // 活房间走 ① 那条路
      const file = path.join(this.roomsDir, name);
      const list = readJson(file, null);
      if (!Array.isArray(list)) continue;
      let touched = false;
      for (const msg of list) {
        if (this.#settleStaleMessage(msg, { reason: '服务端重启（房间已删除），本轮中断' })) {
          touched = true;
          n++;
        }
      }
      if (!touched) continue;
      try {
        writeJsonAtomic(file, list);
      } catch (err) {
        log(`⚠️  收尾孤儿房间 ${roomId} 失败：`, err?.message || err);
      }
    }
    if (n) log(`收拾了 ${n} 条残留的 streaming 消息（在已删除房间的文件里）`);
    return n;
  }

  /**
   * 把房间标成已读（单调推进 lastReadAt，绝不让游标倒退）。
   *
   * ★ 服务端是未读数的单一真源：前端只上报「我读到哪了」，不自己算。
   *   广播 `room.read` 让电脑和手机跨端同步。
   *
   * @param {string} roomId
   * @param {{readAt?:number}} [opts]
   * @returns {{roomId:string, lastReadAt:number, unreadCount:number}|null}
   */
  markRoomRead(roomId, { readAt } = {}) {
    const room = this.state.rooms[roomId];
    if (!room) return null;
    const list = this.messages.get(roomId) ?? [];
    const latest = latestCreatedAt(list);
    // 手机时钟可能比服务器快：客户端传来的时间戳只允许往前推到「现在」，
    // 否则一个未来游标会把此后所有新消息都判成已读（永久漏计）。
    const requested = Number(readAt);
    const serverNow = now();
    const target = Number.isFinite(requested) && requested > 0
      ? Math.min(requested, serverNow)
      : serverNow;
    room.lastReadAt = Math.max(Number(room.lastReadAt) || 0, latest, target);
    room.unread = false;
    this.scheduleSave();
    const payload = { roomId, lastReadAt: room.lastReadAt, unreadCount: 0 };
    this.bus.emit('event', { t: 'room.read', ...payload });
    return payload;
  }

  effectiveLastMessage(room, options) {
    return roomActivity(room, this.messages.get(room.id) ?? [], options);
  }

  #syncRoomPreview(room, options) {
    const preview = this.effectiveLastMessage(room, options);
    room.lastMessageAt = preview.lastMessageAt;
    return preview;
  }

  roomSummary(room, preview = this.effectiveLastMessage(room)) {
    const list = this.messages.get(room.id) ?? [];
    const lead = this.state.bots[room.leadBotId];
    const { lastMessage, lastMessageAt } = preview;
    return {
      ...room,
      // 私聊没有群聊模式（返回 null，App 就不会当它可切换）
      chatMode: room.kind === 'group' ? normalizeGroupChatMode(room.chatMode) : null,
      leadName: lead?.name ?? null,
      leadEmoji: lead?.emoji ?? null,
      botNames: room.botIds.map((id) => this.state.bots[id]?.name).filter(Boolean),
      lastMessage,
      lastMessageAt,
      messageCount: list.length,
      // ★ 未读数由纯函数算，前端只读不算（跨端单一真源）
      lastReadAt: room.lastReadAt ?? null,
      unreadCount: computeRoomUnread(room, list),
    };
  }

  // ---------- 群消息游标（每个 bot 在群里看到哪了）----------

  seenCursor(roomId, botId) {
    return this.state.rooms[roomId]?.cursors?.[botId] ?? null;
  }

  setCursor(roomId, botId, messageId) {
    const room = this.state.rooms[roomId];
    if (!room || !messageId) return;
    if (!room.cursors) room.cursors = {};
    room.cursors[botId] = messageId;
    this.scheduleSave();
  }

  /**
   * 给一条消息加/撤一个表态（用户点、Bot 工具、群聊单表情回复共用）。
   *
   * ★ 纯逻辑在 reactions.js（applyReactionToggle），这里只负责找消息、落盘、
   *   记 DM 提示。`reactions` 是消息顶层字段，绝不写进 meta。
   *
   * @param {string} roomId
   * @param {string} msgId
   * @param {{emoji?:string, actorId?:string, mode?:'toggle'|'add'|'remove'}} change
   * @returns {{ok:boolean, error?:string, changed?:boolean, added?:boolean, msg?:object, reactions?:object}}
   */
  toggleReaction(roomId, msgId, { emoji, actorId, mode = 'toggle' } = {}) {
    const list = this.messages.get(roomId);
    if (!list) return { ok: false, error: 'ROOM_NOT_FOUND' };
    const msg = list.find((m) => m.id === msgId);
    if (!msg) return { ok: false, error: 'MESSAGE_NOT_FOUND' };
    const result = applyReactionToggle(msg.reactions, { emoji, actorId, mode });
    // 规范化后的表情：广播/回执都用它，别把用户输入的原样再传出去
    const cleanEmoji = Object.keys(
      normalizeReactionsMap({ [String(emoji ?? '').trim()]: [actorId] }),
    )[0] ?? null;
    if (!result.changed) {
      // 非法 emoji 和「本来就没有/已经有了」要能区分：前者报错，后者静默成功
      if (!cleanEmoji) return { ok: false, error: 'BAD_EMOJI' };
      return {
        ok: true, changed: false, added: false, emoji: cleanEmoji, msg,
        reactions: msg.reactions ?? {},
      };
    }
    if (Object.keys(result.reactions).length) msg.reactions = result.reactions;
    else delete msg.reactions;
    msg.updatedAt = now();
    this.dirtyRooms.add(roomId);
    this.scheduleSave();
    // DM：用户对 Bot 的回复点了 add → 下一轮提示里自然带一句（一次即清）；
    //     点了又取消 → 把待提示也撤回，别让 Bot 以为用户还点着赞。
    const room = this.state.rooms[roomId];
    if (
      room?.kind === 'dm' &&
      isUserActor(actorId) &&
      msg.authorType === 'bot' &&
      msg.authorId
    ) {
      const key = `${roomId}:${msg.authorId}`;
      const notes = this.reactionNotes.get(key) ?? [];
      if (result.added) {
        if (cleanEmoji && !notes.includes(cleanEmoji)) notes.push(cleanEmoji);
        if (notes.length) this.reactionNotes.set(key, notes.slice(-3));
      } else if (cleanEmoji) {
        const next = notes.filter((item) => item !== cleanEmoji);
        if (next.length) this.reactionNotes.set(key, next);
        else this.reactionNotes.delete(key);
      }
    }
    return {
      ok: true,
      changed: true,
      added: result.added,
      emoji: cleanEmoji,
      msg,
      reactions: msg.reactions ?? {},
    };
  }

  /** 取走（并清空）用户对某个 bot 的待提示表态；没有返回空数组。 */
  takeReactionNotes(roomId, botId) {
    const key = `${roomId}:${botId}`;
    const notes = this.reactionNotes.get(key);
    if (!notes?.length) return [];
    this.reactionNotes.delete(key);
    return [...notes];
  }

  /** 删除一条消息（用于 [PASS] 这种占位） */
  deleteMessage(roomId, messageId) {
    const list = this.messages.get(roomId);
    if (!list) return false;
    const idx = list.findIndex((m) => m.id === messageId);
    if (idx < 0) return false;
    list.splice(idx, 1);
    // 指向这条消息的游标退回上一条。不退的话游标就悬空了：transcriptFor 找不到它，
    // 会从头读，把最多 30 条已经看过的旧消息当成新任务再喂给 bot。
    const cursors = this.state.rooms[roomId]?.cursors;
    if (cursors) {
      const prevId = idx > 0 ? list[idx - 1].id : null;
      for (const [botId, cur] of Object.entries(cursors)) {
        if (cur !== messageId) continue;
        if (prevId) cursors[botId] = prevId;
        else delete cursors[botId];
      }
    }
    const room = this.state.rooms[roomId];
    const roomPreview = room && this.#syncRoomPreview(room, { afterDelete: true });
    this.dirtyRooms.add(roomId);
    this.scheduleSave();
    this.bus.emit('event', { t: 'msg.deleted', roomId, msgId: messageId, roomPreview });
    return true;
  }

  /**
   * 扫描并原地打码房间最近若干条消息中的明文 API Key / Token。
   * 通过 updateMessage 触发 msg.updated，使桌面/手机客户端气泡同步变成掩码。
   */
  redactRoomSecrets(roomId, extraSecrets = [], { limit = 20, minExtraLength = 8 } = {}) {
    const list = this.messages.get(roomId);
    if (!Array.isArray(list) || !list.length) return 0;
    const cap = Math.max(1, Math.min(Number(limit) || 20, 200));
    const slice = list.slice(-cap);
    let updated = 0;
    for (const msg of slice) {
      if (!msg || typeof msg.text !== 'string' || !msg.text) continue;
      // ★ 阈值透传：站点口令这种用户明确写进聊天的值，6 位也要打码（#13）
      const nextText = redactChatSecrets(msg.text, extraSecrets, { minExtraLength });
      if (nextText === msg.text) continue;
      this.updateMessage(roomId, msg.id, {
        text: nextText,
        meta: { ...(msg.meta ?? {}), secretRedacted: true },
      });
      updated += 1;
    }
    return updated;
  }

  stats() {
    let total = 0;
    for (const list of this.messages.values()) total += list.length;
    return {
      rooms: Object.keys(this.state.rooms).length,
      bots: Object.keys(this.state.bots).length,
      devices: Object.keys(this.state.devices).length,
      messages: total,
    };
  }
}

export function createStore(opts = {}) {
  return new Store(opts);
}

let _defaultStore = null;
function getDefaultStore() {
  return (_defaultStore ??= new Store());
}

export function hasDefaultStore() {
  return _defaultStore !== null;
}

/** 默认单例延迟到首次属性访问才初始化，纯 SDK 导入零磁盘副作用。 */
export const store = new Proxy({}, {
  get(_target, prop) {
    const instance = getDefaultStore();
    const val = Reflect.get(instance, prop, instance);
    return typeof val === 'function' ? val.bind(instance) : val;
  },
  set(_target, prop, value) {
    const instance = getDefaultStore();
    return Reflect.set(instance, prop, value, instance);
  },
  has(_target, prop) {
    return Reflect.has(getDefaultStore(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(getDefaultStore());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(getDefaultStore(), prop);
  },
  getPrototypeOf() {
    return Store.prototype;
  },
});
