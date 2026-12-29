/**
 * 文件正文提取：把 PDF / Excel / Word / HTML / CSV / MD ... 变成模型能读的文本。
 *
 * 用法两处：
 *   1. 用户发文件时，自动提取正文塞进提示词（bot 不用再操作一步）
 *   2. bot 用 extract_file 工具按需读工作目录里的文件
 *
 * 解析库都很重，用到哪个才加载哪个，不放在文件开头引入。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { log } from './util.js';
import { getExtractPool } from './extract-pool.js';

/**
 * 默认最多返回多少字。
 *
 * ★ 从 12 万降到 8 万：12 万中文字插进上下文就是 12 万 token 量级
 *   （中文约 1 字 1 token，而依赖的 estimateTokens 按 4 字 1 token 估，
 *   实际占用是它估的 4 倍左右）。一次读满 12 万足以把窗口顶掉大半。
 */
export const MAX_CHARS = 80_000;

/**
 * 硬上限：模型传再大的 maxChars 也不会超过这个值。
 *
 * 工具参数是模型给的，不能当成可信输入 —— 传个 1000000 就能把
 * 整个上下文挤爆，而且是一次性的、不可逆的（压缩也救不回来已经烧掉的额度）。
 */
export const MAX_CHARS_HARD_LIMIT = 80_000;

export const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.log', '.yaml', '.yml',
  '.xml', '.html', '.htm', '.js', '.ts', '.py', '.sh', '.sql', '.ini', '.env',
]);

export const DOC_EXT = new Set(['.pdf', '.xlsx', '.xls', '.xlsm', '.ods', '.docx', '.doc', '.rtf']);

export const SUPPORTED_EXT = new Set([...TEXT_EXT, ...DOC_EXT]);

export function isSupported(filePath) {
  return SUPPORTED_EXT.has(path.extname(filePath).toLowerCase());
}

function clip(text, maxChars) {
  const trimmed = text.replace(/\u0000/g, '').replace(/\r\n/g, '\n').trim();
  if (trimmed.length <= maxChars) return { text: trimmed, truncated: false };
  return { text: `${trimmed.slice(0, maxChars)}\n\n…（正文过长，只取了前 ${maxChars} 字）`, truncated: true };
}

let pdfLoading;
/** 第一次遇到 PDF 才加载解析库。 */
const openPdf = () => (pdfLoading ??= (async () => {
  // pdfjs 载入时要有这几个画图用的类。这里只取文字，占个位就够，不依赖画布库
  for (const name of ['DOMMatrix', 'ImageData', 'Path2D']) globalThis[name] ??= class {};
  // 没有画布库它会打几行警告，和取文字无关，不进日志
  const { warn } = console;
  console.warn = () => {};
  const { PDFParse } = await import('pdf-parse').finally(() => { console.warn = warn; });
  // 不少中文 PDF 用的是标准字符表，没嵌在文件里；不给目录，这些字就取不出来
  const pdfjs = createRequire(import.meta.resolve('pdf-parse')).resolve('pdfjs-dist/package.json');
  const cMapUrl = `${path.join(path.dirname(pdfjs), 'cmaps')}/`;
  return (data) => new PDFParse({ data, cMapUrl, cMapPacked: true });
})());

async function extractPdf(file) {
  const parser = (await openPdf())(fs.readFileSync(file));
  try {
    const result = await parser.getText();
    return result?.text ?? '';
  } finally {
    await parser.destroy?.().catch(() => {});
  }
}

async function extractSheet(file) {
  const { default: XLSX } = await import('xlsx');
  const workbook = XLSX.readFile(file, { cellDates: true });
  const parts = [];
  for (const name of workbook.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, blankrows: false, defval: '' });
    const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
    parts.push(`### 工作表「${name}」：${rows.length} 行 × ${width} 列`);
    const shown = rows.slice(0, 200).map((row) => {
      const cells = row.slice(0, 30).map((c) => String(c ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' '));
      return `| ${cells.join(' | ')} |`;
    });
    parts.push(shown.join('\n'));
    if (rows.length > 200) parts.push(`…（只显示前 200 行，共 ${rows.length} 行）`);
    parts.push('');
  }
  return parts.join('\n');
}

async function extractDocx(file) {
  const { default: mammoth } = await import('mammoth');
  let markdown = '';
  try {
    // 不让 mammoth 把图片内联成 base64（一张图几千字，会把正文挤没）
    const result = await mammoth.convertToMarkdown(
      { path: file },
      { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) },
    );
    markdown = result?.value ?? '';
  } catch {
    const raw = await mammoth.extractRawText({ path: file });
    markdown = raw?.value ?? '';
  }
  // 万一还是内联了，兜底清掉
  return markdown
    .replace(/!\[[^\]]*\]\(data:image\/[^)]*\)/g, '[图片]')
    .replace(/data:image\/[a-zA-Z+]+;base64,[A-Za-z0-9+/=]+/g, '[图片]');
}

async function extractHtml(file) {
  const { load } = await import('cheerio');
  const $ = load(fs.readFileSync(file, 'utf8'));
  $('script, style, noscript, svg, iframe').remove();
  $('br').replaceWith('\n');
  $('p, div, li, tr, h1, h2, h3, h4, h5, h6, section, article').each((_, el) => {
    $(el).append('\n');
  });
  return $('body').text().replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n');
}

function extractCsv(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  const shown = lines.slice(0, 400);
  if (lines.length > 400) shown.push(`…（只显示前 400 行，共 ${lines.length} 行）`);
  return shown.join('\n');
}

