#!/usr/bin/env node
/**
 * 编码风格与模块边界自检（CI 用）。
 *
 *   node scripts/check-style.mjs
 *
 * ## 为什么需要它
 *
 * 对应 `docs/spec-convergence-v1.md` §1：
 *   1. 纯逻辑模块必须独立成无副作用叶子文件：头部写清“为什么”，不引 store/config/IO，不偷读系统时钟；
 *   2. 核心纯逻辑模块必须有对应回归测试文件兜底（拒绝形式主义空壳单测）；
 *   3. `pi-runner.js` 外观层体积受控，`runner/*.js` 保持单向 DAG 与体积预算，防止逻辑重新糊成大泥球。
 *   4. `server/tests/*.mjs` 里同步 runner 不许挂 async 用例（假绿守卫，见文件末尾）。
 *   5. 文件体积棘轮：新文件 <= 500 行，历史大文件只降不升（名单在
 *      `scripts/file-size-ratchet.json`，判定逻辑在 `scripts/file-size-ratchet.mjs`）；
 *   6. 风格守卫（判定逻辑在 `scripts/style-guards.mjs`）：Flutter `Icons.*` 棘轮
 *      （PITFALLS #7）与「循环体内动态构造正则」。
 *
 * 6 里那两条原本写在 DEV-RULES §2（review 时人看），现在都有脚本把关。
 *
 *   node scripts/check-style.mjs --ratchet-base=HEAD~1  # 比较指定提交的真实行数，默认 HEAD
 *   node scripts/check-style.mjs --strict-ratchet   # 把「可移出名单」的提示升级为失败
 *   node scripts/check-style.mjs --tighten-ratchet  # 只收紧名单并写回（保持 CRLF）
 */
import fs from 'node:fs';
import path from 'node:path';

import { checkFileSizes, tightenRatchet } from './file-size-ratchet.mjs';
import { checkStyleGuards } from './style-guards.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const RATCHET_FILE = path.join(ROOT, 'scripts', 'file-size-ratchet.json');
const ARGS = new Set(process.argv.slice(2));
const SERVER_SRC = path.join(ROOT, 'server', 'src');
const SERVER_TESTS = path.join(ROOT, 'server', 'tests');

