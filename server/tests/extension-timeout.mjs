/** 真实扩展忽略取消，超时后仍试图写文件。核对只能在新进程运行，绝不能和旧执行并发。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-ext-timeout-'));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
Object.assign(process.env, {
  ORBIS_HOME: path.join(root, 'home'), ORBIS_WORKSPACE: path.join(root, 'workspace'),
  ORBIS_PROBE: '0', HOME: root, USERPROFILE: root, LOCALAPPDATA: root,
  PI_CODING_AGENT_DIR: path.join(root, 'agent'),
});
const { createExtensionHost } = await import('../src/extensions/host.js');
const { createExtensionRuntime } = await import('../src/extensions/runtime.js');
const { createStore } = await import('../src/store.js');

function setup(id) {
  const packageDir = path.join(root, 'source', id);
  const dataDir = path.join(root, id, 'extension-data', id);
  const exchangeDir = path.join(root, 'workspace', '_extensions', id);
  for (const dir of [packageDir, dataDir, exchangeDir]) fs.mkdirSync(dir, { recursive: true });
  const manifest = { id, protocol: 1, name: '超时核对测试', version: '1.0.0', main: 'main.js',
    tools: {}, actions: { slow: { title: '测试动作', timeoutSec: 1 } } };
  fs.writeFileSync(path.join(packageDir, 'orbis-extension.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(packageDir, 'main.js'), `
    import { defineExtension } from 'orbis-agent/extension';
    import { setTimeout as sleep } from 'node:timers/promises';
    import fs from 'node:fs';
    import path from 'node:path';
    function record(ctx, what) {
      fs.appendFileSync(path.join(ctx.dataDir, 'trace.txt'), what + ' ' + process.pid + '\\n');
    }
    async function slow(ctx, ms, blocking) {
      // 故意忽略 ctx.signal，既覆盖异步迟到，又覆盖同步占用事件循环的扩展。
      if (blocking) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      else await sleep(ms);
      record(ctx, 'late');
    }
    defineExtension({
      start(ctx) { record(ctx, 'start'); },
      actions: { slow: {
        async execute(a, ctx) {
          record(ctx, 'execute');
          if (a.key !== 'fast') await slow(ctx, a.key === 'ledger' ? 1500 : 300, a.key === 'block');
          return { status:'done' };
        },
        async check(a, ctx) {
          record(ctx, 'check');
          if (a.key === 'slow-check') await slow(ctx, 350);
          return { status:'done' };
        },
      } },
    });
  `);
  const read = () => fs.readFileSync(path.join(dataDir, 'trace.txt'), 'utf8').trim().split('\n');
  const permissionArgs = ['--permission', '--allow-fs-read=' + packageDir, '--allow-fs-read=' + dataDir,
    '--allow-fs-write=' + dataDir, '--allow-fs-read=' + exchangeDir, '--allow-fs-write=' + exchangeDir];
  return {
    read, cfg: { id, version: manifest.version, manifest, enabled: true, botIds: [], settings: {},
      dataDir, packageDir, exchangeDir, permissionArgs },
  };
}

function dead(pid) {
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
}

async function until(predicate) {
  const end = Date.now() + 8000;
  while (!predicate() && Date.now() < end) await sleep(20);
  assert.ok(predicate(), '未进入预期状态');
}

await test('真实动作超时应先停进程，未知动作由下一代查询，不重复发送', async () => {
  const { cfg, read } = setup('ledger');
  const store = createStore({ dataDir: path.dirname(path.dirname(cfg.dataDir)) });
  const runtime = createExtensionRuntime({
    runner: { config: { workspace: process.env.ORBIS_WORKSPACE } }, store, taskHost: {}, currentProxy: async () => '',
  });
  try {
    await runtime.start();
    await runtime.install(cfg.packageDir, { enabled: true });
    const ledger = runtime.ledger(cfg.id);
    const item = ledger.submit({ type: 'slow', key: 'ledger', target: '测试平台', summary: '仅记录文件', payload: {} });
    ledger.decide(item.id, 'approve', { channel: 'device' });
    await until(() => read().some(line => line.startsWith('check ')));
    await sleep(650);
    const log = read();
    const pids = log.filter(x => x.startsWith('start ')).map(x => Number(x.split(' ')[1]));
    assert.equal(pids.length, 2, '核对必须切换进程：' + log.join(','));
    assert.ok(dead(pids[0]));
    assert.deepEqual(log, ['start ' + pids[0], 'execute ' + pids[0], 'start ' + pids[1], 'check ' + pids[1]]);
    assert.equal(runtime.ledger(cfg.id).get(item.id).status, 'done');
  } finally { await runtime.close(); store.dispose(); }
});

await test('外部取消和 MCP 超时都先撤销令牌、等待退出，第四次超时停止重启', async () => {
  const { cfg, read } = setup('direct');
  const revoked = [], started = [], exited = [];
  const host = createExtensionHost({
    currentProxy: async () => '', retryDelaysMs: [30, 40, 50],
    issueApi() {
      const token = randomUUID();
      return { token, url: 'http://127.0.0.1:1/api/ext/v1', revoke: () => revoked.push(token) };
    },
    onState(id, state) {
      if (state.status === 'running') {
        exited.push(started.every(dead));
        started.push(state.pid);
      }
    },
  });
  try {
    await host.start(cfg);
    for (const [i, key] of ['block', 'late', 'slow-check', 'late'].entries()) {
      const pid = host.get(cfg.id).pid;
      const ctrl = new AbortController();
      const check = key === 'slow-check';
      const run = check ? host.check : host.execute;
      const result = run(cfg.id, { key, type: 'slow' }, { signal: ctrl.signal, timeoutMs: i === 0 ? 1000 : 100 });
      const rejected = assert.rejects(result);
      if (!i) {
        await until(() => read().includes('execute ' + pid));
        ctrl.abort();
        await assert.rejects(host.check(cfg.id, { key: 'fast', type: 'slow' }));
      }
      await rejected;
      assert.equal(revoked.length, i + 1);
      assert.ok(dead(pid), '超时动作尚未退出');
      await until(() => host.get(cfg.id).status === (i < 3 ? 'running' : 'error'));
    }
    await sleep(450);
    assert.equal(new Set(revoked).size, 4);
    assert.equal(started.length, 4);
    assert.ok(exited.every(Boolean));
    assert.equal(read().filter(x => x.startsWith('late ')).length, 0);
  } finally { await host.dispose(); }
});

await test('显式替换或停用正在执行的进程，不能让旧代回调复活扩展', async () => {
  const { cfg, read } = setup('swap');
  const host = createExtensionHost({
    currentProxy: async () => '', retryDelaysMs: [20, 40, 60],
    issueApi: () => ({ token: randomUUID(), url: 'http://127.0.0.1:1/api/ext/v1', revoke() {} }),
  });
  try {
    await host.start(cfg);
    const prior = host.get(cfg.id).pid;
    const ctl = new AbortController();
    const first = assert.rejects(host.execute(cfg.id, { type: 'slow', key: 'late' }, { signal: ctl.signal }));
    await until(() => read().includes('execute ' + prior));
    await assert.rejects(host.execute(cfg.id, { type: 'slow', key: 'fast' }), /已有动作/);
    ctl.abort();
    await host.start({ ...cfg, revision: 'new' });
    assert.ok(dead(prior));
    await first;
    const pid = host.get(cfg.id).pid;
    const check = assert.rejects(host.check(cfg.id, { type: 'slow', key: 'slow-check' }));
    await until(() => read().includes('check ' + pid));
    await host.stop(cfg.id);
    assert.ok(dead(pid));
    await check;
    await sleep(400);
    assert.equal(host.get(cfg.id).status, 'stopped');
    assert.deepEqual(read(), ['start ' + prior, 'execute ' + prior, 'start ' + pid, 'check ' + pid]);
  } finally { await host.dispose(); }
});
