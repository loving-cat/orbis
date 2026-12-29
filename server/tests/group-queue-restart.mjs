/**
 * 群聊待办不受聊天记录 200 条显示窗口或 500 条保留窗口影响。
 * 真进程重启，恢复时再扫描一次，同一封重发与同一消息二次恢复都不能再派一次。
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const jobs = ['写第一篇报道', '写第二篇报道', '写第三篇报道'];
const [stage, room] = process.argv.slice(2);
if (stage) {
  const lab = await import('./fixtures/duplex-lab.mjs');
  const { restoreWaitingRounds, waitingRounds } = await import('../src/runner/round-queue.js');
  await lab.start();
  if (stage === 'before') {
    const { roomId } = await lab.busyTalk('群聊排队');
    for (const [i, text] of jobs.entries()) {
      const requestId = 'req_queue_' + i;
      const attachments = i ? [] : [lab.upload('第一篇.txt', '队首附件正文')];
      await lab.send('http', roomId, text, { requestId, attachments });
      await lab.send('ws', roomId, text, { requestId, attachments });
      // 第一条在保留窗口外，第二条在保留窗口内但在 200 条之外，第三条也在显示窗口内。
      const count = [310, 210, 0][i];
      for (let j = 0; j < count; j++) {
        lab.store.appendMessage({ roomId, authorType: 'system', text: '工作通知 ' + j });
      }
    }
    lab.store.saveNow();
    process.send({ roomId, queued: waitingRounds(lab.runner, roomId).map((m) => m.text) });
  } else {
    const gate = lab.hold('篇报道');
    lab.store.reapStaleStreaming(); // 真实启动也是先收尾上次没写完的气泡
    await lab.host.recover();
    await lab.until(() => lab.workSince(0).length, '恢复后首轮开始');
    restoreWaitingRounds(lab.runner);
    const remaining = waitingRounds(lab.runner, room).map((m) => m.text);
    gate.release();
    await lab.quiet(room);
    const work = lab.workSince(0);
    const messages = lab.store.listMessages(room, { limit: Infinity });
    process.send({
      remaining, firstFile: work[0].ask.includes('队首附件正文'),
      done: work.map((call) => call.ask.split('\n')[0]),
      waiting: messages.filter((m) => m.meta?.waits).length,
      retained: messages.length,
    });
  }
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-queue-restart-'));
  async function run(...args) {
    const child = fork(import.meta.filename, args, { env: { ...process.env, DUPLEX_LAB_ROOT: root }, silent: true });
    let log = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log = (log + chunk).slice(-2000); });
    const exited = once(child, 'exit');
    try {
      const [result] = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(40_000) }),
        exited.then(([code]) => { throw new Error(`子进程提前退出（${code}）\n${log}`); }),
      ]);
      return result;
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
  }
  try {
    const before = await run('before');
    assert.deepEqual(before.queued, jobs);
    const after = await run('after', before.roomId);
    assert.deepEqual(after.done, jobs);
    assert.equal(after.firstFile, true);
    assert.deepEqual(after.remaining, jobs.slice(1));
    assert.equal(after.waiting, 0);
    assert.equal(after.retained, 500, '已执行的待办不再额外占用保留空间');
    console.log('✓ 群聊 3 条待办跨窗口强杀恢复，原文和附件保留，重发与重复恢复不多派\n\n群聊待办跨重启：1/1 通过');
  } finally {
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 8, retryDelay: 100 });
  }
}
