/**
 * 每个扩展一条串行的对外动作队列。推进以磁盘记录为准。
 * 发起外部调用之前先持久化 executing。没有确定回执时只能核对，不能重发。
 * 批准绑定 revision（设置、密钥、权限和动作定义），归属绑定 scope（一次安装）。
 */
import { hasSecret, invoke } from './action-invoke.js';
import { channelSufficesFor } from '../confirm.js';
import { actionId, actionStorage } from './action-storage.js';
import {
  actionInput, actionText, applyOutcome, openAction, rejectAction,
} from './action-contract.js';

const RECONFIRM = '扩展的设置或权限已变化，请重新确认';
const REPLACED = '扩展已重新安装，或不再支持这个动作';
const CUT = '执行时被中断，没有收到结果';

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

async function guardedAsync(work) {
  try { return await work(); }
  catch (err) { if (err?.actionError) throw err; internal(); }
}

// 备份恢复后编号和写入序号可能都没变，但内容、状态或授权已经不同。
// 只在决定和执行的单条边界比较完整记录，不遍历历史。
function unchanged(item, fresh) {
  return fresh && !fresh.corrupt && fresh.sequence === item.sequence && JSON.stringify(fresh) === JSON.stringify(item);
}

export function createActionLedger(options) {
  const {
    extensionId, actions = {}, clock = Date.now, allowLocal = () => false,
    execute, check, onChange = () => {}, redact = s => s, revision = '', scope = '',
  } = options;
  const storage = actionStorage(options);
  let live = false, generation = 0;
  let timer = null, active = null, running = null;

  /** 本次安装提交的。卸载重装后，旧动作只有用户看得到。 */
  function own(item) {
    return !item.corrupt && (item.scope ?? '') === scope;
  }

  /** 现在的扩展还能执行这个动作。 */
  function supported(item) {
    return own(item) && Object.hasOwn(actions, item.type);
  }

  /** 提交或批准之后，设置、密钥、权限和动作定义都没变。 */
  function current(item) {
    return supported(item) && item.revision === revision;
  }

  function visible(item, caller) {
    if (caller && !own(item)) notFound();
    return item;
  }

  /** 停下来等用户判断。扩展没在运行时没人能核对，中断的和结果不明的都算。 */
  function undecided(item) {
    return options.offline ? ['executing', 'unknown'].includes(item.status) : item.status === 'unknown' && item.manual;
  }

  function project(item) {
    const { revision: _, scope: _scope, fingerprint, sequence, nextAt, ...fields } = item;
    if (!item.corrupt && !supported(item)) fields.stale = true;
    // 只是显示。用户没作选择就不改记录，恢复运行后照常自动核对。
    if (options.offline && undecided(item)) Object.assign(fields, { status: 'unknown', manual: true, message: item.message || CUT });
    return structuredClone(fields);
  }

  function emit(item) {
    try { Promise.resolve(onChange(project(item))).catch(() => {}); }
    catch { /* 卡片刷新或通知失败不能改变已经持久化的执行状态 */ }
  }

  function write(item, changes) {
    // 调度候选来自缓存，所有状态提交仍必须核对真实文件的版本和完整性。
    const latest = storage.read(item.id);
    if (!unchanged(item, latest)) invalidState('动作已变化，请刷新后重试');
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

  function records(open = false) {
    const now = clock();
    return storage.records(open).map(item => expire(item, now));
  }

  const ready = () => guardedAsync(storage.ready);
  function guardEpoch(check = null) {
    const epoch = generation;
    return () => {
      if (generation !== epoch || (check && !check())) invalidState('扩展已切换或停用，请重新提交');
    };
  }

  function request(input, context) {
    const now = clock();
    const parsed = actionInput(input, now);
    if (!Object.hasOwn(actions, parsed.type)) rejectAction('E_PERMISSION', '扩展没有声明这个动作');
    if (hasSecret(parsed, redact)) rejectAction('E_INVALID', '动作内容包含敏感值，请改用扩展设置');
    const id = actionId(extensionId, parsed.key);
    const link = { roomId: context.roomId ?? null, taskId: context.taskId ?? null, callId: context.callId ?? null };
    const raw = { runAt: input.runAt, expiresAt: input.expiresAt };
    return { id, parsed, raw, link };
  }

  function replay(existing, prepared) {
    if (existing.corrupt) return project(existing);
    // 重装前用过的编号仍算用过。只回状态，不回旧内容，也不再建一条。
    if (!own(existing)) return { id: existing.id, key: existing.key, type: existing.type, status: existing.status };
    if (existing.fingerprint !== prepared.fingerprint) rejectAction('E_KEY_CONFLICT', '动作内容已变化，请使用新的编号');
    return project(existing);
  }

  // 不跨 await 的唯一提交点。同号并发、排队额度和最后一次授权检查都在这里收口。
  function commit({ id, parsed, link }, prepared, staged) {
    const now = clock();
    const existing = expire(storage.read(id), now);
    if (existing) return replay(existing, prepared);
    if (records(true).filter(item => supported(item) && item.status === 'pending').length >= 100) {
      rejectAction('E_LIMIT', '待批准的动作已达到 100 条');
    }
    const { files, fingerprint, sources } = prepared;
    const item = {
      ...parsed, id, extensionId, files, fingerprint, revision, scope, sequence: 1,
      status: parsed.expiresAt <= now ? 'expired' : 'pending',
      approvedBy: null, createdAt: now, updatedAt: now, attempts: 0, checks: 0, manual: false, nextAt: null,
      ...link,
    };
    if (!storage.reserve(item, sources, staged)) return replay(read(id), prepared);
    emit(item);
    wake();
    return project(item);
  }

  function submit(input, context = {}) {
    return guarded(() => {
      const req = request(input, context);
      const prior = expire(storage.read(req.id), clock());
      if (prior && !own(prior)) return replay(prior);
      return commit(req, storage.prepare(req.parsed, req.raw));
    });
  }

  function submitAsync(input, context = {}) {
    return guardedAsync(async () => {
      const req = request(input, context);
      const check = guardEpoch(context.canWrite);
      await ready();
      check();
      const prior = expire(storage.read(req.id), clock());
      if (prior && !own(prior)) return replay(prior);
      const prepared = await storage.prepareAsync(req.parsed, req.raw, check);
      check();
      const existing = expire(storage.read(req.id), clock());
      if (existing) return replay(existing, prepared);
      const staged = await storage.stage(prepared.sources, check);
      try { check(); return commit(req, prepared, staged); }
      finally { await staged?.discard(); }
    });
  }

  function ordered(open, caller) {
    storage.recheck();
    return records(open).filter(r => (!caller || own(r)) && (!open || openAction(r.status)))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  // 在 structuredClone 之前去除长字段，单个详情和内部调度仍保留完整内容。
  function brief({ payload, preview, target, summary, ...item }) {
    return project({ ...item, target: actionText(target, 120), summary: actionText(summary, 250) });
  }

  function list({ open = false } = {}, caller = false) {
    return guarded(() => {
      const rows = ordered(open, caller);
      if (!caller) return rows.map(project);
      return (open ? rows : rows.slice(0, 200)).map(brief);
    });
  }

  async function pageAsync({ open = false, before, limit = 50 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) rejectAction('E_INVALID', 'limit 必须为正整数');
    const check = guardEpoch();
    await ready();
    check();
    return guarded(() => {
      const all = ordered(false, false); // 光标那条可能刚处理完，先在全部记录里定位，再挑没结束的
      const start = before == null ? 0 : all.findIndex(r => r.id === before) + 1;
      if (before != null && !start) rejectAction('E_INVALID', '没有这个动作，请刷新列表');
      const rows = all.slice(start).filter(r => !open || openAction(r.status));
      return { actions: rows.slice(0, Math.min(200, limit)).map(brief), hasMore: rows.length > Math.min(200, limit) };
    });
  }

  async function listAsync(opts, caller = false) {
    const check = guardEpoch();
    await ready();
    check();
    return list(opts, caller);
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

  async function pathsAsync(item, check) {
    const files = [];
    for (const [i] of item.files.entries()) files.push(await storage.fileAsync(item, i, check));
    return files;
  }

  function intact(item) {
    try { paths(item); return true; } catch { return false; }
  }

  /** 用户的决定对应的状态变化。每种停下来等人的状态，都要有能走通的选择。 */
  function verdict(item, decision, checked) {
    if (item.status === 'pending' && decision === 'deny') return { status: 'denied' };
    if (item.status === 'approved' && decision === 'deny') return { status: 'cancelled', nextAt: null };
    if (item.status === 'pending' && decision === 'approve') {
      if (!supported(item)) invalidState(REPLACED + '，请拒绝');
      if (checked === undefined) paths(item);
      return { status: 'approved', approvedBy: 'user', approvedAt: clock(), nextAt: item.runAt, revision, message: '' };
    }
    if (!undecided(item)) invalidState();
    if (decision === 'done') return { status: 'done', manual: false, nextAt: null, message: '' };
    if (decision !== 'not_done') invalidState();
    const blocked = !supported(item) ? REPLACED : (checked ?? intact(item)) ? '' : '附件副本已损坏，需要重新提交';
    if (blocked) return { status: 'failed', manual: false, nextAt: null, message: '没有发出。' + blocked };
    if (current(item) && item.approvedBy === 'user') return { status: 'approved', nextAt: clock(), manual: false };
    return { status: 'pending', approvedBy: null, approvedAt: null, nextAt: null, manual: false, message: RECONFIRM };
  }

  /** 读不出内容就不可能再执行，只能按平台上的实际情况结案。 */
  function closeDamaged(item, decision) {
    if (item.status !== 'unknown' || !['done', 'not_done'].includes(decision)) {
      invalidState('动作记录已损坏，只能选择是否已经发出');
    }
    const sent = decision === 'done';
    const next = { ...item, status: sent ? 'done' : 'failed', manual: false, updatedAt: clock(),
      message: sent ? '' : '没有发出。动作记录已损坏，需要重新提交' };
    storage.close(next);
    emit(next);
    return project(next);
  }

  function authorize(id, decision, channel) {
    if (!['device', 'local'].includes(channel)) rejectAction('E_PERMISSION', '需要用户确认');
    const item = read(id);
    if (decision !== 'deny') {
      const proof = channelSufficesFor({ channel, minChannel: 'device', allowLocal: allowLocal() === true });
      if (!proof.ok) rejectAction('E_PERMISSION', proof.reason);
    }
    return item;
  }

  function decideNow(item, decision, checked) {
    if (item.corrupt) return closeDamaged(item, decision);
    const next = expire(write(item, verdict(item, decision, checked)), clock());
    wake();
    return project(next);
  }

  function decide(id, decision, { channel } = {}) {
    return guarded(() => decideNow(authorize(id, decision, channel), decision));
  }

  function decideAsync(id, decision, { channel, canWrite } = {}) {
    return guardedAsync(async () => {
      const check = guardEpoch(canWrite);
      check();
      const item = authorize(id, decision, channel);
      const approving = decision === 'approve' && item.status === 'pending';
      const resolving = decision === 'not_done' && undecided(item);
      if ((!approving && !resolving) || !supported(item)) return decideNow(item, decision);
      let checked = true;
      try { await pathsAsync(item, check); }
      catch { checked = false; }
      check();
      const fresh = authorize(id, decision, channel);
      if (!unchanged(item, fresh)) invalidState('动作已变化，请重新核对');
      if (!checked && approving) invalidState('动作附件无法核验，请检查副本');
      return decideNow(fresh, decision, checked);
    });
  }

  function due(item) {
    if (item.corrupt) return null;
    if (item.status === 'pending') return item.expiresAt;
    if (item.status === 'approved') return current(item)
      ? Math.min(item.expiresAt, Math.max(item.nextAt, item.runAt)) : item.expiresAt;
    if (item.status === 'unknown' && !item.manual && current(item)) return item.nextAt;
    return null;
  }

  function wake(delay = 0) {
    if (!live) return;
    clearTimeout(timer);
    timer = setTimeout(() => { tick().catch(() => wake(5000)); }, Math.min(2147483647, Math.max(0, delay)));
    timer.unref?.();
  }

  function uncertain(item, outcome = { status: 'unknown', message: CUT }) {
    const update = applyOutcome(item, outcome, clock());
    if (!check || !current(item)) Object.assign(update, { manual: true, nextAt: null });
    return write(item, update);
  }

  /**
   * 每次推进前核对旧批准。设置或权限变了，已批准的退回待批准，由用户重新确认，
   * 既不悄悄作废，也不沿用旧批准。不会再自动核对的，交给用户判断。
   */
  function settle() {
    for (const item of records(true)) {
      if (item.corrupt || current(item)) continue;
      if (item.status === 'approved') {
        write(item, supported(item)
          ? { status: 'pending', approvedBy: null, approvedAt: null, nextAt: null, message: RECONFIRM }
          : { status: 'cancelled', nextAt: null, message: REPLACED });
      } else if (item.status === 'unknown' && !item.manual) write(item, { manual: true, nextAt: null });
    }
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
      try { files = await pathsAsync(item, guardEpoch()); }
      catch {
        if (!live || generation !== epoch) return;
        write(item, { status: 'unknown', manual: true, nextAt: null, message: '已批准的附件无法核验，请检查副本' });
        return;
      }
      if (!live || generation !== epoch) return;
      const before = storage.read(item.id);
      if (!unchanged(item, before)) return;
      if (mode === 'execute' && item.expiresAt <= clock()) {
        write(item, { status: 'expired', nextAt: null });
        return;
      }
      const timeoutMs = 1000 * (actions[item.type]?.timeoutSec ?? 300);
      const result = await invoke(handler, { ...project(item), files }, ctl, timeoutMs, mode, redact);
      if (!live || generation !== epoch) return;
      const fresh = storage.read(item.id);
      if (!unchanged(item, fresh)) return;
      if (result.status === 'unknown') uncertain(item, result);
      else write(item, applyOutcome(item, result, clock()));
    } finally { if (active?.controller === ctl) active = null; }
  }

  async function drain(epoch) {
    await ready();
    if (!live || epoch !== generation) return;
    storage.recheck();
    settle();
    while (live && epoch === generation) {
      const all = records(true);
      const interrupted = all.find(item => item.status === 'executing');
      if (interrupted) { uncertain(interrupted); continue; }
      let first = null;
      for (const item of all) {
        const at = due(item);
        if (at !== null && (!first || at < first.at)) first = { at, item };
      }
      // 读不出来的半分钟后再看，免得漏掉已批准的排期。
      const again = all.some(item => item.corrupt) ? 30_000 : Infinity;
      if (!first || first.at > clock()) { wake(Math.min(again, (first?.at ?? Infinity) - clock())); return; }
      const latest = storage.read(first.item.id);
      if (!unchanged(first.item, latest)) {
        // read 已刷新索引。只核销过期批准，下一轮按新记录重新选择，不沿用旧动作类型。
        settle();
        continue;
      }
      if (current(latest) && !latest.manual && ['approved', 'unknown'].includes(latest.status)
          && due(latest) <= clock()) await processOne(latest, epoch);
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

  const pruneSnapshots = () => guardedAsync(() => storage.pruneSnapshots(clock()));
  let maintenance;
  function start() {
    if (live) return;
    live = true;
    const clean = () => pruneSnapshots().catch(() => {}); // 仅影响释放空间，下个周期再试。
    void clean();
    maintenance = setInterval(clean, 86_400_000);
    maintenance.unref?.();
    generation++;
    tick().catch(() => wake(5000));
  }

  function stop() {
    live = false;
    clearInterval(maintenance);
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

  /** 卸载时取消还没开始的动作。中断和结果不明的改由用户核对，以后没有扩展能替它们查了。 */
  async function retire() {
    const check = guardEpoch();
    await ready();
    check();
    for (const item of records(true)) {
      if (item.corrupt) continue;
      if (['pending', 'approved'].includes(item.status)) {
        write(item, { status: 'cancelled', nextAt: null, message: '扩展已卸载，动作已取消' });
      } else if (item.status === 'executing' || !item.manual) {
        write(item, { status: 'unknown', manual: true, nextAt: null, message: item.message || CUT });
      }
    }
  }

  function forCaller({ async: background = false } = {}) {
    // 扩展侧没有审批、核验或读取历史安装的能力。重装前的编号即使已知，也不得用于取回旧载荷。
    return {
      submit: background ? submitAsync : submit,
      get: id => guarded(() => project(visible(read(id), true))),
      list: options => background ? listAsync(options, true) : list(options, true),
      cancel: id => cancel(id, true),
    };
  }

  return {
    submit, list, cancel, decide, start, stop, tick, forCaller, settle, ready, retire,
    submitAsync, decideAsync, listAsync, pageAsync, pruneSnapshots,
    fileAsync: (id, i) => guardedAsync(() => storage.fileAsync(read(id), i, guardEpoch())),
    get: id => guarded(() => project(read(id))),
    file: (id, i) => guarded(() => storage.file(read(id), i)),
  };
}
