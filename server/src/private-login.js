/**
 * 私聊的一次性登录凭据。原值仅留在本机进程，模型与审批记录只拿随机代号。
 * 授权必须匹配用户原始请求、真实 SDK 主会话、当前执行主体和精确 URL。
 */
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { ACTION, MODE, RISK, SOURCE } from './grants.js';
import { checkConfirmation, digestOf } from './confirm.js';
import { assertPublicTarget } from './net-guard.js';
import { sessionKey } from './runner/session-keys.js';

const lifetime = 5 * 60_000;
const pending = new WeakMap();

export function loginPage(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\s\\?#@\x00-\x1f\x7f]/u.test(value)) return '';
  let page;
  try { page = new URL(value); } catch { return ''; }
  if (page.protocol !== 'https:' || page.username || page.password ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(page.hostname) || isIP(page.hostname) || /(?:\.local|\.localhost|\.internal|\.)$/i.test(page.hostname) ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(value) || !/^https:\/\/[^/]+(?:\/.*)?$/i.test(value) ||
      /%(?:0[ad]|00|2f|5c)/i.test(value) || page.href.length > 512) return '';
  return page.href;
}

function valid(value, max) {
  return typeof value === 'string' && value.length <= max && value.trim() && !/[\r\n\0]/.test(value);
}

function inScope(store, roomId, botId) {
  const room = store.getRoom(roomId);
  const bot = store.getBot(botId);
  return room?.kind === 'dm' && room.botIds?.length === 1 && room.botIds[0] === botId &&
    bot?.enabled === true && ['main', 'member'].includes(bot.role) &&
    store.desktopSettings().privacyMasking === true && store.policy().dangerous !== 'deny';
}

export function cancelPrivateLogin(store, roomId, loginRef) {
  const entries = pending.get(store);
  const row = entries?.get(roomId);
  if (!row || (loginRef && row.loginRef !== loginRef)) return;
  entries.delete(roomId);
  clearTimeout(row.timer);
  row.account = row.password = '';
  row.abort.abort();
  if (!entries.size) {
    store.bus.off('event', entries.watch);
    pending.delete(store);
  }
}

function entriesFor(store) {
  if (pending.has(store)) return pending.get(store);
  const entries = new Map();
  entries.watch = (event) => {
    const { t, msg, confirmation } = event;
    if (t === 'desktop.settings' && event.settings?.privacyMasking !== true) {
      for (const id of entries.keys()) cancelPrivateLogin(store, id);
    } else if (t === 'room.deleted') cancelPrivateLogin(store, event.roomId);
    else if (t === 'msg.new' && msg?.authorType === 'user') {
      const row = entries.get(msg.roomId);
      if (!row || row.messageId === msg.id) return;
      if (row.messageId || row.prompt !== msg.text) cancelPrivateLogin(store, msg.roomId);
      else row.messageId = msg.id;
    } else if (t === 'confirmation.decided' && confirmation?.action === 'browser_login' && confirmation.decision === 'denied') {
      const row = entries.get(confirmation.roomId);
      if (row && confirmation.targetDigest === digestOf(row.target)) cancelPrivateLogin(store, confirmation.roomId);
    }
  };
  store.bus.on('event', entries.watch);
  pending.set(store, entries);
  return entries;
}

/** 从用户输入构造一次性请求，返回的内容可以进入聊天。登录页由用户指定，模型不能改写。 */
export function issuePrivateLogin({ store, roomId, botId, url, account, password }) {
  const page = loginPage(url);
  if (!page || !valid(account, 320) || !valid(password, 1024) || !inScope(store, roomId, botId)) {
    throw new Error('当前无法发起安全登录');
  }
  // 模型会看到 URL。拒绝用户误将任一原值（包括转义形式）粘到路径或域名里。
  let decoded = page;
  for (let i = 0; i < 3; i++) {
    if (decoded.includes(password) || decoded.includes(account.trim())) throw new Error('登录地址不能包含凭据');
    if (!decoded.includes('%')) break;
    if (i === 2) throw new Error('登录地址含多重编码');
    decoded = decodeURIComponent(decoded);
  }
  cancelPrivateLogin(store, roomId);
  const loginRef = 'login_' + randomBytes(16).toString('hex');
  const prompt = '请使用 browser_login 登录 ' + page + ' ，loginRef 为 ' + loginRef + ' 。';
  const target = Object.freeze({ tool:'browser_login', roomId, botId, url:page, loginRef });
  const row = {
    loginRef, target, prompt, account:account.trim(), password, revision:store.policyVersion(),
    role:store.getBot(botId).role, expiresAt:Date.now() + lifetime, abort:new AbortController(),
    timer:setTimeout(() => cancelPrivateLogin(store, roomId, loginRef), lifetime).unref(),
  };
  entriesFor(store).set(roomId, row);
  return { prompt, loginRef };
}

