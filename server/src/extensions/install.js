/**
 * 本地扩展包的暂存和校验。文件夹和 ZIP 都先复制到私有新目录，不执行包脚本。
 * ZIP 只接受单卷的普通文件与目录。按实际解压长度限额，拒绝穿越、链接和重名覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { crc32, inflateRawSync } from 'node:zlib';
import { rejectExtension, validPart, validateManifest } from './manifest.js';

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 65535;
const MAX_MANIFEST = 1024 * 1024;
const MANIFEST = 'orbis-extension.json';
const ONE_PART = process.platform === 'darwin' ? new Set(['/tmp', '/var', '/etc']) : new Set();

export function contains(parent, file) {
  const rel = path.relative(parent, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export function plainPath(target, create = false) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || /[\0*]/.test(target)) {
    rejectExtension('目录必须是完整路径，且不能包含通配符');
  }
  const full = path.resolve(target);
  // 逐级检查，禁止 mkdir 先跟随已存在的父级链接在外部建目录。
  const root = path.parse(full).root;
  let dir = root;
  for (const part of full.slice(root.length).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part);
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat && create) {
      fs.mkdirSync(dir, { mode: 0o700 });
      stat = fs.lstatSync(dir);
    }
    if (!stat) rejectExtension('所选目录或包不存在');
    // macOS /tmp 和 /var 本身是系统别名，返回规范路径给子进程。
    if (stat.isSymbolicLink() && !ONE_PART.has(dir)) rejectExtension('扩展路径不能经过符号链接');
  }
  return fs.realpathSync.native(full);
}

export function realDir(dir, create = false) {
  const resolved = plainPath(dir, create);
  if (!fs.statSync(resolved).isDirectory()) rejectExtension('需要有效的文件夹');
  return resolved;
}

export function manifestAt(folder, version, options) {
  const file = path.join(folder, MANIFEST);
  const meta = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!meta?.isFile() || meta.size > MAX_MANIFEST) rejectExtension('扩展缺少有效的清单文件');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { rejectExtension('扩展清单不是合法的 JSON'); }
  const manifest = validateManifest(raw, version, options);
  const main = path.join(folder, manifest.main);
  if (!fs.lstatSync(main, { throwIfNoEntry: false })?.isFile() || !contains(folder, plainPath(main))) {
    rejectExtension('扩展入口不存在或在包外');
  }
  return manifest;
}

/** 仅操作已验证根下的子目录。卸载和回退不得依据包内声明任意删除文件。 */
export function removeChild(root, target) {
  if (!contains(root, target) || path.resolve(target) === path.resolve(root)) rejectExtension('目录越界');
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) return;
  if (!contains(fs.realpathSync.native(root), plainPath(target))) rejectExtension('目录越界');
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
}

function checkTotal(total, count) {
  if (total > MAX_BYTES) rejectExtension('扩展解压后不能超过 200 MB', 'E_LIMIT');
  if (count > MAX_ENTRIES) rejectExtension('包内文件过多', 'E_LIMIT');
}

/** 写实到磁盘才返回，不留在系统缓存里。只读文件要先放开才能写实，之后恢复原样。 */
function flush(file, mode) {
  const locked = !(mode & 0o200);
  if (locked) fs.chmodSync(file, 0o600);
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (locked) fs.chmodSync(file, mode & 0o777);
}

