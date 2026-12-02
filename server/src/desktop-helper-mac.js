/**
 * macOS 桌面助手客户端：常驻 NDJSON 进程（对齐 Windows 阶段 B）。
 *
 * 为什么要有常驻模式：macOS 助手是 Swift 二进制，一次 spawn ~40–80ms，
 * 而一轮"移过去 → 复核光标 → 点击"至少两次调用；再叠上 `noise` 采样
 * （5 次）就很明显了。常驻之后这些来回只是一行 JSON 的往返。
 *
 * ## 协议（与 `native/orbis-desktop-win` 的 serve 完全一致）
 *
 *   stdin : {"id":1,"cmd":"probe","payload":{}}\n
 *   stdout: {"id":1,"ok":true,...}\n
 *
 * 助手侧每条都要 `fflush(stdout)` —— stdout 接管道时 C stdio 是块缓冲，
 * 不 flush 的话对端只能等到超时（见 `main.swift` 的 writeLine）。
 *
 * ## 三件事必须做对
 *
 *   1. **id 匹配**：这条管道是串行复用的，"谁的回包"必须靠自增 id，不能靠顺序
 *      （超时/重试交错时顺序并不等于发送顺序）。
 *   2. **不拖住进程退出**：常驻进程是服务端活着它就活着的附属物，
 *      child / stdin / stdout / stderr 全部 unref —— 否则 `tests/all.mjs`
 *      会卡在"还有一个子进程的 pipe 开着"上永远不退。真正在途的请求由
 *      ref 住的超时定时器保证事件循环不会提前收工。
 *   3. **崩溃不许变成风暴**：退避 200ms → 1s → 5s，60 秒窗口内超过 5 次
 *      就标 broken 并**停止重启**，让调用方走"不可用"分支（而不是无限拉起）。
 *
 * ## 一次性回退必须是异步的
 *
 * 老实现用 `execFileSync`：它在事件循环上同步阻塞（最长 15 秒）。万一走到
 * 回退，整个服务端在这段时间里不响应任何请求 —— 只为了发一个鼠标点击。
 * 所以这里改成 Promise 版 `execFile`。
 */
import { execFile, spawn } from 'node:child_process';
import { log } from './util.js';

/** stdout 缓冲上限：`noise` 采样 / 未来可能的截图 base64 都够用。 */
const MAX_BUFFER = 64 * 1024 * 1024;
/** 连续崩溃超过这个次数（窗口期内）就判定常驻不可用。 */
const MAX_CRASHES = 5;
/** 崩溃计数窗口：超过这个时间没崩，计数清零。 */
const CRASH_WINDOW_MS = 60_000;
/** 退避重启：200ms → 1s → 5s。 */
const RESTART_BACKOFF_MS = [200, 1_000, 5_000];
/**
 * 当前生效的退避表。
 *
 * ★ 可注入：单测要把"连着崩 6 次"跑完，按真实退避要等 200ms+1s+5s×4 ≈ 21 秒。
 *   生产不可注入（没有环境变量入口），避免把"退避被关掉"变成运行时行为。
 */
let restartBackoffMs = RESTART_BACKOFF_MS.slice();

/** 单测用：换退避表（传空/非法值恢复默认）。 */
export function __setResidentBackoff(list) {
  const next = Array.isArray(list) ? list.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0) : [];
  restartBackoffMs = next.length ? next : RESTART_BACKOFF_MS.slice();
}

/** 第 n 次崩溃该等多久。 */
function backoffFor(n) {
  const idx = Math.max(0, Math.min(n - 1, restartBackoffMs.length - 1));
  return restartBackoffMs[idx];
}
/** 单请求默认超时。 */
export const DEFAULT_HELPER_TIMEOUT_MS = 15_000;

const resident = {
  child: null,
  ready: null,
  closed: false,
  seq: 0,
  pending: new Map(),
  buffer: '',
  crashes: 0,
  lastCrashAt: 0,
  /** 常驻不可用的原因；null = 还能用 */
  broken: null,
  /** 退避窗口截止时刻（`ensureResident` 会等它过去） */
  nextRestartAt: 0,
};

