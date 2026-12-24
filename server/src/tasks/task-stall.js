/**
 * 停滞记账：一件事是在推进，还是在原地打转。
 *
 * 两本账，各管一种打转法：
 *   · `stall`      每段执行记一次：没干活，或者一直在干活但目标没推进；
 *   · `rejections` 每次验收没过记一次：交上来的东西总卡在同样几条上。
 *
 * 只认两种推进：缺的条数变少，或者出现了没见过的局面。回到见过的局面不算。
 */
import { progressSignature, segmentTextKey } from './task-next-action.js';

/** 记住多少个见过的局面。 */
const MAX_SEEN = 24;
/** 同样的缺项出现几次就停：交一次、返工两次（和独立复核的返工上限一致）。 */
const MAX_SAME_REJECTIONS = 3;
/** 每次缺的都不一样，但一条也没减少：最多交这么多次。 */
const MAX_REJECTIONS = 12;

const remember = (seen, key) => [...seen.filter((one) => one !== key), key].slice(-MAX_SEEN);

/**
 * 停滞计数（两档）。
 *
 *   · `milestoneRounds`：局面没有推进 +1，推进了清零 —— 「目标有没有推进」；
 *   · `rounds`：没有推进**且这一段没干活**才 +1 —— 「是不是真卡住了」。
 *
 * 不传 didWork（验收、失败善后等非执行路径）时两档一起累计。
 * `textKey`（这一段正文指纹）只有执行路径传；不传就沿用上一段的，供下一段判「字面复读」。
 *
 * @param {object} taskRun
 * @param {{didWork?:boolean, textKey?:string}} [opts]
 */
export function bumpStall(taskRun, { didWork = false, textKey } = {}) {
  const sig = progressSignature(taskRun);
  const prev = taskRun?.stall ?? { rounds: 0, lastSignature: null, milestoneRounds: 0 };
  const lastTextKey = textKey === undefined ? prev.lastTextKey : textKey;
  const keep = lastTextKey ? { lastTextKey } : {};
  const key = segmentTextKey(sig);
  // 旧记录没有 seen：只认得上一次的局面
  const seen = Array.isArray(prev.seen) ? prev.seen : [prev.lastSignature].filter(Boolean).map(segmentTextKey);
  const next = { lastSignature: sig, seen: remember(seen, key), ...keep };
  if (!seen.includes(key)) return { rounds: 0, milestoneRounds: 0, ...next };
  // 旧记录没有 milestoneRounds：按 rounds 起算，别让升级后的第一轮把计数清零
  const milestoneRounds = Number(prev.milestoneRounds ?? prev.rounds ?? 0) + 1;
  return { rounds: didWork ? 0 : Number(prev.rounds ?? 0) + 1, milestoneRounds, ...next };
}

/**
 * 两档停滞判定（只读，不累加）：该不该停下来让用户看一眼。
 *
 *   · 第一档 rounds：连续几轮既没推进目标、也没改动任何东西 → 真卡住了；
 *   · 第二档 milestoneRounds：连续几段一直在干活、目标却没推进 → 可能在原地打转。
 *
 * @returns {{code:string, why:string}|null}
 */
export function stallVerdict(run, { maxStallRounds, maxMilestoneRounds }) {
  const stall = run?.stall ?? {};
  const rounds = Number(stall.rounds ?? 0);
  const milestoneRounds = Number(stall.milestoneRounds ?? 0);
  const stallCap = Math.max(1, Number(maxStallRounds) || 2);
  const milestoneCap = Math.max(stallCap, Number(maxMilestoneRounds) || 12);
  if (rounds >= stallCap) {
    return {
      code: 'yield_stall',
      why: '连续 ' + rounds + ' 轮既没推进目标、也没改动任何东西，像是卡住了，需要你看一下',
    };
  }
  if (milestoneRounds >= milestoneCap) {
    return {
      code: 'milestone_stall',
      why: '已经连续 ' + milestoneRounds + ' 段在干活，但目标一直没推进（缺项没减少、没有新交付、没有申请完成），'
        + '可能在原地打转，需要你看一下',
    };
  }
  return null;
}

/**
 * 这一段执行有没有真实干活。
 *
 * 只认运行层观察到的事实，不认模型自己说的：
 *   · 工作区里有文件被新增/修改（执行器的 change-watch 结果 `work.files`）；
 *   · 这一段登记了产物（附件 / 交付物）。
 *
 * @param {object|null} raw 执行器原始返回
 * @returns {boolean}
 */
export function workDoneBy(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (Number(raw.work?.files ?? 0) > 0) return true;
  // ★ 只读实测（浏览器/接口核验）不改文件，但工具调用数是运行层的真实事件计数。
  //   只认 files 会把「查了一小时接口、一份文件没改」误判成 no_progress 直接阻塞；
  //   无界空转仍由双档停滞里的 maxMilestoneRounds 兜底。
  if (Number(raw.work?.tools ?? 0) > 0) return true;
  const listed = Array.isArray(raw.attemptEvent?.attempt?.artifacts)
    ? raw.attemptEvent.attempt.artifacts
    : (Array.isArray(raw.artifacts) ? raw.artifacts : []);
  return listed.some((a) => (typeof a === 'string' ? a.trim() : a));
}

/**
 * 验收没过的每一条原因。查不了的、等人判断的也要列出来：
 * 少写一条，执行者下一轮就只知道「没过」，不知道差在哪。
 *
 * @param {object|null} verification
 * @returns {string[]}
 */
export function outstandingOf(verification) {
  const line = (one) => (typeof one === 'string' ? one : [one?.description, one?.detail].filter(Boolean).join('：'));
  return [verification?.unmet, verification?.blocked, verification?.needsReview]
    .flatMap((list) => (list ?? []).map(line)).map((one) => String(one).trim()).filter(Boolean);
}

/**
 * 记一次验收没过。换了目标版本、或者缺的条数比以往都少，才重新算起；
 * 条数是有限的，所以无论执行者怎么说，返工次数都有上限。
 *
 * @param {object|null} prev 上一次的账
 * @param {{revision:number, items:string[]}} p
 */
export function countRejection(prev, { revision, items }) {
  const fresh = !prev || prev.revision !== revision || items.length < prev.best;
  const base = fresh ? { total: 0, counts: {} } : prev;
  const key = segmentTextKey([...items].sort().join('\n')) || 'none';
  const counts = Object.fromEntries([...Object.entries(base.counts ?? {}).filter(([one]) => one !== key),
    [key, Number(base.counts?.[key] ?? 0) + 1]].slice(-MAX_SEEN));
  return { revision, best: items.length, total: Number(base.total ?? 0) + 1, same: counts[key], counts };
}

/** 该不该停止返工；要停就给出能直接写给用户看的原因。 */
export function rejectionVerdict(rejections, items) {
  const same = Number(rejections?.same ?? 0) >= MAX_SAME_REJECTIONS;
  if (!same && Number(rejections?.total ?? 0) < MAX_REJECTIONS) return null;
  const missing = items.slice(0, 3).map((one) => one.slice(0, 80)).join('；') || '验收没有给出原因';
  return `交了 ${rejections.total} 次都没通过验收，${same ? '一直卡在同样的地方' : '缺的一直没变少'}：${missing}。继续重做也不会好，需要你看一下`;
}
