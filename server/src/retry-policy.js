/**
 * 成员任务失败后的**重试决策**（纯函数：只回答"该怎么办"，不执行任何动作）。
 *
 * 为什么需要单独一层：
 * 群聊里成员失败时若只打一行日志就 `return`，负责人和用户都不知道，
 * 负责人回来只看到"弟弟没说话"，于是自己上手把活干了 ——
 * **用户以为全员交付完成，实际有人掉链子被悄悄兜底了**。
 *
 * 这里只回答三个问题：
 *   · 这次失败要不要重试？
 *   · 重试时给它的提示词该怎么变？
 *   · 重试用完了，该对负责人说什么？
 */

/** 默认最多重试几次（不含第一次）。2 次 ≈ 原样一次 + 换个说法一次 */
export const MAX_RETRIES = 2;

/** 非临时故障（如空回复 / 超时）的固定重试等待（毫秒）。 */
export const RETRY_DELAY_MS = 3000;

const AUTH_PATTERNS = /\b(401|403)\b|unauthorized|forbidden|invalid api key|鉴权|未授权/i;
const QUOTA_PATTERNS = /insufficient_quota|quota exceeded|billing hard limit|arrears|余额不足|额度不足|欠费/i;

/**
 * 临时故障（限流 / 上游抖动）可以多试几次。
 *
 * 为什么要区别对待：用户配的 key 不稳时，模型接口会间歇性返回
 * 429 或 5xx —— 这不是"任务做不成"，只是"这一刻没排上"。
 * 按普通失败只给 1 次重试，等于把偶发抖动当成了永久失败，
 * 用户看到的就是整条链路一直报错、跑不完。
 */
export const MAX_RETRIES_TRANSIENT = 10;

/**
 * 临时故障的退避时间（毫秒）。
 *
 * 限流类错误立刻重发大概率再撞一次墙，所以按指数退避：
 * 2s → 4s → 8s → 16s → 32s（封顶 30s，别让用户干等太久）。
 * 带抖动，避免多个 bot 同时重试形成新的洪峰。
 */
export function transientBackoffMs(attempt = 1) {
  // 前几次快速重试（接口抖动往往一两秒就恢复），后面逐步拉长。
  // 封顶 12 秒：10 次重试总等待控制在 1 分半左右 ——
  // 再长用户就会觉得"卡死了"，而限流恢复通常也用不了那么久。
  const base = Math.min(1500 * Math.pow(2, Math.max(0, attempt - 1)), 12000);
  const jitter = Math.floor(Math.random() * 600);
  return base + jitter;
}

/**
 * 这次失败能不能重试。
 *
 * 不重试的情况分两类：
 *   · 明显不该重试的：用户主动终止、对方一直忙、权限/配置问题；
 *   · 重试也没用的：账号/鉴权错误、明确的参数错误。
 *
 * @param {object} p
 * @param {string} p.error   失败原因（原始错误文本）
 * @param {number} p.attempt 已经尝试过几次（含第一次）
 * @param {boolean} [p.aborting] 用户是不是按了终止
 * @param {number} [p.maxRetries]
 * @returns {{retry: boolean, why: string, kind: string}}
 */
