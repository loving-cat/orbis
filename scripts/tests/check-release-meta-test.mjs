/**
 * `scripts/check-release-meta.mjs` 自测：
 *
 *   node scripts/tests/check-release-meta-test.mjs
 *
 * 四条红线各要**红绿各跑一次**：一个"只读文件、永远返回空 problems"的守卫
 * 是最容易骗过 review 的东西，所以这里每条都先证明它真会红。
 *
 * 夹具在临时根里造出一整套最小发版元数据（package.json / pubspec.yaml /
 * build.gradle.kts / AppInfo.xcconfig / orbis.iss），不碰真仓库。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

import {
  LOCKED,
  checkReleaseMeta,
  parseApplicationId,
  parseBundleId,
  parseInnoAppId,
  parsePackageVersion,
  parsePubspecVersion,
} from '../check-release-meta.mjs';

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`✗ ${name}\n  ${err?.message || err}`);
  }
}

const GOOD = {
  'server/package.json': JSON.stringify({ name: 'orbis-agent', version: '2.1.5' }, null, 2),
  'app/pubspec.yaml': `name: orbis_app\nversion: 2.1.5+38\n`,
  'app/android/app/build.gradle.kts': `android {\n  defaultConfig {\n    applicationId = "${LOCKED.androidApplicationId}"\n  }\n}\n`,
  'app/macos/Runner/Configs/AppInfo.xcconfig': `PRODUCT_NAME = Orbis\nPRODUCT_BUNDLE_IDENTIFIER = ${LOCKED.macosBundleId}\n`,
  'scripts/installer/orbis.iss': `#define MyAppName "Orbis"\n#define MyAppId "${LOCKED.windowsAppId}"\n`,
};

/** 造一棵最小仓库树；overrides 里给 null 表示删掉这个文件。 */
function fixture(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-release-'));
  const files = { ...GOOD, ...overrides };
  for (const [rel, body] of Object.entries(files)) {
    if (body == null) continue;
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, 'utf8');
  }
  return root;
}