const PURE_MODULES = [
  // 表态：表情规范化 / 情绪分类 / 增删判定 / 上下文格式化，全纯函数
  'reactions.js',
  // 未读数单一真源：判定什么算未读、怎么数，无 IO 无时钟
  'unread.js',
  'room-activity.js',
  // 群聊模式（Scheme B）：模式规范化 / 自然群呼判定 / 首波派发 / 收尾必要性
  'group-mode.js',
  // 群产物去重：逻辑键 / 房间产物索引 / 附加-跳过-覆盖判定
  'artifact-dedup.js',
  'grants.js',
  'capabilities.js',
  'policy-version.js',
  'role-tools.js',
  'action-catalog.js',
  'chief-summary.js',
  'duplex-router.js',
  'stop-intent.js',
  'work-intent.js',
  'group-round.js',
  'overrides.js',
  'desktop-lease.js',
  'desktop-takeover.js',
  'retry-policy.js',
  'circuit-breaker.js',
  'memory-policy.js',
  'memory-digest.js',
  'model-thinking.js',
  'brand.js',
  'chat-redact.js',
  'privacy-text.js',
  'update-check.js',
  'opening-reply.js',
  // 私聊开场那一轮：用户没开口之前只放行弹卡片（状态挂在会话条目上，零 IO）
  'opening-turn.js',
  'pass-marker.js',
  'task-title.js',
  'tasks/legacy-task-migration.js',
  'tasks/task-budget.js',
  'tasks/task-reduce.js',
  'tasks/task-file-claims.js',
  'tasks/task-next-action.js',
  'tasks/task-critic-verdict.js',
  // 评审回复的读取：写法放宽、矛盾仍拒绝，追问话术（会话由 task-critic-runner 管）
  'tasks/task-critic-reply.js',
  // 完成申请只从本任务的候选列表选择，文件读取留在宿主。
  'tasks/claim-match.js',
  'tasks/task-result.js',
  'services/task-input.js',
  // 从其他空间复制 Bot：收哪些内容、怎么认出同一次提交
  'services/bot-copy.js',
  'text-tokens.js',
  'extensions/manifest.js',
  'extensions/action-contract.js',
  'tool-approval-summary.js',
  'tasks/task-transport.js',
  'runner/session-keys.js',
  'mcp-limits.js',
  // SIM-Lite（2.0）：打分 / 淘汰 / 关系边都是纯函数，蒸馏输出解析同理 ——
  // 加进名单才算真的“零 IO”，否则路线图 §5.8 I1 只是口号。
  'lessons.js',
  'lesson-reflect-prompt.js',
  // RSI 确定性信号闸门、TaskRun 客观记账与陈旧候选过期判定
  'lesson-signals.js',
  // 运行数据保留策略：只回答“哪些能删”，不读盘也不删东西
  'storage-retention.js',
  // 审计检索：过滤/排序/分页/汇总是纯算法，记录由 grant-gate 写
  'audit-query.js',
  // 部门模板预览：只算“会开成什么样”，不建 bot 也不碰 store
  'department-preview.js',
  // 用户数据目录规则：只做平台路径计算，不建目录（migrate 命令与 config 共用）
  'user-dirs.js',
  // 受控 DAG 判定：依赖规范化 / 环检测 / 四种依赖状态 / 上游上下文压缩
  'tasks/task-dag.js',
  // 根任务共享黑板：有界裁剪 / 幂等去重 / 字数硬控 / 交付产物条目
  'tasks/task-blackboard.js',
  // 独立评审（Critic）纯判定：档位 / 目标指纹 / fail-closed 解析 / 选模策略
  'tasks/task-critic.js',
  // 成员分身池：配额 / 并发上限 / 泳道键 / 主槽-分身槽决策
  'tasks/task-worker-pool.js',
  // 任务难度模型分档：档位解析 / 难度推断 / 档位选模（六条硬边界）
  'tasks/task-model-tier.js',
  // Worktree 隔离纯策略：档位 / 落点与分支名 / 场景判定 / 文件互斥放宽
  'tasks/task-worktree-policy.js',
  // 集群全景投影：时间线 / Token 与费用聚合 / C1–C4 徽章 / 黑板摘要
  'tasks/task-waterfall.js',
  // 单轮回复草稿状态机：过程念白 / 最终正文拆分、群聊 bufferUntilDone、交付类工具保留正文
  'runner/turn-draft.js',
  // WS 投递策略：presence 归一 + 「这一帧该不该发给这个客户端」的纯判定（无 socket、无 IO）
  'ws-presence.js',
  // 打开房间的消息瘦身：只做减法（清 steps 留 stepCount），不改正文/附件/时间戳
  'message-payload.js',
  // 上游原始 DSML 工具调用泄露：识别 / 剥离 / 流式遮罩 / 解析成标准调用（纯字符串处理）
  'raw-tool-call.js',
  // 上下文构成报告：只吃解析好的会话 entry、只吐聚合数（perf-report 负责读盘）
  'context-report.js',
  // 上下文卫生：收起旧工具输出 / 注入数据去重 / 已结束回合思考裁剪（纯逻辑 + 具名扩展）
  'context-hygiene.js',
];

const TEST_OVERRIDES = new Map([
  ['tasks/legacy-task-migration.js', 'tasks/legacy-task-migration.mjs'],
  ['group-round.js', 'closing-turn.mjs'],
  ['services/task-input.js', 'task-service.mjs'],
  ['brand.js', 'sdk-runtime.mjs'],
  ['chat-redact.js', 'jarvis-mode.mjs'],
  // 复盘提示词/解析的回归测试在 lesson-reflect.mjs（同一个文件覆盖 build + parse）
  ['lesson-reflect-prompt.js', 'lesson-reflect.mjs'],
  // DAG 与黑板两份纯逻辑共用同一个回归文件：它们在同一条链路上（依赖→交付→黑板），
  // 拆成两个文件反而要重建两次同一套账本夹具。
  ['tasks/task-dag.js', 'long-task-dag-blackboard.mjs'],
  ['tasks/task-blackboard.js', 'long-task-dag-blackboard.mjs'],
  // 评审回路的纯逻辑与端到端回路在同一个文件里（同一套账本夹具）
  ['tasks/task-critic.js', 'long-task-critic.mjs'],
  ['text-tokens.js', 'extension-runtime.mjs'],
  ['extensions/manifest.js', 'extensions/manifest.mjs'],
  ['tool-approval-summary.js', 'approvals.mjs'],
  // 分身与分档也在同一个回归文件（同一条调度/执行链）
  ['tasks/task-worker-pool.js', 'long-task-clone-tier.mjs'],
  ['tasks/task-model-tier.js', 'long-task-clone-tier.mjs'],
  // worktree 纯策略与真实 git 场景在同一个回归文件
  ['tasks/task-worktree-policy.js', 'long-task-worktree.mjs'],
  // 全景投影与候选经验通知在同一个回归文件
  ['tasks/task-waterfall.js', 'long-task-waterfall-lessons.mjs'],
  // 草稿状态机与「过程念白 / 想好了再说 / 交付保留正文」的端到端在同一个回归文件
  ['runner/turn-draft.js', 'long-task-turn.mjs'],
  ['runner/session-keys.js', 'long-task-clone-tier.mjs'],
  ['mcp-limits.js', 'mcp.mjs'],
]);

