/**
 * 旁路看到的工作台：开口前才看，答完再核对一次。
 *
 * 为什么：以前消息一到就把快照拼成字符串。旁路要等槽位、等上一问答完、等模型，
 * 说出口时活可能早就交了，用户听到的还是「还在做」。
 *
 *   first     消息到达那一刻的样子，只给分流用（在忙什么、哪条气泡）；
 *   prompt()  真要答的时候再看一遍：还在跑的、问的时候在跑现在已经结束的，分开写；
 *   changed() 答完核对：刚才当成在跑的，有没有已经结束的；
 *   plain()   不靠模型也能照实说的一句。
 */
import { shells } from '../shells.js';
import {
  buildGroupWorkSnapshot, buildLiveWorkSnapshot, formatGroupWorkSnapshotPrompt, formatLiveWorkSnapshotPrompt, formatWorkLines, sayWork,
} from '../live-work-snapshot.js';
import { STATE, STATE_TEXT } from '../tasks/task-contract.js';
import { artifactRefs } from '../tasks/task-dag.js';
import { waitingRounds } from './round-queue.js';
import { readRun, sessionKey } from './runner-utils.js';
import { parseLaneKey } from './session-lanes.js';

/** 受管任务两段之间没人占着会话，但会自己接着跑：还算在做。 */
const GOING = new Set([STATE.queued, STATE.running, STATE.verifying, STATE.waiting_dependency]);
const TURN_ENDED = { done: '已经做完', error: '没做成', aborted: '被停下了' };

function laneSnapshot(runner, roomId, botId, entry) {
  const activeShells = shells.list({ roomId })
    .filter((s) => s.running)
    .slice(0, 3)
    .map((s) => ({ id: s.id, command: s.command, running: s.running, tail: shells.output(s.id) ?? '' }));
  return buildLiveWorkSnapshot({
    roomId,
    botId,
    botName: runner.store.getBot(botId)?.name ?? botId,
    goalText: entry?.goalText ?? '',
    workMsgId: entry?.liveMsgId ?? null,
    workStartedAt: entry?.startedAt ?? 0,
    nowMs: Date.now(),
    recentSteps: entry?.liveSteps ?? [],
    draftText: typeof entry?.liveDraft === 'function' ? entry.liveDraft() : '',
    activeShells,
    sideNotes: entry?.turnAmends ?? [],
    activeTaskRun: readRun(runner, entry?.managedContext?.taskRunId),
  });
}

/** 这一轮最后写在哪条气泡上：用户插话时会换条，顺着往下找。 */
function lastBubble(runner, roomId, msgId) {
  let msg = msgId ? runner.store.getMessage(roomId, msgId) : null;
  const list = msg ? runner.store.listMessages(roomId, { limit: 200 }) : [];
  for (let next = msg; next; next = list.find((one) => one.meta?.continuedFrom === msg.id)) msg = next;
  return msg;
}

/** 一段活现在怎样：going 还在做；否则 state 是怎么结束的，result 是留下了什么。 */
function stateOf(runner, roomId, job) {
  if (job.taskRunId) {
    const run = readRun(runner, job.taskRunId);
    const state = STATE_TEXT[run?.state] ?? '已经不在了';
    if (GOING.has(run?.state)) return { going: true, state };
    return { state, result: run?.state === STATE.blocked ? run.flags?.blockedReason : artifactRefs(run).join('、') };
  }
  if (job.entry.busy && job.entry.originTurnKey === job.key) return { going: true, state: '正在做' };
  const msg = lastBubble(runner, roomId, job.msgId);
  // 一段跑满了，系统会自动接着跑下一段（没留下正文的那条气泡会撤掉）
  if (!msg || msg.meta?.continuing) return { going: true, state: '这一段刚跑完，马上接着做' };
  return { state: TURN_ENDED[msg.status] ?? '已经做完', result: msg.status === 'error' ? msg.error : msg.text };
}

/**
 * @param {object} runner
 * @param {object} room
 * @param {string} botId 私聊看这个 Bot 的主会话；群里看所有在忙的成员
 */
export function liveView(runner, room, botId) {
  const roomId = room.id;
  const group = room.kind === 'group';
  /** 见过在跑的每一段活：受管的认任务，普通的认这一轮。 */
  const seen = new Map();
  let shown = [];

  /** 现在占着会话的，一条泳道一份快照。 */
  const look = () => {
    const lanes = group
      ? [...runner.sessions].map(([key, entry]) => ({ ...parseLaneKey(key), entry }))
        .filter((lane) => lane.roomId === roomId && room.botIds.includes(lane.botId))
      : [{ botId, entry: runner.sessions.get(sessionKey(roomId, botId)) }];
    return lanes.filter(({ entry }) => entry?.busy && !entry.compactingOnly).map((lane) => {
      const { entry } = lane;
      const taskRunId = entry.managedContext?.taskRunId ?? null;
      const key = taskRunId ?? entry.originTurnKey;
      const who = group ? runner.store.getBot(lane.botId)?.name ?? '' : '';
      // 群里普通一轮的 goalText 是拼好的整段上下文，拿来当名字没法看
      const title = taskRunId ? readRun(runner, taskRunId)?.goal?.requirement : group ? '' : entry.goalText;
      if (key) seen.set(key, { key, taskRunId, entry, who, title, msgId: entry.liveMsgId });
      return { key, snapshot: laneSnapshot(runner, roomId, lane.botId, entry) };
    });
  };
  const describe = (job) => ({ ...job, ...stateOf(runner, roomId, job) });

  const now = look();
  return {
    first: now[0]?.snapshot ?? null,
    prompt() {
      const lanes = look();
      const busy = new Set(lanes.map((lane) => lane.key));
      const others = [...seen.values()].filter((job) => !busy.has(job.key)).map(describe);
      shown = [...seen.values()].filter((job) => busy.has(job.key) || others.some((one) => one.key === job.key && one.going));
      const head = group
        ? formatGroupWorkSnapshotPrompt(buildGroupWorkSnapshot({
          roomName: room.name ?? roomId,
          leadName: runner.store.getBot(room.leadBotId)?.name ?? '',
          memberSnapshots: lanes.map((lane) => lane.snapshot),
          queuedCount: (runner.roundQueue.has(roomId) ? 1 : 0) + waitingRounds(runner, roomId).length,
        }))
        : formatLiveWorkSnapshotPrompt(lanes[0]?.snapshot) || '【实时工作台快照（只读）】现在没有占着会话在跑的活。';
      return [head, formatWorkLines(others)].filter(Boolean).join('\n');
    },
    changed: () => shown.some((job) => !stateOf(runner, roomId, job).going),
    plain: () => sayWork([...seen.values()].map(describe)),
  };
}