/** 默认 spawn（可注入：Windows/Linux CI 上用假的子进程跑协议单测）。 */
export function defaultSpawn(exe, args, opts = {}) {
  return spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], ...opts });
}

/** 一次性回退：异步 `execFile`（**绝不**用 execFileSync，见文件头）。 */
export function runOnceAsync(exe, args, input, { timeoutMs = DEFAULT_HELPER_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        // 超时也要带上 stdout（助手可能已经答了一半）
        reject(Object.assign(err, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
        return;
      }
      resolve(String(stdout ?? ''));
    });
    // ★ 助手是从 stdin 读**一个** JSON 读到 EOF 才动手的（`readDataToEndOfFile`）。
    //   只 execFile 不写 stdin，它会一直等 EOF —— 表现为"调用挂到超时"，
    //   而且回退路径本来就是在常驻不可用时才走，用户看到的是双击没反应。
    //   stdin 也可能在写之前就被对端关掉（助手已退出），那种 EPIPE 不该变成
    //   未处理的 error 事件把进程带崩。
    child.stdin?.on('error', () => {});
    child.stdin?.end(String(input ?? ''));
  });
}

/** 清掉常驻状态（单测用；生产只在停机时用）。 */
export function resetMacResidentHelper() {
  resident.child = null;
  resident.ready = null;
  resident.closed = false;
  resident.seq = 0;
  resident.pending.clear();
  resident.buffer = '';
  resident.crashes = 0;
  resident.lastCrashAt = 0;
  resident.broken = null;
  resident.nextRestartAt = 0;
}

/** 常驻进程现在是不是活着（诊断/测试用）。 */
export function macResidentInfo() {
  return {
    alive: Boolean(resident.child) && !resident.closed,
    pending: resident.pending.size,
    crashes: resident.crashes,
    broken: resident.broken,
    nextRestartAt: resident.nextRestartAt,
  };
}

/** 这一条待处理请求作废（超时 / 进程挂了 / 停机）。 */
function failPending(id, result) {
  const entry = resident.pending.get(id);
  if (!entry) return;
  resident.pending.delete(id);
  clearTimeout(entry.timer);
  entry.resolve(result);
}

/**
 * 常驻进程死了：在途请求立刻失败，按退避重启；连着崩就标 broken。
 *
 * ★ 三条独立守卫（与 Windows 侧一致，缺一条都会实盘出事）：
 *   ① 旧子进程迟到的 exit 不能动新进程 —— 超时路径会先 kill 再重启，
 *      被杀的 child1 的 'exit' 常常晚于 child2 的创建才到；
 *   ② 同一次退出只算一次（timeout / 'error' / 'exit' 会各来一次）；
 *   ③ 只有当前 child 才清状态与 fail pending。
 */
function handleResidentExit(exitedChild = null) {
  if (exitedChild && exitedChild.__exitHandled) return;
  if (exitedChild) exitedChild.__exitHandled = true;
  if (exitedChild && resident.child && exitedChild !== resident.child) return;

  const child = resident.child;
  resident.child = null;
  resident.ready = null;
  resident.buffer = '';
  if (child) {
    try { child.stdout?.removeAllListeners?.(); } catch { /* ignore */ }
    try { child.stdin?.end?.(); } catch { /* ignore */ }
  }
  for (const id of [...resident.pending.keys()]) {
    failPending(id, { ok: false, code: 'helper_crashed', text: '桌面助手常驻进程退出了' });
  }
  if (resident.closed) return; // 主动停机，不算崩溃

  const now = Date.now();
  if (now - resident.lastCrashAt > CRASH_WINDOW_MS) resident.crashes = 0;
  resident.crashes += 1;
  resident.lastCrashAt = now;

  if (resident.crashes > MAX_CRASHES) {
    resident.broken = 'resident_crashed';
    log(`ℹ️ macOS 桌面助手连续 ${resident.crashes} 次异常退出 → 停止重启（本进程内不再尝试常驻）`);
    return;
  }
  const backoff = backoffFor(resident.crashes);
  // ★ 退避要**真的等**：只打一行日志等于没有退避。
  resident.nextRestartAt = now + backoff;
  log(`macOS 桌面助手异常退出，${backoff}ms 后重启（第 ${resident.crashes} 次）`);
}

