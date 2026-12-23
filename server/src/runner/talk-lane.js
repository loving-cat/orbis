/**
 * 旁路问答（Talk）：工作在跑时，另开一条只读会话回答用户，不碰工作会话。
 *
 *   1. 旁路备忘沉淀 / 消费（`recordSideContext` / `consumeSideContext` / `restoreSideContext`）；
 *   2. 旁路会话的单飞执行（`runTalkTurn` / `executeTalkItem`）与中止（`abortTalkFor` / `abortTalkInRoom`）。
 *
 * 消息怎么分流、快照怎么拼在 `duplex-lane.js`；这里只管「拿到一条问题，答完它」。
 */
import { log } from '../util.js';
import { readForModel } from '../attachments.js';
import { withTimeout } from '../session-refresh.js';
import { RunUsage } from '../run-stats.js';
import { providerLeaseScope } from '../provider-updates.js';
import { assistantFailure, formatFailureDetail, modelFailure, withModelHint } from '../model-reply.js';
import { recordFailure } from '../diagnostics-log.js';
import { releaseEntry } from '../session-pool.js';
import { createSessionBuilder } from '../session-factory.js';
import { DUPLEX_KIND } from '../duplex-router.js';
import { sessionKey, textOf, throttle } from './runner-utils.js';

export function recordSideContext(runner, roomId, botId, userText, replyText) {
  const key = sessionKey(roomId, botId);
  const list = runner.pendingSideContext.get(key) ?? [];
  list.push({
    userText: String(userText ?? '').replace(/\s+/g, ' ').trim().slice(0, 140),
    replyText: String(replyText ?? '').replace(/\s+/g, ' ').trim().slice(0, 220),
    ts: Date.now(),
  });
  while (list.length > 6) list.shift();
  let total = list.reduce((n, item) => n + item.userText.length + item.replyText.length, 0);
  while (list.length > 1 && total > 1200) {
    const drop = list.shift();
    total -= drop.userText.length + drop.replyText.length;
  }
  runner.pendingSideContext.set(key, list);
}

export function consumeSideContext(runner, roomId, botId) {
  const key = sessionKey(roomId, botId);
  const items = runner.pendingSideContext.get(key) ?? [];
  runner.pendingSideContext.delete(key);
  if (!items.length) return { items: [], promptBlock: '' };
  const lines = [
    '【此前后台干活期间的旁路沟通备忘】',
    ...items.map((x) => `- 用户问「${x.userText}」→ 你当时回答「${x.replyText}」`),
  ];
  return { items, promptBlock: lines.join('\n') };
}

export function restoreSideContext(runner, roomId, botId, items) {
  if (!Array.isArray(items) || !items.length) return;
  const key = sessionKey(roomId, botId);
  const current = runner.pendingSideContext.get(key) ?? [];
  runner.pendingSideContext.set(key, [...items, ...current].slice(-6));
}

function abortTalkEntry(runner, key, inflight) {
  const split = key.indexOf(':');
  const roomId = split >= 0 ? key.slice(0, split) : '';
  const botId = split >= 0 ? key.slice(split + 1) : '';
  inflight.aborted = true;
  try {
    inflight.turnController?.abort(Object.assign(new Error('已终止'), { name: 'AbortError' }));
  } catch {}
  try {
    inflight.session?.abort?.().catch(() => {});
  } catch {}
  if (inflight.next?.scope) {
    runner.requestLifecycle?.close?.(inflight.next.scope, null, 'answer');
  }
  inflight.next = null;
  if (roomId && botId) {
    runner.bus.emit('event', { t: 'typing', roomId, botId, active: false, lane: 'talk' });
  }
  return Boolean(roomId);
}

function markTalkStreamingAborted(runner, roomId, botId = null) {
  for (const msg of runner.store.listMessages(roomId, { limit: 200 })) {
    if (msg.status !== 'streaming') continue;
    if (msg.meta?.duplex !== DUPLEX_KIND.sideReply) continue;
    if (botId && msg.authorId !== botId) continue;
    runner.store.updateMessage(
      roomId,
      msg.id,
      { status: 'aborted', error: '已按你的要求终止' },
      { silent: false },
    );
  }
}

export function abortTalkFor(runner, roomId, botId) {
  const key = sessionKey(roomId, botId);
  runner.pendingSideContext.delete(key);
  const inflight = runner.talkInflight.get(key);
  markTalkStreamingAborted(runner, roomId, botId);
  if (!inflight) return false;
  return abortTalkEntry(runner, key, inflight);
}

