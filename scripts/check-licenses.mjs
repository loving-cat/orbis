#!/usr/bin/env node
/**
 * 第三方组件许可证清单（规格 §14.2）。
 *
 *   node scripts/check-licenses.mjs          # 重新生成 docs/LICENSES.md 并检查
 *   node scripts/check-licenses.mjs --check  # 只检查，不写文件（CI 用）
 *   node scripts/check-licenses.mjs --root <dir>   # 换根目录（自测用）
 *
 * ## `--check` 到底查什么
 *
 * 两件事，缺一不可：
 *
 *   1. **政策**：这次扫到的组件里不许有 GPL/AGPL/未声明许可证。
 *   2. **漂移**：这次扫到的每个组件，都必须在 `docs/LICENSES.md` 里有一行，
 *      且许可证与判定跟机器上读出来的一致。
 *
 * 版本号**不参与判定**：仓库有意不提交 `server/package-lock.json`，CI 装到的补丁
 * 版本本来就会浮动，按版本严比只会假红。版本不同只提示重新生成（见 `rowKey`）。
 *
 * 第 2 条是关键。只做第 1 条的话，加了个依赖忘了重新生成清单，闸门照样绿 ——
 * 清单就慢慢变成一份「去年大概装了什么」的历史文件，而规格 §14.2 要的是
 * 「随包分发的组件都核对过」。
 *
 * 比对是**单向**的：清单里有、这次没扫到的行不算错（CI 各 job 只装一部分依赖，
 * `--omit=dev` 的 server job 看不到 devDependencies，Flutter/Rust 另在别的 job）。
 * 反过来「机器上有、清单里没有」一定要红 —— 那才是漏登记。
 *
 * ## 为什么要有这个
 *
 * §14.2 要求：内置/随包分发的组件必须核对**锁文件、安装及打包清单、许可证义务
 * 和来源**，未核实的不得列为已选型内置依赖。而仓库里此前只有根 `LICENSE` ——
 * 也就是说"我们随包发了什么、它们的许可证允许我们这么发吗"，一个字都没有。
 *
 * 这件事不能靠"我记得都是 MIT"。所以做成脚本：**从真的装了什么读**，
 * 而不是从我们以为装了什么写。
 *
 * ## 判定规则
 *
 * | 判定 | 许可证 | 处置 |
 * |---|---|---|
 * | ✅ 宽松 | MIT / ISC / Apache-2.0 / BSD-2/3 / 0BSD / Unlicense / CC0 / PSF-2.0 | 可以用 |
 * | ⚠️ 需复核 | LGPL / MPL / EPL / CC-BY / 复合表达式 | 需要人看一眼（动态链接、修改义务） |
 * | ⛔ 不可用 | GPL / AGPL / SSPL | 随包分发会传染，必须换掉 |
 * | ❓ 未知 | 读不到 license 字段 / 目录里没有 LICENSE | 当成不可用 |
 *
 * ## 它读哪里
 *
 *   · `server/package.json` 的 dependencies → `server/node_modules/<name>/package.json`
 *   · `app/pubspec.lock` → `.dart_tool/package_config.json` 里的 rootUri →
 *     那个包里找 `LICENSE*`
 *
 * 不读 transitive 的 transitive？读。`node_modules` 里所有包都列出来，
 * 因为随包发布的是它们全部。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return null;
  const value = process.argv[i + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} 后面要跟一个目录`);
  return value;
}

const ROOT = path.resolve(argValue('--root') ?? path.join(import.meta.dirname, '..'));
const OUT = path.join(ROOT, 'docs', 'LICENSES.md');
const checkOnly = process.argv.includes('--check');

/** 许可证文本 → 判定。宁可把不确定的算"需复核"，也不要放宽。 */
const VERDICT_RULES = [
  { verdict: '⛔ 不可用', re: /\b(A?GPL|SSPL)\b|GNU (Affero )?General Public/i },
  { verdict: '⚠️ 需复核', re: /\b(L?GPL|MPL|EPL|CDDL|CC-BY|Artistic)\b/i },
  // 只写 "BSD" 的：可能是 4-clause（带广告条款），所以算需复核而不是宽松
  { verdict: '⚠️ 需复核', re: /^BSD$/i },
  {
    verdict: '✅ 宽松',
    // PSF-2.0 / Python-2.0 是 Python 软件基金会的宽松许可（OSI 认证，允许商用与再分发）。
    // 加它进来是因为 `argparse` 从 1.x 升到 3.x 后许可证字段变成 PSF-2.0 ——
    // 依赖树在没有 lockfile 的情况下本来就会漂，漂来一个标准宽松许可不该让 CI 变红。
    re: /^(MIT|MIT-0|ISC|Apache-2\.0|BSD-[23]-Clause|0BSD|Unlicense|CC0-1\.0|BlueOak-1\.0\.0|Zlib|PSF-2\.0|Python-2\.0|Apache-2\.0 WITH LLVM-exception)$/i,
  },
];

