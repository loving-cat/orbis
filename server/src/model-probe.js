/**
 * 模型组连通性探测：支持三协议（OpenAI Completions / OpenAI Responses / Anthropic Messages）、
 * 缺 `/v1` 自动探测提示、以及可选的 1-token 真鉴权校验。
 *
 * 所有出站请求一律经过 `publicFetch(..., { scope: 'user-config' })`，确保 SSRF 防护与
 * 既有 `ssrf-regress.mjs` 契约完全一致。
 */
import { formatFailureDetail, modelFailure, redactDiagnostic } from './model-reply.js';
import { publicFetch } from './net-guard.js';

const NON_CHAT_RE = /(?:^|[\/._-])(embedding|embed|whisper|tts|dall-e|moderation|rerank|babbage|davinci|omni-moderation|audio|image|sora|flux|stable-diffusion)(?:$|[\/._-])/i;

/** 从拉到的模型列表里选出最适合发 1-token 探活请求的聊天模型。 */
export function pickProbeModel(ids = [], { model = '', preferredModels = [] } = {}) {
  const explicit = String(model ?? '').trim();
  if (explicit) return explicit;
  const list = (Array.isArray(ids) ? ids : []).map((x) => String(x ?? '').trim()).filter(Boolean);
  if (!list.length) return '';
  const prefs = (Array.isArray(preferredModels) ? preferredModels : [])
    .map((x) => String(x ?? '').trim().toLowerCase())
    .filter(Boolean);
  for (const pref of prefs) {
    const exact = list.find((id) => id.toLowerCase() === pref);
    if (exact) return exact;
  }
  for (const pref of prefs) {
    const partial = list.find((id) => id.toLowerCase().includes(pref) && !NON_CHAT_RE.test(id));
    if (partial) return partial;
  }
  const chat = list.find((id) => !NON_CHAT_RE.test(id));
  return chat ?? list[0];
}

function headersFor(api, key) {
  const base = { 'user-agent': 'orbis/1.0' };
  if (api === 'anthropic-messages') {
    return {
      ...base,
      'anthropic-version': '2023-06-01',
      ...(key ? { 'x-api-key': key } : {}),
    };
  }
  return {
    ...base,
    ...(key ? { authorization: `Bearer ${key}` } : {}),
  };
}

function anthropicUrl(base, leaf) {
  return /\/v1$/i.test(base) ? `${base}/${leaf}` : `${base}/v1/${leaf}`;
}

function explain(status, api) {
  if (status === 401 || status === 403) {
    return `认证没过（HTTP ${status}）—— API Key 填错了或已失效`;
  }
  if (status === 402) {
    return '账户余额不足或额度已用完（HTTP 402）';
  }
  if (status === 404) {
    return api === 'anthropic-messages'
      ? '地址不对（HTTP 404）—— 检查 Anthropic 接口地址（通常是 https://api.anthropic.com）'
      : '地址不对（HTTP 404）—— 检查 baseUrl 是不是缺/多了一段路径（例如 /v1）';
  }
  if (status === 429) {
    return '被限流了（HTTP 429）—— 说明地址和 Key 是对的，只是现在请求太快';
  }
  return `接口回了 HTTP ${status}`;
}

function blockedReason(err) {
  const msg = String(err?.message ?? err);
  return /^(拒绝访问|重定向|域名解析失败)/.test(msg) ? msg : '';
}

async function httpDetail(res, label) {
  try {
    const text = String((await res.text()) ?? '').slice(0, 200);
    return redactDiagnostic(`${label} HTTP ${res.status}${text ? ` · ${text}` : ''}`);
  } catch {
    return redactDiagnostic(`${label} HTTP ${res.status}`);
  }
}

async function runMinimalInference({ base, api, headers, modelId, withTimeout }) {
  let url;
  let body;
  let label;
  if (api === 'anthropic-messages') {
    url = anthropicUrl(base, 'messages');
    label = 'messages';
    body = { model: modelId, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] };
  } else if (api === 'openai-responses') {
    url = `${base}/responses`;
    label = 'responses';
    body = { model: modelId, input: 'hi', max_output_tokens: 16, stream: false };
  } else {
    url = `${base}/chat/completions`;
    label = 'chat';
    body = { model: modelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false };
  }
  const res = await withTimeout(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return { ok: true, status: res.status, detail: '' };
  return { ok: false, status: res.status, detail: await httpDetail(res, label) };
}

/**
 * 测一下这套 baseUrl + key + api 通不通。
 *
 * 1. 先打 `GET /models`（不花 token；非 anthropic 且缺 `/v1` 遇 404/405 时自动补试 `/v1/models`）；
 * 2. 若 `verifyKey: true` 且带了 key、拉到了模型列表，再用主力聊天模型补一发 1-token 真鉴权；
 * 3. 若 `/models` 没通（例如中转站未实现），回退到对应协议的最小推理请求。
 */
