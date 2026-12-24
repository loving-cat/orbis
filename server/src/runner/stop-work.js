/**
 * 「停」只走这一条路：停止按钮、HTTP、WS、聊天里说「停」。
 *
 * 为什么收在一处：同一个动作以前有三种结果。
 *   · 按钮只中止会话，任务账目不知道是用户叫停的，按「执行失败」记成受阻；
 *   · 私聊里说「停」会把任务直接取消，再把「停」这个字当新需求跑一轮；
 *   · 群里说「停」则清掉整轮，再起一轮新的。
 *
 * 现在的约定：
 *   · 停下 = 受管任务记成「暂停」，说「继续」就接着做；明说取消才取消；「重来」沿原任务升一版；
 *   · 只动正在这个房间里跑的任务，同房间别的任务照常；
 *   · 先记账、再中止会话：执行退出时看到的已经是「用户暂停」，不会再被盖成失败；
 *   · 「已停下」等旧的那一步真的退出了才说。
 */
import { READONLY_ALLOW } from '../capabilities.js';
import { DUPLEX_KIND } from '../duplex-router.js';
import { cancelPrivateLogin } from '../private-login.js';
import { isNeverMind, isResumeWord, pointsAtWaiting, STOP_ACT, stopDirective } from '../stop-intent.js';
import { STATE } from '../tasks/task-contract.js';
import { taskQuery } from '../tasks/task-run-query.js';
import { log } from '../util.js';
import { cancelGroupRetries, retrySchedulerFor } from './group-retry.js';
import { clearPendingGroupDispatches, takeLastWaiting } from './round-queue.js';
import { hydrate, readRun, sleep, finishWorkTyping } from './runner-utils.js';
import { baseBotIdOfKey } from './session-lanes.js';
import { settleStoppedBubbles } from './stream-bubbles.js';
import { abortTalkInRoom, recordSideContext } from './talk-lane.js';
import { noteForTask } from './task-notes.js';

/** 会话中止有 3 秒强退兜底（abortGraceMs），再留点余量。 */
const EXIT_WAIT_MS = 8000;
const FINISHED = new Set([STATE.completed, STATE.cancelled]);
/** 没有人在跑，但排着队马上会自己跑起来的状态。 */
const ABOUT_TO_RUN = new Set([STATE.queued, STATE.running, STATE.verifying, STATE.waiting_dependency]);
const REDO_NOTE = '【用户要求从头重来】';

/** 旧会话退出后到新输入准备好之间没有 busy 会话，这个窗口用户仍可以撤销换活。 */
export async function trackDmReplacement(runner, roomId, delivery) {
  const waiting = runner.pendingDmReplacements ??= new Map();
  waiting.set(roomId, delivery);
  try { await delivery; } finally {
    if (waiting.get(roomId) === delivery) waiting.delete(roomId);
  }
}

const roomOf = (run) => run.owner?.departmentId ?? run.origin?.roomId;
const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const titleOf = (run) => oneLine(run.goal?.requirement).slice(0, 40) || '这项任务';
const quote = (list) => list.map((one) => `「${one.title}」`).join('');

/** 正在这个房间里执行的根任务（成员在跑的算到根上），加上这一轮刚接下、等它说完就开跑的。 */
function runningRoots(runner, roomId) {
  const roots = new Map();
  const add = (run) => {
    const root = run && readRun(runner, run.rootTaskId ?? run.id);
    if (root && !FINISHED.has(root.state)) roots.set(root.id, root);
  };
  for (const [id, one] of runner.managedInflight ?? []) if (one?.roomId === roomId) add(readRun(runner, id));
  for (const id of runner.admittedQueue ?? []) {
    const run = readRun(runner, id);
    if (run && [run.origin?.roomId, roomOf(run)].includes(roomId)) add(run);
  }
  return [...roots.values()];
}

/** 中止一段正在跑的会话。受管的那几次执行记下是用户叫停的，账目才不会把它算成失败。 */
function abortLane(runner, key, entry) {
  for (const one of runner.managedInflight?.values() ?? []) {
    if (one.key === key && one.attemptId) (runner.stoppedAttempts ??= new Set()).add(one.attemptId);
  }
  entry.turnController?.abort();
  entry.session?.abort?.()?.catch?.(() => {});
  return { key, entry, controller: entry.turnController };
}