function matches(store, roomId, botId, row) {
  if (!row || pending.get(store)?.get(roomId) !== row || row.target.botId !== botId ||
      row.abort.signal.aborted || Date.now() >= row.expiresAt || !inScope(store, roomId, botId) ||
      row.role !== store.getBot(botId).role || row.revision !== store.policyVersion()) return false;
  const user = store.getMessage(roomId, row.messageId);
  return !!user && user.authorType === 'user' && user.text === row.prompt;
}

/** 只由实际发送本轮登录请求的 SDK 私聊主会话认领。历史重放、压缩和其它通道不能换绑。 */
export function bindPrivateLogin({store,roomId,botId,sessionManager,sessionId,content}) {
  const row = pending.get(store)?.get(roomId);
  if (!row || row.busy || !sessionId || sessionId !== sessionManager?.getSessionId?.() ||
      !matches(store,roomId,botId,row)) return;
  // 强确认续跑时最新的 SDK user 是宿主的续跑说明，只有同一个主会话可继续引用。
  if (row.manager) return row.manager === sessionManager && row.sessionId === sessionId ? row.loginRef : undefined;
  const text = Array.isArray(content)
    ? content.map(p => p.type === 'text' ? p.text : '').join('') : content;
  if (typeof text !== 'string' || !text.includes(row.prompt)) return;
  row.manager = sessionManager;
  row.sessionId = sessionId;
  return row.loginRef;
}

export function loginTarget({store,roomId,botId,input}) {
  const row = pending.get(store)?.get(roomId);
  if (!row?.manager || row.busy || !matches(store,roomId,botId,row) ||
      row.manager.getSessionId() !== row.sessionId || !input || Array.isArray(input) ||
      Object.keys(input).length !== 2 || input.url !== row.target.url || input.loginRef !== row.loginRef) return null;
  return row.target;
}

// 确认卡在模型工具调用时已经出现。当前轮回到空闲后才可投递批准消息。
function waitForRelease(runner, row, signal, deadline) {
  const { roomId, botId } = row.target;
  const abort = signal ? AbortSignal.any([row.abort.signal, signal]) : row.abort.signal;
  return new Promise((resolve) => {
    const cancel = () => finish(false);
    const onEvent = (ev) => {
      if (ev.t === 'typing' && ev.lane === 'work' && ev.active === false &&
          ev.roomId === roomId && ev.botId === botId && !runner.isBusy(roomId, botId)) finish(true);
    };
    const timer = setTimeout(cancel, Math.max(0, deadline - Date.now())).unref();
    function finish(ready) {
      clearTimeout(timer);
      runner.bus.off('event', onEvent);
      abort.removeEventListener('abort', cancel);
      resolve(ready);
    }
    if (abort.aborted) return cancel();
    abort.addEventListener('abort', cancel, { once: true });
    runner.bus.on('event', onEvent);
  });
}

