/**
 * 任务 HTTP 路由：鉴权接入、查询/快照与命令翻译。
 *
 * 控制命令的持久回执、阶段恢复与副作用确认全部在 tasks/task-commands.js；
 * 这里只解析 HTTP、调用已通过服务并翻译结果。
 */
import { config } from './config.js';
import { newId } from './util.js';
import { projectTaskRun } from './tasks/task-transport.js';
import { scanIssueText, scanMeta, taskQuery } from './tasks/task-run-query.js';
import { createTaskCommands } from './tasks/task-commands.js';
import { createRequestReceipts } from './tasks/task-request-receipts.js';
import { createRequestResultService } from './tasks/task-request-result.js';
import path from 'node:path';

export function createTaskRunRoutes({ store, runner, commandDir = null }) {
  const commands = runner.taskCommands ?? createTaskCommands({ store, runner, taskRuns: store.taskRuns, commandDir });
  runner.taskCommands = commands;
  const requestReceipts = createRequestReceipts({ dir: path.join(config.dataDir, 'task-requests') });
  const requestResultService = createRequestResultService({ receipts: requestReceipts, taskRuns: store.taskRuns });
  const respond = (send, res, status, body) => {
    send(res, status, body);
    return true;
  };

  return async function handleTaskRoutes({ req, res, url, pathname, readBody, send, fail, device }) {
    const resultMatch = pathname.match(/^\/api\/request-results\/([^/]+)$/);
    if (resultMatch && req.method === 'GET') {
      const requestId = decodeURIComponent(resultMatch[1]);
      const requesterId = device?.id ?? 'device_unknown';
      const result = requestResultService.read({ requesterId, requestId });
      if (!result.ok) return fail(res, 500, result.code, result.text);
      return respond(send, res, 200, result.projection);
    }
    if (pathname !== '/api/task-runs' && !pathname.startsWith('/api/task-runs/')) return false;

    const scanIndex = () => taskQuery(store.taskRuns);
    const findRun = (id) => {
      const loaded = store.taskRuns.read(id);
      return loaded?.status === 'found' ? loaded.taskRun : null;
    };
    const nameOf = (botId) => store.getBot?.(botId)?.name ?? '';
    const snapshotOf = (run, idx = scanIndex(), { detail = false } = {}) => {
      const rootId = run.rootTaskId ?? run.id;
      const root = rootId === run.id ? run : idx.byId.get(rootId) ?? null;
      return projectTaskRun(run, {
        root, nameOf, children: idx.childrenOf(run), childrenComplete: idx.within(run).complete,
        // ★ C5：只有单条详情接口才投影 waterfall / telemetry / blackboard，
        //   列表接口保持轻量（否则每次列表都要把整棵树算一遍）。
        includeDetail: detail,
        now: Date.now(),
      });
    };

    const withTasks = async call => {
      // 身份只来自 HTTP 鉴权。权限校验、去重和可见范围都由任务服务处理。
      if (!device?.id) return respond(send, res, 401, { error: 'unauthorized', code: 'E_TOKEN', retryable: false });
      const tasks = runner.taskRuntime?.tasks;
      if (!tasks) return respond(send, res, 503, { error: '任务运行时未启用', code: 'TASK_RUNTIME_OFF' });
      try {
        const body = await call(tasks, { requesterId: device.id, source: { kind: 'client' } });
        return respond(send, res, 200, body);
      } catch (err) {
        if (!Number.isInteger(err?.status) || err.status < 400 || err.status > 599 || !err.code) {
          return respond(send, res, 500, { error: '任务服务暂时不可用', code: 'E_INTERNAL', retryable: true });
        }
        return respond(send, res, err.status, { error: err.message, code: err.code, retryable: err.retryable === true });
      }
    };

    // ---- 列表：活跃/历史/全部；根预算统一由 rootOf -> projectTaskRun 解析
    if (pathname === '/api/task-runs' && req.method === 'GET') {
      if (url.searchParams.get('view') === '1') {
        const limit = url.searchParams.get('limit');
        return withTasks((tasks, caller) => ({
          tasks: tasks.list(caller, { open: url.searchParams.get('open') === '1',
            ...(limit === null ? {} : { limit: Number(limit) }) }),
        }));
      }
      const scope = url.searchParams.get('scope') ?? 'all';
      const limit = Math.max(1, Math.min(Math.trunc(Number(url.searchParams.get('limit'))) || 200, 500));
      const encodeCursor = (item) => Buffer.from(JSON.stringify({ t: item.updatedAt ?? 0, id: item.id })).toString('base64url');
      const decodeCursor = (raw) => {
        if (!raw) return null;
        try {
          const parsed = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
          if (typeof parsed?.t === 'number' && typeof parsed?.id === 'string') return parsed;
        } catch {}
        return null;
      };
      const cursor = decodeCursor(url.searchParams.get('cursor'));
      // 先取页再投影，避免为未返回的历史任务计算摘要。
      const idx = scanIndex();
      const all = [...idx.taskRuns].sort((a, b) => {
        const byTime = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        return byTime !== 0 ? byTime : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      });
      const active = all.filter((t) => t.state !== 'completed' && t.state !== 'cancelled');
      const history = all.filter((t) => t.state === 'completed' || t.state === 'cancelled');
      const base = scope === 'active' ? active : scope === 'history' ? history : all;
      const filtered = cursor
        ? base.filter((t) => {
            const time = t.updatedAt ?? 0;
            return time < cursor.t || (time === cursor.t && t.id > cursor.id);
          })
        : base;
      const tasks = filtered.slice(0, limit).map((run) => snapshotOf(run, idx));
      const hasMore = filtered.length > tasks.length;
      const nextCursor = hasMore && tasks.length > 0 ? encodeCursor(tasks[tasks.length - 1]) : null;
      return respond(send, res, 200, {
        tasks, serverName: config.serverName, serverInstanceId: config.serverInstanceId,
        scope, ...scanMeta(idx), hasMore, complete: idx.complete && !hasMore, nextCursor,
        activeCount: active.length, historyCount: history.length,
      });
    }

    // ---- 用户直接建任务：来自任务板的「加一条任务」。
    //
    //   ★ 这是任务板与执行引擎之间缺失的那座桥。
    //
    //     以前「加一条任务」走的是 /api/tasks —— 纯备忘清单，
    //     和 TaskRun 执行引擎没有任何关系，所以用户加的任务永远不会被执行。
    //     用户的原话：「待办进了 但是也没有真实去执行」。
    //
    //   这里仅兼容旧字段与旧响应，统一走任务服务，绝不直接派发。
    if (pathname === '/api/task-runs' && req.method === 'POST') {
      const body = await readBody(req);
      const key = body?.key === undefined ? body?.requestId || newId('user_task_') : body.key;
      const detail = body?.detail === undefined ? body?.scope : body.detail;
      return withTasks(async (tasks, caller) => {
        const view = await tasks.submit(caller, {
          key, roomId: body?.roomId, title: body?.title,
          ...(detail === undefined ? {} : { detail }),
          ...(body?.deliverables === undefined ? {} : { deliverables: body.deliverables }),
          ...(body?.acceptance === undefined ? {} : { acceptance: body.acceptance }),
        });
        const created = findRun(view.id);
        const idx = scanIndex();
        return {
          task: created ? snapshotOf(created, idx) : null, taskRunId: view.id, view,
          ...scanMeta(created ? idx.within(created) : idx),
        };
      });
    }

    const match = pathname.match(/^\/api\/task-runs\/([^/]+)(\/events|\/control)?$/);
    if (!match) return respond(send, res, 404, { error: 'not found' });
    const taskRunId = decodeURIComponent(match[1]);
    const suffix = match[2] ?? '';

    if (!suffix && req.method === 'GET' && url.searchParams.get('view') === '1') {
      return withTasks((tasks, caller) => tasks.get(caller, taskRunId));
    }

    // ---- 权威快照 / 事件游标
    if ((suffix === '' || suffix === '/events') && req.method === 'GET') {
      const loaded = store.taskRuns.read(taskRunId);
      if (loaded.status === 'missing') return fail(res, 404, 'TASK_RUN_NOT_FOUND', '任务不存在');
      if (loaded.status !== 'found') return fail(res, 503, 'TASK_RUN_UNREADABLE', scanIssueText(taskRunId + '.json'));
      const since = Number(url.searchParams.get('since') ?? '0') || 0;
      // 单个任务的完整性只看它自己那棵树，别的坏文件不影响它
      const idx = scanIndex().within(loaded.taskRun);
      const snapshot = snapshotOf(loaded.taskRun, idx, { detail: true });
      const gap = since > 0 && Number(snapshot.storeVersion) - since > 1;
      return respond(send, res, 200, {
        taskRun: snapshot, authoritative: idx.complete, ...scanMeta(idx),
        cursor: Number(snapshot.storeVersion ?? 0), gap,
        serverName: config.serverName, serverInstanceId: config.serverInstanceId,
      });
    }

    // ---- 任务级控制：薄翻译
    if (suffix === '/control' && req.method === 'POST') {
      const body = await readBody(req);
      // 命令可能先写入回执、再构建响应，两份投影共用副作用之后的同一视图。
      let idx;
      const out = await commands.handle({
        taskRunId, body, device, findRun,
        snapshotOf: (run) => snapshotOf(run, idx ??= scanIndex().within(run)),
      });
      if (out.status >= 400) {
        const status = out.body.code === 'scan_incomplete' ? 503 : out.status;
        return fail(res, status, out.body.code ?? 'CONTROL_REJECTED', out.body.text ?? '控制被拒绝');
      }
      return respond(send, res, out.status, idx ? { ...out.body, ...scanMeta(idx) } : out.body);
    }

    return respond(send, res, 404, { error: 'not found' });
  };
}
