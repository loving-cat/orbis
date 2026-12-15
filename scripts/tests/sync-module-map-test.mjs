/**
 * `scripts/sync-module-map.mjs` 自测：
 *
 *   node scripts/tests/sync-module-map-test.mjs
 *
 * 生成器最容易骗人的两种样子：
 *   · 摘要提取正则写歪了，全表都变成「(无文件头说明)」而没人发现；
 *   · --check 永远返回"一致"（比对了错的字符串 / 复用了同一个对象）。
 *
 * 所以这里既验摘要口径（正反夹具），也在临时仓库里跑一遍真实的
 * write → check → 加文件 → check 流程。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  collectModules,
  renderSection,
  splice,
  summaryOfDart,
  summaryOfJs,
  syncMap,
  tidy,
} from '../sync-module-map.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const GENERATOR = path.join(REPO_ROOT, 'scripts', 'sync-module-map.mjs');
const START = '<!-- module-map:auto:start -->';
const END = '<!-- module-map:auto:end -->';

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

test('tidy：去掉注释前缀，只留第一句，表格竖线换成全角', () => {
  assert.equal(tidy(' * 房间未读数的**单一真源**（纯逻辑）。后面还有一堆话'), '房间未读数的**单一真源**（纯逻辑）');
  assert.equal(tidy('/// 窗口状态与原生动作端口；界面不直接依赖平台通道。'), '窗口状态与原生动作端口');
  assert.equal(tidy(' *'), '');
  assert.equal(tidy(' * ----------'), '');
  assert.equal(tidy(' * a | b'), 'a ／ b');
  // 超长要截断并加省略号
  const long = tidy(` * ${'字'.repeat(200)}`);
  assert.ok(long.endsWith('…') && long.length <= 91, `太长没截：${long.length}`);
});

test('summaryOfJs：取块注释第一句；没有注释返回空串', () => {
  const src = '/**\n * 模型的思考档位计算（纯逻辑）。\n *\n * 细节从第二行起不算。\n */\nimport x from "y";\n';
  assert.equal(summaryOfJs(src), '模型的思考档位计算（纯逻辑）');
  assert.equal(summaryOfJs('export const a = 1;\n'), '');
  // 以 // 开头的行注释不算 JS 文件头（口径是块注释）
  assert.equal(summaryOfJs('// 行注释\n'), '');
});

test('summaryOfDart：取前 60 行里第一段 /// 的首句（import 在前面也能找到）', () => {
  const src = "import 'dart:async';\n\n/// 窗口状态与原生动作端口；细节略。\nabstract class A {}\n";
  assert.equal(summaryOfDart(src), '窗口状态与原生动作端口');
  assert.equal(summaryOfDart('class A {}\n'), '');
  const late = `${Array(70).fill('// 填充').join('\n')}\n/// 太靠后了\n`;
  assert.equal(summaryOfDart(late), '', '超出前 60 行就不取（避免抓到实现里的注释）');
});

