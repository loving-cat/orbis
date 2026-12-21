/**
 * 配对码 + 二维码。
 *
 * 服务端定期轮换一个 6 位数字，手机扫码或输码换长期 token。
 * 设置页的二维码只带协议版本、配对地址、一次性码、过期时间及可选的证书指纹。
 *
 * 也支持 ORBIS_TOKEN 固定 token（服务器部署 / 自用免配对）。
 */
import os from 'node:os';
import { isIPv4 } from 'node:net';
import QRCode from 'qrcode';
import { config } from './config.js';
import { pairingCode } from './util.js';

/** 本机所有可用的局域网地址 */
/**
 * 本机所有非回环 IPv4，**按"手机连得上"的可能性排序**。
 *
 * 必须排序：开着 VPN 时机器上会多出一张 TUN 网卡
 * （Mihomo / Clash 的 198.18.0.1，属于 benchmark 保留段），
 * 而它往往排在真网卡前面 —— 于是终端打印的二维码和地址是
 * `http://198.18.0.1:8787`，**手机根本连不上**。
 *
 * 规则：真局域网段优先（192.168 / 10 / 172.16-31），
 * TUN / 保留段排后面（198.18-19、100.64-127 的 CGNAT、169.254 link-local）。
 */
function rank(address) {
  const [a, b] = address.split('.').map(Number);
  if (a === 192 && b === 168) return 0; // 家用/公司局域网，最常见
  if (a === 10) return 1; // 大型内网
  if (a === 172 && b >= 16 && b <= 31) return 2; // 内网
  if (a === 198 && (b === 18 || b === 19)) return 90; // VPN TUN（benchmark 段）
  if (a === 100 && b >= 64 && b <= 127) return 91; // CGNAT（有些 VPN 用）
  if (a === 169 && b === 254) return 92; // link-local，连不上
  return 50; // 其他，放中间
}

export function lanAddresses() {
  const out = [];
  for (const [name, infos] of Object.entries(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) out.push({ name, address: info.address });
    }
  }
  return out.sort((x, y) => rank(x.address) - rank(y.address));
}

/** 手机该填哪个地址：优先局域网 IP，没有就 127.0.0.1 */
export function preferredUrl() {
  const lan = lanAddresses();
  const host = lan[0]?.address ?? '127.0.0.1';
  return `http://${host}:${config.port}`;
}

/** 扫码凭据只从本次快照取，不能再查一次网卡或读下一轮的码。 */
function pairingQr({ url, code, expiresAt, ttlMs }, { tls, tlsEnabled }) {
  if (!Number.isSafeInteger(expiresAt) || ttlMs <= 0 || !/^\d{6}$/.test(code)) return null;
  const address = URL.parse(url);
  if (!address || !isIPv4(address.hostname) || address.hostname.startsWith('127.') ||
      address.hostname === '0.0.0.0' || address.port === '0') return null;

  const payload = { v: 1, url, code, expiresAt };
  // 开启加密但监听尚未就绪或证书异常时保留手动配对，不悄悄生成明文码。
  if (tlsEnabled || tls != null) {
    if (!Number.isInteger(tls?.port) || tls.port < 1 || tls.port > 65535 ||
        typeof tls.fingerprint !== 'string' || !/^[a-f0-9]{64}$/i.test(tls.fingerprint)) return null;
    payload.url = `https://${address.hostname}:${tls.port}`;
    payload.fingerprint = tls.fingerprint.toLowerCase();
  }
  const { size, data } = QRCode.create(JSON.stringify(payload), { errorCorrectionLevel: 'M' }).modules;
  return { size, bits: data.join('') };
}

/** 静态凭据模式不生成配对码，也没有后台轮换或日志回调。 */
export function startPairing({ staticToken }) {
  return staticToken ? null : new Pairing();
}

export class Pairing {
  constructor() {
    this.code = pairingCode();
    this.rotatedAt = Date.now();
    this.expiresAt = this.rotatedAt + config.pairTtlMs;
    this.attempts = 0;
    this.timer = setInterval(() => this.rotate(), 60 * 1000);
    this.timer.unref?.();
  }

  /**
   * 换一个新码。
   *
   * force：配对成功时要立刻作废当前码（一个码只能用一次）。
   * 定时器或配对页刷新只替换过期或耗尽尝试次数的码。
   */
  rotate({ force = false } = {}) {
    if (!force && this.attempts < 20 && Date.now() < this.expiresAt) return;
    const previous = this.code;
    do { this.code = pairingCode(); } while (this.code === previous);
    this.rotatedAt = Date.now();
    this.expiresAt = this.rotatedAt + config.pairTtlMs;
    this.attempts = 0;
    this.onRotate?.(this.code);
  }

  verify(input) {
    this.attempts++;
    if (this.attempts > 20) return false;
    if (Date.now() > this.expiresAt) return false;
    return String(input ?? '').trim() === this.code;
  }

  /**
   * 配对页要的数据。
   *
   * withCode=false 时**不带码**：码是「只在服务端控制台可见」的凭证，
   * 发给任何未鉴权的请求就等于配对机制白设。
   */
  snapshot({ withCode = true, qrOptions } = {}) {
    // 只有有权读码的配对页需要即时补齐定时器两次检查之间的过期窗口。
    // 不强制轮换，避免连续刷新让另一台手机正在扫描的码失效。
    if (withCode && qrOptions && Number.isSafeInteger(this.expiresAt)) this.rotate();
    const snap = {
      code: this.code,
      expiresAt: this.expiresAt,
      ttlMs: this.expiresAt - Date.now(),
      url: preferredUrl(),
      addresses: lanAddresses().map(({ name, address }) => ({ name, url: `http://${address}:${config.port}` })),
    };
    if (!withCode) delete snap.code;
    else if (qrOptions) {
      const qr = pairingQr(snap, qrOptions);
      if (qr) snap.qr = qr;
    }
    return snap;
  }

  /** 二维码内容 */
  payload() {
    return JSON.stringify({ v: 1, url: preferredUrl(), code: this.code, name: config.serverName });
  }

  /** 终端里画的二维码（半块字符，UTF-8 终端能正常显示） */
  async ascii() {
    return QRCode.toString(this.payload(), { type: 'terminal', small: true, errorCorrectionLevel: 'M' });
  }

  async svg() {
    return QRCode.toString(this.payload(), { type: 'svg', margin: 1, width: 260 });
  }

  async png() {
    return QRCode.toBuffer(this.payload(), { type: 'png', margin: 1, width: 300 });
  }

  stop() {
    clearInterval(this.timer);
  }
}