export function abortTalkInRoom(runner, roomId) {
  let any = false;
  const prefix = `${roomId}:`;
  for (const key of [...runner.pendingSideContext.keys()]) {
    if (key.startsWith(prefix)) runner.pendingSideContext.delete(key);
  }
  for (const [key, inflight] of [...runner.talkInflight.entries()]) {
    if (!key.startsWith(prefix)) continue;
    if (abortTalkEntry(runner, key, inflight)) any = true;
  }
  markTalkStreamingAborted(runner, roomId, null);
  return any;
}

function ensureTalkBuilder(runner) {
  runner.__buildSession ??= createSessionBuilder({
    runner,
    health: runner.health,
    resolveModel: (slug) => runner.resolveModel(slug),
    modelLabel: () => runner.modelLabel(),
    config: runner.config,
    store: runner.store,
    bus: runner.bus,
    ...(runner.sessionApi ? { sessionApi: runner.sessionApi } : {}),
  });
  return runner.__buildTalkSession ?? ((roomId, botId, opts = {}) =>
    runner.__buildSession(roomId, botId, { ...opts, talkLane: true }));
}

export async function executeTalkItem(runner, item, inflight) {
  const { roomId, botId, userMessage, cleanText, snapshotPrompt, duringMsgId, scope } = item;
  const startedAt = Date.now();
  const bot = runner.store.getBot(botId);
  if (!bot) {
    runner.requestLifecycle?.close?.(scope, new Error('找不到 bot'), null);
    return;
  }

  let slotTicket = null;
  let talkEntry = null;
  let talkMsg = null;
  let talkErr = null;
  let unsubscribe = null;
  let pushDelta = null;
  // ★ 必须在这里声明（try 外面）：catch 里要读它拿到上游 detail/code/status。
  //   放在 try 块里的话，catch 访问 `responseFailure?.detail` 会当场
  //   ReferenceError（TDZ）—— 日志与诊断记录都会被跳过。
  let responseFailure = null;

  try {
    if (inflight.aborted || runner.aborting.has(roomId)) return;
    slotTicket = await runner.acquireRunSlot({
      roomId,
      botId,
      human: true,
      signal: inflight.turnController.signal,
      timeoutMs: 5000,
    });
    if (slotTicket && !slotTicket.ok) {
      throw new Error('旁路对话等待运行槽位超时');
    }
    if (inflight.aborted || runner.aborting.has(roomId)) return;

    talkMsg = runner.store.appendMessage({
      roomId,
      authorType: 'bot',
      authorId: bot.id,
      authorName: bot.name,
      authorEmoji: bot.emoji,
      text: '',
      status: 'streaming',
      meta: {
        duplex: DUPLEX_KIND.sideReply,
        duringMsgId: duringMsgId ?? null,
        re: userMessage?.id ?? null,
      },
    });
    runner.bus.emit('event', {
      t: 'typing',
      roomId,
      botId: bot.id,
      active: true,
      lane: 'talk',
      msgId: talkMsg.id,
    });

    const buildTalk = ensureTalkBuilder(runner);
    talkEntry = await withTimeout(
      buildTalk(roomId, botId, { talkLane: true, snapshotPrompt }),
      runner.config?.sessionBuildTimeoutMs ?? 30_000,
      '旁路会话初始化超时',
    );
    if (!talkEntry?.session) throw new Error('旁路会话初始化失败');
    inflight.session = talkEntry.session;
    if (inflight.aborted || runner.aborting.has(roomId)) return;

    let committed = [];
    let buffer = '';
    let usage = null;
    const meter = new RunUsage();
    const render = () => {
      const parts = [...committed];
      if (buffer) parts.push(buffer);
      return parts.join('\n\n');
    };
    pushDelta = throttle(() => {
      if (inflight.aborted || !talkMsg) return;
      runner.bus.emit('event', { t: 'msg.delta', roomId, msgId: talkMsg.id, text: render() });
    }, 80);

    unsubscribe = talkEntry.session.subscribe?.((event) => {
      switch (event.type) {
        case 'message_start':
          if (event.message?.role === 'assistant') buffer = '';
          break;
        case 'message_update':
          if (event.assistantMessageEvent?.type === 'text_delta') {
            buffer += event.assistantMessageEvent.delta;
            pushDelta?.();
          }
          break;
        case 'message_end':
          if (event.message?.role === 'assistant') {
            meter.add(event.message.usage);
            usage = meter.snapshot();
            const failure = assistantFailure(event.message);
            if (failure) {
              responseFailure = failure;
              buffer = '';
              pushDelta?.flush?.();
              break;
            }
            responseFailure = null;
            const finalText = textOf(event.message) || buffer;
            if (finalText.trim()) committed.push(finalText.trim());
            buffer = '';
            pushDelta?.flush?.();
          }
          break;
        default:
          break;
      }
    }) ?? null;

    const memText = String(runner.store.memorySummaryFor(roomId, botId)?.text ?? '').trim().slice(0, 600);
    const recentDone = runner.store.listMessages(roomId, { limit: 12 })
      .filter((m) => m.authorType !== 'system' && m.status === 'done' && m.id !== userMessage?.id && m.id !== talkMsg.id)
      .slice(-8)
      .map((m) => `${m.authorName || (m.authorType === 'user' ? '用户' : bot.name)}：${String(m.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)}`)
      .filter(Boolean);

    const files = item.files ?? [];
    const question = files.length ? (await runner.buildInput(cleanText, files, roomId)).promptText : cleanText;
    const images = files.map(readForModel).filter(Boolean);
    const promptParts = [
      memText ? `【历史记忆摘要】\n${memText}` : '',
      recentDone.length ? `【近期对话片段】\n${recentDone.join('\n')}` : '',
      snapshotPrompt || '',
      item.note ?? '',
      `用户刚问：\n${question}\n\n请直接结合上面的实时工作台快照与上下文，用 1～4 句自然口吻回答用户。`,
    ].filter(Boolean);
    const talkPrompt = promptParts.join('\n\n');

    const providerScope = providerLeaseScope(talkEntry.session.model, runner.model);
    await runner.providerUpdates.withLease(
      () => withTimeout(
        images.length ? talkEntry.session.prompt(talkPrompt, { images }) : talkEntry.session.prompt(talkPrompt),
        runner.config?.talkTimeoutMs ?? 60_000,
        '旁路回复超时，请稍后重试',
        { onTimeout: () => { try { talkEntry?.session?.abort?.()?.catch?.(() => {}); } catch { /* 已结束 */ } } },
      ),
      providerScope,
    );

    if (inflight.aborted || runner.aborting.has(roomId)) {
      const msg = runner.store.updateMessage(
        roomId,
        talkMsg.id,
        { status: 'aborted', error: '已按你的要求终止' },
        { silent: true },
      );
      runner.bus.emit('event', { t: 'msg.updated', roomId, msgId: talkMsg.id, msg });
      return;
    }

    if (responseFailure) throw new Error(responseFailure.error);
    const finalText = render().trim() || '后台正在推进当前任务，稍后给你同步最新进展。';
    const msg = runner.store.updateMessage(
      roomId,
      talkMsg.id,
      { text: finalText, status: 'done', usage },
      { silent: true },
    );
    runner.bus.emit('event', { t: 'msg.done', msg });
    recordSideContext(runner, roomId, botId, cleanText, finalText);
  } catch (err) {
    talkErr = err;
    // ★ 只有「用户真的取消」才算 aborted。
    //
    //   以前把裸 `err.name === 'AbortError'` 也算取消：上游网络栈/SDK 自己抛的
    //   AbortError（超时、连接被重置）会被标成 aborted，而客户端对 aborted
    //   消息是**整条隐藏**的 —— 用户 @ 完 bot 只看到"什么都没发生"
    //   （Mac 实机 UX-3 根因 2）。
    const cancelled = inflight.aborted || runner.aborting.has(roomId);
    const modelLabel = runner.store.getBot(botId)?.model || runner.modelLabel?.() || '';
    if (talkMsg) {
      const message = cancelled ? '已按你的要求终止' : withModelHint(modelFailure(err).error, modelLabel);
      const msg = runner.store.updateMessage(
        roomId,
        talkMsg.id,
        { status: cancelled ? 'aborted' : 'error', error: message },
        { silent: true },
      );
      runner.bus.emit('event', {
        t: cancelled ? 'msg.updated' : 'msg.error',
        roomId,
        msgId: talkMsg.id,
        error: message,
        msg,
      });
    } else if (!cancelled) {
      // 连气泡都还没建就失败了（等运行槽位超时 / 会话建不起来）：
      // 必须留一条**看得见**的错误，不能让用户以为 bot 断线（根因 2 的另一半）。
      const message = withModelHint(modelFailure(err).error, modelLabel);
      try {
        const msg = runner.store.appendMessage({
          roomId,
          authorType: 'bot',
          authorId: bot.id,
          authorName: bot.name,
          authorEmoji: bot.emoji,
          text: '',
          status: 'error',
          error: message,
          meta: {
            duplex: DUPLEX_KIND.sideReply,
            duringMsgId: duringMsgId ?? null,
            re: userMessage?.id ?? null,
          },
        });
        runner.bus.emit('event', { t: 'msg.error', roomId, msgId: msg.id, error: message, msg });
      } catch (appendErr) {
        log('旁路对话失败且错误气泡也发不出去：', appendErr?.message || appendErr);
      }
    }
    if (!cancelled) {
      // 同 turn-executor：上游原文在 responseFailure 上（抛出来的 Error 只有人话）
      const diagDetail = responseFailure?.detail || formatFailureDetail(err);
      const diagCode = responseFailure?.code || err?.code || err?.cause?.code || '';
      log(`旁路对话失败：${withModelHint(modelFailure(err).error, modelLabel)}${diagDetail ? ` [${diagDetail}]` : ''}`);
      recordFailure(runner.diagnostics ?? null, {
        phase: 'talk',
        roomId,
        roomName: runner.store.getRoom(roomId)?.name ?? '',
        botId: bot.id,
        botName: bot.name,
        model: modelLabel,
        status: responseFailure?.status ?? modelFailure(err).status ?? null,
        code: diagCode,
        summary: withModelHint(modelFailure(err).error, modelLabel),
        detail: diagDetail,
        ms: Date.now() - startedAt,
      });
    }
  } finally {
    try { unsubscribe?.(); } catch {}
    inflight.session = null;
    try { releaseEntry(talkEntry); } catch {}
    try { slotTicket?.release?.(); } catch {}
    runner.bus.emit('event', {
      t: 'typing',
      roomId,
      botId: bot.id,
      active: false,
      lane: 'talk',
      msgId: talkMsg?.id ?? null,
    });
    runner.requestLifecycle?.close?.(scope, talkErr, talkErr ? null : 'answer');
  }
}