export function copyDirectory(source, destination, packageCopy = false) {
  if (contains(source, destination) || contains(destination, source)) rejectExtension('源目录和目标目录不能相互包含');
  let size = 0, count = 0;
  const stack = [[source, destination]];
  while (stack.length) {
    const [from, to] = stack.pop();
    for (const name of fs.readdirSync(from)) {
      if (!validPart(name)) rejectExtension('目录中有不安全的文件名');
      const full = path.join(from, name), target = path.join(to, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || !contains(source, fs.realpathSync.native(full))) rejectExtension('目录中存在链接');
      if (!stat.isDirectory() && !stat.isFile()) rejectExtension('目录中含有特殊文件');
      if (packageCopy) checkTotal(size += stat.isFile() ? stat.size : 0, ++count);
      if (stat.isDirectory()) {
        fs.mkdirSync(target);
        stack.push([full, target]);
      } else {
        fs.copyFileSync(full, target, fs.constants.COPYFILE_EXCL);
        if (fs.statSync(target).size !== stat.size) rejectExtension('复制期间文件已改变，请重试');
        // 新版随后就会改数据。备份没写实就断电，重启后会拿残缺的备份换掉原来的数据。
        if (!packageCopy) flush(target, stat.mode);
      }
    }
  }
}

function check(condition) {
  if (!condition) rejectExtension('ZIP 包损坏或含有不支持的条目');
}

function directoryOffset(zip) {
  // EOCD 后只允许指定长度的注释，拒绝伪造结尾或拼接多个档案。
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 65557); at--) {
    if (zip.readUInt32LE(at) !== 0x06054b50 || at + 22 + zip.readUInt16LE(at + 20) !== zip.length) continue;
    const count = zip.readUInt16LE(at + 10);
    const start = zip.readUInt32LE(at + 16);
    check(zip.readUInt32LE(at + 4) === 0 && zip.readUInt16LE(at + 8) === count);
    check(start + zip.readUInt32LE(at + 12) === at && count > 0 && count < MAX_ENTRIES);
    return { count, start, end: at };
  }
  rejectExtension('找不到 ZIP 目录');
}

// 中文 Windows 的显示语言与系统代码页可以不同，不能用界面语言推断 ZIP 编码。
// 只在未标 UTF-8 且不能按 UTF-8 解码时查一次。解压在安装工作线程中执行。
function legacyEncoding() {
  if (process.platform !== 'win32') {
    const locale = process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '';
    return /\.([^@]+)/.exec(locale)?.[1] || 'utf-8';
  }
  const system = process.env.SYSTEMROOT || 'C:\\Windows';
  const info = execFileSync(path.join(system, 'System32', 'reg.exe'),
    ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
    { encoding: 'utf8', windowsHide: true, timeout: 1500, env: { SYSTEMROOT: system, WINDIR: system } });
  const page = /\bACP\s+REG_SZ\s+(\d+)/i.exec(info)?.[1];
  const names = { 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5', 65001: 'utf-8' };
  return names[page] ?? 'windows-' + page;
}

function readEntries(zip) {
  const { count, start, end } = directoryOffset(zip);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let fallback;
  const entries = [], names = new Set();
  let at = start, total = 0;
  for (let i = 0; i < count; i++) {
    check(at + 46 <= end && zip.readUInt32LE(at) === 0x02014b50);
    const flags = zip.readUInt16LE(at + 8), method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16), packed = zip.readUInt32LE(at + 20), size = zip.readUInt32LE(at + 24);
    const length = zip.readUInt16LE(at + 28), extra = zip.readUInt16LE(at + 30), comment = zip.readUInt16LE(at + 32);
    const attrs = zip.readUInt32LE(at + 38), local = zip.readUInt32LE(at + 42);
    check((flags & ~0x080e) === 0 && (method === 0 || method === 8) && !zip.readUInt16LE(at + 34));
    check(length && at + 46 + length + extra + comment <= end);
    const bytes = zip.subarray(at + 46, at + 46 + length);
    let decoded;
    try { decoded = decoder.decode(bytes); }
    catch {
      check(!(flags & 0x800));
      fallback ??= new TextDecoder(legacyEncoding(), { fatal: true, ignoreBOM: true });
      decoded = fallback.decode(bytes);
    }
    // 先解码再处理分隔符。GBK、Shift-JIS 等编码的字符内部也可能有 0x5c。
    const name = decoded.replaceAll('\\', '/');
    const directory = name.endsWith('/');
    const type = attrs >>> 28;
    check(!type || type === (directory ? 4 : 8));
    check(!(attrs & 0x400) && (!directory || (!size && !packed)));
    const parts = (directory ? name.slice(0, -1) : name).split('/');
    if (parts.length > 128 || !parts.every(validPart)) {
      rejectExtension('ZIP 文件路径无效：' + JSON.stringify(name.length > 350 ? name.slice(0, 160) + '…' + name.slice(-180) : name));
    }
    const key = parts.join('/').normalize('NFC').toLowerCase();
    if (names.has(key)) rejectExtension('ZIP 包中有重名文件');
    names.add(key);
    check(local + 30 <= start && zip.readUInt32LE(local) === 0x04034b50);
    check(zip.readUInt16LE(local + 6) === flags && zip.readUInt16LE(local + 8) === method);
    check(length === zip.readUInt16LE(local + 26) && bytes.equals(zip.subarray(local + 30, local + 30 + length)));
    if (!(flags & 8)) {
      check(zip.readUInt32LE(local + 14) === crc && zip.readUInt32LE(local + 18) === packed
        && zip.readUInt32LE(local + 22) === size);
    }
    const offset = local + 30 + length + zip.readUInt16LE(local + 28);
    check(offset + packed <= start);
    checkTotal(total += size, i + 1);
    entries.push({ parts, directory, method, crc, packed, size, local, offset });
    at += 46 + length + extra + comment;
  }
  check(at === end);
  entries.sort((a, b) => a.local - b.local);
  for (let i = 1; i < entries.length; i++) check(entries[i - 1].offset + entries[i - 1].packed <= entries[i].local);
  return entries;
}

