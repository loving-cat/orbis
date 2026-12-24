/**
 * 试跑一次本地扩展。包、设置、台账、交换目录仅存在于本次临时目录，只有显式授权的目录可被工具修改。
 * 复用正式安装和回连接口，无用户存储、Bot 调度器、审批接口或外发执行器。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createExtensionApi } from './extensions/api.js';
import { createActionLedger } from './extensions/action-ledger.js';
import { createExtensionHost } from './extensions/host.js';
import { createExtensionRegistry } from './extensions/registry.js';
import { removeChild } from './extensions/install.js';
import { record } from './extensions/manifest.js';
import { toolTokens } from './extensions/tool-bindings.js';
import { parseTaskInput } from './services/task-input.js';

const ROOM = { roomId: 'demo', name: '预演会话', leadBotId: 'demo' };
const usage = '用法：orbis ext check <目录> [--settings <文件>]\n'
  + '      orbis ext call <目录> <工具> <JSON 或 @文件> [--settings <文件>]';

function jsonObject(raw, label, file = false) {
  if (file) {
    try { raw = fs.readFileSync(raw, 'utf8'); }
    catch { throw Error('无法读取' + label + '文件，请检查路径和权限'); }
  }
  let parsed;
  try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')); }
  catch { throw Error(label + '不是有效的 JSON'); }
  if (!record(parsed)) throw Error(label + '必须是 JSON 对象');
  return parsed;
}

function parse(argv) {
  const parts = [];
  let file;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--settings' && !file && argv[i + 1]) file = argv[++i];
    else if (arg.startsWith('--')) throw Error(usage);
    else parts.push(arg);
  }
  const [mode, source, tool, raw] = parts;
  if (!source || !(mode === 'check' && parts.length === 2 || mode === 'call' && tool && parts.length === 4)) {
    throw Error(usage);
  }
  const args = mode === 'call' && (raw.startsWith('@')
    ? jsonObject(raw.slice(1), '参数', true) : jsonObject(raw, '工具参数'));
  return { source, tool, args, settings: file ? jsonObject(file, '设置', true) : {} };
}

/** 预演会话提供与回连接口一致的任务视图。编号只能在这一次命令内查询。 */
function previewTasks() {
  const tasks = new Map();
  function reject(code, message) { throw Object.assign(Error(message), { code }); }
  function get(caller, id) {
    const task = tasks.get(id);
    if (!task || !caller.rooms.includes(task.view.roomId)) reject('E_NOT_FOUND', '找不到预演任务');
    return task.view;
  }
  function list(caller, { open = false } = {}) {
    return [...tasks.values()].reverse().map(item => item.view)
      .filter(item => caller.rooms.includes(item.roomId) && (!open || item.phase !== 'done'));
  }
  function submit(caller, input) {
    const { key, roomId, goal, fingerprint } = parseTaskInput(input);
    if (!caller.rooms.includes(roomId)) reject('E_ROOM', '预演会话编号为 ' + ROOM.roomId);
    const prior = [...tasks.values()].find(item => item.view.key === key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) reject('E_KEY_CONFLICT', '相同编号对应的任务内容不同');
      return prior.view;
    }
    if (list(caller, { open: true }).length >= caller.maxOpen) reject('E_LIMIT', '同时未完成的任务数量已达上限');
    const at = Date.now();
    const view = { id: 'tr_' + randomUUID(), key, roomId, title: goal.requirement,
      phase: 'active', state: '', reason: '', createdAt: at, updatedAt: at };
    tasks.set(view.id, { view, fingerprint });
    console.log(JSON.stringify({ task: { ...view, detail: goal.scope, deliverables: goal.deliverables,
      acceptance: goal.verification.map(item => item.description) }, preview: '未派给 Bot' }));
    return view;
  }
  return {
    rooms: caller => caller.rooms.includes(ROOM.roomId) ? [ROOM] : [],
    get, list, submit,
    cancel(caller, id, reason) {
      const item = get(caller, id);
      return Object.assign(item, { phase: 'done', state: 'cancelled', reason, updatedAt: Date.now() });
    },
  };
}

/** 正式运行时，过长的结果只给 Bot 首尾两段，全文留在交换目录。预演的目录用完就删，所以直接打印全文。 */
function fullText(text, dir) {
  const file = text.includes('… 全文在 ' + dir)
    && fs.readdirSync(dir).map(name => path.join(dir, name)).find(p => text.includes('… 全文在 ' + p + ' …'));
  if (!file) return text;
  console.error('结果超过 20 KB。正式运行时 Bot 先看到首尾两段，全文另存成文件。以下是全文。');
  return fs.readFileSync(file, 'utf8');
}

