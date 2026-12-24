/** 单一服务实例的扩展装配。生命周期、任务、动作和可见工具通过受控接口协作。 */
import fs from 'node:fs';
import path from 'node:path';
import { isExtensionId, rejectExtension } from './manifest.js';
import { maintainStorage } from './snapshot-maintenance.js';
import { createExtensionRegistry } from './registry.js';
import { createExtensionHost } from './host.js';
import { createExtensionApi, extensionCaller } from './api.js';
import { createExtensionTools, toolTokens } from './tool-bindings.js';
import { createActionLedger } from './action-ledger.js';
import { createActionWaiting } from './waiting.js';

function unavailable(message) {
  throw Object.assign(Error(message), { code: 'E_STATE', status: 409 });
}

export function createExtensionRuntime({ store, runner, taskHost, currentProxy, version, secretsKey, clock = Date.now }) {
  const dataDir = store.dataDir;
  const workspace = runner.config.workspace;
  const entries = new Map();
  const activity = new Map();
  const logs = new Map();
  const ready = new Set();
  const listeners = new Map();
  let closing = false;
  let opening;
  let stopMaintenance;
  const notify = (id, status) => {
    if (!closing) store.bus?.emit('event', { t: 'extension.changed', id, status });
  };
  const append = (id, text) => {
    const lines = logs.get(id) ?? [];
    lines.push(String(text).slice(0, 1024));
    if (lines.length > 60) lines.shift();
    logs.set(id, lines);
  };

  const waiting = createActionWaiting({
    store, clock, manifestOf: id => registry.get(id)?.manifest,
    reread: row => ledger(row.extensionId).get(row.id),
    offline: id => {
      const item = registry.get(id);
      return !item?.enabled || Boolean(item.error) || host.get(id).status === 'error';
    },
  });
  function actionChanged(action) {
    const { id, status, extensionId, corrupt, stale } = action;
    if (closing) return;
    waiting.update(action);
    if (!corrupt && !stale) void host.event(extensionId, { type: 'action.changed', id, status });
  }

  // 没在运行时，用户照样能批准、拒绝和核对，恢复运行后再执行。只看安装记录，不启动代码、不解开密钥、不外发。
  function offlineLedger(id) {
    if (!isExtensionId(id)) rejectExtension('扩展编号无效', 'E_NOT_FOUND');
    const parent = path.join(dataDir, 'extension-actions');
    const folder = path.join(parent, id);
    for (const part of [parent, folder]) {
      const stat = fs.lstatSync(part, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) unavailable('无法确认动作记录目录');
      if (!stat && !registry.get(id)) rejectExtension('没有这份动作记录', 'E_NOT_FOUND');
    }
    const grant = registry.grant(id);
    const revision = grant?.approvalRevision;
    const cached = entries.get(id);
    if (cached?.offline && cached.revision === revision) return cached.ledger;
    stopLedger(id);
    const entry = createActionLedger({
      extensionId: id, dataDir, offline: true, onChange: actionChanged,
      actions: grant?.actions, revision, scope: grant?.installScope,
      allowLocal: () => store.desktopSettings().allowLocalApproval === true,
    });
    entries.set(id, { offline: true, revision, ledger: entry });
    return entry;
  }

  function ledger(id) {
    const item = registry.get(id);
    if (!item?.enabled || item.error || ['stopped', 'error'].includes(host.get(id).status)) return offlineLedger(id);
    const cfg = registry.resolve(id);
    const cached = entries.get(id);
    if (cached && cfg && cached.revision === cfg.grantRevision) return cached.ledger;
    if (cached) stopLedger(id);
    if (!cfg) return unavailable('扩展不可用');
    const entry = createActionLedger({
      dataDir, extensionId: id, actions: cfg.manifest.actions,
      revision: cfg.approvalRevision, scope: cfg.installScope,
      readRoots: cfg.readRoots, allowLocal: () => store.desktopSettings().allowLocalApproval === true,
      execute: (action, opts) => host.execute(id, action, opts),
      check: host.get(id).canCheck ? (action, opts) => host.check(id, action, opts) : null,
      redact: text => host.redact(id, text), onChange: actionChanged,
    });
    entries.set(id, { revision: cfg.grantRevision, ledger: entry });
    return entry;
  }

  function stopLedger(id) {
    const entry = entries.get(id);
    entries.delete(id);
    try { entry?.ledger.stop(); }
    catch { append(id, '停止时台账写入失败，重启后仅核对未决动作'); }
  }

  function suspend(id) {
    listeners.get(id)?.();
    listeners.delete(id);
    stopLedger(id);
    activity.delete(id);
  }

  function activate(id) {
    if (!ready.has(id) || closing || host.get(id).status !== 'running') return;
    const cfg = registry.resolve(id);
    if (!cfg?.enabled) return;
    if (cfg.manifest.permissions.includes('tasks') && !listeners.has(id)) {
      const off = taskHost.tasks.onChange(extensionCaller(cfg), event => host.event(id, {
        type: 'task.changed', ...event,
      }));
      listeners.set(id, off);
    }
    // 更新后即使移除了最后一个动作，也要结清旧批准、开放人工核对并回收终态副本。
    if (Object.keys(cfg.manifest.actions).length || fs.existsSync(path.join(dataDir, 'extension-actions', id))) {
      // 握手里可能已经查询过历史记录，握手完成后才能确定是否可以自动核对。
      stopLedger(id);
      ledger(id).start();
    }
  }

  const host = createExtensionHost({
    currentProxy, issueApi: id => api.issue(id), onLog: append,
    onState(id, state) {
      if (state.status === 'running') activate(id);
      else if (state.status !== 'starting') suspend(id);
      if (state.status === 'error' || state.status === 'running') waiting.refresh(id);
      notify(id, state.status);
    },
  });
  const registry = createExtensionRegistry({
    dataDir, workspace, version, secretsKey,
    async beforeUninstall(id) {
      await offlineLedger(id).retire();
    },
    async start(cfg, options) {
      if (closing) unavailable('扩展服务正在关闭');
      opening ??= api.start().catch(err => { opening = null; throw err; });
      await opening;
      await host.start(cfg, options);
    },
    async stop(id) {
      ready.delete(id);
      suspend(id);
      await host.stop(id);
    },
    onChange(id) {
      const cfg = registry.get(id);
      if (cfg?.enabled) {
        ready.add(id);
        activate(id);
      }
      if (!cfg?.enabled) { ready.delete(id); suspend(id); }
      if (!cfg) { logs.delete(id); waiting.removed(id); }
      waiting.refresh(id);
      notify(id, host.get(id).status);
    },
  });
  const tools = createExtensionTools({ registry, host, store });
  const api = createExtensionApi({
    resolve: id => registry.resolve(id), tasks: taskHost.tasks, access: taskHost.access,
    canWrite: id => !closing && ready.has(id) && host.get(id).status === 'running',
    lookupCall: tools.lookupCall, ledger: id => ledger(id).forCaller({ async: true }),
    onStatus(id, info) {
      // 界面只显示需要处理时的说明。重复上报同一状态不推送，否则每台设备都会重拉一次列表。
      const shown = x => x?.state === 'attention' ? x.message : null;
      const before = shown(activity.get(id));
      activity.set(id, info);
      if (before !== shown(info)) notify(id, info.state);
    },
    redact: (id, value) => id ? host.redact(id, value) : '扩展令牌无效',
  });

  function get(id) {
    const item = registry.get(id);
    if (!item) return null;
    const { status, tools, reason } = host.get(id);
    return { ...item, status: item.error ? 'error' : status,
      reason: item.error || reason, activity: activity.get(id) ?? null,
      logs: [...(logs.get(id) ?? [])],
      tools: tools.map(({ name }) => name), toolTokens: toolTokens(tools, item.manifest),
      toolBytes: tools.reduce((n, t) => n + Buffer.byteLength(JSON.stringify(t.inputSchema)) + Buffer.byteLength(t.description), 0) };
  }

  function validateAssignments(options) {
    if (Array.isArray(options.botIds) && options.botIds.some(id => !store.getBot(id))) unavailable('分配的 Bot 不存在');
    if (Array.isArray(options.rooms) && options.rooms.some(id => !store.getRoom(id))) unavailable('授权会话不存在');
    return options;
  }

  /** 扩展已启用并且分给了这个 Bot。受管任务里发图时，据此放行它的交换目录。 */
  function canUse(id, botId) {
    try {
      const item = registry.get(id);
      return Boolean(item?.enabled && item.botIds.includes(botId));
    } catch { return false; } // 扩展目录不可读时按没有处理，不影响发送其他文件。
  }

  return {
    bind: tools.bind, ledger, get, canUse, waiting: waiting.list, waitingCount: waiting.count,
    list: () => registry.list().map(item => get(item.id)),
    async start() {
      const [result] = await Promise.all([registry.startAll(), waiting.ready()]);
      if (!closing) stopMaintenance ??= maintainStorage(dataDir, id => host.get(id).status === 'running', clock);
      return result;
    },
    install: (source, options = {}) => registry.install(source, validateAssignments(options)),
    configure: (id, patch) => registry.configure(id, validateAssignments(patch)),
    enable: registry.enable, disable: registry.disable, uninstall: registry.uninstall,
    async close() {
      if (closing) return;
      closing = true;
      waiting.close();
      stopMaintenance?.();
      for (const id of new Set([...entries.keys(), ...listeners.keys()])) suspend(id);
      await Promise.allSettled([host.dispose(), api.close(), registry.close()]);
      logs.clear();
    },
  };
}
