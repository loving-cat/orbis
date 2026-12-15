/**
 * 文件体积棘轮。只读工作树与本地 Git 对象，不写盘。
 *
 *   node scripts/check-style.mjs            # 接入点在这里，本文件不单独跑
 *   node scripts/check-style.mjs --tighten-ratchet   # 只收紧名单
 *
 * ## 为什么要有它
 *
 * 仓库里已经有两个行数预算：`pi-runner.js` <= 850、`runner/*.js` <= 1350。
 * 但那只守住了 runner 那一层 —— 别处的文件可以随便长：
 * `app/lib/app_state.dart` 已经四千多行，`server/src/store.js` 四千行。
 * 这种文件不是“一时写长了”，是**每次都能再塞一点**：新功能放进去最省事，
 * 于是没人拆得动它，改一行要读四千行。
 *
 * 所以这里用棘轮而不是一刀切上限：
 *   · 新文件 <= 500 行 —— 不许再制造新的超大文件；
 *   · 历史大文件同时受名单和基准实际行数约束，不能消费历史上限里的余量；
 *   · 名单内文件降到 450 行及以下才移出。
 *
 * ## 为什么判定逻辑单独成文件
 *
 * `check-style.mjs` 是顶层面板脚本（一 import 就执行），没法单测。
 * 这三个函数只吃入参、只吐结果，`scripts/tests/check-style-test.mjs` 直接调。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 与 `pi-runner` / `runner/*.js` 的行数预算同一口径：按行切，不看最后有没有换行符。 */
export function countLines(text) {
  return String(text ?? '').split(/\r?\n/).length;
}

/** 扫描范围固定：只盯运行时代码，测试与文档不参与（它们本来就该长）。 */
const SCAN_ROOTS = Object.freeze([
  ['server/src', '.js'],
  ['app/lib', '.dart'],
]);

/** runner 另有固定预算。对比历史时也要防止旧模块反弹或新模块超过 500 行。 */
function isRunner(rel) {
  return rel === 'server/src/pi-runner.js' || /^server\/src\/runner\/[^/]+\.js$/.test(rel);
}

/** 一次批量读基准 blob。用字节长度切分，避免 UTF-8 注释和末行换行影响计数。 */
function readBaseLines(root, ref, files) {
  const git = (args, input) => execFileSync('git', args, {
    cwd: root, input, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  });
  const commit = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString().trim();
  const batch = git(['cat-file', '--batch'], files.map((rel) => `${commit}:${rel}\n`).join(''));
  const counts = new Map();
  let pos = 0;
  for (const rel of files) {
    const end = batch.indexOf(10, pos);
    if (end === -1) throw new Error(`缺少 ${rel} 的 Git 对象`);
    const header = batch.toString('utf8', pos, end);
    pos = end + 1;
    if (header.endsWith(' missing')) {
      counts.set(rel, 0);
      continue;
    }
    const match = /^[a-f0-9]+ blob (\d+)$/.exec(header);
    if (!match) throw new Error(`无法读取 ${rel} 的基准内容`);
    const next = pos + Number(match[1]);
    if (batch[next] !== 10) throw new Error(`${rel} 的 Git 对象不完整`);
    counts.set(rel, countLines(batch.toString('utf8', pos, next)));
    pos = next + 1;
  }
  return counts;
}

function walk(root, rel, ext, out) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (err) {
    // 只吞“这个目录不存在/不是目录”（裁剪过的检出、被删掉的子树）。
    // 其它错误（EACCES、EBUSY、路径过长…）必须往外抛：静默返回空列表会让
    // 整个扫描变成“0 个文件”，结果是所有登记条目一起被报成幽灵路径 ——
    // 真原因（读不了目录）反而看不到。
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return out;
    throw err;
  }
  for (const entry of entries) {
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) walk(root, child, ext, out);
    else if (entry.isFile() && entry.name.endsWith(ext)) out.push(child);
  }
  return out;
}

/** 扫描范围内的全部文件，posix 相对路径、字典序。内部用，不对外导出（对外只有上面三个函数）。 */
function scanFiles(root) {
  const files = [];
  for (const [dir, ext] of SCAN_ROOTS) walk(root, dir, ext, files);
  // 纯文案词典的行数只反映词条数量。
  return files.filter((rel) => !/^app\/lib\/l10n\/strings\/[^/]+\.dart$/.test(rel)).sort();
}

/**
 * 算法上限（收紧时用）。
 *
 * 取 `min(名单上限, 这个值)` —— 所以收紧**永远不会上调**：名单里如果已经是
 * 更低的数（有人手工压过），就保持那个更低的数。
 */
function limitFor(lines) {
  if (lines >= 2000) return lines + 20;
  return Math.ceil((lines + 20) / 25) * 25;
}

function entriesOf(ratchet) {
  const raw = ratchet?.entries;
  return raw && typeof raw === 'object' ? raw : {};
}