function classify(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { verdict: '❓ 未知', why: '没有 license 字段' };
  // ★ 复合表达式要按**法律含义**算，不能一律取最严：
  //   · `MIT OR GPL-3.0-or-later` —— 我们可以选 MIT，所以是宽松的（取最好）；
  //   · `MIT AND Zlib` —— 两份义务都要满足，取最严。
  //   一律取最严会把双许可包误判成不可用，然后有人为了"过检查"加一条白名单，
  //   那才是真把闸拆了。
  const paren = /^\((.*)\)$/.exec(text);
  const body = paren ? paren[1] : text;
  if (/\s+OR\s+/i.test(body)) {
    const judged = body.split(/\s+OR\s+/i).map((p) => classify(p.trim()));
    const best = judged.find((j) => j.verdict.startsWith('✅')) ?? judged[judged.length - 1];
    return { verdict: best.verdict, why: `双许可（可选其一）：${text}` };
  }
  // ★ Cargo 生态习惯写 `MIT/Apache-2.0`（斜杠 = 「或」）。这是**双许可**，
  //   与 `OR` 同义；不认识它会把一堆标准宽松 crate 判成"未知"，
  //   然后有人为了过检查加白名单 —— 那才是真把闸拆了。
  if (!/\s+(AND|OR)\s+/i.test(body) && /(MIT|Apache-2\.0)\s*\/\s*(MIT|Apache-2\.0)/i.test(body)) {
    const judged = body.split('/').map((part) => classify(part.trim()));
    const best = judged.find((j) => j.verdict.startsWith('✅')) ?? judged[judged.length - 1];
    return { verdict: best.verdict, why: `双许可（斜杠写法）：${text}` };
  }
  if (/\s+AND\s+/i.test(body)) {
    const judged = body.split(/\s+AND\s+/i).map((p) => classify(p.trim()));
    const worst = judged.find((j) => j.verdict.startsWith('⛔'))
      ?? judged.find((j) => j.verdict.startsWith('❓'))
      ?? judged.find((j) => j.verdict.startsWith('⚠'))
      ?? judged[0];
    return { verdict: worst.verdict, why: `多份许可（需同时满足）：${text}` };
  }
  // 到了这里就只剩单个标识符：按规则判（**不能再调 classify**，否则自递归）
  for (const r of VERDICT_RULES) {
    if (r.re.test(body)) return { verdict: r.verdict, why: '' };
  }
  return { verdict: '❓ 未知', why: `认不出的许可证：${text}` };
}

