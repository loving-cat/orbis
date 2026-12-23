/**
 * 对正在跑的任务补充了一句，模型还没看到，服务端就被强制结束：重新启动后接着做的那一轮照样知道。
 *
 * 真的起两个进程：第一个在模型还没回话时直接杀掉，第二个用同一份数据冷启动。
 * 以前补充只在第一个进程的会话队列里，跟着进程一起没了。
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.argv[2]) {
  const lab = await import('./fixtures/duplex-lab.mjs');
  await lab.start();
  if (process.argv[2] === 'before') {
    const one = await lab.busyTask('冷启动');
    await lab.send('ws', one.roomId, '不要提交');
    for (let i = 0; i < 6; i++) await lab.send('ws', one.roomId, '追加要求：' + i + '：' + '本部分按模板改成绿色。'.repeat(19));
    await lab.send('ws', one.roomId, '标题用蓝色');
    await lab.send('http', one.roomId, '标题用红色');
    await lab.send('ws', one.roomId, '标题用蓝色');
    process.send({ id: one.id, revision: lab.load(one.id).revision });
  } else {
    await lab.host.recover();
    const first = await lab.until(() => lab.calls.find((call) => call.kind === '工作'), '重启后接着做', 20_000);
    await lab.until(() => lab.load(process.argv[3]).state === 'completed', '任务做完', 20_000);
    process.send({ ask: first.ask, revision: lab.load(process.argv[3]).revision });
  }
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-supplement-restart-'));
  /** 起一个进程，等它报告；报告完立刻强制结束。 */
  const boot = async (...args) => {
    const child = fork(import.meta.filename, args, { env: { ...process.env, DUPLEX_LAB_ROOT: root }, silent: true });
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log += chunk; });
    const gone = once(child, 'exit');
    try {
      const said = await Promise.race([
        once(child, 'message').then(([message]) => message),
        gone.then(([code]) => { throw new Error(`进程自己退出了（${code}）\n${log.slice(-2000)}`); }),
        new Promise((_, reject) => { setTimeout(() => reject(new Error(`等了 40 秒没有结果\n${log.slice(-2000)}`)), 40_000).unref(); }),
      ]);
      return said;
    } finally {
      child.kill('SIGKILL');
      await gone;
    }
  };
  try {
    const before = await boot('before');
    const after = await boot('after', before.id);
    assert.match(after.ask, /约束｜用户：标题用蓝色/);
    assert.match(after.ask, /约束｜用户：不要提交/);
    for (let i = 0; i < 6; i++) assert.ok(after.ask.includes('约束｜用户：追加要求：' + i + '：'));
    assert.deepEqual(after.ask.match(/约束｜用户：标题用.色/g), ['约束｜用户：标题用蓝色', '约束｜用户：标题用红色', '约束｜用户：标题用蓝色']);
    assert.equal(after.revision, before.revision, '补充不升版本');
    console.log('✓ 补充还没被看到服务端就被强制结束：重启后接着做的那一轮看得到\n\n补充要求跨重启：1/1 通过');
  } catch (err) {
    console.log(`✗ 补充还没被看到服务端就被强制结束：重启后接着做的那一轮看得到\n    ${err?.stack ?? err}\n\n补充要求跨重启：0/1 通过`);
    process.exitCode = 1;
  } finally {
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 8, retryDelay: 100 });
  }
}