export function decideRetry({
  error = '',
  attempt = 1,
  aborting = false,
  maxRetries = MAX_RETRIES,

  /// 上游返回的 HTTP 状态码（如果拿得到）。
  ///
  /// 为什么需要它：给用户看的错误文案是脱敏过的
  ///（"接口详情已隐藏"），里面不含状态码。只看文案的话，
  /// 429 限流和"任务做不成"长得一模一样，重试策略就废了。
  status = null,
} = {}) {
  if (aborting) return { retry: false, why: '用户已终止，不再重试', kind: 'aborted', delayMs: 0 };

  const text = String(error ?? '');
  // ★ 软截止硬中断：这一段已经跑满时长上限，原样重试只会再跑满一次。
  //   必须排在 /超时/ 之前（失败文案里本来就带“跑满…分钟”）。
  // ★ 「跑满单段上限」是二次硬中断的文案（命令连续两次跑满单段上限…），同一个判定。
  if (/这一段跑满|跑满单段上限|slice-hard-cap|SLICE_HARD_CAP/i.test(text)) {
    return { retry: false, why: '这一段已跑满时长上限，不再原样重试', kind: 'slice-hard-cap', delayMs: 0 };
  }
  // 「忙」不是失败：它只是还在干上一件事，重试只会继续撞墙
  if (/already processing|正在处理|在忙/i.test(text)) {
    return { retry: false, why: '它还在处理上一件事，等它空了再说', kind: 'busy', delayMs: 0 };
  }
  // 鉴权 / 配置类：重试一百次也一样。
  //
  //   要同时看 status：错误文案是脱敏的，401 那条长这样 ——
  //   "模型请求认证失败"。如果文案里恰好没写 401 三个字，
  //   就得靠 status 认，否则会被后面的临时故障分支误判成"可重试"。
  const authCode = Number(status);
  if (
    authCode === 401 ||
    authCode === 403 ||
    AUTH_PATTERNS.test(text)
  ) {
    return { retry: false, why: '鉴权或配置有问题，重试也没用', kind: 'auth', delayMs: 0 };
  }
  if (authCode === 402 || /\b402\b/.test(text) || QUOTA_PATTERNS.test(text)) {
    return {
      retry: false,
      why: authCode === 402 ? '接口余额或配额不足（HTTP 402）' : '接口余额或配额不足',
      kind: 'quota',
      delayMs: 0,
    };
  }

  // ★ 404 = 模型不存在/已下线：不是「这一刻没排上」，重试只会原地空转。
  //   给 `kind: 'model-not-found'`，上层据此**一次就切模型**（见 model-fallback）。
  const notFoundCode = Number(status);
  if (
    notFoundCode === 404 ||
    /\b404\b|model.{0,20}not[ _-]?found|no such model|model.{0,12}(?:does not exist|deprecated|下线|不存在)/i.test(text)
  ) {
    return {
      retry: false,
      why: '模型不存在或已下线（HTTP 404），不再原地重试',
      kind: 'model-not-found',
      delayMs: 0,
    };
  }

  // ★ 临时故障：限流 / 上游抖动 / 网关错误。
  //
  //   这类失败的共同点是「不是任务做不成，只是这一刻没排上」。
  //   用户的 key 不稳时它们会间歇出现 —— 按普通失败只给 1 次重试，
  //   等于把偶发抖动当成永久失败，整条链路就卡在报错里跑不完。
  //   所以单独给更多次数和更长的退避（见 transientBackoffMs）。
  const code = Number(status) || null;
  if (
    code === 429 ||
    code === 500 ||
    code === 502 ||
    code === 503 ||
    code === 504 ||
    /\b429\b|rate[ _-]?limit|too many requests|限流|请求过于频繁/i.test(text) ||
    /\b(500|502|503|504)\b|bad gateway|service unavailable|gateway timeout|上游|服务暂不可用|连不上模型接口/i.test(
      text,
    )
  ) {
    if (attempt > MAX_RETRIES_TRANSIENT) {
      return {
        retry: false,
        why: `接口连续 ${attempt} 次不稳定，先停下（可能是 key 额度或上游故障）`,
        kind: 'transient-exhausted',
        delayMs: 0,
      };
    }
    // 前几次老老实实等接口恢复；到后半程就换个思路 ——
    // 同一个模型连续抖这么多次，说明它这条通路本身就不可靠，
    // 继续干等不如换一个模型试（见 retryHint 里的换模型提示）。
    const switchModel = attempt >= Math.ceil(MAX_RETRIES_TRANSIENT * 0.6);
    return {
      retry: true,
      why: switchModel
        ? '接口一直不稳定，换一个模型再试'
        : '接口临时不稳定（限流或上游抖动），等一会儿再试',
      kind: 'transient',
      switchModel,
      delayMs: transientBackoffMs(attempt),
    };
  }

  // ★ 模型挂住（`model-idle`）：等多久它都不吐字，是**通路**的问题。
  //
  //   这类失败会连续出现（同一家的 key 挂了就是挂了），拿快速重试去撞它
  //   只会把 10 次机会烧在几十秒里。所以直接走分钟级阶梯，并且从第 1 次
  //   重试起就带 `switchModel` 提示 —— 这正是 §4.2 d 的早切换门槛。
  if (/model-idle|没有进展|无进展/i.test(text)) {
    if (attempt > MAX_RETRIES_TRANSIENT) {
      return {
        retry: false,
        why: `模型连续 ${attempt} 次没有任何进展，先停下（通路可能整体不可用）`,
        kind: 'transient-exhausted',
        delayMs: 0,
      };
    }
    return {
      retry: true,
      why: '模型一直没有进展，换一条通路/换个模型再试',
      kind: 'model-idle',
      switchModel: true,
      delayMs: transientBackoffMs(attempt),
    };
  }

  if (attempt > maxRetries) {
    return { retry: false, why: `已经试了 ${attempt} 次`, kind: 'exhausted', delayMs: 0 };
  }
  // 超时：**必须排在中止之前**。
  //
  //   上游/底层库的超时文案长得就像中止：
  //     `TimeoutError: The operation was aborted due to timeout`
  //   先匹配 `aborted` 会把它归成「用户终止」→ 一次不重试，
  //   进而被 T6 护栏当成不可恢复直接判死。
  if (/超时|timeout|timed out/i.test(text)) {
    return attempt <= 1
      ? { retry: true, why: '上次超时了，再给一次机会', kind: 'timeout', delayMs: RETRY_DELAY_MS }
      : { retry: false, why: '连续超时，可能是任务太重或模型不稳', kind: 'timeout-twice', delayMs: 0 };
  }
  // 用户主动中止：只认**中文明确说法**。
  // ★ 不再用宽泛的 `aborted` / `cancelled`：上游断流、底层中止、超时都会带这些字，
  //   把它们当成「用户取消」会让一次抖动变成「这一单没了」。
  if (/已(?:按你的要求|按用户要求|被)?(?:终止|中止)|用户已终止/.test(text)) {
    return { retry: false, why: '这一轮已被终止', kind: 'aborted', delayMs: 0 };
  }
  // 空回复：这是最值得重试的一类（模型偶发不出内容）
  if (/没有给出内容|空回复|empty/i.test(text)) {
    return { retry: true, why: '它上次没出内容，值得再来一次', kind: 'empty', delayMs: RETRY_DELAY_MS };
  }
  // 其余（工具报错、模型抽风、未知）：默认给一次重试
  return attempt <= 1
    ? { retry: true, why: '上次没跑成，再试一次', kind: 'unknown', delayMs: RETRY_DELAY_MS }
    : { retry: false, why: `试了 ${attempt} 次都没成`, kind: 'exhausted', delayMs: 0 };
}