/**
 * 检查：
 *
 *   规则 A：不在名单里的文件超过 `maxNewLines` → 判红（别再养成大文件）；
 *   规则 B：同时检查名单上限和基准提交里的真实行数，以较小值为准。
 *   规则 C：名单里的路径不存在 → 判红（名单在撒谎）；
 *           名单里的文件已降到 `floor` 及以下 → 只提示；`strictRatchet` 时判红。
 *
 * 返回 `{ problems, hints, entries }`。`entries` 是本次扫到的文件（带 lines/limit），
 * 给调用方做统计，不参与判定。
 */
export function checkFileSizes({
  root,
  ratchet,
  maxNewLines = 500,
  floor = 450,
  strictRatchet = false,
  baseRef = fs.existsSync(path.join(root, '.git')) ? 'HEAD' : null,
  baseLines = null,
} = {}) {
  const problems = [];
  const hints = [];
  const limits = entriesOf(ratchet);
  const entries = [];
  const seen = new Set();

  const files = scanFiles(root);
  if (baseLines === null && baseRef !== null) {
    try {
      baseLines = readBaseLines(root, baseRef, files.filter((rel) => Object.hasOwn(limits, rel) || isRunner(rel)));
    } catch (err) {
      problems.push(`读取体积基准 ${baseRef} 失败，请确认本地有该提交（${err.message}）`);
    }
  }

  for (const rel of files) {
    let lines;
    try {
      lines = countLines(fs.readFileSync(path.join(root, rel), 'utf8'));
    } catch (err) {
      problems.push(`无法统计文件行数：${rel}（${err.message}）`);
      continue;
    }
    const limit = Object.prototype.hasOwnProperty.call(limits, rel) ? limits[rel] : null;
    seen.add(rel);
    entries.push({ path: rel, lines, limit });

    const previous = baseLines?.get(rel);
    const runner = isRunner(rel);
    const historicalRunner = runner && (previous === undefined || previous > maxNewLines);
    if ((limit === null && !historicalRunner) || previous === 0) {
      if (lines > maxNewLines) {
        problems.push(
          `新文件超出体积上限：${rel}（${lines} > ${maxNewLines}）`
            + ' —— 把逻辑拆成独立模块再注册，不要让它长成下一个泥球',
        );
      }
      continue;
    }

    if (previous !== undefined && lines > previous) {
      problems.push(`历史大文件净增长：${rel}（${lines} > ${previous}），请将新增逻辑拆到独立模块`);
    }
    if (limit === null) continue;
    if (lines > limit) {
      problems.push(
        `超出体积棘轮：${rel}（${lines} > ${limit}）`
          + ' —— 历史大文件只降不升，新逻辑放进新模块；确实要抬上限，按 scripts/file-size-ratchet.json 头部的 ratchet-raise 规则走',
      );
    }
    if (lines <= floor) {
      const text = `可移出体积棘轮：${rel}（${lines} <= ${floor}）`;
      if (strictRatchet) {
        problems.push(`${text} —— 已经降到移出线以下了，把它从名单里摘掉（node scripts/check-style.mjs --tighten-ratchet）`);
      } else {
        hints.push(text);
      }
    }
  }

  // 规则 C 的另一半：名单里还留着已经不存在的路径。
  for (const rel of Object.keys(limits).sort()) {
    if (seen.has(rel)) continue;
    let exists = false;
    try {
      exists = fs.statSync(path.join(root, rel)).isFile();
    } catch {
      exists = false;
    }
    if (!exists) {
      problems.push(
        `体积棘轮里有不存在的路径：${rel} —— 删掉这一条（node scripts/check-style.mjs --tighten-ratchet）`,
      );
    }
  }

  return { problems, hints, entries };
}

/**
 * 收紧名单：只降不升，不做任何加法。
 *
 *   · 已删除的路径 → 摘掉；
 *   · 已降到 `floor` 及以下 → 摘掉（留在这里只会阻塞未来的小改动）；
 *   · 其余 → 上限取 `min(旧上限, 算法上限)`。
 *
 * 返回新对象（保持 `_comment` 等其它字段、entries 字典序），**不写盘**。
 * 写回与换行符由调用方负责（check-style.mjs 会保持 CRLF）。
 */
export function tightenRatchet({ root, ratchet, floor = 450 } = {}) {
  const next = {};
  for (const [key, value] of Object.entries(ratchet ?? {})) {
    if (key === 'entries') continue;
    next[key] = value;
  }

  const oldLimits = entriesOf(ratchet);
  const tightened = {};
  for (const rel of Object.keys(oldLimits).sort()) {
    let lines;
    try {
      if (!fs.statSync(path.join(root, rel)).isFile()) continue;
      lines = countLines(fs.readFileSync(path.join(root, rel), 'utf8'));
    } catch {
      continue; // 幽灵条目
    }
    if (lines <= floor) continue;
    const old = Number(oldLimits[rel]);
    const computed = limitFor(lines);
    // ★ min：名单里已经是更低的数就保持，绝不因为"算法算出来更大"而上调。
    tightened[rel] = Number.isFinite(old) ? Math.min(old, computed) : computed;
  }
  next.entries = tightened;
  return next;
}
