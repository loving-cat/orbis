#!/usr/bin/env node
/**
 * 模块地图生成器：`docs/MODULE-MAP.md` 的全量索引段由它维护。
 *
 *   node scripts/sync-module-map.mjs --check    # CI：与仓库不一致就红（默认行为）
 *   node scripts/sync-module-map.mjs --write    # 重新生成索引段
 *
 * ## 为什么要自动生成
 *
 * 手写的地图会这样烂掉（实测数字）：
 *   · 289 个服务端文件里有一半没登记 —— 找东西的人看到的是半张地图；
 *   · 7 条路径指向早就不存在的文件 —— 照着敲就是 404；
 *   · 大文件行数写着 `~3747`，实际早就是 4680。
 *
 * 这些都是"文本没有校验"的老问题。既然文件清单和第一句职责说明都能从源码里读出来，
 * 就不该靠人手同步。人的判断留在**文件头**：改职责就改那个文件开头的块注释第一句，
 * 地图跟着变。
 *
 * ## 口径
 *
 *   · 扫 `server/src` 下全部 `.js` 与 `app/lib` 下全部 `.dart`（不挑）；
 *   · 职责 = 文件头注释的第一句（JS 的 `/** … *\/`、Dart 的 `///` 块），截到第一个
 *     `。`/`；` 或 90 字；
 *   · 没有文件头的记为「(无文件头说明)」—— 这是提示，不是错误（不在这里判红，
 *     文件头要求由 check-style 对纯逻辑模块把关）；
 *   · 只改 `<!-- module-map:auto:start -->` 与 `…:end -->` 之间的内容，其余一个字不碰。
 *
 * ## 与 check-spec-progress 的分工
 *
 * 这里保证"该登记的都在、路径都是真的"；`check-spec-progress` 保证文档里**引用的**
 * 路径真实存在。两边合起来，文档不会再有幽灵路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAP_FILE = path.join(ROOT, 'docs', 'MODULE-MAP.md');
const START = '<!-- module-map:auto:start -->';
const END = '<!-- module-map:auto:end -->';

/** 摘要最长多少字（表格里一行太长会把 diff 弄得没法看）。 */
const MAX_SUMMARY = 90;

function walkFiles(dir, ext, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, ext, out);
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

