/**
 * DSML 三条隐性缺陷的回归（f771983 复审）：
 *   1. `dsml-context-sanitizer` 曾经写成 `() => ({ name, factory })`，
 *      DefaultResourceLoader 只认"命名对象 / factory 函数"两种形状，
 *      传函数时会把**那个函数**当 factory 调、返回的对象整块丢掉 ——
 *      `pi.on('context')` 永远不注册，扩展成了死代码。
 *   2. `maskStreamingRawToolCall` 原本只切"未闭合"的块：闭合标签到达的那一帧，
 *      前面压住的整段 DSML 会被重新算进可见文本（流式反吐）；半截前缀
 *      （`<｜DS`）也完全没有遮罩。
 *   3. `onStripped` 在半截标签（没有完整 invoke）时报空名单，日志什么都看不到。
 */
import assert from 'node:assert/strict';
import {
  containsRawToolCallMarkup,
  maskStreamingRawToolCall,
  parseRawDsmlToolCalls,
  stripRawToolCallMarkup,
} from '../src/raw-tool-call.js';
import { rescueFinishedMessage, wrapModelRuntimeForDsml } from '../src/dsml-stream-rescue.js';
import { DSML_CONTEXT_EXTENSION } from '../src/session-factory.js';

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

const BAR = '\uFF5C';
const t = (name) => `<${BAR}DSML${BAR}${name}>`;
const c = (name) => `</${BAR}DSML${BAR}${name}>`;

/** 一条完整的 bash 调用（带闭合标签）。 */
const FULL_BLOCK = t('calls')
  + t('invoke name="bash"')
  + t('parameter name="command" string="true"') + 'ls -la'
  + c('parameter')
  + c('invoke')
  + c('calls');

// ---------------------------------------------------------------------------
// 1. 扩展注册形状（真 DefaultResourceLoader）
// ---------------------------------------------------------------------------
await test('★ 扩展是"命名扩展对象"：真 loader 加载后 context 钩子确实注册了', async () => {
  const { DefaultResourceLoader, createExtensionRuntime } = await import('@earendil-works/pi-coding-agent');
  assert.equal(typeof DSML_CONTEXT_EXTENSION, 'object', '必须是对象，不能是 () => ({...})');
  assert.equal(typeof DSML_CONTEXT_EXTENSION.factory, 'function');
  assert.equal(DSML_CONTEXT_EXTENSION.name, 'dsml-context-sanitizer');

  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    extensionFactories: [DSML_CONTEXT_EXTENSION],
  });
  const loaded = await loader.loadExtensionFactories(createExtensionRuntime());
  assert.deepEqual(loaded.errors, [], '不该有加载错误');
  assert.equal(loaded.extensions.length, 1);
  const extension = loaded.extensions[0];
  assert.equal(extension.handlers.has('context'), true, '★ context 钩子必须真的注册上');
  // handlers 是 Map<事件名, 处理器数组>（同一个事件允许挂多个扩展）
  const list = extension.handlers.get('context');
  assert.ok(Array.isArray(list) && list.length >= 1, 'context 处理器数组不能为空');
  const handler = list[0];
  assert.equal(typeof handler, 'function');
  const polluted = {
    role: 'assistant',
    content: [{ type: 'text', text: `我查一下。\n${FULL_BLOCK}` }],
  };
  const clean = { role: 'assistant', content: [{ type: 'text', text: '普通回复' }] };
  const user = { role: 'user', content: [{ type: 'text', text: '你好' }] };
  const out = await handler({ type: 'context', messages: [user, polluted, clean] });
  assert.ok(out && Array.isArray(out.messages), '有污染时要回 { messages }');
  assert.equal(out.messages[0], user, '干净消息保持同一引用');
  assert.equal(out.messages[1].content[0].text, '我查一下。', '历史 DSML 被洗掉');
  assert.equal(containsRawToolCallMarkup(out.messages[1].content[0].text), false);

  // 全干净时返回 undefined（不改动调用方的消息列表）
  const untouched = await handler({ type: 'context', messages: [user, clean] });
  assert.equal(untouched, undefined);
});

await test('根因对照：旧形状（() => ({...})）在真 loader 下不会注册 context 钩子', async () => {
  const { DefaultResourceLoader, createExtensionRuntime } = await import('@earendil-works/pi-coding-agent');
  const oldShape = () => ({
    name: 'dsml-context-sanitizer',
    hidden: true,
    factory: (pi) => pi.on('context', () => undefined),
  });
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: process.cwd(),
    extensionFactories: [oldShape],
  });
  const loaded = await loader.loadExtensionFactories(createExtensionRuntime());
  const hasContext = loaded.extensions.some((ext) => ext.handlers?.has?.('context'));
  assert.equal(hasContext, false, '这就是当年的 bug：钩子根本没注册上');
});