/** 读一个包的许可证：先看 package.json，再看目录里的 LICENSE 文件。 */
function readNodePackage(dir, name) {
  const pkgFile = path.join(dir, 'package.json');
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  } catch {
    return { name, version: '?', license: '', source: 'package.json 读不出来' };
  }
  let license = pkg.license ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l?.type ?? l).join(' OR ') : '');
  if (!license) {
    // 老包可能只有 LICENSE 文件，没有字段
    try {
      const files = fs.readdirSync(dir).filter((f) => /^licen[cs]e/i.test(f));
      if (files.length) {
        const text = fs.readFileSync(path.join(dir, files[0]), 'utf8').slice(0, 4000);
        if (/MIT License/i.test(text)) license = 'MIT';
        else if (/Apache License/i.test(text)) license = 'Apache-2.0';
        else if (/BSD 3-Clause/i.test(text)) license = 'BSD-3-Clause';
        else if (/BSD 2-Clause/i.test(text)) license = 'BSD-2-Clause';
        else if (/ISC/i.test(text)) license = 'ISC';
        else if (/GNU (Affero )?General Public License/i.test(text)) license = /Affero/.test(text) ? 'AGPL' : 'GPL';
        else if (/Lesser General Public License/i.test(text)) license = 'LGPL';
      }
    } catch { /* 读不到就是未知 */ }
  }
  return {
    name,
    version: String(pkg.version ?? '?'),
    license: String(license ?? ''),
    source: 'node_modules',
    // 平台专用包（可选依赖里的预编译二进制）：`os` / `cpu` 是 npm 官方的平台声明。
    // 清单只会在当前这台机器上生成，别的系统装到的就是另一套（如 canvas-win32 vs canvas-linux）。
    // 所以“清单里没有”对这类包不能算错，只能提示。
    platformSpecific: Array.isArray(pkg.os) || Array.isArray(pkg.cpu),
  };
}

function nodePackages() {
  const root = path.join(ROOT, 'server', 'node_modules');
  if (!fs.existsSync(root)) return { missing: true, list: [] };
  const list = [];
  const seen = new Set(); // name@version
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { return; }
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      const full = path.join(dir, entry);
      if (entry.startsWith('@')) {
        let subs = [];
        try { subs = fs.readdirSync(full); } catch { continue; }
        for (const sub of subs) {
          if (sub.startsWith('.')) continue;
          collect(path.join(full, sub), `${entry}/${sub}`);
        }
        continue;
      }
      collect(full, entry);
    }
  };
  const collect = (dir, name) => {
    let stat;
    try { stat = fs.lstatSync(dir); } catch { return; }
    // 符号链接（npm link / workspaces）不跟：会绕圈，而且指向的是仓库外的东西。
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    const pkg = readNodePackage(dir, name);
    const key = `${pkg.name}@${pkg.version}`;
    if (!seen.has(key)) { seen.add(key); list.push(pkg); }
    // ★ 嵌套的 node_modules 也要扫：npm 的提升结果随平台/已装集而变，
    //   只看顶层的话，Windows 上被嵌在里面的包到 Linux 上被提升到顶层，
    //   就会被当成“新依赖”（2026-12-03 CI 实际发生过：7 个 @stablelib/*）。
    const nested = path.join(dir, 'node_modules');
    if (fs.existsSync(nested)) walk(nested);
  };
  walk(root);
  return { missing: false, list };
}