export async function testModelGroup({
  baseUrl,
  apiKey,
  api = 'openai-completions',
  model,
  verifyKey = false,
  preferredModels = [],
  fetchImpl,
} = {}) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    return { ok: false, error: 'baseUrl 要以 http:// 或 https:// 开头' };
  }
  const key = String(apiKey || '').trim();
  const headers = headersFor(api, key);
  const t0 = Date.now();

  const withTimeout = async (url, init = {}, ms = 12_000) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('超时')), ms);
    try {
      const { res } = await publicFetch(url, { ...init, signal: ac.signal }, { fetchImpl, scope: 'user-config' });
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  let effectiveBase = base;
  let suggestedBaseUrl = '';
  let netError = null;
  let netDetail = '';

  try {
    const modelsUrl = api === 'anthropic-messages' ? anthropicUrl(base, 'models') : `${base}/models`;
    let res = await withTimeout(modelsUrl, { headers });
    if ((res.status === 404 || res.status === 405) && api !== 'anthropic-messages' && !/\/v1$/i.test(base)) {
      const retryBase = `${base}/v1`;
      const res2 = await withTimeout(`${retryBase}/models`, { headers }).catch(() => null);
      if (res2?.ok) {
        res = res2;
        effectiveBase = retryBase;
        suggestedBaseUrl = retryBase;
      }
    }
    if (res.ok) {
      const json = await res.json().catch(() => null);
      const ids = (json?.data ?? json?.models ?? [])
        .map((m) => m?.id ?? m?.name)
        .filter((x) => typeof x === 'string' && x.trim());
      const models = ids.slice(0, 60);
      const suggestField = suggestedBaseUrl ? { suggestedBaseUrl } : {};
      if (verifyKey && key && ids.length > 0) {
        const probeModel = pickProbeModel(ids, { model, preferredModels });
        try {
          const inf = await runMinimalInference({ base: effectiveBase, api, headers, modelId: probeModel, withTimeout });
          if (inf.ok) {
            return {
              ok: true,
              ms: Date.now() - t0,
              via: '/models + verify',
              count: ids.length,
              models,
              keyVerified: true,
              verifiedModel: probeModel,
              ...suggestField,
            };
          }
          if (inf.status === 401 || inf.status === 403) {
            return {
              ok: false,
              ms: Date.now() - t0,
              status: inf.status,
              code: '',
              keyVerified: false,
              count: ids.length,
              models,
              detail: inf.detail,
              error: `地址通了，但 API Key 无效（HTTP ${inf.status}）—— 请检查 Key 是否正确`,
              ...suggestField,
            };
          }
          if (inf.status === 402) {
            return {
              ok: false,
              ms: Date.now() - t0,
              status: 402,
              code: '',
              keyVerified: false,
              count: ids.length,
              models,
              detail: inf.detail,
              error: explain(402, api),
              ...suggestField,
            };
          }
          if (inf.status === 429) {
            return {
              ok: true,
              ms: Date.now() - t0,
              via: '/models + verify',
              count: ids.length,
              models,
              keyVerified: true,
              verifiedModel: probeModel,
              note: explain(429, api),
              ...suggestField,
            };
          }
          return {
            ok: true,
            ms: Date.now() - t0,
            via: '/models',
            count: ids.length,
            models,
            keyVerified: false,
            verifiedModel: probeModel,
            note: `已拉到 ${ids.length} 个模型，但自动试探 ${probeModel} 返回 HTTP ${inf.status}；请在下方选好模型后再试或直接保存`,
            ...suggestField,
          };
        } catch (err) {
          const deny = blockedReason(err);
          if (deny) {
            return {
              ok: false, ms: Date.now() - t0, status: null, code: err?.code ?? '', detail: formatFailureDetail(err), error: deny,
            };
          }
          return {
            ok: true,
            ms: Date.now() - t0,
            via: '/models',
            count: ids.length,
            models,
            keyVerified: false,
            verifiedModel: probeModel,
            note: `已拉到 ${ids.length} 个模型，但自动试探 ${probeModel} 失败：${modelFailure(err).error}`,
            ...suggestField,
          };
        }
      }
      return {
        ok: true,
        ms: Date.now() - t0,
        via: '/models',
        count: ids.length,
        models,
        ...(key ? { note: '地址通了。注意：部分中转站的 /models 不校验 key，所以这里通过 ≠ key 一定有效' } : {}),
        ...suggestField,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        keyVerified: false,
        ms: Date.now() - t0,
        status: res.status,
        code: '',
        detail: await httpDetail(res, 'GET /models'),
        error: explain(res.status, api),
      };
    }
  } catch (err) {
    const deny = blockedReason(err);
    if (deny) {
      return {
        ok: false, ms: Date.now() - t0, status: null, code: err?.code ?? '', detail: formatFailureDetail(err), error: deny,
      };
    }
    netError = modelFailure(err).error;
    netDetail = formatFailureDetail(err);
  }

  const defaultModel = api === 'anthropic-messages' ? 'claude-sonnet-4-5' : 'gpt-4o-mini';
  const prefFirst = Array.isArray(preferredModels) ? preferredModels.map((x) => String(x ?? '').trim()).find(Boolean) : '';
  const mid = String(model || '').trim() || prefFirst || defaultModel;
  try {
    const inf = await runMinimalInference({ base: effectiveBase, api, headers, modelId: mid, withTimeout });
    if (inf.ok) {
      return {
        ok: true,
        ms: Date.now() - t0,
        via: `chat（用了 ${mid}）`,
        keyVerified: Boolean(key),
        verifiedModel: mid,
        ...(suggestedBaseUrl ? { suggestedBaseUrl } : {}),
      };
    }
    return {
      ok: false,
      keyVerified: false,
      ms: Date.now() - t0,
      status: inf.status,
      code: '',
      detail: inf.detail,
      error: explain(inf.status, api),
    };
  } catch (err) {
    const deny = blockedReason(err);
    if (deny) {
      return {
        ok: false, ms: Date.now() - t0, status: null, code: err?.code ?? '', detail: formatFailureDetail(err), error: deny,
      };
    }
    const e = modelFailure(err).error;
    return {
      ok: false,
      keyVerified: false,
      ms: Date.now() - t0,
      status: modelFailure(err).status ?? null,
      code: err?.code ?? err?.cause?.code ?? '',
      detail: netDetail || formatFailureDetail(err),
      error: netError
        ? `连不上：${netError}`
        : `连不上：${e}（地址打不开 / 不是兼容接口 / 需要代理）`,
    };
  }
}
