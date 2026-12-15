#!/usr/bin/env node
/**
 * 发版元数据守卫（CI 用）。
 *   node scripts/check-release-meta.mjs
 *
 * ## 为什么需要它（docs/RELEASE.md 的红线，原本只写在纸上）
 *
 * 四条都是"改错了不会立刻报错，只会在发版那天变成事故"的东西：
 *
 *   1. **版本号两处一致且是合法 semver**：`server/package.json`、`app/pubspec.yaml`
 *      两处的核心版本必须相同；只允许 `X.Y.Z` 与标准预发布 `X.Y.Z-alpha|beta|rc.N`，
 *      不许出现 `-win` / `-macos` / 日期后缀。
 *      踩过的坑：为了区分平台产物给版本号加后缀，结果应用内更新比较版本时永远
 *      认为"有新版本"（或永远不更新），而且 Flutter 的 `+build` 也跟着乱。
 *   2. **Android applicationId 锁定 `com.pibot.pi_bot`**：改了它等于换了一个应用 ——
 *      老用户装不上更新（签名/包名都变了），只能手删重装。
 *   3. **macOS PRODUCT_BUNDLE_IDENTIFIER 锁定 `io.pibot.piBot`**：改了它，
 *      用户的偏好设置、钥匙串条目、已授予的辅助功能权限全部失效。
 *   4. **Windows Inno AppId GUID 锁定**：改了它，安装包不再"覆盖升级"，
 *      而是在同一台机器上装出第二份 Orbis。
 *
 * 每个平台一个"身份证号" —— 身份证号不能顺手美化。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 锁定的身份证号（改动前先想清楚上面那四条后果，然后去改 docs/RELEASE.md）。 */
export const LOCKED = Object.freeze({
  androidApplicationId: 'com.pibot.pi_bot',
  macosBundleId: 'io.pibot.piBot',
  // Inno 的 {{ 是「转义的花括号」，所以这里的值就是 {{GUID} 这种形状，不是笔误
  windowsAppId: '{{7A31C4E8-5B2D-4C1A-9F6E-2E4D8C1A7B93}',
});

/**
 * 合法版本号：`X.Y.Z` 或标准预发布 `X.Y.Z-alpha.N` / `-beta.N` / `-rc.N`。
 *
 * 口径与 docs/RELEASE.md 一致（那里写着预发布是合法 semver，但必须勾 Pre-release）。
 * 仍然拦截平台后缀与日期后缀：`server/src/update-check.js` 按 semver 比较，
 * `-win` / `-macos` / 日期尾巴会让这个版本对所有已装用户**永久不可见**。
 */
const SEMVER = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;

