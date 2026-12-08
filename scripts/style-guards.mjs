/**
 * 编码风格的可机械化守卫（`scripts/check-style.mjs` 的规则集）。
 *
 * 拆出来单独成文件的原因：`check-style.mjs` 已经背着"纯逻辑模块 / DAG / 假绿 /
 * 体积棘轮"四摊事，再加两摊就没人读得动了。这里只放**能靠扫描源码判定**的规则。
 *
 * ## 规则一：Flutter `Icons.*` 棘轮（PITFALLS #7 的可执行版）
 *
 * 图标 tree-shaking 只在 `const IconData` 上有保证；混用 `Icons.*` 与
 * `LucideIcons.*` 会踩到「新增图标后不清缓存就渲染成空白」。所以：
 *
 *   · 新代码一律用 `LucideIcons.*`；
 *   · 存量登记在 `ICONS_BASELINE`（文件 → 允许的出现次数），**只降不升**；
 *   · 少了会提示下调基线，多了直接红。
 *
 * ## 规则二：循环体内动态构造正则
 *
 * `new RegExp(...)` / `RegExp(...)` 写在 `for` / `while` / `do` 的**循环体**里，
 * 等于每轮重新编译一次正则。这在热路径上就是纯浪费（DEV-RULES §2 里原本靠人看）。
 *
 * 允许的例外：
 *   · 正则出现在**循环头**（`for (final m in RegExp(..).allMatches(s))`）—— 只编译一次；
 *   · 行内带豁免标记 `regex-loop-ok: <为什么可以>`（review 时能 grep 到）。
 *
 * 口径限制（写清楚，免得以后误以为它管得更宽）：
 *   · 只认带花括号的循环体；单语句循环体（`for (..) foo();`）不查；
 *   · JS 的正则字面量与字符串先剥离，剥离用的启发式在极端写法下会误判 ——
 *     宁可漏报也不乱报。
 */

import fs from 'node:fs';
import path from 'node:path';

/** Flutter `Icons.*` 存量基线（只降不升）。新增一律改用 `LucideIcons.*`。 */
export const ICONS_BASELINE = {
  'app/lib/screens/migration_gate.dart': 4,
  'app/lib/widgets/model_capacity_fields.dart': 2,
  'app/lib/screens/chat_screen.dart': 1,
  'app/lib/screens/settings_screen.dart': 1,
  'app/lib/widgets/create_group_dialog.dart': 1,
  'app/lib/widgets/task_run_sheet.dart': 1,
  'app/lib/widgets/update_prompt.dart': 1,
};

const REGEX_EXEMPT = 'regex-loop-ok:';

const IDENT = /[A-Za-z0-9_$]/;

function walkFiles(dir, exts, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, exts, out);
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

/**
 * 剥掉注释、字符串与 JS 正则字面量，只留"会参与语法结构"的字符。
 *
 * 三个都剥掉的直接原因：`{` / `}` 出现在字符串里会把括号深度算错，
 * 而 "RegExp" 出现在注释或文案里会变成假红。
 */