const check = (overrides) => {
  const root = fixture(overrides);
  try {
    return checkReleaseMeta({ root });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

test('解析器：pubspec 的 `2.1.3+36` 拆成 core + build', () => {
  assert.deepEqual(parsePubspecVersion('version: 2.1.3+36\n'), { raw: '2.1.3+36', core: '2.1.3', build: '36' });
  assert.deepEqual(parsePubspecVersion('version: 2.1.3\n'), { raw: '2.1.3', core: '2.1.3', build: null });
  assert.equal(parsePubspecVersion('name: x\n'), null);
  assert.equal(parsePackageVersion('{"version":"9.9.9"}'), '9.9.9');
  assert.equal(parsePackageVersion('not json'), null);
  assert.equal(parseApplicationId('applicationId "a.b.c"'), 'a.b.c');
  assert.equal(parseApplicationId('applicationId = "a.b.c"'), 'a.b.c');
  assert.equal(parseApplicationId('namespace = "x"'), null);
  assert.equal(parseBundleId('PRODUCT_BUNDLE_IDENTIFIER = io.a.b\n'), 'io.a.b');
  assert.equal(parseBundleId('PRODUCT_BUNDLE_IDENTIFIER = $(WRAPPED)\n'), null, '引用变量不算实际取值');
  assert.equal(parseInnoAppId('#define MyAppId "{{GUID}"'), '{{GUID}');
});

test('★ 基线：合法的一套元数据绿灯，并且把实际值读出来', () => {
  const { problems, info } = check();
  assert.deepEqual(problems, []);
  assert.equal(info.serverVersion, '2.1.5');
  assert.equal(info.appVersion, '2.1.5+38');
  assert.equal(info.androidApplicationId, LOCKED.androidApplicationId);
  assert.equal(info.macosBundleId, LOCKED.macosBundleId);
  assert.equal(info.windowsAppId, LOCKED.windowsAppId);
});

test('★ 版本号不一致必红', () => {
  const { problems } = check({ 'server/package.json': '{"version":"2.1.6"}' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /版本号不一致：server 2\.1\.6 ≠ app 2\.1\.5/);
});

test('★ 标准预发布是合法 semver：2.2.0-rc.1 必须绿灯', () => {
  const r = check({
    'server/package.json': '{"version":"2.2.0-rc.1"}',
    'app/pubspec.yaml': 'version: 2.2.0-rc.1+39\n',
  });
  assert.deepEqual(r.problems, [], r.problems.join(' | '));
  assert.equal(r.info.serverVersion, '2.2.0-rc.1');
  assert.equal(r.info.appVersion, '2.2.0-rc.1+39');
});

test('★ 日期后缀必红（-20261208 不是合法预发布）', () => {
  const r = check({
    'server/package.json': '{"version":"2.1.3-20261208"}',
    'app/pubspec.yaml': 'version: 2.1.3-20261208+36\n',
  });
  assert.ok(r.problems.some((p) => /不是合法 semver/.test(p)), r.problems.join(' | '));
});

test('★ 平台后缀 / 其它非标后缀必红（不是合法 semver）', () => {
  let r = check({ 'server/package.json': '{"version":"2.1.3-win"}' });
  assert.ok(r.problems.some((p) => /不是合法 semver/.test(p)), r.problems.join(' | '));

  r = check({ 'app/pubspec.yaml': 'version: 2.1.3-macos\n' });
  assert.ok(r.problems.some((p) => /核心部分不是合法 semver/.test(p)), r.problems.join(' | '));

  // 预发布形态必须是 alpha/beta/rc + 数字：-rc / -rc.x / -preview.1 都不行
  r = check({ 'server/package.json': '{"version":"2.2.0-rc"}' });
  assert.ok(r.problems.some((p) => /不是合法 semver/.test(p)), r.problems.join(' | '));
  r = check({ 'server/package.json': '{"version":"2.2.0-preview.1"}' });
  assert.ok(r.problems.some((p) => /不是合法 semver/.test(p)), r.problems.join(' | '));

  r = check({ 'app/pubspec.yaml': 'version: 2.1.3+36b\n' });
  assert.ok(r.problems.some((p) => /build 号 .* 必须是纯数字/.test(p)), r.problems.join(' | '));
});

function versionPair(core, suffix) {
  return check({
    'server/package.json': JSON.stringify({ version: core }),
    'app/pubspec.yaml': `version: ${core}${suffix}\r\n`,
  }).problems;
}

test('离线副本也要求唯一的正整数构建号，不能截掉多余后缀', () => {
  for (const suffix of ['', '+', '+0', '+-1', '+1.5', '+abc', '+36+37', '+36+', '+9007199254740992']) {
    const problems = versionPair('2.1.3', suffix);
    assert.ok(problems.some((p) => /build 号/.test(p)), `误放行 2.1.3${suffix}`);
  }
});

test('以已发布的 2.1.5+38 为准，同版可保持，不能回退，换版本必须递增', () => {
  assert.deepEqual(versionPair('2.1.5', '+38'), []);
  assert.deepEqual(versionPair('2.1.5', '+39'), []);
  assert.match(versionPair('2.1.5', '+37').join(' '), /build 号.*38/);
  for (const core of ['2.1.6', '2.2.0-rc.1']) {
    assert.match(versionPair(core, '+38').join(' '), /build 号.*38/);
    assert.deepEqual(versionPair(core, '+39'), []);
  }
});

test('★ Android applicationId 被改必红', () => {
  const { problems } = check({
    'app/android/app/build.gradle.kts': 'android { defaultConfig { applicationId = "com.example.orbis" } }',
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Android applicationId 必须是 /);
  assert.ok(problems[0].includes(LOCKED.androidApplicationId), '报错里要带锁定的那个值');
});

test('★ macOS bundle id 被改必红', () => {
  const { problems } = check({
    'app/macos/Runner/Configs/AppInfo.xcconfig': 'PRODUCT_BUNDLE_IDENTIFIER = io.example.orbis\n',
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /macOS PRODUCT_BUNDLE_IDENTIFIER 必须是 /);
  assert.ok(problems[0].includes(LOCKED.macosBundleId), '报错里要带锁定的那个值');
});

test('★ Windows Inno AppId 被改必红', () => {
  const { problems } = check({
    'scripts/installer/orbis.iss': '#define MyAppId "{{11111111-2222-3333-4444-555555555555}"\n',
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Windows 安装包 AppId 必须是/);
});

test('★ 缺文件也要说清缺哪个（不是静默通过）', () => {
  const r = check({ 'app/pubspec.yaml': null, 'scripts/installer/orbis.iss': null });
  assert.ok(r.problems.some((p) => /读不到 app\/pubspec\.yaml（文件不存在）/.test(p)), r.problems.join(' | '));
  assert.ok(r.problems.some((p) => /读不到 scripts\/installer\/orbis\.iss（文件不存在）/.test(p)), r.problems.join(' | '));
});

test('文件在但字段缺失：说“没有 version 字段”，不冒充文件不存在', () => {
  const r = check({ 'server/package.json': '{"name":"orbis-agent"}', 'app/pubspec.yaml': 'name: orbis_app\n' });
  assert.ok(r.problems.some((p) => /server\/package\.json 里没有 version 字段/.test(p)), r.problems.join(' | '));
  assert.ok(r.problems.some((p) => /app\/pubspec\.yaml 里没有 version 字段/.test(p)), r.problems.join(' | '));
});

test('真实仓库：当前元数据绿灯（版本、包名、AppId 都对得上）', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const { problems } = checkReleaseMeta({ root: repoRoot });
  assert.deepEqual(problems, [], problems.join(' | '));
});

const failed = results.filter((r) => !r.ok);
console.log(`\ncheck-release-meta: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
