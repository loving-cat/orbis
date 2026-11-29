/** ProviderUpdates：租约释放后 pending 更新必须立刻有机会落地（P0-1）。 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const src = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'src', f));
const { ProviderUpdates } = await import(src('provider-updates.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, err: err?.message || String(err) });
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

await test('★ withLease 释放且有 pending → 触发 onRelease（主控改完自己模型组立即落盘）', async () => {
  let applied = 0;
  let releaseCalls = 0;
  const sessions = new Map();
  const updates = new ProviderUpdates({
    sessions,
    providerForBot: () => 'grp_a',
    onRelease: () => {
      releaseCalls += 1;
      updates.flush();
    },
  });
  await updates.withLease(async () => {
    // 回合进行中：更新必须等（租约还占着这个组）
    updates.request('grp_a', () => { applied += 1; });
    assert.equal(applied, 0, '租约未释放时不落盘');
  }, ['grp_a']);
  assert.equal(applied, 1, 'onRelease 应在租约释放后把 pending 落盘');
  await tick();
  assert.equal(releaseCalls, 1);
});

await test('没有 pending 时释放租约不触发 onRelease（别每次回合结束都白跑）', async () => {
  let releaseCalls = 0;
  const updates = new ProviderUpdates({
    sessions: new Map(),
    providerForBot: () => 'grp_a',
    onRelease: () => { releaseCalls += 1; },
  });
  await updates.withLease(async () => {}, ['grp_a']);
  await tick();
  assert.equal(releaseCalls, 0);
});

await test('onRelease 抛错不会打穿回合（交给 onError）', async () => {
  const errors = [];
  const updates = new ProviderUpdates({
    sessions: new Map(),
    providerForBot: () => 'grp_a',
    onError: (_id, err) => errors.push(String(err?.message ?? err)),
    onRelease: () => { throw new Error('flush boom'); },
  });
  await updates.withLease(async () => {
    updates.request('grp_a', () => {});
  }, ['grp_a']);
  await tick();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /flush boom/);
});

for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : ' —— ' + r.err}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`provider-updates：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
