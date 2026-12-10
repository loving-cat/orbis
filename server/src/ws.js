/**
 * WebSocket 通道：手机 App 的长连接。
 *
 * 上行：{t:"send"|"abort"|"reset"|"ping"}
 * 下行：hello / msg.* / bot.updated / room.* / typing / pong / error
 */
import { WebSocketServer } from 'ws';
import path from 'node:path';
import { config as defaultConfig } from './config.js';
import { store as defaultStore } from './store.js';
import { VERSION } from './version.js';
import { bus as defaultBus } from './bus.js';
import { openRequest, createRequestLifecycle, resumeAdmitted } from './coordination/task-request-gate.js';
import { createRequestResultService, createTerminalPublisher } from './tasks/task-request-result.js';
import { createRequestReceipts } from './tasks/task-request-receipts.js';
import { projectTaskRunList } from './tasks/task-projection.js';
import { attachmentDeletionRevision, withoutDeletedAttachments } from './attachments.js';
import { serverInfo, LOCAL_DEVICE, hostAllowed, isLoopback, isLocalToken } from './http.js';
import { log, timingSafeEqual } from './util.js';
import { activeTls } from './tls.js';
import { collectActiveTyping } from './runner/runner-utils.js';
import { isStreamEvent, normalizePresence, shouldDeliver } from './ws-presence.js';
import { createDeltaCoalescer } from './ws-delta-coalescer.js';
import { liteMessage } from './message-payload.js';

/**
 * 首次接单请求的发送：预约 → 作用域 → 理解轮 → 收尾。
 * 并发同 requestId 的第二个请求只会拿到 queued/inflight，不会起第二轮理解。
 */
async function startAdmittedSend({
  runner, store, taskRequestReceipts, socket, roomId, requestId, text, attachments = [], mode, clientId = null, duplexMode = 'auto',
}) {
  const room = store.getRoom(roomId);
  if (room?.kind === 'group') {
    // 普通群聊保持原行为：requestId 只做同键去重，不把群消息当首次接单
    const opened = openRequest({ receipts: taskRequestReceipts, taskRuns: store.taskRuns,
    requesterId: socket.device?.id ?? 'device_unknown', requestId, roomId, text, attachments, mode });
    if (opened.status === 'done') { socket.send(JSON.stringify({ t: 'ack', clientId, requestId, duplicate: true, accepted: true })); return; }
    if (opened.status === 'inflight') { socket.send(JSON.stringify({ t: 'queued', clientId, requestId, inProgress: true })); return; }
    if (opened.status === 'conflict' || opened.status === 'corrupt') { socket.send(JSON.stringify({ t: 'error', error: opened.text, code: opened.code, clientId, requestId })); return; }
    let failure = null;
    let handledAsync = false;
    try {
      const result = await runner.send(roomId, text, {
        mode, attachments, flushMerge: true, requestId, groupScope: opened.scope, duplexMode,
      });
      handledAsync = result?.scopeHandled === true;
      if (clientId) socket.send(JSON.stringify({ t: 'ack', clientId, messageId: result.userMessage?.id, requestId }));
    } catch (err) {
      failure = err;
      socket.send(JSON.stringify({ t: 'error', error: String(err?.message || err), code: err?.code, clientId, requestId }));
    } finally {
      if (!handledAsync) {
        runner.requestLifecycle?.close?.(opened.scope, failure, failure ? null : 'answer');
      }
    }
    return;
  }
  const opened = openRequest({
    receipts: taskRequestReceipts,
    taskRuns: store.taskRuns,
    requesterId: socket.device?.id ?? 'device_unknown',
    requestId, roomId, text, attachments, mode,
  });
  if (opened.status === 'done') {
    const resumed = await resumeAdmitted({ store, taskRuns: store.taskRuns, scope: opened.scope });
    socket.send(JSON.stringify({
      t: 'ack', clientId, requestId, duplicate: true,
      accepted: resumed.ok !== false && resumed.accepted === true,
      taskRunId: resumed.taskRunId ?? opened.receipt?.taskRunId ?? null,
      admissionPending: resumed.ok === false,
    }));
    return;
  }
  if (opened.status === 'inflight') {
    socket.send(JSON.stringify({ t: 'queued', clientId, requestId, inProgress: true }));
    return;
  }
  if (opened.status === 'conflict' || opened.status === 'corrupt') {
    socket.send(JSON.stringify({ t: 'error', error: opened.text ?? '请求被拒绝', code: opened.code, clientId, requestId }));
    return;
  }
  try {
    // 信封交给 runner：真正取得执行权时才激活作用域，该轮真正结束时才收尾
    const result = await runner.send(roomId, text, {
      mode, attachments, flushMerge: true, requestId, request: { scope: opened.scope }, duplexMode,
    });
    if (clientId) socket.send(JSON.stringify({
      t: 'ack', clientId, messageId: result.userMessage?.id, requestId,
      queued: result.queued === true,
    }));
  } catch (err) {
    // 入队前就失败：本次请求明确失败，允许同 requestId 重试
    runner.requestLifecycle?.close?.(opened.scope, err);
    socket.send(JSON.stringify({ t: 'error', error: String(err?.message || err), code: err?.code, clientId, requestId }));
  }
}

