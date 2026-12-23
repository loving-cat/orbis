/**
 * 长任务的分段与续跑（单轮执行的「时间片」机制）。
 *
 * 从 turn-executor 拆出来的三件事，执行器只负责接线：
 *
 *   1. 软截止 `softDeadlineTimeout`：单段到点先请模型收尾、写进度（steer），
 *      宽限期内自己收住就是「这一段让出」；宽限期满工具还在出结果就再等，
 *      总时长到硬上限、或者已经安静太久，才真的中断。
 *      以前到点即 abort、记成「失败」只重试一次 —— 正在干活的轮次被拦腰截断。
 *
 *   2. 续跑守卫 `runContinuationGuard`：回合收尾时判一次是不是「半路停下来问」，
 *      是就在同一会话里追加「继续执行」（判定是纯函数，见 turn-continuation.js）。
 *
 *   3. 非受管私聊自动续段 `scheduleDmContinuation`：上一段到点让出、还没做完，
 *      就接着跑下一段（受管任务由推进器续跑，群聊由编排器重新排队）。
 */
import { queueTurnInput } from './turn-input-queue.js';
import { log } from '../util.js';
import { continuationPrompt, nudgePrompt, shouldNudge, wrapUpPrompt } from '../turn-continuation.js';
import { parseMentions } from '../mentions.js';
import { isLeadOfRoom } from '../role-tools.js';

/** 步数到上限、发出收尾通知后，再宽限几轮回复才硬收住 */
export const STEP_CAP_GRACE = 3;

/**
 * 这次工具调用是不是「停下来等用户点卡片」：续跑守卫不能催。
 *
 * 询问卡片默认不阻塞（先按默认选项接着做），只有 blocking=true 才是真的在等；
 * 站点接入确认永远要等用户点头。
 */
export function isBlockingAsk(toolName, args = null) {
  if (toolName === 'confirm_site') return true;
  return toolName === 'ask_user' && args?.blocking === true;
}

/**
 * 群聊收尾时是否「已经把活交给同事处理」：命中则续跑守卫不再误催。
 *
 * · 仅群聊有效（单聊没别人可交，原样由守卫判断）；
 * · 非受管群聊：只要正文 @ 到了除自己外的群成员（或 @all 且群里有其他人）就豁免，
 *   负责人正文 @ 派活、成员 @ 负责人问口径都不再被逼去自己干；
 * · 受管群聊：负责人成功调用 assign_member_task / approve_subtask_checkpoint 或正文 @ 成员算交棒，
 *   但受管子任务的普通成员必须靠 task_report 交付（不能仅靠 @ 负责人跳过交卷）。
 */
/**
 * 这段正文里 @ 到了**哪些**同事（纯函数、零 IO）。
 *
 * 返回值是稳定 id 数组：`['__all__']` 表示 @all，否则是去重后的成员 id。
 * 没有群聊、或除了自己没有别人、或一个都没 @ 到 → `[]`。
 *
 * ★ 单独抽出来是因为「@ 了谁」除了判真假（`mentionsPeerMember`），
 *   还要用来做**分段去重**：负责人重发同一批人时要能认出"同一批"，
 *   只判 true/false 是不够的。
 */
export function mentionedPeerTargets({ store, roomId, botId, text = '' } = {}) {
  const room = store?.getRoom?.(roomId);
  if (!room || room.kind !== 'group') return [];
  const members = (room.botIds ?? []).map((id) => store.getBot?.(id)).filter(Boolean);
  if (!members.some((m) => m.id !== botId)) return [];
  const { all, found } = parseMentions(text, members, { selfId: botId });
  if (all) return ['__all__'];
  return [...new Set(found ?? [])];
}

/**
 * 这段正文里有没有 @ 到除自己以外的群成员（@all 也算）。
 *
 * 和 `hasGroupHandOff` 的区别：那条还带"受管轮次只有负责人算交棒"的语义，
 * 这里只回答"**有没有点名叫同事**"这个事实 —— 静默续段要按它决定气泡能不能删。
 */