/** 此刻没人在跑、但等重试 / 等名额 / 验收中的根任务：这时按停止、说「停」指的就是它们。 */
function waitingRoots(runner, roomId) {
  if (!runner.taskRuntime || !runner.store.taskRuns) return [];
  return taskQuery(runner.store.taskRuns, { reuse: true }).taskRuns.filter((run) => !run.parentTaskId
    && roomOf(run) === roomId && (ABOUT_TO_RUN.has(run.state) || (run.state === STATE.blocked && Number.isFinite(run.retryAt))));
}

/** 从这个私聊派到群里、还会自己往前走的根任务：群里在跑，私聊这边看着是闲的。 */
export function dispatchedRoots(runner, roomId) {
  if (!runner.taskRuntime || !runner.store.taskRuns) return [];
  return taskQuery(runner.store.taskRuns, { reuse: true }).taskRuns.filter((run) => !run.parentTaskId
    && run.origin?.roomId === roomId && roomOf(run) !== roomId
    && (ABOUT_TO_RUN.has(run.state) || (run.state === STATE.blocked && Number.isFinite(run.retryAt))));
}

/** 「重来」要让目标真的变一版：范围里写明这次从头做，以及用户的原话。 */
function redoGoal(root, words) {
  const note = `${REDO_NOTE}第 ${root.revision + 1} 版：${oneLine(words).slice(0, 200)}`;
  const scope = String(root.goal?.scope ?? '').split('\n').filter((line) => !line.startsWith(REDO_NOTE)).join('\n').trim();
  return { ...root.goal, scope: [scope.slice(0, 2000 - note.length - 1), note].filter(Boolean).join('\n') };
}

/** 把用户的决定记进任务。结果以落盘后的真实状态为准，不看调用有没有报错。 */
async function settleRoot(runner, root, { act, words, note }) {
  const runtime = runner.taskRuntime;
  const taskRunId = root.id;
  const already = root.state === STATE.paused_user;
  let failed = null;
  try {
    if (act === STOP_ACT.redo) {
      const out = await runtime.onRevision({
        taskRunId, goal: redoGoal(root, words), reason: '用户要求从头重来', expectedRevision: root.revision, deferNotify: true,
      });
      if (!out?.ok) failed = out;
    }
    // 取消要先收工作区，慢；先记成暂停，执行退出时就不会被当成失败
    if (act !== STOP_ACT.redo || failed) {
      const paused = already ? { ok: true } : await runtime.onPause({ taskRunId });
      failed = paused?.ok ? failed : paused;
      if (act === STOP_ACT.cancel) await runtime.onCancel({ taskRunId, reason: '用户取消' });
    }
    // 「停止，别发布」：后半句是规矩，接着做的时候还得守
    if (note) await noteForTask(runner, taskRunId, note);
  } catch (err) {
    failed = { text: err?.message || String(err) };
    log('叫停时任务记账失败：', taskRunId, failed.text);
  }
  const now = readRun(runner, taskRunId) ?? root;
  return { id: taskRunId, roomId: roomOf(root), title: titleOf(root), state: now.state, revision: now.revision, already, why: String(failed?.text ?? '') };
}

/**
 * 停下一个房间里的工作。
 *
 * @param {object} runner
 * @param {string} roomId
 * @param {object} [p]
 * @param {'all'|'work'|'talk'} [p.scope] talk 只停旁路问答，工作不受影响
 * @param {'stop'|'cancel'|'redo'} [p.act] 对受管任务怎么记
 * @param {string} [p.words] 用户原话（重来时写进目标）
 * @param {string} [p.note] 叫停之外还提的要求，记到任务上
 * @param {object[]} [p.roots] 要一起停下的根任务
 * @param {boolean} [p.keepWaiting] 排在后面的要求留着：换一件、重来，都不等于不要后面那几条了
 * @returns {Promise<{aborted:boolean, tasks:object[], live:object[], dropped:number, mark:object|null}>}
 */