/** 等到退避窗口过去（没有退避时立刻返回）。 */
async function waitRestartBackoff() {
  const at = Number(resident.nextRestartAt) || 0;
  if (!at) return;
  const left = at - Date.now();
  resident.nextRestartAt = 0;
  if (left > 0) {
    // 这个定时器**不能 unref**：它是"有人正在等退避结束"的唯一强引用。
    await new Promise((resolve) => { setTimeout(resolve, left); });
  }
}

/** 收到一段 stdout：按行切，逐行按 id 匹配。 */
function onResidentData(chunk) {
  resident.buffer += chunk;
  if (resident.buffer.length > MAX_BUFFER) {
    // 缓冲爆掉 = 协议已经乱了（对端在吐垃圾），按崩溃处理
    resident.buffer = '';
    try { resident.child?.kill?.(); } catch { /* ignore */ }
    handleResidentExit();
    return;
  }
  let idx = resident.buffer.indexOf('\n');
  let guard = 0;
  while (idx >= 0 && guard < 10_000) {
    guard += 1;
    const line = resident.buffer.slice(0, idx).trim();
    resident.buffer = resident.buffer.slice(idx + 1);
    if (line) {
      let value = null;
      try {
        value = JSON.parse(line);
      } catch {
        // 解析不了当噪声忽略：真正的请求会各自超时，不会永久挂着
      }
      if (value && typeof value === 'object' && value.id != null) {
        failPending(value.id, value);
      }
    }
    idx = resident.buffer.indexOf('\n');
  }
}

/** 拉起（或复用）常驻进程；返回可用的 child，不可用返回 null。 */
async function ensureResident({ spawn: spawnFn = defaultSpawn, exe }) {
  if (resident.broken) return null;
  if (resident.child && !resident.closed) return resident.child;
  if (resident.ready) return resident.ready;
  if (!exe) return null;

  // ★ 退避窗口内不重启；只在真有窗口时才 await —— 否则并发进来的第二条请求
  //   看不见下面刚占位的 `resident.ready`，各自拉起一个常驻进程（双 spawn）。
  if (resident.nextRestartAt) {
    await waitRestartBackoff();
    if (resident.broken) return null;
    if (resident.child && !resident.closed) return resident.child;
    if (resident.ready) return resident.ready;
  }

  resident.closed = false;
  resident.ready = (async () => {
    let child;
    try {
      child = spawnFn(exe, ['serve'], {});
    } catch {
      resident.ready = null;
      resident.broken = 'spawn_failed';
      return null;
    }
    if (!child || typeof child.once !== 'function') {
      resident.ready = null;
      resident.broken = 'spawn_failed';
      return null;
    }
    resident.child = child;
    resident.buffer = '';

    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => onResidentData(String(chunk)));
    // 助手的 stderr 只做诊断，不进协议
    child.stderr?.on?.('data', () => {});
    child.once?.('exit', () => handleResidentExit(child));
    child.once?.('error', () => handleResidentExit(child));
    child.stdin?.on?.('error', () => {});
    // ★ 全部 unref：常驻进程不能成为"进程为什么退不出去"的原因。
    try { child.unref?.(); } catch { /* ignore */ }
    try { child.stdin?.unref?.(); } catch { /* ignore */ }
    try { child.stdout?.unref?.(); } catch { /* ignore */ }
    try { child.stderr?.unref?.(); } catch { /* ignore */ }
    return child;
  })();
  try {
    const child = await resident.ready;
    resident.ready = null;
    return child;
  } catch {
    resident.ready = null;
    return null;
  }
}

