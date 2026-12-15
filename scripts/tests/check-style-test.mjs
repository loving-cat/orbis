/**
 * `scripts/file-size-ratchet.mjs` 与 `scripts/check-style.mjs` 的体积棘轮自测：
 *
 *   node scripts/tests/check-style-test.mjs
 *
 * 一个“只会在文件里数行数”的守卫最容易写成永远绿 —— 所以每条规则都要**红绿各跑一次**：
 * 先证明夹具写错时它真会红，再证明该绿的时候它不吵。
 *
 * 行数统一用 `Array(n).fill('x').join('\n')` 生成（n 行、末尾无换行）；
 * 口径函数 countLines 也是按这个切法算的。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { checkFileSizes, countLines, tightenRatchet } from '../file-size-ratchet.mjs';
import {
  checkFlutterIcons, checkLoopRegExp, countFlutterIcons, findLoopRegExp, stripCode,
} from '../style-guards.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const CHECK_STYLE = path.join(REPO_ROOT, 'scripts', 'check-style.mjs');
const RATCHET_FILE = path.join(REPO_ROOT, 'scripts', 'file-size-ratchet.json');

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ratchet-'));
  fs.mkdirSync(path.join(root, 'server', 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'app', 'lib'), { recursive: true });
  return root;
}

/** 造一个刚好 n 行、末尾没有换行符的文件。 */
function mk(root, rel, lines) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Array(lines).fill('x').join('\n'), 'utf8');
  return file;
}

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`✗ ${name}\n  ${err?.stack || err}`);
  }
}

test('口径：countLines 按 \\r?\\n 切，末尾换行会多算 1 行', () => {
  assert.equal(countLines('a\nb\nc'), 3);
  assert.equal(countLines('a\r\nb\r\nc'), 3);
  // 三行内容 + 末尾换行 → 切出 4 段（最后一段是空串），比编辑器看到的 3 行多 1。
  assert.equal(countLines('a\nb\nc\n'), 4, '末尾带换行时比编辑器显示的多 1，这是有意固定的口径');
  assert.equal(countLines(''), 1);
});

test('(a) 未登记的新文件：500 行通过，501 行判红', () => {
  const root = makeRoot();
  const file = mk(root, 'server/src/fresh.js', 500);
  const ratchet = { entries: {} };
  let r = checkFileSizes({ root, ratchet });
  assert.deepEqual(r.problems, [], '500 行是上限内，不该红');

  mk(root, 'server/src/fresh.js', 501);
  r = checkFileSizes({ root, ratchet });
  assert.equal(r.problems.length, 1, '501 行必须红');
  assert.match(r.problems[0], /新文件超出体积上限：server\/src\/fresh\.js（501 > 500）/);

  // 夹具故意写错一次：把上限当成 501 就绿了 —— 证明红的是阈值而不是别的
  assert.equal(checkFileSizes({ root, ratchet, maxNewLines: 501 }).problems.length, 0);
  fs.rmSync(root, { recursive: true, force: true });
  assert.ok(file);
});

