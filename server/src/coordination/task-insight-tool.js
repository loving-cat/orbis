/**
 * 主控自然语言任务入口：进度查询 / 要求修订 / 叫停。
 *
 * 只读或薄提交，不新起 TaskRun：
 *   · 进度：读 TaskRunStore + 用户投影，回答当前事实，不取消/重建/加预算；
 *   · 修订：稳定操作身份（认证请求 → commandId）+ 既有命令应用事实 + request 结果收口，
 *     沿原 taskRunId 升一次 revision，保留旧成果待重验，不覆盖 TaskRun.request。
 */
import crypto from 'node:crypto';
import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { STATE, STATE_TEXT } from '../tasks/task-contract.js';
import { projectForUser } from '../tasks/task-projection.js';
import { remainingRuns } from '../tasks/task-budget.js';
import { projectTaskRun } from '../tasks/task-transport.js';
import { blockedDescendantsOf } from '../tasks/task-controls.js';
import { dispatchedRoots, roomsAtWork, stopForChief } from '../runner/stop-work.js';
import { teamStatus } from './team-status.js';

const text = (s) => ({ content: [{ type: 'text', text: s }] });
const error = (s) => ({ content: [{ type: 'text', text: s }], isError: true });

function roomTasks(taskRuns, roomId) {
  const scan = taskRuns.listAll?.();
  const all = scan?.taskRuns ?? scan ?? [];
  return all
    .filter((t) => t.origin?.roomId === roomId || t.owner?.departmentId === roomId)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function liveOf(list) {
  return list.filter((t) => t.state !== 'completed' && t.state !== 'cancelled');
}

/** 解析唯一目标：显式 id 优先；没有 id 且同 room 多目标时澄清，不按最新时间猜。分工属于它的总任务，不单独算一个目标。 */
function resolveTarget(taskRuns, roomId, explicitId) {
  const all = roomTasks(taskRuns, roomId);
  if (explicitId) {
    const found = all.find((t) => t.id === explicitId) ?? null;
    if (!found) return { ok: false, code: 'task_not_found', text: `房间内找不到任务 ${explicitId}` };
    return { ok: true, taskRun: found };
  }
  const roots = all.filter((t) => !t.parentTaskId);
  const live = liveOf(roots);
  if (live.length === 1) return { ok: true, taskRun: live[0] };
  if (live.length === 0 && roots.length === 1) return { ok: true, taskRun: roots[0] };
  if (live.length === 0 && roots.length === 0) return { ok: false, code: 'no_task', text: '这个会话里还没有任务。' };
  return {
    ok: false, code: 'ambiguous_task',
    text: '会话里有多项任务，指代不明确。请明确要处理哪一个：\n' + (live.length ? live : roots).slice(0, 8)
      .map((t) => `- ${t.id}：${String(t.goal?.requirement ?? '').slice(0, 40)}（${STATE_TEXT[t.state] ?? t.state}）`).join('\n'),
    candidates: live,
  };
}

const roomLabel = (room) => (room.kind === 'group' ? `「${room.name}」` : `和「${room.name}」的私聊`);
/** 别的会话里还有谁在跑：没有任务记录的群聊、私信派的活也算，不然主控以为都停了。 */
function elsewhere(runner, roomId, known = []) {
  const rooms = roomsAtWork(runner, roomId).filter((room) => !known.includes(room.id));
  return rooms.length ? `别处还有人在跑：${rooms.map(roomLabel).join('、')}。要停就把名字填进 task_stop 的 target。` : '';
}

function summary(run, { taskRuns, runner, store }) {
  const root = (run.rootTaskId && run.rootTaskId !== run.id) ? (taskRuns?.load?.(run.rootTaskId) ?? run) : run;
  const user = projectForUser(run) ?? {};
  const budget = root.budget ?? run.budget ?? {};
  const remaining = remainingRuns(budget);
  const ended = run.state === 'completed' || run.state === 'cancelled';
  const team = ended ? null : teamStatus({ runner, store, run });
  return [
    `任务 ${run.id}`,
    `状态：${run.state}（${user.stateText ?? run.state}）`,
    `版本：第 ${run.revision} 版`,
    `目标：${run.goal?.requirement ?? ''}`,
    `预算：已用 ${budget.usedRuns ?? 0}/${budget.maxRuns ?? '?'}，剩余 ${remaining}` + (root.id !== run.id ? '（共享根 ' + root.id + '）' : ''),
    ...(team ? [
      ...team.lines,
      team.running.length ? `现在有 ${team.running.length} 个人在跑：${team.running.join('、')}` : '现在没有人在跑',
      team.moving ? '仍在推进' : '已经停住，不会自己再动',
    ] : ['已结束']),
  ].join('\n');
}

/**
 * 稳定操作身份：requestId 只说明「哪一次用户请求」，同一次请求里对多个任务
 * （或父子任务）做控制时必须再带上**目标与状态**，否则会撞同一个 commandId，
 * 被命令服务判成「同一命令 ID 的内容不一致」（409 COMMAND_CONFLICT）。
 */
export function commandIdOf(scope, { type = '', taskRunId = '', revision = null, sequence = null } = {}) {
  const hash = crypto.createHash('sha256')
    .update([
      String(scope.requesterId), String(scope.requestId),
      String(type), String(taskRunId ?? ''), String(revision ?? ''), String(sequence ?? ''),
    ].join('\u0000'))
    .digest('hex');
  return ('rev_' + hash).slice(0, 54);
}

export function buildTaskInsightTools({ runner, store, roomId, botId, laneKey = null }) {
  const taskRuns = store.taskRuns;
  // 回执里的快照要给人看：负责人/参与者按 id 现查名字（历史数据里可能存的就是 id）。
  const nameOf = (botId) => store.getBot?.(botId)?.name ?? '';
  const currentScope = () => runner.currentRequestScope?.(roomId, botId) ?? null;
  const answerCurrent = (reason) => {
    const scope = currentScope();
    if (scope) runner.setRequestDecision?.(roomId, botId, scope, 'answer', { reason });
  };

  const statusTool = defineTool({
    name: 'task_status',
    label: '查看任务进度',
    promptSnippet: '查看任务板状态（谁在做什么 / 卡在哪 / 需要你拍板的）。',
    description: '用户问“进度怎样/做到哪了/谁还在跑”时，读取这个会话里原任务的权威状态，以及每个人现在在不在跑。只读，不取消、不重建、不追加预算。',
    parameters: Type.Object({
      taskRunId: Type.Optional(Type.String({ description: '明确指定的任务 id；不填 = 这个会话里还没结束的全部' })),
    }),
    execute: async (_id, params) => {
      const target = resolveTarget(taskRuns, roomId, params?.taskRunId?.trim() || null);
      const shown = (target.ok ? [target.taskRun] : target.candidates ?? []).slice(0, 5);
      answerCurrent(shown.length ? 'task_status' : 'task_status_none');
      return text([
        ...(shown.length ? shown.map((run) => summary(run, { taskRuns, runner, store })) : [target.text]),
        elsewhere(runner, roomId, shown.map((run) => run.owner?.departmentId)),
      ].filter(Boolean).join('\n\n'));
    },
  });

  const reviseTool = defineTool({
    name: 'task_revise',
    label: '修改原任务要求',
    description: '用户补充或改变原任务要求时，沿原任务升一个版本（不新起任务）。必须明确目标任务；同一次用户请求重试不会重复升版。',
    parameters: Type.Object({
      taskRunId: Type.Optional(Type.String({ description: '明确指定的任务 id；不填且会话只有一个目标时自动定位' })),
      requirement: Type.Optional(Type.String({ description: '修改后的完整目标要求' })),
      scope: Type.Optional(Type.String({ description: '修改后的范围/边界' })),
      deliverables: Type.Optional(Type.Array(Type.String(), { description: '修改后的交付物清单' })),
      verification: Type.Optional(Type.Array(Type.Object({
        id: Type.Optional(Type.String()),
        kind: Type.Union([
          Type.Literal('artifact'), Type.Literal('format'), Type.Literal('count'),
          Type.Literal('test'), Type.Literal('receipt'), Type.Literal('expert'),
        ]),
        description: Type.String(),
        spec: Type.Optional(Type.Any()),
        required: Type.Optional(Type.Boolean()),
      }), { description: '修改后的验收条件' })),
      expectedRevision: Type.Optional(Type.Integer({ description: '用户看到的目标版本；不填则用当前版本' })),
      reason: Type.Optional(Type.String({ description: '修改原因（给任务记录用）' })),
    }),
    execute: async (_id, params) => {
      const scope = currentScope();
      if (!scope) return error('这次修改没有用户请求身份，不能安全地生成可重试操作。');
      const commands = runner.taskCommands;
      if (!commands?.handle) return error('任务命令服务未就绪，不能安全改版。');
      const target = resolveTarget(taskRuns, roomId, params?.taskRunId?.trim() || null);
      if (!target.ok) return error(target.text);
      const task = target.taskRun;
      // ★ 改版用「目标 + 请求」生成稳定 ID，**不含** revision/sequence：
      //   改版成功本身就会让版本推进，若把 revision 放进 ID，"回执丢失后重试"
      //   会被当成新命令 → 重复升版。这里必须走强回放。
      const commandId = commandIdOf(scope, { type: 'revision', taskRunId: task.id });
      const requesterId = scope.requesterId;
      const runCommand = async (taskRunId, envelope) => commands.handle({
        taskRunId,
        body: {
          commandId, type: 'revision',
          expectedRevision: envelope.expectedRevision,
          goal: envelope.goal,
          reason: envelope.reason,
          deferNotify: envelope.deferNotify === true,
        },
        device: { id: requesterId },
        findRun: (id) => store.taskRuns.read(id)?.taskRun ?? null,
        snapshotOf: (run) => projectTaskRun(run, { nameOf }),
      });

      // 重放：先读原操作信封与应用事实，不按当前版本/当前 Goal 重新解释
      let existing = null;
      try { existing = commands.getCommand?.(requesterId, commandId) ?? null; } catch {}
      if (existing?.status === 'corrupt') return error('原修改操作回执损坏，不能重试（未重新改版）。');
      if (existing?.status === 'ok') {
        const record = existing.command;
        const envelope = record?.envelope ?? {};
        if (!record?.taskRunId || !envelope.goal || !Number.isInteger(envelope.expectedRevision)) {
          return error('原修改操作信封不完整，不能重试（未重新改版）。');
        }
        const out = await runCommand(record.taskRunId, envelope);
        if (!out || out.status >= 400) {
          const code = out?.body?.code ?? 'UNKNOWN';
          const suffix = code === 'COMMAND_INDETERMINATE' ? '原操作可能已生效但无法确认，请查任务当前版本，未再次改版。' : (out?.body?.text ?? '改版未生效');
          return error(suffix);
        }
        answerCurrent('task_revised');
        runner.queueAdmittedTask?.(record.taskRunId);
        const replay = out.body?.replayed === true;
        return text(replay
          ? '同一次修改请求已经生效过，本次按原操作事实回放，没有再次升版。'
          : '已沿原任务升到新版本；旧成果保留待重新核验，新目标继续推进。');
      }

      // 首次：冻结目标任务、原版本与完整修改方案，之后交给命令服务持久
      if (task.state === 'completed' || task.state === 'cancelled') {
        return error(`任务 ${task.id} 已${task.state === 'completed' ? '完成' : '取消'}，不能直接改版。`);
      }
      const expectedRevision = params?.expectedRevision ?? task.revision;
      if (!Number.isInteger(expectedRevision) || expectedRevision !== task.revision) {
        return error(`目标版本已变化（当前第 ${task.revision} 版），请基于最新版本重新确认修改。`);
      }
      const patch = {};
      if (typeof params?.requirement === 'string' && params.requirement.trim()) patch.requirement = params.requirement.trim();
      if (typeof params?.scope === 'string' && params.scope.trim()) patch.scope = params.scope.trim();
      if (Array.isArray(params?.deliverables) && params.deliverables.length) patch.deliverables = params.deliverables;
      if (Array.isArray(params?.verification) && params.verification.length) patch.verification = params.verification;
      if (!Object.keys(patch).length) return error('没有提供要修改的目标字段。');
      const goal = { ...(task.goal ?? {}), ...patch };
      const envelope = { expectedRevision, goal, reason: params?.reason ?? '用户补充/修改要求', deferNotify: true };
      const out = await runCommand(task.id, envelope);
      if (!out || out.status >= 400) {
        return error(`改版未生效：${out?.body?.text ?? out?.body?.code ?? '未知错误'}`);
      }
      answerCurrent('task_revised');
      runner.queueAdmittedTask?.(task.id);
      return text(`已沿原任务 ${task.id} 升到第 ${out.body?.taskRun?.revision ?? task.revision + 1} 版；旧成果保留待重新核验，新目标继续推进。`);
    },
  });

  const unblockTool = defineTool({
    name: 'task_unblock',
    label: '让任务接着做',
    description:
      '任务「受阻」后外部原因已消失、或你已确认可以继续，以及任务被叫停后用户说可以接着做时，用这个'
      + '让它按原目标继续推进，不要另外再派一遍。不改目标、不绕过验收、不动预算。'
      + '如果用户要求换目标，用 task_revise；要停下或不要了，用 task_stop。',
    parameters: Type.Object({
      taskRunId: Type.Optional(Type.String({ description: '明确指定的任务 id；不填且会话只有一个目标时自动定位' })),
      reason: Type.Optional(Type.String({ description: '为什么可以继续（给任务记录用）' })),
    }),
    execute: async (_id, params) => {
      const scope = currentScope();
      if (!scope) return error('这次操作没有用户请求身份，不能安全地生成可重试操作。');
      const commands = runner.taskCommands;
      if (!commands?.handle) return error('任务命令服务未就绪，不能安全解除阻塞。');
      const target = resolveTarget(taskRuns, roomId, params?.taskRunId?.trim() || null);
      if (!target.ok) return error(target.text);
      const task = target.taskRun;
      // ★ 父任务没 blocked、但子任务困住时也要允许解除（级联解除在命令侧完成）。
      const type = task.state === 'paused_user' ? 'resume' : 'unblock';
      if (type === 'unblock' && task.state !== 'blocked' && !task.flags?.blockedAt
          && !blockedDescendantsOf(taskRuns, task).length) {
        return text('任务当前没有受阻，不需要解除。');
      }
      const commandId = commandIdOf(scope, {
        type, taskRunId: task.id, revision: task.revision, sequence: task.sequence,
      });
      const out = await commands.handle({
        taskRunId: task.id,
        body: {
          commandId,
          type,
          expectedRevision: task.revision,
          reason: String(params?.reason ?? '已确认可以继续').slice(0, 200),
        },
        device: { id: scope.requesterId },
        findRun: (id) => store.taskRuns.read(id)?.taskRun ?? null,
        snapshotOf: (run) => projectTaskRun(run, { nameOf }),
      });
      if (!out || out.status >= 400) {
        return error((type === 'resume' ? '没能接着做：' : '解除阻塞未生效：') + (out?.body?.text ?? out?.body?.code ?? '未知错误'));
      }
      answerCurrent('task_unblocked');
      runner.queueAdmittedTask?.(task.id);
      return text(out.body?.replayed === true
        ? '同一次请求已经生效过，本次按原操作回放，没有重复执行。'
        : (type === 'resume' ? '任务 ' + task.id + ' 已经接着做了' : '已解除任务 ' + task.id + ' 的阻塞')
          + '，它会按原目标继续推进；完成与否仍由验收决定。');
    },
  });

  const extendTool = defineTool({
    name: 'task_extend_budget',
    label: '追加任务额度',
    description:
      '用户要求「再加几次额度 / 让它继续跑」时，给任务追加执行次数。'
      + '额度只在根任务上加一次，共享这个根的所有任务都会恢复；已用次数不会清零。'
      + '不接受负数和 0。',
    parameters: Type.Object({
      taskRunId: Type.Optional(Type.String({ description: '明确指定的任务 id；不填且会话只有一个目标时自动定位' })),
      extraRuns: Type.Integer({ description: '要增加多少次执行（正整数）' }),
      reason: Type.Optional(Type.String({ description: '为什么加（给任务记录用）' })),
    }),
    execute: async (_id, params) => {
      const scope = currentScope();
      if (!scope) return error('这次操作没有用户请求身份，不能安全地生成可重试操作。');
      const commands = runner.taskCommands;
      if (!commands?.handle) return error('任务命令服务未就绪，不能安全追加额度。');
      const extra = Number(params?.extraRuns ?? 0);
      if (!Number.isInteger(extra) || extra <= 0) return error('追加额度必须是正整数。');
      const target = resolveTarget(taskRuns, roomId, params?.taskRunId?.trim() || null);
      if (!target.ok) return error(target.text);
      const task = target.taskRun;
      if (task.state === 'completed' || task.state === 'cancelled') {
        return error('任务已结束，不能再追加额度。');
      }
      const commandId = commandIdOf(scope, {
        type: 'extend', taskRunId: task.id, revision: task.revision, sequence: task.sequence,
      });
      const out = await commands.handle({
        taskRunId: task.id,
        body: {
          commandId,
          type: 'extend',
          expectedRevision: task.revision,
          extraRuns: extra,
          reason: String(params?.reason ?? '用户追加额度').slice(0, 200),
        },
        device: { id: scope.requesterId },
        findRun: (id) => store.taskRuns.read(id)?.taskRun ?? null,
        snapshotOf: (run) => projectTaskRun(run, { nameOf }),
      });
      if (!out || out.status >= 400) {
        return error('追加额度未生效：' + (out?.body?.text ?? out?.body?.code ?? '未知错误'));
      }
      answerCurrent('task_budget_extended');
      runner.queueAdmittedTask?.(task.id);
      const budget = out.body?.taskRun?.budget;
      return text(out.body?.replayed === true
        ? '同一次追加请求已经生效过，本次按原操作回放，没有重复加额度。'
        : '已为任务 ' + task.id + ' 追加 ' + extra + ' 次额度'
          + (budget?.maxRuns != null ? '（当前上限 ' + budget.maxRuns + '，已用 ' + (budget.usedRuns ?? 0) + '）' : '')
          + '。原目标不变，继续按既有验收推进。');
    },
  });

  const stopTool = defineTool({
    name: 'task_stop',
    label: '停下任务',
    promptSnippet: '用户要停、要取消时用：真的让正在跑的人停下，并告诉你停了哪些。',
    description:
      '用户说停、别做了、先别跑、不要了时用它。会让正在跑的成员真的停下，返回每一件的结果；在群里发消息劝停没有用。'
      + '默认只是停下，用户说「继续」还能接着做；用户明说取消、不要了才填 cancel=true。',
    parameters: Type.Object({
      target: Type.Optional(Type.String({ description: '要停哪个：任务 id，或者部门 / Bot 的名字或 id。不填 = 从这个会话派出去、还在推进的全部任务' })),
      cancel: Type.Optional(Type.Boolean({ description: 'true = 取消，不能再继续' })),
    }),
    execute: async (_id, params) => {
      if (runner.isSummaryTurn?.(roomId, botId)) return error('现在是汇总交卷，用户没有说要停。');
      const wanted = String(params?.target ?? '').replace(/[「」]/g, '').trim();
      const cancel = params?.cancel === true;
      const found = wanted ? taskRuns.read(wanted) : null;
      const task = found?.status === 'found' ? found.taskRun : null;
      const named = wanted && !task ? Object.values(store.state?.rooms ?? {}).filter((room) => room.id !== roomId
        && [room.id, room.name, room.kind === 'dm' ? room.botIds?.[0] : null].includes(wanted)) : [];
      if (named.length > 1) return error(`有 ${named.length} 个会话都叫「${wanted}」，请用 id：${named.map((room) => `${roomLabel(room)} ${room.id}`).join('、')}`);
      if (wanted && !task && !named.length) return error(`找不到「${wanted}」：要填任务 id，或者部门 / Bot 的名字或 id。`);
      if (task && !liveOf([task]).length) return text('这个任务已经结束了，不用停。');
      const root = task ? taskRuns.load(task.rootTaskId ?? task.id) ?? task : null;
      const mine = runner.currentTaskContext?.(roomId, botId, laneKey)?.taskRunId;
      if (root && mine && [root.id, task.id].includes(taskRuns.load(mine)?.rootTaskId ?? mine)) {
        return error('这就是你正在做的这件事，不用停别人：不做了就直接告诉用户。');
      }
      const out = await stopForChief(runner, roomId, {
        cancel, ...(named.length ? { otherRoomId: named[0].id } : { roots: root ? [root] : dispatchedRoots(runner, roomId) }),
      });
      answerCurrent('task_stopped');
      const still = elsewhere(runner, roomId);
      if (!out.aborted) {
        return text([wanted ? `「${wanted}」现在没有人在干活，不用停。` : '从这个会话派出去的任务，现在都没有在推进，不用停。', still].filter(Boolean).join('\n'));
      }
      const paused = out.tasks.filter((one) => one.state === STATE.paused_user);
      return text([
        out.tasks.length ? '每一件的结果：' : `「${wanted}」里正在说的都停下了。`,
        ...out.tasks.map((one) => `- 「${one.title}」（${store.getRoom(one.roomId)?.name ?? '本会话'}，${one.id}）：${one.why || STATE_TEXT[one.state] || one.state}`),
        out.left.length ? `${out.left.join('、')}手上那一步还没退出，可能还在跑，过一会儿用 task_status 再看一次。` : '',
        still || (out.left.length ? '' : '现在没有人在跑了。'),
        cancel && paused.length ? '还没有取消：好几件时先都停下，要取消哪件就填它的任务 id 再来一次。' : '',
        paused.length ? '用户说「继续」就能接着做。' : '',
      ].filter(Boolean).join('\n'));
    },
  });

  return [statusTool, reviseTool, unblockTool, extendTool, stopTool];
}
