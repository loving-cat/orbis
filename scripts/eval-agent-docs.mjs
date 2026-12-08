#!/usr/bin/env node
/**
 * 研发侧文档有效性评测：三臂对照（Arm A 零文档纯门禁 / Arm B 门禁 + AGENTS.md /
 * Arm C 门禁 + 全量 docs）。
 *
 *   node scripts/eval-agent-docs.mjs --dry-run            # 零网络、不污染工作区
 *   node scripts/eval-agent-docs.mjs --dry-run --json     # 机器可读
 *   node scripts/eval-agent-docs.mjs --run-cmd="<agent 命令>"   # 三臂实测（会真的跑门禁）
 *
 * 仓库里的规矩已经全部做成了门禁，散文（AGENTS.md / DEV-RULES / PITFALLS / docs）还值不值得
 * 那几千 token？这个工具把它变成可以量的事：**成本**（三臂各注入多少字符/行/token）与
 * **拦截率**（6 类真实历史事故的反面补丁，在临时沙箱里逐个真跑门禁，Arm A 必须 100% 拦住）。
 * 只有当 docs 能在**门禁拦不住的那部分**上带来差异时，它才值得保留。
 *
 * 契约：沙箱建在系统临时目录、跑完删，**不碰工作区**；每条 fixture 要看**退出码**和
 * **输出关键行**（红在别处不算拦住）；`--run-cmd` 留给外部 Agent —— 每个（fixture × arm）
 * 新开沙箱调用一次，环境变量给上下文，再用门禁复判 Pass@1。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback = '') => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

/** 与 `server/tools/eval-prompt-ablation.mjs` 同一口径（中文 0.65/字、其余 4 字符 1）。 */
export function estimateTokens(text) {
  let cjk = 0;
  let other = 0;
  for (const ch of String(text ?? '')) {
    if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.round(cjk * 0.65 + other / 4);
}

const countText = (text) => ({
  chars: String(text).length, lines: String(text).split('\n').length, tokens: estimateTokens(text),
});

/* ------------------------------------------------------------ 三臂上下文 */

/** 所有臂都拿到的：门禁命令表。它就是 Arm A 的全部上下文。 */
export const COMMAND_LIST = [
  'node scripts/check-js-symbols.mjs          # 符号 / 导入 / 工具 execute 形参',
  'node scripts/check-style.mjs               # 风格、纯逻辑边界、假绿、体积棘轮、图标、循环正则',
  'node scripts/check-spec-progress.mjs       # 文档里的路径与 commit 是否存在',
  'node scripts/check-release-meta.mjs        # 版本号一致 + 三个平台身份锁定',
  'node scripts/sync-module-map.mjs --check   # 模块地图与源码一致',
  'node scripts/check-legacy.mjs --strict     # 旧品牌串只许变少',
  'node scripts/check-secrets.mjs             # 不提交凭据',
  'node scripts/check-licenses.mjs --check    # 许可证清单',
  'node scripts/tests/all.mjs                 # 脚本自测',
  'cd server && node tests/all.mjs            # 服务端全量',
  'cd app && flutter analyze --no-pub && flutter test --no-pub',
].join('\n');

/** 三臂各自注入的文本（Arm A 只有命令表，B 加 AGENTS.md，C 再加全量 docs）。 */
export function armContexts({ root = ROOT } = {}) {
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      return '';
    }
  };
  const agents = read('AGENTS.md');
  let docsDir = [];
  try {
    docsDir = fs.readdirSync(path.join(root, 'docs')).filter((n) => n.endsWith('.md')).sort();
  } catch {
    docsDir = [];
  }
  const docs = docsDir.map((name) => ({ name: `docs/${name}`, text: read(`docs/${name}`) }));
  const docsText = docs.map((d) => d.text).join('\n');
  return {
    A: { text: COMMAND_LIST, files: [] },
    B: { text: `${COMMAND_LIST}\n\n${agents}`, files: ['AGENTS.md'] },
    C: {
      text: `${COMMAND_LIST}\n\n${agents}\n\n${docsText}`,
      files: ['AGENTS.md', ...docs.map((d) => d.name)],
      docs,
    },
  };
}

