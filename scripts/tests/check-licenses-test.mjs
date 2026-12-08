/**
 * `scripts/check-licenses.mjs` 的自测：这道闸必须真的会红。
 *
 *   node scripts/tests/check-licenses-test.mjs
 *
 * 重点不是「扫出来的清单好看」，而是 **`--check` 能不能抓到漂移**：
 *
 *   · 加了个依赖、忘了重新生成清单 —— 以前这里永远绿，清单会静默落后；
 *   · 依赖换了版本或换了许可证 —— 清单里的那一行就变成了假信息；
 *   · 清单里有、机器上没装（CI 各 job 只装一部分）—— 这**不能**算错。
 *
 * 所以每个用例都造一个临时根目录（`--root <dir>`），从真的 package.json 读。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const GUARD = path.resolve(import.meta.dirname, '..', 'check-licenses.mjs');

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-licenses-'));
  fs.mkdirSync(path.join(root, 'server', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  return root;
}

function addPkg(root, name, version, license, extra = {}, base = '') {
  const dir = path.join(root, 'server', 'node_modules', base, name);
  fs.mkdirSync(dir, { recursive: true });
  const pkg = { name, version, ...(license === undefined ? {} : { license }), ...extra };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg), 'utf8');
}

/** 写一份 fixture 的 package.json：只有写在这里的才算「直接依赖」，漏登记才红。 */
function setDeps(root, names) {
  fs.writeFileSync(path.join(root, 'server', 'package.json'), JSON.stringify({
    name: 'fixture', private: true,
    dependencies: Object.fromEntries(names.map((n) => [n, '^1.0.0'])),
  }), 'utf8');
}

function run(root, args = []) {
  return spawnSync(process.execPath, [GUARD, '--root', root, ...args], { encoding: 'utf8' });
}

