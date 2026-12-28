/** 打包脚本的 Node 单测入口。Linux CI 可跑；不替代真实 flutter build。 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const tests = [
  'check-legacy-test.mjs',
  'check-style-test.mjs',
  'check-js-symbols-test.mjs',
  'check-release-meta-test.mjs',
  'sync-module-map-test.mjs',
  'eval-agent-docs-test.mjs',
  'check-licenses-test.mjs',
  'stage-macos-build-test.mjs',
  'prepare-macos-bundle-test.mjs',
  'stage-app-build-test.mjs',
  'prepare-windows-bundle-test.mjs',
  'slim-server-test.mjs',
  'pack-android-test.mjs',
];

/** 这一轮用自己的临时目录，跑完整个删掉，用例没删的也不会留下。 */
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-script-tests-'));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = TEMP;

let failed = 0;
for (const test of tests) {
  console.log(`\n== ${test} ==`);
  const result = spawnSync(process.execPath, [path.join(dir, test)], { stdio: 'inherit' });
  if (result.status !== 0) failed++;
}
try {
  fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch (err) {
  console.log(`临时目录没删干净：${TEMP}（${err.code}）`);
}
if (failed) {
  console.error(`\n${failed} script test file(s) failed`);
  process.exit(1);
}
console.log('\npack script unit tests passed');