/** 放在给工作会话的那句话前面：问的部分已经有人答了。 */
export const ASKED_ASIDE = '（这句话里的提问已经另外回答，你只照其中的要求做，不用再答。）';

/** 要求送到哪了，照实写给旁路：它看不到投递结果，容易顺口说成「已经照办」。 */
function relayNote(status) {
  const then = status === 'clarification' ? '还没有送到任何人手上：同时有几位在干，系统已经请用户 @ 其中一位。回答时照实说还没生效、需要点名'
    : status === 'failed' || status === 'uncertain' ? '没能确认送到，系统已经请用户核对。回答时照实说'
      : '已经转给正在干活的那一轮，等手上这一步跑完才看得到，同一步里已经发出去的操作拦不住。回答时说已转达、从下一步起生效，不要说已经照办或已经拦下';
  return `【用户这句话里还带着要求】${then}。`;
}

/** 一句话里既在问、又有要求：要求已经送去正在干的那一轮（status 是投递结果），问的部分由旁路马上答。 */
export function answerAside(runner, item, status = 'sent') {
  runTalkTurn(runner, { ...item, note: relayNote(status), scope: null })
    .catch((err) => log('旁路回答失败：', err?.message || err));
}

export async function runTalkTurn(runner, item) {
  const key = sessionKey(item.roomId, item.botId);
  const existing = runner.talkInflight.get(key);
  if (existing) {
    if (existing.next?.scope) {
      runner.requestLifecycle?.close?.(existing.next.scope, null, 'answer');
    }
    existing.next = item;
    return existing.promise;
  }

  const inflight = {
    aborted: false,
    turnController: new AbortController(),
    next: null,
    promise: null,
  };
  const promise = (async () => {
    let current = item;
    try {
      while (current) {
        inflight.turnController = new AbortController();
        await executeTalkItem(runner, current, inflight);
        if (inflight.aborted || runner.aborting.has(item.roomId) || !inflight.next) break;
        current = inflight.next;
        inflight.next = null;
      }
    } finally {
      if (inflight.next?.scope) {
        runner.requestLifecycle?.close?.(inflight.next.scope, null, 'answer');
      }
      if (runner.talkInflight.get(key) === inflight) {
        runner.talkInflight.delete(key);
      }
    }
  })();
  inflight.promise = promise;
  runner.talkInflight.set(key, inflight);
  return promise;
}
