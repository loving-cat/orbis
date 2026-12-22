/** 扩展回连。仅绑定回环随机端口，令牌只对应一次进程启动，业务身份始终取自宿主。 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256File } from '../claimed-archive.js';

const BASE = '/api/ext/v1';
const MAX_BODY = 1024 * 1024;
const ROUTE = /^\/(tasks|actions)(?:\/([a-zA-Z0-9_-]{1,100})(\/cancel)?)?$/;
const STATES = new Set(['ok', 'attention']);
const errors = { E_INVALID: 400, E_TOKEN: 401, E_PERMISSION: 403, E_ROOM: 403,
  E_NOT_FOUND: 404, E_KEY_CONFLICT: 409, E_STATE: 409, E_LIMIT: 429, E_INTERNAL: 500 };
function deny(code = 'E_PERMISSION', message = '扩展没有该权限', status = errors[code]) {
  throw Object.assign(Error(message), { code, status });
}
const invalid = () => deny('E_INVALID', '请求格式不正确');
const notFound = () => deny('E_NOT_FOUND', '未找到此记录或接口');
const badToken = () => deny('E_TOKEN', '扩展令牌无效或已失效');

async function read(req) {
  const chunks = [];
  let length = 0;
  for await (const part of req) {
    length += part.length;
    if (length > MAX_BODY) deny('E_INVALID', '请求不能超过 1 MB', 413);
    chunks.push(part);
  }
  if (!length) return {};
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { invalid(); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) invalid();
  return data;
}

/** 不信任交换区已有目录、文件或客户端传入的路径，按真实交付编号重新取原件。 */
function copyResult(view, config, access) {
  if (!view.result?.files?.length) return view;
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(view.id)) invalid();
  const base = path.resolve(config.exchangeDir);
  if (config.workspace && base !== path.join(path.resolve(config.workspace), '_extensions', config.id)) deny();
  let dest = base;
  // 交换目录可由扩展写入。逐层 lstat 排除重定向，避免把文件复制到目录外。
  for (const part of ['', 'tasks', view.id]) {
    dest = path.join(dest, part);
    if (part) {
      try { fs.mkdirSync(dest); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    }
    const stat = fs.lstatSync(dest);
    if (!stat.isDirectory() || stat.isSymbolicLink()) deny();
    if (config.workspace) {
      const root = fs.realpathSync.native(config.workspace);
      if (path.relative(root, fs.realpathSync.native(dest)) !== path.relative(config.workspace, dest)) deny();
    }
  }
  const used = new Set();
  const files = view.result.files.map(item => {
    const { id, size, mime, sha256 } = item;
    const source = item.missing ? null : access.describe(id);
    const missing = { id, missing: true };
    if (!source?.path || !sha256 || source.sha256 !== sha256) return missing;
    const st = fs.lstatSync(source.path);
    if (!st.isFile() || st.size !== size || sha256File(source.path) !== sha256) return missing;
    const plain = path.basename(String(item.name ?? '').replaceAll('\\', '/')).replace(/[\x00-\x1f<>:"|?*]/g, '_').replace(/[. ]+$/, '');
    const baseName = plain && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(plain) ? plain : 'file';
    let name = baseName;
    for (let i = 2; used.has(name.toLowerCase()); ++i) name = i + '-' + baseName;
    used.add(name.toLowerCase());
    const target = path.join(dest, name);
    const tmp = path.join(dest, '.copy-' + crypto.randomUUID());
    fs.copyFileSync(source.path, tmp, fs.constants.COPYFILE_EXCL);
    try {
      if (sha256File(tmp) !== sha256) return missing;
      // 原子替换，不跟随目标文件的符号链接，不改已有硬链接的内容。
      fs.renameSync(tmp, target);
    } finally { try { fs.unlinkSync(tmp); } catch {} }
    return { id, name, size, mime, sha256, path: target };
  });
  return { ...view, result: { summary: view.result.summary, files } };
}

export function extensionCaller(config, current = () => config) {
  const { id, manifest } = config;
  return { requesterId: 'ext_' + id, source: { kind: 'extension', id, name: manifest.name },
    // 排队等待可能跨越停用、令牌轮换或会话撤权。每次授权时都要重读。
    get rooms() {
      const next = current();
      return next?.enabled && next.manifest.permissions.includes('tasks') ? [...next.rooms] : [];
    },
    maxOpen: config.maxOpen ?? 3, maxRuns: 30 };

}

export function createExtensionApi({ resolve, tasks, access, ledger, lookupCall, onStatus, canWrite = () => true, redact = (_, s) => s }) {
  const tokens = new Map();
  const slots = new Map();
  let address;
  function issue(id) {
    if (!address) throw Error('扩展回连接口未启动');
    const old = slots.get(id);
    if (old) tokens.delete(old);
    const token = crypto.randomBytes(32).toString('base64url');
    tokens.set(token, id);
    slots.set(id, token);
    return { url: address + BASE, token, revoke() {
      tokens.delete(token);
      if (slots.get(id) === token) slots.delete(id);
    } };
  }
  function authorize(token) {
    const id = tokens.get(token);
    const config = id ? resolve(id) : null;
    if (!config?.enabled || config.id !== id) badToken();
    return config;
  }
  async function dispatch(req, token) {
    if (req.headers.origin || req.headers.host !== address.slice(7)) deny();
    if (!req.url.startsWith(BASE + '/')) notFound();
    const url = new URL(req.url, address);
    if (!url.pathname.startsWith(BASE + '/')) notFound();
    const route = url.pathname.slice(BASE.length);
    const body = await read(req);
    const config = authorize(token);
    const { manifest, id } = config;
    const method = req.method;
    const callId = req.headers['x-orbis-call'];
    const actor = callId ? lookupCall(id, callId) : null;
    if (callId && !actor) deny();
    const caller = extensionCaller(config, () => {
      if (tokens.get(token) !== id || (callId && !lookupCall(id, callId))) return null;
      const next = resolve(id);
      if (method !== 'GET' && !canWrite(id)) return null;
      return next?.revision === config.revision ? next : null;
    });
    const open = url.searchParams.get('open') === '1';
    if (route === '/status' && method === 'PUT') {
      if (!STATES.has(body.state) || (body.message != null && typeof body.message !== 'string')) invalid();
      onStatus(id, { state: body.state, message: redact(id, body.message ?? '').slice(0, 500) });
      return { ok: true };
    }
    if (method !== 'GET' && !canWrite(id)) deny('E_STATE', '等待扩展启动完成后再提交');
    const match = ROUTE.exec(route);
    const canTask = manifest.permissions.includes('tasks');
    if (route === '/rooms' && method === 'GET') {
      if (!canTask) deny();
      return { rooms: tasks.rooms(caller) };
    }
    if (!match) notFound();
    const [, collection, ref, cancelling] = match;
    if (collection === 'tasks') {
      if (!canTask) deny();
      if (method === 'GET' && !cancelling) return ref
        ? copyResult(tasks.get(caller, ref), config, access) : { tasks: tasks.list(caller, { open }) };
      if (method === 'POST' && !ref) {
        if (actor?.effect === 'read') deny();
        if (redact(id, JSON.stringify(body)) !== JSON.stringify(body)) invalid();
        return tasks.submit(caller, body);
      }
      if (method === 'POST' && cancelling) {
        if (actor?.effect === 'read') deny();
        return tasks.cancel(caller, ref, redact(id, String(body.reason ?? '扩展取消')));
      }
    } else {
      if (!Object.keys(manifest.actions).length) deny();
      if (method === 'GET' && !cancelling) {
        const records = ledger(id);
        return ref ? records.get(ref) : { actions: await records.list({ open }) };
      }
      if (method === 'POST' && cancelling) {
        if (actor?.effect === 'read') deny();
        return ledger(id).cancel(ref);
      }
      if (method === 'POST' && !ref) {
        if (!Object.hasOwn(manifest.actions, body.type) || (actor && actor.effect !== 'outbound')) deny();
        const context = actor ? { roomId: actor.roomId, taskId: actor.taskRunId, callId } : {};
        if (!actor && body.taskId != null) {
          if (!canTask) deny();
          const task = tasks.get(caller, body.taskId);
          Object.assign(context, { taskId: task.id, roomId: task.roomId });
        }
        const { key, type, target, summary, preview, payload, files, runAt, expiresAt } = body;
        // 文件复制期间可能撤销了本轮令牌或会话授权。落盘前由台账再次核对。
        context.canWrite = () => tokens.get(token) === id && canWrite(id)
          && (!callId || Boolean(lookupCall(id, callId)));
        return ledger(id).submit({ key, type, target, summary, preview, payload, files, runAt, expiresAt }, context);
      }
    }
    notFound();
  }

  const server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const token = /^Bearer ([\w-]+)$/.exec(req.headers.authorization ?? '')?.[1];
    const send = (code, body) => {
      if (res.destroyed) return;
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      authorize(token);
      const result = await dispatch(req, token);
      authorize(token);
      send(200, result);
    } catch (err) {
      const code = Object.hasOwn(errors, err?.code) ? err.code : 'E_INTERNAL';
      const status = err?.status === 413 ? 413 : errors[code];
      const detail = code === 'E_INTERNAL' ? '核心接口暂时不可用' : redact(tokens.get(token), err.message);
      send(status, { error: detail, code, retryable: code === 'E_INTERNAL' || code === 'E_LIMIT' });
    }
  });
  return {
    issue,
    async start() {
      if (address) return;
      await new Promise((ok, fail) => {
        server.once('error', fail);
        server.listen(0, '127.0.0.1', () => { server.off('error', fail); ok(); });
      });
      address = 'http://127.0.0.1:' + server.address().port;
      server.unref();
    },
    async close() {
      tokens.clear(); slots.clear(); address = null;
      if (!server.listening) return;
      await new Promise(done => { server.close(done); server.closeAllConnections(); });
    },
  };
}
