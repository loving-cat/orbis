/** 实际磁盘和子进程演练。仅使用临时目录与本地模拟平台，绝不触碰真实账号。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

const { createActionLedger } = await import('../src/extensions/action-ledger.js').catch(err => {
  if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
  return {};
});
const id = 'demo';
const root = process.argv[2] === 'child' ? process.argv[3]
  : fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-action-')));
const input = { key: 'post', type: 'share', target: '官方账号', summary: '分享新品', payload: { text: '发布这个版本' } };
const options = { extensionId: id, actions: { share: { timeoutSec: 2 } }, revision: 'r1' };
const phone = { channel: 'device' };
const done = { status: 'done', url: 'https://example.org/post' };

if (process.argv[2] === 'child') {
  const ledger = createActionLedger({ dataDir: root, ...options, execute: async () => {
    fs.appendFileSync(path.join(root, 'posted.txt'), 'sent');
    process.send('posted');
    await sleep(30000);
  } });
  const item = ledger.submit(input);
  ledger.decide(item.id, 'approve', phone);
  ledger.start();
} else {
  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  let seq = 0;
  function fixture(extra = {}) {
    const dataDir = path.join(root, 'case-' + (++seq));
    const own = path.join(dataDir, 'owned');
    fs.mkdirSync(own, { recursive: true });
    let now = 1_800_000_000_000;
    let calls = 0;
    const config = {
      dataDir, ...options, clock: () => now, readRoots: [own], allowLocal: () => false,
      execute: async () => { calls++; return done; }, ...extra,
    };
    const ledger = createActionLedger(config);
    return { ledger, own, dataDir, config, advance: delta => { now += delta; }, get now() { return now; },
      get calls() { return calls; } };
  }

  await test('停止中的取消回调再次请求停用也只写一次不明状态', async () => {
    const started = Promise.withResolvers();
    const { ledger } = fixture({ execute: (_, { signal }) => {
      signal.addEventListener('abort', () => ledger.stop(), { once: true });
      started.resolve();
      return new Promise(() => {});
    } });
    const item = ledger.submit(input);
    ledger.decide(item.id, 'approve', phone);
    ledger.start();
    await started.promise;
    ledger.stop();
    assert.equal(ledger.get(item.id).status, 'unknown');
  });

  await test('声明、密钥、文件根和手机批准都由核心核验。重放、拒绝及取消不产生副作用', async () => {
    const f = fixture({ redact: v => v.replaceAll('private-sample', '***') });
    const l = f.ledger;
    const outsider = path.join(f.dataDir, 'private');
    fs.mkdirSync(outsider);
    fs.writeFileSync(path.join(outsider, 'id.txt'), 'not yours');
    fs.symlinkSync(outsider, path.join(f.own, 'redirect'), 'junction');
    for (const file of [path.join(outsider, 'id.txt'), path.join(f.own, 'redirect', 'id.txt')]) {
      assert.throws(() => l.submit({ ...input, files: [file] }), { code: 'E_PERMISSION' });
    }
    assert.throws(() => l.submit({ ...input, type: 'direct' }), { code: 'E_PERMISSION' });
    assert.throws(() => l.submit({ ...input, payload: { text: 'private-sample' } }), { code: 'E_INVALID' });
    const item = l.submit({ ...input, approvedBy: 'user' }, { roomId: 'room_a', callId: 'call_1' });
    assert.equal(item.status, 'pending');
    assert.equal(item.roomId, 'room_a');
    assert.equal(l.submit(input).id, item.id);
    assert.throws(() => l.submit({ ...input, summary: '修改内容' }), { code: 'E_KEY_CONFLICT' });
    assert.throws(() => l.decide(item.id, 'approve', { channel: 'local' }), { code: 'E_PERMISSION' });
    assert.equal(l.decide(item.id, 'deny', phone).status, 'denied');
    assert.equal(l.submit(input).status, 'denied');
    const other = l.submit({ ...input, key: 'other' });
    assert.equal(l.cancel(other.id).status, 'cancelled');
    assert.equal(l.list({ open: true }).length, 0);
    l.start();
    await l.tick(); l.stop();
    assert.equal(f.calls, 0);
  });

  await test('批准材料和执行材料来自同一份副本。修改原文件、返回对象和请求都不起作用', async () => {
    const received = [];
    const f = fixture({ execute: async action => {
      received.push([action.payload.text, fs.readFileSync(action.files[0], 'utf8')]);
      return done;
    } });
    const file = path.join(f.own, 'cover.png');
    fs.writeFileSync(file, 'original');
    const req = structuredClone({ ...input, files: [file] });
    const item = f.ledger.submit(req);
    assert.equal(item.files[0].name, 'cover.png');
    assert.equal(item.files[0].path, undefined);
    req.payload.text = 'modified';
    item.payload.text = 'changed';
    fs.writeFileSync(file, 'new');
    const l = f.ledger;
    assert.equal(fs.readFileSync(l.file(item.id, 0), 'utf8'), 'original');
    assert.equal(l.get(item.id).payload.text, input.payload.text);
    assert.throws(() => l.submit({ ...input, files: [file] }), { code: 'E_KEY_CONFLICT' });
    l.decide(item.id, 'approve', phone);
    assert.throws(() => l.decide(item.id, 'approve', phone), { code: 'E_STATE' });
    l.start(); await l.tick(); l.stop();
    assert.deepEqual(received, [[input.payload.text, 'original']]);
    assert.equal(l.get(item.id).status, 'done');
    assert.equal(l.get(item.id).approvedBy, 'user');
    assert.equal(l.get(item.id).url, done.url);
    assert.throws(() => l.cancel(item.id), { code: 'E_STATE' });
  });

  await test('数据目录经过链接、短路径或大小写不同的写法时，交给扩展的副本仍是真实路径', async () => {
    // 扩展的读取权限按真实路径放行。给它别的写法，附件就打不开，动作会停在结果不明。
    const real = path.join(root, 'real-home'), alias = path.join(root, 'alias-home');
    fs.mkdirSync(path.join(real, 'own'), { recursive: true });
    fs.symlinkSync(real, alias, 'junction');
    fs.writeFileSync(path.join(real, 'own', 'cover.png'), 'image');
    const received = [];
    const ledger = createActionLedger({ dataDir: alias, ...options, readRoots: [path.join(real, 'own')],
      execute: async action => { received.push(...action.files); return done; } });
    const item = ledger.submit({ ...input, files: [path.join(real, 'own', 'cover.png')] });
    ledger.decide(item.id, 'approve', phone);
    ledger.start(); await ledger.tick(); ledger.stop();
    assert.equal(received.length, 1);
    assert.equal(received[0], fs.realpathSync.native(received[0]));
    assert.equal(ledger.get(item.id).status, 'done');
  });

  await test('过期、停用与换版不会偷偷补发。多个并发 tick 也只能串行执行', async () => {
    let active = 0, peak = 0;
    const posted = [];
    const f = fixture({ execute: async a => {
      active++;
      peak = Math.max(active, peak);
      await sleep(10);
      posted.push(a.key); active--;
      return done;
    } });
    const l = f.ledger;
    for (const key of ['one','two','three']) {
      const item = l.submit({ ...input, key, runAt: f.now + 50 });
      l.decide(item.id, 'approve', phone);
    }
    l.start(); await l.tick(); l.stop();
    f.advance(51); await l.tick();
    assert.equal(posted.length, 0);
    l.start();
    await Promise.all(Array.from({ length: 20 }, () => l.tick()));
    assert.equal(peak, 1);
    assert.deepEqual(posted.sort(), ['one','three','two']);
    const late = l.submit({ ...input, key: 'late', runAt: f.now + 50 });
    l.decide(late.id, 'approve', phone);
    l.stop(); f.advance(3600051); l.start(); await l.tick();
    assert.equal(l.get(late.id).status, 'expired');
    assert.equal(posted.length, 3);
    const changed = l.submit({ ...input, key: 'changed' });
    l.decide(changed.id, 'approve', phone); l.stop();
    const fresh = createActionLedger({ ...f.config, revision: 'r2' });
    fresh.start(); await fresh.tick(); fresh.stop();
    assert.equal(posted.length, 3);
    assert.notEqual(fresh.get(changed.id).status, 'done');
  });

  await test('抛错、超时、异常结构一律先查。未知状态按 1 分钟、10 分钟、1 小时停在人工核对', async () => {
    for (const behavior of ['throw', 'timeout', 'malformed']) {
      let calls = 0, checks = 0;
      const f = fixture({
        actions: { share: { timeoutSec: 1 } },
        execute: async () => {
          calls++;
          if (behavior === 'timeout') await new Promise(() => {});
          if (behavior === 'throw') throw Error('private-sample');
          return { status: 'failed', retryable: 'yes' };
        },
        check: async () => { checks++; return { status: 'unknown' }; },
      });
      const l = f.ledger;
      const rec = l.submit(input);
      l.decide(rec.id,'approve',phone);
      l.start(); await l.tick();
      assert.equal(checks, 1);
      for (const ms of [60000,600000,3600000]) {
        f.advance(ms - 1); const before = checks;
        await l.tick(); assert.equal(checks, before);
        f.advance(1); await l.tick(); assert.equal(checks, before + 1);
      }
      f.advance(4_000_000); await l.tick();
      assert.equal(checks, 4);
      assert.equal(calls, 1);
      assert.equal(l.get(rec.id).status, 'unknown');
      assert.equal(l.get(rec.id).manual, true);
      assert.equal(l.decide(rec.id, 'done', phone).status, 'done');
      l.stop();
    }
  });

  await test('核对确认未发后才能再次执行。明确 failed 可重试最多三次', async () => {
    for (const ambiguous of [true, false]) {
      let calls = 0, checks = 0;
      const f = fixture({
        execute: async () => {
          calls++;
          if (!ambiguous) return { status: 'failed', retryable: true };
          if (calls === 1) throw Error('断开');
          return done;
        },
        check: async () => { checks++; return { status: 'not_done' }; },
      });
      const l = f.ledger, item = l.submit(input);
      l.decide(item.id, 'approve', phone);
      l.start(); await l.tick();
      for (let i = 0; i < 6; i++) { f.advance(120000); await l.tick(); }
      l.stop();
      assert.equal(checks, ambiguous ? 1 : 0);
      assert.equal(calls, ambiguous ? 2 : 4);
      assert.equal(l.get(item.id).status, ambiguous ? 'done' : 'failed');
    }
  });

  await test('停用和重启中的迟到回复不能重写已核实的结果', async () => {
    const started = Promise.withResolvers(), reply = Promise.withResolvers();
    const f = fixture({ execute: async () => { started.resolve(); return reply.promise; } });
    const l = f.ledger, item = l.submit(input);
    l.decide(item.id, 'approve', phone); l.start();
    await started.promise;
    assert.equal(l.get(item.id).status, 'executing');
    l.stop();
    assert.equal(l.get(item.id).status, 'unknown');
    const fresh = createActionLedger(f.config);
    fresh.start(); await fresh.tick();
    assert.equal(fresh.decide(item.id, 'done', phone).status, 'done');
    reply.resolve({ status: 'failed' });
    await sleep(5);
    assert.equal(fresh.get(item.id).status, 'done');
    fresh.stop();
  });

  await test('批准后副本或记录损坏、同 key 重放都不触发执行', async () => {
    for (const mode of ['record', 'file']) {
      const f = fixture();
      const source = path.join(f.own, 'asset.md');
      fs.writeFileSync(source, 'input');
      const body = { ...input, files: [source] };
      const l = f.ledger;
      const action = l.submit(body);
      l.decide(action.id, 'approve', phone);
      const file = mode === 'file' ? l.file(action.id, 0)
        : path.join(f.dataDir, 'extension-actions', id, action.id, 'record.json');
      fs.writeFileSync(file, mode === 'file' ? 'damaged' : '{');
      l.start(); await l.tick(); l.stop();
      assert.equal(f.calls, 0);
      assert.equal(l.get(action.id).status, 'unknown');
      assert.equal(l.submit(body).status, 'unknown');
      assert.equal(f.calls, 0);
    }
  });

  await test('授权目录被替换成指向别处的链接时，不得跟随新链接替换原授权', () => {
    const f = fixture();
    const outside = path.join(f.dataDir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'copy.txt'), 'outside');
    fs.renameSync(f.own, path.join(f.dataDir, 'old'));
    fs.symlinkSync(outside, f.own, 'junction');
    assert.throws(() => f.ledger.submit({ ...input, files: [path.join(f.own, 'copy.txt')] }), { code: 'E_PERMISSION' });
  });

  await test('内容顺序不影响重放，已批准的排期可以撤销，未知结果由用户限定恢复', async () => {
    let calls = 0;
    const f = fixture({
      allowLocal: () => true,
      execute: async () => { if (++calls === 1) throw Error('no receipt'); return done; },
    });
    const l = f.ledger;
    const first = l.submit({ ...input, payload: { a: 1, b: [1,2] } });
    const same = l.submit({ ...input, payload: { b: [1,2], a: 1 } });
    assert.equal(same.id, first.id);
    l.decide(first.id, 'approve', { channel: 'local' });
    assert.equal(l.cancel(first.id).status, 'cancelled');
    const second = l.submit({ ...input, key: 'post2' });
    assert.throws(() => l.decide(second.id, 'approve', { channel: 'bot' }), { code: 'E_PERMISSION' });
    l.decide(second.id, 'approve', phone);
    l.start(); await l.tick();
    assert.equal(l.get(second.id).status, 'unknown');
    assert.equal(l.get(second.id).manual, true);
    assert.throws(() => l.cancel(second.id), { code: 'E_STATE' });
    l.decide(second.id, 'not_done', phone);
    await l.tick();
    assert.equal(l.get(second.id).status, 'done');
    assert.equal(calls, 2);
    l.stop();
  });

  await test('审批排队上限只约束新单，跨扩展同号独立，查不到其他人的动作', () => {
    const f = fixture();
    const l = f.ledger;
    const rec = l.submit(input);
    for (let i = 1; i < 100; i++) l.submit({ ...input, key: 'p' + i });
    assert.equal(l.list({ open: true }).length, 100);
    assert.equal(l.submit(input).id, rec.id);
    assert.throws(() => l.submit({ ...input, key: 'p100' }), { code: 'E_LIMIT' });
    const other = createActionLedger({ ...f.config, extensionId: 'sibling' });
    assert.throws(() => other.get(rec.id), { code: 'E_NOT_FOUND' });
    assert.notEqual(other.submit(input).id, rec.id);
    l.cancel(rec.id);
    assert.equal(l.submit({ ...input, key: 'p100' }).status, 'pending');
  });

  await test('无法持久记录 executing 时没有外发，重启后仍可安全执行', async () => {
    const f = fixture();
    const l = f.ledger;
    const action = l.submit(input);
    l.decide(action.id, 'approve', phone);
    const rename = fs.renameSync;
    fs.renameSync = (a,b) => {
      if (b.endsWith('record.json')) throw Object.assign(Error('test'), { code: 'EIO' });
      return rename(a,b);
    };
    try {
      l.start();
      await assert.rejects(l.tick());
    } finally { fs.renameSync = rename; l.stop(); }
    assert.equal(f.calls, 0);
    const l2 = createActionLedger(f.config);
    l2.start(); await l2.tick(); l2.stop();
    assert.equal(l2.get(action.id).status, 'done');
    assert.equal(f.calls, 1);
  });

  await test('executing 持久化期间到期或快照被修改，实际调用前仍要拒绝', async () => {
    for (const change of ['time', 'file']) {
      const f = fixture({ onChange: item => {
        if (item.status !== 'executing') return;
        if (change === 'time') f.advance(1000);
        else fs.writeFileSync(f.ledger.file(item.id, 0), 'modified');
      } });
      const source = path.join(f.own, 'post.txt');
      fs.writeFileSync(source, 'original');
      const l = f.ledger;
      const action = l.submit({ ...input, expiresAt: f.now + 1000, files: [source] });
      l.decide(action.id, 'approve', phone);
      l.start(); await l.tick(); l.stop();
      assert.equal(f.calls, 0, change);
      assert.equal(l.get(action.id).status, change === 'time' ? 'expired' : 'unknown');
    }
  });

  await test('过期后核对得到 not_done，只能过期，不能发第二次', async () => {
    let calls = 0;
    const f = fixture({ execute: async () => { calls++; throw Error('无响应'); },
      check: async () => { f.advance(1000); return { status: 'not_done' }; } });
    const l = f.ledger;
    const rec = l.submit({ ...input, expiresAt: f.now + 1000 });
    l.decide(rec.id, 'approve', phone);
    l.start(); await l.tick(); l.stop();
    assert.equal(l.get(rec.id).status, 'expired');
    assert.equal(calls, 1);
  });

  await test('账号、设置或权限变化不能继承旧批准，换回原设置也要重新批准，之后只执行一次', async () => {
    const f = fixture();
    const item = f.ledger.submit(input);
    f.ledger.decide(item.id, 'approve', phone);
    for (const revision of ['new-account', 'revoked', options.revision]) {
      const next = createActionLedger({ ...f.config, revision });
      next.start(); await next.tick(); next.stop();
      assert.equal(next.get(item.id).status, 'pending');
      assert.equal(f.calls, 0);
    }
    f.ledger.decide(item.id, 'approve', phone);
    for (let i = 0; i < 2; i++) {
      const again = createActionLedger(f.config);
      again.start(); await again.tick(); again.stop();
      assert.equal(again.get(item.id).status, 'done');
      assert.equal(f.calls, 1);
    }
  });

  await test('扩展只见本次安装的动作。重装后不能读取、修改旧动作，用旧编号重交只得到状态', () => {
    const f = fixture();
    const first = f.ledger.forCaller();
    const item = first.submit(input, { roomId: 'r' });
    assert.deepEqual(Object.keys(first).sort(), ['cancel', 'get', 'list', 'submit']);
    assert.equal(first.get(item.id).roomId, 'r');
    const { payload, preview, ...summary } = item;
    assert.deepEqual(first.list({ open: true }), [summary]);
    const core = createActionLedger({ ...f.config, scope: 'reinstalled' });
    const fresh = core.forCaller();
    assert.deepEqual(fresh.list(), []);
    for (const attempt of [() => fresh.get(item.id), () => fresh.cancel(item.id)]) {
      assert.throws(attempt, { code: 'E_NOT_FOUND' });
    }
    for (const body of [input, { ...input, payload: {} }]) {
      assert.deepEqual(fresh.submit(body), { id: item.id, key: input.key, type: input.type, status: 'pending' });
    }
    const next = fresh.submit({ ...input, key: 'new-key' });
    assert.equal(fresh.list().length, 1);
    assert.equal(fresh.cancel(next.id).status, 'cancelled');
    assert.equal(core.list().length, 2);
    assert.equal(core.get(item.id).status, 'pending');
    assert.deepEqual(core.get(item.id).payload, input.payload);
    fs.writeFileSync(path.join(f.dataDir, 'extension-actions', id, next.id, 'record.json'), '{');
    assert.equal(core.get(next.id).status, 'unknown');
    assert.throws(() => fresh.get(next.id), { code: 'E_NOT_FOUND' });
    assert.deepEqual(fresh.list(), []);
  });

  await test('快照在每次安装的专属目录，核心仍能阅读之前安装留下的副本', () => {
    const f = fixture({ scope: 'a'.repeat(64) });
    const source = path.join(f.own, 'proof.txt');
    fs.writeFileSync(source, 'a');
    const first = f.ledger.submit({ ...input, files: [source] });
    const next = createActionLedger({ ...f.config, scope: 'b'.repeat(64) });
    fs.writeFileSync(source, 'b');
    const second = next.submit({ ...input, files: [source], key: 'another' });
    for (const [item, expected] of [[first, 'a'], [second, 'b']]) {
      const file = next.file(item.id, 0);
      assert.equal(fs.readFileSync(file, 'utf8'), expected);
      assert.equal(path.relative(f.dataDir, file).split(path.sep)[3], expected.repeat(64));
    }
  });

  await test('核心在发出后被强制终止，重启先核对平台，第二次启动也不重发', async () => {
    const dataDir = path.join(root, 'hard-stop');
    const worker = spawn(process.execPath, [import.meta.filename, 'child', dataDir], {
      stdio: ['ignore','ignore','inherit','ipc'], windowsHide: true,
    });
    const exit = once(worker, 'exit');
    try {
      const sent = await Promise.race([once(worker, 'message').then(([m]) => m), exit.then(() => 'early')]);
      assert.equal(sent, 'posted');
      assert.ok(worker.kill('SIGKILL'));
      await exit;
      let checks = 0;
      for (let i = 0; i < 2; i++) {
        const l = createActionLedger({ dataDir, ...options,
          execute: async () => { fs.appendFileSync(path.join(dataDir, 'posted.txt'), 'sent'); return done; },
          check: async () => { checks++; return done; },
        });
        l.start(); await l.tick(); l.stop();
        assert.equal(l.list()[0].status, 'done');
      }
      assert.equal(checks, 1);
      assert.equal(fs.readFileSync(path.join(dataDir, 'posted.txt'), 'utf8'), 'sent');
    } finally {
      if (worker.exitCode == null && worker.signalCode == null) { worker.kill('SIGKILL'); await exit; }
    }
  });
}
