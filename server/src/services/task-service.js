/** 任务服务。入口提供可信身份，服务统一校验、串行接单、恢复交接并投影本人的任务。 */
import { createHash } from 'node:crypto';
import { newId } from '../util.js';
import { admissionBudget, resumeAdmission } from '../coordination/task-admission.js';
import { resolveAutonomy } from '../tasks/task-autonomy.js';
import { createTaskRun } from '../tasks/task-run-factory.js';
import { resolveCriticMode, CRITIC_MODE } from '../tasks/task-critic.js';
import { isTerminal } from '../tasks/task-contract.js';
import { collectTrustedEvidence } from '../tasks/task-verification.js';
import { taskStatus, taskView } from '../tasks/task-result.js';
import { taskQuery } from '../tasks/task-run-query.js';
import { readRequestOwner } from '../tasks/task-request-owner.js';

const STATUS = {
  E_INVALID: 400, E_PERMISSION: 403, E_ROOM: 403, E_NOT_FOUND: 404,
  E_KEY_CONFLICT: 409, E_STATE: 409, E_LIMIT: 429, E_INTERNAL: 500,
};
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const EXT_ID = /^[a-z][a-z0-9-]{1,23}$/;
const validId = id => typeof id === 'string' && ID.test(id);
const retry = () => fail('E_INTERNAL', '任务记录暂时无法读写，请稍后用相同编号重试');
const missing = () => fail('E_NOT_FOUND', '找不到任务');
const conflict = () => fail('E_KEY_CONFLICT', '这个编号已对应其他任务内容，请换一个编号');
const issued = Symbol('task error');

function fail(code, message) {
  throw Object.assign(new Error(message), {
    [issued]: true, code, status: STATUS[code], retryable: code === 'E_INTERNAL' || code === 'E_LIMIT',
  });
}

function identity(caller) {
  const id = caller?.requesterId;
  const source = caller?.source;
  if (source?.kind === 'sdk' && id === 'sdk') return { requesterId: id, source: { kind: 'sdk' } };
  if (source?.kind === 'client' && validId(id) && id !== 'sdk' && !id.startsWith('ext_')) {
    return { requesterId: id, source: { kind: 'client' } };
  }
  if (source?.kind !== 'extension' || typeof source.id !== 'string' || !EXT_ID.test(source.id)
      || id !== 'ext_' + source.id || !Array.isArray(caller.rooms)) {
    fail('E_PERMISSION', '没有可用的任务身份');
  }
  const name = typeof source.name === 'string' ? source.name.trim() : '';
  if (!name || /[\r\n]/.test(name)) fail('E_PERMISSION', '扩展名称无效');
  const { maxOpen = 3, maxRuns = 30 } = caller;
  if (![maxOpen, maxRuns].every(n => Number.isSafeInteger(n) && n > 0)) fail('E_PERMISSION', '扩展额度无效');
  return { requesterId: id, source: { kind: 'extension', id: source.id, name },
    rooms: new Set(caller.rooms), maxOpen, maxRuns: Math.min(30, maxRuns) };
}

function parseInput(input) {
  const { key, roomId, title, detail = '', deliverables = [], acceptance = [] } = input ?? {};
  if (!validId(key)) fail('E_INVALID', 'key 需要 1 到 80 个英文字母、数字、短横线或下划线');
  if (!validId(roomId)) fail('E_INVALID', '需要有效的会话编号');
  if (typeof title !== 'string' || !title.trim() || /[\r\n\u2028\u2029]/.test(title) || title.length > 200) {
    fail('E_INVALID', '标题应为一行，不能为空或超过 200 字');
  }
  if (typeof detail !== 'string' || detail.length > 2000) fail('E_INVALID', '说明应为不超过 2000 字的文本');
  function texts(value, size, label) {
    if (!Array.isArray(value) || value.length > 20) fail('E_INVALID', label + '最多 20 条');
    return Array.from(value, item => {
      if (typeof item !== 'string' || !item.trim() || item.length > size) {
        fail('E_INVALID', label + '每条必须是非空文本且不超过 ' + size + ' 字');
      }
      return item;
    });
  }
  const files = texts(deliverables, 300, '交付物');
  const checks = texts(acceptance, 500, '验收条件');
  const fingerprint = createHash('sha256').update(JSON.stringify([key, roomId, title, detail, files, checks])).digest('hex');
  return { key, roomId, fingerprint, defaultAcceptance: !checks.length, goal: {
    requirement: title, scope: detail, deliverables: files,
    verification: (checks.length ? checks : ['已按要求交付']).map((description, i) =>
      ({ id: 'vc' + (i + 1), kind: 'expert', description, required: true })),
  } };
}