function flutterPackages() {
  const lockFile = path.join(ROOT, 'app', 'pubspec.lock');
  const cfgFile = path.join(ROOT, 'app', '.dart_tool', 'package_config.json');
  // 只有 lock 不够：没有 package_config 就找不到包的目录，读不到 LICENSE。
  // 那样每条都会变成「未声明」，在 CI 上（server job 没跑 pub get）必然假红 ——
  // 跟 Rust 那侧的判断同理：看不到源码就诚实地报“没扫到”，不要假装读过。
  if (!fs.existsSync(lockFile) || !fs.existsSync(cfgFile)) return { missing: true, list: [] };
  let versions = new Map();
  const sources = new Map();
  try {
    const lock = fs.readFileSync(lockFile, 'utf8');
    // pubspec.lock 是 YAML。★ 必须容忍 CRLF：这个文件在 Windows 工作区是 CRLF，
    // 以前正则是写死的 `\n`，结果本机扫出来 0 个 Dart 包（清单里一个 pubspec 行
    // 都没有），而 Linux 上是 LF 又能扫到 —— 两边对不上，闸门假红。
    // 按行扫，不拿一个跨行正则去猜。
    let current = null;
    let currentSource = '';
    for (const raw of lock.split(/\r?\n/)) {
      const pkg = /^ {2}([a-z0-9_]+):\s*$/.exec(raw);
      if (pkg) { current = pkg[1]; currentSource = ''; continue; }
      const src = /^ {4}source:\s*(\S+)\s*$/.exec(raw);
      if (src && current) { currentSource = src[1]; continue; }
      const ver = /^ {4}version:\s*"?([^"\s]+)"?\s*$/.exec(raw);
      if (ver && current) {
        versions.set(current, ver[1]);
        sources.set(current, currentSource);
        current = null;
      }
    }
  } catch { /* 解析不了就只有名字 */ }

  let roots = new Map();
  if (fs.existsSync(cfgFile)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      for (const p of cfg.packages ?? []) {
        if (!p?.rootUri) continue;
        const dir = p.rootUri.startsWith('file://')
          ? decodeURIComponent(new URL(p.rootUri).pathname).replace(/^\/([A-Za-z]:)/, '$1')
          : path.resolve(ROOT, 'app', '.dart_tool', p.rootUri);
        roots.set(String(p.name), dir);
      }
    } catch { /* 没有 package_config 就只列版本 */ }
  }

  const list = [];
  for (const [name, version] of versions) {
    // SDK 自带的包（`source: sdk`，版本一律 0.0.0）不是随包分发的第三方组件：
    // 它们没有独立的 LICENSE，硬算成「未声明」只会让闸门假红。
    if (name === 'flutter' || name === 'sky_engine' || sources.get(name) === 'sdk') continue;
    const dir = roots.get(name);
    let license = '';
    if (dir && fs.existsSync(dir)) {
      try {
        const file = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
        if (file) {
          const text = fs.readFileSync(path.join(dir, file), 'utf8').slice(0, 4000);
          if (/MIT/i.test(text)) license = 'MIT';
          else if (/Apache License/i.test(text)) license = 'Apache-2.0';
          else if (/BSD 3-Clause/i.test(text)) license = 'BSD-3-Clause';
          else if (/BSD 2-Clause|Redistribution and use in source and binary/i.test(text)) license = 'BSD-2-Clause';
          else if (/ISC/i.test(text)) license = 'ISC';
          else if (/GNU (Affero )?General Public License/i.test(text)) license = /Affero/.test(text) ? 'AGPL' : 'GPL';
          else if (/Lesser General Public License/i.test(text)) license = 'LGPL';
        }
      } catch { /* 未知 */ }
    }
    // `unverified`：包目录都不在（没 pub get 过）—— 读不到许可证，不等于没声明。
    // check 模式下这些行跳过，生成模式照实写「未声明」。
    list.push({ name, version: String(version), license, source: 'pubspec', unverified: !dir });
  }
  return { missing: false, list };
}


/**
 * 原生（Rust）依赖。
 *
 * ## 为什么要单独扫
 *
 * 这份清单以前只覆盖 `node_modules` 与 `pubspec.lock` —— 而阶段 B 起
 * `orbis-desktop-win` 多了一个直接依赖（`png`，MIT OR Apache-2.0）。
 * 一个"随包分发"的许可证清单漏掉它，等于清单在撒谎。
 *
 * 数据源：`native/<crate>/Cargo.lock` 拿名字与版本，
 * `~/.cargo/registry` 里对应 crate 的 `Cargo.toml` 拿 license 字段。
 * 拿不到（没编译过）就明确标「未扫描」，不假装知道。
 *
 * ★ registry 不存在时直接当「没扫到」，**不能**把那些行的许可证写成「未声明」：
 *   CI 上永远没有 `~/.cargo/registry`（除非刚 cargo build 过），那样会把 33 个
 *   标准宽松 crate 全判成「❓ 未知」—— 闸门在 CI 上必然假红，然后就会有人加白名单
 *   把它拆掉。而清单本身是本机生成的，那 33 行真信息不能在 CI 上被覆盖掉。
 */