// 取自正式标签 v2.1.3 的 app/pubspec.yaml。正式发布后同步这条基线，
// 让浅克隆和无 Git 的打包副本也能校验，不能由待检查的 pubspec 自证。
const PUBLISHED = Object.freeze({ core: '2.1.3', build: 36 });

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** 缺文件与“文件在但内容不对”要分开说：这两件的修法完全不同。 */
function exists(file) {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

/** 从 pubspec.yaml 取 `version:`（`2.1.3+36` 里的核心版本是 `2.1.3`）。 */
export function parsePubspecVersion(text) {
  const m = /^version:[ \t]*(\S+)[ \t]*$/m.exec(text ?? '');
  if (!m) return null;
  const raw = m[1];
  const plus = raw.indexOf('+');
  return plus < 0
    ? { raw, core: raw, build: null }
    : { raw, core: raw.slice(0, plus), build: raw.slice(plus + 1) };
}

/** 从 package.json 取版本（解析失败返回 null，由调用方报红）。 */
export function parsePackageVersion(text) {
  try {
    return JSON.parse(text ?? '{}').version ?? null;
  } catch {
    return null;
  }
}

/** 在 build.gradle(.kts) 里找 applicationId 的声明。 */
export function parseApplicationId(text) {
  const m = /applicationId\s*[=:]?\s*["']([^"']+)["']/.exec(text ?? '');
  return m ? m[1] : null;
}

/** 在 xcconfig 里找 PRODUCT_BUNDLE_IDENTIFIER 的实际取值（不是 $(引用)）。 */
export function parseBundleId(text) {
  for (const line of (text ?? '').split(/\r?\n/)) {
    const m = /^\s*PRODUCT_BUNDLE_IDENTIFIER\s*=\s*(\S+)\s*$/.exec(line);
    if (m && !m[1].startsWith('$(')) return m[1];
  }
  return null;
}

/** 在 Inno 脚本里找 `#define MyAppId "…"`。 */
export function parseInnoAppId(text) {
  const m = /^#define\s+MyAppId\s+"([^"]+)"/m.exec(text ?? '');
  return m ? m[1] : null;
}

/**
 * 校验一个仓库根。
 *
 * @param {{root?: string}} [opts]
 * @returns {{problems: string[], info: object}}
 */
export function checkReleaseMeta({ root = ROOT } = {}) {
  const problems = [];
  const info = {};

  // ① 版本号：两处一致 + 合法 semver（允许标准预发布）
  const pkgFile = path.join(root, 'server', 'package.json');
  const pubspecFile = path.join(root, 'app', 'pubspec.yaml');
  const pkgVersion = parsePackageVersion(readText(pkgFile));
  const pubspec = parsePubspecVersion(readText(pubspecFile));
  info.serverVersion = pkgVersion;
  info.appVersion = pubspec?.raw ?? null;

  if (!exists(pkgFile)) problems.push('读不到 server/package.json（文件不存在）');
  else if (!pkgVersion) problems.push('server/package.json 里没有 version 字段');
  if (!exists(pubspecFile)) problems.push('读不到 app/pubspec.yaml（文件不存在）');
  else if (!pubspec) problems.push('app/pubspec.yaml 里没有 version 字段');
  const SEMVER_HINT = '只允许 X.Y.Z 或 X.Y.Z-alpha|beta|rc.N；禁止 -win / -macos / 日期后缀';
  if (pkgVersion && !SEMVER.test(pkgVersion)) {
    problems.push(`server/package.json 的 version "${pkgVersion}" 不是合法 semver（${SEMVER_HINT}）`);
  }
  if (pubspec && !SEMVER.test(pubspec.core)) {
    problems.push(`app/pubspec.yaml 的 version "${pubspec.raw}" 核心部分不是合法 semver（${SEMVER_HINT}）`);
  }
  if (pubspec) {
    const { build, core } = pubspec;
    const number = Number(build);
    if (!build || !/^[1-9]\d*$/.test(build) || !Number.isSafeInteger(number)) {
      problems.push(`app/pubspec.yaml 的 build 号 "${build ?? '(缺失)'}" 必须是纯数字正整数（+N）`);
    } else if (number < PUBLISHED.build || (core !== PUBLISHED.core && number === PUBLISHED.build)) {
      problems.push(`app/pubspec.yaml 的 build 号 ${build} 不符合已发布基线 ${PUBLISHED.core}+${PUBLISHED.build}，同版可保持，换版必须递增`);
    }
  }
  if (pkgVersion && pubspec && pkgVersion !== pubspec.core) {
    problems.push(`版本号不一致：server ${pkgVersion} ≠ app ${pubspec.core}（发版前必须同步）`);
  }

  // ② Android applicationId
  const gradleFile = path.join(root, 'app', 'android', 'app', 'build.gradle.kts');
  const gradle = readText(gradleFile);
  const appId = parseApplicationId(gradle);
  info.androidApplicationId = appId;
  if (!exists(gradleFile)) problems.push('读不到 app/android/app/build.gradle.kts（文件不存在）');
  else if (appId !== LOCKED.androidApplicationId) {
    problems.push(
      `Android applicationId 必须是 ${LOCKED.androidApplicationId}，现在是 ${appId ?? '(没写)'}`
      + ' —— 改了等于换一个应用，老用户装不上更新',
    );
  }

  // ③ macOS bundle id（实际取值在 AppInfo.xcconfig，pbxproj 里引用它）
  const xcconfigFile = path.join(root, 'app', 'macos', 'Runner', 'Configs', 'AppInfo.xcconfig');
  const xcconfig = readText(xcconfigFile);
  const bundleId = parseBundleId(xcconfig);
  info.macosBundleId = bundleId;
  if (!exists(xcconfigFile)) problems.push('读不到 app/macos/Runner/Configs/AppInfo.xcconfig（文件不存在）');
  else if (bundleId !== LOCKED.macosBundleId) {
    problems.push(
      `macOS PRODUCT_BUNDLE_IDENTIFIER 必须是 ${LOCKED.macosBundleId}，现在是 ${bundleId ?? '(没写)'}`
      + ' —— 改了偏好设置/钥匙串/辅助功能授权全部失效',
    );
  }

  // ④ Windows Inno AppId
  const issFile = path.join(root, 'scripts', 'installer', 'orbis.iss');
  const iss = readText(issFile);
  const winAppId = parseInnoAppId(iss);
  info.windowsAppId = winAppId;
  if (!exists(issFile)) problems.push('读不到 scripts/installer/orbis.iss（文件不存在）');
  else if (winAppId !== LOCKED.windowsAppId) {
    problems.push(
      `Windows 安装包 AppId 必须是 ${LOCKED.windowsAppId}，现在是 ${winAppId ?? '(没写)'}`
      + ' —— 改了就不是覆盖升级，会在同一台机器上装出第二份 Orbis',
    );
  }

  return { problems, info };
}

function main() {
  const { problems, info } = checkReleaseMeta({ root: ROOT });
  if (problems.length) {
    console.log('✗ 发版元数据校验失败：');
    for (const p of problems) console.log(`  · ${p}`);
    console.log('\n这些是 docs/RELEASE.md 里"不可违反"的那几条；改之前先读它。');
    return 1;
  }
  console.log(
    `✓ 发版元数据一致（v${info.serverVersion} / app ${info.appVersion} / `
    + `${info.androidApplicationId} / ${info.macosBundleId} / Inno AppId 已锁定）`,
  );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
