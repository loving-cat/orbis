/** 主服务的用户操作。扩展进程的回连接口没有任何管理或批准路由。 */
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { isExtensionId, record, rejectExtension } from './manifest.js';

const ITEM = /^\/api\/extensions\/([a-z][a-z0-9-]{1,23})(?:\/(enable|disable|actions))?(?:\/(xa_[0-9a-f]{64})(?:\/(decide|files\/(\d{1,3})))?)?$/;
const OPTIONS = ['botIds', 'rooms', 'settings', 'maxOpen', 'enabled'];

function patch(input) {
  if (!record(input)) rejectExtension('扩展配置必须是对象');
  return Object.fromEntries(OPTIONS.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
}

export async function extensionRoutes({ req, res, url, pathname, device, channel, local, admin, system, send, readBody }) {
  const error = (status, code, text) => send(res, status, { code, error: text, retryable: status >= 500 });
  const missing = () => error(404, 'E_NOT_FOUND', '扩展、动作或附件不存在');
  if (!system) return error(503, 'E_STATE', '扩展宿主尚未就绪');
  const method = req.method;
  if (method !== 'GET' && !admin?.nonce) return missing();
  const ok = value => send(res, 200, value);
  const canManage = Boolean(local && device?.isLocal);
  const updated = result => ok({ extension: system.get(result.id) });
  try {
    // 连上时只读这一个接口。等待清单和 /api/state 里的是同一份，读不出来时省略。
    if (method === 'GET' && pathname === '/api/extensions') {
      return ok({ extensions: system.list(), canManage, extensionActions: await system.waiting() });
    }
    const parsed = ITEM.exec(pathname);
    if (!parsed || !isExtensionId(parsed[1])) return missing();
    const [, id, verb, ref, operation, index] = parsed;
    if (ref && verb !== 'actions') return missing();
    if (method !== 'GET' && verb !== 'disable' && operation !== 'decide' && !canManage) {
      return error(403, 'E_PERMISSION', '安装、配置、启用和卸载扩展需在本机操作');
    }
    if (method === 'POST' && pathname === '/api/extensions/install') {
      const body = await readBody(req);
      if (typeof body?.source !== 'string' || !body.source.trim()) rejectExtension('需要本机扩展路径');
      // 首装必须停用。更新保留当前开关状态，启用需单独请求。
      const options = patch(body);
      delete options.enabled;
      if (body.expect !== undefined) options.expect = body.expect;
      if (body.confirm !== undefined) options.confirm = body.confirm;
      return updated(await system.install(body.source, options));
    }
    const extension = system.get(id);
    if (!extension && verb !== 'actions') return missing();
    if (!verb) {
      if (method === 'GET') return ok({ extension, canManage });
      if (method === 'PATCH') return updated(await system.configure(id, patch(await readBody(req))));
      if (method === 'DELETE') return ok(await system.uninstall(id));
    }
    if (method === 'POST' && verb === 'enable') return updated(await system.enable(id));
    if (method === 'POST' && verb === 'disable') return updated(await system.disable(id));
    if (verb !== 'actions') return missing();
    const ledger = system.ledger(id);
    if (!ledger) return missing();
    if (method === 'GET') {
      if (!ref) {
        const q = url.searchParams;
        return ok(await ledger.pageAsync({ open: q.get('open') === '1', before: q.get('before'),
          limit: q.has('limit') ? Number(q.get('limit')) : 50 }));
      }
      if (!operation) return ok(ledger.get(ref));
      if (index != null) {
        const file = await ledger.fileAsync(ref, Number(index));
        res.writeHead(200, {
          'cache-control': 'no-store', 'content-type': 'application/octet-stream',
          'content-disposition': 'attachment', 'x-content-type-options': 'nosniff',
        });
        return await pipeline(fs.createReadStream(file), res);
      }
    }
    if (method === 'POST' && operation === 'decide') {
      const body = await readBody(req);
      // 等请求正文期间可能已停用或换版。只允许本次读到的台账接收决定。
      if (system.ledger(id) !== ledger) return error(409, 'E_STATE', '扩展已变化，请重新核对');
      const proof = device?.isStatic || device?.isLocal ? 'local' : channel;
      return ok(await ledger.decideAsync(ref, body?.decision, { channel: proof }));
    }
    return missing();
  } catch (err) {
    if (res.headersSent) { res.destroy(); return; }
    if (['INVALID_JSON', 'BODY_TOO_LARGE'].includes(err.code)) throw err;
    if (err.code === 'E_CONFIRM' && err.status === 403) {
      return send(res, 403, { code: err.code, error: err.message, retryable: false,
        manifest: err.manifest, fingerprint: err.fingerprint });
    }
    if ([400,403,404,409,429].includes(err.status)) return error(err.status, err.code, err.message);
    return error(500, 'E_INTERNAL', '扩展操作失败，请检查扩展状态');
  }
}
