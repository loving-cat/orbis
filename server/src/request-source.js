/**
 * 一个请求从哪来、是谁发的：设备凭据、本机 token、回环与中转、Host 与 Origin。
 *
 * HTTP、长连接和扩展管理都问这里，不各写一份。
 */
import { config as defaultConfig } from './config.js';
import { store as defaultStore } from './store.js';
import { readLocalToken } from './local-token.js';
import { lanAddresses } from './pairing.js';
import { timingSafeEqual } from './util.js';

function extractToken(req, url) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  const fromQuery = url.searchParams.get('token');
  return fromQuery && fromQuery.length ? fromQuery : null;
}

/**
 * 本次启动的本机 token（懒加载）。
 *
 * 由 server-main 在 listen 之前调 issueLocalToken 写盘；
 * 这里只负责读出来比对。读不到时（文件被删/权限不对）返回 null，
 * 此时回环请求必须走正常配对流程，不再免 token。
 */
let _localTokenCache;

export function localToken(dataDir = defaultConfig.dataDir) {
  if (dataDir === defaultConfig.dataDir) {
    if (_localTokenCache !== undefined) return _localTokenCache;
    _localTokenCache = readLocalToken(dataDir);
    return _localTokenCache;
  }
  return readLocalToken(dataDir);
}

/** 测试用：重置缓存（服务端换 token 或测试里换数据目录时调）。 */
export function resetLocalTokenCache() {
  _localTokenCache = undefined;
}

/**
 * 请求是否携带了合法的本机 token。
 *
 * 用 timingSafeEqual 比对，避免按字节比较泄漏信息。
 */
function isLocalTokenValid(req, url, dataDir = defaultConfig.dataDir) {
  return isLocalToken(extractToken(req, url), dataDir);
}

/** 这个 token 是不是本次启动签发的本机 token（WS 侧也用它）。 */
export function isLocalToken(provided, dataDir = defaultConfig.dataDir) {
  if (!provided) return false;
  const expected = localToken(dataDir);
  if (!expected) return false;
  return timingSafeEqual(provided, expected);
}

export function isLoopback(req, cfg = defaultConfig) {
  if (!cfg.trustLocal) return false;
  // 中转进来的请求物理上也是回环，但代表远程设备，不能当主人
  if (req.headers?.['x-pi-relay']) return false;
  const raw = req.socket?.remoteAddress ?? '';
  return raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
}

export const LOCAL_DEVICE = {
  id: 'local',
  name: '本机',
  createdAt: 0,
  lastSeenAt: 0,
  isLocal: true,
};

/**
 * Origin 是否就是本服务自己（同协议族、同 host、同端口）。
 * 和 ws.js 的握手校验同一个思路：浏览器页面只有同源才算自己人。
 */
export function isSameOrigin(req, cfg = defaultConfig) {
  const origin = req.headers?.origin;
  if (!origin) return false;
  let o;
  try {
    o = new URL(origin);
  } catch {
    return false; // 包括 Origin: null（沙箱 iframe、file://）
  }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  const host = String(req.headers?.host ?? '').trim().toLowerCase();
  return Boolean(host) && o.host.toLowerCase() === host && hostAllowed(o.host, cfg);
}

/**
 * 本机免 token 只给原生客户端（不带 Origin）和本服务自己的页面（同源 Origin）。
 * 其它网页即使跑在本机浏览器里、请求来自回环地址，也一律要 token。
 */
export function localTrustAllowed(req, cfg = defaultConfig) {
  if (!isLoopback(req, cfg)) return false;
  if (!req.headers?.origin) return true;
  return isSameOrigin(req, cfg);
}

/** 浏览器明确声明是跨站发起的请求：不管带不带 token 都不处理。 */
export function isCrossSiteFetch(req) {
  return String(req.headers?.['sec-fetch-site'] ?? '').trim().toLowerCase() === 'cross-site';
}

export function authenticate(req, url, { config = defaultConfig, store = defaultStore } = {}) {
  const token = extractToken(req, url);
  if (token) {
    if (config.staticToken && timingSafeEqual(token, config.staticToken)) {
      return { id: 'static', name: 'static-token', createdAt: 0, lastSeenAt: Date.now(), isStatic: true };
    }
    // ★ 本机 token 必须**同时**来自回环地址（对齐 ws.js 的同一处判断）。
    //   只校验 token 的话，任何拿到这串 token 的人（它经常出现在本地脚本、
    //   日志、崩溃转储里，强度远低于设备 token）都能从中转/局域网冒充本机。
    if (config.trustLocal && isLoopback(req, config) && isLocalTokenValid(req, url, config.dataDir)) {
      return { ...LOCAL_DEVICE, lastSeenAt: Date.now(), viaLocalToken: true };
    }
    const device = store.findDeviceByToken(token);
    if (device) store.touchDevice(token);
    return device;
  }
  if (isTokenFreePath(req, url) && localTrustAllowed(req, config)) {
    return { ...LOCAL_DEVICE, lastSeenAt: Date.now(), viaLocalFallback: true };
  }
  return null;
}

/**
 * 免 token 的路径白名单：只读、且不泄漏隐私的。
 *
 * ★ 默认拒绝。只有显式列在这里的才允许不带 token 访问。
 *
 * 为什么需要白名单：浏览器打开配对页、首次启动读服务器信息，
 * 这些发生在**还没有 token 之前**，必须能访问。
 * 但除此之外（尤其是所有改状态接口）都必须带 token。
 */
const TOKEN_FREE_PATHS = new Set([
  '/',            // 引导页
  '/pair',        // 配对页（页面公开：地址不是秘密）
  '/api/health',  // 存活探测
  '/api/ping',
]);

/** 桌面端首次启动、还没拿到 token 时需要读的基础信息（只读且不含隐私）。 */
const TOKEN_FREE_PREFIXES = [
  '/api/server-info',
  '/api/pairing',
];

function isTokenFreePath(req, url) {
  const pathname = url.pathname;
  if (TOKEN_FREE_PATHS.has(pathname)) return true;
  for (const prefix of TOKEN_FREE_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) {
      // 配对快照在无 token 时只返回"需配对"这个事实，不给配对码
      return req.method === 'GET';
    }
  }
  return false;
}

/**
 * Host 头是否指向本机。
 *
 * 桌面端连 127.0.0.1；手机连局域网 IP。除此之外（尤其是外部域名）一律拒绝 ——
 * 否则恶意网页把自己的域名解析到 127.0.0.1，浏览器就会以"同源"身份打进来
 * （DNS rebinding），连 CORS 都挡不住。
 */
export function hostAllowed(hostHeader, cfg = defaultConfig) {
  const host = String(hostHeader ?? '').trim();
  if (!host) return false;
  const name = host.startsWith('[')
    ? host.slice(1, host.indexOf(']'))
    : host.split(':')[0];
  const lower = name.toLowerCase();
  if (lower === '127.0.0.1' || lower === 'localhost' || lower === '::1') return true;
  if (cfg.hostname && lower === String(cfg.hostname).toLowerCase()) return true;
  if (cfg.allowedHosts?.includes(lower)) return true;
  return lanAddresses().some((a) => String(a.address).toLowerCase() === lower);
}
