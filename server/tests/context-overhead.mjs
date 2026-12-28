/**
 * 压缩线和保留量（src/context-budget.js）、从报错里学上限（src/context-limit.js）。
 *   node tests/context-overhead.mjs
 *
 * 系统提示和工具每轮都在、压不掉，所以线和保留量都只按剩下的地方算。整条链路见 long-chat.mjs。
 */
import assert from 'node:assert/strict';

const { estimateTokens } = await import('@earendil-works/pi-coding-agent');
const { isContextOverflow } = await import('@earendil-works/pi-ai');
const { applyCompactionBudget, compactionLines, fixedOverheadOf, followContextLimit, latestPromptTokens } = await import('../src/context-budget.js');
const { asOverflow, isTooLarge, isTooLong, knownWindow, learnLimit, photoLimit, realWindow, statedLimit } = await import('../src/context-limit.js');

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`✓ ${name}`);
}

const settings = { compactAtPercent: 0.6, contextBudget: 200_000, reserveTokens: null, keepRecentTokens: 60_000, autoCompact: true };
const user = (n) => ({ role: 'user', content: [{ type: 'text', text: '字'.repeat(n) }] });
const bot = (n) => ({ role: 'assistant', content: [{ type: 'text', text: '答'.repeat(n) }] });
const talk = (turns, size) => Array.from({ length: turns }, () => [user(size), bot(size)]).flat();
/** 假会话：系统提示正好 fixed 个字，窗口和消息随便给。 */
function session({ window = 128_000, fixed = 10_000, messages = [], id = 'm' }) {
  const state = { model: { provider: 'p', id, contextWindow: window } };
  const listeners = [];
  return {
    agent: { state }, messages, systemPrompt: '示'.repeat(fixed),
    get model() { return state.model; },
    settingsManager: { applied: null, applyOverrides({ compaction }) { this.applied = compaction; } },
    subscribe: (fn) => listeners.push(fn),
    end: (message) => listeners.forEach((fn) => fn({ type: 'turn_end', message })),
  };
}
const failed = (errorMessage) => ({ role: 'assistant', content: [], stopReason: 'error', errorMessage });
/** 按 pi 的数法，这个保留量会留下最后几条。 */
function keptBy({ messages, settingsManager }) {
  let units = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    units += estimateTokens(messages[i]);
    if (units >= settingsManager.applied.keepRecentTokens) return messages.length - i;
  }
  return messages.length;
}

test('固定开销：中文提示按字数算，没启用的工具不算，拿不到就是 0', () => {
  assert.equal(fixedOverheadOf(null), 0);
  assert.equal(fixedOverheadOf({}), 0);
  assert.equal(fixedOverheadOf({ systemPrompt: '提示'.repeat(500) }), 1000);
  const tools = [{ name: 'read', description: '读'.repeat(100), parameters: {} }, { name: 'bash', description: '跑'.repeat(900), parameters: {} }];
  const all = fixedOverheadOf({ getAllTools: () => tools });
  const active = fixedOverheadOf({ getAllTools: () => tools, getActiveToolNames: () => ['read'] });
  assert.ok(all > 1000 && active > 100 && active < 130, `${all} / ${active}`);
});

test('线的次序在任何窗口下都一样：压完 < 空闲线 < 开口前的线 < pi 的线 < 窗口', () => {
  for (const window of [32_000, 41_000, 64_000, 128_000, 200_000, 1_000_000]) {
    for (const fixed of [10_000, 24_000]) {
      const { line, idleLine, keep, reserve } = compactionLines(session({ window, fixed }), settings);
      const names = `窗口 ${window}，固定 ${fixed}`;
      assert.ok(fixed + keep < idleLine, names);
      assert.ok(idleLine < line, names);
      assert.ok(line < window - reserve && reserve > 0, names);
    }
  }
});

test('大窗口受后台预算管：空闲线 17 万，最多留 8 万', () => {
  const { idleLine, keep } = compactionLines(session({ window: 1_000_000 }), settings);
  assert.equal(idleLine, 170_000);
  assert.equal(keep, 80_000);
});