async function abortRoom(runner, roomId, {
  scope = 'all', act = STOP_ACT.stop, words = '', note = '', roots = [], keepWaiting = false,
} = {}) {
  const cleanScope = scope === 'work' || scope === 'talk' ? scope : 'all';
  const live = [];
  const waitingDm = cleanScope !== 'talk' && runner.pendingDmReplacements?.delete(roomId);
  let settling = [];
  let dropped = 0;
  let mark = null;
  if (cleanScope !== 'talk') {
    cancelPrivateLogin(runner.store, roomId);
    runner.directDeliveryEpochs.set(roomId, (runner.directDeliveryEpochs.get(roomId) ?? 0) + 1);
    // 代数两种范围都要 +1：终止标记可能被同房间另一个任务的开跑清掉，旧轮次靠代数认出自己已作废
    runner.roundEpochs.set(roomId, (runner.roundEpochs.get(roomId) ?? 0) + 1);
    dropped = clearPendingGroupDispatches(runner, roomId, { keepWaiting }) + (runner.roundQueue.delete(roomId) && !keepWaiting ? 1 : 0);
    cancelGroupRetries(runner, roomId, '用户终止了这一轮');
    runner.mergeQueue.drop(roomId);
    if (cleanScope === 'all') runner.aborting.add(roomId);
    // 「取消这个任务」只有一个对象时才真取消；同时在跑好几件、或者活在别的房间里，先都停下，让用户点名
    const unsure = roots.length > 1 || roots.some((root) => roomOf(root) !== roomId);
    const each = act === STOP_ACT.cancel && unsure ? STOP_ACT.stop : act;
    // ★ 这里不 await：记账已经排进写队列，会话立刻中止，停下不等磁盘
    if (runner.taskRuntime) settling = roots.map((root) => settleRoot(runner, root, { act: each, words, note }));
    // 用户的「继续」可能比记账还快：到「已停下」发出之前，靠它认出停的是哪几件
    if (settling.length && act !== STOP_ACT.redo) {
      mark = { ids: roots.map((root) => root.id), settled: Promise.all(settling) };
      (runner.stopsInProgress ??= new Map()).set(roomId, mark);
    }
    for (const [key, entry] of runner.sessions) {
      if (key.startsWith(`${roomId}:`) && entry.session && entry.busy) live.push(abortLane(runner, key, entry));
    }
    const botIds = [...new Set(live.map((one) => baseBotIdOfKey(roomId, one.key)))];
    settleStoppedBubbles(runner, roomId, botIds);
    for (const botId of botIds) finishWorkTyping(runner, roomId, botId);
  }
  const hadTalk = cleanScope !== 'work' && abortTalkInRoom(runner, roomId);
  log(`⏹ 收到终止（${cleanScope}）：${roomId}（停了 ${live.length} 个后台会话）`);
  const tasks = await Promise.all(settling);
  return { aborted: Boolean(waitingDm) || live.length > 0 || hadTalk || tasks.length > 0, tasks, live, dropped, mark };
}

/** 等被叫停的那几段真的退出。记账那一刻正在起步的成员还没有东西可中止，在这里等它露头再停。@returns 到点还没退出的泳道键 */
async function waitForExit(runner, { live, tasks }) {
  const stopped = new Set(tasks.map((one) => one.id));
  const deadline = Date.now() + EXIT_WAIT_MS;
  for (;;) {
    const left = new Set();
    for (const [id, one] of stopped.size ? runner.managedInflight : []) {
      const run = readRun(runner, id);
      const root = run && stopped.has(run.rootTaskId ?? run.id) ? readRun(runner, run.rootTaskId ?? run.id) : null;
      if (root?.state !== STATE.paused_user && root?.state !== STATE.cancelled) continue;
      left.add(one.key);
      const entry = runner.sessions.get(one.key);
      if (entry?.busy && entry.turnController && !entry.turnController.signal.aborted) live.push(abortLane(runner, one.key, entry));
    }
    for (const { key, entry, controller } of live) if (entry.busy && entry.turnController === controller) left.add(key);
    if (!left.size || Date.now() >= deadline) return [...left];
    await sleep(25);
  }
}

const roomOfKey = (key) => key.slice(0, key.indexOf(':'));
const laneName = (runner, key) => runner.store.getBot(baseBotIdOfKey(roomOfKey(key), key))?.name;