export function attachWs(server, { runner }) {
  const config = runner?.config ?? defaultConfig;
  const store = runner?.store ?? defaultStore;
  const bus = runner?.bus ?? defaultBus;
  const taskRequestReceipts = createRequestReceipts({ dir: path.join(config.dataDir, 'task-requests') });

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: (info) => verifyWsClient(info, config),
    // ★ 跨帧压缩（手机端省流），服务端按消息重置窗口时才应用 1 KB 阈值。
    //   level 3 实测比 level 1 **体积小约 10 倍**、CPU 反而更低 —— 流式增量的
    //   重复率极高，低压缩级别会产出「二次膨胀」的块，多压一点反而省事。
    //   ws 将 serverNoContextTakeover 显式设为 false 时会对要求逐条重置的客户端回 HTTP 400，省略后默认仍复用窗口。
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 3 },
      clientNoContextTakeover: true, // 手机发送时逐条重置压缩窗口
    },
  });
  // 远程客户端的流式增量按 250ms 合并（本机回环客户端不走这条路，行为完全不变）
  const coalescer = createDeltaCoalescer({ intervalMs: 250 });
  const requestResultService = createRequestResultService({ receipts: taskRequestReceipts, taskRuns: store.taskRuns });
  const publishTerminal = createTerminalPublisher({
    service: requestResultService,
    // 事件按原请求来源设备投递；不向所有设备广播别人的确认
    emit: (event) => {
      for (const client of wss.clients) {
        if (client.device?.id === event.requesterId) {
          try { client.send(JSON.stringify(event)); } catch {}
        }
      }
    },
  });
  runner.setRequestLifecycle?.(createRequestLifecycle({
    receipts: taskRequestReceipts, taskRuns: store.taskRuns, onTerminal: publishTerminal,
  }));

  const resolveDevice = (req) => {
    const url = new URL(req.url, 'http://localhost');
    const auth = String(req.headers.authorization || '');
    const token = url.searchParams.get('token') || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
    if (token && token.length) {
      if (config.staticToken && timingSafeEqual(token, config.staticToken)) {
        return { id: 'static', name: 'static-token' };
      }
      // ★ 本机 token：和 HTTP 用同一份凭据（见 http.js 的 isLocalTokenValid）。
      // ★ 必须同时来自 loopback：只校验 token 就等于“谁拿到这串 token 都能冒充本机设备”，
      //   而本机 token 的强度远低于设备 token（它经常出现在本地脚本/日志里）。
      if (config.trustLocal && isLoopback(req) && isLocalToken(token, config.dataDir)) {
        return { ...LOCAL_DEVICE };
      }
      const device = store.findDeviceByToken(token);
      if (device) store.touchDevice(token);
      return device;
    }
    return null;
  };

  wss.on('connection', (socket, req) => {
    const device = resolveDevice(req);
    if (!device) {
      socket.send(JSON.stringify({ t: 'error', error: 'unauthorized' }));
      socket.close(4401, 'unauthorized');
      return;
    }
    socket.device = device;
    // 局域网 / 中转进来的手机算远程：流式增量要合并、按可见性过滤
    socket.remote = !isLoopback(req, config);
    // 没上报过 presence 的老 App / SDK 保持"全收"（null 就是未上报）
    socket.presence = null;
    socket.isAlive = true;
    socket.on('pong', () => {
      socket.isAlive = true;
    });

    // ★ 任务快照只扫一次盘，三个字段共用这一份结果。
    //
    //   原来 taskRuns / taskRunMeta / recentTaskRuns 各是一个 IIFE，
    //   每个都调一次 listAll()（全量读盘 + JSON.parse + 契约校验），
    //   rootOf 还要逐条 read()。每次设备建立 WS 连接都要付三份成本。
    //   重连频繁时这一下很明显，所以先算好再交给 hello 载荷。
    const scan = store.taskRuns.listAll?.();
    const runs = scan?.taskRuns ?? scan ?? [];
    const byId = new Map(runs.map((r) => [r.id, r]));
    const rootOf = (run) => {
      const rootId = run.rootTaskId ?? run.id;
      if (rootId === run.id) return run;
      const hit = byId.get(rootId);
      if (hit) return hit;
      // 根不在扫描结果里（损坏/缺失）时回落直读，结果与原来相同
      const loaded = store.taskRuns.read(rootId);
      return loaded?.status === 'found' ? loaded.taskRun : null;
    };
    // 子任务索引：复用上面已扫过的 runs，不再额外扫盘（review 里点过这个成本）。
    const kids = new Map();
    for (const r of runs) {
      const parent = r?.parentTaskId;
      if (!parent) continue;
      let arr = kids.get(parent);
      if (!arr) kids.set(parent, (arr = []));
      arr.push(r);
    }
    const childrenOf = (run) => (kids.get(run.id) ?? [])
      // 与 /api/task-runs 同一套口径：只看本版本（revision）的子任务
      .filter((r) => (r.parentRevision ?? r.revision) === run.revision);
    const nameOf = (botId) => store.getBot?.(botId)?.name ?? '';
    const activeCount = runs.filter(
      (r) => r.state !== 'completed' && r.state !== 'cancelled',
    ).length;
    const snap = {
      // 活跃任务权威快照：断线重连靠它补齐；仍以 taskRun.* 增量更新
      // 活跃任务权威快照（含完整性与根预算）+ 最近终态（历史入口）
      taskRuns: projectTaskRunList(runs, {
        includeDone: false, limit: 200, rootOf, nameOf, childrenOf,
      }),
      taskRunMeta: {
        activeCount,
        activeComplete: activeCount <= 200,
        activeLimit: 200,
      },
      recentTaskRuns: projectTaskRunList(runs, {
        includeDone: true, limit: 500, rootOf, nameOf, childrenOf,
      })
        .filter((t) => t.state === 'completed' || t.state === 'cancelled')
        .slice(0, 30),
    };

    socket.send(
      JSON.stringify({
        t: 'hello',
        serverName: config.serverName,
        version: VERSION,
        // ★ 能力声明：老 App 不认识这个字段会忽略；新 App 靠它决定要不要发
        //   `presence` —— ≤2.1.3 的服务端没有这条命令，发了就是一条
        //   `unknown command: presence` 弹窗。加能力只加在这里，别让 App 猜版本号。
        capabilities: { presence: true },
        server: serverInfo(runner),
        device,
        // 房间摘要里的 lastMessage 同样瘦身：hello 是手机上最重的一帧
        rooms: store.listRooms({ summaries: true }).map((room) => ({
          ...room, lastMessage: liteMessage(withoutDeletedAttachments(room.lastMessage)),
        })),
        bots: store.listBots(),
        attachmentDeletionRevision: attachmentDeletionRevision(),
        taskRuns: snap.taskRuns,
        taskRunMeta: snap.taskRunMeta,
        recentTaskRuns: snap.recentTaskRuns,
        // 主控汇总：断线重连/服务端重启后界面要立刻恢复浮窗，不能等下一次变更事件
        summaries: store.pendingChiefSummaries(),
        // 「谁在干活」：重连后不能等下一次 typing 事件（那一轮可能已经在跑了一半）
        activeTyping: collectActiveTyping(runner),
      }),
    );
    log(`📱 ${device.name} 已连接（在线 ${wss.clients.size}）`);
    socket.on('message', async (raw) => {
      let cmd;
      try {
        cmd = JSON.parse(raw.toString());
      } catch {
        return;
      }
      try {
        switch (cmd.t) {
          case 'ping':
            socket.send(JSON.stringify({ t: 'pong', ts: cmd.ts ?? null, serverTs: Date.now() }));
            break;
          case 'presence': {
            // 客户端自报「前台？正在看哪个房间？」——不回包（这是纯投递提示）
            const next = normalizePresence(cmd);
            if (next) {
              socket.presence = next;
              // 已经排队但要发出去的帧，可能因为切到后台而不再需要
              coalescer.resweep(socket, (event) => shouldDeliver(event, socket));
            }
            break;
          }
          case 'send': {
            const hasRequestId = cmd.requestId !== undefined && cmd.requestId !== null && String(cmd.requestId).length > 0;
            const rawRequestId = hasRequestId ? String(cmd.requestId) : '';
            const requestIdValid = /^[A-Za-z0-9_-]{6,128}$/.test(rawRequestId);
            if (hasRequestId && !requestIdValid) {
              socket.send(JSON.stringify({ t: 'error', error: 'requestId 必须是 6-128 位字母数字/下划线/连字符', code: 'BAD_REQUEST_ID', clientId: cmd.clientId ?? null, requestId: rawRequestId }));
              break;
            }
            if (!hasRequestId) {
              const { userMessage } = await runner.send(cmd.roomId, cmd.text, {
                mode: cmd.mode,
                attachments: cmd.attachments,
                flushMerge: cmd.flushMerge === true,
                duplexMode: cmd.duplexMode,
              });
              if (cmd.clientId) socket.send(JSON.stringify({ t: 'ack', clientId: cmd.clientId, messageId: userMessage.id }));
              break;
            }

            await startAdmittedSend({
              runner, store, taskRequestReceipts, socket, roomId: cmd.roomId, requestId: rawRequestId,
              text: cmd.text, attachments: cmd.attachments, mode: cmd.mode,
              clientId: cmd.clientId ?? null,
              duplexMode: cmd.duplexMode ?? 'auto',
            });
            break;
          }
          case 'abort':
            await runner.abort(cmd.roomId, { scope: cmd.scope ?? 'all' });
            break;
          case 'reset':
            runner.resetRoomSessions(cmd.roomId);
            socket.send(JSON.stringify({ t: 'room.reset', roomId: cmd.roomId }));
            break;
          default:
            socket.send(JSON.stringify({ t: 'error', error: `unknown command: ${cmd.t}` }));
        }
      } catch (err) {
        socket.send(
          JSON.stringify({ t: 'error', error: String(err?.message || err), code: err?.code, clientId: cmd?.clientId }),
        );
      }
    });

    socket.on('close', () => {
      coalescer.dropClient(socket);
      log(`📱 ${device.name} 断开（在线 ${wss.clients.size}）`);
    });
    socket.on('error', () => {});
  });

  const forward = (event) => {
    // 设备被移除：立刻断开它的在线连接（否则它靠长连接还能继续收消息）
    if (event.t === 'device.revoked') {
      for (const client of wss.clients) {
        if (client.device?.id && client.device.id === event.id) {
          try {
            client.close(4401, 'device revoked');
          } catch {}
        }
      }
      return;
    }
    let outgoing = event.msg ? { ...event, msg: withoutDeletedAttachments(event.msg) } : event;
    const last = event.roomPreview?.lastMessage;
    if (last) {
      // 房间侧栏不展示工具步骤。即使预览指向仍在流式的气泡，也只发计数。
      const lastMessage = { ...withoutDeletedAttachments(last), steps: [], stepCount: last.stepCount ?? last.steps?.length ?? 0 };
      outgoing = { ...outgoing, roomPreview: { ...event.roomPreview, lastMessage } };
    }
    const stream = isStreamEvent(outgoing);
    // 非流式事件只序列化一次（热路径）；流式事件在合并窗口关闭时才序列化
    const payload = stream ? null : JSON.stringify(outgoing);
    let localPayload = null; // 流式事件发给本机客户端时的懒序列化（多半只有一个本机端）
    for (const client of wss.clients) {
      if (client.readyState !== 1) continue;
      if (!shouldDeliver(outgoing, client)) continue;
      if (stream) {
        // 远程客户端：合并到 250ms 一帧（同 msgId 只留最新）；本机端逐帧原样发
        if (client.remote) {
          coalescer.push(client, outgoing);
          continue;
        }
        if (localPayload === null) localPayload = JSON.stringify(outgoing);
        client.send(localPayload);
        continue;
      }
      // ★ 非流式事件（msg.done / msg.error / …）先丢掉同 msgId 的待发流式帧，
      //   否则迟到的 delta 会把已经完成的气泡翻回 streaming。
      //   ★ 真实事件里 msg.done / msg.updated 只带 `msg.id`（stream-bubbles.js、
      //   store.js 都是这么发的），没有顶层 msgId —— 只看顶层就永远 drop(undefined)，
      //   迟到的 delta 照样把完成的气泡翻回 streaming。
      const eventMsgId = outgoing.msgId ?? outgoing.msg?.id;
      if (eventMsgId) coalescer.drop(client, eventMsgId);
      client.send(payload);
    }
  };
  bus.on('event', forward);

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (!client.isAlive) {
        client.terminate();
        continue;
      }
      client.isAlive = false;
      client.ping();
    }
  }, 30_000);
  heartbeat.unref?.();

  wss.on('close', () => {
    clearInterval(heartbeat);
    coalescer.close();
    bus.off('event', forward);
  });

  return wss;
}

/**
 * WS 握手校验：Upgrade 不经过 HTTP 处理器，要单独防 DNS rebinding / 跨站劫持。
 * - Host 必须是本机名/本机 IP
 * - 带 Origin（浏览器）时，Origin 必须指向本服务自身（同 host 同端口）
 */
export function verifyWsClient({ origin, req }, cfg = defaultConfig) {
  if (!hostAllowed(req.headers.host, cfg)) return false;
  if (!origin) return true; // 原生 App 不发 Origin
  let o;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  // 反代 / HTTPS：浏览器发的 Origin 和 Host 完全同源时直接放行 ——
  // 那个端口可能是 TLS 端口或反代端口，跟明文 HTTP 的 cfg.port 不是同一个数。
  const reqHost = String(req.headers.host ?? '').trim().toLowerCase();
  if (reqHost && o.host.toLowerCase() === reqHost && hostAllowed(o.host, cfg)) return true;
  const port = o.port || (o.protocol === 'https:' ? '443' : '80');
  const tlsPort = activeTls()?.port;
  return hostAllowed(o.host, cfg) && (port === String(cfg.port) || (tlsPort && port === String(tlsPort)));

}