test('保留量换算成 pi 的数：中文会话留下的正好装得进目标', () => {
  const s = session({ messages: talk(40, 2000) });
  applyCompactionBudget(s, {}, settings);
  const { keep } = compactionLines(s, settings);
  const kept = keptBy(s);
  assert.ok(kept * 2000 <= keep && kept * 2000 > keep - 4000, `留了 ${kept} 条`);
  assert.equal(kept % 2, 0, '从用户的一句话开始留');
});

test('最新一条太大就不留它；上一条不大时，不会只剩用户刚说的那句', () => {
  const huge = session({ messages: [...talk(3, 100), user(200_000)] });
  applyCompactionBudget(huge, {}, settings);
  assert.equal(huge.settingsManager.applied.keepRecentTokens, 1);
  const pair = session({ window: 41_000, messages: [...talk(3, 3000), user(3000), bot(9000), user(50)] });
  applyCompactionBudget(pair, {}, settings);
  assert.equal(keptBy(pair), 2);
});

test('用户给 bot 设的保留量照用；大到等于窗口的忽略', () => {
  const s = session({ messages: talk(40, 2000) });
  applyCompactionBudget(s, { reserveTokens: 5000, keepRecentTokens: 777 }, settings);
  assert.deepEqual([s.settingsManager.applied.reserveTokens, s.settingsManager.applied.keepRecentTokens], [5000, 777]);
  applyCompactionBudget(s, { reserveTokens: 128_000, keepRecentTokens: 128_000 }, settings);
  assert.ok(s.settingsManager.applied.reserveTokens < 20_000 && s.settingsManager.applied.keepRecentTokens < 40_000);
});

test('接口报太长：当场换成真实窗口并重算，同模型的其他会话下次也按新数', () => {
  const s = session({ window: 1_000_000, id: 'learn', messages: talk(60, 2000) });
  followContextLimit(s, { keepRecentTokens: 200_000 }, settings);
  assert.equal(s.settingsManager.applied.keepRecentTokens, 200_000);
  s.end(failed('maximum context length is 131072 tokens'));
  assert.equal(s.model.contextWindow, 131_072);
  assert.ok(keptBy(s) * 2000 < 40_000, '用户设的保留量这时让路，否则重试还会超');
  const other = session({ window: 1_000_000, id: 'learn' });
  applyCompactionBudget(other, {}, settings);
  assert.equal(other.model.contextWindow, 131_072);
  assert.equal(realWindow({ provider: 'p', id: 'learn', contextWindow: 300_000 }), 300_000, '用户改过窗口就重新来');
});

test('被拒以后保留量一定不到这次的一半，否则 pi 不会压也不会重试', () => {
  const s = session({ window: 1_000_000, id: 'half', messages: talk(4, 1000) });
  followContextLimit(s, {}, settings);
  s.end(failed('413 Request Entity Too Large'));
  assert.ok(keptBy(s) <= 4, `留了 ${keptBy(s)} 条`);
  assert.equal(s.model.contextWindow, 1_000_000, '请求体太大和窗口无关');
});

test('普通失败不影响窗口', () => {
  const s = session({ window: 1_000_000, id: 'plain', messages: talk(4, 1000) });
  followContextLimit(s, {}, settings);
  for (const text of ['502 bad gateway', '429 rate limit: too many tokens per minute', '401 invalid api key']) s.end(failed(text));
  assert.equal(s.model.contextWindow, 1_000_000);
});

