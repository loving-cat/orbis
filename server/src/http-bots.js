/**
 * Bot 的 HTTP 接口：列表、新建、从其他空间复制、修改、删除。
 *
 * 登录和管理口的凭据在 http.js 里已经查过。这里只把请求交给 Bot 服务，再把结果写成回复。
 * 不是这里的接口返回 false，由 http.js 接着找。
 */
import { readBody } from './http-body.js';

const ONE_BOT = /^\/api\/bots\/([^/]+)$/;

export async function botRoutes({ req, res, pathname, device, bots, adminBody, send, fail }) {
  const { method } = req;
  const reply = (body) => { send(res, 200, body); return true; };
  const refuse = (status, r) => { fail(res, status, r.code, r.error); return true; };

  if (pathname === '/api/bots' && method === 'GET') return reply({ bots: bots.list() });

  if (pathname === '/api/bots' && method === 'POST') {
    const r = bots.create(await readBody(req), { createdBy: device.id, greet: true });
    return r.ok ? reply({ bot: r.bot }) : refuse(r.status, r);
  }

  if (pathname === '/api/bots/copy' && method === 'POST') {
    const r = bots.copy(await readBody(req));
    return r.ok ? reply({ bot: r.bot }) : refuse(r.status, r);
  }

  const id = pathname.match(ONE_BOT)?.[1];
  if (id && method === 'PATCH') {
    const r = bots.update(id, adminBody, { checkModel: 'resolve', checkCapacity: true });
    if (r.ok) return reply({ bot: r.bot });
    if (r.code === 'BOT_NOT_FOUND') return refuse(404, r);
    send(res, r.status, { error: r.error });
    return true;
  }
  if (id && method === 'DELETE') {
    const r = bots.remove(id);
    if (!r.ok) return refuse(400, r);
    const { ok: _ok, ...rest } = r;
    return reply(rest);
  }
  return false;
}
