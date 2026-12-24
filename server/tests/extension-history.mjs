/** 带历史记录启动真实扩展，验证 SDK 和界面翻页不会把正文带进列表。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createActionLedger } from '../src/extensions/action-ledger.js';
import { actionId } from '../src/extensions/action-storage.js';
import { canonicalActionJson } from '../src/extensions/action-contract.js';
import { createExtensionRegistry } from '../src/extensions/registry.js';
import { createExtensionRuntime } from '../src/extensions/runtime.js';

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-history-')));
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
const id = 'history';
const actions = { post: { title: '分享' } };
const body = 'z'.repeat(3072);
function seed(config, count, scheduled = 0) {
  const initial = createActionLedger(config);
  const one = initial.submit({ type: 'post', key: 'initial', target: '甲'.repeat(180),
    summary: '摘要'.repeat(160), payload: { body }, preview: '完整内容' });
  initial.cancel(one.id);
  const base = path.join(config.dataDir, 'extension-actions', id);
  const template = JSON.parse(fs.readFileSync(path.join(base, one.id, 'record.json'))).item;
  for (let i = 1; i < count; ++i) {
    const key = 'test-' + i;
    const item = { ...template, id: actionId(id, key), key, createdAt: template.createdAt + Math.floor(i / 2) };
    if (i <= scheduled) Object.assign(item, { status: 'approved', approvedBy: 'user', runAt: Date.now() + 86400000 });
    const dir = path.join(base, item.id);
    fs.mkdirSync(dir);
    const checksum = createHash('sha256').update(canonicalActionJson(item)).digest('hex');
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({ version: 1, item, checksum }));
  }
}

await test('3000 条 3 KB 历史可在 start 内通过 SDK 读取，200 条小于 1 MiB，详情仍完整', async () => {
  const dataDir = path.join(root, 'data'), workspace = path.join(root, 'work');
  const folder = path.join(root, 'source');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'orbis-extension.json'), JSON.stringify({
    id, name: '列表测试', version: '1.0.0', protocol: 1, main: 'index.mjs', actions,
  }));
  fs.writeFileSync(path.join(folder, 'index.mjs'), `
    import { defineExtension } from 'orbis-agent/extension';
    import fs from 'node:fs';
    import path from 'node:path';
    defineExtension({
      async start(ctx) {
        const actions = await ctx.actions.list();
        const full = await ctx.actions.get(actions[0].id);
        fs.writeFileSync(path.join(ctx.dataDir, 'view.json'), JSON.stringify({ actions, full }));
      },
      actions: { post: { execute() { throw Error('不应执行'); } } }
    });
  `);
  const registry = createExtensionRegistry({ dataDir, workspace });
  await registry.install(folder, { enabled: true });
  const cfg = registry.resolve(id);
  await registry.close();
  seed({ dataDir, extensionId: id, actions, revision: cfg.approvalRevision, scope: cfg.installScope }, 3000);
  const runtime = createExtensionRuntime({ store: { dataDir }, runner: { config: { workspace } },
    currentProxy: async () => '', taskHost: {} });
  try {
    await runtime.start();
    assert.equal(runtime.get(id).status, 'running', runtime.get(id).reason);
    const view = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'view.json')));
    const size = Buffer.byteLength(JSON.stringify({ actions: view.actions }));
    console.log('SDK history=3000 returned=' + view.actions.length + ' bytes=' + size);
    assert.equal(view.actions.length, 200);
    assert.ok(size < 1024 * 1024);
    assert.equal(view.full.payload.body, body);
    assert.equal(view.full.preview, '完整内容');
    assert.ok(view.actions.every(x => !('payload' in x || 'preview' in x)
      && x.target.length === 120 && x.summary.length === 250));
  } finally { await runtime.close(); }
});

await test('open 全部列出，界面默认 50、最多 200，时间相同也能无重复翻页', async () => {
  const cfg = { dataDir: path.join(root, 'more'), extensionId: id, actions };
  seed(cfg, 303, 220);
  const records = createActionLedger(cfg);
  const open = await records.forCaller({ async: true }).list({ open: true });
  assert.equal(open.length, 220);
  assert.ok(open.every(x => !('payload' in x) && !('preview' in x)));
  const first = await records.pageAsync({});
  assert.equal(first.actions.length, 50);
  assert.equal(first.hasMore, true);
  const page = await records.pageAsync({ limit: 300, before: first.actions.at(-1).id });
  assert.equal(page.actions.length, 200);
  assert.equal(page.hasMore, true);
  const last = await records.pageAsync({ limit: 100, before: page.actions.at(-1).id });
  assert.equal(last.hasMore, false);
  const all = [...first.actions, ...page.actions, ...last.actions];
  assert.equal(new Set(all.map(x => x.id)).size, 303);
  assert.ok(all.every((x, i) => !('payload' in x || 'preview' in x) && (!i || x.createdAt <= all[i-1].createdAt)));
  assert.equal(records.get(all[0].id).payload.body, body);
  await assert.rejects(records.pageAsync({ before: 'invalid' }), { code: 'E_INVALID' });
  // 翻页途中，光标那条被处理掉，仍从它原来的位置往后取，不重复也不漏。
  const waiting = await records.pageAsync({ open: true });
  records.decide(waiting.actions.at(-1).id, 'deny', { channel: 'device' });
  const rest = await records.pageAsync({ open: true, limit: 200, before: waiting.actions.at(-1).id });
  assert.deepEqual([...waiting.actions, ...rest.actions].map(x => x.id), open.map(x => x.id));
  assert.equal(rest.hasMore, false);
});