function rustPackages() {
  const out = { list: [], missing: false };
  const nativeDir = path.join(ROOT, 'native');
  const registry = path.join(os.homedir(), '.cargo', 'registry', 'src');
  if (!fs.existsSync(registry)) {
    out.missing = true;
    return out;
  }
  let crates = [];
  try {
    crates = fs.readdirSync(nativeDir).filter((d) => fs.existsSync(path.join(nativeDir, d, 'Cargo.lock')));
  } catch {
    out.missing = true;
    return out;
  }
  if (!crates.length) {
    out.missing = true;
    return out;
  }
  for (const crate of crates) {
    const lock = fs.readFileSync(path.join(nativeDir, crate, 'Cargo.lock'), 'utf8');
    const blocks = lock.split('[[package]]').slice(1);
    for (const block of blocks) {
      const name = /name = "([^"]+)"/.exec(block)?.[1];
      const version = /version = "([^"]+)"/.exec(block)?.[1];
      if (!name || !version) continue;
      // 只有工作区自己的 crate 一定在仓库里；其它去 registry 找
      let license = '';
      const localManifest = path.join(nativeDir, crate, 'Cargo.toml');
      if (name === crate && fs.existsSync(localManifest)) {
        license = /^license\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(localManifest, 'utf8'))?.[1] ?? '';
      }
      if (!license && registry && fs.existsSync(registry)) {
        try {
          for (const host of fs.readdirSync(registry)) {
            const p = path.join(registry, host, `${name}-${version}`, 'Cargo.toml');
            if (fs.existsSync(p)) {
              license = /^license\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(p, 'utf8'))?.[1] ?? '';
              break;
            }
          }
        } catch { /* 读不到就当未声明，由判定规则兜住 */ }
      }
      // `unverified` = 我们没拿到它的源码，所以「没读到 license」不等于「没声明 license」。
      // 这句区分很重要：check 模式（CI）下这些行只能跳过，不能判成❓未知（否则假红）。
      out.list.push({ name, version, license, source: `cargo (${crate})`, unverified: !license });
    }
  }
  return out;
}

// ---------------------------------------------------------------- 漂移对照

/** `docs/LICENSES.md` 的「全量清单」表读成结构化行（其它表都是 3 列，会被跳过）。 */
function parseDocRows(text) {
  const rows = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const body = line.endsWith('|') ? line.slice(1, -1) : line.slice(1);
    const cells = body.split('|').map((c) => c.trim());
    if (cells.length !== 5) continue;
    const [name, version, license, verdict, source] = cells;
    if (!name || name === '组件' || /^-{3,}$/.test(name)) continue;
    rows.push({
      name, version,
      license: license === '(未声明)' ? '' : license,
      verdict, source,
    });
  }
  return rows;
}

/** 行的身份：同名包可以同时存在于 node_modules 与 pubspec，所以来源算在键里。
 *  **版本不进键** —— 仓库有意不提交 `server/package-lock.json`，CI 的 `npm install`
 *  装到哪个补丁版本来就不固定。拿版本当硬约束的话，闸门会在某个不相干的上游
 *  发版后开始天天红，然后就没人看它了。许可证变了才是真问题，那个照旧比。
 */
const rowKey = (r) => `${r.name}|${r.source}`;

/** 一个来源是否本次真的扫到了（没扫到的那部分只能跳过，不能当成错）。 */
function sourceScanned(source, missing) {
  if (source === 'node_modules') return !missing.node;
  if (source === 'pubspec') return !missing.dart;
  if (source.startsWith('cargo')) return !missing.rust;
  return false;
}

/**
 * 直接依赖的名字。
 *
 * 为什么要它：`server/package-lock.json` 有意不入库，于是“这次装到了哪些**传递**
 * 依赖”根本不确定 —— 同一份 package.json，今天和下周装出来的树不一样（实测：
 * CI 里多出一整棵 @stablelib/*，本机 `npm install` 却报 up to date）。
 * 那不是谁忘了改清单，是上游飘了。
 *
 * 所以“清单里没有”要分两种：
 *   · 直接依赖（package.json 里写着的）—— 开发者加的，漏登记就是真错；
 *   · 传递依赖 —— 只提示，否则闸门会被上游发版拖成永久红。
 */