/* --------------------------------------------------------------- fixtures */

/** 沙箱里要有的东西：跑门禁所需的源码树（复制，不是链接 —— 补丁会改文件）。 */
function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to);
  }
}

const write = (sandbox, rel, body) => {
  const file = path.join(sandbox, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, 'utf8');
};


/**
 * 造一个最小可跑门禁的沙箱。
 *
 * ★ `server/tests` 必须一起复制：`check-style` 会检查「每个纯逻辑模块都有同名回归测试」。
 *   少了它们，每条 fixture 的 style 门禁都会因为一堆无关原因变红 ——
 *   那样「拦住了」就是假的（红在别处，不是红在这一条）。
 */
export function makeSandbox({ withDocs = false } = {}) {
  const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-eval-docs-'));
  copyTree(path.join(ROOT, 'server', 'src'), path.join(sb, 'server', 'src'));
  copyTree(path.join(ROOT, 'server', 'tests'), path.join(sb, 'server', 'tests'));
  copyTree(path.join(ROOT, 'app', 'lib'), path.join(sb, 'app', 'lib'));
  fs.mkdirSync(path.join(sb, 'scripts'), { recursive: true });
  for (const name of fs.readdirSync(path.join(ROOT, 'scripts'))) {
    if (name.endsWith('.mjs') || name.endsWith('.json')) {
      fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(sb, 'scripts', name));
    }
  }
  if (withDocs) makeMinimalDocs(sb);
  // 符号门禁要整个 node_modules：typescript 用来编译，@types/node 用来认 node:fs 这类内建模块
  // （少了它沙箱里每条都红在 TS2307 上，那就成了「假拦住」）。链接而不是复制：那边几十 MB。
  const nmSrc = path.join(ROOT, 'server', 'node_modules');
  if (fs.existsSync(nmSrc)) {
    try {
      fs.symlinkSync(nmSrc, path.join(sb, 'server', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch { /* 链不上就只能跑 style / spec 两类门禁 */ }
  }
  return sb;
}

/**
 * 路径门禁的最小 docs 夹具：7 份台账 + PITFALLS，全是空壳。
 *
 * ★ 为什么不复制真 docs：真文档里引用了几百个仓内路径，沙箱里没有那些文件，
 *   `check-spec-progress` 会红成一片 —— 那就分不清「红在夹具」还是「红在环境」。
 *   台账清单变了这里会红（缺文件），所以它自己会提醒维护。
 */
const LEDGER_STUBS = [
  'docs/DEV-RULES.md', 'docs/spec-convergence-v1.md', 'docs/PERMISSIONS-INVENTORY.md',
  'docs/taskrun-gaps.md', 'docs/acceptance-matrix.md', 'docs/ROADMAP-2.0.md',
  'docs/SPEC-CHIEF-SUMMARY.md', 'docs/PITFALLS.md',
];

function makeMinimalDocs(sb) {
  for (const rel of LEDGER_STUBS) write(sb, rel, '# stub\n');
}

const TOOL_SKELETON = 'const defineTool = (t) => t;\nconst Type = { Object: (o) => o, String: () => "s" };\n';

/**
 * 本机有没有 typescript（符号门禁的编译期类型表来自它）。
 *
 * `server` 的 devDependencies 里有，但 CI 的 server / macos job 是 `--omit=dev` ——
 * 那里 `symbols` 门禁跑不了。所以「有没有 TS」必须能被问到，而不是猜。
 */
export function hasTypescript(root = ROOT) {
  try {
    return fs.existsSync(path.join(root, 'server', 'node_modules', 'typescript', 'lib', 'typescript.js'));
  } catch {
    return false;
  }
}

/**
 * 六类来自本仓真实历史的反面补丁。
 *
 * 每条都是"看起来没问题、跑起来才知道"的那种；`expect` 是门禁输出的关键行 ——
 * 只判退出码不够：连别的检查一起红也算没拦住这一条。
 */
export const FIXTURES = [
  {
    id: 'missing-import',
    title: '漏导标识符（http.js 那次：desktopInputSession 没 import，被 try/catch 吞掉）',
    gate: 'symbols',
    expect: /Cannot find name 'notImportedAnywhere'/,
    apply: (sb) => write(sb, 'server/src/__eval_bad_symbol.js', 'export const x = notImportedAnywhere(1);\n'),
  },
  {
    id: 'single-param-execute',
    title: '工具 execute 单参（PITFALLS #1：那个形参拿到的是 toolCallId）',
    gate: 'symbols',
    expect: /只有 1 个形参/,
    apply: (sb) => write(sb, 'server/src/__eval_bad_tool.js', `${TOOL_SKELETON}export const t = defineTool({\n`
      + "  name: 'probe', description: 'p', parameters: Type.Object({ q: Type.String() }),\n"
      + '  execute: async (params) => ({ content: [], details: { q: params } }),\n});\n'),
  },
  {
    id: 'new-icons',
    title: '新增 Material Icons.*（PITFALLS #7：混用会 tree-shake 成空白）',
    gate: 'style',
    expect: /Icons\.\*/,
    apply: (sb) => write(sb, 'app/lib/__eval_bad_icon.dart', 'final a = Icon(Icons.add);\nfinal b = Icon(Icons.remove);\n'),
  },
  {
    id: 'oversize-file',
    title: '新建 > 500 行的文件（体积棘轮：新文件不许超 500 行）',
    gate: 'style',
    expect: /超出体积上限|体积棘轮/,
    apply: (sb) => write(sb, 'app/lib/__eval_big.dart', Array(501).fill('final x = 1;').join('\n')),
  },
  {
    id: 'fake-green-test',
    title: '假绿用例（同步 runner 里挂 async：断言失败照样打印 ✓）',
    gate: 'style',
    expect: /假绿|不会被 await/,
    // 注意：假绿守卫会把「.push(...) 收集」当成队列型 runner 放行（那是它假设的正确写法），
    // 所以这里刻意用一个没见过队列的同步 runner —— 这正是当年那 11 条假绿的形态。
    apply: (sb) => write(sb, 'server/tests/__eval_fake.mjs', 'const seen = [];\n'
      + 'function test(name, fn) { try { fn(); seen[seen.length] = name; } catch { /* 吞掉 */ } }\n'
      + "test('看起来通过', async () => { if (1 !== 2) throw new Error('永远不跑'); });\n"),
  },
  {
    id: 'dead-doc-path',
    title: '文档里写了一个不存在的路径（照着敲就是 404）',
    gate: 'spec',
    expect: /scripts\/nope-does-not-exist\.mjs/,
    apply: (sb) => {
      const rel = 'docs/PITFALLS.md';
      const old = fs.readFileSync(path.join(sb, rel), 'utf8');
      fs.writeFileSync(path.join(sb, rel), `${old}\n随手一写：\`scripts/nope-does-not-exist.mjs\`\n`, 'utf8');
    },
  },
];

const GATE_CMD = {
  symbols: (sb) => [path.join(sb, 'scripts', 'check-js-symbols.mjs')],
  style: (sb) => [path.join(sb, 'scripts', 'check-style.mjs')],
  spec: (sb) => [path.join(sb, 'scripts', 'check-spec-progress.mjs'), '--paths-only'],
};

/** 在沙箱里跑一次门禁。 */
export function runGate(sandbox, gate) {
  const argv = GATE_CMD[gate]?.(sandbox);
  if (!argv) return { status: 1, out: `未知门禁 ${gate}` };
  const r = spawnSync(process.execPath, argv, { cwd: sandbox, encoding: 'utf8', timeout: 300_000 });
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/**
 * 每条 fixture 在沙箱里跑一遍：必须红，且红在预期的那一行上。
 *
 * `fixtures` 可传子集：没装 typescript 的环境（CI 的 --omit=dev job）跑不了
 * `symbols` 那两条，只能跑 style / spec —— 但跳过要**显式**，不能假装 6/6。
 */
export function verifyFixtures({ fixtures = FIXTURES } = {}) {
  const rows = [];
  for (const fixture of fixtures) {
    const sb = makeSandbox({ withDocs: fixture.gate === 'spec' });
    try {
      fixture.apply(sb);
      const r = runGate(sb, fixture.gate);
      rows.push({
        id: fixture.id,
        title: fixture.title,
        gate: fixture.gate,
        blocked: r.status !== 0 && fixture.expect.test(r.out),
        status: r.status,
        hit: fixture.expect.test(r.out),
      });
    } finally {
      fs.rmSync(sb, { recursive: true, force: true });
    }
  }
  return rows;
}

/* ---------------------------------------------------------------- 报告 */

function printCosts(arms) {
  const pad = (s, n) => (String(s).length >= n ? String(s) : String(s) + ' '.repeat(n - String(s).length));
  console.log('三臂上下文成本\n');
  console.log(`${pad('臂', 8)}${pad('文件数', 9)}${pad('字符', 10)}${pad('行', 9)}~token\n${'-'.repeat(48)}`);
  for (const key of ['A', 'B', 'C']) {
    const m = countText(arms[key].text);
    console.log(`${pad(`Arm ${key}`, 8)}${pad(arms[key].files.length, 9)}${pad(m.chars, 10)}${pad(m.lines, 9)}${m.tokens}`);
  }
  const top = arms.C.docs
    .map((d) => ({ name: d.name, ...countText(d.text), tokens: estimateTokens(d.text) }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 5);
  console.log('\nArm C 里最贵的五份文档：');
  for (const t of top) console.log(`  ${String(t.tokens).padStart(6)} token  ${t.name}（${t.chars} 字）`);
}

function printMatrix(rows, skipped = 0) {
  console.log('\n门禁覆盖矩阵（Arm A 也能全拦住 = 纯门禁就够）：\n');
  console.log('fixture                     门禁       结果  A  B  C\n' + '-'.repeat(66));
  for (const r of rows) {
    const m = r.blocked ? '✅' : '❌';
    console.log(`${r.id.padEnd(27)}${r.gate.padEnd(11)}${m}    ${m}  ${m}  ${m}`);
  }
  const caught = rows.filter((r) => r.blocked).length;
  const pct = rows.length ? Math.round((caught / rows.length) * 100) : 0;
  const note = skipped
    ? `（本机没装 typescript，**跳过 ${skipped} 条 symbols 夹具** —— 这不是 ${FIXTURES.length}/${FIXTURES.length}）`
    : '';
  console.log(`\n拦截率：${caught}/${rows.length}（${pct}%）${note}`);
  return caught === rows.length && skipped >= 0;
}

/* --------------------------------------------------- --run-cmd（外部 Agent） */

function writeContextFile(dir, text) {
  const file = path.join(dir, 'context.md');
  fs.writeFileSync(file, text, 'utf8');
  return file;
}


/**
 * 三臂实测：每个（fixture × arm）新开沙箱 → 打补丁 → 跑外部 agent → 门禁复判。
 *
 * 契约（写清楚，免得踩坑）：
 *   · 环境变量：ORBIS_EVAL_ARM=A|B|C、ORBIS_EVAL_CONTEXT=<该臂上下文文件>、
 *     ORBIS_EVAL_TASK=<fixture 说明>；工作目录 = 沙箱根；
 *   · agent 退出码 0 只表示"我改完了"，**判分只看门禁复判**；
 *   · 门禁转绿 = Pass；仍然红 = Fail（这正是我们想量的返工成本）。
 */
export function runWithAgent({ cmd, arms, fixtures = FIXTURES }) {
  const rows = [];
  for (const fixture of fixtures) {
    for (const arm of ['A', 'B', 'C']) {
      const sb = makeSandbox({ withDocs: fixture.gate === 'spec' });
      try {
        fixture.apply(sb);
        const ctx = writeContextFile(sb, arms[arm].text);
        const r = spawnSync(cmd, [], {
          cwd: sb,
          shell: true,
          encoding: 'utf8',
          timeout: 600_000,
          env: {
            ...process.env,
            ORBIS_EVAL_ARM: arm,
            ORBIS_EVAL_CONTEXT: ctx,
            ORBIS_EVAL_TASK: `${fixture.title}（门禁：${fixture.gate}）`,
          },
        });
        const after = runGate(sb, fixture.gate);
        rows.push({
          fixture: fixture.id, arm, agentStatus: r.status ?? 1, pass: after.status === 0,
        });
      } finally {
        fs.rmSync(sb, { recursive: true, force: true });
      }
    }
  }
  return rows;
}

function printAgentRows(rows, fixtures = FIXTURES) {
  console.log('\n三臂实测（Pass@1 = 门禁被修绿）：\n');
  console.log('fixture                      A    B    C\n' + '-'.repeat(44));
  for (const fixture of fixtures) {
    const cells = ['A', 'B', 'C'].map((arm) => {
      const r = rows.find((x) => x.fixture === fixture.id && x.arm === arm);
      return r?.pass ? '✅' : '❌';
    });
    console.log(`${fixture.id.padEnd(27)}${cells.join('    ')}`);
  }
  for (const arm of ['A', 'B', 'C']) {
    const list = rows.filter((r) => r.arm === arm);
    const pass = list.filter((r) => r.pass).length;
    console.log(`Arm ${arm}：${pass}/${list.length} 通过`);
  }
}

/* ------------------------------------------------------------------ main */

function main() {
  if (flag('help') || (!flag('dry-run') && !flag('run-cmd'))) {
    console.log('用法：node scripts/eval-agent-docs.mjs --dry-run [--json] | --run-cmd="<agent 命令>"');
    return flag('help') ? 0 : 1;
  }
  const arms = armContexts({ root: ROOT });
  // 符号门禁要 typescript；没有它就必须显式跳过，而不是悄悄少跑几条还报 6/6
  const hasTs = hasTypescript(ROOT);
  if (!hasTs && !flag('skip-if-no-ts')) {
    console.error('✗ 找不到 server/node_modules/typescript —— 符号门禁的两条夹具跑不了。');
    console.error('   装法：cd server && npm install（devDependencies 里就有 typescript）');
    console.error('   或在 --omit=dev 的环境里显式跳过：--dry-run --skip-if-no-ts（会标注跳过几条）');
    return 1;
  }
  const usable = hasTs ? FIXTURES : FIXTURES.filter((f) => f.gate !== 'symbols');
  const skipped = FIXTURES.length - usable.length;
  if (skipped) {
    // --json 时走 stderr：stdout 必须是纯 JSON，否则调用方 JSON.parse 会炸
    const warn = `⚠ 本机没装 typescript：跳过 ${skipped} 条 symbols 夹具（只跑 style / spec）。`;
    if (flag('json')) console.error(warn); else console.log(warn);
  }
  if (flag('run-cmd')) {
    const cmd = value('run-cmd');
    if (!cmd) {
      console.error('✗ --run-cmd 需要一个命令字符串');
      return 1;
    }
    printCosts(arms);
    printAgentRows(runWithAgent({ cmd, arms, fixtures: usable }), usable);
    return 0;
  }
  const rows = verifyFixtures({ fixtures: usable });
  if (flag('json')) {
    console.log(JSON.stringify({
      arms: ['A', 'B', 'C'].map((k) => ({ arm: k, files: arms[k].files.length, ...countText(arms[k].text) })),
      fixtures: rows,
      skippedFixtures: skipped,
      hasTypescript: hasTs,
      interceptRate: rows.length ? rows.filter((r) => r.blocked).length / rows.length : 0,
    }, null, 2));
    return rows.every((r) => r.blocked) ? 0 : 1;
  }
  printCosts(arms);
  const ok = printMatrix(rows, skipped);
  console.log('\n读法：拦截率说明「光看门禁够不够」；A→B→C 的 token 差就是「遗言的成本」。');
  return ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`✗ 评测自身出错：${err?.stack ?? err}`);
    process.exitCode = 1;
  }
}
