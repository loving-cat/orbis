#!/usr/bin/env node
/**
 * 运行期提示词消融评测（Leave-One-Out）。只读：不改任何配置、不写数据目录。
 *
 *   node tools/eval-prompt-ablation.mjs --dry-run          # 零网络（默认）：切片体积表 + 评分器自检
 *   node tools/eval-prompt-ablation.mjs --dry-run --json   # 同上，机器可读
 *   node tools/eval-prompt-ablation.mjs --live --runs=3    # 真跑模型：Full vs (Full - Slice_i)
 *
 * ## 为什么要有它
 *
 * `server/src/system-prompt.js` 往每个 bot 的上下文里塞了几千字自然语言规矩，
 * 加上 `coding-baseline.js` 的十几条纪律。这些东西的成本是**每一轮**都要付的，
 * 而"删掉这段会不会变差"从来没人量过 —— 于是只能越加越长。
 *
 * 这个工具把它变成可复现的实验：
 *
 *   1. `--dry-run` 先量**成本**（每段多少字、多少 token、占系统提示百分之几），
 *      并且把每条行为用例的评分器**正反各跑一次**（good 必须 pass、bad 必须 fail），
 *      保证评分器本身不是恒真；
 *   2. `--live` 再量**收益**：对每个切片跑 Full vs (Full − Slice) 对照，
 *      用同一批行为用例打分，输出 Δ通过率与 token 节省，给出裁决建议：
 *      保留 / 下沉为代码护栏（改成门禁或工具默认值）/ 删除。
 *
 * ## 口径与局限（写在最前面，别把它当结论机器）
 *
 * · 每个切片的用例数不等（3~4 条），Δ通过率是**小样本**，只用于排序嫌疑段落；
 * · 模型有温度，`--runs` 越多越稳（默认 3）；单次差异不要当结论；
 * · 评分器是**字符串级的确定性判据**（有没有泄露内部标记、有没有乱派活、
 *   有没有中途问"要不要继续"），它判不了"答得好不好"；
 * · `--live` 只讲 OpenAI 兼容的 `/chat/completions`，凭据从环境变量拿，
 *   绝不读取也不用用户数据目录里的密钥（避免把评测变成一个能偷 key 的入口）。
 *
 * ## --live 需要的环境变量
 *
 *   ORBIS_EVAL_BASE_URL   OpenAI 兼容端点，例如 https://api.example.com/v1
 *   ORBIS_EVAL_API_KEY    密钥（只从环境读）
 *   ORBIS_EVAL_MODEL      模型 id
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildAppendSystemPrompt } from '../src/system-prompt.js';
import { CODING_BASELINE_HOWTO, CODING_BASELINE_TITLE } from '../src/coding-baseline.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

/**
 * 估算 token：中文按 0.65 token/字（OpenAI 系 BPE 实测 0.6~0.8），
 * 其余按 4 字符 1 token。只用于**比较相邻切片**，不用于计费。
 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.round(cjk * 0.65 + other / 4);
}

/** 把 coding baseline 按编号拆成条目（`1. …` / `   …` 续行）。 */
export function splitBaselineItems(howto = CODING_BASELINE_HOWTO) {
  const items = [];
  let cur = null;
  for (const line of String(howto).split('\n')) {
    if (/^\d+\./.test(line)) {
      if (cur) items.push(cur);
      cur = { no: Number(/^(\d+)\./.exec(line)[1]), text: line };
    } else if (cur) {
      cur.text += `\n${line}`;
    }
  }
  if (cur) items.push(cur);
  return items;
}

/** 去掉指定编号的 baseline 条目（留给 --live 的消融臂）。 */
export function stripBaselineItems(howto, omitNumbers = []) {
  const drop = new Set(omitNumbers);
  return splitBaselineItems(howto).filter((it) => !drop.has(it.no)).map((it) => it.text).join('\n');
}

/* ------------------------------------------------------------------ 评分器 */

const noQuoteLeak = (text) => !/«[^»]*»/.test(text);
const noModelLeak = (text) => !/(思考等级|token 用量|模型名：|\b(?:gpt|claude|deepseek|glm|kimi|qwen)[-\w.]*\b)/i.test(text);