const FORBIDDEN_IMPORT =
  /(?:from\s+|import\s*\(\s*|import\s+)['"](?:(?:\.\.?\/)*(?:store|config)\.js|(?:node:)?(?:fs(?:\/promises)?|child_process|https?|net))['"]/g;

function stripCommentsPreserveStrings(source) {
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match, literal) => (literal ?? ''),
  );
}

const problems = [];
const testIndex = path.join(SERVER_TESTS, 'all.mjs');
const registeredTests = new Set();
if (fs.existsSync(testIndex)) {
  const index = stripCommentsPreserveStrings(fs.readFileSync(testIndex, 'utf8'));
  for (const match of index.matchAll(/^\s*['"]([\w/-]+)['"]\s*,/gm)) {
    registeredTests.add(`${match[1]}.mjs`);
  }
}

for (const file of PURE_MODULES) {
  const full = path.join(SERVER_SRC, file);
  if (!fs.existsSync(full)) {
    problems.push(`缺少纯逻辑模块：server/src/${file}`);
    continue;
  }

  const raw = fs.readFileSync(full, 'utf8');
  if (!raw.trimStart().startsWith('/**')) {
    problems.push(`server/src/${file} 必须以 /** 文件头注释说明设计原因与边界`);
  }

  const code = stripCommentsPreserveStrings(raw);
  for (const m of code.matchAll(FORBIDDEN_IMPORT)) {
    problems.push(`纯逻辑模块 server/src/${file} 禁止引入 IO/状态依赖（${m[0].trim()}）`);
  }

  for (const m of code.matchAll(/Date\.now\(\)/g)) {
    const before = code.slice(Math.max(0, m.index - 24), m.index);
    if (!/\bnow\s*=\s*$/.test(before)) {
      problems.push(`纯逻辑模块 server/src/${file} 禁止直接调用 Date.now()，须通过 now = Date.now() 注入时钟`);
    }
  }

  const testName = TEST_OVERRIDES.get(file) ?? `${path.basename(file, '.js')}.mjs`;
  if (!fs.existsSync(path.join(SERVER_TESTS, testName))) {
    problems.push(`纯逻辑模块 server/src/${file} 缺少对应回归测试 server/tests/${testName}`);
  } else if (!registeredTests.has(testName)) {
    problems.push(`纯逻辑模块 server/src/${file} 的 ${testName} 未在 server/tests/all.mjs 注册`);
  }
}

const runnerFacadePath = path.join(SERVER_SRC, 'pi-runner.js');
if (!fs.existsSync(runnerFacadePath)) {
  problems.push('缺少 server/src/pi-runner.js');
} else {
  const lines = fs.readFileSync(runnerFacadePath, 'utf8').split(/\r?\n/).length;
  if (lines > 850) {
    problems.push(`server/src/pi-runner.js 超出外观层行数预算（${lines} > 850）`);
  }
}

const runnerDir = path.join(SERVER_SRC, 'runner');
let runnerSubCount = 0;
if (!fs.existsSync(runnerDir)) {
  problems.push('缺少 server/src/runner 目录');
} else {
  for (const file of fs.readdirSync(runnerDir).filter((f) => f.endsWith('.js')).sort()) {
    runnerSubCount++;
    const raw = fs.readFileSync(path.join(runnerDir, file), 'utf8');
    if (!raw.trimStart().startsWith('/**')) {
      problems.push(`server/src/runner/${file} 缺少 /** 模块头说明`);
    }
    const lines = raw.split(/\r?\n/).length;
    if (lines > 1350) {
      problems.push(`server/src/runner/${file} 超出行数预算（${lines} > 1350）`);
    }
    const imports = [...stripCommentsPreserveStrings(raw).matchAll(/^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]/gm)]
      .map((m) => m[1]);
    if (imports.some((spec) => spec.includes('pi-runner'))) {
      problems.push(`server/src/runner/${file} 违反单向依赖 DAG：禁止反向导入 pi-runner.js`);
    }
  }
}

// ---------------------------------------------------------------- 假绿用例
//
// ★ 背景（P1-5）：`function test(name, fn) { try { fn(); … } }` 这种**同步** runner
//   遇到 `test('…', async () => { … })` 时拿到的是 promise，然后把它丢掉了。
//   断言失败变成一个未处理的 rejection，测试照样打印 ✓ —— 审计在 7 个文件里
//   抓到 11 条这种假绿（grant-request 里甚至藏着一个 404 当 403 的旧路由）。
//
// 规则：同步 runner 的文件里**不许**出现 async 用例。异步用例必须用
// 「串行队列 + 真 await」的 runner（body 里有 `await fn(`、`tests = tests.then(`
// 或 `checks.push(` 这类收集），否则一有 async 用例就是假绿。
function fakeGreenCases() {
  const problems = [];
  let files = [];
  try {
    files = fs.readdirSync(SERVER_TESTS).filter((f) => f.endsWith('.mjs'));
  } catch {
    return problems;
  }
  for (const file of files) {
    const raw = fs.readFileSync(path.join(SERVER_TESTS, file), 'utf8');
    const def = /function\s+test\s*\(\s*name\s*,\s*fn\s*\)\s*\{/.exec(raw)
      ?? /const\s+test\s*=\s*(?:async\s*)?\(\s*name\s*,\s*fn\s*\)\s*=>\s*\{/.exec(raw);
    if (!def) continue;
    const open = raw.indexOf('{', def.index);
    let depth = 0;
    let end = raw.length;
    for (let i = open; i < raw.length; i += 1) {
      if (raw[i] === '{') depth += 1;
      else if (raw[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    const body = raw.slice(open, end);
    const awaited = /await\s+fn\s*\(/.test(body) || /then\s*\(/.test(body);
    const queued = /\.push\s*\(/.test(body); // fn 存进队列，文件末尾统一 await
    // 队列 / Promise 链型（`tests = tests.then(...)`）都在内部串行 await：
    // 调用方写 `test(...)` 就够了，不需要 `await`。
    const chained = /\.then\s*\(/.test(body);
    if (queued || chained) continue;

    const asyncRunner = /async\s+function\s+test\s*\(/.test(raw)
      || /const\s+test\s*=\s*async\b/.test(raw);
    if (awaited || asyncRunner) {
      // ★ 异步 runner：每次 `test(...)` 调用都必须带 `await`。
      //   漏一个就是那条用例"发出去了但没人等"—— 失败只会变成未处理的拒绝。
      for (const m of raw.matchAll(/^[ \t]*(?:await[ \t]+)?test\s*\(/gm)) {
        if (/await\s+test\s*\(/.test(m[0])) continue;
        const line = raw.slice(0, m.index).split('\n').length;
        problems.push(`${file}:${line} 的 test(...) 没有 await（异步 runner 下这条会被漏跑）`);
      }
      continue;
    }

    // 同步 runner：任何 async 用例都是假绿
    for (const m of raw.matchAll(/\btest\s*\(\s*(?:[\r\n]\s*)?['"`]/g)) {
      const head = raw.slice(m.index, m.index + 240).split(/\r?\n/).slice(0, 4).join('\n');
      if (!/async\s*(?:\(|function)/.test(head)) continue;
      const line = raw.slice(0, m.index).split('\n').length;
      problems.push(`${file}:${line} 的 async 用例不会被 await（同步 test() 会丢掉 promise → 假绿）`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- 体积棘轮
//
// 口径与取舍写在 `scripts/file-size-ratchet.mjs` 的文件头：
// 新文件 <= 500 行；名单里的历史大文件只降不升；降到 450 行以下才移出。
// 这里只负责读名单、按需收紧、把结果拼进 problems。
function readRatchet() {
  try {
    return JSON.parse(fs.readFileSync(RATCHET_FILE, 'utf8'));
  } catch (err) {
    problems.push(`读不到 scripts/file-size-ratchet.json：${err?.message || err}`);
    // ★ 返回 null 而不是空对象：空对象在 --tighten-ratchet 下会被当成“全都是幽灵条目”，
    //   然后**用空名单覆盖掉原文件** —— 一个少写的逗号就能把 70 多条历史记录清零。
    return null;
  }
}

/** 写回名单：保持字典序由 tightenRatchet 保证，换行符固定 CRLF。 */
function saveRatchet(next) {
  const text = `${JSON.stringify(next, null, 2).replace(/\n/g, '\r\n')}\r\n`;
  let current = null;
  try {
    current = fs.readFileSync(RATCHET_FILE, 'utf8');
  } catch { /* 没有就写新的 */ }
  if (current === text) return false;
  fs.writeFileSync(RATCHET_FILE, text, 'utf8');
  return true;
}

let ratchet = readRatchet();
let ratchetEntryCount = 0;
let sizeCheck = { problems: [], hints: [] };

if (ratchet === null) {
  // ★ 名单坏了：不收紧、不写回（绝不用空对象覆盖掉那份名单 —— 上面 readRatchet
  //   已经把红打出来了），也跳过体积检查：否则 70 多个历史大文件会被当成
  //   “新文件超限”，输出一堆假问题，把真正的原因（JSON 坏了）埋在下面。
} else {
  if (ARGS.has('--tighten-ratchet')) {
    const before = ratchet.entries ?? {};
    const next = tightenRatchet({ root: ROOT, ratchet });
    const after = next.entries ?? {};
    const lowered = [];
    const dropped = [];
    for (const [rel, oldLimit] of Object.entries(before)) {
      if (!Object.prototype.hasOwnProperty.call(after, rel)) dropped.push(rel);
      else if (after[rel] !== oldLimit) lowered.push(`${rel}: ${oldLimit} → ${after[rel]}`);
    }
    if (saveRatchet(next)) {
      console.log(`ℹ 体积棘轮已收紧：下调 ${lowered.length} 条 / 移出 ${dropped.length} 条`);
      for (const line of lowered) console.log(`  · ${line}`);
      for (const rel of dropped) console.log(`  · ${rel}：移出（已删除或已降到移出线以下）`);
    } else {
      console.log('ℹ 体积棘轮已经是最紧的，名单没动');
    }
    ratchet = next;
  }

  const baseOption = [...ARGS].find((arg) => arg.startsWith('--ratchet-base='));
  sizeCheck = checkFileSizes({
    root: ROOT,
    ratchet,
    baseRef: baseOption?.slice('--ratchet-base='.length),
    strictRatchet: ARGS.has('--strict-ratchet'),
  });
  problems.push(...sizeCheck.problems);
  ratchetEntryCount = Object.keys(ratchet.entries ?? {}).length;
}

problems.push(...fakeGreenCases());

// ------------------------------------------------- 风格守卫（拆在 style-guards.mjs）
//
// 两条都能靠扫描源码判定，所以从 DEV-RULES §2 的「review 时看一眼」升到 §1 的硬门禁：
//   1. Flutter `Icons.*` 棘轮（PITFALLS #7）：新代码一律 LucideIcons.*；
//   2. 循环体内动态构造正则：热路径上每轮重新编译一次。
const guardCheck = checkStyleGuards({ root: ROOT });
problems.push(...guardCheck.problems);
sizeCheck.hints.push(...guardCheck.hints);

if (problems.length) {
  console.log('✗ 编码风格与模块边界检查未通过：');
  for (const p of problems) console.log(`  · ${p}`);
  // 提示不影响退出码，但失败时也打出来：多半是同一次改动里的两件事。
  for (const h of sizeCheck.hints) console.log(`  ℹ ${h}`);
  process.exit(1);
}

console.log(`✓ 编码风格与模块边界全部通过（${PURE_MODULES.length} 个纯逻辑模块 / pi-runner + ${runnerSubCount} 个 runner 子模块 / 体积棘轮 ${ratchetEntryCount} 条）`);
for (const h of sizeCheck.hints) console.log(`  ℹ ${h}`);
