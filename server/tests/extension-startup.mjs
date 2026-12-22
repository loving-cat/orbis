/** 已安装扩展开机握手失败可以自动恢复。首次安装与更新仍由安装事务处理失败。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createExtensionRegistry } from '../src/extensions/registry.js';
import { createExtensionHost } from '../src/extensions/host.js';

async function until(condition) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    if (condition()) return;
    await sleep(20);
  }
  assert.fail('扩展未按期重试');
}

function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-cold-start-')));
  const dataDir = path.join(root, 'home'), workspace = path.join(root, 'work');
  const source = path.join(root, 'package');
  fs.mkdirSync(source);
  const id = 'restart';
  fs.writeFileSync(path.join(source, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(source, 'orbis-extension.json'), JSON.stringify({
    protocol: 1, id, name: '临时服务', version: '1.0.0', main: 'main.js',
  }));
  fs.writeFileSync(path.join(source, 'main.js'), `
    import { defineExtension } from 'orbis-agent/extension';
    import fs from 'node:fs';
    import path from 'node:path';
    defineExtension({ start({dataDir}) {
      fs.appendFileSync(path.join(dataDir, 'calls'), '1');
      if (!fs.existsSync(path.join(dataDir, 'available'))) throw Error('临时平台不可用');
    }});
  `);
  const dir = path.join(dataDir, 'extension-data', id);
  const count = () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').length;
  const tokens = new Set();
  let seq = 0;
  const host = createExtensionHost({
    currentProxy: async () => '', retryDelaysMs: [80, 80, 80],
    issueApi() {
      const token = 'cold-launch-token-' + ++seq;
      tokens.add(token);
      return { url: 'http://127.0.0.1:1/api/ext/v1', token, revoke: () => tokens.delete(token) };
    },
  });
  const opts = { dataDir, workspace };
  const registry = createExtensionRegistry({ ...opts, start: host.start, stop: host.stop });
  return { host, registry, source, id, dir, tokens, count,
    async seed() {
      const old = createExtensionRegistry(opts);
      await old.install(source, { enabled: true });
      await old.close();
    },
    async close() {
      await registry.close();
      await host.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

await test('开机第一次握手失败，平台恢复后原扩展自行启动，旧令牌已撤销', async () => {
  const f = fixture();
  try {
    await f.seed();
    await f.registry.startAll();
    assert.equal(f.host.get(f.id).status, 'restarting');
    assert.equal(f.tokens.size, 0);
    fs.writeFileSync(path.join(f.dir, 'available'), 'ok');
    await until(() => f.host.get(f.id).status === 'running');
    assert.equal(f.count(), 2);
    assert.equal(f.tokens.size, 1);
    assert.ok(!f.registry.get(f.id).error);
  } finally { await f.close(); }
});

await test('开机连续失败四次停止，手动停用清掉计时器，重新启用失败不后台复活', async () => {
  const f = fixture();
  try {
    await f.seed();
    await f.registry.startAll();
    assert.equal(f.host.get(f.id).status, 'restarting');
    await until(() => f.host.get(f.id).status === 'error');
    assert.equal(f.count(), 4);
    assert.equal(f.tokens.size, 0);
    await f.registry.disable(f.id);
    await assert.rejects(f.registry.enable(f.id), /临时平台不可用/);
    await sleep(200);
    assert.equal(f.count(), 5);
    assert.equal(f.host.get(f.id).status, 'stopped');
  } finally { await f.close(); }
});

await test('开机重试中停用，不再拉起旧进程', async () => {
  const f = fixture();
  try {
    await f.seed();
    await f.registry.startAll();
    assert.equal(f.host.get(f.id).status, 'restarting');
    await f.registry.disable(f.id);
    await sleep(250);
    assert.equal(f.count(), 1);
    assert.equal(f.host.get(f.id).status, 'stopped');
  } finally { await f.close(); }
});