/**
 * 这次失败**还有没有希望**（不需要知道是第几次）。
 *
 * 用途：run() 内部要先判断"这次失败要不要给用户看红色气泡"。
 * 还有希望就别标红 —— 用户看到的是"正在重试"，而不是满屏红字；
 * 真到放弃时才标红，一次红字就够说明问题。
 *
 * 与 decideRetry 的区别：那个要 attempt 才能回答"还试不试"，
 * 这个只回答"这类错误是否属于可恢复的那一类"。
 *
 * @param {object} p
 * @param {string} p.error
 * @param {number|null} [p.status]
 * @returns {boolean}
 */
export function isRecoverableFailure({ error = '', status = null } = {}) {
  const text = String(error ?? '');
  const code = Number(status) || null;

  // 软截止硬中断不是「再试试就好」：同一段重跑还是跑满（靠续段推进，不靠重试）
  if (/这一段跑满|跑满单段上限|slice-hard-cap|SLICE_HARD_CAP/i.test(text)) return false;

  // 用户终止 / 忙 / 鉴权错：都不是"再试试就好"的类型
  if (/已.{0,2}(终止|中止)|aborted|cancelled|already processing|正在处理|在忙/i.test(text)) {
    return false;
  }
  if (
    code === 401 ||
    code === 403 ||
    AUTH_PATTERNS.test(text)
  ) {
    return false;
  }
  if (code === 402 || /\b402\b/.test(text) || QUOTA_PATTERNS.test(text)) {
    return false;
  }
  // 模型不存在/已下线：换模型才有用，重试没用
  if (code === 404 || /\b404\b|model.{0,20}not[ _-]?found|no such model/i.test(text)) {
    return false;
  }

  // 临时故障：最值得再试的一类
  if (
    code === 429 ||
    code === 500 ||
    code === 502 ||
    code === 503 ||
    code === 504 ||
    /\b429\b|rate[ _-]?limit|too many requests|限流|请求过于频繁/i.test(text) ||
    /\b(500|502|503|504)\b|bad gateway|service unavailable|gateway timeout|上游|服务暂不可用|连不上模型接口/i.test(
      text,
    )
  ) {
    return true;
  }

  // 空回复：模型偶发不出内容，再试通常就好
  if (/没有给出内容|空回复|empty/i.test(text)) return true;

  // 模型挂住（`modelIdleMs` 内一个字都没吐）：上游的问题，值得再来
  if (/model-idle|没有进展|无进展/i.test(text)) return true;

  // 超时：再试一次有价值
  if (/超时|timeout|timed out/i.test(text)) return true;

  // 其余未知错误：给一次机会（和 decideRetry 的默认行为一致）
  return true;
}