function directDependencyNames() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'package.json'), 'utf8'));
    return new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]);
  } catch {
    return new Set();
  }
}

/**
 * 版本是否确定。
 *
 * `pubspec.lock` / `Cargo.lock` 都入库 —— 装的就是锁里那版，清单没登记这个版本
 * 就是漏了（真错）。`server/package-lock.json` 有意不入库，`npm install` 装到哪个
 * 补丁版本本来就不固定 —— node_modules 的版本差异只提示，不当错。
 */
const versionDeterministic = (source) => source !== 'node_modules';

/**
 * 机器上扫到的 `rows` 对照清单里的 `docRows`。
 *
 * 返回 `{ missing, mismatch, stale, unchecked }`：
 *   · `missing`    机器上有、清单里没登记（新依赖忘了重新生成，或版本没登记）；
 *   · `mismatch`   同一版本，但许可证或判定不一致（换了许可证 / 手改放宽）；
 *   · `stale`      版本不同且来源不确定（node_modules）—— **不算错**，只提醒；
 *   · `optional`   平台专用包（可选依赖的预编译二进制）不在清单里 —— 别的系统的清单
 *                  本就不可能列全，只提示；
 *   · `transitive` 传递依赖不在清单里 —— 没 lockfile 时集合不确定，只提示；
 *   · `unchecked`  清单里有、这次没扫到 —— 也不算错，但要报出来。
 */
function diffAgainstDoc(rows, docRows, missing = {}, direct = new Set()) {
  // 同一 name|source 可能有多版本同时存在（Cargo.lock 里 miniz_oxide 就同时有
  // 0.8.9 与 0.9.1）。所以清单那侧存成集合，而不是单值。
  const docPairs = new Map(); // key → Set<license\0verdict>
  const docVersions = new Map();
  for (const r of docRows) {
    const key = rowKey(r);
    if (!docPairs.has(key)) docPairs.set(key, new Set());
    docPairs.get(key).add(`${r.license}\u0000${r.verdict}`);
    if (!docVersions.has(key)) docVersions.set(key, new Set());
    docVersions.get(key).add(r.version);
  }
  const missingRows = [];
  const mismatch = [];
  const stale = [];
  const optional = [];
  const transitive = [];
  const seen = new Set();
  for (const row of rows) {
    const key = rowKey(row);
    seen.add(key);
    const pairs = docPairs.get(key);
    if (!pairs) {
      if (row.platformSpecific) {
        // 平台专用包（`os`/`cpu`）：Windows 的清单里不会有 canvas-linux，反之亦然。
        optional.push(row);
      } else if (row.source === 'node_modules' && !direct.has(row.name)) {
        transitive.push(row);
      } else {
        missingRows.push(row);
      }
      continue;
    }
    const versions = docVersions.get(key);
    if (!versions.has(row.version)) {
      if (versionDeterministic(row.source)) {
        // 锁文件里就是这一版：清单没登记 = 漏了
        missingRows.push(row);
        continue;
      }
      // node_modules：版本浮动是常态。许可证揟带着比一下，变了写进提示，
      // 但不当硬错误 —— 否则上游发个补丁版就能把主干弄红。
      const docText = [...pairs].map((p) => p.split('\u0000').map((x) => x || '未声明').join(' / ')).join('；');
      const label = `${row.name}（${row.source}）：清单 ${[...versions].join('/')} → 机器 ${row.version}`;
      const same = pairs.has(`${row.license}\u0000${row.verdict}`);
      stale.push(same ? label : `${label}，许可证也变了（清单 ${docText}，机器 ${row.license || '未声明'}）`);
      continue;
    }
    if (!pairs.has(`${row.license}\u0000${row.verdict}`)) {
      const [docLic, docVerdict] = [...pairs][0].split('\u0000');
      if (docLic !== row.license) {
        mismatch.push(`${row.name}@${row.version}（${row.source}）：清单写「${docLic || '未声明'}」，机器读到「${row.license || '未声明'}」`);
      } else {
        mismatch.push(`${row.name}@${row.version}（${row.source}）：清单判定「${docVerdict}」，机器算出「${row.verdict}」`);
      }
    }
  }
  const unchecked = docRows.filter((r) => !seen.has(rowKey(r)) && !sourceScanned(r.source, missing));
  return { missing: missingRows, mismatch, stale, optional, transitive, unchecked };
}

