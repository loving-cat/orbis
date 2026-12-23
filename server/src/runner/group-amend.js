/** 群聊补充只投递给一个确定的执行轮。SDK 入队和目标消费是两个独立事件。 */
import { readForModel } from '../attachments.js';
import { parseMentions } from '../mentions.js';
import { isTerminal, STATE } from '../tasks/task-contract.js';
import { MANAGED, resolveManagedContext } from '../tasks/task-progress.js';
import { log, newId } from '../util.js';
import { hydrate, readRun, textOf } from './runner-utils.js';
import { parseLaneKey } from './session-lanes.js';
import { ASKED_ASIDE } from './talk-lane.js';
import { keepSupplement } from './task-notes.js';

const CLARIFY = '这条补充尚未送达。请 @ 一位正在执行的成员，并说明要补充的是哪项任务。';
const EXITED = '目标执行轮已经变化或结束，补充未送达。请核对当前任务后重新指定。';
const FAILED = '补充未送达，目标未接收本次投递。请核对任务和附件后重试。';
const UNCERTAIN = '目标尚未确认收到补充，请核对执行情况。这条要求不会自动转发到其他轮次。';
/** 当时那一轮没赶上看，但任务记着（`task-notes.js`）。任务还没交付才能这么说。 */
const KEPT = '这一轮没来得及看这条补充。它已经记进任务，后面返工、接着做都会照着来；任务要是就此交付，请再说一声。';
const observers = new WeakMap();

export function hasGroupWork(runner, roomId) {
  // 刚叫停、正在退出的不算：接下来这句话要另起一轮，不能当补充塞给它
  if (runner.aborting.has(roomId)) return false;
  if (runner.roundLocks?.has(roomId)) return true;
  // 压缩中的会话也意味着不能走整轮中断，选执行者时再排除它。
  for (const [key, entry] of runner.sessions) {
    if (entry.busy && !entry.turnController?.signal?.aborted && parseLaneKey(key).roomId === roomId) return true;
  }
  return false;
}

function available(runner, entry, roomId) {
  if (!entry?.busy || !entry.session || entry.compactingOnly || entry.session.isCompacting ||
      runner.aborting.has(roomId) || entry.turnController?.signal?.aborted || entry.amendPhase === 'exiting') return false;
  return entry.session.isStreaming !== false || entry.amendPhase === 'preparing' || entry.amendPhase === 'starting';
}

function capture(key, entry) {
  const { botId, roomId } = parseLaneKey(key);
  const ctx = entry.managedContext;
  const turnKey = entry.originTurnKey ?? entry.liveMsgId ?? (entry.startedAt ? String(entry.startedAt) : null);
  const binding = { roomId, botId, laneKey: key, turnKey: ctx ? null : turnKey,
    taskRunId: ctx?.taskRunId ?? null, revision: ctx?.revision ?? null, attemptId: ctx?.attemptId ?? null };
  return { binding, entry, session: entry.session, controller: entry.turnController, turnKey, duringMsgId: entry.liveMsgId };
}

const SCOPED_OR_PATH_AT_RE = /^(?:\/[A-Za-z0-9_.*-]+|[A-Za-z0-9_-]+\/[A-Za-z0-9_.*-]+|[A-Za-z0-9_-]+\.[A-Za-z0-9_]+)/;
const CODE_ANNOTATION_AT_RE = /^(?:override|deprecated|param|returns?|typedef|type|template|throws|example|see|todo|ts-ignore|ts-expect-error|ts-nocheck|media|import|keyframes|layer|supports|charset|font-face|tailwind|apply|property|staticmethod|classmethod|dataclass|autowired|controller|service|component|bean|test|suppresswarnings|nonnull|nullable|inject|injectable|module|entity|table|column|getter|setter|builder|slf4j|visiblefortesting|immutable|protected|mustcallsuper)(?=$|[\s(,.:;!?，。！？；：)）\]】])/i;

function extractAmendMentions(text, members) {
  const named = new Set();
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`' && (i === 0 || !/[@＠]/.test(text[i - 1]))) {
      if (text.startsWith('```', i)) {
        const close = text.indexOf('```', i + 3);
        if (close >= 0) { i = close + 2; continue; }
      }
      const lineEnd = text.indexOf('\n', i + 1);
      const close = text.indexOf('`', i + 1);
      if (close >= 0 && (lineEnd < 0 || close < lineEnd)) { i = close; continue; }
    }
    if (text[i] !== '@' && text[i] !== '＠') continue;
    if (i > 0 && /[A-Za-z0-9._%+-]/.test(text[i - 1])) continue;
    const after = text.slice(i + 1);
    const seg = '@' + after.split(/[@＠]/, 1)[0];
    const { all, found } = parseMentions(seg, members);
    if (all || found.length > 1) return null;
    if (found.length === 1) {
      const name = members.find((bot) => bot.id === found[0])?.name;
      if (members.filter((bot) => bot.name === name).length !== 1) return null;
      named.add(found[0]);
      continue;
    }
    if (SCOPED_OR_PATH_AT_RE.test(after) || CODE_ANNOTATION_AT_RE.test(after)) continue;
    return null;
  }
  return named.size > 1 ? null : named;
}

