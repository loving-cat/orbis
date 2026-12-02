/**
 * 上游「原始 DSML 工具调用泄露」的识别 / 剥离 / 解析 / 流式挽救。
 *   node tests/raw-tool-call.mjs
 *
 * ## 真机现场（为什么要有这一套）
 *
 * DeepSeek 一类上游（尤其是自建中转站）偶尔不走标准 tool_calls 通道，把工具调用
 * 当正文吐出来：
 *
 *   `<｜DSML｜function_calls><｜DSML｜invoke name="bash">…`
 *
 * 三连后果：用户屏幕上看到原始标签 → 原文进了 transcript → 下一轮模型照着模仿。
 * 所以这里既测"拆得对"，也测"不该动的别乱动"（Markdown 代码块里的示例、普通回复）。
 */
import assert from 'node:assert/strict';
import {
  containsRawToolCallMarkup,
  stripRawToolCallMarkup,
  maskStreamingRawToolCall,
  parseRawDsmlToolCalls,
  sanitizeContextMessages,
} from '../src/raw-tool-call.js';
import { wrapModelRuntimeForDsml, rescueFinishedMessage } from '../src/dsml-stream-rescue.js';

let passed = 0;
let failed = 0;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    results.push({ name, ok: true });
  } catch (err) {
    failed += 1;
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const BAR = '\uFF5C'; // 全角竖线 ｜
const t = (name) => `<${BAR}DSML${BAR}${name}>`;
const c = (name) => `</${BAR}DSML${BAR}${name}>`;

/** 标准形态：一个 bash 调用，命令里有引号和换行（字符串参数不能被破坏）。 */
const CMD = 'printf "%s" "a b"\necho done';
const STANDARD = '我先跑一下。\n'
  + t('function_calls')
  + t('invoke name="bash"')
  + t('parameter name="command" string="true"') + CMD + c('parameter')
  + c('invoke')
  + c('function_calls');

await test('containsRawToolCallMarkup：认得出 DSML，不误伤普通文本', () => {
  assert.equal(containsRawToolCallMarkup(STANDARD), true);
  assert.equal(containsRawToolCallMarkup('就是一段普通回复，含 <b>html</b> 和 | 竖线'), false);
  assert.equal(containsRawToolCallMarkup(''), false);
  assert.equal(containsRawToolCallMarkup(null), false);
});

await test('★ 标准形态解析：工具名 + 字符串参数原样保留（引号/换行不能被破坏）', () => {
  const parsed = parseRawDsmlToolCalls(STANDARD);
  assert.equal(parsed.hadMarkup, true);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0].name, 'bash');
  assert.equal(parsed.calls[0].arguments.command, CMD);
  assert.equal(parsed.cleanText, '我先跑一下。', '剥离后只剩人话');
});

await test('★ 四种标记变体都能解析（全角 / 半角 / 双竖线 / 容器名变体）', () => {
  const variants = [
    `<|DSML|calls><|DSML|invoke name="list_bots"><|DSML|parameter name="q">x</|DSML|parameter></|DSML|invoke></|DSML|calls>`,
    `<||DSML||calls><||DSML||invoke name="list_bots"><||DSML||parameter name="q">x</||DSML||parameter></||DSML||invoke></||DSML||calls>`,
    `<｜DSML｜tool_calls><｜DSML｜invoke name="list_bots"><｜DSML｜parameter name="q">x</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>`,
    `< | DSML | calls>< | DSML | invoke name="list_bots">< | DSML | parameter name="q">x</ | DSML | parameter></ | DSML | invoke></ | DSML | calls>`,
  ];
  for (const text of variants) {
    const parsed = parseRawDsmlToolCalls(text);
    assert.equal(parsed.complete, true, `应当解析成功：${text.slice(0, 24)}…`);
    assert.deepEqual(parsed.calls, [{ name: 'list_bots', arguments: { q: 'x' } }], text.slice(0, 24));
  }
});

await test('★ string="false" 走 JSON.parse；解析失败退回原字符串（绝不抛错）', () => {
  const withNumber = t('calls') + t('invoke name="write"')
    + t('parameter name="limit" string="false"') + '42' + c('parameter')
    + t('parameter name="flag" string="false"') + 'true' + c('parameter')
    + t('parameter name="obj" string="false"') + '{"a":1}' + c('parameter')
    + c('invoke') + c('calls');
  const parsed = parseRawDsmlToolCalls(withNumber);
  assert.deepEqual(parsed.calls[0].arguments, { limit: 42, flag: true, obj: { a: 1 } });

  const broken = t('calls') + t('invoke name="write"')
    + t('parameter name="content" string="false"') + '{"a":' + c('parameter')
    + c('invoke') + c('calls');
  const lenient = parseRawDsmlToolCalls(broken);
  assert.equal(lenient.calls[0].arguments.content, '{"a":', '半截 JSON 原样保留，不抛错');
});

