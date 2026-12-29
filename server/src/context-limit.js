/**
 * 模型实际能收多少。
 *
 * 填的窗口不一定对，所以：
 *   · 新加的模型先查 pi 自带的模型目录；
 *   · 接口报「太长」时记下它的上限，以后按这个算；
 *   · 接口报「请求体太大」时只少带旧图片，窗口不变。
 *
 * 只记在内存里，重启后最多再撞一次；用户改了窗口就按新填的数重新来。
 */
import { isContextOverflow } from '@earendil-works/pi-ai';
import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';

/** 低于这个数就当没读到：光是系统提示和工具就放不下。 */
const MIN_WINDOW = 16_000;
/** 一次请求最多带多少图片：按 base64 之后的 MB 数加起来，不到 1 MB 的一张也算 1。超过就从最旧的收起。 */
const PHOTO_MB = 16;
/** 同样是「太长」但 pi 认不出的说法：硅基流动、火山方舟、百度千帆、腾讯、讯飞和几种中转。 */
const MORE_TOO_LONG = /max_seq_len|exceed max message tokens|prompt tokens too long|max input characters is|model context limit|input token limit is|exceeds the maximum length \d|token数量超过上限/i;
const LIMIT_AFTER_WORD = /(?:max(?:imum|_seq_len)?|limit|window|context (?:size|length)|should be)\b[^\d.\n]{0,40}(?:\[\d+, ?)?(\d[\d,]{3,})/i;
const LIMIT_BEFORE_WORD = /(\d[\d,]{3,}) max(?:imum)?\b/i;

const windows = new Map();
const photos = new Map();
let catalog = null;

const baseId = (id) => String(id ?? '').split('/').pop().toLowerCase();
const modelKey = (model) => `${model?.provider}/${model?.id}`;

/** 模型目录里这个 ID 的窗口。各家给的数不同时取最小的，查不到返回 null。 */
export function knownWindow(id) {
  if (!catalog) {
    catalog = new Map();
    for (const model of getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider))) {
      const key = baseId(model.id);
      if (model.contextWindow >= MIN_WINDOW) catalog.set(key, Math.min(model.contextWindow, catalog.get(key) ?? Infinity));
    }
  }
  return catalog.get(baseId(id)) ?? null;
}

/** 这个模型现在按多大的窗口算：填的数，或者接口报过的更小的数。 */
export function realWindow(model) {
  let window = Number(model?.contextWindow) || 0;
  for (let key; windows.has(key = `${modelKey(model)}@${window}`);) window = windows.get(key);
  return window;
}

/** 这个模型一次最多带多少图片，算法同上。 */
export const photoLimit = (model) => photos.get(modelKey(model)) ?? PHOTO_MB;

export const isTooLong = (text) => MORE_TOO_LONG.test(String(text ?? ''))
  || isContextOverflow({ stopReason: 'error', errorMessage: String(text ?? '') });
export const isTooLarge = (text) => /request_too_large|exceeds \d+ bytes|^(?:\D*\()?413\b/i.test(String(text ?? ''));

/** pi 认不出的「太长」换成它认识的说法，它才会压缩后重试。不用换时返回 undefined。 */
export function asOverflow(message) {
  if (message?.stopReason !== 'error' || !MORE_TOO_LONG.test(message.errorMessage ?? '')) return undefined;
  return { ...message, errorMessage: `context_length_exceeded: ${message.errorMessage}` };
}

/** 报错里写明的上限，例如「maximum context length is 131072」「> 200000 maximum」「[1, 129024]」。 */
export function statedLimit(text) {
  const clean = String(text ?? '').replace(/\bby [\d,]+/gi, '');
  const found = clean.match(LIMIT_AFTER_WORD) ?? clean.match(LIMIT_BEFORE_WORD);
  const limit = Number(found?.[1].replaceAll(',', ''));
  return limit >= MIN_WINDOW && limit <= 10_000_000 ? limit : null;
}

/**
 * 从一条失败的回复里学上限，学到了返回 true。
 *
 * @param {object} message 失败的 assistant 消息
 * @param {object} model 发出这次请求的模型
 * @param {{tokens?: number, photoMb?: number}} sent 这次大约发了多少
 */
export function learnLimit(message, model, { tokens = 0, photoMb = 0 } = {}) {
  if (message?.stopReason !== 'error' || !isTooLong(message.errorMessage)) return false;
  if (isTooLarge(message.errorMessage)) {
    if (photoMb) photos.set(modelKey(model), Math.min(photoMb, photoLimit(model)) * 0.7);
    return photoMb > 0;
  }
  const window = realWindow(model);
  // 没写数字的，按这次发出去的八成算，不够会再降
  const limit = statedLimit(message.errorMessage) ?? Math.floor(tokens * 0.8);
  if (limit < MIN_WINDOW || limit >= window) return false;
  windows.set(`${modelKey(model)}@${window}`, limit);
  return true;
}