export function mentionsPeerMember({ store, roomId, botId, text = '' } = {}) {
  return mentionedPeerTargets({ store, roomId, botId, text }).length > 0;
}

export function hasGroupHandOff({
  store, roomId, botId, text = '', managed = false, delegated = false,
} = {}) {
  const room = store?.getRoom?.(roomId);
  if (!room || room.kind !== 'group') return false;
  if (managed && delegated) return true;
  if (!mentionsPeerMember({ store, roomId, botId, text })) return false;
  if (managed) return isLeadOfRoom(room, botId);
  return true;
}

/** 仅受管任务轮次可用的内部协作工具：非受管轮次从会话激活列表里摘掉，不给模型看见。 */
export const MANAGED_ONLY_TOOLS = new Set([
  'assign_member_task',
  'approve_subtask_checkpoint',
  'task_plan',
  'task_blackboard',
  'task_report',
  'task_expert_review',
]);

/**
 * 按当前轮次是否受管同步工具激活列表（仅改动有变化时才调 setActiveToolsByName，保住提示词缓存）。
 * 非受管轮次摘掉 6 个受管工具，受管轮次再恢复，且完整保留同会话后期动态挂载的 MCP 工具。
 */
export function syncManagedTools(session, entry = null, { managed = false } = {}) {
  if (typeof session?.getActiveToolNames !== 'function' || typeof session?.setActiveToolsByName !== 'function') {
    return false;
  }
  const current = session.getActiveToolNames();
  if (!Array.isArray(current)) return false;
  if (!Array.isArray(entry?.managedToolNames)) {
    const found = current.filter((name) => MANAGED_ONLY_TOOLS.has(name));
    if (entry) entry.managedToolNames = found;
  }
  const baseline = Array.isArray(entry?.managedToolNames)
    ? entry.managedToolNames
    : current.filter((name) => MANAGED_ONLY_TOOLS.has(name));
  if (!baseline.length) return false;

  if (!managed) {
    const next = current.filter((name) => !MANAGED_ONLY_TOOLS.has(name));
    if (next.length === current.length) return false;
    session.setActiveToolsByName(next);
    return true;
  }
  const missing = baseline.filter((name) => !current.includes(name));
  if (!missing.length) return false;
  session.setActiveToolsByName([...current, ...missing]);
  return true;
}

/** 受管任务是不是「自主推进」：以根任务为准（子任务跟着整件事走） */
export function managedIsAutonomous(runner, ctx) {
  try {
    const id = ctx?.rootTaskId ?? ctx?.taskRunId ?? null;
    const loaded = id ? runner.store.taskRuns?.read?.(id) : null;
    const run = loaded?.status === 'found' ? loaded.taskRun : null;
    return run?.flags?.autonomous === true;
  } catch {
    return false;
  }
}

/**
 * 软截止计时：返回一个**只会 reject** 的 Promise，和真正的执行 race。
 *
 * @param {object} p
 * @param {number} p.deadline 软截止时刻（started + 单段时长）
 * @param {number} p.started 本轮开始时刻
 * @param {number} p.graceMs 收尾宽限；0 = 到点直接中断（旧行为）
 * @param {number} p.hardCapMs 单段硬上限（从 started 算，含所有宽限与延长）
 * @param {() => boolean} p.isFinished 执行已结束（之后一律不再动会话）
 * @param {() => void} p.beginWrapUp 发收尾通知
 * @param {(now:number) => boolean} p.toolAlive 有工具在跑、而且最近还有动静
 * @param {() => Error} p.onHardTimeout 真的中断：置标记、abort，返回要 reject 的错误
 * @param {(ms:number) => void} [p.onExtend] 工具还在出结果、再宽限一段时的回调（记日志）
 * @param {(handle:any) => void} p.track 记下最新的定时器（收尾时统一 clearTimeout）
 * @returns {Promise<never>}
 */