/** 把一段注释整理成一句话：去前缀、压空白、截首句。 */
export function tidy(line) {
  let text = String(line ?? '')
    .replace(/^\s*\/?\*+\/?/, '')
    .replace(/^\/\/\/?/, '')
    .trim();
  if (!text || /^[-=*#\s]+$/.test(text)) return '';
  text = text.replace(/\|/g, '／').replace(/\s+/g, ' ');
  const stop = text.search(/[。；;]/);
  if (stop >= 0) text = text.slice(0, stop);
  if (text.length > MAX_SUMMARY) text = `${text.slice(0, MAX_SUMMARY)}…`;
  return text.trim();
}

/** JS：取文件头 `/** … *\/` 里第一句有内容的话。 */
export function summaryOfJs(source) {
  const m = /^\s*\/\*\*([\s\S]*?)\*\//.exec(source);
  if (!m) return '';
  for (const line of m[1].split(/\r?\n/)) {
    const text = tidy(line);
    if (text) return text;
  }
  return '';
}

/** Dart：取前 60 行里第一段 `///` 文档注释的第一句。 */
export function summaryOfDart(source) {
  const lines = String(source).replace(/\r\n/g, '\n').split('\n').slice(0, 60);
  for (const line of lines) {
    if (!/^\s*\/\/\//.test(line)) continue;
    const text = tidy(line);
    if (text) return text;
  }
  return '';
}

const NO_HEADER = '(无文件头说明)';

/**
 * 收集两个目录下的全部文件与摘要。
 *
 * @param {{root?: string}} [opts]
 * @returns {{server: Array<{rel:string,summary:string}>, app: Array<{rel:string,summary:string}>}}
 */
export function collectModules({ root = ROOT } = {}) {
  const build = (dir, ext, pick) => walkFiles(path.join(root, dir), ext)
    .map((file) => {
      const rel = path.relative(root, file).split(path.sep).join('/');
      const summary = pick(fs.readFileSync(file, 'utf8')) || NO_HEADER;
      return { rel, summary };
    })
    .sort((a, b) => a.rel.localeCompare(b.rel, 'en'));
  return {
    server: build(path.join('server', 'src'), '.js', summaryOfJs),
    app: build(path.join('app', 'lib'), '.dart', summaryOfDart),
  };
}

function table(rows) {
  const out = ['| 文件 | 职责 |', '|---|---|'];
  for (const row of rows) out.push(`| \`${row.rel}\` | ${row.summary} |`);
  return out;
}

/** 渲染自动段（不含标记本身）。 */
export function renderSection({ server, app }) {
  const noHeader = [...server, ...app].filter((r) => r.summary === NO_HEADER).length;
  return [
    `### 服务端 \`server/src\`（${server.length} 个文件）`,
    '',
    ...table(server),
    '',
    `### 客户端 \`app/lib\`（${app.length} 个文件）`,
    '',
    ...table(app),
    '',
    noHeader
      ? `> 其中 ${noHeader} 个文件还没有文件头说明（表格里写 "（无文件头说明）"）：`
        + '给它们补一句 `/** … */`（Dart 用 `///`），下一轮生成就会显示出来。'
      : '> 全部文件都带文件头说明。',
  ].join('\n');
}

/** 把自动段拼进文档；找不到标记就报错（不猜位置）。 */
export function splice(docText, section) {
  const start = docText.indexOf(START);
  const end = docText.indexOf(END);
  if (start < 0 || end < 0 || end < start) return { ok: false, text: docText };
  // 仓库的文档一律 CRLF：生成段自己也要转，不能只把首尾拼接处写成 CRLF
  const body = String(section).replace(/\r\n/g, '\n').split('\n').join('\r\n');
  const before = docText.slice(0, start + START.length);
  const after = docText.slice(end);
  return { ok: true, text: `${before}\r\n${body}\r\n${after}` };
}

/**
 * 同步一棵仓库根下的地图文件。
 *
 * @param {{root?: string, write?: boolean}} [opts]
 * @returns {{status:'consistent'|'stale'|'no-file'|'no-markers', counts:{server:number, app:number}, changed:boolean}}
 */
export function syncMap({ root = ROOT, write = false } = {}) {
  const mapFile = path.join(root, 'docs', 'MODULE-MAP.md');
  const modules = collectModules({ root });
  const counts = { server: modules.server.length, app: modules.app.length };
  if (!fs.existsSync(mapFile)) return { status: 'no-file', counts, changed: false };
  const doc = fs.readFileSync(mapFile, 'utf8');
  const want = splice(doc, renderSection(modules));
  if (!want.ok) return { status: 'no-markers', counts, changed: false };
  const normalize = (text) => text.replace(/\r\n/g, '\n').trimEnd();
  const same = normalize(doc) === normalize(want.text);
  // 换行符也要修：生成器负责把这一段恢复成 CRLF，不能因为「内容一样」就放过
  const changed = doc !== want.text;
  if (write && changed) fs.writeFileSync(mapFile, want.text, 'utf8');
  return { status: same ? 'consistent' : 'stale', counts, changed };
}

function main() {
  const write = new Set(process.argv.slice(2)).has('--write');
  const r = syncMap({ root: ROOT, write });
  const size = `server ${r.counts.server} / app ${r.counts.app}`;
  if (r.status === 'no-file') {
    console.error('✗ 缺少 docs/MODULE-MAP.md（生成器的标记段必须先在文件里）');
    return 1;
  }
  if (r.status === 'no-markers') {
    console.error(`✗ docs/MODULE-MAP.md 里找不到 ${START} / ${END} 标记`);
    return 1;
  }
  if (write) {
    console.log(`${r.changed ? '✓' : 'ℹ'} 模块地图已同步（${size}${r.changed ? '' : '，本来就一致'}）`);
    return 0;
  }
  if (r.status === 'consistent') {
    console.log(`✓ 模块地图与仓库一致（${size} 个文件全登记）`);
    return 0;
  }
  console.error('✗ 模块地图已过期（文件清单或文件头说明变了）。');
  console.error('   跑 `node scripts/sync-module-map.mjs --write` 重新生成，然后一起提交。');
  console.error('   注意：职责说明来自每个文件开头的注释，改地图没用 —— 去改那个文件。');
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
