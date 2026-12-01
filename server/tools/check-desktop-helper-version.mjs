/**
 * 校验桌面助手二进制的版本与 Node 侧常量一致。
 *   node tools/check-desktop-helper-version.mjs [--module=<name>.js] <二进制路径>
 *
 * 与 `check-launcher-version.mjs` 同一个理由：CI 的 native job 和
 * `scripts/build-desktop-win.ps1` / `scripts/build-desktop-mac.sh` 要做同一件事，
 * 两边各写一份解析必然漂移。
 *
 * 与沙箱启动器的区别：助手说的是 **JSON 协议**（不是 `name version` 那种文本行），
 * 所以这里按 JSON 解析，而不是正则抓版本号。
 *
 * `--module` 默认 `desktop-helper-win.js`（Windows 原样兼容）；macOS 传
 * `--module=desktop-input-mac.js`。参数可出现在二进制路径之前或之后。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MODULE = 'desktop-helper-win.js';

/** 只允许同目录下的 `<name>.js`，挡住 `--module=../../etc/passwd` 这类穿越。 */
const MODULE_RE = /^[A-Za-z0-9._-]+\.js$/;

const args = process.argv.slice(2);
let moduleName = DEFAULT_MODULE;
let exeArg = '';
for (const arg of args) {
  if (arg.startsWith('--module=')) {
    moduleName = arg.slice('--module='.length).trim();
    continue;
  }
  if (arg.startsWith('-')) {
    console.error(`未知参数：${arg}`);
    process.exit(2);
  }
  if (!exeArg) exeArg = arg;
}
if (!MODULE_RE.test(moduleName)) {
  console.error(`非法的 --module：${JSON.stringify(moduleName)}（只接受同目录下的 <name>.js）`);
  process.exit(2);
}
if (!exeArg) {
  console.error('用法: node tools/check-desktop-helper-version.mjs [--module=<name>.js] <助手二进制路径>');
  process.exit(2);
}
const exe = path.resolve(exeArg);
if (!fs.existsSync(exe)) {
  console.error(`找不到桌面助手：${exe}`);
  process.exit(1);
}

const modulePath = path.join(import.meta.dirname, '..', 'src', moduleName);
if (!fs.existsSync(modulePath)) {
  console.error(`找不到 Node 侧模块：server/src/${moduleName}`);
  process.exit(1);
}
const nodeSide = fs.readFileSync(modulePath, 'utf8');
const wanted = /DESKTOP_HELPER_VERSION = '([^']+)'/.exec(nodeSide)?.[1];
// 协议版本同样以 Node 侧为真源；这里写死一个数会让
// 「两边都改了、却因为检查脚本自己过期而构建失败」变成一个很难查的问题。
const wantedProtocol = Number(/HELPER_PROTOCOL = (\d+)/.exec(nodeSide)?.[1] ?? 1);
if (!wanted) {
  console.error(`无法从 server/src/${moduleName} 读出 DESKTOP_HELPER_VERSION`);
  process.exit(1);
}

const res = spawnSync(exe, ['version'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input: '{}' });
if (res.status !== 0) {
  console.error(`桌面助手跑不起来（exit ${res.status}）：${(res.stderr || '').slice(0, 200)}`);
  process.exit(1);
}
let parsed = null;
try {
  parsed = JSON.parse(String(res.stdout || '').trim().split('\n').filter(Boolean).pop() || '');
} catch {
  console.error(`版本输出不是 JSON：${JSON.stringify(res.stdout)}`);
  process.exit(1);
}
if (parsed?.ok !== true || typeof parsed?.version !== 'string') {
  console.error(`版本输出缺少 version 字段：${JSON.stringify(parsed)}`);
  process.exit(1);
}
if (parsed.version !== wanted) {
  console.error(`版本不一致：server/src/${moduleName} 是 ${wanted}，助手是 ${parsed.version}`);
  console.error(`改了一边就要改另一边，并重新编译对应的原生助手（见 server/src/${moduleName} 里的构建说明）。`);
  process.exit(1);
}
if (Number(parsed.protocol) !== wantedProtocol) {
  console.error(`协议版本不一致：server/src/${moduleName} 期望 ${wantedProtocol}，助手是 ${parsed.protocol}`);
  console.error(`改了一边就要改另一边，并重新编译对应的原生助手（见 server/src/${moduleName} 里的构建说明）。`);
  process.exit(1);
}
console.log(`version ok: ${parsed.version} (protocol ${parsed.protocol}) from server/src/${moduleName}`);
