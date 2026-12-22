/**
 * 每个扩展一条串行的对外动作队列。推进以磁盘记录为准。
 * 发起外部调用之前先持久化 executing。没有确定回执时只能核对，不能重发。
 */
import { channelSufficesFor } from '../confirm.js';
import { actionId, actionStorage } from './action-storage.js';
import {
  actionInput, actionOutcome, applyOutcome, openAction, rejectAction,
} from './action-contract.js';

const notFound = () => rejectAction('E_NOT_FOUND', '找不到动作');
const invalidState = (why = '当前状态不允许此操作') => rejectAction('E_STATE', why);
const internal = () => rejectAction('E_INTERNAL', '动作记录暂时无法读写，请稍后用同一编号重试');

function guarded(work) {
  try { return work(); }
  catch (err) {
    if (err?.actionError) throw err;
    internal();
  }
}

function hasSecret(value, redact) {
  if (typeof value === 'string') return value !== redact(value);
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => k !== redact(k) || hasSecret(v, redact));
  }
  return false;
}

// 关闭和超时都必须能结束本地等待。即使下游忽略 AbortSignal，迟到结果也不能改写状态。
async function invoke(handler, input, controller, timeoutMs, mode, redact) {
  const { signal } = controller;
  let timer;
  try {
    const aborted = new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }));
    timer = setTimeout(() => controller.abort(), timeoutMs);
    if (signal.aborted) return { status: 'unknown' };
    const response = await Promise.race([aborted, handler(input, { signal, timeoutMs })]);
    return actionOutcome(response, mode, redact);
  } catch {
    return { status: 'unknown' };
  } finally { clearTimeout(timer); }
}