await test('★ Markdown 代码块里的 DSML 示例不被误剥离（讲解代码是正常回答）', () => {
  const doc = '看这个格式：\n```\n' + STANDARD + '\n```\n大概长这样。';
  assert.equal(containsRawToolCallMarkup(doc), false, '代码块里的示例不算泄露');
  assert.equal(stripRawToolCallMarkup(doc).hadMarkup, false);
  assert.equal(parseRawDsmlToolCalls(doc).complete, false);
  assert.ok(stripRawToolCallMarkup(doc).cleanText.includes('大概长这样'));
});

await test('★ 未闭合的半截块：strip 清掉，parse 不报 complete', () => {
  const half = '开始干活。\n' + t('function_calls') + t('invoke name="bash"') + t('parameter name="command"') + 'ls';
  assert.equal(containsRawToolCallMarkup(half), true);
  const stripped = stripRawToolCallMarkup(half);
  assert.equal(stripped.hadMarkup, true);
  assert.equal(stripped.cleanText, '开始干活。');
  assert.equal(stripped.attemptedTools.includes('bash'), true);
  assert.equal(parseRawDsmlToolCalls(half).complete, false);
});

await test('★ 流式遮罩：未闭合块切掉，闭合块**也**切（否则闭合瞬间整段反吐）', () => {
  assert.equal(maskStreamingRawToolCall(`前半段 ${t('function_calls')}${t('invoke name="bash"')}`), '前半段 ');
  // 普通文本原样返回
  assert.equal(maskStreamingRawToolCall('正常输出'), '正常输出');
  // ★ 完整闭合块同样要切：闭合标签到达时若不再切，前面一直压住的整段 DSML
  //   会在这一帧一次性重新出现（真机：闪一下原始标签）。
  const complete = `前半段 ${t('calls')}${t('invoke name="list_bots"')}${c('invoke')}${c('calls')}后半段`;
  assert.equal(maskStreamingRawToolCall(complete), '前半段 后半段');
  assert.equal(maskStreamingRawToolCall(complete).includes('DSML'), false);
});

await test('★ 流式遮罩：末尾逐字流出的半截前缀也要切（<｜ / <| / <｜D / <｜DSML）', () => {
  for (const tail of ['<｜', '<|', '<｜D', '<｜DS', '<｜DSM', '<｜DSML', '<｜DSML｜', '< | DS']) {
    assert.equal(maskStreamingRawToolCall(`正在输出${tail}`), '正在输出', `半截前缀 ${tail} 不该漏出去`);
  }
  // 不误伤：普通竖线文本、末尾空格、围栏代码块里的示例
  assert.equal(maskStreamingRawToolCall('a | b'), 'a | b');
  assert.equal(maskStreamingRawToolCall('结尾有空格 '), '结尾有空格 ', '不做 trim');
  assert.equal(maskStreamingRawToolCall('```\n<｜DS\n```'), '```\n<｜DS\n```', '代码块里的示例不动');
});

await test('★ 跨 invoke 边界：前一个 invoke 的未闭合参数不吞后一个的闭合标签', () => {
  const text = t('calls')
    + t('invoke name="bad"') + t('parameter name="x"') + 'leaked'
    + c('invoke')
    + t('invoke name="good"') + t('parameter name="y"') + 'ok' + c('parameter') + c('invoke')
    + c('calls');
  const parsed = parseRawDsmlToolCalls(text);
  assert.deepEqual(parsed.calls, [{ name: 'good', arguments: { y: 'ok' } }],
    '坏的那条丢掉，好的那条参数必须完整');
});

await test('★ sanitizeContextMessages：清掉历史污染，干净消息零拷贝', () => {
  const dirty = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: '我想调 bash' },
      { type: 'text', text: STANDARD },
    ],
    stopReason: 'stop',
  };
  const clean = { role: 'assistant', content: [{ type: 'text', text: '普通回复' }], stopReason: 'stop' };
  const user = { role: 'user', content: [{ type: 'text', text: '你好' }] };
  const input = [user, dirty, clean];
  const out = sanitizeContextMessages(input);
  assert.notEqual(out, input, '有污染时要返回新数组');
  assert.equal(out[0], user, '无泄露的消息保持同一引用（零拷贝）');
  assert.equal(out[2], clean, '干净消息保持同一引用');
  assert.equal(out[1].content[0].thinking, '我想调 bash', 'thinking 块不动');
  assert.equal(out[1].content[1].text, '我先跑一下。', 'text 块被清洗');

  // 全干净：原样返回（同一个引用）
  const untouched = [user, clean];
  assert.equal(sanitizeContextMessages(untouched), untouched);
  assert.equal(sanitizeContextMessages(null), null);
});