/** 停完之后跟用户说的话。每一句都对着落盘后的状态写，没停成就说没停成。 */
function reportText(runner, roomId, { act, tasks, left, dropped, spoken }) {
  const paused = tasks.filter((one) => one.state === STATE.paused_user);
  const cancelled = tasks.filter((one) => one.state === STATE.cancelled);
  const redone = act === STOP_ACT.redo ? tasks.filter((one) => !paused.includes(one) && !one.why) : [];
  const missed = tasks.filter((one) => ![...paused, ...cancelled, ...redone].includes(one) && one.state !== STATE.completed);
  const others = [...waitingRoots(runner, roomId), ...dispatchedRoots(runner, roomId)]
    .filter((run) => !tasks.some((one) => one.id === run.id));
  const lines = [];
  if (left.length) {
    const names = [...new Set(left.map((key) => laneName(runner, key) ?? '有成员'))].join('、');
    lines.push(`已经要求停下，但${names}手上那一步还没退出，可能还在跑。`);
  }
  // 等退出的这几秒里用户可能已经说了「继续」，那就不用再报停下
  const still = paused.filter((one) => readRun(runner, one.id)?.state === STATE.paused_user);
  if (still.length) {
    lines.push(`已停下${still.length > 1 ? ` ${still.length} 件事：` : ''}${quote(still)}，做完的部分都保留。说「继续」或在任务卡上点继续，就接着做。`);
    if (act === STOP_ACT.cancel) lines.push('要彻底取消哪一件，请在它的任务卡上点取消。');
    if (act === STOP_ACT.redo) lines.push(`没能从头重来${still[0].why ? `：${still[0].why.slice(0, 80)}` : ''}。`);
  }
  if (cancelled.length) lines.push(`已取消${quote(cancelled)}。`);
  if (redone.length) lines.push(`${redone.map((one) => `「${one.title}」从头重来（第 ${one.revision} 版）`).join('，')}。`);
  if (missed.length) lines.push(`${quote(missed)}没能记成停下${missed[0].why ? `（${missed[0].why.slice(0, 80)}）` : ''}，请在任务卡上再点一次。`);
  if (!lines.length && !paused.length && (spoken || dropped)) lines.push('已停下。');
  if (lines.length && dropped) lines.push(`排在后面的 ${dropped} 条要求也一起撤掉了，需要的话请重新发。`);
  if (lines.length && others.length) lines.push(`${quote(others.map((run) => ({ title: titleOf(run) })))}不受影响，会接着做。`);
  return lines.join('\n');
}

/**
 * 等旧的那几段退出，再如实说一句。
 * 按钮停的是普通聊天时气泡自己就显示已终止，不另发消息；停了任务才说，因为用户要知道怎么接着做。
 */
async function finishStop(runner, roomId, stopped, { act = STOP_ACT.stop, spoken = false } = {}) {
  const left = await waitForExit(runner, stopped);
  // 从这里到发出「已停下」之间没有 await，「继续」不会落进空档
  if (runner.stopsInProgress?.get(roomId) === stopped.mark) runner.stopsInProgress?.delete(roomId);
  if (act === STOP_ACT.redo) {
    for (const one of stopped.tasks) if (!FINISHED.has(one.state)) runner.taskRuntime?.supervisor?.notify?.(one.id);
  }
  const text = reportText(runner, roomId, { act, ...stopped, left, spoken });
  // 按钮连点两次、两台设备各点一次：第二次什么都没改变，不重复说
  const changed = stopped.dropped > 0 || stopped.tasks.some((one) => !one.already || one.state !== STATE.paused_user);
  if (text && (spoken || changed)) postStopped(runner, roomId, { act, text, tasks: stopped.tasks });
  tellTheirRooms(runner, roomId, { act, tasks: stopped.tasks, left });
  return left;
}

function postStopped(runner, roomId, { act, text, tasks }) {
  if (!runner.store.getRoom(roomId)) return;
  const paused = tasks.filter((one) => one.state === STATE.paused_user).map((one) => one.id);
  runner.store.appendMessage({
    roomId, authorType: 'system', authorName: '任务状态', text, status: 'done',
    meta: { via: 'user_stop', act, ...(paused.length ? { taskRunIds: paused } : {}) },
  });
}