// ---------------------------------------------------------------------------
// 2. 流式逐 token：绝不反吐
// ---------------------------------------------------------------------------
await test('★ 逐 2~3 字符流式推完整块：任何一条 delta 都不许出现 <｜ / DSML / invoke', async () => {
  const text = `好的，我来跑一下。\n${FULL_BLOCK}`;
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text }],
    stopReason: 'stop',
    api: 'openai-completions',
    provider: 'fixture',
    model: 'fixture',
    usage: {},
    timestamp: 1,
  };

  // 按 2~3 字符切片模拟上游逐 token 吐字（关键：闭合的 '>' 到达那一帧）
  const chunks = [];
  for (let i = 0; i < text.length;) {
    const size = i % 2 === 0 ? 2 : 3;
    chunks.push(text.slice(i, i + size));
    i += size;
  }

  const runtime = {
    streamSimple() {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start', partial: message };
          for (const delta of chunks) {
            yield { type: 'text_delta', contentIndex: 0, delta, partial: message };
          }
          yield { type: 'done', reason: 'stop', message };
        },
        result: async () => message,
      };
    },
  };

  const wrapped = wrapModelRuntimeForDsml(runtime, { getAllowedTools: () => ['bash'] });
  const stream = wrapped.streamSimple({}, {}, {});
  const deltas = [];
  for await (const event of stream) {
    if (event.type === 'text_delta') deltas.push(event.delta);
  }
  const final = await stream.result();

  // ① 逐条都不许含原始标记（尤其是最后闭合的 '>' 那一帧）
  for (const [index, delta] of deltas.entries()) {
    assert.equal(delta.includes('<｜'), false, `第 ${index + 1} 条 delta 漏出 <｜：${JSON.stringify(delta)}`);
    assert.equal(delta.includes('DSML'), false, `第 ${index + 1} 条 delta 漏出 DSML：${JSON.stringify(delta)}`);
    assert.equal(delta.includes('invoke'), false, `第 ${index + 1} 条 delta 漏出 invoke：${JSON.stringify(delta)}`);
    assert.equal(delta.includes('<|'), false, `第 ${index + 1} 条 delta 漏出 <|：${JSON.stringify(delta)}`);
  }
  // ② 人话照常流出来
  assert.ok(deltas.join('').includes('我来跑一下'), '正常文本必须照常流式输出');

  // ③ 最终消息被挽救成标准工具调用
  assert.equal(final.stopReason, 'toolUse');
  const call = final.content.find((block) => block.type === 'toolCall');
  assert.ok(call, '应当被挽救成 toolCall');
  assert.equal(call.name, 'bash');
  assert.equal(call.arguments.command, 'ls -la');
});

await test('★ 流式：半截前缀逐字流出时不闪（<｜ / <｜D / <｜DSML）', () => {
  const partials = ['<｜', '<｜D', '<｜DS', '<｜DSM', '<｜DSML', '<｜DSML｜', '<|DSML|'];
  for (const partial of partials) {
    const masked = maskStreamingRawToolCall(`正在跑${partial}`);
    assert.equal(masked, '正在跑', `${partial} 不该出现在流式文本里`);
  }
});

await test('★ 闭合块在流式阶段就被切掉，不会等 strip 才处理', () => {
  assert.equal(maskStreamingRawToolCall(`之前 ${FULL_BLOCK} 之后`), '之前  之后');
  assert.equal(maskStreamingRawToolCall(FULL_BLOCK).includes('DSML'), false);
});

// ---------------------------------------------------------------------------
// 3. 跨 invoke 参数边界 + onStripped 名单
// ---------------------------------------------------------------------------
await test('★ 前一个 invoke 参数未闭合：不吞后一个 invoke 的 </parameter>', () => {
  const text = t('calls')
    + t('invoke name="bad"') + t('parameter name="x"') + 'leaked'
    + c('invoke')
    + t('invoke name="good"') + t('parameter name="y"') + 'ok' + c('parameter') + c('invoke')
    + c('calls');
  const parsed = parseRawDsmlToolCalls(text);
  assert.deepEqual(parsed.calls, [{ name: 'good', arguments: { y: 'ok' } }]);
  assert.equal(parsed.hadMarkup, true);
});

await test('★ 半截标签无法挽救时 onStripped 仍报出它想调什么（不报空数组）', () => {
  const stripped = [];
  const joined = `我先跑一下。
${t('function_calls')}${t('invoke name="bash"')}${t('parameter name="command"')}ls`;
  const message = {
    role: 'assistant',
    content: [{ type: 'text', text: joined }],
    stopReason: 'stop',
  };
  const final = rescueFinishedMessage(message, {
    allowed: new Set(['bash']),
    onStripped: (names) => stripped.push(...names),
  });
  assert.equal(final.stopReason, 'stop', '半截标签不能挽救');
  assert.equal(final.content[0].text.includes('DSML'), false, '原始标记必须被剥掉');
  assert.deepEqual(stripped, ['bash'], '要报出它想调的工具名（来自 attemptedTools）');
});

await test('没有泄露时 strip/parse 都不改文本（零副作用）', () => {
  assert.equal(stripRawToolCallMarkup('普通回答').hadMarkup, false);
  assert.equal(parseRawDsmlToolCalls('普通回答').hadMarkup, false);
  assert.equal(parseRawDsmlToolCalls('普通回答').cleanText, '普通回答');
});

for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ` —— ${r.err}`}`);
}
console.log(`DSML 复审回归：${passed}/${passed + failed} 通过`);
process.exit(failed ? 1 : 0);