/** 2.1.5 的手建任务只指纹化标题前缀。必须再比对旧版实际保存的全量输入。 */
function sameLegacyInput(task, spec, who) {
  if (task.source || who.source.kind !== 'client' || task.admission?.mode !== 'user_task'
      || task.revision !== 1 || !spec.defaultAcceptance || task.origin?.roomId !== spec.roomId) return false;
  const goal = task.goal;
  const title = spec.goal.requirement.trim();
  return task.request.fingerprint === 'user_' + spec.roomId + '_' + title.slice(0, 120)
    && goal?.requirement === title && (goal.scope ?? '') === spec.goal.scope.trim()
    && JSON.stringify(goal.deliverables ?? []) === JSON.stringify(spec.goal.deliverables.map(s => s.trim()))
    && goal.verification?.length === 1 && goal.verification[0].kind === 'expert'
    && goal.verification[0].description === '负责人确认已按要求交付';
}

function visible(who, run) {
  if (who.source.kind === 'client') return true;
  if (run.parentTaskId || run.request?.requesterId !== who.requesterId || run.source?.kind !== who.source.kind) return false;
  return !who.rooms || (run.source.id === who.source.id && who.rooms.has(run.origin?.roomId));
}

function leadOf(store, room) {
  const botId = room?.kind === 'dm' ? room.botIds?.[0] : room?.kind === 'group' ? room.leadBotId : null;
  return botId && room.botIds?.includes(botId) && store.getBot(botId) ? botId : null;
}