/** 必须在异步意图识别之前取快照。点名空闲、未知成员或全体均不得改投他人。 */
export function groupAmendTarget(runner, room, leadId, text) {
  const members = room.botIds.map((id) => runner.store.getBot(id)).filter(Boolean);
  const named = extractAmendMentions(String(text ?? ''), members);
  if (!named) return null;
  const active = [];
  for (const [key, entry] of runner.sessions) {
    const { roomId, botId } = parseLaneKey(key);
    if (roomId !== room.id || !room.botIds.includes(botId) || (named.size && !named.has(botId))) continue;
    if (!available(runner, entry, room.id)) continue;
    active.push(capture(key, entry));
  }
  const leads = active.filter(({ binding }) => binding.botId === leadId);
  const candidates = leads.length ? leads : active;
  const target = candidates.length === 1 ? candidates[0] : null;
  if (!target?.binding.taskRunId && !target?.turnKey) return null;
  return { ...target, direct: named.size > 0 || leads.length > 0 };
}

/** 还有没有人在干：全都在收尾或已经停了，补充就该另起一轮，而不是让用户去 @ 一个已经不在干的人。 */
export function anyoneWorking(runner, roomId) {
  return [...runner.sessions].some(([key, entry]) => parseLaneKey(key).roomId === roomId && entry.busy
    && entry.amendPhase !== 'exiting' && !entry.turnController?.signal?.aborted);
}

function current(runner, target) {
  const { entry, session, binding: b } = target;
  const room = runner.store.getRoom(b.roomId);
  if (!room?.botIds.includes(b.botId) || !available(runner, entry, b.roomId) ||
      runner.sessions.get(b.laneKey) !== entry || entry.session !== session ||
      (entry.bot && entry.bot.id !== b.botId) || entry.turnController !== target.controller ||
      capture(b.laneKey, entry).turnKey !== target.turnKey) return false;
  const ctx = entry.managedContext;
  if (!ctx) return !b.taskRunId && Boolean(b.turnKey);
  if (ctx.taskRunId !== b.taskRunId || ctx.revision !== b.revision || ctx.attemptId !== b.attemptId) return false;
  const read = (id) => runner.store.taskRuns.read(id);
  const active = (id) => {
    const result = read(id);
    return result?.taskRun?.state === STATE.running ? result : null;
  };
  return resolveManagedContext(ctx, { actualBotId: b.botId, actualRoomId: b.roomId,
    loadTaskRun: active,
    loadRootTaskRun(id) {
      const root = read(id);
      return [STATE.paused_user, STATE.paused_budget].includes(root?.taskRun?.state) ? null : root;
    },
  }).kind === MANAGED.managed;
}

function feedback(runner, roomId, text) {
  runner.store.appendMessage({ roomId, authorType: 'system', authorName: '群聊', text, status: 'done' });
}

function delivery(runner, target, scope, item) {
  const lifecycle = runner.requestLifecycle;
  const { roomId, botId, messageId } = item;
  let finished = false;
  const op = {
    state: 'prepared',
    start() {
      if (finished) return false;
      const result = scope ? lifecycle.moveAmend(scope, 'sending') : { ok: true };
      if (!result.ok) {
        finished = true;
        if (!result.duplicate) feedback(runner, roomId, FAILED);
        return false;
      }
      op.state = 'sending';
      return true;
    },
    finish(state, text = null) {
      if (finished) return;
      finished = true;
      op.detach?.();
      if (state === 'delivered' && !current(runner, target)) {
        state = 'uncertain';
        text = UNCERTAIN;
      }
      if (item.keptIn && [EXITED, UNCERTAIN].includes(text) && !isTerminal(readRun(runner, item.keptIn)?.state)) text = KEPT;
      const result = scope ? lifecycle.moveAmend(scope, state, state === 'clarification' ? null : text) : { ok: true };
      if (!result.ok) {
        if (!result.duplicate) feedback(runner, roomId, UNCERTAIN);
        return;
      }
      op.state = state;
      if (text) feedback(runner, roomId, text);
      if (state !== 'delivered') return;
      target.entry.turnAmends?.push(item.text.trim().slice(0, 160));
      runner.bus.emit('event', { t: 'steer.accepted', roomId, botId, messageId, text: item.text, mode: item.method });
    },
  };
  return op;
}