test('collectModules：两个目录都扫，排序稳定，缺头写「(无文件头说明)」', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-map-'));
  const put = (rel, body) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, 'utf8');
  };
  put('server/src/b.js', '/**\n * 第二个模块。\n */\n');
  put('server/src/a.js', '/**\n * 第一个模块。\n */\n');
  put('server/src/runner/c.js', '/**\n * 子目录模块。\n */\n');
  put('server/src/nohead.js', 'export const x = 1;\n');
  put('app/lib/w.dart', '/// 客户端模块。\nclass W {}\n');
  const m = collectModules({ root });
  assert.deepEqual(m.server.map((r) => r.rel), [
    'server/src/a.js', 'server/src/b.js', 'server/src/nohead.js', 'server/src/runner/c.js',
  ]);
  assert.equal(m.server[0].summary, '第一个模块');
  assert.match(m.server[2].summary, /^\(无文件头说明\)$/);
  assert.deepEqual(m.app.map((r) => r.rel), ['app/lib/w.dart']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('splice：只替换标记之间，标记外面一个字不碰；缺标记要报错', () => {
  const doc = `头\r\n${START}\r\n旧的\r\n${END}\r\n尾巴\r\n`;
  const r = splice(doc, '### 新\n| a | b |');
  assert.equal(r.ok, true);
  assert.ok(r.text.startsWith('头\r\n'));
  assert.ok(r.text.endsWith(`${END}\r\n尾巴\r\n`));
  assert.ok(!r.text.includes('旧的'));
  // 生成段必须是 CRLF（仓库文档统一 CRLF）
  assert.equal(r.text.replace(/\r\n/g, '').includes('\n'), false, '生成段里出现了裸 LF');
  assert.equal(splice('没有标记', 'x').ok, false);
});

test('renderSection：两个小标题带文件数，缺头的文件会给出提示', () => {
  const s = renderSection({
    server: [{ rel: 'server/src/a.js', summary: '甲' }, { rel: 'server/src/b.js', summary: '(无文件头说明)' }],
    app: [{ rel: 'app/lib/w.dart', summary: '乙' }],
  });
  assert.match(s, /### 服务端 `server\/src`（2 个文件）/);
  assert.match(s, /### 客户端 `app\/lib`（1 个文件）/);
  assert.match(s, /其中 1 个文件还没有文件头说明/);
});

test('★ 端到端：write 后一致；加一个文件后 --check 判红', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-map-e2e-'));
  const put = (rel, body) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, 'utf8');
  };
  put('server/src/a.js', '/**\n * 甲模块。\n */\n');
  put('app/lib/w.dart', '/// 乙模块。\n');
  put('docs/MODULE-MAP.md', `# 模块地图\r\n\r\n说明。\r\n\r\n${START}\r\n${END}\r\n\r\n## 测试地图\r\n`);

  let r = syncMap({ root });
  assert.equal(r.status, 'stale', '还没生成时应当是 stale');
  r = syncMap({ root, write: true });
  assert.equal(r.status, 'stale');
  assert.equal(r.changed, true);
  const doc = fs.readFileSync(path.join(root, 'docs', 'MODULE-MAP.md'), 'utf8');
  assert.match(doc, /`server\/src\/a\.js` \| 甲模块/);
  assert.match(doc, /`app\/lib\/w\.dart` \| 乙模块/);
  assert.match(doc, /## 测试地图/, '标记之外的内容必须原样保留');
  assert.equal(doc.replace(/\r\n/g, '').includes('\n'), false, '整份文档必须是 CRLF');

  assert.equal(syncMap({ root }).status, 'consistent', '写完之后必须是一致的');
  assert.equal(syncMap({ root, write: false }).changed, false, '一致时不该再动文件');

  // 旧版地图的手写区有 CRCRLF。重复回车会让 Git 把整份文件当作非文本。
  put('docs/MODULE-MAP.md', doc.replace(/\r\n/g, '\r\r\n'));
  assert.equal(syncMap({ root }).status, 'stale', '重复回车需要修复');
  syncMap({ root, write: true });
  assert.equal(fs.readFileSync(path.join(root, 'docs/MODULE-MAP.md'), 'utf8'), doc);
  assert.equal(syncMap({ root, write: true }).changed, false);
  // Linux 检出 LF 正常，显式生成时仍统一写成 CRLF。
  put('docs/MODULE-MAP.md', doc.replace(/\r\n/g, '\n'));
  assert.equal(syncMap({ root }).status, 'consistent');
  syncMap({ root, write: true });
  assert.equal(fs.readFileSync(path.join(root, 'docs/MODULE-MAP.md'), 'utf8'), doc);

  // 新增一个文件 → 地图过期
  put('server/src/b.js', '/**\n * 丙模块。\n */\n');
  assert.equal(syncMap({ root }).status, 'stale');
  syncMap({ root, write: true });
  assert.match(fs.readFileSync(path.join(root, 'docs', 'MODULE-MAP.md'), 'utf8'), /丙模块/);

  // 标记被删掉 → 明确报错，不猜位置
  put('docs/MODULE-MAP.md', '# 模块地图\r\n没有标记\r\n');
  assert.equal(syncMap({ root }).status, 'no-markers');
  fs.rmSync(root, { recursive: true, force: true });
});

test('CLI：真实仓库 --check 绿灯（CI 跑的就是这条）', () => {
  const run = spawnSync(process.execPath, [GENERATOR, '--check'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, `应当绿灯：\n${run.stdout}\n${run.stderr}`);
  assert.match(run.stdout, /模块地图与仓库一致/);
});

const failed = results.filter((r) => !r.ok);
console.log(`\nsync-module-map: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exit(1);
