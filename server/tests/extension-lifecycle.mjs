/** 扩展出错和停止时的表现。真实子进程：失败原因要说得清，停止时要收好尾，不留下它启动的程序。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createExtensionHost } from '../src/extensions/host.js';
import { createWire } from '../src/extensions/mcp-wire.js';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-lifecycle-')));
const secret = 'sk-' + randomUUID();
const logs = [];
const api = http.createServer((req, res) => { req.resume(); res.end('{}'); }).listen(0, '127.0.0.1');
await once(api, 'listening');
const host = createExtensionHost({
  issueApi: () => ({ url: 'http://127.0.0.1:' + api.address().port + '/api/ext/v1', token: randomUUID(), revoke() {} }),
  currentProxy: async () => '', onLog: (id, line) => logs.push(line), retryDelaysMs: [],
});
const caller = { botId: 'one', botName: '编辑', roomId: 'room1', taskRunId: null, callId: 'call_1' };
const HEAD = `import { defineExtension } from 'orbis-agent/extension';
import fs from 'node:fs';
import path from 'node:path';
const tool = run => ({ description: '测试', input: { type: 'object' }, run });
`;

function fixture(id, body, { processes = false } = {}) {
  const dirs = Object.fromEntries(['packageDir', 'dataDir', 'exchangeDir'].map(name => [name, path.join(root, id, name)]));
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dirs.packageDir, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(dirs.packageDir, 'main.js'), body);
  const permissionArgs = ['--permission', '--allow-fs-read=' + dirs.packageDir];
  for (const dir of [dirs.dataDir, dirs.exchangeDir]) permissionArgs.push('--allow-fs-read=' + dir, '--allow-fs-write=' + dir);
  if (processes) permissionArgs.push('--allow-child-process');
  return { ...dirs, id, permissionArgs, enabled: true, version: '1.0.0', revision: 1, settings: { code: secret },
    secretKeys: ['code'], botIds: ['one'], rooms: [], manifest: { protocol: 1, id, name: '测试', version: '1.0.0',
      main: 'main.js', permissions: [], settings: {}, actions: { share: { title: '分享', timeoutSec: 1 } },
      tools: { work: { title: '干活', effect: 'read', timeoutSec: 1 } } } };
}
async function until(check, ms = 15_000) { // 机器忙时，Windows 收掉一棵进程树要好几秒
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(25);
  assert.ok(check(), '等待超时');
}
// 经命令行窗口启动，中间多隔一层，父进程先退出就再也找不到它。
const RUN_KID = `import { exec } from 'node:child_process';
async function runKid(c) {
  const file = path.join(c.dataDir, 'kid.cjs'), pid = path.join(c.dataDir, 'pid');
  fs.writeFileSync(file, 'require("node:fs").writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);');
  // Node 继承权限时可能把路径中的空格当成分隔符。探针只需读取自身、写入 PID。
  exec('"' + process.execPath + '" --permission "--allow-fs-read=' + file + '" "--allow-fs-write=' + pid + '" "' + file + '" "' + pid + '"');
  while (!fs.existsSync(pid) || !fs.readFileSync(pid, 'utf8')) await new Promise(resolve => setTimeout(resolve, 20));
}
`;
const read = (cfg, name) => { try { return fs.readFileSync(path.join(cfg.dataDir, name), 'utf8'); } catch { return ''; } };
const gone = pid => { try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } };

await test('多行 JSON 的大括号不影响握手，完整密钥、长片段与短单行密钥仍打码', async () => {
  const cfg = fixture('multiline', HEAD + `defineExtension({
    start(c) { c.log(c.settings.code); c.log(c.settings.short); },
    tools: { work: tool((_, c) => c.settings.code + ' | ' + c.settings.short + ' | ' + c.settings.code.split('\\n')[1].trim()) },
    actions: { share: { execute() {} } },
  });`);
  const eight = '"' + randomUUID().slice(0, 3) + '": 7';
  const short = randomUUID().slice(0, 6);
  cfg.settings = { code: '{\r\n' + eight + '\r\n}', short };
  cfg.secretKeys.push('short');
  logs.length = 0;
  try {
    await host.start(cfg);
    const result = await host.call(cfg.id, 'work', {}, { caller });
    assert.equal(result.content[0].text, '[已隐藏] | [已隐藏] | [已隐藏]');
    await until(() => logs.includes('[已隐藏]'));
    assert.ok(!JSON.stringify(logs).includes(eight));
    assert.ok(!JSON.stringify(logs).includes(short));
  } finally { await host.stop(cfg.id); }
});

await test('启动失败说得出原因：自己抛的、缺依赖的、写错语法的，都不带密钥和安装目录', async () => {
  const cases = [
    ['throws', HEAD + `defineExtension({ start(c) { throw Error('平台没连上 ' + c.settings.code); }, tools: { work: tool(() => 1) },
      actions: { share: { execute() {} } } });`, /平台没连上 \[已隐藏\]/],
    ['missing', `import 'not-installed-here';`, /Cannot find package 'not-installed-here'/],
    ['syntax', 'const = 1;', /SyntaxError/],
    ['silent', 'process.exit(3);', /进程意外退出/],
  ];
  for (const [id, body, reason] of cases) {
    const cfg = fixture(id, body);
    await assert.rejects(host.start(cfg), err => {
      assert.match(err.message, reason, id);
      assert.equal(err.redacted, true);
      for (const hidden of [secret, cfg.packageDir]) assert.ok(!err.message.includes(hidden), id + ' ' + err.message);
      return true;
    });
    assert.match(host.get(id).reason, reason);
    await host.stop(id);
  }
});

await test('工具和动作的错误带着位置写进日志，超时也有记录，交给调用方的说法看得懂', async () => {
  const cfg = fixture('errors', HEAD + `defineExtension({
    tools: { work: tool(async ({ slow }) => { if (slow) await new Promise(() => {}); throw Error('没有找到「新品海报」'); }) },
    actions: { share: { async execute(a, c) { throw Error('平台返回 403 ' + c.settings.code); } } },
  });`);
  await host.start(cfg);
  logs.length = 0;
  await assert.rejects(host.call(cfg.id, 'work', {}, { caller }), { message: '没有找到「新品海报」' });
  await assert.rejects(host.execute(cfg.id, { type: 'share', key: 'a' }), { message: '平台返回 403 [已隐藏]' });
  await until(() => logs.some(line => line.includes('403')) && logs.some(line => line.includes('main.js')));
  assert.ok(logs.some(line => line.includes('没有找到「新品海报」')));
  await assert.rejects(host.call(cfg.id, 'work', { slow: true }, { caller }), { message: '超过 1 秒没有返回' });
  assert.ok(logs.some(line => /work.*超过 1 秒/.test(line)));
  assert.ok(!JSON.stringify(logs).includes(secret));
  await host.stop(cfg.id);
});

await test('停止时先让正在做的事收尾，再结束它启动的程序，经命令行窗口启动的也不留下', async () => {
  const cfg = fixture('closing', HEAD + RUN_KID + `defineExtension({
    start: runKid,
    tools: { work: tool(async (_, c) => {
      const file = path.join(c.dataDir, 'items.json');
      fs.writeFileSync(file, '{"items":[');
      await new Promise(resolve => setTimeout(resolve, 200));
      fs.writeFileSync(file, '{"items":[1]}');
    }) },
    actions: { share: { execute() {} } },
  });`, { processes: true });
  await host.start(cfg);
  const pid = Number(read(cfg, 'pid'));
  try {
    const call = assert.rejects(host.call(cfg.id, 'work', {}, { caller }));
    await until(() => read(cfg, 'items.json'));
    await host.stop(cfg.id);
    await call;
    assert.equal(read(cfg, 'items.json'), '{"items":[1]}');
    await until(() => gone(pid));
  } finally { if (!gone(pid)) process.kill(pid, 'SIGKILL'); }
});

await test('核心突然消失时，正在对外执行的动作立刻停手，不会和重启后的核对撞上', async () => {
  const cfg = fixture('cutoff', HEAD + `defineExtension({
    tools: { work: tool(() => 1) },
    actions: { share: { async execute(action, c) {
      fs.writeFileSync(path.join(c.dataDir, 'begin'), '1');
      await new Promise(resolve => setTimeout(resolve, 200));
      fs.writeFileSync(path.join(c.dataDir, 'sent'), '1');
      return { status: 'done' };
    } } },
  });`);
  const grant = { url: 'http://127.0.0.1:' + api.address().port + '/api/ext/v1', token: randomUUID() };
  const wire = createWire(cfg, grant, '', { log() {}, onClose() {} });
  await wire.open(AbortSignal.timeout(10_000));
  const run = assert.rejects(wire.action({ type: 'share' }, false, { timeoutMs: 5000 }));
  await until(() => read(cfg, 'begin'));
  await wire.close(); // 只关输入，和核心消失时扩展看到的一样
  await run;
  assert.equal(read(cfg, 'sent'), '');
});

await test('扩展崩溃时也不留下它启动的程序，日志里看得到崩溃的原因', async () => {
  const cfg = fixture('crashing', HEAD + RUN_KID + `defineExtension({
    start: runKid,
    tools: { work: tool(() => { setTimeout(() => { throw Error('登录信息突然失效'); }); return 1; }) },
    actions: { share: { execute() {} } },
  });`, { processes: true });
  await host.start(cfg);
  const pid = Number(read(cfg, 'pid'));
  try {
    await host.call(cfg.id, 'work', {}, { caller });
    await until(() => host.get(cfg.id).status === 'error');
    await until(() => gone(pid));
    assert.ok(logs.some(line => line.includes('登录信息突然失效')));
  } finally { if (!gone(pid)) process.kill(pid, 'SIGKILL'); }
  await host.stop(cfg.id);
});

await test('用 fork 开的子进程正常退出，不会报成失败，也不连累扩展', async () => {
  const cfg = fixture('forking', HEAD + `import { fork } from 'node:child_process';
  import { once } from 'node:events';
  defineExtension({
    tools: { work: tool(async (_, c) => {
      const file = path.join(c.dataDir, 'helper.mjs');
      fs.writeFileSync(file, 'process.send("ok", () => process.disconnect());');
      const kid = fork(file);
      const [[message], [code]] = await Promise.all([once(kid, 'message'), once(kid, 'exit')]);
      return message + ' ' + code;
    }) },
    actions: { share: { execute() {} } },
  });`, { processes: true });
  cfg.manifest.tools.work.timeoutSec = 20;
  await host.start(cfg);
  for (let i = 0; i < 2; i++) {
    assert.equal((await host.call(cfg.id, 'work', {}, { caller })).content[0].text, 'ok 0');
  }
  await host.stop(cfg.id);
});

await test('不肯停下的扩展到点就结束，不拖住后面的操作', async () => {
  const cfg = fixture('stubborn', HEAD + `defineExtension({
    tools: { work: tool(() => { for (;;); }) }, actions: { share: { execute() {} } },
  });`);
  await host.start(cfg);
  const { pid } = host.get(cfg.id);
  const call = assert.rejects(host.call(cfg.id, 'work', {}, { caller }));
  await sleep(200);
  const began = Date.now();
  await host.stop(cfg.id);
  await call;
  assert.ok(Date.now() - began < 5000);
  await until(() => gone(pid));
});

await host.dispose();
api.closeAllConnections();
api.close();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
