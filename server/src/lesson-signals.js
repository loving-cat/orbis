/**
 * RSI 确定性信号闸门、TaskRun 客观评估与陈旧候选过期判定（纯函数，无 IO / 无状态）。
 *
 * 为什么需要它：
 *   · 不是每一轮群聊都需要烧一次复盘/评估模型调用 —— 闲聊、确认、查进度这类低信号回合
 *     直接跳过（`no-signal` / `low-signal`），把 token 留给真有纠偏、教导或任务波动的回合；
 *   · 有明确 `TaskRun` 结果时优先做客观记账（`source: 'objective'`），避免模型凭印象打分；
 *   · 候选经验超过 14 天无人处理自动归档，防止审阅队列无限堆积（仍可在「全部」里找回）。
 */

/** 候选经验自动归档期限：14 天 */
export const CANDIDATE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** 小于该值视为测试构造的合成时间戳，不参与真实时间过期淘汰 */
export const MIN_REAL_EPOCH_MS = 1_000_000_000_000;

/** 用户明确教导 / 立规矩的信号 */
export const EXPLICIT_TEACH_RE =
  /(?:以后|下次|记住|别再|不要再|切记|务必|一律|统一|必须|改成|应该|从今往后|以后都|以后别|以后不要|\bremember\b|\balways\b|\bnever\b|\bfrom now on\b|\bnext time\b)/i;

