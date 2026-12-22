/**
 * 每个启用的扩展一个 MCP 进程。由启动代次持有令牌和连接，崩溃、换配置和停止
 * 只回收自己的代次，旧连接的迟到事件不能注销新实例。
 */
import { McpTimeoutError } from '@earendil-works/pi-mcp';
import { currentProxy as systemProxy } from '../http-client.js';
import { createWire } from './mcp-wire.js';

const STARTUP_MS = 15_000;
const WINDOW_MS = 10 * 60_000;
const RETRIES = [1000, 5000, 30_000];
const timeout = (requested, seconds) => {
  const ms = Number.isFinite(requested) && requested > 0 ? requested : (seconds ?? 60) * 1000;
  return Math.min(ms, (seconds ?? 600) * 1000, 600_000);
};

/**
 * @param {object} options
 * @param {function} options.issueApi 为一个启动代次创建 {url,token,revoke}
 * @param {function} [options.currentProxy] 取得用户的出站代理
 * @param {function} [options.onState] 给核心的公开状态，不含设置与令牌
 * @param {function} [options.onLog] 已打码的单行 stderr
 * @param {number[]} [options.retryDelaysMs] 测试时缩短重启等待
 * @param {function} [options.clock]
 */
export function createExtensionHost({
  issueApi, currentProxy = systemProxy, onState = () => {}, onLog = () => {},
  retryDelaysMs = RETRIES, clock = Date.now,
}) {
  const slots = new Map();
  // 配置切换也要等尚未真正结束的旧进程，避免先挂新版本再结束超时动作。
  const closing = new Map();
  let disposed = false;

  function state(slot, status, reason = '') {
    if (slots.get(slot.cfg.id) !== slot) return;
    slot.status = status;
    slot.reason = reason;
    if (status !== 'running') slot.tools = [];
    try { onState(slot.cfg.id, get(slot.cfg.id)); } catch { /* 状态监听不可阻止进程回收 */ }
  }

  function get(id) {
    const slot = slots.get(id);
    if (!slot) return { status: 'stopped', tools: [], canCheck: false };
    return {
      status: slot.status, tools: structuredClone(slot.tools), revision: slot.cfg.revision,
      reason: slot.reason, pid: slot.current?.wire?.pid ?? null,
      canCheck: slot.current?.started === true && slot.current.wire.canCheck,
    };
  }

  function log(slot, text) {
    try { onLog(slot.cfg.id, text); } catch { /* 日志不是启动条件 */ }
  }

  function release(slot, instance, force = false) {
    const id = slot.cfg.id;
    if (!instance || instance !== slot.current) return closing.get(id) ?? Promise.resolve();
    slot.current = null;
    instance.controller.abort();
    try { instance.api?.revoke(); } catch { /* 仍须关闭传输 */ }
    const done = Promise.resolve(instance.wire?.close(force)).catch(() => {}).finally(() => {
      if (closing.get(id) === done) closing.delete(id);
    });
    closing.set(id, done);
    return done;
  }

  function disconnected(slot, instance) {
    if (slot.current !== instance || !instance.started || disposed) return;
    const ended = release(slot, instance);
    state(slot, 'restarting', '扩展正在重启');
    void ended.then(() => restart(slot, '扩展进程意外退出'));
  }

  function restart(slot, reason) {
    if (disposed || slots.get(slot.cfg.id) !== slot) return;
    const now = clock();
    slot.crashes = slot.crashes.filter(at => now - at < WINDOW_MS);
    const wait = retryDelaysMs[slot.crashes.length];
    slot.crashes.push(now);
    if (wait == null) {
      state(slot, 'error', reason + '，短时间内多次退出，已停止重启');
      return;
    }
    if (slot.status !== 'restarting') state(slot, 'restarting', '扩展正在重启');
    slot.timer = setTimeout(() => {
      slot.timer = null;
      void launch(slot).catch(err => restart(slot, err.message));
    }, wait);
    slot.timer.unref?.();
  }

  async function launch(slot) {
    const cfg = slot.cfg;
    if (disposed || slots.get(cfg.id) !== slot) throw Error('扩展已停止');
    const instance = { controller: new AbortController(), started: false, wire: null, api: null };
    slot.current = instance;
    const alarm = setTimeout(() => instance.controller.abort(), STARTUP_MS);
    const signal = instance.controller.signal;
    try {
      const attempt = async () => {
        const proxy = await currentProxy();
        signal.throwIfAborted();
        instance.api = issueApi(cfg.id);
        if (!instance.api?.token || !instance.api.url || typeof instance.api.revoke !== 'function') {
          throw Error('扩展接口未就绪');
        }
        instance.wire = createWire(cfg, instance.api, proxy, {
          log: line => log(slot, line), onClose: () => disconnected(slot, instance),
        });
        return instance.wire.open(signal);
      };
      const stopped = new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Error('启动超时或已停止')), { once: true });
      });
      const tools = await Promise.race([attempt(), stopped]);
      signal.throwIfAborted();
      instance.started = true;
      slot.tools = tools;
      state(slot, 'running');
      return get(cfg.id);
    } catch (error) {
      const detail = instance.wire?.redact(String(error?.message ?? '')) ?? '';
      const reason = signal.aborted ? '扩展启动超时或已停止' : '扩展未能启动' + (detail ? '：' + detail.slice(0, 300) : '');
      await release(slot, instance);
      throw Error(reason);
    } finally { clearTimeout(alarm); }
  }

  async function stop(id) {
    const slot = slots.get(id);
    if (!slot) return closing.get(id);
    slots.delete(id);
    clearTimeout(slot.timer);
    const ended = release(slot, slot.current, Boolean(slot.current?.executing));
    try { onState(id, get(id)); } catch { /* 停止优先 */ }
    await ended;
  }

  async function start(cfg) {
    if (disposed || !cfg?.enabled || !cfg.id || cfg.id !== cfg.manifest?.id) throw Error('扩展未启用');
    const previous = stop(cfg.id);
    const slot = { cfg, current: null, tools: [], status: 'starting', crashes: [], timer: null };
    slots.set(cfg.id, slot);
    await previous;
    state(slot, 'starting');
    try { return await launch(slot); }
    catch (err) { state(slot, 'error', err.message); throw err; }
  }

  function ready(id) {
    const slot = slots.get(id);
    if (slot?.status === 'restarting') throw Error('扩展正在重启');
    if (!slot?.current?.started) throw Error('扩展未就绪');
    return slot;
  }

  async function perform(slot, fn) {
    const instance = slot.current;
    try {
      const result = await fn(instance.wire);
      if (instance !== slot.current) throw Error('扩展已重启或停止');
      return result;
    } catch (err) {
      // 只传公开的异常文字。错误本身可能附带 stderr、原始响应与请求参数。
      throw Error(instance.wire.redact(String(err?.message ?? '扩展调用失败')).slice(0, 500));
    }
  }

  async function call(id, name, args, { caller, signal, timeoutMs } = {}) {
    const slot = ready(id);
    if (!slot.tools.some(item => item.name === name)) throw Error('扩展没有声明该工具');
    if (!caller?.botId || !caller.roomId || !caller.callId || !slot.cfg.botIds.includes(caller.botId)) {
      throw Error('当前 Bot 没有此扩展的使用权');
    }
    const { botId, botName, roomId, taskRunId = null, callId } = caller;
    return perform(slot, wire => wire.call(name, args, {
      signal, timeoutMs: timeout(timeoutMs, slot.cfg.manifest.tools[name].timeoutSec),
    }, { botId, botName, roomId, taskRunId, callId }));
  }

  async function action(id, value, check, { signal, timeoutMs } = {}) {
    const slot = ready(id);
    const actions = slot.cfg.manifest.actions ?? {};
    if (!value?.type || !Object.hasOwn(actions, value.type)) throw Error('扩展未声明该动作');
    const limit = timeout(timeoutMs, actions[value.type].timeoutSec ?? 300);
    signal?.throwIfAborted();
    const instance = slot.current;
    if (instance.executing) throw Error('当前扩展已有动作正在执行或核对');
    instance.executing = true;
    // 台账也在监听 signal，终止后可能立刻选下一项。同步撤下这一代并通知台账暂停，
    // 等旧进程真正退出才允许下一代检查结果。普通工具取消不触发整进程重启。
    let ended;
    const interrupt = () => {
      if (ended || slot.current !== instance) return;
      ended = release(slot, instance, true);
      state(slot, 'restarting', '扩展正在重启');
      void ended.then(() => restart(slot, '动作超时或被中止'));
    };
    signal?.addEventListener('abort', interrupt, { once: true });
    try {
      return await perform(slot, async wire => {
        try { return await wire.action(value, check, { signal, timeoutMs: limit }); }
        catch (err) {
          if (err instanceof McpTimeoutError || signal?.aborted) interrupt();
          throw err;
        }
      });
    } finally {
      signal?.removeEventListener('abort', interrupt);
      if (ended) await ended;
      instance.executing = false;
    }
  }

  async function event(id, value) {
    const slot = slots.get(id);
    if (!slot?.current?.started || !['task.changed', 'action.changed'].includes(value?.type)) return;
    await perform(slot, wire => wire.event(value)).catch(() => {});
  }

  return {
    start, stop, get, call, event,
    // 令牌处于轮换或失效状态时，无法证明迟到内容安全，不能把原文交还状态或日志。
    redact(id, text) {
      if (text == null || text === '') return '';
      return slots.get(id)?.current?.wire?.redact(text) ?? '[已隐藏]';
    },
    execute: (id, value, options) => action(id, value, false, options),
    check: (id, value, options) => action(id, value, true, options),
    async dispose() {
      disposed = true;
      await Promise.allSettled([...slots.keys()].map(stop).concat([...closing.values()]));
    },
  };
}