export function createTaskService({ store, taskRuns, runtime, access, clock = Date.now, isClosed = () => false }) {
  const queues = new Map();
  const subscriptions = new Set();
  let disposed = false;
  function alive() {
    if (disposed || isClosed()) fail('E_STATE', '任务服务已关闭');
  }
  function callerOf(caller) { alive(); return identity(caller); }

  // 跨越排队或异步通知后重新核对宿主给出的授权，但不得把旧请求换绑为新主体。
  function refresh(who, caller) {
    const current = callerOf(caller);
    if (current.requesterId !== who.requesterId || current.source.kind !== who.source.kind) {
      fail('E_PERMISSION', '任务身份已变更');
    }
    return current;
  }

  function serial(id, fn) {
    const previous = queues.get(id) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      alive();
      try { return await fn(); } catch (err) {
        if (err?.[issued]) throw err;
        retry();
      }
    });
    queues.set(id, run);
    return run.finally(() => { if (queues.get(id) === run) queues.delete(id); });
  }

  function load(who, id) {
    if (!validId(id)) missing();
    const record = taskRuns.read(id);
    if (record?.status === 'missing') missing();
    if (record?.status !== 'found') {
      if (who.source.kind === 'client' || (!taskRuns.memory && taskRuns.dir
          && readRequestOwner(taskRuns.dir, id)?.requesterId === who.requesterId)) retry();
      missing();
    }
    if (!visible(who, record.taskRun)) missing();
    return record.taskRun;
  }

  function get(caller, id) {
    const who = callerOf(caller);
    const run = load(who, id);
    if (run.state !== 'completed' || !run.delivery) return taskView(run);
    const ids = run.progress?.verifiedRefs ?? run.delivery.artifacts ?? collectTrustedEvidence(run, { taskRuns,
      describe: access?.describe, workspace: access?.workspace }).entries.map(e => e.ref);
    const metadata = new Map();
    for (const ref of ids) {
      if (!metadata.has(ref)) metadata.set(ref, access?.describe?.(ref) ?? null);
    }
    return taskView(run, { metadata, local: who.source.kind === 'sdk' });
  }

  function list(caller, options = {}) {
    const who = callerOf(caller);
    if (!options || typeof options !== 'object' || Array.isArray(options)) fail('E_INVALID', '列表选项必须是对象');
    const { open = false, limit = 50 } = options;
    if (typeof open !== 'boolean') fail('E_INVALID', 'open 必须是布尔值');
    if (!Number.isInteger(limit) || limit < 1) fail('E_INVALID', 'limit 必须为正整数');
    const index = taskQuery(taskRuns);
    if (!index.listed) retry();
    return [...index.taskRuns, ...(index.lost ?? []).map(run => ({ ...run, scanIssue: true }))]
      .filter(r => !r.parentTaskId && visible(who, r) && (!open || taskStatus(r).phase !== 'done'))
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .slice(0, Math.min(50, limit)).map(run => taskView(run));
  }

  function rooms(caller) {
    const who = callerOf(caller);
    return store.listRooms().flatMap(room => {
      if (who.rooms && !who.rooms.has(room.id)) return [];
      const leadBotId = leadOf(store, room);
      if (!leadBotId) return [];
      return [{ roomId: room.id, name: room.name || store.getBot(leadBotId).name, leadBotId }];
    });
  }

  function onChange(caller, fn) {
    const who = callerOf(caller);
    if (typeof fn !== 'function') fail('E_INVALID', '需要监听函数');
    const sub = { who, caller, fn, seen: new Map() };
    subscriptions.add(sub);
    return () => subscriptions.delete(sub);
  }

  function observe(run) {
    if (disposed || isClosed() || !run || run.parentTaskId || !subscriptions.size) return;
    const { phase, state } = taskStatus(run);
    const status = phase + '/' + state;
    for (const sub of subscriptions) {
      let current;
      try { current = refresh(sub.who, sub.caller); } catch { subscriptions.delete(sub); continue; }
      if (!visible(current, run) || sub.seen.get(run.id) === status) continue;
      sub.seen.set(run.id, status);
      const event = { id: run.id, key: run.key ?? run.requestId, phase, state };
      try { Promise.resolve(sub.fn(event)).catch(() => {}); } catch { /* 监听方不能打断写盘 */ }
    }
  }

  function checkRoom(who, roomId) {
    const room = store.getRoom(roomId);
    if ((who.rooms && !who.rooms.has(roomId)) || !leadOf(store, room)) fail('E_ROOM', '会话不可用或没有获准的负责人');
    if (room.kind === 'dm' && resolveCriticMode() === CRITIC_MODE.off) {
      fail('E_STATE', '私聊任务需要独立复核，请启用独立复核后再提交');
    }
    return room;
  }

  function checkQuota(who) {
    if (!who.maxOpen) return;
    const view = taskQuery(taskRuns);
    if (!view.listed) retry();
    for (const issue of view.problems) {
      if (issue.rootId !== issue.id) continue;
      const owner = taskRuns.dir && !taskRuns.memory && readRequestOwner(taskRuns.dir, issue.id);
      // 升级前损坏且没有归属的记录不能占住每个扩展的名额。
      if (owner?.requesterId === who.requesterId) retry();
    }
    const open = view.taskRuns.filter(r => !r.parentTaskId && r.request?.requesterId === who.requesterId
      && taskStatus(r).phase !== 'done');
    if (open.length >= who.maxOpen) fail('E_LIMIT', '同时未完成的任务数量已达上限');
  }

  async function enqueue(who, spec, legacy = false) {
    const { requesterId, source } = who;
    const { key: requestId, fingerprint, goal, roomId } = spec;
    const existing = taskRuns.findByRequest(requesterId, requestId);
    if (existing.status === 'indeterminate') retry();
    let task = existing.taskRun;
    const duplicate = Boolean(task);
    if (task) {
      if (!visible(who, task)) missing();
      if (task.request.fingerprint !== fingerprint && !sameLegacyInput(task, spec, who)) conflict();
      if (isTerminal(task.state)) {
        if (task.state === 'completed' && !task.delivery) runtime.supervisor.notify(task.id);
        return { task, duplicate };
      }
      checkRoom(who, roomId);
    } else {
      const room = checkRoom(who, roomId);
      checkQuota(who);
      const at = clock();
      const route = room.kind === 'group' ? 'existing' : 'direct';
      const routeSpec = { route, execute: true, createOnly: false,
        ...(route === 'existing' ? { departmentId: roomId } : {}) };
      const budget = admissionBudget(process.env, store.explicitGroupLimits?.());
      if (who.maxRuns) budget.maxRuns = Math.min(budget.maxRuns ?? Infinity, who.maxRuns);
      const autonomy = resolveAutonomy(goal.requirement);
      const built = createTaskRun({
        id: newId('tr_'), requestId, requesterId, goal, budget, at,
        origin: { roomId, messageId: null, requesterId },
        autonomous: autonomy.autonomous, autonomyReason: autonomy.reason,
      });
      if (!built.ok) fail('E_INVALID', built.text);
      const admission = {
        status: 'pending_handoff', requesterId, requestId, fingerprint, roomId, revision: 1,
        operationId: newId('hop_'), route, routeSpec, createOnly: false, execute: true, mode: 'user_task', at,
      };
      const accepted = await taskRuns.acceptRequest({ requesterId, requestId, fingerprint, at,
        build: () => ({ ...built.taskRun, admission, ...(legacy ? {} : { source, key: requestId }) }) });
      if (accepted.code === 'request_conflict') conflict();
      if (!accepted.ok) retry();
      task = accepted.taskRun;
      if (!visible(who, task)) missing();
      observe(task);
    }
    alive();
    if (task.admission?.status !== 'done') {
      const out = await resumeAdmission({ store, taskRuns, taskRun: task, clock });
      if (!out?.ok) retry();
      task = load(who, task.id);
    }
    alive();
    if (!isTerminal(task.state)) runtime.supervisor.notify(task.id);
    return { task, duplicate };
  }

  async function submit(caller, input) {
    const who = callerOf(caller);
    const spec = parseInput(input);
    return serial(who.requesterId, async () => {
      const { task } = await enqueue(refresh(who, caller), spec);
      if (!visible(refresh(who, caller), task)) missing();
      return taskView(task);
    });
  }

  // 既有内部轮次使用已经校验过的目标，保持没有 source 的历史提示与验收类型。
  async function submitLegacy({ requesterId, requestId, roomId, goal, fingerprint }) {
    try {
      const who = callerOf({ requesterId, source: { kind: 'client' } });
      const { task, duplicate } = await serial(requesterId,
        () => enqueue(who, { key: requestId, roomId, goal, fingerprint }, true));
      return { ok: true, taskRunId: task.id, duplicate, leadBotId: task.owner?.leadBotId };
    } catch (err) { return { ok: false, code: err.code, text: err.message }; }
  }

  async function cancel(caller, id, reason = '用户取消') {
    const who = callerOf(caller);
    if (typeof reason !== 'string') fail('E_INVALID', '取消原因必须是文字');
    return serial(who.requesterId, async () => {
      const task = load(refresh(who, caller), id);
      if (task.state === 'cancelled') return taskView(task);
      if (task.state === 'completed') fail('E_STATE', '已完成的任务不能取消');
      const out = await runtime.onCancel({ taskRunId: id, reason });
      const after = load(refresh(who, caller), id);
      if (after.state === 'cancelled') { observe(after); return taskView(after); }
      if (after.state === 'completed') fail('E_STATE', '已完成的任务不能取消');
      if (!out?.ok) retry();
      fail('E_STATE', '当前任务不能取消');
    });
  }
  return { submit, submitLegacy, get, list, cancel, rooms, onChange, observe,
    dispose() { disposed = true; subscriptions.clear(); } };
}
