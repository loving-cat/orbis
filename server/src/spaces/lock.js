/**
 * 一个空间的数据目录同时只能有一个进程在写。
 *
 * 主服务被强杀后马上重开，上一个子进程可能还在收尾。锁是系统里的一个监听名字，
 * 进程一结束就释放，不会留下过期的锁文件。
 */
import net from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const WINDOWS = process.platform === 'win32';

function addressOf(dataDir) {
  const real = fs.realpathSync.native(dataDir);
  const name = 'orbis-space-' + crypto.createHash('sha256').update(WINDOWS ? real.toLowerCase() : real).digest('hex').slice(0, 24);
  // 套接字路径最长约 100 字节，数据目录可能更长，所以放在 /tmp
  return WINDOWS ? '\\\\.\\pipe\\' + name : '/tmp/' + name + '.sock';
}

function listen(address) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once('error', reject);
    server.listen(address, () => resolve(server.unref()));
  });
}

/** 被强杀的进程会留下套接字文件。没人应答就是残留的。 */
function answers(address) {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

export async function lockSpace(dataDir, waitMs = 10_000) {
  const address = addressOf(dataDir);
  for (const deadline = performance.now() + waitMs; ;) {
    try {
      const lock = await listen(address);
      if (!WINDOWS) process.once('exit', () => fs.rmSync(address, { force: true }));
      return lock;
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      if (!WINDOWS && !await answers(address)) fs.rmSync(address, { force: true });
      else if (performance.now() >= deadline) throw new Error('上一个进程还没有退出，数据目录仍被占用。');
      else await sleep(100);
    }
  }
}
