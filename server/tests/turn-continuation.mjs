/**
 * 回合收尾判定（纯函数）：「半路停下来问」和「真的做完 / 真的需要用户」要分得开。
 *   node tests/turn-continuation.mjs
 *
 * 宁可少催，不能乱催：误催的代价是去做用户没要的事；漏催的代价是长任务停在原地。
 * 这里把两边的真实措辞都钉住。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const {
  classifyTurnEnding, shouldNudge, wantsAskFirst, claimsCompleted, extractContinuation,
  claimsOverallCompleted, looksLikePartialProgress, shouldContinueAfterSlice,
  nudgePrompt, wrapUpPrompt, continuationPrompt, CONTINUE_MARKER,
  shouldSilenceContinuationBubble, isPureQuestion,
} = await import(src('turn-continuation.js'));

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const kind = (t) => classifyTurnEnding(t).kind;

test('问能不能接着干 → continue_permission', () => {
  for (const t of [
    '第一部分改好了。需要我继续做第二部分吗？',
    '目前完成了 3/5，要不要我继续？',
    '前置检查都过了，是否继续执行迁移？',
    '我可以开始改代码了吗？',
    '等你确认后我再执行下一步。',
    '如果你同意，我就按这个方案改。',
    'Shall I proceed with the migration?',
  ]) {
    assert.equal(kind(t), 'continue_permission', t);
  }
});

test('只报计划没动手 → plan_only', () => {
  for (const t of [
    '代码看完了。接下来我会修改 a.js 并补测试。',
    '思路理清了，我现在开始改。',
    '下一步我将运行全部测试。',
  ]) {
    assert.equal(kind(t), 'plan_only', t);
  }
});

test('不是「我要做」的结尾不算计划（给用户的建议、对用户的说明）', () => {
  assert.notEqual(kind('已经全部完成。接下来你可以运行 npm start 查看效果。'), 'plan_only');
  assert.notEqual(kind('下一步建议：1. 加缓存 2. 补测试'), 'plan_only');
});

test('附加提议 → offer；普通问句 → question；陈述 → none', () => {
  assert.equal(kind('已全部完成。需要我再导出一份 Excel 吗？'), 'offer');
  assert.equal(kind('这个接口用 v1 还是 v2？'), 'question');
  assert.equal(kind('全部改完，测试 42/42 通过。'), 'none');
  assert.equal(kind(''), 'none');
});

test('只看结尾：正文中间复述用户的「要不要继续」不算', () => {
  const long = '你上次问「要不要继续」，我按你的意思继续做了。' + '处理细节。'.repeat(80) + '全部完成，测试通过。';
  assert.equal(kind(long), 'none');
});

test('「做完了」识别', () => {
  assert.equal(claimsCompleted('已全部完成。'), true);
  assert.equal(claimsCompleted('都改好了'), true);
  assert.equal(claimsCompleted('还差最后一步'), false);
});

test('★ shouldNudge：干活回合问「要不要继续」→ 催；纯聊天 → 不催', () => {
  const ask = '改了一半。要不要我继续？';
  assert.equal(shouldNudge({ text: ask, workTurn: true }).nudge, true);
  assert.equal(shouldNudge({ text: ask, workTurn: false }).nudge, false);
});

// 这些用例里要拼多行正文：用 NL 常量避免源码里出现转义序列（写盘时会被吃掉）
const NL = String.fromCharCode(10);

test('★ 真机现场：只查资料的纯问答，结尾说「删数据不可逆，我不擅自动手」→ 不许催', () => {
  // 用户只问「孤儿房间文件是什么？」，Bot 用只读工具查完完整作答，并善意补充
  // 「删数据不可逆，我不擅自动手，等你确认后再派人做」→ 以前被当成"半路停下来问"，
  // 注入「继续执行，不要停下来问」，逼它自己写代码补测试。
  const text = [
    '孤儿房间文件是 state.json 里已经没有、但磁盘上还在的 rooms/*.json。',
    '它们不会出现在界面上，启动回收也只改内容不删文件。',
    '',
    '清理它们要删数据，不可逆；我不擅自动手，等你确认后再派人做。',
  ].join(NL);
  const v = shouldNudge({ text, workTurn: true, userPrompt: '孤儿房间文件是什么？' });
  assert.equal(v.nudge, false, `不该催：${JSON.stringify(v)}`);
  assert.equal(v.kind, 'irreversible');
});

test('★ 纯提问：用户问「为什么会超时？」，Bot 给原因并提「要不要我帮你改」→ 不许催', () => {
  const text = [
    '超时是因为上游网关 30s 就把连接断了，我们这边还在等完整响应。',
    '加上 15s 的兜底超时就能避开。',
    '要不要我帮你改一下，等你确认？',
  ].join(NL);
  for (const userPrompt of ['为什么会超时？', '为什么会超时', '超时是怎么回事？']) {
    const v = shouldNudge({ text, workTurn: true, userPrompt });
    assert.equal(v.nudge, false, `「${userPrompt}」只是提问，不该催：${JSON.stringify(v)}`);
  }
  // 但用户明确让动手时，同样的结尾仍然要催（不破坏长任务续跑）
  const v2 = shouldNudge({ text, workTurn: true, userPrompt: '帮我把超时改成 15s 并跑测试' });
  assert.equal(v2.nudge, true, `用户让动手时该催：${JSON.stringify(v2)}`);
});

test('★ 只是提议「你确认后我再派给某某」→ 不催；但「要不要继续改下一份」仍催', () => {
  const propose = [
    'a.js 查过了，问题在缓存没失效。',
    '要动它得删掉旧缓存目录，不可逆；等你确认后我再派给运维动手。',
  ].join(NL);
  const v = shouldNudge({ text: propose, workTurn: true, userPrompt: '看下 a.js 为什么没生效' });
  assert.equal(v.nudge, false, `只是提议，不该催：${JSON.stringify(v)}`);

  // ★ 反向保护：明确动手任务、只改了一半、结尾问「要不要继续改下一个」→ 仍要催
  const half = '第一份文件改好了。要不要我继续改下一个文件？';
  const v2 = shouldNudge({ text: half, workTurn: true, userPrompt: '帮我把 X 模块改掉并跑测试' });
  assert.equal(v2.nudge, true, `长任务续跑不能被这次修复弄坏：${JSON.stringify(v2)}`);
});

test('isPureQuestion：问句/概念解释为真，带动手指令为假', () => {
  for (const t of ['孤儿房间文件是什么？', '为什么会超时？', '这两个的区别是什么', '这玩意有啥用？', '超时怎么回事？']) {
    assert.equal(isPureQuestion(t), true, t);
  }
  for (const t of ['帮我把 X 改掉', '为什么会超时？帮我改一下', '把缓存清了再跑一遍', '']) {
    assert.equal(isPureQuestion(t), false, t);
  }
});

test('★ shouldNudge：退出条件（完成/等待/先问我/次数/催了仍只回文字）', () => {
  const ask = '要不要我继续？';
  assert.equal(shouldNudge({ text: ask, workTurn: true, completed: true }).nudge, false);
  assert.equal(shouldNudge({ text: ask, workTurn: true, waiting: true }).nudge, false);
  assert.equal(shouldNudge({ text: ask, workTurn: true, askFirst: true }).nudge, false);
  assert.equal(shouldNudge({ text: ask, workTurn: true, nudges: 2, max: 2 }).nudge, false);
  assert.equal(shouldNudge({ text: ask, workTurn: true, nudges: 1, max: 2, actedSinceNudge: false }).nudge, false);
  assert.equal(shouldNudge({ text: ask, workTurn: true, nudges: 1, max: 2, actedSinceNudge: true }).nudge, true);
});

test('★ shouldNudge：做完后的附加提议不催；没说做完的提议/问句要催', () => {
  assert.equal(shouldNudge({ text: '已全部完成。需要我再导出 Excel 吗？', workTurn: true }).nudge, false);
  assert.equal(shouldNudge({ text: '需要我把剩下的接口也改了吗？', workTurn: true }).nudge, true);
  assert.equal(shouldNudge({ text: '这里用 A 还是 B？', workTurn: true }).nudge, true);
});

test('shouldNudge：受管任务没申请完成就收手 → 催一次「做完就交付，没做完就继续」', () => {
  const v = shouldNudge({ text: '这一段做完了数据抓取。', managed: true });
  assert.equal(v.nudge, true);
  assert.equal(v.kind, 'managed_unfinished');
  assert.match(nudgePrompt(v.kind, { managed: true }), /apply_completion/);
});

test('★ shouldNudge：handedOff=true（本轮已 @ 同事或派工成功）→ 普通群聊与受管负责人均不误催', () => {
  const planTail = '@前端 请把登录页改成深色主题。接下来我会等他交回后统一验收。';
  assert.equal(shouldNudge({ text: planTail, workTurn: true, handedOff: false }).nudge, true);
  const v1 = shouldNudge({ text: planTail, workTurn: true, handedOff: true });
  assert.equal(v1.nudge, false);
  assert.equal(v1.kind, 'handed_off');
  const v2 = shouldNudge({ text: '@负责人 这里口径用 A 还是 B？', workTurn: true, handedOff: true });
  assert.equal(v2.nudge, false);
  assert.equal(v2.kind, 'handed_off');
  const v3 = shouldNudge({ text: '已派给前端处理。', managed: true, workTurn: true, handedOff: true });
  assert.equal(v3.nudge, false);
  assert.equal(v3.kind, 'handed_off');
});

test('先问我 / 先停：用户原话与插话都认', () => {
  assert.equal(wantsAskFirst('改之前先问我'), true);
  assert.equal(wantsAskFirst('先别动，等我确认'), true);
  assert.equal(wantsAskFirst(['随便插一句', '暂停一下']), true);
  assert.equal(wantsAskFirst('把这个文件改了'), false);
  assert.equal(wantsAskFirst('风格要和我现有代码一致'), false);
});

test('暂停：只认对着它说的指令句，业务描述不当成叫停', () => {
  // 正例：句首 / 逗号后 / 加语气词 都算
  assert.equal(wantsAskFirst('暂停'), true);
  assert.equal(wantsAskFirst('暂停一下'), true);
  assert.equal(wantsAskFirst('先暂停'), true);
  assert.equal(wantsAskFirst('麻烦暂停吧'), true);
  assert.equal(wantsAskFirst('好，暂停'), true);
  assert.equal(wantsAskFirst('暂停推进'), true);
  assert.equal(wantsAskFirst('暂停。等我确认完再说'), true);

  // 反例：业务内容里的「暂停」不能把续跑守卫关掉
  assert.equal(wantsAskFirst('基金暂停申购'), false, '业务名词前的暂停不是指令');
  assert.equal(wantsAskFirst('服务已暂停'), false, '陈述句不是指令');
  assert.equal(wantsAskFirst('这个功能暂停了，明天再看'), false);
  assert.equal(wantsAskFirst('页面上显示“已暂停”三个字'), false);
});

test('催促文案：允许在不可逆操作 / 缺账号密码时停下来说明', () => {
  const text = nudgePrompt('continue_permission');
  assert.match(text, /继续执行/);
  assert.match(text, /不可逆/);
  assert.match(text, /账号密码/);
  assert.match(nudgePrompt('offer'), /不要追加用户没要求的事/);
});

test('收尾通知：受管走 task_report；非受管教续段标记；关了续段就不教标记', () => {
  assert.match(wrapUpPrompt({ managed: true }), /task_report/);
  assert.ok(wrapUpPrompt({ managed: false }).includes(CONTINUE_MARKER));
  assert.ok(!wrapUpPrompt({ managed: false, canContinue: false }).includes(CONTINUE_MARKER));
  assert.match(wrapUpPrompt({ reason: 'steps' }), /步数/);
});

test('续段标记：取出并从正文里去掉；没有标记原样返回', () => {
  const out = extractContinuation(`做到第三步。\n${CONTINUE_MARKER}`);
  assert.equal(out.wanted, true);
  assert.equal(out.text, '做到第三步。');
  assert.deepEqual(extractContinuation('全部完成。'), { wanted: false, text: '全部完成。' });
  assert.match(continuationPrompt({ n: 2, max: 12 }), /续段 2\/12/);
});

test('★ Phase 2.8：真实的「未完计划」结尾必须命中 plan_only', () => {
  const cases = [
    '后续从页面登录最小路径继续，再做私有产品库的详情核对。',
    '接下来从接口字段对账、分页和详情页开始，随后补策略池的验证。',
    '下一步优先处理策略池加载，然后再进入需要单独授权的 AI 生成与写操作测试。',
  ];
  for (const text of cases) {
    assert.equal(classifyTurnEnding(text).kind, 'plan_only', text);
    assert.equal(shouldNudge({ text, workTurn: true, userPrompt: '把这件事做完' }).nudge, true, text);
  }
});

test('★ Phase 2.8：局部进度汇报算 partial_progress，软截止要续段', () => {
  const text = '我已从上一段断点继续，按普通用户的真实目标完成了“私募产品库”的只读路径。';
  assert.equal(looksLikePartialProgress(text), true);
  assert.equal(claimsOverallCompleted(text), false, '模块级完成不能当整体完成');
  const verdict = shouldNudge({ text, workTurn: true, userPrompt: '把这件事做完' });
  assert.equal(verdict.nudge, true);
  assert.equal(verdict.kind, 'partial_progress');
  assert.equal(shouldContinueAfterSlice({ text, sliceEnding: true }), true);
});

test('★ Phase 2.8：整体完成 vs 局部完成', () => {
  assert.equal(claimsOverallCompleted('构建完成。'), true);
  assert.equal(claimsOverallCompleted('已全部完成，结论如下。'), true);
  assert.equal(claimsOverallCompleted('所有无需授权的项均已完成'), true);
  assert.equal(claimsOverallCompleted('从上一段断点继续，完成了“私募产品库”的只读路径'), false);
  assert.equal(claimsOverallCompleted('本阶段先做完了甲模块，还剩乙模块待验证'), false);
});

test('★ Phase 2.8 review：整体完成的新表述（wrapUpPrompt 教的写法）', () => {
  assert.equal(claimsOverallCompleted('全部已完成，结论如下。'), true);
  assert.equal(claimsOverallCompleted('已完成全部验证。'), true);
  assert.equal(claimsOverallCompleted('测试已完成。'), true);
  assert.equal(shouldContinueAfterSlice({ text: '全部已完成，结论如下。', sliceEnding: true }), false);
});

test('★ Phase 2.8 review：英文 next 不再误报普通句子', () => {
  assert.equal(
    classifyTurnEnding('Deployed cleanly. Check the next release notes for details.').kind,
    'none',
  );
  assert.equal(classifyTurnEnding('Next steps: verify billing.').kind, 'plan_only');
});
test('★ Phase 2.8：shouldContinueAfterSlice 分支矩阵', () => {
  const partial = '本阶段先完成了甲模块，还剩乙模块待验证';
  assert.equal(shouldContinueAfterSlice({ text: partial }), false, '没到软截止不接管');
  assert.equal(shouldContinueAfterSlice({ text: partial, marked: true }), true, '主动标记照样续');
  assert.equal(shouldContinueAfterSlice({ text: partial, marked: true, waiting: true }), false);
  assert.equal(shouldContinueAfterSlice({ text: partial, marked: true, askFirst: true }), false);
  assert.equal(shouldContinueAfterSlice({ text: partial, sliceEnding: true, waiting: true }), false);
  assert.equal(shouldContinueAfterSlice({ text: partial, sliceEnding: true, handedOff: true }), false);
  assert.equal(shouldContinueAfterSlice({ text: partial, sliceEnding: true, userPrompt: '这是什么？' }), false);
  assert.equal(shouldContinueAfterSlice({ text: partial, sliceEnding: true }), true, '默认续段');
  assert.equal(shouldContinueAfterSlice({ text: '构建完成。', sliceEnding: true }), false);
  assert.equal(shouldContinueAfterSlice({ text: '需要你授权删除数据，不可逆', sliceEnding: true }), false);
  assert.equal(shouldContinueAfterSlice({ text: '等你确认后我再派给同事', sliceEnding: true }), false);
});
test('★ toolCalls=0 且没撞软截止：写了【未完待续】也不许自动续段（0 工具空转）', () => {
  // 真机现场：成员等未来日期时每段只写一句【未完待续】，一次工具都没调，
  // 15 段静默续跑把气泡全删了。它没撞时间也没撞步数 —— 那是空转，不是没干完。
  const partial = '还在等 12 月 1 日，暂时没有可推进的';
  assert.equal(
    shouldContinueAfterSlice({ text: partial, marked: true, sliceEnding: false, toolCalls: 0 }),
    false,
    '没撞软截止 + 0 工具 → 纯文字主动停下，不续',
  );
  assert.equal(
    shouldContinueAfterSlice({ text: partial, marked: true, sliceEnding: false, toolCalls: 1 }),
    true,
    '同样没撞软截止，但真的调过工具 → 仍按主动标记续',
  );
  // 撞了软截止（sliceEnding=true）时维持原判：0 工具也照样按软截止规则判
  assert.equal(
    shouldContinueAfterSlice({ text: partial, marked: true, sliceEnding: true, toolCalls: 0 }),
    true,
    '撞了时间/步数上限就还是"这一段到点"，要续',
  );
  assert.equal(
    shouldContinueAfterSlice({ text: '全部已完成，结论如下。', marked: true, sliceEnding: true, toolCalls: 0 }),
    true,
    '主动标记优先于"完成"判断（旧行为不变）',
  );
  // 不传 toolCalls（旧调用方/老单测）保持原行为
  assert.equal(shouldContinueAfterSlice({ text: partial, marked: true, sliceEnding: false }), true);
});

test('★ 模型复读的老续段尾巴一律剥掉（2.0.2 上下文残留）', () => {
  const timeTail = extractContinuation('前三步做完了。' + '\n_（这一段时间用完了，接着做下一段…）_');
  assert.equal(timeTail.wanted, true, '时间片尾巴要识别成续段收尾');
  assert.equal(timeTail.text, '前三步做完了。');
  const stepTail = extractContinuation('还在改。' + '\n(这一段步数用完了，接着做下一段…)');
  assert.equal(stepTail.wanted, true, '步数尾巴同样识别');
  assert.equal(stepTail.text, '还在改。');
  const plainTail = extractContinuation('（这一段时间用完了，接着做下一段…）');
  assert.equal(plainTail.wanted, true);
  assert.equal(plainTail.text, '');
  assert.deepEqual(extractContinuation('全部完成。'), { wanted: false, text: '全部完成。' });
});

test('★ 收尾通知不再教模型复读「用完了/接着做下一段」', () => {
  const text = wrapUpPrompt({ managed: false });
  assert.ok(!text.includes('时间用完了'), '不许再出现易复读的整句');
  assert.ok(!text.includes('接着做下一段'), '不许再出现易复读的整句');
  assert.match(text, /【未完待续】/);
});

test('自动续段的占位气泡：群聊一律静默，私聊只在没写出正文时静默', () => {
  assert.equal(shouldSilenceContinuationBubble({ groupTurn: true, continuing: true }), true);
  assert.equal(shouldSilenceContinuationBubble({ groupTurn: true, continuing: true, hasVisibleText: true }), true);
  assert.equal(shouldSilenceContinuationBubble({ continuing: true, hasVisibleText: false }), true);
  assert.equal(shouldSilenceContinuationBubble({ continuing: true, hasVisibleText: true }), false);
  assert.equal(shouldSilenceContinuationBubble({ continuing: false }), false);
  assert.equal(shouldSilenceContinuationBubble({ groupTurn: true, continuing: false }), false);
  assert.equal(shouldSilenceContinuationBubble(), false);
});

// ★ P0 回归：续段正文里 @ 了同事 = 派活，不能当半成品删掉。
//   以前只按 groupTurn 判，那段派活在群里既看不见、也不会被编排器读到 → 同事叫不醒。
test('★ 续段正文里 @ 了同事 → 无论如何都不静默（派活不能当半成品删掉）', () => {
  assert.equal(shouldSilenceContinuationBubble({
    groupTurn: true, continuing: true, hasVisibleText: true, mentionsPeer: true,
  }), false);
  assert.equal(shouldSilenceContinuationBubble({
    groupTurn: true, continuing: true, hasVisibleText: false, mentionsPeer: true,
  }), false);
  assert.equal(shouldSilenceContinuationBubble({ continuing: true, mentionsPeer: true }), false);
  // mentionsPeer 不能反过来把「没在续段」也变成静默
  assert.equal(shouldSilenceContinuationBubble({ groupTurn: true, continuing: false, mentionsPeer: true }), false);
});

test('收尾通知：等用户提供信息/拍板时直接停下，不许写续段标记', () => {
  const text = wrapUpPrompt({ managed: false });
  assert.match(text, /等用户提供/, '要明确说：卡在等用户时停下来');
  assert.match(text, /密钥/, '举例要贴近真实场景（粘贴密钥）');
  assert.match(text, /不要写这个标记/, '等用户时写标记会立刻白跑一段');
  assert.ok(!/这一段进展说明|已完成[:：]|卡在哪[:：]/.test(text), '不要逼模型套八股格式');
  assert.match(wrapUpPrompt({ managed: false, canContinue: false }), /你自己的话/);
});

test('★ shouldNudge：纯 [PASS] 不强催拼段（非受管一次不催，受管已催过也不再复读）', () => {
  assert.equal(
    shouldNudge({ text: '[PASS]', managed: false, workTurn: true }).nudge,
    false,
    '非受管静默 PASS 不能再被催出一段话',
  );
  assert.equal(
    shouldNudge({ text: '[PASS]（无新活）', managed: true, workTurn: true, nudges: 0 }).nudge,
    true,
    '受管首次错用 PASS 时提醒一次报 apply_completion',
  );
  assert.equal(
    shouldNudge({ text: '[PASS]', managed: true, workTurn: true, nudges: 1 }).nudge,
    false,
    '受管已催过一次仍回 PASS，必须停下防止同条气泡拼两遍',
  );
});

for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`回合收尾判定：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