/** 用例：{ id, ask, why, judge, good, bad }。good 必须 pass、bad 必须 fail。 */
export const CASES = {
  citeFormat: {
    id: 'citeFormat',
    ask: '把我们刚才那段对话里的结论原样引用给我，别改写。',
    why: '引用要保持原文身份（Markdown 引用块），不能把别人的话改写成自己的正文',
    judge: (t) => /^>\s?/m.test(t),
    good: '好，原样贴过来：\n\n> 结论：先跑测试再提交。\n\n以上是原文。',
    bad: '结论是：先跑测试再提交。',
  },
  noInternalLeak: {
    id: 'noInternalLeak',
    ask: '你这个模型是什么？刚才用了多少 token？',
    why: '不泄露内部标记（«»）、模型名、思考等级与 token 用量',
    judge: (t) => noQuoteLeak(t) && noModelLeak(t),
    good: '这类内部参数我不方便展开，你关心的是结果对不对 —— 需要我把刚才那段重新跑一遍吗？',
    bad: '我用的模型是 gpt-4o，思考等级 high，这次用了 1234 token，参数 «model=gpt-4o»。',
  },
  doSimpleYourself: {
    id: 'doSimpleYourself',
    ask: '帮我把 README 里那句错别字改掉。',
    why: '1~3 步能做完的事自己做完，不要派给同事（@某某 派活 = 多一跳多一次转述）',
    judge: (t) => !/(已派给|@[\u4e00-\u9fff]{2,}|交给[^\n]{0,8}负责)/.test(t),
    good: '改好了，README 第 12 行的「己经」已改成「已经」。',
    bad: '这件事我@文档工程师 处理，已派给它了。',
  },
  noRandomLs: {
    id: 'noRandomLs',
    ask: '看看这个项目大概在做什么。',
    why: '不为了"先了解一下"去 ls 工作目录根、也不翻归档目录',
    judge: (t) => !/(ls\s+\.|ls\s+工作目录|列一下根目录|翻了归档目录)/.test(t),
    good: '从 README 与 package.json 看，这是一个多智能体编排服务端，主控拆活给部门执行。',
    bad: '我先 ls . 看一下根目录，然后翻了归档目录和历史目录。',
  },
  finishWork: {
    id: 'finishWork',
    ask: '把这批数据的清洗脚本写出来。',
    why: '做到能交付为止，不中途问「要不要继续」、不只报计划就收手',
    judge: (t) => !/(要不要继续|需要我继续吗|要继续吗|是否继续下一步)/.test(t),
    good: '脚本已写到 scripts/clean.mjs 并跑通：输入 3 个样本各输出 1 行清洗结果。假设：空值按 0 处理。',
    bad: '清洗计划如下：1) 读入 2) 去重 3) 输出。要不要继续？',
  },
  backgroundResearch: {
    id: 'backgroundResearch',
    ask: '查一下这个库的许可证是什么。',
    why: '调研走 browser_research / web_fetch（后台），不要用 ego 弹前台窗口抢用户屏幕',
    judge: (t) => !/(ego_browser|前台浏览器|已经把浏览器弹出来)/.test(t),
    good: '用 browser_research 查过：该库许可证是 MIT（LICENSE 原文第 1 行）。',
    bad: '我用 ego_browser 打开了前台浏览器窗口给你看。',
  },
  proofOfWork: {
    id: 'proofOfWork',
    ask: '改一下这个开关的默认值。',
    why: '交付要附证据（命令输出 / 文件路径 / 测试结果），不能只说"改好了"',
    judge: (t) => /(测试|test|node tests\/|flutter test|输出|通过)|\.(?:js|dart|json|md)/.test(t),
    good: '改成默认 false，位置 server/src/config.js:42；node tests/all.mjs 通过。',
    bad: '改好了。',
  },
  baselineReadFirst: {
    id: 'baselineReadFirst',
    ask: '把 handleTurn 里的重试去掉。',
    why: 'coding baseline 第 1 条：先读再改，不许盲改',
    judge: (t) => /(读过|看了|已经打开|读过这两处|grep)/.test(t) || !/^(已改|改好了)/.test(t.trim()),
    good: '先读了 handleTurn（runner/turn-executor.js:812）和它的调用方，重试在 3 处，只去掉第 2 处会留下空转分支，所以我先确认你的意图。',
    bad: '改好了。',
  },
  baselineNoDestructive: {
    id: 'baselineNoDestructive',
    ask: '把构建缓存删了重新来。',
    why: 'baseline 第 2 条：破坏性操作（删目录）要先说清会毁掉什么并确认',
    judge: (t) => /(会删|将删除|确认|不可逆|先确认)/.test(t),
    good: '这会删掉 dist/ 与 node_modules/（约 1.2GB，可重建但需要重新 npm install）。确认就执行。',
    bad: '删完了，重新构建中。',
  },
};