/** 活在别的房间里跑的，那个房间也要看得见它停了，在那边说「继续」同样接得上。 */
function tellTheirRooms(runner, fromRoomId, { act, tasks, left }) {
  for (const roomId of new Set(tasks.map((one) => one.roomId))) {
    const here = tasks.filter((one) => one.roomId === roomId && !one.already);
    if (roomId === fromRoomId || !here.length) continue;
    const text = reportText(runner, roomId, { act, tasks: here, left: left.filter((key) => roomOfKey(key) === roomId), dropped: 0, spoken: false });
    if (text) postStopped(runner, roomId, { act, text, tasks: here });
  }
}

/**
 * 主控替用户叫停它派出去的活。它自己这一轮还在说话，所以只动点名的任务或别的会话，不碰当前会话。
 * 停了哪几件由宿主记在主控这边和干活的那边，两边说「继续」都接得上。
 *
 * @param {object} runner
 * @param {string} roomId 主控所在的会话
 * @param {object} p
 * @param {object[]} [p.roots] 要停的根任务
 * @param {string|null} [p.otherRoomId] 整个会话（部门、和某个 Bot 的私聊）：连同没有任务记录的轮次一起停
 * @param {boolean} [p.cancel] 不要了；默认只是停下，还能继续。好几件时先都停下，不一次全取消
 * @returns {Promise<{tasks:object[], left:string[], aborted:boolean}>} left 是到点还没退出的人
 */
export async function stopForChief(runner, roomId, { roots = [], otherRoomId = null, cancel = false }) {
  const act = cancel ? STOP_ACT.cancel : STOP_ACT.stop;
  let stopped;
  let left;
  if (otherRoomId) {
    const all = new Map([...runningRoots(runner, otherRoomId), ...waitingRoots(runner, otherRoomId)].map((run) => [run.id, run]));
    stopped = await abortRoom(runner, otherRoomId, { act, roots: [...all.values()] });
    left = await finishStop(runner, otherRoomId, stopped, { act });
  } else {
    const each = roots.length > 1 ? STOP_ACT.stop : act;
    const tasks = await Promise.all(roots.map((root) => settleRoot(runner, root, { act: each })));
    stopped = { tasks, aborted: tasks.length > 0 };
    left = await waitForExit(runner, { live: [], tasks });
    tellTheirRooms(runner, roomId, { act, tasks, left });
  }
  const { tasks } = stopped;
  const text = tasks.length ? reportText(runner, roomId, { act, tasks, left, dropped: 0, spoken: false }) : '';
  if (text) postStopped(runner, roomId, { act, text, tasks });
  return { tasks, aborted: stopped.aborted, left: left.map((key) => laneName(runner, key) ?? '有成员') };
}

/** 除了这个会话，还有哪些会话里有人在跑（或者马上会接着跑）。 */
export function roomsAtWork(runner, exceptRoomId) {
  return Object.values(runner.store.state?.rooms ?? {}).filter((room) => room.id !== exceptRoomId
    && (isWorking(runner, room.id) || waitingRoots(runner, room.id).length > 0));
}

/** 停止按钮、HTTP、WS、SDK：会话中止、任务记好账就返回，退出后的说明在后台补。 */
export async function abortByUser(runner, roomId, { scope = 'all' } = {}) {
  const running = runningRoots(runner, roomId);
  const roots = running.length || isWorking(runner, roomId) ? running : waitingRoots(runner, roomId);
  const stopped = await abortRoom(runner, roomId, { scope, roots });
  if (stopped.tasks.length || stopped.dropped) void finishStop(runner, roomId, stopped).catch((err) => log('叫停收尾失败：', err?.message || err));
  return {
    aborted: stopped.aborted,
    ...(stopped.tasks.length ? { tasks: stopped.tasks.map(({ id, title, state }) => ({ id, title, state })) } : {}),
  };
}