/**
 * 这类失败是不是「上游暂时不健康」——等几分钟再试可能就好。
 *
 * 与 `isRecoverableFailure` 的区别：那个是「还算值得重试吗」（默认宽容，
 * 连未知错误都给一次机会）；这个是「值不值得排**分钟级**退避等它恢复」。
 * 只有明确的上游特征算：429 / 5xx / 熔断打开 / 网络瞬断。
 *
 * 身份（401/403）与欠费（402/额度）**不算**：等多久都不会好，
 * 早点把真实原因说清楚比排队强。
 *
 * @param {{error?:string, status?:number|null, kind?:string}} [p]
 * @returns {boolean}
 */
export function isUpstreamTransient({ error = '', status = null, kind = '' } = {}) {
  const text = String(error ?? '');
  const code = Number(status);
  if (code === 401 || code === 403 || code === 402) return false;
  // 404 / 模型下线：上游是活的，只是这个模型没了 —— 等多久都不会好
  if (code === 404) return false;
  if (kind === 'auth' || kind === 'quota' || kind === 'aborted' || kind === 'budget') return false;
  if (kind === 'model-not-found') return false;
  if (kind === 'breaker-open') return true;
  // 模型挂住同上：这是「路不通」，不是「活做不成」→ 走分钟级退避，别烧完快速重试
  if (kind === 'model-idle') return true;
  if (/model-idle|没有进展|无进展/i.test(text)) return true;
  if (/已.{0,2}(终止|中止)|aborted|cancelled|预算已用尽|budget_exhausted/i.test(text)) return false;
  if (code === 429) return true;
  if (Number.isFinite(code) && code >= 500 && code < 600) return true;
  return /\b429\b|rate[ _-]?limit|too many requests|限流|请求过于频繁/i.test(text)
    || /\b(500|502|503|504)\b|bad gateway|service unavailable|gateway timeout/i.test(text)
    || /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network|terminated|连不上模型接口/i.test(text);
}

/**
 * 重试时追加到提示词里的说明。
 *
 * 为什么要换措辞而不是原样重发：原样重发的输入完全一样，
 * 模型很可能给出同样的结果（尤其是它上次卡在某个工具上）。
 * 明确告诉它"上次失败了、换个办法"，它能改路径。
 *
 * @param {object} p
 * @param {number} p.attempt  第几次重试（1 = 第一次重试）
 * @param {string} p.error    上次的失败原因
 * @param {string} [p.kind]   失败类型（来自 decideRetry）
 * @returns {string} 要拼在提示词前面的段落（空串表示不加）
 */
