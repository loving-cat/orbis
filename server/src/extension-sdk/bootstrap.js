/** 扩展启动垫片。入口仅能取得作者 SDK，核心其他模块不在额外读取白名单中。 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { registerHooks } from 'node:module';
import { Console } from 'node:console';

const url = new URL('./index.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'orbis-agent/extension') return { url, shortCircuit: true };
    return next(specifier, context);
  },
});

// 在扩展顶层代码执行之前分开协议流与日志流。
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

/** 带走扩展启动的程序，会连自己一起结束。 */
function endTree() {
  // pi-mcp 在 POSIX 以独立进程组运行。Windows 没有进程组，自己先退出就再也找不到它们，只能赶在退出前结束整棵树。
  if (process.platform === 'win32') {
    const exe = path.join(process.env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    // 平时半秒，机器忙时要 4 秒（实测）。等不到它跑完就退出，启动的程序会一直留着
    spawnSync(exe, ['/PID', String(process.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 });
    return;
  }
  try { process.kill(-process.pid, 'SIGKILL'); } catch { /* 独立组已经退出 */ }
}

// 扩展用 fork 开的子进程也会载入本文件。协议和停止只归扩展主进程，子进程去碰父进程正在读的输入会卡死。
if (!process.send) {
  // 输入关闭就是要求停止。最多留 0.5 秒收尾，没有事情要做时进程会自己提前退出。
  process.stdin.once('end', () => setTimeout(() => process.exit(0), 500).unref());
  process.stdout.on('error', () => process.exit(1));
  process.stderr.on('error', () => {});
  // 真的启动过程序才接管退出，正常停止、崩溃和父进程消失都要清理。Node 在退出处理之后才打印致命错误，
  // 那时进程已经不在了，所以先写出来，否则看不到崩溃的原因。
  const started = () => {
    unsubscribe('child_process', started);
    process.on('uncaughtExceptionMonitor', err => {
      try { fs.writeSync(2, String(err?.stack ?? err) + '\n'); } catch { /* 日志写不出也要清理 */ }
    });
    process.once('exit', endTree);
  };
  if (process.permission?.has('child')) subscribe('child_process', started);
}