/** 与普通审批分开等待。取消、已使用、换轮或换会话后不能凭旧卡唤醒 Bot。 */
export async function resumePrivateLogin(runner, { id, roomId, botId }, resume) {
  const { store } = runner;
  const row = pending.get(store)?.get(roomId);
  const key = sessionKey(roomId, botId);
  const entry = runner.sessions.get(key);
  const signal = entry?.turnController?.signal;
  const skipped = { ok: false, code: 'LOGIN_INACTIVE' };
  const card = store.getConfirmation(id);
  const current = () => row?.manager && !row.busy && !runner.aborting.has(roomId) && !signal?.aborted &&
    runner.sessions.get(key) === entry && !entry?.reloadPending && entry?.session?.sessionManager === row.manager &&
    row.manager.getSessionId() === row.sessionId && matches(store, roomId, botId, row) &&
    !runner.currentTaskContext?.(roomId, botId) && !runner.isSummaryTurn?.(roomId, botId) &&
    card?.action === 'browser_login' && card.roomId === roomId && card.requestedBy === botId &&
    checkConfirmation({ confirmation: store.getConfirmation(id), target: row.target,
      policyRevision: store.policyVersion(), allowLocal: store.desktopSettings().allowLocalApproval === true }).ok;

  if (!current() || row.resumeId === id) return skipped;
  row.resumeId = id;
  if (runner.isBusy(roomId, botId)) {
    const deadline = Math.min(card.expiresAt, row.expiresAt);
    if (!await waitForRelease(runner, row, signal, deadline) || !current() || runner.isBusy(roomId, botId)) return skipped;
  }
  return resume(runner, { id, roomId, botId, tool: card.action, summary: card.summary ?? '' });
}

function canSend(gate, context) {
  return [ACTION.netFetch, ACTION.netSend].every(action => gate.check({...context,action}).ok === true);
}

// 一次性授权根来自已批准的卡片。只限当前主机、主体、确认 ID 和一次使用，不给其它动作或任务。
function useCredential(gate, context, card, row) {
  const added = gate.add({
    source:SOURCE.user, sourceRef:card.id, subject:context.subject, mode:context.mode,
    taskId:card.id, actions:[ACTION.secretUse], resources:context.targets, risk:RISK.high,
    canDelegate:false, maxUses:1, expiresAt:Math.min(card.expiresAt, row.expiresAt), policyRevision:row.revision,
  });
  if (!added.ok) return false;
  const grantId = added.grant.id;
  const verdict = gate.check({...context,action:ACTION.secretUse,taskId:card.id,grantId});
  return verdict.ok === true && gate.consume(grantId) === 1;
}

/** 在固定执行器取用原值前复核权限。依赖由执行端提供，绝不从工具入参展开。 */
export async function redeemPrivateLogin({
  store, roomId, botId, input, sessionManager, mode, gate, signal, submit, lookup,
}) {
  const target = loginTarget({store,roomId,botId,input});
  const row = pending.get(store)?.get(roomId);
  if (!target || row.manager !== sessionManager || !gate || signal?.aborted ||
      !Object.values(MODE).includes(mode)) return 'blocked';
  const card = store.state.confirmations?.find(c => c.action === 'browser_login' &&
    c.roomId === roomId && c.requestedBy === botId && c.targetDigest === digestOf(target) &&
    c.decision === 'approved' && !c.consumedAt);
  const context = {
    subject:{botId,role:row.role,instanceId:''}, roomId, mode,
    targets:[{kind:'host',ref:new URL(target.url).hostname}],
  };
  const validNow = () => !signal?.aborted && matches(store,roomId,botId,row) &&
    row.sessionId === sessionManager.getSessionId() && canSend(gate, context);
  const approved = () => checkConfirmation({ confirmation:card, target,
    policyRevision:store.policyVersion(),allowLocal:store.desktopSettings().allowLocalApproval === true }).ok;
  if (!card || !approved() || !validNow()) return 'blocked';
  row.busy = true;
  try {
    try { await assertPublicTarget(target.url, {lookup}); } catch { return 'blocked'; }
    if (!approved() || !validNow()) return 'blocked';
    let issued = false, released = false;
    const authorize = () => {
      if (issued || !approved() || !validNow()) return false;
      issued = true;
      released = !!store.consumeConfirmation(card.id) && useCredential(gate,context,card,row);
      return released;
    };
    const result = await submit({
      url:target.url, account:row.account, password:row.password, authorize,
      signal:signal ? AbortSignal.any([signal, row.abort.signal]) : row.abort.signal,
    });
    if (result === 'submitted' && !released) return 'blocked';
    return ['submitted','handoff','blocked'].includes(result) ? result : 'failed';
  } catch {
    return 'failed';
  } finally {
    cancelPrivateLogin(store,roomId,row.loginRef);
  }
}
