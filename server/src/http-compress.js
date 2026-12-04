/**
 * 大响应 gzip（v2.1.4 手机端省流 · 提交 7）。
 *
 * 触发条件**四条全满足**才压，缺一条都按明文发：
 *   1. 客户端声明 `accept-encoding` 含 gzip；
 *   2. 正文 >= 8 KB（小响应压缩反而更大，还要多花 CPU）；
 *   3. 不是回环请求（本机桌面端没必要付这份 CPU，明文更快）；
 *   4. 不是中转请求（`x-pi-relay`）—— 中转帧已经逐帧 deflate，二次压缩只会让
 *      手机端解析失败，还可能把帧撑得更大。
 *
 * 为什么不做 Brotli：手机端 Flutter 的 HttpClient 默认 `Accept-Encoding: gzip`
 * 只带 gzip；上 Brotli 等于这条路径永远走不到，白写。
 */
import zlib from 'node:zlib';

/** 低于这个大小不压（压缩头 + CPU 都不划算）。 */
export const GZIP_MIN_BYTES = 8 * 1024;

/**
 * 该不该压（纯判定，方便单测四条条件）。
 *
 * @param {{acceptEncoding?:string|null, size?:number, loopback?:boolean, relayed?:boolean}} p
 * @returns {boolean}
 */
export function shouldGzip({
  acceptEncoding = '', size = 0, loopback = false, relayed = false,
} = {}) {
  if (!/gzip/i.test(String(acceptEncoding ?? ''))) return false;
  if (Number(size) < GZIP_MIN_BYTES) return false;
  if (loopback) return false;
  if (relayed) return false;
  return true;
}

/**
 * 需要压缩时返回压缩后的 buffer，否则返回 null（调用方原样发明文）。
 *
 * @param {Buffer|string} payload 已经序列化好的正文
 * @param {{acceptEncoding?:string|null, loopback?:boolean, relayed?:boolean, level?:number}} ctx
 * @returns {Buffer|null}
 */
export function gzipIfWanted(payload, { acceptEncoding = '', loopback = false, relayed = false, level = 3 } = {}) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  if (!shouldGzip({ acceptEncoding, size: buf.length, loopback, relayed })) return null;
  try {
    // level 3：省流场景够用，比默认 6 快三倍
    return zlib.gzipSync(buf, { level });
  } catch {
    // 压缩失败就当没这回事，绝不能因此让请求失败
    return null;
  }
}
