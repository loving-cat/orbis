/**
 * 打包时给服务端的依赖瘦身：只留运行时会读到的文件。
 *
 *   node scripts/slim-server.mjs <暂存的 server 目录>
 *
 * 从我们自己的代码和 pi 的全部模块出发，顺着 import / require 一路找下去，
 * 找不到的就删：调试映射、类型声明、说明文档、给浏览器用的版本、用不上的原生库。
 * 许可证文件一律保留。只动传进来的目录，不碰开发用的 server/。
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TRACER = '@vercel/nft@1.11.23';

/** 运行时才拼出路径、顺着 import 找不到的文件或目录。依赖升级后对不上会直接报错。 */
export const EXTRA = ['pdfjs-dist/legacy/build/pdf.worker.mjs', 'pdfjs-dist/cmaps'];
/** 扩展能直接 import 的包：代码整包留下。 */
const SHARED = /^(?:@earendil-works\/[^/]+|typebox)\/(?!node_modules\/)/;
const LEGAL = /^(?:licen[cs]e|copying|notice|third[-_ ]?party)/i;
const NEVER = /\.map$|\.d\.[mc]?ts$|\.tsbuildinfo$|\/docs\/images\//;

const slash = (file) => file.split(path.sep).join('/');

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(file) : [file];
  });
}

/** 这个依赖文件要不要留下。`name` 是相对 node_modules 的路径，`used` 是追踪到的文件。 */
export function keepFile(name, used) {
  if (name.startsWith('.bin/') || NEVER.test(name)) return false;
  if (used.has(name) || SHARED.test(name)) return true;
  if (EXTRA.some((extra) => name === extra || name.startsWith(`${extra}/`))) return true;
  // 包描述和许可证只跟着留下来的包走
  const base = path.posix.basename(name);
  if (base !== 'package.json' && !LEGAL.test(base)) return false;
  const pkg = /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+\/|^(?:@[^/]+\/)?[^/]+\//.exec(name)?.[0];
  return Boolean(pkg) && [...used].some((file) => file.startsWith(pkg));
}

function removeEmptyDirs(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirs(path.join(dir, entry.name));
  }
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
}

/** 用 nft 顺着引用找文件。只在打包时现装现用，不进服务端依赖。 */
async function traceFiles(entries, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-slim-'));
  try {
    execSync(`npm install --prefix "${dir}" --no-save --no-audit --no-fund ${TRACER}`, { stdio: ['ignore', 'ignore', 'inherit'] });
    const { nodeFileTrace } = await import(pathToFileURL(path.join(dir, 'node_modules/@vercel/nft/out/index.js')).href);
    return await nodeFileTrace(entries, options);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function slimServer(serverPath, { trace = traceFiles } = {}) {
  const root = fs.realpathSync(serverPath);
  if (fs.existsSync(path.join(root, 'tests'))) throw new Error('这是开发用的 server 目录，不能在这里瘦身');
  const modules = path.join(root, 'node_modules');
  const { dependencies = {} } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (!Object.keys(dependencies).length || !fs.existsSync(modules)) return { skipped: true };
  const files = listFiles(modules);
  for (const extra of EXTRA) {
    if (!fs.existsSync(path.join(modules, extra))) throw new Error(`依赖里没有 ${extra}，升级后要重新核对 EXTRA`);
  }

  const nameOf = (file) => slash(path.relative(modules, file));
  const isCode = (file) => /\.[mc]?js$/.test(file);
  const own = ['src', 'tools'].map((dir) => path.join(root, dir)).filter((dir) => fs.existsSync(dir)).flatMap(listFiles);
  const shared = files.filter((file) => SHARED.test(nameOf(file)) && !/\/(?:docs|examples)\//.test(nameOf(file)));
  const { fileList, warnings } = await trace([...own, ...shared].filter(isCode), { base: root, processCwd: root });
  const missing = [...warnings].map((warning) => /resolve dependency "([^"]+)"[\s\S]* loaded from (.+)/.exec(warning.message))
    .filter((hit) => hit && own.includes(path.resolve(root, hit[2].trim())));
  if (missing.length) throw new Error(`服务端用到的依赖没装全：${missing.map((hit) => hit[1]).join('、')}`);
  const used = new Set([...fileList].map((file) => nameOf(path.resolve(root, file))));

  const report = { kept: 0, keptMB: 0, removed: 0, removedMB: 0 };
  for (const file of files) {
    const mb = fs.lstatSync(file).size / 1024 / 1024;
    const kept = keepFile(nameOf(file), used);
    if (!kept) fs.unlinkSync(file);
    report[kept ? 'kept' : 'removed'] += 1;
    report[kept ? 'keptMB' : 'removedMB'] += mb;
  }
  removeEmptyDirs(modules);
  report.keptMB = Math.round(report.keptMB);
  report.removedMB = Math.round(report.removedMB);
  return report;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('用法：node slim-server.mjs <暂存的 server 目录>');
    console.log(JSON.stringify(await slimServer(process.argv[2])));
  } catch (error) {
    console.error(`服务端瘦身失败：${error.message}`);
    process.exitCode = 1;
  }
}