// 一条用户消息用唯一 ID 标识。同一要求可被不同设备各发一次，不能只按正文匹配。
async function build(runner, item) {
  const { attachments, roomId } = item;
  const metadata = hydrate(attachments);
  if (metadata.length !== attachments.length) throw new Error('补充附件缺失');
  const { promptText } = await runner.buildInput(item.text.trim(), attachments, roomId);
  const images = attachments.map(readForModel).filter(Boolean);
  if (!promptText || images.length !== metadata.filter((m) => m.kind === 'image').length) throw new Error('补充内容缺失');
  return { text: `【群聊补充 ${item.messageId}】${item.aside ? ASKED_ASIDE : ''}\n${promptText}`, images };
}

function observe(entry, op, expected, onStart = null) {
  const pending = observers.get(entry) ?? new Set();
  observers.set(entry, pending);
  const watch = { op, expected, onStart };
  pending.add(watch);
  let unsubscribe;
  op.detach = () => {
    pending.delete(watch);
    if (!pending.size) observers.delete(entry);
    unsubscribe?.();
  };
  // 正式执行器在自己的订阅中确认。独立会话（如宿主直接挂入的会话）可自行订阅。
  if (!entry.amendPhase && entry.session.subscribe) {
    unsubscribe = entry.session.subscribe((ev) => {
      if (ev.type === 'message_start') confirmGroupAmends(entry, ev.message);
      if (ev.type === 'agent_end') finishGroupAmends(entry);
    });
  }
}

export function confirmGroupAmends(entry, message) {
  const pending = observers.get(entry);
  if (!pending || message?.role !== 'user') return;
  const text = textOf(message);
  for (const { op, expected, onStart } of [...pending]) {
    if (expected && text !== expected && !text.startsWith(expected + '\n')) continue;
    if (onStart) {
      op.detach();
      void onStart();
    } else op.finish('delivered');
  }
}

export function finishGroupAmends(entry, runner = null, key = null) {
  const phase = entry.amendPhase;
  entry.amendPhase = 'exiting';
  try {
    if (runner && entry.managedContext && (phase === 'preparing' || phase === 'starting')) {
      // 排队等槽或准备输入时主动取消，和进程意外退出不同，这次尝试确定不会再跑。
      const target = capture(key, entry);
      const unsent = runner.requestLifecycle?.pendingAmends?.(target.binding) ?? [];
      for (const receipt of unsent) delivery(runner, target, receipt, receipt.amend).finish('failed', EXITED);
    }
    const pending = observers.get(entry);
    if (!pending) return;
    // 旧 SDK 队列可能在本轮结束之后才收到 steer。换会话，避免它被下一个任务取走。
    entry.reloadPending = true;
    for (const { op } of pending) {
      if (op.state === 'prepared') op.finish('failed', EXITED);
      else op.finish('uncertain', UNCERTAIN);
    }
  } catch {
    // 回执或消息写入故障不能阻止外层 finally 归还执行槽位。
    entry.reloadPending = true;
    log('群聊补充收尾失败，保留原回执待核对');
  }
}

async function sendToSession(runner, target, op, item, prepared = null) {
  const { session, entry } = target;
  if (!current(runner, target)) return op.finish('failed', EXITED);
  if (typeof session[item.method] !== 'function') return op.finish('failed', FAILED);
  try {
    const { text, images } = prepared ?? await build(runner, item);
    if (!current(runner, target)) return op.finish('failed', EXITED);
    if (!op.start()) return;
    observe(entry, op, text);
    const status = await session[item.method](text, images);
    if (op.state !== 'sending') return;
    if (!current(runner, target)) {
      entry.reloadPending = true;
      return op.finish('uncertain', UNCERTAIN);
    }
    if (status === 'steered') return op.finish('delivered');
    if (status === 'queued') {
      if (!entry.amendPhase && !session.subscribe) op.finish('uncertain', UNCERTAIN);
      return;
    }
    if (status === false || status === 'rejected' || status === 'handled') return op.finish('failed', FAILED);
    entry.reloadPending = true;
    op.finish('uncertain', UNCERTAIN);
  } catch {
    // 调用后抛错也可能已入外部队列，不能按未发送自动重试。
    if (op.state === 'sending') {
      entry.reloadPending = true;
      op.finish('uncertain', UNCERTAIN);
    } else op.finish('failed', FAILED);
  }
}