export function softDeadlineTimeout({
  deadline, started, graceMs, hardCapMs, isFinished, beginWrapUp, toolAlive, onHardTimeout, onExtend = null, track,
}) {
  return new Promise((_, reject) => {
    const hardCheck = () => {
      if (isFinished()) return;
      const now = Date.now();
      // 宽限期满：工具还在跑、而且最近还在出结果 → 别把正在出结果的构建/测试砍在半路
      if (toolAlive(now) && graceMs > 0 && now + graceMs <= started + hardCapMs) {
        onExtend?.(graceMs);
        track(setTimeout(hardCheck, graceMs));
        return;
      }
      reject(onHardTimeout());
    };
    track(setTimeout(() => {
      if (isFinished()) return;
      if (!(graceMs > 0)) {
        reject(onHardTimeout());
        return;
      }
      // 软截止：先请它收尾、写进度；宽限期内自己收住就是「这一段让出」
      beginWrapUp();
      track(setTimeout(hardCheck, graceMs));
    }, Math.max(1, deadline - Date.now())));
  });
}

/**

 * 软截止时把「收尾通知」steer 进会话（在当前工具跑完、下次调模型前送达）。
 *
 * 拆出来的理由：执行器里这段只是「判断会话还在不在跑 → 拼文案 → steer」，
 * 跟分段策略是一类事；而且 `canContinue=false`（最后一段 / 明确不续段）时
 * 文案必须换成"说完就停"，那正是最容易被写成两处不一致的地方。
 *
 * @param {object} p
 * @param {object} p.entry 会话条目
 * @param {boolean} p.managed 受管执行
 * @param {'time'|'steps'} p.reason
 * @param {boolean} p.canContinue 这一段结束后系统会不会自动续段
 * @param {string} [p.botName] 只用于日志
 * @returns {boolean} 是否真的发出了收尾通知
 */
export function steerWrapUp({ entry, managed = false, reason = 'time', canContinue = true, botName = '' } = {}) {
  try {
    if (entry?.session?.isStreaming !== false && typeof entry.session?.steer === 'function') {
      const text = wrapUpPrompt({ managed, reason, canContinue });
      void queueTurnInput(entry, 'steer', text).catch(() => {});
    }
  } catch {}
  if (botName) log(`${botName} 这一段${reason === 'steps' ? '步数' : '时间'}快用完了 → 请它收尾、写进度（软截止）`);
  return true;
}

/**
 * 回合收尾续跑守卫（相当于 Claude Code 的 Stop hook）。
 *
 * 每次模型收手后判一次：是「半路停下来问」就追加一句「继续执行」，直到：
 * 判定不用催 / 次数用完 / 催了以后仍只回文字（说明真需要用户）/ 外部要求停下。
 *
 * @param {object} p
 * @param {number} p.max 最多催几次
 * @param {() => boolean} p.isStopped 终止、软截止、出错等：不再催
 * @param {() => object} p.readInput 当前状态 → shouldNudge 的输入（含 toolCalls 计数）
 * @param {(verdict:object, n:number) => void} p.onNudge 催之前（记日志、气泡里留一句）
 * @param {(text:string) => Promise<any>} p.nudge 真正把话发进会话
 * @returns {Promise<number>} 一共催了几次
 */
export async function runContinuationGuard({ max, isStopped, readInput, onNudge, nudge }) {
  let nudges = 0;
  let toolsAtNudge = -1;
  for (;;) {
    if (isStopped()) return nudges;
    const input = readInput();
    const verdict = shouldNudge({
      ...input,
      nudges,
      max,
      actedSinceNudge: toolsAtNudge < 0 || Number(input.toolCalls ?? 0) > toolsAtNudge,
    });
    if (!verdict.nudge) return nudges;
    nudges += 1;
    toolsAtNudge = Number(input.toolCalls ?? 0);
    onNudge(verdict, nudges);
    try {
      await nudge(nudgePrompt(verdict.kind, {
        managed: input.managed === true,
        isDeptLead: input.isDeptLead === true,
      }));
    } catch (err) {
      // 会话还在处理别的（用户插话排进来了）：守卫让路，不把整轮判失败
      if (/already processing/i.test(String(err?.message || err))) return nudges;
      throw err;
    }
  }
}