/**
 * 调一次助手：**优先常驻**；常驻起不来就退回一次性异步进程。
 *
 * @param {string} command 子命令（probe / last-input / cursor / foreground / perform / noise / version）
 * @param {object} [payload]
 * @param {object} [opts]
 * @param {string}   [opts.exe]       助手路径（由调用方的候选逻辑解析好）
 * @param {Function} [opts.spawn]     注入 spawn（单测用假子进程）
 * @param {Function} [opts.runAsync]  一次性进程的 runner（默认异步 execFile）
 * @param {number}   [opts.timeoutMs]
 * @returns {Promise<{source:'resident', value:object} | {source:'one-shot', raw:string} | {source:'error', value:object}>}
 *   `resident`：已经 parse 好的对象（直接 normalize 即可）；
 *   `one-shot`：一次性进程的**原始 stdout**（由调用方用自己的 parseHelperOutput 解析，
 *   保证两条路的错误文案完全一致）；
 *   `error`：连拉起都没成功。
 */
export async function callHelperResident(command, payload = {}, {
  exe = null, spawn: spawnFn = defaultSpawn, runAsync = runOnceAsync, timeoutMs = 0,
} = {}) {
  const limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_HELPER_TIMEOUT_MS;
  if (resident.broken) {
    return {
      source: 'error',
      value: { ok: false, code: 'helper_unavailable', text: `桌面助手常驻不可用（${resident.broken}）` },
    };
  }
  const child = await ensureResident({ spawn: spawnFn, exe });
  if (!child) {
    // 常驻起不来 → 退回一次性进程（异步，不阻塞事件循环）
    if (!exe) {
      return {
        source: 'error',
        value: { ok: false, code: 'helper_unavailable', text: '找不到 orbis-desktop-mac（先跑 npm run build:desktop-mac）' },
      };
    }
    try {
      const raw = await runAsync(exe, [command], JSON.stringify(payload ?? {}), { timeoutMs: limit });
      return { source: 'one-shot', raw };
    } catch (err) {
      return {
        source: 'error',
        value: {
          ok: false,
          code: 'call_failed',
          text: `桌面助手调用失败：${String(err?.message || err).slice(0, 300)}`,
        },
      };
    }
  }

  resident.seq += 1;
  const id = resident.seq;
  const line = `${JSON.stringify({ id, cmd: command, payload: payload ?? {} })}\n`;
  const answer = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      resident.pending.delete(id);
      // 单条卡死：杀进程（下次请求自动重启），这条如实超时
      const dying = resident.child;
      try { dying?.kill?.(); } catch { /* ignore */ }
      handleResidentExit(dying);
      resolve({ ok: false, code: 'helper_timeout', text: `桌面助手 ${limit}ms 内没有响应（已重启）` });
    }, limit);
    // ★ 这个定时器必须 ref：它是"这条请求在途"的唯一强引用（child 全 unref 了）
    resident.pending.set(id, { resolve, timer });
    try {
      child.stdin?.write?.(line);
    } catch (err) {
      failPending(id, { ok: false, code: 'call_failed', text: String(err?.message || err).slice(0, 200) });
    }
  });
  return { source: 'resident', value: answer };
}

/**
 * 停机：杀掉常驻子进程，不留孤儿。
 *
 * `process.once('exit')` 与 server-main 的停机钩子都会调它；重复调用安全。
 */
export async function stopMacDesktopHelper() {
  resident.closed = true;
  resident.broken = null;
  resident.nextRestartAt = 0;
  const child = resident.child;
  resident.child = null;
  resident.ready = null;
  resident.buffer = '';
  for (const id of [...resident.pending.keys()]) {
    failPending(id, { ok: false, code: 'helper_stopped', text: '桌面助手已停机' });
  }
  if (!child) return { ok: true, stopped: false };
  try { child.stdin?.end?.(); } catch { /* ignore */ }
  try { child.kill?.(); } catch { /* ignore */ }
  return { ok: true, stopped: true };
}

// 进程退出时兜底杀一次：不能留一个还在等 stdin 的助手进程。
if (typeof process !== 'undefined' && typeof process.once === 'function') {
  process.once('exit', () => { try { stopMacDesktopHelper(); } catch { /* ignore */ } });
}