export function stripCode(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  /** 上一个有意义的字符：用来判断 `/` 是除号还是正则字面量开头。 */
  let prev = '';
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      // 保留换行：行号必须和原文件一一对应，否则报的错位置会让读的人白跑一趟
      out.push('\n'.repeat(src.slice(start, i).split('\n').length - 1));
      continue;
    }
    if (c === '/' && /[=(,:;[!&|?{};]/.test(prev || '=')) {
      // 正则字面量：吃到未转义的下一个 `/`
      i += 1;
      while (i < n && src[i] !== '/') {
        if (src[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      prev = '/';
      out.push(' ');
      continue;
    }
    // Dart 原始字符串 `r'...'` / `r"""..."""`：反斜杠**不**是转义符。不先认出它，
    // `r'\'` 的闭引号会被吃掉，后面的真实代码整段变成字符串（RegExp / Icons 全漏报）。
    if (c === 'r' && !IDENT.test(src[i - 1] ?? ' ') && (src[i + 1] === '\'' || src[i + 1] === '"')) {
      const mark = src[i + 1];
      const triple = src.startsWith(mark.repeat(3), i + 1);
      const close = triple ? mark.repeat(3) : mark;
      const rawStart = i;
      i += 1 + close.length;
      while (i < n && !src.startsWith(close, i)) i += 1;
      i += close.length;
      out.push('\n'.repeat(src.slice(rawStart, i).split('\n').length - 1) || ' ');
      prev = '"';
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') {
      const quoteStart = i;
      const triple = src.startsWith(c.repeat(3), i);
      const quote = triple ? c.repeat(3) : c;
      i += quote.length;
      while (i < n) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src.startsWith(quote, i)) {
          i += quote.length;
          break;
        }
        i += 1;
      }
      // 同样保留换行（多行字符串 / 模板串里的换行会影响行号）
      out.push('\n'.repeat(src.slice(quoteStart, i).split('\n').length - 1) || ' ');
      prev = '"';
      continue;
    }
    out.push(c);
    if (!/\s/.test(c)) prev = c;
    i += 1;
  }
  return out.join('');
}

/** 读一个标识符（从 i 开始）。 */
function readWord(code, i) {
  let j = i;
  while (j < code.length && IDENT.test(code[j])) j += 1;
  return code.slice(i, j);
}

function skipSpace(code, i) {
  while (i < code.length && /\s/.test(code[i])) i += 1;
  return i;
}

/** 从 `(` 找到配对的 `)`；找不到返回 -1。 */
function matchParen(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1;
    else if (code[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const lineOf = (code, index) => code.slice(0, index).split('\n').length;

/**
 * 找一个文件里「在循环体内动态构造正则」的位置。
 *
 * @param {string} code 已剥离注释/字符串/正则字面量的源码
 * @returns {Array<{line:number}>}
 */
export function findLoopRegExp(code) {
  const hits = [];
  const n = code.length;
  let depth = 0;
  /** 每个活跃循环体的括号深度（进入循环体的 `{` 之后 depth 值）。 */
  const loops = [];
  let i = 0;
  while (i < n) {
    const c = code[i];
    if (c === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === '}') {
      depth -= 1;
      while (loops.length && loops[loops.length - 1] > depth) loops.pop();
      i += 1;
      continue;
    }
    if (IDENT.test(c) && !IDENT.test(code[i - 1] ?? ' ')) {
      const word = readWord(code, i);
      if (word === 'for' || word === 'while' || word === 'do') {
        const after = skipSpace(code, i + word.length);
        if (code[after] === '(') {
          const close = matchParen(code, after);
          const bodyStart = close > 0 ? skipSpace(code, close + 1) : -1;
          if (code[bodyStart] === '{') {
            loops.push(depth + 1);
            i = bodyStart; // 交给上面的 `{` 分支去 bump depth
            continue;
          }
        } else if (word === 'do' && code[after] === '{') {
          loops.push(depth + 1);
          i = after;
          continue;
        }
      } else if (word === 'RegExp' && code[skipSpace(code, i + 'RegExp'.length)] === '(') {
        if (loops.length) hits.push({ line: lineOf(code, i) });
      }
      i += word.length;
      continue;
    }
    i += 1;
  }
  return hits;
}

/** 数一个 Dart 文件里非 Lucide 的 `Icons.*` 出现次数。 */
export function countFlutterIcons(raw) {
  const code = stripCode(raw);
  const matches = code.match(/(?<![A-Za-z0-9_$])Icons\./g);
  return matches ? matches.length : 0;
}

/** 规则一：Icons 棘轮。 */
export function checkFlutterIcons({ root, baseline = ICONS_BASELINE } = {}) {
  const problems = [];
  const hints = [];
  const libDir = path.join(root, 'app', 'lib');
  const files = walkFiles(libDir, ['.dart']);
  const seen = new Map();
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const count = countFlutterIcons(fs.readFileSync(file, 'utf8'));
    if (count > 0) seen.set(rel, count);
  }
  for (const [rel, count] of seen) {
    const allowed = baseline[rel] ?? 0;
    if (count > allowed) {
      problems.push(
        `${rel} 新增了 ${count - allowed} 处 Icons.*（${count} > 基线 ${allowed}）`
        + ' —— 图标一律用 LucideIcons.*（PITFALLS #7：混用会导致 tree-shaking 缓存出空白图标）',
      );
    } else if (count < allowed) {
      hints.push(`${rel} 的 Icons.* 已降到 ${count} 处，可下调 ICONS_BASELINE（原 ${allowed}）`);
    }
  }
  for (const rel of Object.keys(baseline)) {
    if (!seen.has(rel)) hints.push(`${rel} 已无 Icons.*，可从 ICONS_BASELINE 移除`);
  }
  return { problems, hints, files: files.length };
}

/** 规则二：循环体内动态构造正则。 */
export function checkLoopRegExp({ root } = {}) {
  const problems = [];
  let scanned = 0;
  const targets = [
    ...walkFiles(path.join(root, 'server', 'src'), ['.js']),
    ...walkFiles(path.join(root, 'app', 'lib'), ['.dart']),
  ];
  for (const file of targets) {
    const raw = fs.readFileSync(file, 'utf8');
    const rel = path.relative(root, file).split(path.sep).join('/');
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    const code = stripCode(raw);
    scanned += 1;
    for (const hit of findLoopRegExp(code)) {
      // 豁免标记允许写在本行，或写在上一行（注释夹在语句上面更常见）
      const here = lines[hit.line - 1] ?? '';
      const above = lines[hit.line - 2] ?? '';
      if (here.includes(REGEX_EXEMPT) || above.includes(REGEX_EXEMPT)) continue;
      problems.push(
        `${rel}:${hit.line} 在循环体里动态构造正则 —— 提至循环外/函数顶部，`
        + `或在本行写 \`${REGEX_EXEMPT} <原因>\` 说明为什么必须每轮重建`,
      );
    }
  }
  return { problems, scanned };
}

/** 汇总两摊规则，供 `check-style.mjs` 一次调用。 */
export function checkStyleGuards({ root } = {}) {
  const icons = checkFlutterIcons({ root });
  const regex = checkLoopRegExp({ root });
  return {
    problems: [...icons.problems, ...regex.problems],
    hints: [...icons.hints],
    stats: { dartFiles: icons.files, scanned: regex.scanned },
  };
}