/**
 * 软截止硬中断、而且**工具还在跑**时的续段提示（单聊与群聊共用同一句）。
 *
 * ★ 为什么不是"照常续段"：前台长驻命令（dev server / watch / 等输入）每一段都会跑满，
 *   以前会一路续到 12 段（私聊 ~6h）/ 15 段（群聊），用户看到的是"它一直在转、什么都没发生"。
 *   所以这里只给一次续段机会，并把"改用后台运行"说清楚；第二次再跑满就不再自动续。
 *
 * @param {number} elapsedSec 上一段实际跑满的秒数（0 表示上游没给，按文案不写数字）
 * @returns {string} 拼进续段 prompt 的一句提示
 */
export function hardCapToolHint(elapsedSec = 0) {
  const mins = Math.max(1, Math.round((Number(elapsedSec) || 0) / 60));
  const spent = Number(elapsedSec) > 0 ? `上一段命令跑满 ${mins} 分钟仍未结束` : '上一段命令跑满单段上限仍未结束';
  return `${spent}，如果这是长驻进程（如 dev server / watch / 等输入），请改用 run_background 放到后台运行，不要在前台重复执行同一条命令。`;
}

/**
 * 非受管私聊的自动续段：上一段到点让出、还没做完，就接着跑下一段。
 *
 * 让路规则（用户永远优先）：
 *   · 用户点了终止（aborting / 投递代数变了）→ 不续；
 *   · 有排队的用户请求、或者用户正在连发（合并队列里有东西）→ 不续，先处理用户的；
 *   · 会话已经在跑别的（用户的新消息）→ 不续。
 * 有上限：连续续段到 `autoContinueMax` 就停下，留一句话告诉用户怎么接着做；
 * 上限为 0 表示关闭自动续段（SDK 默认）。
 *
 * @returns {boolean} 是否排上了续段
 */
export function scheduleDmContinuation(runner, roomId, botId, {
  epoch = 0, n = 1, reason = 'time', delayMs = 250, beforeFilesSnapshot = null,
  prompt = '', hardCapToolStreak = 0, delegation = null, parentWrites = null,
} = {}) {
  const max = Math.max(0, Number(runner.config?.autoContinueMax ?? 12) || 0);
  if (max <= 0) return false;
  if (n > max) {
    try {
      runner.store.appendMessage({
        roomId,
        authorType: 'system',
        authorName: '续段',
        text: `已经连续自动接着做了 ${max} 段，先停在这里，免得一直跑下去。要它接着做，回一句「继续」就行。`,
        status: 'done',
        meta: { via: 'auto_continue_cap', botId, segments: max },
      });
    } catch {}
    log(`自动续段到上限（${max} 段），停下等用户`);
    return false;
  }
  // 自动续跑是另一次 runner.run。派活的调用方必须等到最终回执，提前退出也要解除等待。
  const follow = delegation ? Promise.withResolvers() : null;
  if (follow) delegation.next = follow.promise;
  const timer = setTimeout(() => {
    try {
      if (runner.aborting?.has?.(roomId) || (delegation && !delegation.current())) return;
      if ((runner.directDeliveryEpochs?.get?.(roomId) ?? 0) !== epoch) return;
      if ((runner.requestQueues?.get?.(roomId)?.length ?? 0) > 0) return;
      if (runner.mergeQueue?.hasPending?.(roomId)) return;
      if (runner.isBusy?.(roomId, botId)) return;
      log(`${runner.store.getBot(botId)?.name ?? botId} 上一段${reason === 'steps' ? '步数' : '时间'}用完、还没做完 → 自动续段 ${n}/${max}`);
      // ★ hardCapToolStreak 只在「硬中断时工具还在跑」这一种续段上带值：下一次再跑满就停。
      const nextPrompt = prompt ? `${prompt}\n\n${continuationPrompt({ n, max })}` : continuationPrompt({ n, max });
      const prior = delegation?.live?.meta;
      const identity = delegation ? {
        dispatchId: delegation.dispatchId, from: prior.from, via: prior.via, attempt: prior.attempt,
        ...(prior.progress === true ? { progress: true } : {}),
      } : {};
      const result = runner.run(roomId, botId, nextPrompt, {
        skipUserMessage: true,
        meta: { ...identity, continuation: n, ...(hardCapToolStreak > 0 ? { hardCapToolStreak } : {}) },
        ...(beforeFilesSnapshot ? { beforeFilesSnapshot } : {}),
        ...(delegation ? { delegation, parentWrites } : {}),
      });
      if (follow) follow.resolve(result);
      else void Promise.resolve(result).catch((err) => log('自动续段失败：', err?.message || err));
    } catch (err) {
      log('自动续段失败：', err?.message || err);
    } finally {
      // 让路、关停或异常。若已经交给下一段，Promise 只接受第一次结算。
      follow?.resolve(null);
    }
  }, Math.max(0, Number(delayMs) || 0));
  if (!follow) timer.unref?.();
  return true;
}