export function retryHint({
  attempt = 1,
  error = '',
  kind = 'unknown',
  switchModel = false,
} = {}) {
  const reason = String(error ?? '').slice(0, 200);
  const head = `【上一次没成，这是第 ${attempt} 次重试】${reason ? `原因：${reason}` : ''}`;
  if (switchModel) {
    // 接口反复不稳时，光让模型"再试一次"没用 —— 通路本身有问题。
    // 告诉它保存已有进展，方便换模型后接着做。
    return (
      `${head}\n` +
      '接口一直不稳定，可能要换模型了。这个活从头再来的话代价很大，' +
      '所以这次**先把已经确认的事实和结论写下来**（已经查到的、已经改好的、还差什么），' +
      '再继续往下做 —— 万一真换了模型，这些成果能直接接着用。\n\n'
    );
  }

  const advice =
    kind === 'empty'
      ? '上次你没有输出任何内容。这次直接给结论，不要只调工具不说话。'
      : kind === 'timeout'
        ? '上次超时了。这次先做最关键的那一步，别一次做太多。'
        : kind === 'transient'
          ? // 接口抖动跟做法无关，让它别乱改方案
            '刚才接口临时不稳定（不是你的问题）。保持原来的做法再试一次即可。'
          : '换个做法再试：如果上次卡在某个命令/工具上，换个方式达成同样的结果。';

  return `${head}\n${advice}\n\n`;
}

/**
 * 重试用完之后，该对负责人说什么。
 *
 * 关键是**不能给它"自己上"的口子** —— "请你重新安排：换个人，或者再派一次"
 * 这种文案读起来像在暗示它可以自己接手。
 *
 * @param {object} p
 * @param {string} p.botName   掉链子的那个人
 * @param {string} p.task      原任务（会截断）
 * @param {number} p.attempts  一共试了几次
 * @param {string} p.reason    最后一次失败原因
 * @returns {string}
 */
export function giveUpNote({ botName = '', task = '', attempts = 0, reason = '' } = {}) {
  return (
    `[派活失败] ${botName} 没能完成，已经试了 ${attempts} 次。` +
    (reason ? `\n最后一次的原因：${String(reason).slice(0, 300)}` : '') +
    (task ? `\n\n原任务：${String(task).slice(0, 600)}` : '') +
    '\n\n请按这个顺序处理：\n' +
    `1. 先 @ ${botName} 再派一次，把要求说得更具体（做什么 / 交什么 / 怎么算完成）。\n` +
    '2. 还不行就 @ 另一个同事接手，并说明是谁没完成。\n' +
    '3. 实在没人能接，你自己上 —— 但**必须在群里说明你接手了、因为谁没完成**。\n' +
    '★ 不要悄悄把活接下：用户会以为全员都交付了，掉链子的事故就被掩盖了。'
  );
}

/**
 * 成员失败时，群里留痕的文案（用户也看得到）。
 *
 * @param {object} p
 * @param {string} p.botName
 * @param {string} p.reason
 * @param {number} p.attempt
 * @param {boolean} p.willRetry
 * @returns {string}
 */
export function failureNote({
  botName = '',
  reason = '',
  attempt = 1,
  willRetry = false,
  kind = '',
} = {}) {
  const r = String(reason ?? '').slice(0, 160);
  // 中途重试**不再往群里写**（用户说"尽可能无感"）。
  // 这个分支留着是为了兼容老调用方，但文案改成不打扰人的一句话。
  if (willRetry) {
    return `${botName} 正在重试（第 ${attempt} 次）`;
  }
  // 放弃时才写一条 —— 这才是用户需要知道的。
  //
  // 熔断打开时不要讲技术细节：他只想知道「多久会好、我要不要做什么」。
  if (kind === 'breaker-open') {
    return (
      `${botName} 的模型接口暂时不可用，这次任务已停止。` +
      '\n稍后或修复模型组配置后，请重新发送任务；系统不会自动重放已完成的操作。'
    );
  }
  if (kind === 'quota') {
    return (
      `${botName} 没能完成：模型接口余额或配额不足（${r}）。` +
      '\n请充值或换用备用密钥后重试。'
    );
  }
  if (kind === 'transient-exhausted') {
    return (
      `${botName} 没能完成：模型接口连续 ${attempt} 次不稳定（${r}）。` +
      '\n这种情况通常不是任务本身的问题，建议检查模型组的 key 是否还有额度、' +
      '接口地址是否正常，恢复后让它重跑即可。'
    );
  }
  // ★ 模型没了（404）：用户要的是「换哪个」，不是「再试一次」
  if (kind === 'model-not-found') {
    return (
      `${botName} 没能完成：当前模型已下线或不可用（${r}）。` +
      '\n请到设置里改成还活着的模型（或启用一个备用模型组），系统下次会直接用它。'
    );
  }
  return `${botName} 没能完成（${r}）`;
}