// ---------------------------------------------------------------- 汇总
const node = nodePackages();
const dart = flutterPackages();
const rust = rustPackages();
// check 模式丢掉「没拿到源码」的行（Rust 的 crate / 未 pub get 的 Dart 包）：
// 那不是「未声明许可证」，是我们看不到。生成模式保留它们（照实写❓，不假装核过）。
const allPackages = [...node.list, ...dart.list, ...rust.list];
const scanned = allPackages.filter((p) => !(checkOnly && p.unverified));
const skippedUnverified = allPackages.length - scanned.length;
const rows = scanned.map((p) => ({ ...p, ...classify(p.license) }));
rows.sort((a, b) => a.name.localeCompare(b.name));

// `--check`：清单必须跟机器对得上（单向比对，见文件头说明）。
let drift = { missing: [], mismatch: [], stale: [], optional: [], transitive: [], unchecked: [] };
if (checkOnly) {
  if (!fs.existsSync(OUT)) {
    console.error(`\n✗ 找不到 ${path.relative(process.cwd(), OUT) || OUT}：先跑一次 node scripts/check-licenses.mjs 生成`);
    process.exit(1);
  }
  drift = diffAgainstDoc(
    rows,
    parseDocRows(fs.readFileSync(OUT, 'utf8')),
    {
      node: node.missing,
      dart: dart.missing || (checkOnly && dart.list.some((p) => p.unverified)),
      rust: rust.missing || (checkOnly && rust.list.some((p) => p.unverified)),
    },
    directDependencyNames(),
  );
}

const counts = new Map();
for (const r of rows) counts.set(r.verdict, (counts.get(r.verdict) ?? 0) + 1);

const bad = rows.filter((r) => r.verdict.startsWith('⛔'));
const unknown = rows.filter((r) => r.verdict.startsWith('❓'));
const review = rows.filter((r) => r.verdict.startsWith('⚠'));

const lines = [
  '# 第三方组件许可证清单',
  '',
  '> 由 `node scripts/check-licenses.mjs` 生成，**不要手改**。',
  '> 来源是"真的装在机器上的东西"（`server/node_modules`、`app/.dart_tool`、`native/*/Cargo.lock`），',
  '> 不是手写的依赖列表 —— 规格 §14.2 要求核对的是锁文件与打包清单，不是记忆。',
  '',
  `生成时间：${new Date().toISOString().slice(0, 10)}　｜　`
    + `共 ${rows.length} 个组件：`
    + [...counts].map(([k, v]) => `${k} ${v}`).join('　'),
  '',
  '## 判定规则',
  '',
  '| 判定 | 包含 | 处置 |',
  '|---|---|---|',
  '| ✅ 宽松 | MIT / ISC / Apache-2.0 / BSD / 0BSD / Unlicense / CC0 / PSF-2.0 | 可以随包分发 |',
  '| ⚠️ 需复核 | LGPL / MPL / EPL / CDDL / CC-BY / 复合表达式 | 人看一眼：动态链接、修改义务、署名要求 |',
  '| ⛔ 不可用 | GPL / AGPL / SSPL | 随包分发会传染，必须换掉 |',
  '| ❓ 未知 | 读不到 license 字段，目录里也没 LICENSE | 当成不可用，直到核实 |',
  '',
];