// ---------------------------------------------------------------- 流式挽救（wrap）
function fakeAssistant(content, stopReason = 'stop') {
  return {
    role: 'assistant',
    content,
    stopReason,
    api: 'openai-completions',
    provider: 'fixture',
    model: 'fixture',
    usage: {},
    timestamp: 1,
  };
}

/** 造一个假的 modelRuntime：streamSimple 返回 async-iterable + result()。 */
function fakeRuntime({ message, deltas = [] } = {}) {
  return {
    marker: 'kept',
    streamSimple() {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start', partial: message };
          for (const delta of deltas) {
            yield { type: 'text_delta', contentIndex: 0, delta, partial: message };
          }
          yield { type: 'done', reason: message.stopReason, message };
        },
        result: async () => message,
      };
    },
  };
}

async function runWrapped(runtime, hooks) {
  const wrapped = wrapModelRuntimeForDsml(runtime, hooks);
  const stream = wrapped.streamSimple({}, {}, {});
  const deltas = [];
  for await (const ev of stream) {
    if (ev.type === 'text_delta') deltas.push(ev.delta);
  }
  return { final: await stream.result(), deltas, wrapped };
}

await test('★ 白名单内的工具：改写成 stopReason=toolUse + 标准 toolCall 块', async () => {
  const message = fakeAssistant([{ type: 'text', text: STANDARD }]);
  const rescued = [];
  const { final } = await runWrapped(fakeRuntime({ message }), {
    getAllowedTools: () => ['bash'],
    onRescued: (calls) => rescued.push(...calls),
  });
  assert.equal(final.stopReason, 'toolUse', '必须让 agent 循环当成工具调用继续跑');
  const call = final.content.find((b) => b.type === 'toolCall');
  assert.ok(call, '应当追加标准 toolCall 块');
  assert.equal(call.name, 'bash');
  assert.deepEqual(call.arguments, { command: CMD });
  assert.match(call.id, /^dsml_/);
  assert.equal(final.content[0].text, '我先跑一下。', '正文里的原始标签要清掉');
  assert.equal(rescued.length, 1, 'onRescued 要收到挽救的调用');
});

await test('★ 白名单外的工具（只读/talkLane 下的 bash）：绝不执行，原始标记被剥离', async () => {
  const message = fakeAssistant([{ type: 'text', text: STANDARD }]);
  const stripped = [];
  const { final } = await runWrapped(fakeRuntime({ message }), {
    getAllowedTools: () => ['think'],
    onStripped: (names) => stripped.push(...names),
  });
  assert.equal(final.stopReason, 'stop', '不能偷偷把它变成工具调用');
  assert.equal(final.content.some((b) => b.type === 'toolCall'), false);
  assert.equal(final.content[0].text, '我先跑一下。', '原始 DSML 必须从正文里消失');
  assert.equal(stripped.includes('bash'), true, '要能观测到"有人试图调 bash 但没放行"');
});

await test('普通回复零干扰（没有 DSML 就不动消息对象）', async () => {
  const message = fakeAssistant([{ type: 'text', text: '就是一句正常回答。' }]);
  const { final } = await runWrapped(fakeRuntime({ message }), { getAllowedTools: () => [] });
  assert.equal(final, message, '没泄露时应当原样返回同一个引用');
});

await test('★ 流式增量：DSML 片段被压住，不会闪到前端', async () => {
  const message = fakeAssistant([{ type: 'text', text: STANDARD }]);
  const deltas = ['好的，', '我查一下。', `\n${t('function_calls')}`, `${t('invoke name="bash"')}`, 'ls'];
  const { deltas: shown } = await runWrapped(fakeRuntime({ message, deltas }), {
    getAllowedTools: () => ['bash'],
  });
  const joined = shown.join('');
  assert.equal(joined.includes('DSML'), false, `流式里不许出现原始标记（实际 ${JSON.stringify(shown)}）`);
  assert.ok(joined.includes('我查一下'), '正常文本照常流');
});

await test('没有 streamSimple 的运行时原样返回（不破坏老对象）', () => {
  const plain = { think: () => {} };
  assert.equal(wrapModelRuntimeForDsml(plain), plain);
  assert.equal(wrapModelRuntimeForDsml(null), null);
});

await test('rescueFinishedMessage：非 stopReason=stop 的回复只清洗不挽救', () => {
  const message = fakeAssistant([{ type: 'text', text: STANDARD }], 'length');
  const out = rescueFinishedMessage(message, { allowed: new Set(['bash']) });
  assert.equal(out.stopReason, 'length');
  assert.equal(out.content.some((b) => b.type === 'toolCall'), false);
  assert.equal(out.content[0].text, '我先跑一下。');
});

for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ` —— ${r.err}`}`);
}
console.log(`原始 DSML 工具调用：${passed}/${passed + failed} 通过`);
process.exit(failed ? 1 : 0);