function unpack(file, folder) {
  // 解压前校验所有原始目录项，不能让解压库先把 ../ 或重复项改掉。
  const zip = fs.readFileSync(file);
  const entries = readEntries(zip);
  for (const entry of entries) {
    const { parts, directory, method, crc, packed, size, offset } = entry;
    const skip = parts.includes('__MACOSX') || parts.includes('.DS_Store');
    const target = path.join(folder, ...parts);
    if (!contains(folder, target)) rejectExtension('ZIP 文件超出目录');
    if (directory) {
      if (!skip) fs.mkdirSync(target, { recursive: true });
      continue;
    }
    const contents = zip.subarray(offset, offset + packed);
    const bytes = method === 0 ? contents : inflateRawSync(contents, { maxOutputLength: Math.max(1, size) });
    check(bytes.length === size && crc32(bytes) === crc);
    if (skip) continue; // 忽略的条目仍须通过路径、体积、类型与内容校验。
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx' });
  }
}

/** 唯一可进入正式安装流程的包是复制完成、入口与清单均已检查的目录。 */
export function stagePackage(packages, source, version) {
  if (typeof source !== 'string' || !source.trim()) rejectExtension('请选择本地扩展包');
  const input = plainPath(path.resolve(source));
  const info = fs.statSync(input);
  const temp = fs.mkdtempSync(path.join(packages, '.install-'));
  try {
    if (info.isDirectory()) copyDirectory(input, temp, true);
    else {
      if (!info.isFile() || path.extname(input).toLowerCase() !== '.zip') rejectExtension('请选择文件夹或 ZIP 包');
      checkTotal(info.size, 1);
      unpack(input, temp);
    }
    const names = fs.readdirSync(temp);
    const root = names.length === 1 && fs.lstatSync(path.join(temp, names[0])).isDirectory()
      ? path.join(temp, names[0]) : temp;
    return { temp, root, manifest: manifestAt(root, version), source: { path: input, kind: info.isDirectory() ? 'folder' : 'zip' } };
  } catch (err) {
    removeChild(packages, temp);
    if (err?.status) throw err;
    rejectExtension('无法读取扩展包，文件损坏或内容不符合清单要求');
  }
}