function report(cfg, active, inspection) {
  const { manifest, readRoots, writeRoots, snapshotDir } = cfg;
  const errors = [];
  const tools = active.tools.map(({ name }) => ({ name, ...manifest.tools[name] }));
  for (const name of inspection.extra) errors.push('清单未声明工具 ' + name);
  for (const name of Object.keys(manifest.tools)) {
    if (!tools.some(item => item.name === name)) errors.push('代码中没有工具 ' + name);
  }
  const actions = Object.entries(manifest.actions).map(([name, spec]) => {
    const details = inspection.actions?.get(name);
    if (inspection.actions && !details?.execute) errors.push('代码中没有动作执行器 ' + name);
    // 旧协议只声明“存在核对入口”。不能因此认定每个动作都能核对。
    const check = details ? active.canCheck && details.check : active.canCheck ? null : false;
    if (!check) console.error('动作 ' + name + (check === null ? ' 无法确认是否实现 check' : ' 没有 check，结果不明时需人工核对'));
    return { name, ...spec, check };
  });
  console.log(JSON.stringify({
    id: cfg.id, name: manifest.name, version: cfg.version, tools, actions, toolTokens: toolTokens(active.tools, manifest),
    permissions: manifest.permissions, network: true, readRoots: readRoots.includes('*') ? readRoots : [...readRoots, snapshotDir],
    writeRoots, rooms: manifest.permissions.includes('tasks') ? [ROOM] : [],
  }, null, 2));
  if (errors.length) throw Error(errors.join('\n'));
}

async function run(root, { source, tool, args, settings }) {
  const dataDir = path.join(root, 'data'), workspace = path.join(root, 'workspace');
  let actor, inspection, ledger;
  const host = createExtensionHost({
    issueApi: id => api.issue(id), retryDelaysMs: [],
    onInspect: info => { inspection = info; },
    onLog: (_, line) => console.error(line),
  });
  const api = createExtensionApi({
    resolve: id => registry.resolve(id), tasks: previewTasks(),
    lookupCall: (id, ref) => actor?.id === id && actor.callId === ref ? actor : null,
    ledger: () => ledger.forCaller({ async: true }),
    canWrite: id => host.get(id).status === 'running',
    onStatus: (_, info) => console.error(info.state, info.message),
    redact: (id, value) => host.redact(id, value),
  });
  const registry = createExtensionRegistry({
    dataDir, workspace, secretsKey: randomBytes(32),
    async start(cfg) {
      ledger = createActionLedger({
        dataDir, extensionId: cfg.id, actions: cfg.manifest.actions,
        revision: cfg.approvalRevision, scope: cfg.installScope, readRoots: cfg.readRoots,
        redact: text => host.redact(cfg.id, text),
        onChange: action => console.log(JSON.stringify({ action, preview: '未执行' })),
      });
      // 不启动台账调度。真实提交和附件校验仍然执行，但不会调用任何外发动作。
      await api.start();
      return host.start(cfg);
    },
    stop: id => host.stop(id),
  });
  try {
    const item = await registry.install(source, { settings, botIds: [ROOM.leadBotId], rooms: [ROOM.roomId] });
    const missing = Object.entries(item.manifest.settings)
      .filter(([name, spec]) => spec.required && !Object.hasOwn(item.settings, name) && !item.secretKeys.includes(name))
      .map(([name, spec]) => name + '（' + spec.title + '）');
    if (missing.length) throw Error('请用 --settings 提供必填设置：' + missing.join('、'));
    const { id } = item;
    await registry.enable(id);
    const active = host.get(id);
    if (active.status !== 'running') throw Error(active.reason || '扩展未就绪');
    if (!tool) return report(registry.resolve(id), active, inspection);
    if (!active.tools.some(t => t.name === tool)) {
      throw Error('找不到工具 ' + tool + '。可用工具：' + active.tools.map(t => t.name).join('、'));
    }
    actor = { id, callId: 'call_' + randomUUID(), roomId: ROOM.roomId, botId: ROOM.leadBotId,
      botName: '预演', effect: item.manifest.tools[tool].effect };
    const result = await host.call(id, tool, args, { caller: actor });
    if (result.isError) throw Error(result.content.find(t => t.type === 'text')?.text || '工具调用失败');
    const { exchangeDir } = registry.resolve(id);
    for (const block of result.content) console.log(block.type === 'text' ? fullText(block.text, exchangeDir) : JSON.stringify(block));
  } finally {
    actor = null;
    ledger?.stop();
    await registry.close();
    await Promise.all([api.close(), host.dispose()]);
  }
}

export async function runExtensionCli(argv) {
  try {
    const input = parse(argv);
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'orbis-ext-')));
    try { await run(root, input); }
    finally { removeChild(parent, root); }
    return 0;
  } catch (err) {
    console.error(err?.message || '扩展检查失败');
    return 1;
  }
}