const docPath = (root) => path.join(root, 'docs', 'LICENSES.md');
const readDoc = (root) => fs.readFileSync(docPath(root), 'utf8');
/** 把清单里某个组件的某一列改掉，模拟「有人手改 / 依赖变了没重新生成」 */
function patchDocRow(root, name, cell, value) {
  const lines = readDoc(root).split('\n').map((line) => {
    if (!line.startsWith(`| ${name} |`)) return line;
    const cells = line.split('|');
    // cells[0] 是行首空串，组件在 [1]，版本 [2]，许可证 [3]，判定 [4]
    const index = cell === 'license' ? 3 : cell === 'verdict' ? 4 : -1;
    if (index < 0) throw new Error(`不认识的列 ${cell}`);
    cells[index] = ` ${value} `;
    return cells.join('|');
  });
  fs.writeFileSync(docPath(root), lines.join('\n'), 'utf8');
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

test('CL-1 生成后立刻 --check 通过', () => {
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  const gen = run(root);
  assert.equal(gen.status, 0, gen.stderr);
  assert.match(readDoc(root), /\| a-mit \| 1\.0\.0 \| MIT \| ✅ 宽松 \| node_modules \|/);
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /清单与机器一致/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-1b PSF-2.0 / Python-2.0 是标准宽松许可 → 绿（版本漂移不该让 CI 变红）', () => {
  // 踩过：`argparse` 从 1.x 漂到 3.x，许可证字段变成 PSF-2.0，
  // 分类器不认识它 → 整个 server job 在"未知许可"上红。它本来就是 OSI 认证的宽松许可。
  const root = makeRoot();
  addPkg(root, 'argparse', '3.0.4', 'PSF-2.0');
  addPkg(root, 'py-thing', '1.0.0', 'Python-2.0');
  assert.equal(run(root).status, 0);
  const doc = readDoc(root);
  assert.match(doc, /\| argparse \| 3\.0\.4 \| PSF-2\.0 \| ✅ 宽松 \|/);
  assert.match(doc, /\| py-thing \| 1\.0\.0 \| Python-2\.0 \| ✅ 宽松 \|/);
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-2 直接依赖没写进清单 → 红，并点名', () => {
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  setDeps(root, ['a-mit']);
  run(root);
  addPkg(root, 'b-new', '2.3.4', 'Apache-2.0');
  // b-new 写进了 package.json：这就是「开发者加了依赖忘了改清单」，必须红
  setDeps(root, ['a-mit', 'b-new']);
  const check = run(root, ['--check']);
  assert.equal(check.status, 1, '直接依赖漏登记必须让闸变红');
  assert.match(check.stderr, /清单里没有 b-new@2\.3\.4/);
  assert.match(check.stderr, /node scripts\/check-licenses\.mjs/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-2b 传递依赖清单里没有 → 绿，只提示（没 lockfile，集合本来就不固定）', () => {
  // 实测过的场景：CI 的 npm install 多装了一整棵 @stablelib/*，
  // 而本机 npm install 报 up to date。那不是谁忘了改清单，是上游飘了。
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  setDeps(root, ['a-mit']);
  run(root);
  addPkg(root, 'c-transitive', '0.9.0', 'ISC'); // 不在 package.json 里
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /传递依赖清单里没有/);
  assert.match(check.stdout, /c-transitive@0\.9\.0/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-3 同名依赖升级（版本变了、许可证没变）→ 绿，只提醒清单旧了', () => {
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  run(root);
  addPkg(root, 'a-mit', '1.0.1', 'MIT');
  const check = run(root, ['--check']);
  // 仓库没有入库 package-lock，CI 装到的补丁版本本来就会浮动 —— 版本不能当硬约束，
  // 否则闸门会被上游发版拖成永久红。许可证变了才是真问题（见 CL-3b）。
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /1 个组件版本与清单不同/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-3b node_modules 版本变了且许可证也变了 → 绿，但提示里点名许可证变了', () => {
  // 仓库没有入库 package-lock，CI 的 npm install 装到哪个补丁版本来就不固定。
  // 拿「版本变了 + 许可证变了」当硬错误的话，上游发个补丁版就能把主干弄红。
  // 所以这种只提示；同版本下的许可证变化才是硬错误（见 CL-4）。
  const root = makeRoot();
  addPkg(root, 'a-flex', '1.0.0', 'MIT');
  run(root);
  // 换成另一种宽松许可证：政策线照旧过，只看漂移会不会假红。
  // （真换成 GPL 就该红 —— 那是政策线的事，不是这条用例要测的。）
  addPkg(root, 'a-flex', '1.1.0', 'Apache-2.0');
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /许可证也变了.*清单 MIT.*机器 Apache-2\.0/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-3c pubspec.lock 里的版本变了（锁文件入库，版本是确定的）→ 红', () => {
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  run(root);
  // 手工把清单里那一行改成 pubspec 源：本次没有 app/ 就不算扫到，
  // 但换成「lock 里真有这个包、版本却对不上」的场景 —— 用 --root 造一个 pubspec.lock
  fs.mkdirSync(path.join(root, 'app', '.dart_tool'), { recursive: true });
  fs.mkdirSync(path.join(root, 'app', 'cache', 'zpkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'app', 'cache', 'zpkg', 'LICENSE'), 'MIT License\n', 'utf8');
  fs.writeFileSync(path.join(root, 'app', '.dart_tool', 'package_config.json'), JSON.stringify({
    packages: [{ name: 'zpkg', rootUri: '../cache/zpkg' }],
  }), 'utf8');
  fs.writeFileSync(path.join(root, 'app', 'pubspec.lock'), [
    'packages:',
    '  zpkg:',
    '    dependency: "direct main"',
    '    source: hosted',
    '    version: "2.0.0"',
    '', 'sdks:', '  dart: ">=3.0.0"', '',
  ].join('\n'), 'utf8');
  run(root);
  const before = run(root, ['--check']);
  assert.equal(before.status, 0, before.stderr);

  // 锁文件升级到 2.0.1，但清单还停在 2.0.0 → 必须红
  fs.writeFileSync(path.join(root, 'app', 'pubspec.lock'), [
    'packages:',
    '  zpkg:',
    '    dependency: "direct main"',
    '    source: hosted',
    '    version: "2.0.1"',
    '', 'sdks:', '  dart: ">=3.0.0"', '',
  ].join('\n'), 'utf8');
  const after = run(root, ['--check']);
  assert.equal(after.status, 1);
  assert.match(after.stderr, /清单里没有 zpkg@2\.0\.1/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-4 清单里的许可证与机器不一致 → 红', () => {
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  run(root);
  patchDocRow(root, 'a-mit', 'license', 'ISC');
  const check = run(root, ['--check']);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /不一致：a-mit@1\.0\.0.*清单写「ISC」，机器读到「MIT」/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-5 判定被改成宽松 → 红（不能手放宽）', () => {
  const root = makeRoot();
  addPkg(root, 'a-gpl', '1.0.0', 'GPL-3.0');
  // 生成模式本身会因为 GPL 退出 1，但清单照样写出来；这里只看判定的一致性
  run(root);
  patchDocRow(root, 'a-gpl', 'verdict', '✅ 宽松');
  const check = run(root, ['--check']);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /不一致：a-gpl@1\.0\.0.*清单判定「✅ 宽松」，机器算出「⛔ 不可用」/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-6 清单不存在 → 红，并提示先生成', () => {
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  const check = run(root, ['--check']);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /先跑一次 node scripts\/check-licenses\.mjs 生成/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-7 清单里有 pubspec / cargo 行、这次没扫到 → 不算漂移', () => {
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  run(root);
  // 手工补两行「别的 job 扫的」组件；本介质没有 app/ 与 native/，应被跳过
  const doc = readDoc(root)
    .replace('| a-mit | 1.0.0 | MIT | ✅ 宽松 | node_modules |', [
      '| a-mit | 1.0.0 | MIT | ✅ 宽松 | node_modules |',
      '| flutter_only_pkg | 3.2.1 | BSD-3-Clause | ✅ 宽松 | pubspec |',
      '| png | 0.17.16 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |',
    ].join('\n'));
  fs.writeFileSync(docPath(root), doc, 'utf8');
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /2 行本次没扫到/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-8 GPL 组件即使登记在清单里也照旧红（政策线不能被漂移检查取代）', () => {
  const root = makeRoot();
  addPkg(root, 'a-gpl', '1.0.0', 'GPL-3.0');
  const gen = run(root);
  assert.equal(gen.status, 1, '生成模式遇到 GPL 就该红');
  const check = run(root, ['--check']);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /不能随包分发/);
  assert.match(check.stderr, /a-gpl@1\.0\.0/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-9 未声明许可证 → 未知，红', () => {
  const root = makeRoot();
  addPkg(root, 'a-nolicense', '0.0.1', undefined);
  run(root);
  const check = run(root, ['--check']);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /a-nolicense@0\.0\.1 — 未声明/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-11 嵌套 node_modules 里的包也要扫到（提升结果随平台变）', () => {
  // npm 的提升结果不固定：同一个包在 Windows 上可能嵌在某个依赖下面，到 Linux
  // 上被提升到顶层。只扫顶层就会把 Linux 上被提升的那份当“新依赖”，假红。
  const root = makeRoot();
  addPkg(root, 'a-outer', '1.0.0', 'MIT');
  addPkg(root, 'b-inner', '2.0.0', 'ISC', {}, path.join('a-outer', 'node_modules'));
  run(root);
  const doc = readDoc(root);
  assert.match(doc, /\| b-inner \| 2\.0\.0 \| ISC \|/);
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-12 平台专用包（os/cpu 声明）不在清单里 → 只提示，不算错', () => {
  const root = makeRoot();
  addPkg(root, 'a-mit', '1.0.0', 'MIT');
  run(root);
  // Linux 上装到的是 canvas-linux，而清单是在 Windows 上生成的（只有 canvas-win32）
  addPkg(root, 'canvas-linux-x64-gnu', '0.1.80', 'MIT', { os: ['linux'], cpu: ['x64'] });
  const check = run(root, ['--check']);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /平台专用包只在本系统装有/);
  assert.match(check.stdout, /canvas-linux-x64-gnu@0\.1\.80/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CL-10 --root 缺参数时明确报错，不静默扫仓库', () => {
  const bad = spawnSync(process.execPath, [GUARD, '--root', '--check'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--root 后面要跟一个目录/);
});

const failed = results.filter((r) => !r.ok);
console.log(`\ncheck-licenses: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