/** 不论是否成功，补充均在这里结束分流，绝不落到整轮中断。aside：话里的提问由旁路另外答。 */
export async function deliverGroupAmend(runner, {
  room, bot, target, text, files, mode, groupScope, decision, settleLiveAfterInsert, aside = false,
}) {
  const roomId = room.id;
  const response = { bot, group: true, duplex: 'amend', scopeHandled: Boolean(groupScope) };
  const lifecycle = runner.requestLifecycle;
  const attachments = files.map((file) => typeof file === 'string' ? file : file?.id);
  const input = { roomId, text, attachments, mode: groupScope?.mode ?? mode };
  const local = !groupScope && lifecycle?.openLocalAmend?.(input);
  const scope = groupScope ?? local?.scope;
  const item = { ...input, ...target?.binding, method: mode === 'followUp' ? 'followUp' : 'steer', messageId: newId('m_'), ...(aside ? { aside } : {}) };
  if (scope || local) {
    const begun = scope && lifecycle?.beginAmend?.(scope, item);
    if (begun?.duplicate) {
      return { ...response, duplicate: true, userMessage: runner.store.getMessage(roomId, begun.receipt.amend?.messageId) };
    }
    if (!begun?.ok) throw Object.assign(new Error('无法登记补充要求，未投递'), { code: begun?.code ?? 'amend_unavailable' });
  }
  // 先记到任务上再送：不管这一轮赶不赶得上看，后面都在
  const keptIn = await keepSupplement(runner, item.taskRunId, { roomId, text, files: attachments, asked: aside, scope, messageId: item.messageId });
  if (keptIn) item.keptIn = keptIn;
  const op = delivery(runner, target, scope, item);
  const botId = target?.binding.botId ?? null;
  const duringMsgId = target?.duringMsgId ?? null;
  const userMessage = runner.store.appendMessage({ id: item.messageId, roomId, authorType: 'user', authorName: '我',
    text: text.trim(), status: 'done', attachments: hydrate(attachments),
    meta: { duplex: 'amend', decidedBy: decision.decidedBy, duringMsgId,
      ...(groupScope ? { requestId: groupScope.requestId } : {}), ...(keptIn ? { keptIn } : {}) },
  });
  runner.bus.emit('event', { t: 'duplex.routed', roomId, messageId: item.messageId, requestId: groupScope?.requestId ?? null,
    kind: 'amend', decidedBy: decision.decidedBy, botId, duringMsgId });
  if (!target) op.finish('clarification', CLARIFY);
  else if (!current(runner, target)) op.finish('failed', EXITED);
  else {
    settleLiveAfterInsert(runner, { roomId, entry: target.entry, userMessage });
    const phase = target.entry.amendPhase;
    if (phase === 'starting' || (phase === 'preparing' && (!scope || !item.taskRunId))) {
      // 普通轮只等本次 prompt，绝不跨轮取用。受管轮读过持久清单后也在这里等首次输入。
      observe(target.entry, op, null, () => sendToSession(runner, target, op, item));
    } else if (phase !== 'preparing') {
      await sendToSession(runner, target, op, item);
    }
  }
  return { ...response, userMessage, botId, amendStatus: op.state,
    ...(op.state === 'delivered' ? { steered: 'amend' } : {}) };
}

/** 只取未调用过 SDK 的持久补充。普通会话重建后不能证明仍是同一轮，不重放。 */
export async function prepareManagedAmends(runner, key, entry, prompt, images) {
  entry.amendPhase = 'starting';
  const target = capture(key, entry);
  const receipts = runner.requestLifecycle?.pendingAmends?.(target.binding) ?? [];
  if (!receipts.length) return prompt;
  const prepared = [];
  for (const receipt of receipts) {
    const op = delivery(runner, target, receipt, receipt.amend);
    try {
      const input = await build(runner, receipt.amend);
      prepared.push({ op, input, item: receipt.amend });
    } catch { op.finish('failed', FAILED); }
  }
  if (!current(runner, target)) {
    for (const { op } of prepared) op.finish('failed', EXITED);
    throw new Error('执行目标已变化，不能应用补充要求');
  }
  const claimed = prepared.filter(({ op, item }) => item.method === 'steer' && op.start());
  const full = [prompt, ...claimed.map(({ input }) => input.text)].join('\n\n');
  for (const { op, item, input } of prepared) {
    if (item.method === 'followUp') {
      observe(entry, op, full, () => sendToSession(runner, target, op, item, input));
    } else if (op.state === 'sending') {
      images.push(...input.images);
      observe(entry, op, full);
    }
  }
  return full;
}