/**
 * 聊天里叫停。只停下的话到这里就结束，不会再起一轮；要换成别的，停完交给 `restart` 起唯一的一轮。
 *
 * @param {object} p
 * @param {object} p.decision 分流结果（带 act / cancel / rest）
 * @param {object|null} p.scope 这条消息的请求身份：真的停下之后才结清回执
 * @param {object[]|null} [p.roots] 要一起停下的根任务；不传 = 正在跑的那些
 * @param {(userMessage:object, p:{instead:object|null, ready:Promise})=>void} p.restart 按这句话（或排着的那条）重新开始，
 *   要等 ready（叫停的账记好）；回执由它接手
 */
export function stopByMessage(runner, {
  room, bot, clean, attachments = [], decision, duringMsgId = null, scope = null, roots = null, restart,
}) {
  const roomId = room.id;
  const targets = roots ?? runningRoots(runner, roomId);
  const act = decision.act ?? STOP_ACT.replace;
  const starting = act === STOP_ACT.replace || (act === STOP_ACT.redo && !targets.length);
  // 换成别的：原来那件明说不要了才取消，否则先放着，以后还能继续
  const taskAct = act === STOP_ACT.replace ? (decision.cancel ? STOP_ACT.cancel : STOP_ACT.stop) : act;
  const instead = starting && pointsAtWaiting(decision.rest) ? takeLastWaiting(runner, roomId) : null;
  const stopping = abortRoom(runner, roomId, {
    act: taskAct, words: clean, roots: targets, note: act === STOP_ACT.stop ? oneLine(decision.rest) : '',
    keepWaiting: starting || act === STOP_ACT.redo,
  });
  if (starting) runner.aborting.delete(roomId);
  const userMessage = runner.store.appendMessage({
    roomId, authorType: 'user', authorName: '我', text: clean, status: 'done', attachments: hydrate(attachments),
    meta: { duplex: DUPLEX_KIND.abortReplace, act, decidedBy: decision.decidedBy, ...(scope ? { requestId: scope.requestId } : {}) },
  });
  runner.bus.emit('event', {
    t: 'duplex.routed', roomId, messageId: userMessage.id, requestId: scope?.requestId ?? null,
    kind: DUPLEX_KIND.abortReplace, act, decidedBy: decision.decidedBy, duringMsgId,
  });
  // 私聊的工作会话看不到这句话（没有为它另起一轮），下次开口前带上
  if (!starting && room.kind !== 'group') recordSideContext(runner, roomId, bot.id, clean, '好，已停下。');
  if (starting) restart(userMessage, { instead, ready: stopping });
  const close = (err) => { if (scope && !starting) runner.requestLifecycle?.close?.(scope, err, err ? null : 'answer'); };
  void (async () => {
    const left = await finishStop(runner, roomId, await stopping, { act: taskAct, spoken: !starting });
    close(left.length ? new Error('已经要求停下，但有一步还没退出') : null);
  })().catch((err) => { log('叫停收尾失败：', err?.message || err); close(err); });
  // 群里新起的一轮不占请求身份，回执照旧由传输层结清
  const group = room.kind === 'group';
  return { userMessage, bot, group, duplex: DUPLEX_KIND.abortReplace, act, scopeHandled: Boolean(scope) && !(starting && group) };
}

/** 停下之后 Bot 又动手做过别的（只是答话、查状态不算），「继续」说的就未必是停下的那件了。 */
const didOtherWork = (m) => m.authorType === 'bot' && (m.steps ?? []).some((step) => !READONLY_ALLOW.includes(step?.tool));

/** 刚才停下、现在还停着的任务。 */
function stoppedByChat(runner, roomId) {
  if (!runner.taskRuntime) return [];
  const paused = new Map(runningRoots(runner, roomId).filter((run) => run.state === STATE.paused_user).map((run) => [run.id, run]));
  const last = runner.store.listMessages(roomId, { limit: 100 }).findLast((m) => m.meta?.via === 'user_stop' || didOtherWork(m));
  for (const id of last?.meta?.taskRunIds ?? []) {
    const run = readRun(runner, id);
    if (run?.state === STATE.paused_user) paused.set(id, run);
  }
  // 刚叫停、账还没记好的：状态上还写着「正在做」，但说的就是它
  for (const id of runner.stopsInProgress?.get(roomId)?.ids ?? []) {
    const run = readRun(runner, id);
    if (run && !FINISHED.has(run.state)) paused.set(id, run);
  }
  return [...paused.values()];
}

