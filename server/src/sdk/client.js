/**
 * Orbis 远程 HTTP / WebSocket SDK 客户端。
 *
 * 用于从外部 Node 脚本、CI、或独立进程控制已在运行中的 Orbis / Orbis 服务端实例；
 * 会自动从 `dataDir/local-token` 读本机凭据（或使用显式传入的 token），
 * 并在需要管理员一次性 nonce 的写接口上自动申请并携带 `x-orbis-nonce`。
 */
import { randomUUID } from 'node:crypto';
import { WebSocket as WsClient } from 'ws';
import { readLocalToken } from '../local-token.js';
import { ORBIS_ERROR_CODES as CODE, OrbisError, asOrbisError } from './errors.js';

function joinUrl(base, pathname) {
  return `${String(base).replace(/\/+$/, '')}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
}

function wsUrlFor(base, pathname, token) {
  const u = new URL(joinUrl(base, pathname));
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  if (token) u.searchParams.set('token', token);
  return u.toString();
}

const TASK_ROOT = '/api/task-runs';
const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TASK_PHASES = new Set(['active', 'needs_user', 'paused', 'done']);

function taskPath(id) {
  if (typeof id !== 'string' || !TASK_ID.test(id)) throw new OrbisError(CODE.E_INVALID_ARGUMENT, '任务 ID 不合法');
  return TASK_ROOT + '/' + id;
}

function invalidTaskResponse() {
  throw new OrbisError(CODE.E_HTTP, '任务接口响应不完整，请检查服务端版本');
}

/** 旧服务端会忽略 view=1，因此不能把旧快照或任意响应当成新版任务交付。 */
function readTaskView(value, expectedId = null, detail = false) {
  const { id, key, roomId, title, phase, state, reason, createdAt, updatedAt, result } = value ?? {};
  if (typeof id !== 'string' || !TASK_ID.test(id) || (expectedId !== null && id !== expectedId)
      || ![key, roomId, title, reason].every(item => typeof item === 'string')
      || !TASK_PHASES.has(phase) || !Number.isFinite(createdAt) || !Number.isFinite(updatedAt)
      || (phase === 'done' ? !['completed', 'cancelled'].includes(state) : state !== '')) {
    return invalidTaskResponse();
  }
  const view = { id, key, roomId, title, phase, state, reason, createdAt, updatedAt };
  if (!detail || state !== 'completed') return view;
  if (typeof result?.summary !== 'string' || !Array.isArray(result.files)) return invalidTaskResponse();
  const files = result.files.map(item => {
    if (typeof item?.id !== 'string' || !item.id) return invalidTaskResponse();
    if (item.missing === true && item.name == null) return { id: item.id, missing: true };
    const { name, mime, size, sha256 } = item;
    if (typeof name !== 'string' || typeof mime !== 'string' || !Number.isSafeInteger(size) || size < 0
        || (sha256 != null && typeof sha256 !== 'string')) return invalidTaskResponse();
    return { id: item.id, name, mime, size, sha256, ...(item.missing === true ? { missing: true } : {}) };
  });
  return { ...view, result: { summary: result.summary, files } };
}

/** 2.1.5 会忽略 view 参数，哪怕空列表也会返回 scope、nextCursor 等旧分页字段。 */
function readTaskList(response, maxItems = 50) {
  // 用旧分页包的已知标志识别不支持 view 的服务。允许新版追加字段，仍只返回公开字段。
  if (!Array.isArray(response?.tasks) || response.tasks.length > maxItems
      || Object.hasOwn(response, 'scope') || Object.hasOwn(response, 'nextCursor')) {
    return invalidTaskResponse();
  }
  return response.tasks.map(item => {
    const view = readTaskView(item);
    if (Object.hasOwn(item, 'result')) return invalidTaskResponse();
    return view;
  });
}

/** 远程任务门面。HTTP 错误仍由 request 包装，调用方可读 details.serverCode。 */
function remoteTasks(client) {
  // 旧端收到 POST 后已实际执行，等到解析响应时才发现不兼容就晚了。每次写前重验，兼容服务重启和降级。
  async function checkEndpoint() {
    readTaskList(await client.request('GET', TASK_ROOT + '?view=1&limit=1'), 1);
  }
  /** @param {string} id @returns {Promise<import('./tasks-facade.js').TaskView>} */
  const get = async id => readTaskView(await client.request('GET', taskPath(id) + '?view=1'), id, true);
  return {
    /**
     * @param {Omit<import('./tasks-facade.js').TaskInput,'key'> & {key?:string}} input
     * @returns {Promise<import('./tasks-facade.js').TaskView>}
     */
    async submit(input) {
      await checkEndpoint();
      const response = await client.request('POST', TASK_ROOT, { body: input });
      if (typeof response?.taskRunId !== 'string') return invalidTaskResponse();
      return readTaskView(response.view, response.taskRunId);
    },
    get,
    /** @param {{open?:boolean, limit?:number}} [options] @returns {Promise<import('./tasks-facade.js').TaskView[]>} */
    async list({ open = false, limit } = {}) {
      const query = new URLSearchParams({ view: '1' });
      if (open) query.set('open', '1');
      if (limit !== undefined) query.set('limit', String(limit));
      return readTaskList(await client.request('GET', TASK_ROOT + '?' + query));
    },
    /** @param {string} id @param {string} [reason] @returns {Promise<import('./tasks-facade.js').TaskView>} */
    async cancel(id, reason = '用户取消') {
      const pathname = taskPath(id);
      await checkEndpoint();
      // 控制协议使用目标版本 revision，不能误用事件游标或任务文件的 storeVersion。
      const taskRun = (await client.request('GET', pathname))?.taskRun;
      if (taskRun?.id !== id || !Number.isInteger(taskRun.revision) || taskRun.revision < 1) return invalidTaskResponse();
      if (taskRun.state === 'cancelled') return get(id);
      if (taskRun.state === 'completed') {
        throw new OrbisError(CODE.E_HTTP, '已完成的任务不能取消', {
          status: 409, serverCode: 'E_STATE', payload: { code: 'E_STATE', retryable: false },
        });
      }
      if (typeof taskRun.state !== 'string') return invalidTaskResponse();
      if (typeof reason !== 'string') throw new OrbisError(CODE.E_INVALID_ARGUMENT, '取消原因必须是文字');
      const response = await client.request('POST', pathname + '/control', {
        body: { type: 'cancel', commandId: randomUUID(), expectedRevision: taskRun.revision, reason },
      });
      if (!response?.applied || response.taskRunId !== id) return invalidTaskResponse();
      const cancelled = await get(id);
      if (cancelled.state !== 'cancelled') return invalidTaskResponse();
      return cancelled;
    },
  };
}

export class OrbisClient {
  constructor({
    baseUrl = 'http://127.0.0.1:8787',
    token = null,
    dataDir = null,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = WsClient,
    clientName = 'orbis-sdk',
  } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.dataDir = dataDir;
    this.token = token || (dataDir ? readLocalToken(dataDir) : null);
    this.fetch = fetchImpl;
    this.WebSocket = WebSocketImpl;
    this.clientName = clientName;
    this.tasks = remoteTasks(this);
  }

  refreshLocalToken() {
    if (this.dataDir) this.token = readLocalToken(this.dataDir);
    return this.token;
  }

  async request(method, pathname, { body, noncePurpose = null, headers = {} } = {}) {
    const reqHeaders = {
      'x-orbis-client': this.clientName,
      ...headers,
    };
    if (this.token) reqHeaders.authorization = `Bearer ${this.token}`;

    if (noncePurpose) {
      const issued = await this.request('POST', '/api/local-nonce', { body: { purpose: noncePurpose } });
      if (issued?.nonce) reqHeaders['x-orbis-nonce'] = issued.nonce;
    }

    const init = { method, headers: reqHeaders };
    if (body !== undefined) {
      reqHeaders['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await this.fetch(joinUrl(this.baseUrl, pathname), init);
    } catch (err) {
      // 网络层失败（DNS / 连接被拒 / TLS 握手）：也是 HTTP 失败的一种
      throw asOrbisError(err, CODE.E_HTTP, { method, path: pathname });
    }
    const text = await res.text();
    let json = {};
    if (text) {
      try { json = JSON.parse(text); } catch { json = { raw: text }; }
    }
    if (!res.ok) {
      // 服务端的 `code` 放在 `details.serverCode`（不覆盖 SDK 契约码）：
      // 宿主先按 E_HTTP 分支，再看 serverCode 细分。
      throw new OrbisError(CODE.E_HTTP, json?.error || `HTTP ${res.status}`, {
        status: res.status,
        method,
        path: pathname,
        serverCode: json?.code || null,
        payload: json,
      });
    }
    return json;
  }

  health() {
    return this.request('GET', '/health');
  }

  state() {
    return this.request('GET', '/api/state');
  }

  async listBots() {
    return (await this.request('GET', '/api/bots')).bots ?? [];
  }

  createBot(body) {
    return this.request('POST', '/api/bots', { body });
  }

  updateBot(id, patch) {
    const needsNonce = Object.hasOwn(patch ?? {}, 'mcpServers');
    return this.request('PATCH', `/api/bots/${encodeURIComponent(id)}`, {
      body: patch,
      noncePurpose: needsNonce ? 'policy' : null,
    });
  }

  deleteBot(id) {
    return this.request('DELETE', `/api/bots/${encodeURIComponent(id)}`, { noncePurpose: 'policy' });
  }

  async listRooms() {
    return (await this.state()).rooms ?? [];
  }

  createGroup(body) {
    return this.request('POST', '/api/rooms', { body });
  }

  deleteRoom(id) {
    return this.request('DELETE', `/api/rooms/${encodeURIComponent(id)}`, { noncePurpose: 'policy' });
  }

  /** 最近的一页；给 before（消息 id）就取它之前的一页。 */
  async messages(roomId, { limit = 100, before = null } = {}) {
    const from = before ? `&before=${encodeURIComponent(before)}` : '';
    const res = await this.request('GET', `/api/rooms/${encodeURIComponent(roomId)}/messages?limit=${limit}${from}`);
    return res.messages ?? [];
  }

  send(roomId, text, { mode, attachments, duplexMode, requestId } = {}) {
    return this.request('POST', `/api/rooms/${encodeURIComponent(roomId)}/send`, {
      body: { text, mode, attachments, duplexMode, requestId },
    });
  }

  abort(roomId, { scope = 'all' } = {}) {
    return this.request('POST', `/api/rooms/${encodeURIComponent(roomId)}/abort`, { body: { scope } });
  }

  /** 开新会话；不说就连记忆一起清。 */
  reset(roomId, { keepMemory = false } = {}) {
    return this.request('POST', `/api/rooms/${encodeURIComponent(roomId)}/reset`, { body: { memory: keepMemory ? 'keep' : 'forget' } });
  }

  updatePolicy(patch) {
    return this.request('PATCH', '/api/policy', { body: patch, noncePurpose: 'policy' });
  }

  upsertModelGroup(body) {
    if (body?.id) {
      return this.request('PATCH', `/api/model-groups/${encodeURIComponent(body.id)}`, {
        body,
        noncePurpose: 'policy',
      });
    }
    return this.request('POST', '/api/model-groups', { body, noncePurpose: 'policy' });
  }

  addMcpServer(body) {
    return this.request('POST', '/api/mcp', { body, noncePurpose: 'mcp' });
  }

  updateMcpServer(id, patch) {
    return this.request('PATCH', `/api/mcp/${encodeURIComponent(id)}`, { body: patch, noncePurpose: 'mcp' });
  }

  removeMcpServer(id) {
    return this.request('DELETE', `/api/mcp/${encodeURIComponent(id)}`, { noncePurpose: 'mcp' });
  }

  connectEvents(onEvent = () => {}) {
    return new Promise((resolve, reject) => {
      const url = wsUrlFor(this.baseUrl, '/ws', this.token);
      const socket = new this.WebSocket(url);
      let settled = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve({
          socket,
          close: () => new Promise((done) => {
            if (socket.readyState >= 2) { done(); return; }
            socket.once('close', () => done());
            socket.close();
          }),
        });
      };

      socket.on('message', (raw) => {
        try {
          const ev = JSON.parse(String(raw));
          onEvent(ev);
          if (!settled && ev?.t === 'hello') finish(null);
        } catch {}
      });
      socket.on('error', (err) => finish(asOrbisError(err, CODE.E_HTTP, { url })));
      socket.on('close', (code, reason) => {
        if (!settled) {
          finish(
            new OrbisError(CODE.E_HTTP, `WS closed before ready (${code}: ${reason || ''})`, {
              closeCode: code,
              reason: String(reason ?? ''),
            }),
          );
        }
      });
    });
  }
}

export function createOrbisClient(options = {}) {
  return new OrbisClient(options);
}

/** 向后兼容旧称 */
