/**
 * 空间网关：`/s/<编号>/…` 去掉前缀，转给那个空间的子进程。
 *
 * 身份、本机与否、一次性凭据都在这里核对，结果写进 `x-orbis-source`，子进程只认这一份。
 * 设备的 token 不往下传。
 */
import http from 'node:http';
import net from 'node:net';
import { WebSocketServer } from 'ws';

import { redeemNonce } from '../local-nonce.js';
import {
  authenticate, isLoopback, NONCE_HEADER, refusal, sealSource, SOURCE_HEADER, verifyWsClient,
} from '../request-source.js';

const SPACE_PATH = /^\/s\/([^/]+)(\/.*)?$/;
/** 全机只有一份的东西由主服务自己处理，加不加空间前缀都一样。设置页因此不用区分空间。 */
const HOST_PATH = /^\/(pair|api\/(pair|pairing|devices|model-groups|local-nonce|update|spaces))(\/|$)/;
/** 逐跳的头不转发。Host、Origin 和凭据已经在这里核对过。 */
const DROPPED = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect',
  'host', 'origin', 'authorization', 'x-relay-token', NONCE_HEADER, SOURCE_HEADER,
]);
/** 子进程断不开被撤销的设备时，由网关直接断。 */
const REVOKE_GRACE_MS = 2000;

const kept = (headers) => Object.fromEntries(Object.entries(headers).filter(([name]) => !DROPPED.has(name)));

export function createSpaceGateway({ manager, runner }) {
  const { bus, config, store } = runner;
  const tunnels = new Set();
  const requests = new Set();
  /** 停用、重启或子进程没了，马上断开。转到一半的正文和长连接不能趁它收尾时再送进去。 */
  function seal(id) {
    for (const tunnel of tunnels) if (tunnel.id === id) tunnel.cut();
    for (const request of requests) if (request.id === id) request.cut();
  }
  // 连不上的长连接也先握手再关闭，App 才拿得到原因
  const door = new WebSocketServer({ noServer: true });

  /** @returns {{id:string, url:URL, path:string}|null} url 已去掉空间前缀 */
  function route(req) {
    if (!req.url.startsWith('/s/')) return null;
    const url = new URL(req.url, 'http://localhost');
    const match = SPACE_PATH.exec(url.pathname);
    if (!match) return null;
    url.pathname = match[2] ?? '/';
    const bare = new URL(url);
    bare.searchParams.delete('token');
    return { id: match[1], url, path: bare.pathname + bare.search };
  }

  function source(req, device) {
    const nonce = req.headers[NONCE_HEADER];
    return { device, local: isLoopback(req, config), nonce: nonce ? redeemNonce(nonce) : undefined };
  }

  /** @returns {boolean} 已经接手，主服务不用再管 */
  function forward(req, res) {
    const found = route(req);
    if (!found) return false;
    if (HOST_PATH.test(found.url.pathname)) {
      req.url = found.url.pathname + found.url.search;
      return false;
    }
    const answer = (status, error, code) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify({ error, code }));
      return true;
    };
    const refused = refusal(req, config);
    if (refused) return answer(403, refused);
    const device = authenticate(req, found.url, { config, store });
    if (!device) return answer(401, 'unauthorized');
    const target = manager.target(found.id);
    if (!target.port) return answer(target.status, target.error, target.code);

    const upstream = http.request({
      host: '127.0.0.1', port: target.port, method: req.method, path: found.path, agent: false,
      headers: {
        ...kept(req.headers),
        connection: 'keep-alive', // 子进程回完不急着断开，不然没发完的正文会把回复冲掉
        ...(req.headers['transfer-encoding'] && { 'transfer-encoding': 'chunked' }),
        [SOURCE_HEADER]: sealSource(target.secret, source(req, device)),
      },
    });
    const request = {
      id: found.id,
      cut() {
        requests.delete(request);
        req.unpipe(upstream).resume();
        if (!res.headersSent) answer(503, '这个空间断开了，请稍后再试。', 'SPACE_UNAVAILABLE');
        else if (!res.writableEnded) res.destroy();
        upstream.destroy();
      },
    };
    requests.add(request);
    upstream.once('response', (reply) => {
      if (!requests.has(request)) return reply.destroy();
      res.writeHead(reply.statusCode, kept(reply.headers));
      reply.pipe(res);
      reply.once('error', () => res.destroy()); // 半截的回包要让 App 看出来没收完
    });
    upstream.once('error', () => {
      if (requests.has(request) && !res.headersSent) answer(502, '这个空间没有响应，请稍后再试。', 'SPACE_UNAVAILABLE');
    });
    res.once('close', () => {
      requests.delete(request);
      // 子进程可能没收完正文就回了。剩下的收完丢掉，这条连接才能接着用
      req.unpipe(upstream).resume();
      upstream.destroy();
    });
    req.pipe(upstream);
    return true;
  }

  function turnAway(req, socket, head, closeCode, error, code) {
    door.handleUpgrade(req, socket, head, (client) => {
      client.on('error', () => {});
      client.send(JSON.stringify({ t: 'error', error, code }));
      client.close(closeCode, code ?? error);
    });
    return true;
  }

  /** 长连接直接接通两端，不拆开重新打包。@returns {boolean} 已经接手 */
  function upgrade(req, socket, head) {
    const found = route(req);
    if (!found) return false;
    socket.on('error', () => socket.destroy());
    if (found.url.pathname !== '/ws' || !verifyWsClient({ origin: req.headers.origin, req }, config)) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return true;
    }
    const device = authenticate(req, found.url, { config, store });
    if (!device) return turnAway(req, socket, head, 4401, 'unauthorized');
    const target = manager.target(found.id);
    if (!target.port) return turnAway(req, socket, head, target.status === 404 ? 4404 : 4503, target.error, target.code);

    const headers = {
      ...kept(req.headers), host: `127.0.0.1:${target.port}`, connection: 'Upgrade', upgrade: 'websocket',
      [SOURCE_HEADER]: sealSource(target.secret, source(req, device)),
    };
    const upstream = net.connect(target.port, '127.0.0.1');
    const tunnel = {
      id: found.id, deviceId: device.id,
      cut() {
        tunnels.delete(tunnel);
        socket.unpipe(upstream);
        socket.destroy();
        upstream.destroy();
      },
    };
    tunnels.add(tunnel);
    for (const end of [socket, upstream]) {
      end.setTimeout(0);
      end.setNoDelay(true);
    }
    upstream.once('connect', () => {
      if (!tunnels.has(tunnel)) return;
      const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
      upstream.write(`GET ${found.path} HTTP/1.1\r\n${lines.join('')}\r\n`, 'latin1');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => {});
    // destroySoon 会先把关闭帧送完，直接 destroy 的话 App 收不到 4401
    upstream.once('close', () => { tunnels.delete(tunnel); socket.destroySoon(); });
    socket.once('close', () => upstream.destroySoon());
    return true;
  }

  bus.on('event', (event) => {
    if (event?.t !== 'device.revoked') return;
    const doomed = [...tunnels].filter((tunnel) => tunnel.deviceId === event.id);
    if (doomed.length) setTimeout(() => doomed.forEach((tunnel) => tunnel.cut()), REVOKE_GRACE_MS).unref();
  });

  return { forward, upgrade, seal };
}