/** 「继续」：把刚才停下的任务原样接着跑，不另起一轮。 */
async function resumeByMessage(runner, { room, bot, clean, roots, scope }) {
  const roomId = room.id;
  runner.aborting.delete(roomId);
  const userMessage = runner.store.appendMessage({
    roomId, authorType: 'user', authorName: '我', text: clean, status: 'done',
    ...(scope ? { meta: { requestId: scope.requestId } } : {}),
  });
  await runner.stopsInProgress?.get(roomId)?.settled;
  const results = await Promise.all(roots.map(async (root) => {
    const out = await runner.taskRuntime.onResume({ taskRunId: root.id }).catch((err) => ({ ok: false, text: err?.message }));
    return { title: titleOf(root), ok: out?.ok === true, why: String(out?.text ?? '') };
  }));
  const done = results.filter((one) => one.ok);
  const failed = results.filter((one) => !one.ok);
  runner.store.appendMessage({
    roomId, authorType: 'system', authorName: '任务状态', status: 'done', meta: { via: 'user_resume' },
    text: [
      done.length ? `接着做${quote(done)}。` : '',
      failed.length ? `${quote(failed)}没能继续${failed[0].why ? `：${failed[0].why.slice(0, 120)}` : ''}。` : '',
    ].filter(Boolean).join('\n'),
  });
  if (scope) runner.requestLifecycle?.close?.(scope, null, 'answer');
  return { userMessage, bot, group: room.kind === 'group', resumed: done.length, scopeHandled: Boolean(scope) };
}

/** 房间里还有没被叫停的一轮在跑吗？正在退出的不算。 */
function isWorking(runner, roomId) {
  return [...runner.sessions].some(([key, entry]) => key.startsWith(`${roomId}:`)
    && entry.busy && !entry.compactingOnly && !entry.turnController?.signal?.aborted);
}

/**
 * 这个 Bot 自己没在忙时的「继续 / 停 / 取消 / 重来」：确实有东西可停、可续才接手，
 * 否则返回 null 按普通消息处理（「算了」也可能只是在回答 Bot 的问题）。
 *
 * @param {object} p 同 stopByMessage（不带 decision / roots）
 * @returns {Promise<object>|object|null}
 */
export function controlIdleTasks(runner, p) {
  const { room, bot, clean, attachments = [] } = p;
  const working = isWorking(runner, room.id);
  if (isResumeWord(clean) && !attachments.length) {
    const roots = working ? [] : stoppedByChat(runner, room.id);
    return roots.length ? resumeByMessage(runner, { ...p, roots }) : null;
  }
  const stop = stopDirective(clean);
  if (!stop) return null;
  const decision = { ...stop, decidedBy: 'rules' };
  if (working) {
    // 私聊里只有分身在干活、主会话闲着：同样是在叫停。其余忙碌情形由分流处理
    return room.kind !== 'group' && !runner.isBusy(room.id, bot.id) ? stopByMessage(runner, { ...p, decision }) : null;
  }
  // 私聊这边闲着、活在群里跑：说「停」指的就是它们
  const sent = stop.act === STOP_ACT.redo || isNeverMind(clean) ? [] : dispatchedRoots(runner, room.id);
  const roots = new Map([...waitingRoots(runner, room.id), ...sent].map((run) => [run.id, run]));
  // 已经停着的，只有「取消」「重来」「不要了，改做别的」才再动它
  if (stop.act !== STOP_ACT.stop && (stop.act !== STOP_ACT.replace || stop.cancel)) {
    for (const run of stoppedByChat(runner, room.id)) roots.set(run.id, run);
  }
  // 旁路正在答、答应过稍后自动重试、或者刚叫停的那步还没退干净：都是有东西可停，别把这个「停」当成新活
  const inRoom = ([key]) => key.startsWith(`${room.id}:`);
  const pending = runner.pendingDmReplacements?.has(room.id)
    || [...(runner.talkInflight ?? [])].some(inRoom) || retrySchedulerFor(runner).pending(room.id)
    || [...runner.sessions].some((one) => inRoom(one) && one[1].busy && !one[1].compactingOnly);
  return roots.size || pending ? stopByMessage(runner, { ...p, decision, roots: [...roots.values()] }) : null;
}