/** 用户纠偏 / 报错 / 要求返工的信号 */
export const USER_CORRECTION_RE =
  /(?:不对|错了|弄错了|搞错了|漏了|忘了|不是这样|重写|重做|改一下|没按|没遵循|别这样|不要这样|退回|打回|失败|报错|\bwrong\b|\bfailed\b|\bretry\b|\binstead\b|\bfix that\b|\bdon't do\b)/i;

/** 评估阶段额外认可的正向反馈信号（只在评估注入经验时用） */
const POSITIVE_FEEDBACK_RE =
  /(?:挺好|不错|管用|有效|就按这个|没问题|通过了|搞定|谢谢|\bworks\b|\bgood\b|\bperfect\b|\bgreat\b|\bnice\b|\bthanks\b)/i;

const RECENT_FALLBACK_WINDOW_MS = 60 * 60 * 1000;

function taskInWindow(run, sinceAt = 0, now = 0) {
  const updated = Number(run?.updatedAt) || 0;
  if (sinceAt > 0) return updated === 0 ? false : updated >= sinceAt - 5000;
  if (updated === 0) return true;
  if (now >= MIN_REAL_EPOCH_MS && updated >= MIN_REAL_EPOCH_MS) {
    return now - updated <= RECENT_FALLBACK_WINDOW_MS;
  }
  return true;
}

function hasFailedAttempt(run, sinceAt = 0) {
  const attempts = Array.isArray(run?.attempts) ? run.attempts : [];
  const cutoff = sinceAt > 0 ? sinceAt - 5000 : 0;
  return attempts.some((a) => {
    const stamp = Number(a?.settledAt || a?.startedAt) || 0;
    if (cutoff > 0 && stamp > 0 && stamp < cutoff) return false;
    const stop = a?.result?.stop;
    return a?.result?.ok === false || stop === 'failed' || stop === 'blocked' || a?.state === 'abandoned';
  });
}

function hasStepError(round = []) {
  return (Array.isArray(round) ? round : []).some((m) =>
    m?.meta?.toolError === true ||
    (Array.isArray(m?.steps) && m.steps.some((s) => s?.isError === true || s?.ok === false || Boolean(s?.error))),
  );
}

/**
 * 判断本轮群聊是否值得发起复盘模型调用。
 *
 * @param {object} [opts]
 * @param {Array} [opts.round] 本轮已完成消息
 * @param {Array} [opts.taskRuns] 同房间任务列表
 * @param {number} [opts.sinceAt] 本轮起始时间戳（可选）
 * @param {number} [opts.now] 当前时间（注入时钟）
 * @returns {{ shouldReflect: boolean, reasons: string[] }}
 */
export function assessReflectSignal({ round = [], taskRuns = [], sinceAt = 0, now = Date.now() } = {}) {
  const reasons = [];
  const msgs = Array.isArray(round) ? round : [];
  const userTexts = msgs
    .filter((m) => m?.authorType === 'user')
    .map((m) => String(m?.text ?? '').trim())
    .filter(Boolean);

  if (userTexts.some((t) => EXPLICIT_TEACH_RE.test(t))) reasons.push('explicit-teach');
  if (userTexts.some((t) => USER_CORRECTION_RE.test(t))) reasons.push('user-correction');
  if (hasStepError(msgs)) reasons.push('tool-error');

  const tasks = (Array.isArray(taskRuns) ? taskRuns : []).filter((t) => taskInWindow(t, sinceAt, now));
  let hasTaskFailure = false;
  let hasTaskRework = false;
  for (const run of tasks) {
    if (run?.state === 'blocked' || run?.state === 'cancelled' || run?.state === 'paused_budget') {
      hasTaskFailure = true;
    } else if (
      (Number(run?.revision) || 1) > 1 ||
      (Array.isArray(run?.attempts) && run.attempts.length > 1) ||
      hasFailedAttempt(run, sinceAt)
    ) {
      hasTaskRework = true;
    }
  }
  if (hasTaskFailure) reasons.push('task-failure');
  if (hasTaskRework) reasons.push('task-rework');

  return { shouldReflect: reasons.length > 0, reasons };
}

/**
 * 从已结算或阻塞的 `TaskRun` 推导客观评估结论（不调模型）。
 *
 * 保守边界：
 *   · 用户主动取消（`cancelled`）不算经验导致失败，跳过；
 *   · `completed` 但期间有过失败/中断尝试时也不直接记 `helped`，留给后续评估判断。
 *
 * @returns {Array<{id: string, verdict: 'helped'|'hurt', source: 'objective', taskId: string, why: string, modelFamily: string}>}
 */
export function deriveObjectiveOutcomes({
  lessons = [],
  taskRuns = [],
  sinceAt = 0,
  modelFamily = '',
  now = Date.now(),
} = {}) {
  const targets = Array.isArray(lessons) ? lessons.filter((l) => l?.id) : [];
  if (!targets.length) return [];

  const decisive = (Array.isArray(taskRuns) ? taskRuns : [])
    .filter((t) => t?.id && taskInWindow(t, sinceAt, now))
    .filter((t) => t.state === 'completed' || t.state === 'blocked' || t.state === 'paused_budget')
    .sort((a, b) => {
      const diff = (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
      if (diff !== 0) return diff;
      const aBad = a.state === 'blocked' || a.state === 'paused_budget' ? 1 : 0;
      const bBad = b.state === 'blocked' || b.state === 'paused_budget' ? 1 : 0;
      return bBad - aBad;
    });

  for (const run of decisive) {
    if (run.state === 'blocked' || run.state === 'paused_budget') {
      const why = run.state === 'paused_budget' ? '任务预算用尽暂停' : '任务进入阻塞状态';
      return targets.map((l) => ({
        id: l.id,
        verdict: 'hurt',
        source: 'objective',
        taskId: run.id,
        why,
        modelFamily,
      }));
    }
    if (run.state === 'completed' && !hasFailedAttempt(run, sinceAt) && !run?.flags?.blockedAt) {
      return targets.map((l) => ({
        id: l.id,
        verdict: 'helped',
        source: 'objective',
        taskId: run.id,
        why: '任务验收通过',
        modelFamily,
      }));
    }
  }
  return [];
}

/**
 * 没有客观 `TaskRun` 结果时，判断是否值得发起 LLM 评估调用。
 */
export function shouldRunOutcomeModel({ round = [], taskRuns = [], sinceAt = 0, now = Date.now() } = {}) {
  const msgs = Array.isArray(round) ? round : [];
  const userTexts = msgs
    .filter((m) => m?.authorType === 'user')
    .map((m) => String(m?.text ?? '').trim())
    .filter(Boolean);

  if (
    userTexts.some(
      (t) => USER_CORRECTION_RE.test(t) || EXPLICIT_TEACH_RE.test(t) || POSITIVE_FEEDBACK_RE.test(t),
    )
  ) {
    return true;
  }
  if (hasStepError(msgs)) return true;

  const tasks = (Array.isArray(taskRuns) ? taskRuns : []).filter((t) => taskInWindow(t, sinceAt, now));
  return tasks.some(
    (t) =>
      t?.state === 'blocked' ||
      t?.state === 'verifying' ||
      t?.state === 'paused_budget' ||
      t?.state === 'completed' ||
      (Number(t?.revision) || 1) > 1,
  );
}

/**
 * 返回超过 TTL 未处理的候选经验 id 列表。
 * 忽略测试构造的合成时间戳（`< MIN_REAL_EPOCH_MS`），以免误删单测数据。
 */
export function staleCandidateIds(lessons = [], { now = Date.now(), ttlMs = CANDIDATE_TTL_MS } = {}) {
  if (!Number.isFinite(now) || now < MIN_REAL_EPOCH_MS) return [];
  const list = Array.isArray(lessons) ? lessons : [];
  const out = [];
  for (const item of list) {
    if (!item?.id || item.status !== 'candidate') continue;
    const stamp = Number(item.updatedAt) || Number(item.createdAt) || 0;
    if (!Number.isFinite(stamp) || stamp < MIN_REAL_EPOCH_MS) continue;
    if (now - stamp >= ttlMs) out.push(item.id);
  }
  return out;
}
