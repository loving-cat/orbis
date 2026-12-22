/** 扩展启动垫片。入口仅能取得作者 SDK，核心其他模块不在额外读取白名单中。 */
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
process.stdin.once('end', () => setImmediate(() => process.exit(0)));
process.stdout.on('error', () => process.exit(1));
process.stderr.on('error', () => {});
// pi-mcp 在 POSIX 以独立进程组运行。父进程异常消失时，同时清理同一组的子进程。
if (process.platform !== 'win32' && process.permission?.has('child')) {
  process.once('exit', () => {
    try { process.kill(-process.pid, 'SIGKILL'); } catch { /* 独立组已经退出 */ }
  });
}