/**
 * 负责人「正文里已经 @ 派活，却继续调工具自转」的守卫（纯逻辑，零 IO）。
 *
 * ★ 真机故障（11:44 → 11:52）：负责人写完「@甲 @乙 …」的派活正文后没有结束回合，
 *   又去调 read/grep 等工具，一自转就是 8 分钟；气泡在 `bufferUntilDone` 里
 *   憋着不出，被 @ 的人根本没被唤醒。用户看到的是「它一直在转、什么都没发生」。
 *
 * 三道闸：
 *   1. 第一次发现「中间回合里 @ 了同事」→ steer 一句：结束本轮，别再调工具；
 *   2. 已经 steer 过还继续自转（再走 2 个回合）→ 主动 abort，让它把这轮收住；
 *   3. `isSettled()` 给执行器的收口分支用：按「派活收口」结算，不拼步数上限尾巴。
 *
 * @param {{enabled:boolean, hasPeerMention:(t:string)=>boolean, steer:(t:string)=>void, abort:()=>void, log:Function, botName:string}} p
 */
export function createLeadDispatchGuard({
  enabled = false, hasPeerMention = () => false, steer = () => {}, abort = () => {}, log = () => {}, botName = '',
} = {}) {
  let dispatchedAtTurn = 0;
  let steered = false;
  let settled = false;
  return {
    onAssistantEnd({ turn = 0, isIntermediate = false, text = '' } = {}) {
      if (!enabled || settled || !isIntermediate) return false;
      if (!hasPeerMention(text)) return false;
      if (!dispatchedAtTurn) dispatchedAtTurn = turn;
      if (steered) return false;
      steered = true;
      log(`${botName} 正文里已经 @ 同事派活，却没结束本轮 → 提醒它收尾`);
      steer('你刚才已经在正文里 @ 同事派活了：在群聊里只有结束当前回复，这条派活消息才会发到群里并真正唤醒被 @ 的同事。请立刻停止调用工具、不要重复再派一遍，直接简短收尾结束本轮，等待同事交回结果。');
      return true;
    },
    onNextMessageStart({ turn = 0 } = {}) {
      if (!enabled || settled) return false;
      if (!dispatchedAtTurn || turn < dispatchedAtTurn + 2) return false;
      settled = true;
      log(`${botName} 派活后仍连续自转 → 主动收口，先把派活消息发出去`);
      abort();
      return true;
    },
    isSettled() {
      return settled;
    },
  };
}