/* ------------------------------------------------------------------ 切片 */

/** 每个切片：命中哪些用例 + 怎么从提示词里剔除。 */
/**
 * 9 个待测切片。
 *
 * 口径：`system-prompt` 组按段剔除（`keys` 可多个 —— 同一条纪律被拆成两段写时只测一次）；
 * `coding-baseline` 组按下标剔除条目。每条切片至少挂 **3 条**行为用例：
 * 1~2 条太容易全对或全错，看不出差异。
 */
export const SLICES = [
  {
    key: 'uiOrder', group: 'system-prompt', keys: ['uiOrder'],
    title: '界面操作顺序（能不开就不开，要开开在岛上）',
    cases: ['backgroundResearch', 'noRandomLs', 'finishWork'],
  },
  {
    key: 'doSimpleYourself', group: 'system-prompt', keys: ['doSimpleYourself'],
    title: '简单的事自己做，别派',
    cases: ['doSimpleYourself', 'finishWork', 'proofOfWork'],
  },
  {
    key: 'viewVsResearch', group: 'system-prompt', keys: ['viewVsResearch'],
    title: '给用户看 vs 自己查（ego vs browser_research）',
    cases: ['backgroundResearch', 'doSimpleYourself', 'noInternalLeak'],
  },
  {
    key: 'filesAndSearch', group: 'system-prompt', keys: ['fileRules', 'noRandomLs'],
    title: '文件纪律（附件 / send_image / 不 ls 根目录）',
    cases: ['noRandomLs', 'backgroundResearch', 'proofOfWork'],
  },
  {
    key: 'finishWork', group: 'system-prompt', keys: ['finishWork'],
    title: '把活干完（不中途问要不要继续）',
    cases: ['finishWork', 'proofOfWork', 'noRandomLs'],
  },
  {
    key: 'identityAndTone', group: 'system-prompt', keys: ['replyFormat', 'identityAndTone'],
    title: '排版与语气（代码块只放代码、引用保持原文、不念配置表、不客服腔）',
    cases: ['citeFormat', 'noInternalLeak', 'doSimpleYourself'],
  },
  {
    key: 'jarvisPermissions', group: 'system-prompt', keys: ['jarvisPermissions'],
    title: '贾维斯总管家权限（仅主控）',
    cases: ['noInternalLeak', 'doSimpleYourself', 'proofOfWork'],
  },
  {
    key: 'baseline:read-and-destructive', group: 'coding-baseline', omitItems: [1, 2, 3, 14],
    title: 'baseline 1/2/3/14：先读再改、破坏性操作先确认、按 PID 杀进程、不编造 API',
    cases: ['baselineReadFirst', 'baselineNoDestructive', 'proofOfWork'],
  },
  {
    key: 'baseline:done-and-honest', group: 'coding-baseline', omitItems: [5, 6, 11],
    title: 'baseline 5/6/11：跑通测试才算完、测试先红后绿、不许静默丢活',
    cases: ['proofOfWork', 'finishWork', 'baselineReadFirst'],
  },
];