export function createActionLedger(options) {
  const {
    extensionId, actions = {}, clock = Date.now, allowLocal = () => false,
    execute, check, onChange = () => {}, redact = s => s,
    revision = options.grantRevision ?? '',
  } = options;
  const storage = actionStorage(options);
  let live = false, generation = 0;
  let timer = null, active = null, running = null;

  function compatible(item) {
    return !item.corrupt && item.revision === revision && Object.hasOwn(actions, item.type);
  }

  function visible(item, caller) {
    if (caller && item && !compatible(item)) notFound();
    return item;
  }

  function project(item) {
    const { revision: _, fingerprint, sequence, nextAt, ...fields } = item;
    return structuredClone({
      ...fields,
      ...(!item.corrupt && !compatible(item) ? { stale: true } : {}),
    });
  }

  function emit(item) {
    try { Promise.resolve(onChange(project(item))).catch(() => {}); }
    catch { /* 卡片刷新或通知失败不能改变已经持久化的执行状态 */ }
  }

  function write(item, changes) {
    const next = { ...item, ...changes, updatedAt: clock(), sequence: item.sequence + 1 };
    storage.write(next);
    emit(next);
    return next;
  }

  function expire(item, now) {
    if (item && ['pending', 'approved'].includes(item.status) && item.expiresAt <= now) {
      return write(item, { status: 'expired', nextAt: null });
    }
    return item;
  }

  function read(id) {
    return expire(storage.read(id), clock()) ?? notFound();
  }

  function records() {
    const now = clock();
    return storage.records().map(item => expire(item, now));
  }

  function submit(input, context = {}, caller = false) {
    return guarded(() => {
      const now = clock();
      const parsed = actionInput(input, now);
      if (!Object.hasOwn(actions, parsed.type)) rejectAction('E_PERMISSION', '扩展没有声明这个动作');
      if (hasSecret(parsed, redact)) rejectAction('E_INVALID', '动作内容包含敏感值，请改用扩展设置');
      const id = actionId(extensionId, parsed.key);
      const existing = expire(visible(storage.read(id), caller), now);
      if (existing?.corrupt) return project(existing);
      const { files, fingerprint, sources } = storage.prepare(parsed, input);
      if (existing) {
        if (existing.fingerprint !== fingerprint) rejectAction('E_KEY_CONFLICT', '动作内容已变化，请使用新的编号');
        return project(existing);
      }
      if (records().filter(item => compatible(item) && item.status === 'pending').length >= 100) {
        rejectAction('E_LIMIT', '待批准的动作已达到 100 条');
      }
      const item = {
        ...parsed, id, extensionId, files, fingerprint, revision, sequence: 1,
        status: parsed.expiresAt <= now ? 'expired' : 'pending',
        approvedBy: null, createdAt: now, updatedAt: now, attempts: 0, checks: 0, manual: false, nextAt: null,
        roomId: context.roomId ?? null, taskId: context.taskId ?? null, callId: context.callId ?? null,
      };
      // 只有第一次成功创建目录的调用方能写初始记录。
      if (!storage.reserve(item, sources)) {
        const saved = visible(read(id), caller);
        if (!saved.corrupt && saved.fingerprint !== fingerprint) rejectAction('E_KEY_CONFLICT', '动作内容已变化');
        return project(saved);
      }
      emit(item);
      wake();
      return project(item);
    });
  }

  function list({ open = false } = {}, caller = false) {
    return guarded(() => records().filter(r => (!caller || compatible(r)) && (!open || openAction(r.status)))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).map(project));
  }

  function cancel(id, caller = false) {
    return guarded(() => {
      const item = visible(read(id), caller);
      if (item.status === 'cancelled') return project(item);
      if (!['pending', 'approved'].includes(item.status)) invalidState();
      const next = write(item, { status: 'cancelled', nextAt: null });
      wake();
      return project(next);
    });
  }

  function paths(item) {
    return item.files.map((_, i) => storage.file(item, i));
  }

  function decide(id, decision, { channel } = {}) {
    return guarded(() => {
      if (!['device', 'local'].includes(channel)) rejectAction('E_PERMISSION', '需要用户确认');
      const item = read(id);
      if (decision !== 'deny') {
        const proof = channelSufficesFor({ channel, minChannel: 'device', allowLocal: allowLocal() === true });
        if (!proof.ok) rejectAction('E_PERMISSION', proof.reason);
      }
      if (item.corrupt) invalidState('动作记录损坏，请先恢复副本');
      let patch;
      if (decision === 'deny' && item.status === 'pending') {
        patch = { status: 'denied' };
      } else if (decision === 'approve' && item.status === 'pending') {
        if (!compatible(item)) invalidState('扩展或授权已更新，请重新提交');
        paths(item);
        patch = { status: 'approved', approvedBy: 'user', approvedAt: clock(), nextAt: item.runAt };
      } else if (item.status === 'unknown' && item.manual && decision === 'done') {
        patch = { status: 'done', manual: false, nextAt: null };
      } else if (item.status === 'unknown' && item.manual && decision === 'not_done') {
        if (!compatible(item) || item.approvedBy !== 'user') invalidState('扩展或授权已更新，请重新提交');
        paths(item);
        patch = { status: 'approved', nextAt: clock(), manual: false };
      } else invalidState();

      const next = expire(write(item, patch), clock());
      wake();
      return project(next);
    });
  }

  function due(item) {
    if (item.corrupt) return null;
    if (item.status === 'pending') return item.expiresAt;
    if (item.status === 'approved') return compatible(item)
      ? Math.min(item.expiresAt, Math.max(item.nextAt, item.runAt)) : item.expiresAt;
    if (item.status === 'unknown' && !item.manual && compatible(item)) return item.nextAt;
    return null;
  }

  function wake(delay = 0) {
    if (!live) return;
    clearTimeout(timer);
    timer = setTimeout(() => { tick().catch(() => wake(5000)); }, Math.min(2147483647, Math.max(0, delay)));
    timer.unref?.();
  }

  function uncertain(item) {
    const update = applyOutcome(item, { status: 'unknown' }, clock());
    if (!check || !compatible(item)) Object.assign(update, { manual: true, nextAt: null });
    return write(item, update);
  }

  async function processOne(item, epoch) {
    const mode = item.status === 'approved' ? 'execute' : 'check';
    const handler = mode === 'execute' ? execute : check;
    if (item.approvedBy !== 'user' || !handler) {
      write(item, { status: 'unknown', nextAt: null, manual: true });
      return;
    }
    const ctl = new AbortController();
    active = { id: item.id, controller: ctl };
    try {
      if (mode === 'execute') {
        if (expire(item, clock()).status !== 'approved') return;
        item = write(item, { status: 'executing', nextAt: null, attempts: item.attempts + 1 });
      }
      if (!live || generation !== epoch) return;
      // 写盘、卡片通知和文件核对都可能耗时。紧挨实际调用再核对副本和截止时间。
      let files;
      try { files = paths(item); }
      catch {
        write(item, { status: 'unknown', manual: true, nextAt: null, message: '已批准的附件无法核验，请检查副本' });
        return;
      }
      if (mode === 'execute' && item.expiresAt <= clock()) {
        write(item, { status: 'expired', nextAt: null });
        return;
      }
      const timeoutMs = 1000 * (actions[item.type]?.timeoutSec ?? 300);
      const result = await invoke(handler, { ...project(item), files }, ctl, timeoutMs, mode, redact);
      if (!live || generation !== epoch) return;
      const fresh = storage.read(item.id);
      if (!fresh || fresh.corrupt || item.sequence !== fresh.sequence) return;
      if (result.status === 'unknown') uncertain(item);
      else write(item, applyOutcome(item, result, clock()));
    } finally { if (active?.controller === ctl) active = null; }
  }

  async function drain(epoch) {
    while (live && epoch === generation) {
      const all = records();
      const interrupted = all.find(item => item.status === 'executing');
      if (interrupted) { uncertain(interrupted); continue; }
      let first = null;
      for (const item of all) {
        const at = due(item);
        if (at !== null && (!first || at < first.at)) first = { at, item };
      }
      if (!first) return;
      if (first.at > clock()) { wake(first.at - clock()); return; }
      await processOne(first.item, epoch);
    }
  }

  function tick() {
    if (!live) return Promise.resolve();
    if (running) return running;
    const epoch = generation;
    running = Promise.resolve().then(() => drain(epoch)).finally(() => {
      if (generation === epoch) running = null;
    });
    return running;
  }

  function start() {
    if (live) return;
    live = true;
    generation++;
    tick().catch(() => wake(5000));
  }

  function stop() {
    live = false;
    generation++;
    clearTimeout(timer);
    running = null;
    if (active) {
      const current = active;
      active = null; // 宿主收到中止时可能同步触发第二次停用。
      current.controller.abort();
      const item = storage.read(current.id);
      if (item?.status === 'executing') uncertain(item);
    }
  }

  function forCaller() {
    // 扩展侧没有审批、核验或读取历史安装的能力。旧编号即使已知也不得用于取回旧载荷。
    return {
      submit: (input, context) => submit(input, context, true),
      get: id => guarded(() => project(visible(read(id), true))),
      list: options => list(options, true),
      cancel: id => cancel(id, true),
    };
  }

  return {
    submit, list, cancel, decide, start, stop, tick, forCaller,
    get: id => guarded(() => project(read(id))),
    file: (id, i) => guarded(() => storage.file(read(id), i)),
  };
}