test('各家接口写明的上限都读得出', () => {
  for (const [text, limit] of [
    ['prompt is too long: 213462 tokens > 200000 maximum', 200_000],
    ["Input length (265330) exceeds model's maximum context length (262144).", 262_144],
    ['The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)', 1_048_575],
    ["This model's maximum prompt length is 131072 but the request contains 537812 tokens", 131_072],
    ["This model's maximum context length is 128000 tokens. However, you requested 140000 tokens (130000 in the messages, 10000 in the completion).", 128_000],
    ['request (140000 tokens) exceeds the available context size (131072 tokens), try increasing it', 131_072],
    ['prompt token count of 140000 exceeds the limit of 128000', 128_000],
    ['Your request exceeded model token limit: 262144 (requested: 291351)', 262_144],
    ['Prompt has 140,000 tokens, but the configured context size is 131,072 tokens', 131_072],
    ['Prompt contains 140000 tokens, too large for model with 131072 maximum context length', 131_072],
    ['Range of input length should be [1, 129024]', 129_024],
    ['length of prompt_tokens (51353) must be less than max_seq_len (32768).', 32_768],
    ['Input tokens 140000 exceed the model context limit 131072.', 131_072],
    ['Input length 2044358 exceeds the maximum length 1048566', 1_048_566],
    ['context window exceeds limit (2013)', null],
    ['prompt too long; exceeded max context length by 23456 tokens', null],
    ['Prompt exceeds max length', null],
  ]) {
    assert.equal(isTooLong(text), true, text);
    assert.equal(statedLimit(text), limit, text);
  }
});

test('pi 不认识的国内说法换成它认识的，它才会压缩后重试；别的报错不动', () => {
  for (const text of [
    'length of prompt_tokens (51353) must be less than max_seq_len (32768).',
    'Total tokens of image and text exceed max message tokens.',
    'Prompt tokens too long', 'the max input characters is 20000',
    'Input tokens 140000 exceed the model context limit 131072.',
    'token数量超过上限。对话历史+问题的字数太多，需要精简输入',
  ]) {
    assert.equal(isContextOverflow(failed(text)), false, `pi 已经认识：${text}`);
    assert.equal(isContextOverflow(asOverflow(failed(text))), true, text);
  }
  for (const text of ['401 invalid api key', '429: Token usage exceeds the current model TPM limit 100000', 'Prompt exceeds max length']) {
    assert.equal(asOverflow(failed(text)), undefined, text);
  }
});

test('没写数字就按发出去的八成算；数字小得不像话的不信', () => {
  const model = { provider: 'p', id: 'guess', contextWindow: 200_000 };
  assert.equal(learnLimit(failed('Prompt exceeds max length'), model, { tokens: 15_000 }), false);
  assert.equal(realWindow(model), 200_000);
  assert.equal(learnLimit(failed('Prompt exceeds max length'), model, { tokens: 100_000 }), true);
  assert.equal(realWindow(model), 80_000);
});

test('请求体太大只少带图片；一张就超也能降到带不下旧图', () => {
  const model = { provider: 'p', id: 'photo', contextWindow: 200_000 };
  assert.equal(isTooLarge('OpenAI API error (413): failed to parse request'), true);
  assert.equal(isTooLarge('your messages resulted in 413,000 tokens'), false);
  assert.equal(photoLimit(model), 16);
  assert.equal(learnLimit(failed('413 request_too_large'), model, { photoMb: 30 }), true);
  assert.ok(photoLimit(model) < 16);
  learnLimit(failed('413 request_too_large'), model, { photoMb: 1 });
  assert.ok(photoLimit(model) < 1);
  assert.equal(realWindow(model), 200_000);
});

test('模型目录：带不带前缀、大小写都认；不认识的返回 null', () => {
  assert.equal(knownWindow('gpt-4o'), 128_000);
  assert.equal(knownWindow('Qwen/Qwen3-32B'), knownWindow('qwen3-32b'));
  assert.ok(knownWindow('qwen3-32b') < 128_000);
  assert.equal(knownWindow('没有这个模型'), null);
});

test('压缩之前的用量不算数，免得后台接着又压一次', () => {
  const used = { ...bot(10), usage: { input: 90_000, cacheRead: 1000 }, timestamp: 100 };
  const summary = { role: 'compactionSummary', summary: '摘要', timestamp: 200 };
  assert.equal(latestPromptTokens({ messages: [used] }), 91_000);
  assert.equal(latestPromptTokens({ messages: [summary, used] }), null);
  assert.equal(latestPromptTokens({ messages: [summary, used, { ...used, timestamp: 300 }] }), 91_000);
});

console.log(`\n压缩线与上限：${passed}/${passed} 通过`);
