/**
 * 空间子进程的启动、停用和重启。
 *
 * 每个空间一个子进程，跑同一套服务端，只听本机的随机端口，请求由主服务转过去（见 gateway.js）。
 * 同一个空间的操作排队执行，一个空间出事不影响别的。
 */
import { fork } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

import { CHILD_ENV_MARKER, childEnvDirect, childEnvMarkerStrict } from '../child-env.js';
import { stopMcpProbeProcess as killTree } from '../mcp-probe-cleanup.js';
import { checkState, problemText, restoreState } from '../state-guard.js';
import { activeTls } from '../tls.js';
import { log } from '../util.js';
import { watchCounts } from './counts.js';

const ENTRY = fileURLToPath(new URL('../space-main.js', import.meta.url));
const RETRIES = [1000, 5000, 30_000];
const CRASH_WINDOW_MS = 10 * 60_000;
const START_MS = 60_000;
const STOP_MS = 10_000;
const KILL = { timeoutMs: 5000 };
const LOG_MAX_BYTES = 5 * 1024 * 1024;

/** 由主服务替空间定，或者只归主服务用的。用户设的其他 ORBIS_* 调优项照样生效。 */
const OWN_ENV = /^ORBIS_(HOME|WORKSPACE|HOST|PORT|TOKEN|NAME|MODEL|PROBE|TLS|TLS_PORT|DISCOVERY|DISCOVERY_PORT|TRUST_LOCAL|ALLOWED_HOSTS|ENV_ALLOW)$/i;
/** 靠系统代理或自备证书上网的电脑，少了这些就连不上模型。 */
const NETWORK_ENV = /^NODE_(USE_ENV_PROXY|USE_SYSTEM_CA|TLS_REJECT_UNAUTHORIZED)$/i;
/** 「允许运行命令」关着时，盖过用户给主服务设的同名项。 */
const NO_COMMANDS_ENV = { ORBIS_JARVIS: '0', ORBIS_TASK_WORKTREE: 'off' };
/** 全机共用的事件，每个空间里的 App 都要收到。 */
const SHARED_EVENTS = new Set(['spaces.changed', 'device.revoked', 'pair.request', 'pair.request.resolved', 'pairing.rotated']);

const UNAVAILABLE = {
  stopped: '这个空间已停用。',
  starting: '这个空间正在启动，请稍等。',
  stopping: '这个空间正在停用。',
  failed: '这个空间没能启动，请在电脑上查看原因。',
  problem: '这个空间的数据需要处理，请在电脑上查看。',
};

