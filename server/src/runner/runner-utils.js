/**
 * 运行器共享常量与无状态工具函数。
 *
 * 收口在底层叶子模块，供 `pi-runner.js` 及 `runner/*` 各子模块复用，避免循环依赖。
 */
import { bus as defaultBus } from '../bus.js';
import { metaFor } from '../attachments.js';
import { readContext } from '../context-budget.js';
import { MERGE_QUIET_MS } from '../merge-messages.js';
import { baseBotIdOfKey } from './session-keys.js';
export { sessionKey } from './session-keys.js';

/**
 * 多久之内又来一条，算"连发"（于是开始攒）。
 *
 * 比静默窗口略长：用户打完一条、想了两秒、再打一条，
 * 那是两件事，不该合并；差几百毫秒紧挨着发的，才是一段话被拆开。
 */
export const MERGE_BURST_MS = MERGE_QUIET_MS + 900;

/**
 * 主动压缩的失败重试上限与放弃后的冷却时间。
 *
 * 2 次：首次 + 退避后一次。压缩本身很贵（要把几十万 tokens 读一遍），
 * 跟着 retry-policy 的 10 次重试会把用户拖上十几分钟。
 * 冷却 10 分钟：压缩失败通常是上下文真的太满或接口持续不可用，
 * 连着每轮都试只会把每一轮都拖慢。
 */
export const COMPACT_MAX_ATTEMPTS = 2;
export const COMPACT_COOLDOWN_MS = 10 * 60 * 1000;

export const MAX_STEP_TEXT = 200;

/** 重试前等多久（毫秒）：立刻重发大概率撞上同样的偶发问题 */
export const RETRY_DELAY_MS = 3000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function textOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === 'text')
      .map((part) => part.text ?? '')
      .join('');
  }
  return '';
}

/** 任务记录；没有就是 null。 */
export function readRun(runner, id) {
  const out = id ? runner.store.taskRuns?.read?.(id) : null;
  return out?.status === 'found' ? out.taskRun : null;
}

/**
 * 这一段执行做到一半，把整件事交给了哪个部门（返回部门名，没交出去是 null）。
 * 交出去以后，做没做完由接手的人说，这一段不能再替它申请完成。
 */
export function handedOverTo(runner, roomId, context) {
  const handoff = readRun(runner, context?.taskRunId)?.handoff;
  if (handoff?.step !== 'done' || handoff.attemptId !== context.attemptId) return null;
  if (handoff.createOnly === true || handoff.departmentId === roomId) return null;
  return runner.store.getRoom(handoff.departmentId)?.name ?? '别的部门';
}

/** 附件 id -> 完整元信息（存进消息里的必须是对象，不然 App 渲染不了） */
export function hydrate(ids) {
  const out = [];
  for (const id of ids ?? []) {
    const meta = metaFor(id);
    if (!meta) continue;
    out.push({ id: meta.id, name: meta.name, mime: meta.mime, kind: meta.kind, size: meta.size });
  }
  return out;
}

export function summarizeArgs(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'task', 'text', 'name']) {
    if (typeof args[key] === 'string') return `${key}: ${args[key]}`.slice(0, MAX_STEP_TEXT);
  }
  try {
    const json = JSON.stringify(args);
    return json === '{}' ? '' : json.slice(0, MAX_STEP_TEXT);
  } catch {
    return '';
  }
}

export function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  let pendingArgs = null;
  const invoke = () => {
    last = Date.now();
    timer = null;
    const args = pendingArgs;
    pendingArgs = null;
    fn(...(args ?? []));
  };
  const wrapped = (...args) => {
    pendingArgs = args;
    const elapsed = Date.now() - last;
    if (elapsed >= ms) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      invoke();
    } else if (!timer) {
      timer = setTimeout(invoke, ms - elapsed);
    }
  };
  wrapped.flush = () => {
    if (timer) clearTimeout(timer);
    invoke();
  };
  return wrapped;
}

/** 把一个会话的上下文占用推给界面（每轮结束、以及压缩前后都会调） */
export function emitContext(roomId, botId, session, evBus = defaultBus) {
  const u = readContext(session);
  if (!u) return;
  evBus.emit('event', { t: 'context', roomId, botId, ...u });
}

/**
 * 现在「谁在干活」：给 WS hello 用的忙碌快照（重连/服务端重启后界面要立刻恢复）。
 *
 * 只看两条轨：
 *   · work：`sessions` 里 busy 且不在压缩中的条目（`compactingOnly` 的 busy 是压缩，
 *     不是干活 —— 界面上不该显示"正在干活"，否则每次自动压缩都闪一下）；
 *   · talk：`talkInflight` 里还没中止的旁路问答。
 *
 * 键用 `${roomId}:${botId}:${lane}` 去重并排序，保证同一份状态每次输出的顺序一致
 * （否则客户端会因为顺序抖动反复重绘）。
 */
export function collectActiveTyping(runner) {
  const out = [];
  const seen = new Set();
  const push = (roomId, botId, lane) => {
    if (!roomId || !botId) return;
    const key = `${roomId}:${botId}:${lane}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ roomId, botId, lane });
  };
  for (const [key, entry] of runner?.sessions ?? []) {
    if (!activeWork(entry)) continue;
    const roomId = String(key).split(':')[0];
    push(roomId, baseBotIdOfKey(roomId, key), 'work');
  }
  for (const [key, inflight] of runner?.talkInflight ?? []) {
    if (!inflight || inflight.aborted === true) continue;
    const roomId = String(key).split(':')[0];
    push(roomId, baseBotIdOfKey(roomId, key), 'talk');
  }
  out.sort((a, b) => (a.roomId + ':' + a.botId + ':' + a.lane).localeCompare(b.roomId + ':' + b.botId + ':' + b.lane));
  return out;
}

function activeWork(entry) {
  return entry?.busy === true && !entry.compactingOnly && !entry.turnController?.signal?.aborted;
}

/** 客户端按 Bot 和轨道聚合。一轮退出只在最后一个分身退出时发送空闲，与重连快照一致。 */
export function finishWorkTyping(runner, roomId, botId, msgId = null) {
  for (const [key, entry] of runner.sessions) {
    if (key.startsWith(roomId + ':') && baseBotIdOfKey(roomId, key) === botId && activeWork(entry)) return;
  }
  runner.bus.emit('event', { t: 'typing', roomId, botId, active: false, lane: 'work', msgId });
}