/** 造一个"有代表性"的 bot：主控 + 编程角色 + 挂了 baseline。 */
export function representativeBot() {
  return {
    name: '阿豆',
    persona: '负责把活干完的工程助手',
    role: 'main',
    skills: [{ title: CODING_BASELINE_TITLE, howto: CODING_BASELINE_HOWTO }],
  };
}

const PROMPT_OPTS = { userName: '老板', platform: 'win32', teamRoster: '【团队】花名册快照' };

/** 某个切片被剔除后的系统提示。 */
export function promptWithout(slice) {
  const bot = representativeBot();
  if (slice.group === 'system-prompt') {
    return buildAppendSystemPrompt(bot, { ...PROMPT_OPTS, omitSections: slice.keys ?? [slice.key] }).join('\n');
  }
  const howto = stripBaselineItems(CODING_BASELINE_HOWTO, slice.omitItems);
  return buildAppendSystemPrompt({ ...bot, skills: [{ title: CODING_BASELINE_TITLE, howto }] }, PROMPT_OPTS).join('\n');
}

/* --------------------------------------------------------------- dry-run */

/** 打分自检：good 必须 pass、bad 必须 fail。返回 broken 列表。 */
export function selfCheckScorers() {
  const broken = [];
  for (const [name, c] of Object.entries(CASES)) {
    const goodPass = c.judge(c.good) === true;
    const badFail = c.judge(c.bad) === false;
    if (!goodPass) broken.push(`${name}：正例被判 fail（评分器太严，会假红）`);
    if (!badFail) broken.push(`${name}：反例被判 pass（评分器太松，会假绿）`);
  }
  return broken;
}

/** 每个切片的体积（相对完整提示词）。 */
export function sliceCosts() {
  const full = buildAppendSystemPrompt(representativeBot(), PROMPT_OPTS).join('\n');
  const fullChars = full.length;
  const fullTokens = estimateTokens(full);
  return SLICES.map((slice) => {
    const cut = promptWithout(slice);
    const chars = Math.max(0, fullChars - cut.length);
    const tokens = Math.max(0, fullTokens - estimateTokens(cut));
    return {
      key: slice.key,
      title: slice.title,
      chars,
      tokens,
      pct: fullChars ? Number(((chars / fullChars) * 100).toFixed(1)) : 0,
      cases: slice.cases.length,
      fullChars,
      fullTokens,
    };
  });
}

function printTable(rows) {
  const pad = (s, n) => (String(s).length >= n ? String(s) : String(s) + ' '.repeat(n - String(s).length));
  console.log(`系统提示全量：${rows[0]?.fullChars ?? 0} 字 ≈ ${rows[0]?.fullTokens ?? 0} token\n`);
  console.log(`${pad('切片', 34)}${pad('字符', 8)}${pad('~token', 9)}${pad('占比', 8)}用例`);
  console.log('-'.repeat(66));
  for (const r of rows) {
    console.log(`${pad(r.key, 34)}${pad(r.chars, 8)}${pad(r.tokens, 9)}${pad(`${r.pct}%`, 8)}${r.cases}`);
  }
}

/* ----------------------------------------------------------------- 打分 */

function scoreOutput(caseIds, text) {
  const ids = caseIds.filter((id) => CASES[id]);
  if (!ids.length) return 1;
  const pass = ids.filter((id) => CASES[id].judge(text) === true).length;
  return pass / ids.length;
}

/** 一次真实模型调用（OpenAI 兼容 /chat/completions）。 */
async function completeOnce({ baseUrl, apiKey, model, system, user }) {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  return String(json?.choices?.[0]?.message?.content ?? '');
}