function extractJson(file) {
  try {
    return JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')), null, 2);
  } catch {
    return fs.readFileSync(file, 'utf8');
  }
}

/**
 * @returns {Promise<{ok:boolean, text?:string, ext?:string, chars?:number, truncated?:boolean, error?:string}>}
 */
/**
 * 内联解析（主线程 / worker 共用同一份实现）。
 *
 * ★ worker 里跑的就是这个函数：两条路**同一个实现**，池解析与主线程解析
 *   才能保证逐字节一致（tests/extract.mjs 有对拍）。
 * ★ 主线程**不该直接调它**：`extractText()` 才是对外入口（它决定走池还是内联）。
 */
export async function parseFileInline(filePath, { maxChars = MAX_CHARS } = {}) {
  // ★ 夹硬上限：模型传什么都不能超过 MAX_CHARS_HARD_LIMIT。
  //   非法值（负数/NaN/字符串）一律回落到默认值。
  const wanted = Number(maxChars);
  maxChars = Number.isFinite(wanted) && wanted > 0
    ? Math.min(Math.floor(wanted), MAX_CHARS_HARD_LIMIT)
    : MAX_CHARS;
  const ext = path.extname(filePath).toLowerCase();
  if (!fs.existsSync(filePath)) return { ok: false, error: `文件不存在：${filePath}` };
  const stat = fs.statSync(filePath);
  if (stat.isDirectory()) return { ok: false, error: '这是一个目录，不是文件' };

  let raw = '';
  try {
    switch (ext) {
      case '.pdf':
        raw = await extractPdf(filePath);
        break;
      case '.xlsx':
      case '.xls':
      case '.xlsm':
      case '.ods':
        raw = await extractSheet(filePath);
        break;
      case '.docx':
        raw = await extractDocx(filePath);
        break;
      case '.doc':
      case '.rtf':
        return { ok: false, error: `${ext} 是老式二进制格式，解析不了。让用户另存为 .docx 或 .pdf 再发。` };
      case '.html':
      case '.htm':
        raw = await extractHtml(filePath);
        break;
      case '.csv':
      case '.tsv':
        raw = extractCsv(filePath);
        break;
      case '.json':
        raw = extractJson(filePath);
        break;
      default:
        raw = fs.readFileSync(filePath, 'utf8');
        break;
    }
  } catch (err) {
    log(`解析 ${path.basename(filePath)} 失败：`, err?.message || err);
    return { ok: false, error: `${ext || '文件'} 解析失败：${err?.message || err}` };
  }

  const { text, truncated } = clip(raw, maxChars);
  if (!text) return { ok: false, error: `${ext} 里没提取到文字（可能是扫描件或空文件）` };
  return { ok: true, text, ext, chars: text.length, truncated };
}

/**
 * 小文本类且体积不大：主线程直接读，省掉一次线程往返。
 *
 * 256 KB 这个门槛来自实测：这个尺寸以内的文本读盘 + 切分都在**微秒级**，
 * 而一次 worker 往返是毫秒级 —— 走池反而更慢。
 */
export const INLINE_TEXT_LIMIT_BYTES = 256 * 1024;
const INLINE_TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.log', '.yaml', '.yml']);

/**
 * 对外入口：解析附件正文。
 *
 * 大文件（pdf / xlsx / docx / 大 html）交给线程池，避免把主线程钉住
 * （立项实测 6 万行 xlsx 卡 1066 ms、1.25 MB PDF 卡 247 ms）。
 * 池不可用（起不来 / 被打包漏掉 / 已崩溃）时退回内联解析并记一次日志 ——
 * 慢，但功能不能没了。
 */
export async function extractText(filePath, { maxChars = MAX_CHARS } = {}) {
  const ext = path.extname(filePath).toLowerCase();
  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    // 文件不存在 / 无权限：直接让内联实现报准确错误。
    // 不为一个必然失败的文件白起一个 worker（启动成本 ~400 ms）。
    return parseFileInline(filePath, { maxChars });
  }
  if (!stat.isFile()) {
    // 目录同理：错误在毫秒级就能给出，没必要进线程池
    return parseFileInline(filePath, { maxChars });
  }
  const small = INLINE_TEXT_EXT.has(ext) && stat.size <= INLINE_TEXT_LIMIT_BYTES;
  if (small) return parseFileInline(filePath, { maxChars });

  const pool = getExtractPool();
  const out = await pool.run({ op: 'text', filePath, options: { maxChars } });
  if (out.ok) return out.value;
  if (out.code === 'pool_unavailable' || out.code === 'pool_closed') {
    if (!pool.fallbackLogged) {
      pool.fallbackLogged = true;
      log('ℹ️  附件解析线程池不可用，退回主线程解析（大文件会卡住服务端）');
    }
    return parseFileInline(filePath, { maxChars });
  }
  // 超时 / 崩溃：如实报错，不再退回主线程重来一遍（那会把同样的坑再踩一次）
  return { ok: false, error: out.error };
}

/** 给提示词用的附件正文块 */
export async function attachmentBlock(filePath, displayName) {
  const result = await extractText(filePath);
  if (!result.ok) return `【附件 ${displayName}】解析失败：${result.error}`;
  return [
    `【附件正文：${displayName}（${result.ext}，${result.chars} 字${result.truncated ? '，已截断' : ''}）】`,
    result.text,
    '【附件正文结束】',
  ].join('\n');
}
