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
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(25);
  assert.ok(check(), '等待超时');
}
const gone = pid => { try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } };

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

await host.dispose();
api.closeAllConnections();
api.close();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