export function createSpaceManager({
  registry, runner, retries = RETRIES, seal = () => {},
  forkProcess = fork, kill = killTree, stopMs = STOP_MS,
}) {
  const { bus, config, modelGroups } = runner;
  const slots = new Map();
  let closing = false;
  let personal = { unread: 0, pending: 0 };
  let stopCounting = null;
  let announced = false;

  function slotOf(id) {
    if (!slots.has(id)) {
      slots.set(id, {
        id, state: 'stopped', reason: '', child: null, port: 0, secret: '', unread: 0, pending: 0,
        crashes: [], timer: null, queue: Promise.resolve(),
      });
    }
    return slots.get(id);
  }

  /** 清单给所有设备看，只有名称、状态和两个数字。 */
  const list = () => [
    { id: 'personal', name: '个人', state: 'running', ...personal },
    ...registry.list().map(({ id, name }) => {
      const { state, unread, pending } = slotOf(id);
      return { id, name, state, unread, pending };
    }),
  ];

  function announce() {
    if (announced) return;
    announced = true;
    setImmediate(() => {
      announced = false;
      bus.emit('event', { t: 'spaces.changed', spaces: list() });
    });
  }

  function set(slot, state, reason = '') {
    Object.assign(slot, { state, reason });
    if (state === 'stopped') slot.unread = slot.pending = 0;
    announce();
  }

  const tell = (child, message) => { if (child?.connected) child.send(message, () => {}); };
  const tellAll = (message) => { for (const { child } of slots.values()) tell(child, message); };
  const enqueue = (slot, job) => {
    slot.queue = slot.queue.then(job).catch((err) => {
      set(slot, 'failed', err?.message || '空间启动失败，请检查目录后重试。');
      log(`空间 ${slot.id}：`, err?.stack ?? err);
    });
    return slot.queue;
  };

  function spawnSpace(row) {
    const { data, agent, log: file } = registry.paths(row.id);
    const workspace = registry.workspaceOf(row);
    for (const dir of [data, agent]) fs.mkdirSync(dir, { recursive: true });
    if (!row.workspace) fs.mkdirSync(workspace, { recursive: true });
    registry.checkWorkspace(row);
    const env = {
      ...childEnvDirect(),
      ...Object.fromEntries(Object.entries(process.env)
        .filter(([name]) => (/^ORBIS_/i.test(name) && !OWN_ENV.test(name)) || NETWORK_ENV.test(name))),
      ORBIS_HOME: data, ORBIS_WORKSPACE: workspace, ORBIS_HOST: '127.0.0.1', ORBIS_PORT: '0',
      ORBIS_NAME: config.serverName, ORBIS_TRUST_LOCAL: config.trustLocal ? '1' : '0', ORBIS_MODEL: row.defaultModel,
      ORBIS_PROBE: '0', ORBIS_TLS: '0', ORBIS_DISCOVERY: '0', PI_CODING_AGENT_DIR: agent,
      ...(!row.commands && NO_COMMANDS_ENV),
      // Windows 按名字找程序会先看当前目录。搜文件时那就是工作目录，里面的 rg.exe 会被当成搜索程序运行（实测）
      NoDefaultCurrentDirectoryInExePath: '1',
    };
    // 搜文件用的 rg 和 fd，个人空间多半已经下载过，不必每个空间再下一次
    const search = Object.keys(env).find((name) => /^path$/i.test(name)) ?? 'PATH';
    env[search] = [env[search], path.join(getAgentDir(), 'bin')].filter(Boolean).join(path.delimiter);
    env[CHILD_ENV_MARKER] = childEnvMarkerStrict(Object.keys(env));
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info && !info.isFile()) throw new Error('空间日志路径不是普通文件，请检查 server.log 后重试。');
    if (info?.size > LOG_MAX_BYTES) fs.renameSync(file, file + '.1');
    const out = fs.openSync(file, 'a');
    try {
      return forkProcess(ENTRY, [], {
        env, stdio: ['ignore', out, out, 'ipc'], windowsHide: true,
        // POSIX 上单独成组，卡死时才能整组结束
        detached: process.platform !== 'win32',
        execArgv: process.execArgv.filter((arg) => !/^--(watch|inspect)/.test(arg)),
      });
    } finally { fs.closeSync(out); }
  }

  /** 登记过却没有数据，不能当成第一次启动，那会悄悄建出一个空白的空间。 */
  function troubleOf(row) {
    const { data } = registry.paths(row.id);
    if (row.initialized && checkState(data).kind === 'empty') return '数据不见了，请把它放回原处再重试：' + data;
    try { registry.checkWorkspace(row); }
    catch (err) { return err.message || '工作目录不可用，请检查后重试。'; }
    return '';
  }

  function launch(slot) {
    const row = registry.get(slot.id);
    if (closing || slot.child || !row.enabled) return;
    const trouble = troubleOf(row);
    if (trouble) return set(slot, 'problem', trouble);
    const child = spawnSpace(row);
    Object.assign(slot, { child, secret: crypto.randomBytes(32).toString('hex') });
    set(slot, 'starting', slot.reason);
    let cause = '';
    const alarm = setTimeout(() => { cause = '60 秒内没有启动完成'; void kill(child, KILL); }, START_MS);
    const ended = (code, signal) => {
      clearTimeout(alarm);
      if (slot.child !== child) return; // 正常停用，halt() 在等
      slot.child = null;
      seal(slot.id);
      if (slot.state === 'stopping' || slot.state === 'failed') return;
      restart(slot, cause || `进程意外退出（${signal ?? code}）`);
    };
    child.once('exit', ended);
    child.once('error', (err) => { cause = err.message; if (!child.pid) ended(); });
    let activated = false;
    child.on('message', (message) => {
      if (message.t === 'failed') cause = message.error;
      if (slot.child !== child || closing || slot.state === 'stopping' || slot.state === 'failed') return;
      if (message.t === 'prepared') {
        if (activated || slot.state !== 'starting' || !registry.get(slot.id)?.enabled) return;
        try {
          registry.checkWorkspace(registry.get(slot.id));
          // 状态已由持锁子进程写好。登记完成前禁止调度、恢复、启用扩展或开放请求。
          if (!registry.get(slot.id).initialized) registry.update(slot.id, { initialized: true });
        } catch (err) {
          clearTimeout(alarm);
          const reason = err.message || '空间初始化没有保存，请检查磁盘后重试。';
          sealSlot(slot);
          void enqueue(slot, async () => {
            if (slot.child === child) await halt(slot);
            set(slot, 'failed', reason);
          });
          return;
        }
        activated = true;
        tell(child, { t: 'activate' });
        return;
      }
      if (message.t === 'ready' && !activated) return;
      if (message.t === 'ready' || message.t === 'problem') clearTimeout(alarm);
      receive(slot, message);
    });
    tell(child, {
      initialized: row.initialized, protection: row.initialized ? null : row.protection,
      t: 'init', id: slot.id, secret: slot.secret, groups: groupsNow(), health: runner.health?.results ?? {}, tls: activeTls(),
      commands: row.commands, home: config.dataDir, agentDir: getAgentDir(),
    });
  }

  function receive(slot, message) {
    if (message.t === 'problem') set(slot, 'problem', problemText(message.problem));
    if (message.t === 'ready') {
      slot.port = message.port;
      set(slot, 'running');
    }
    if (message.t === 'counts') {
      slot.unread = message.unread;
      slot.pending = message.pending;
      announce();
    }
  }

  function restart(slot, reason) {
    if (closing) return;
    const now = Date.now();
    slot.crashes = slot.crashes.filter((at) => now - at < CRASH_WINDOW_MS);
    const wait = retries[slot.crashes.length];
    slot.crashes.push(now);
    log(`空间 ${slot.id}：${reason}${wait === undefined ? '，已停止重试' : `，${wait / 1000} 秒后重启`}`);
    if (wait === undefined) return set(slot, 'failed', reason);
    set(slot, 'starting', reason);
    slot.timer = setTimeout(() => enqueue(slot, () => launch(slot)), wait);
  }

  // 持久化停用意图后同步拒绝新请求，旧连接不能等到异步退出任务排到队首才关闭。
  function sealSlot(slot) {
    clearTimeout(slot.timer);
    set(slot, 'stopping');
    seal(slot.id);
  }

  async function halt(slot) {
    clearTimeout(slot.timer);
    const { child } = slot;
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      slot.child = null;
      return;
    }
    set(slot, 'stopping');
    let finish;
    const exited = new Promise((resolve) => { finish = () => resolve(true); });
    child.once('exit', finish);
    try {
      tell(child, { t: 'stop' });
      if (!await Promise.race([exited, sleep(stopMs, false, { ref: false })])) {
        await kill(child, KILL);
        // 结束进程树的调用返回不等于进程已经退出。保留引用，重试也必须先等它真正退出。
        if (!await Promise.race([exited, sleep(Math.min(stopMs, 1000), false, { ref: false })])) {
          throw new Error('空间进程还没有退出，已停止接收请求，请稍后重试。');
        }
      }
    } finally {
      child.off('exit', finish);
    }
  }

  function start(id) {
    const slot = slotOf(id);
    if (!registry.get(id).enabled) registry.update(id, { enabled: true });
    begin();
    return enqueue(slot, async () => {
      if (slot.child && ['running', 'starting'].includes(slot.state)) return;
      await halt(slot);
      Object.assign(slot, { crashes: [], reason: '' });
      launch(slot);
    });
  }

  function stop(id) {
    const slot = slotOf(id);
    if (registry.get(id).enabled) registry.update(id, { enabled: false });
    sealSlot(slot);
    return enqueue(slot, async () => {
      await halt(slot);
      set(slot, 'stopped');
    });
  }

  /** 换了要重启才生效的设置。 */
  function reload(id) {
    if (!registry.get(id).enabled) return;
    const slot = slotOf(id);
    sealSlot(slot);
    return enqueue(slot, async () => {
      await halt(slot);
      launch(slot);
    });
  }

  /** 恢复不能与旧进程并发写状态。用户已停用的空间修好后仍保持停用。 */
  async function restore(id) {
    const slot = slotOf(id);
    if (closing || !['stopped', 'problem', 'failed'].includes(slot.state)) {
      return { ok: false, code: 'SPACE_BUSY', text: '请先停用空间，等它停止后再恢复。' };
    }
    sealSlot(slot);
    let result;
    await enqueue(slot, async () => {
      await halt(slot);
      result = restoreState(registry.paths(id).data);
      if (!result.ok) set(slot, 'problem', result.text);
      else if (registry.get(id).enabled) launch(slot);
      else set(slot, 'stopped');
    });
    return result ?? { ok: false, text: slot.reason };
  }

  const groupsNow = () => modelGroups.list().map((group) => group.toJson());

  const onEvent = (event) => {
    if (SHARED_EVENTS.has(event?.t)) tellAll({ t: 'event', event });
    if (event?.t === 'models.changed') tellAll({ t: 'models', groups: groupsNow() });
  };

  /** 建了第一个空间才开始数个人空间的未读。 */
  function begin() {
    if (stopCounting) return;
    bus.on('event', onEvent);
    if (runner.health) runner.health.onSave = (results) => tellAll({ t: 'health', results });
    stopCounting = watchCounts(runner, (counts) => { personal = counts; announce(); });
  }

  return {
    list, announce, start, stop, reload, restore,
    reasonOf: (id) => slotOf(id).reason,

    /** 启动所有没停用的。 */
    boot() {
      const rows = registry.list();
      if (rows.length) begin();
      for (const row of rows) if (row.enabled) void enqueue(slotOf(row.id), () => launch(slotOf(row.id)));
    },

    /** 转发要连哪儿。连不了就给出原因，绝不落回个人空间。 */
    target(id) {
      const { problem } = registry;
      if (problem) return { status: 503, code: 'SPACE_REGISTRY', error: problem.text };
      if (!registry.get(id)) return { status: 404, code: 'SPACE_NOT_FOUND', error: '没有这个空间。' };
      const { state, port, secret } = slotOf(id);
      if (state === 'running') return { port, secret };
      return { status: 503, code: 'SPACE_' + state.toUpperCase(), error: UNAVAILABLE[state] };
    },

    /** 主服务退出：全部收掉，但不改「启用」。 */
    async close() {
      closing = true;
      stopCounting?.();
      bus.off('event', onEvent);
      for (const slot of slots.values()) sealSlot(slot);
      await Promise.all([...slots.values()].map((slot) => enqueue(slot, () => halt(slot))));
    },
  };
}