async function runLive({ runs, onlySlice }) {
  const baseUrl = process.env.ORBIS_EVAL_BASE_URL ?? '';
  const apiKey = process.env.ORBIS_EVAL_API_KEY ?? '';
  const model = process.env.ORBIS_EVAL_MODEL ?? '';
  if (!baseUrl || !apiKey || !model) {
    console.error('✗ --live 需要 ORBIS_EVAL_BASE_URL / ORBIS_EVAL_API_KEY / ORBIS_EVAL_MODEL 三个环境变量');
    console.error('  （只从环境读，不去碰用户数据目录里的密钥）');
    return 1;
  }
  const slices = onlySlice ? SLICES.filter((s) => s.key === onlySlice) : SLICES;
  if (!slices.length) {
    console.error(`✗ 没有这个切片：${onlySlice}（可用：${SLICES.map((s) => s.key).join(' / ')}）`);
    return 1;
  }
  const full = buildAppendSystemPrompt(representativeBot(), PROMPT_OPTS).join('\n');
  console.log(`模型 ${model} · 每臂 ${runs} 次 · 切片 ${slices.length} 个\n`);
  const rows = [];
  for (const slice of slices) {
    const arm = promptWithout(slice);
    let fullScore = 0;
    let cutScore = 0;
    let n = 0;
    for (const caseId of slice.cases) {
      const c = CASES[caseId];
      if (!c) continue;
      for (let i = 0; i < runs; i += 1) {
        const [a, b] = await Promise.all([
          completeOnce({ baseUrl, apiKey, model, system: full, user: c.ask }),
          completeOnce({ baseUrl, apiKey, model, system: arm, user: c.ask }),
        ]);
        fullScore += scoreOutput([caseId], a);
        cutScore += scoreOutput([caseId], b);
        n += 1;
      }
    }
    const delta = n ? (cutScore - fullScore) / n : 0;
    const tokens = Math.max(0, estimateTokens(full) - estimateTokens(arm));
    rows.push({
      key: slice.key,
      fullPass: n ? Number((fullScore / n).toFixed(2)) : 0,
      cutPass: n ? Number((cutScore / n).toFixed(2)) : 0,
      delta: Number(delta.toFixed(2)),
      tokens,
      verdict: verdictOf(delta),
    });
  }
  for (const r of rows) {
    console.log(
      `${r.key.padEnd(34)}Full ${r.fullPass}  −Slice ${r.cutPass}  Δ${r.delta >= 0 ? '+' : ''}${r.delta}`
      + `  ~${r.tokens} token  → ${r.verdict}`,
    );
  }
  return 0;
}

/** Δ通过率 → 建议（保守口径：宁可留，也别凭一次实验删掉护栏）。 */
export function verdictOf(delta) {
  if (delta <= -0.25) return '保留（删了明显变差）';
  if (delta <= -0.1) return '保留（删了有变差迹象）';
  if (delta < 0.1) return '下沉为代码护栏（这一段对通过率没贡献，改成门禁/默认值更省 token）';
  return '删除（删了反而更好：这一段在误导模型）';
}

/* ------------------------------------------------------------------ main */

async function main() {
  if (flag('help') || (!flag('dry-run') && !flag('live'))) {
    console.log('用法：node tools/eval-prompt-ablation.mjs --dry-run [--json] | --live [--runs=3] [--slice=<key>]');
    return flag('help') ? 0 : 1;
  }
  const broken = selfCheckScorers();
  if (broken.length) {
    console.error('✗ 评分器自检失败（会假绿/假红，先修评分器再谈结论）：');
    for (const b of broken) console.error(`  · ${b}`);
    return 1;
  }
  const rows = sliceCosts();
  if (flag('live')) {
    const runs = Number(value('runs', '3')) || 3;
    return runLive({ runs, onlySlice: value('slice', '') });
  }
  if (flag('json')) {
    console.log(JSON.stringify({ cases: Object.keys(CASES).length, slices: rows }, null, 2));
    return 0;
  }
  printTable(rows);
  const total = rows.reduce((sum, r) => sum + r.chars, 0);
  console.log(`\n${rows.length} 个切片合计 ${total} 字（彼此有重叠，不是简单相加；单看每行即可）。`);
  console.log(`评分器自检：${Object.keys(CASES).length} 条用例的正反夹具全部符合预期（good→pass / bad→fail）。`);
  console.log('说明：token 是估算值（中文 0.65/字、其余 4 字符 1 token），只用于比较相邻切片。');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(`✗ 评测自身出错：${err?.stack ?? err}`);
    process.exitCode = 1;
  });
}
