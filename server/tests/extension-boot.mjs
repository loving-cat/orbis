/** 真实服务入口与扩展子进程。恢复的任务第一轮就要有扩展工具，但扩展迟迟连不上时不能拖住恢复。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-boot-order-')));
const dataDir = path.join(root, 'store'), workspace = path.join(root, 'workspace');
const dir = path.join(root, 'slow'), host = '127.0.0.1';
const saved = path.join(dataDir, 'extension-data', 'slow');
const flag = name => path.join(saved, name);
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  ['SYSTEMROOT','PATH','WINDIR','PATHEXT','COMSPEC'].includes(name.toUpperCase())));
Object.assign(env, { ORBIS_HOME: dataDir, ORBIS_WORKSPACE: workspace, HOME: root, USERPROFILE: root,
  LOCALAPPDATA: root, APPDATA: root, XDG_DATA_HOME: root, ORBIS_HOST: host, ORBIS_DISCOVERY: '0',
  ORBIS_TLS: '0', ORBIS_PROBE: '0', ORBIS_LESSON_REFLECT: '0', PI_CODING_AGENT_DIR: path.join(root, 'agent') });
Object.assign(process.env, env);
const { createExtensionRegistry } = await import('../src/extensions/registry.js');
const probe = net.createServer();
probe.listen(0, host);
await once(probe, 'listening');
env.ORBIS_PORT = String(probe.address().port);
await new Promise(done => probe.close(done));
let service, exit, restored = false, ready = false;
async function until(check) {
  const limit = Date.now() + 24000;
  while (!check()) {
    assert.equal(service.exitCode, null, '服务提前退出');
    assert.ok(Date.now() < limit, '等待服务启动标记超时');
    await sleep(40);
  }
}

try {
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'orbis-extension.json'), JSON.stringify({
    protocol: 1, main: 'main.mjs', name: '延迟启动', version: '1.0.0', id: 'slow',
  }));
  fs.writeFileSync(path.join(dir, 'main.mjs'), `
    import { defineExtension } from 'orbis-agent/extension';
    import fs from 'node:fs';
    import path from 'node:path';
    import { setTimeout as delay } from 'node:timers/promises';
    defineExtension({async start(ctx) {
      const flag = name => path.join(ctx.dataDir, name);
      fs.writeFileSync(flag('waiting'), '1');
      const end = Date.now() + 12000;
      while (!fs.existsSync(flag('release')) && Date.now() < end) await delay(20);
      fs.writeFileSync(flag('finished'), '1');
    }});
  `);
  const registry = createExtensionRegistry({ dataDir, workspace });
  await registry.install(dir, { enabled: true });
  await registry.close();
  const entry = path.resolve(import.meta.dirname, '../src/index.js');
  let begin;
  function open() {
    service = spawn(process.execPath, [entry], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    exit = once(service, 'exit');
    restored = ready = false;
    begin = Date.now();
    let output = '';
    function log(chunk) {
      output = (output + chunk).slice(-10000);
      if (restored || !output.includes('任务恢复扫描完成')) return;
      restored = true;
      ready = fs.existsSync(flag('finished'));
    }
    service.stdout.setEncoding('utf8').on('data', log);
    service.stderr.setEncoding('utf8').on('data', log);
  }
  open();
  await until(() => fs.existsSync(flag('waiting')));
  await until(() => restored || fs.existsSync(flag('finished')));
  console.log(JSON.stringify({ restored, finished: fs.existsSync(flag('finished')), elapsedMs: Date.now() - begin }));
  assert.ok(restored && !fs.existsSync(flag('finished')), '恢复队列被扩展握手阻塞');
  fs.writeFileSync(flag('release'), '1');
  await until(() => fs.existsSync(flag('finished')));
  console.log('PASS 等待握手的扩展不阻塞任务恢复，释放后照常运行');

  service.kill('SIGKILL');
  await exit;
  fs.unlinkSync(flag('finished'));
  open(); // release 还在，这次扩展马上就能连上。
  await until(() => restored);
  console.log(JSON.stringify({ ready, elapsedMs: Date.now() - begin }));
  assert.ok(ready, '扩展还没连上就恢复了任务，任务的第一轮没有扩展工具');
  console.log('PASS 扩展能及时连上时，先连上再恢复任务');
} finally {
  if (service && service.exitCode == null && service.signalCode == null) { service.kill('SIGKILL'); await exit; }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 6 });
}