if (bad.length || unknown.length) {
  lines.push('## ⛔ 需要处理', '');
  for (const r of [...bad, ...unknown]) {
    lines.push(`- **${r.name}@${r.version}** — ${r.verdict}（${r.license || '未声明'}）`);
  }
  lines.push('');
}
if (review.length) {
  lines.push('## ⚠️ 需复核', '');
  for (const r of review) lines.push(`- **${r.name}@${r.version}** — ${r.license}`);
  lines.push('');
}

lines.push('## 全量清单', '', '| 组件 | 版本 | 许可证 | 判定 | 来源 |', '|---|---|---|---|---|');
for (const r of rows) {
  lines.push(`| ${r.name} | ${r.version} | ${r.license || '(未声明)'} | ${r.verdict} | ${r.source} |`);
}
lines.push('');

if (node.missing) lines.push('> ⚠ `server/node_modules` 不存在：Node 部分没扫到（先 `npm install`）。', '');
if (dart.missing) lines.push('> ⚠ `app/pubspec.lock` 不存在：Flutter 部分没扫到。', '');
if (rust.missing) lines.push('> ⚠ `native/*/Cargo.lock` 或 `~/.cargo/registry` 不存在：Rust 部分没扫到（先 `cargo build`）。', '');

if (!checkOnly) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, lines.join('\n'), 'utf8');
  console.log(`✓ 已生成 ${path.relative(ROOT, OUT)}：${rows.length} 个组件`);
}

const summary = [...counts].map(([k, v]) => `${k} ${v}`).join('　');
console.log(`   ${summary}`);

if (drift.unchecked.length) {
  console.log(`   （清单里有 ${drift.unchecked.length} 行本次没扫到：对应依赖没装，跳过）`);
}
if (drift.stale.length) {
  console.log(`   （${drift.stale.length} 个组件版本与清单不同：不算错，方便时重新生成一下清单）`);
  // 版本浮动不红，但「许可证也跟着变了」必须看得见 —— 那是人该看一眼的信号。
  for (const line of drift.stale.filter((l) => l.includes('许可证也变了'))) {
    console.log(`     · ${line}`);
  }
}
if (drift.optional.length) {
  console.log(`   （${drift.optional.length} 个平台专用包只在本系统装有：别的系统清单里列不到，不算错）`);
  for (const row of drift.optional) console.log(`     · ${row.name}@${row.version}（${row.license || '未声明'}）`);
}
if (drift.transitive.length) {
  console.log(`   （${drift.transitive.length} 个传递依赖清单里没有：没有入 lockfile，装的集合本来就不固定，不算错）`);
  for (const row of drift.transitive.slice(0, 10)) console.log(`     · ${row.name}@${row.version}（${row.license || '未声明'}）`);
  if (drift.transitive.length > 10) console.log(`     · …还有 ${drift.transitive.length - 10} 个`);
}
if (skippedUnverified) {
  console.log(`   （${skippedUnverified} 个组件本机没有源码：许可证未核对，不算错）`);
}

const driftProblems = [];
for (const row of drift.missing) {
  driftProblems.push(`清单里没有 ${row.name}@${row.version}（${row.source}，${row.license || '未声明'}）`);
}
for (const line of drift.mismatch) driftProblems.push(`不一致：${line}`);

if (bad.length || unknown.length) {
  console.error(`\n✗ 有 ${bad.length + unknown.length} 个组件不能随包分发（GPL/AGPL/未知）：`);
  for (const r of [...bad, ...unknown]) console.error(`  · ${r.name}@${r.version} — ${r.license || '未声明'}`);
  console.error('\n修法：换掉它，或者在 docs/LICENSES.md 里写明为什么可以用（并在这里加白名单）。');
}

if (driftProblems.length) {
  console.error(`\n✗ 清单与机器对不上（${driftProblems.length} 处）：`);
  for (const line of driftProblems) console.error(`  · ${line}`);
  console.error('\n修法：node scripts/check-licenses.mjs（重新生成清单，再把它提交）。');
}

if (bad.length || unknown.length || driftProblems.length) process.exit(1);
console.log('✓ 许可证检查通过：没有 GPL/AGPL/未声明许可证的组件，清单与机器一致');