test('(b) 名单内：等于上限通过，上限 + 1 判红', () => {
  const root = makeRoot();
  mk(root, 'app/lib/legacy.dart', 600);
  const ratchet = { entries: { 'app/lib/legacy.dart': 600 } };
  assert.deepEqual(checkFileSizes({ root, ratchet }).problems, []);

  mk(root, 'app/lib/legacy.dart', 601);
  const r = checkFileSizes({ root, ratchet });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /超出体积棘轮：app\/lib\/legacy\.dart（601 > 600）/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('历史文件即使低于名单上限，也不能超过基准提交的实际行数', () => {
  const root = makeRoot();
  const file = 'server/src/legacy.js';
  const ratchet = { entries: { [file]: 625 } };
  const baseLines = new Map([[file, 600]]);
  try {
    for (const size of [599, 600, 601]) {
      mk(root, file, size);
      const { problems } = checkFileSizes({ root, ratchet, baseLines });
      if (size <= 600) assert.deepEqual(problems, []);
      else assert.match(problems.join(' '), /legacy\.js.*601 > 600/);
    }
    mk(root, 'server/src/runner/old.js', 910);
    mk(root, 'server/src/runner/new.js', 501);
    baseLines.set('server/src/runner/old.js', 900);
    baseLines.set('server/src/runner/new.js', 0);
    const { problems } = checkFileSizes({ root, ratchet, baseLines });
    assert.match(problems.join(' '), /old\.js.*910 > 900/);
    assert.match(problems.join(' '), /new\.js.*501 > 500/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CI 体积检查覆盖已提交变更，使用推送前或 PR 目标提交', () => {
  const yaml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const job = yaml.split(/\r?\n  server:\s*\r?\n/)[1]?.split(/\r?\n  [\w-]+:\s*\r?\n/)[0] ?? '';
  assert.match(job, /RATCHET_BASE:.*github\.event\.pull_request\.base\.sha.*github\.event\.before/);
  assert.match(job, /git fetch --no-tags --depth=1 origin "\$RATCHET_BASE"/);
  assert.match(job, /node scripts\/check-style\.mjs --ratchet-base="\$RATCHET_BASE"/);
});

test('指定不存在的体积基准必须判红，不能静默退回有余量的名单', () => {
  const run = spawnSync(process.execPath, [CHECK_STYLE, '--ratchet-base=missing-orbis-baseline-ref'], {
    encoding: 'utf8', cwd: REPO_ROOT,
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stdout + run.stderr, /基准.*missing-orbis-baseline-ref/);
});

test('(c) 文案词典不参与体积检查（同一目录外的 big.dart 照样红）', () => {
  const root = makeRoot();
  mk(root, 'app/lib/l10n/strings/foo.dart', 900);
  assert.deepEqual(checkFileSizes({ root, ratchet: { entries: {} } }).problems, [],
    'l10n/strings 是纯文案词典，行数只反映词条多少');

  // 反向证明：不是“dart 都不查”
  mk(root, 'app/lib/big.dart', 900);
  const r = checkFileSizes({ root, ratchet: { entries: {} } });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /app\/lib\/big\.dart/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('(d) 名单里有不存在的路径 → 判红', () => {
  const root = makeRoot();
  mk(root, 'server/src/ok.js', 100);
  const ratchet = { entries: { 'server/src/gone.js': 1000 } };
  const r = checkFileSizes({ root, ratchet });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /体积棘轮里有不存在的路径：server\/src\/gone\.js/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('(e) 名单里的文件已降到 450 行及以下：默认只提示，strict 判红', () => {
  const root = makeRoot();
  mk(root, 'server/src/shrunk.js', 450);
  const ratchet = { entries: { 'server/src/shrunk.js': 900 } };

  let r = checkFileSizes({ root, ratchet });
  assert.deepEqual(r.problems, [], '默认只提示，不拦路');
  assert.equal(r.hints.length, 1);
  assert.match(r.hints[0], /可移出体积棘轮：server\/src\/shrunk\.js（450 <= 450）/);

  r = checkFileSizes({ root, ratchet, strictRatchet: true });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /可移出体积棘轮/);

  // 451 行仍在名单职责内：不该给“可移出”提示（移出线是 450，不是 500）
  mk(root, 'server/src/shrunk.js', 451);
  r = checkFileSizes({ root, ratchet });
  assert.deepEqual(r.hints, []);
  assert.deepEqual(r.problems, []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('(f) tighten：删幽灵与小文件、只降不升、保留 _comment 与字典序', () => {
  const root = makeRoot();
  mk(root, 'server/src/lower.js', 600);   // 旧上限 800 → 应降到 625
  mk(root, 'server/src/keep.js', 600);    // 旧上限 500 → 低于算法值，保持不变（证明绝不上调）
  mk(root, 'server/src/small.js', 400);   // 已降到移出线以下 → 摘掉
  mk(root, 'server/src/huge.js', 2100);   // >= 2000：上限 = 当前 + 20
  const ratchet = {
    _comment: 'fixture',
    entries: {
      'server/src/ghost.js': 1000,        // 不存在 → 摘掉
      'server/src/huge.js': 3000,
      'server/src/keep.js': 500,
      'server/src/lower.js': 800,
      'server/src/small.js': 900,
    },
  };
  const next = tightenRatchet({ root, ratchet });
  assert.equal(next._comment, 'fixture', '_comment 必须保留');
  assert.deepEqual(Object.keys(next.entries), [
    'server/src/huge.js',
    'server/src/keep.js',
    'server/src/lower.js',
  ], 'entries 必须字典序且摘掉幽灵/小文件');
  assert.equal(next.entries['server/src/lower.js'], 625, '旧上限 800 应下调到算法值 625');
  assert.equal(next.entries['server/src/keep.js'], 500, '旧上限比算法值更低时必须保持，绝不抬高');
  assert.equal(next.entries['server/src/huge.js'], 2120, '>= 2000 行按当前 + 20');

  // 幂等：再收紧一次不变
  const again = tightenRatchet({ root, ratchet: next });
  assert.deepEqual(again, next);

  // 收紧只动上限、不动内容：keep.js 本来就是“600 行压着 500 的上限”，收紧后照样超。
  // 这正好说明棘轮是**只降不升**的守卫，不是自动放行器。
  const after = checkFileSizes({ root, ratchet: next }).problems;
  assert.equal(after.length, 1, '只有 keep.js 还超（旧上限比算法值低，按规则保持不变）');
  assert.match(after[0], /超出体积棘轮：server\/src\/keep\.js（600 > 500）/);
  assert.ok(!after.some((p) => p.includes('lower.js')), 'lower.js 收紧后已经在上限内');
  assert.ok(!after.some((p) => p.includes('huge.js')), 'huge.js 收紧后已经在上限内');
  fs.rmSync(root, { recursive: true, force: true });
});

test('纯模块的 IO、时钟和未注册用例能分别判红', () => {
  const root = makeRoot();
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    for (const name of ['check-style.mjs', 'file-size-ratchet.mjs', 'style-guards.mjs']) {
      fs.copyFileSync(path.join(REPO_ROOT, 'scripts', name), path.join(root, 'scripts', name));
    }
    write(root, 'scripts/file-size-ratchet.json', '{"entries":{}}');
    const modules = ['task-next-action', 'task-file-claims', 'task-critic-verdict', 'task-transport'];
    for (const module of modules) {
      write(root, `server/src/tasks/${module}.js`,
        '/** fixture */\nimport fs from "node:fs/promises";\nexport const nowMs = Date.now();');
      write(root, `server/tests/${module}.mjs`, `import '../src/tasks/${module}.js';`);
    }
    write(root, 'server/tests/all.mjs', "// 'task-next-action',\nconst TESTS = [];");
    const run = spawnSync(process.execPath, [path.join(root, 'scripts/check-style.mjs')], {
      cwd: root, encoding: 'utf8',
    });
    assert.equal(run.status, 1);
    const diagnostics = run.stdout.split(/\r?\n/);
    for (const module of modules) {
      for (const reason of ['禁止引入 IO', '禁止直接调用 Date.now()', '未在 server/tests/all.mjs 注册']) {
        assert.ok(diagnostics.some((l) => l.includes(`${module}.js`) && l.includes(reason)),
          `${module} 没有拦下 ${reason}`);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('会话键、MCP 限制和健康请求下沉后不能再反向导入调用方', () => {
  const source = (file) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
  for (const [file, forbidden] of [
    ['server/src/runner/session-lanes.js', './runner-utils.js'],
    ['server/src/runner/runner-utils.js', './session-lanes.js'],
    ['server/src/mcp-credentials.js', './mcp.js'],
    ['app/lib/server/port_picker.dart', 'launcher.dart'],
  ]) {
    const dependencies = [...source(file).matchAll(/^\s*(?:import|export)\s+(?:[^;]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)];
    assert.ok(!dependencies.some((m) => m[1] === forbidden), `${file} 反向依赖 ${forbidden}`);
  }
});

test('(g) 真实仓库：check-style 退出码 0，strict 无问题，名单有序且收紧幂等', () => {
  const run = spawnSync(process.execPath, [CHECK_STYLE], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, `check-style 应通过：\n${run.stdout}\n${run.stderr}`);

  const ratchet = JSON.parse(fs.readFileSync(RATCHET_FILE, 'utf8'));
  const keys = Object.keys(ratchet.entries);
  assert.deepEqual(keys, [...keys].sort(), '名单必须字典序');

  // strict 也必须是绿的：任何“已降到移出线以下”的条目都说明名单该收紧了
  const strict = checkFileSizes({ root: REPO_ROOT, ratchet, strictRatchet: true });
  assert.deepEqual(strict.problems, [], 'strict 下也不该有问题（否则先跑 --tighten-ratchet）');
  assert.deepEqual(strict.hints, []);

  // 收紧只能降：每条都不能比当前名单更高；两次收紧结果一致
  const once = tightenRatchet({ root: REPO_ROOT, ratchet });
  for (const [rel, limit] of Object.entries(once.entries)) {
    assert.ok(limit <= ratchet.entries[rel], `${rel} 收紧后不该变高（${limit} > ${ratchet.entries[rel]}）`);
  }
  assert.deepEqual(Object.keys(once.entries), [...Object.keys(once.entries)].sort());
  const twice = tightenRatchet({ root: REPO_ROOT, ratchet: once });
  assert.deepEqual(twice, once, '收紧必须幂等');
});

test('(h) 名单 JSON 损坏：--tighten-ratchet 不覆盖原文件，也不把历史大文件误报成新文件', () => {
  // 一个少写的逗号就能让 JSON.parse 抛错。旧实现会在收紧时拿空对象覆盖名单、
  // 并把 70 多个已登记的大文件全报成“新文件超限” —— 两种都很难看出真原因。
  const root = makeRoot();
  const scriptsDir = path.join(root, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  for (const name of ['check-style.mjs', 'file-size-ratchet.mjs', 'style-guards.mjs']) {
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', name), path.join(scriptsDir, name));
  }
  // 同时放一个已登记的大文件：如果实现没跳过体积检查，它会被报成“新文件超限”
  mk(root, 'server/src/big.js', 900);
  const broken = '{ "_comment": "fixture", "entries": { "server/src/big.js": 1000, ';
  fs.writeFileSync(path.join(scriptsDir, 'file-size-ratchet.json'), broken, 'utf8');

  const run = spawnSync(process.execPath, [path.join(scriptsDir, 'check-style.mjs'), '--tighten-ratchet'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(run.status, 1, '名单读不出来必须红');
  const output = `${run.stdout}
${run.stderr}`;
  assert.match(output, /读不到 scripts\/file-size-ratchet\.json/);
  assert.ok(!/新文件超出体积上限/.test(output), '名单坏了就别再拿它判体积，否则全是假问题');
  assert.equal(
    fs.readFileSync(path.join(scriptsDir, 'file-size-ratchet.json'), 'utf8'),
    broken,
    '损坏的名单必须原样留在那儿 —— 不许用空对象覆盖',
  );
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 风格守卫
//
// 两条新规则（Icons 棘轮 / 循环内动态正则）同样要红绿各跑一次：
// 一个只会数 `Icons.` 的守卫，最容易在“LucideIcons 也被数进去”时假红，
// 或者在“正则写在循环头”时假红。

function makeGuardRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-guard-'));
  fs.mkdirSync(path.join(root, 'server', 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'app', 'lib'), { recursive: true });
  return root;
}

function write(root, rel, body) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

test('(i) Icons 棘轮：基线内放行、涨了判红、LucideIcons 不算 Icons.*', () => {
  const root = makeGuardRoot();
  write(root, 'app/lib/a.dart', 'Icon(Icons.check)\nIcon(Icons.close)\n');
  write(root, 'app/lib/b.dart', 'Icon(LucideIcons.check)\nIcon(LucideIcons.close)\n');
  write(root, 'app/lib/c.dart', '// 注释里的 Icons.x 不算\nfinal s = "Icons.x";\n');

  assert.equal(countFlutterIcons('Icon(LucideIcons.check)'), 0, 'LucideIcons 不能被数进来');
  assert.equal(countFlutterIcons('// Icons.x\n'), 0, '注释里提到不算');
  assert.equal(countFlutterIcons('final s = "Icons.x";'), 0, '字符串里提到不算');
  assert.equal(countFlutterIcons('Icon(Icons.a); Icon(Icons.b);'), 2);

  // 基线允许 a.dart 1 次 → 实际 2 次，红
  let r = checkFlutterIcons({ root, baseline: { 'app/lib/a.dart': 1 } });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /app\/lib\/a\.dart 新增了 1 处 Icons\.\*/);

  // 基线正好 2 → 绿；b/c 不在基线里但没有 Icons.*，也不该红
  r = checkFlutterIcons({ root, baseline: { 'app/lib/a.dart': 2 } });
  assert.deepEqual(r.problems, []);

  // 没登记的（允许数 = 0）出现 1 次 → 红：新代码一律 LucideIcons.*
  r = checkFlutterIcons({ root, baseline: {} });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /新增了 2 处 Icons\.\*/);

  // 降下来要提示可收紧（只降不升的另一半）
  r = checkFlutterIcons({ root, baseline: { 'app/lib/a.dart': 5, 'app/lib/gone.dart': 3 } });
  assert.deepEqual(r.problems, []);
  assert.ok(r.hints.some((h) => h.includes('app/lib/a.dart 的 Icons.* 已降到 2 处')));
  assert.ok(r.hints.some((h) => h.includes('app/lib/gone.dart 已无 Icons.*')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('(j) 循环内动态正则：循环体判红，循环头/豁免标记/注释字符串放行', () => {
  const bad = [
    'for (const v of list) {',
    '  const re = new RegExp(v);',
    '}',
  ].join('\n');
  assert.deepEqual(findLoopRegExp(bad).map((h) => h.line), [2]);

  // 正则出现在循环头：只编译一次，放行
  const header = 'for (const m in RegExp(pattern).allMatches(text)) {\n  use(m);\n}'.replace(/'/g, '');
  assert.deepEqual(findLoopRegExp(`for (const m of ${'RegExp'}(pattern).allMatches(text)) {\n  use(m);\n}`), []);
  assert.deepEqual(findLoopRegExp(`for (const m of text.matchAll(${'RegExp'}(p, 'g'))) {\n  use(m);\n}`), []);

  // 循环外：放行
  assert.deepEqual(findLoopRegExp(`const re = ${'new RegExp'}(p);\nfor (const v of list) { use(re); }`), []);

  // 注释与字符串里的伪装不算（findLoopRegExp 吃的是 stripCode 之后的代码）
  const disguised = `for (const v of list) {\n  // new RegExp(v) 只是注释\n  log('new RegExp(x)');\n}`;
  assert.deepEqual(findLoopRegExp(stripCode(disguised)), []);

  // 嵌套循环也要报（内层）
  const nested = ['for (const a of as) {', '  while (a) {', '    new RegExp(a);', '  }', '}'].join('\n');
  assert.deepEqual(findLoopRegExp(nested).map((h) => h.line), [3]);

  // 端到端：文件级扫描 + 豁免标记
  const root = makeGuardRoot();
  write(root, 'server/src/red.js', 'for (const v of list) {\n  new RegExp(v);\n}\n');
  let r = checkLoopRegExp({ root });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /server\/src\/red\.js:2 在循环体里动态构造正则/);

  write(root, 'server/src/red.js', 'for (const v of list) {\n  // regex-loop-ok: 夹具里就是要每轮重建\n  new RegExp(v);\n}\n');
  r = checkLoopRegExp({ root });
  assert.deepEqual(r.problems, [], '带豁免标记的放行（标记在上一行也算）');
  fs.rmSync(root, { recursive: true, force: true });
});

test("(k) Dart 原始字符串 `r'\\'` 不许吞掉后面的代码（循环正则与 Icons 都得照常判红）", () => {
  // 踩过：stripCode 把 `r'\'` 里的反斜杠当转义，闭引号被吃掉，
  // 于是这之后的真实代码全被当成字符串 —— 循环里的 RegExp 和 Icons 双双漏报。
  const dart = [
    "final sep = r'\\';",
    'for (final p in paths) {',
    "  final re = RegExp(r'x');",
    '  final i = Icon(Icons.home);',
    '}',
  ].join('\n');

  const stripped = stripCode(dart);
  assert.ok(stripped.includes('RegExp'), '原始字符串后面的代码被整段吞掉了');
  assert.ok(stripped.includes('Icons.home'), 'Icons 也被吞了');
  assert.equal(findLoopRegExp(stripped).length, 1, '循环体里的 RegExp 必须被认出来');
  assert.equal(countFlutterIcons(dart), 1, 'Icons.home 必须被数到');

  // 三引号原始字符串同理（r"""…""" 里面可以有引号）
  const triple = 'final s = r"""a"b""";\nfor (final p in ps) {\n  final re = RegExp(p);\n}\n';
  assert.equal(findLoopRegExp(stripCode(triple)).length, 1, 'r"""…""" 之后也要正常判红');

  // 端到端：文件级扫描同样要红（不能只在单测函数层面成立）
  const root = makeGuardRoot();
  write(root, 'app/lib/raw.dart', dart);
  const r = checkLoopRegExp({ root });
  assert.equal(r.problems.length, 1, `应当红：${JSON.stringify(r.problems)}`);
  assert.match(r.problems[0], /app\/lib\/raw\.dart:3 在循环体里动态构造正则/);
  fs.rmSync(root, { recursive: true, force: true });
});

const failed = results.filter((r) => !r.ok);
console.log(`\ncheck-style: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
