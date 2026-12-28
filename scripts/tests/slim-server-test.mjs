/** 服务端依赖瘦身：哪些文件留、哪些删。真实追踪要联网，由打包时的实跑覆盖。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXTRA, keepFile, slimServer } from '../slim-server.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'Orbis-slim-server-'));
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log(`✓ ${name}`); }
function server(pkg, files = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'server-'));
  for (const [file, text] of Object.entries({ 'package.json': JSON.stringify(pkg), ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return dir;
}

const used = new Set(['ws/index.js', '@scope/a/dist/index.mjs', 'outer/index.js', 'outer/node_modules/inner/main.js']);

try {
  await test('用得到的代码留下，没人引用的删掉', () => {
    assert.equal(keepFile('ws/index.js', used), true);
    assert.equal(keepFile('ws/browser.js', used), false);
    assert.equal(keepFile('@napi-rs/canvas-win32-x64-msvc/skia.node', used), false);
  });
  await test('调试映射、类型声明和命令行快捷方式一律不带', () => {
    for (const name of ['ws/index.js.map', '@scope/a/dist/index.d.mts', 'typebox/build/index.d.ts', '.bin/pi.cmd']) {
      assert.equal(keepFile(name, new Set([...used, name])), false, name);
    }
  });
  await test('扩展能 import 的包整包留下，只去掉说明书里的图片', () => {
    assert.equal(keepFile('@earendil-works/pi-coding-agent/dist/core/unused.js', used), true);
    assert.equal(keepFile('@earendil-works/pi-coding-agent/docs/extensions.md', used), true);
    assert.equal(keepFile('@earendil-works/pi-coding-agent/docs/images/demo.png', used), false);
    assert.equal(keepFile('@earendil-works/pi-coding-agent/node_modules/undici/unused.js', used), false);
    assert.equal(keepFile('typebox/build/value/index.mjs', used), true);
  });
  await test('包描述和许可证跟着包走：包在就留，整包没用就一起删', () => {
    for (const base of ['package.json', 'LICENSE', 'NOTICE.txt', 'ThirdPartyNotices.txt']) {
      assert.equal(keepFile(`ws/${base}`, used), true, base);
      assert.equal(keepFile(`@scope/a/${base}`, used), true, base);
      assert.equal(keepFile(`outer/node_modules/inner/${base}`, used), true, base);
      assert.equal(keepFile(`@scope/unused/${base}`, used), false, base);
    }
  });
  await test('运行时才拼出路径的文件按名单留下', () => {
    assert.equal(keepFile('pdfjs-dist/legacy/build/pdf.worker.mjs', used), true);
    assert.equal(keepFile('pdfjs-dist/cmaps/GBK-EUC-H.bcmap', used), true);
    assert.equal(keepFile('pdfjs-dist/cmaps-old/x.bcmap', used), false);
  });
  await test('不在开发目录里动手；没有依赖就跳过', async () => {
    const dev = server({ dependencies: { ws: '1' } }, { 'tests/all.mjs': '', 'node_modules/ws/index.js': '' });
    await assert.rejects(slimServer(dev), /开发用的 server 目录/);
    assert.equal(fs.existsSync(path.join(dev, 'node_modules/ws/index.js')), true);
    assert.deepEqual(await slimServer(server({ dependencies: {} }, { 'node_modules/x.txt': '' })), { skipped: true });
    assert.deepEqual(await slimServer(server({ dependencies: { ws: '1' } })), { skipped: true });
  });
  await test('名单里的文件不见了就停下，一个文件都不删', async () => {
    const dir = server({ dependencies: { ws: '1' } }, { 'node_modules/ws/unused.js': '' });
    await assert.rejects(slimServer(dir), new RegExp(EXTRA[0].replaceAll('.', '\\.')));
    assert.equal(fs.existsSync(path.join(dir, 'node_modules/ws/unused.js')), true);
  });
  await test('自己的代码引用了没装上的包就停下；第三方的可选依赖不算', async () => {
    const extra = Object.fromEntries(EXTRA.map((name) => [`node_modules/${name}${name.endsWith('.mjs') ? '' : '/a.bcmap'}`, '']));
    const dir = server({ dependencies: { ws: '1' } }, { ...extra, 'src/index.js': '', 'node_modules/ws/index.js': '', 'node_modules/ws/old.js': '' });
    const warn = (name, from) => new Error(`Failed to resolve dependency "${name}":\nCannot find module '${name}' loaded from ${path.join(fs.realpathSync(dir), from)}`);
    const trace = (...warnings) => async () => ({ fileList: new Set(['src/index.js', 'node_modules/ws/index.js']), warnings: new Set(warnings) });
    await assert.rejects(slimServer(dir, { trace: trace(warn('lost-pkg/sub', 'src/index.js')) }), /没装全：lost-pkg\/sub/);
    assert.equal(fs.existsSync(path.join(dir, 'node_modules/ws/old.js')), true);
    const report = await slimServer(dir, { trace: trace(warn('bufferutil', 'node_modules/ws/index.js')) });
    assert.deepEqual([report.kept, report.removed], [EXTRA.length + 1, 1]);
    assert.equal(fs.existsSync(path.join(dir, 'node_modules/ws/old.js')), false);
  });
  console.log(`\n${passed}/${passed} 通过`);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
