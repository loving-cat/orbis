/**
 * 扩展清单和权限参数的纯校验。输入来自安装包，不读取文件、进程环境或用户设置。
 * 启动时只使用归一化结果，未来出现的新展示字段不应意外变成可执行权限。
 */
import { compareVersions } from '../update-check.js';

const ID = /^[a-z][a-z0-9-]{1,23}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const SETTING = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const UNSAFE = new Set(['constructor', 'prototype', '__proto__']);
const PERMISSIONS = new Set(['tasks', 'workspace', 'files', 'processes']);
const EFFECTS = new Set(['read', 'write', 'outbound']);
const TYPES = new Set(['string', 'number', 'boolean', 'folder', 'select']);
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const OPERATOR = /^(>=|<=|>|<|=|\^|~)?(.+)$/;
const CONTROLS = /[\u0000-\u001f\u007f]/;

export function rejectExtension(message, code = 'E_INVALID') {
  const status = { E_NOT_FOUND: 404, E_STATE: 409, E_PERMISSION: 403, E_LIMIT: 429, E_INTERNAL: 500 }[code] ?? 400;
  throw Object.assign(new Error(message), { status, code, retryable: status >= 500 || status === 429 });
}

export function isExtensionId(value) {
  return typeof value === 'string' && ID.test(value) && !WINDOWS_DEVICE.test(value);
}

export function validPart(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255
    && !CONTROLS.test(value) && !/[<>:"/\\|?*]|[. ]$/.test(value) && !WINDOWS_DEVICE.test(value);
}

export function record(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function text(value, label, max = 128, multiline = false) {
  if (typeof value !== 'string' || !value.trim() || value.length > max
      || CONTROLS.test(multiline ? value.replace(/[\r\n]/g, '') : value)) {
    rejectExtension('请检查扩展清单的' + label);
  }
  return value.trim();
}

function validVersion(value) {
  return typeof value === 'string' && value.length <= 100 && VERSION.test(value)
    && value.split(/[+-]/, 1)[0].split('.').every(x => Number.isSafeInteger(Number(x)));
}

/** 支持严格三段版本、比较式交集、^、~ 和 ||。未知表达式拒绝，避免比较非法值时误判相等。 */
function accepts(version, range) {
  if (!validVersion(version)) return false;
  const groups = range.split('||').map(group => group.trim()
    .replace(/(^|\s)(>=|<=|[=<>^~])\s+(?=\d)/g, '$1$2').split(/\s+/));
  // 每个分支都要验证，不能因前一个分支已经满足就把不支持的写法当成有效。
  if (groups.some(terms => terms.some(term => term !== '*' && !validVersion(OPERATOR.exec(term)?.[2])))) {
    rejectExtension('不支持这个版本范围，可写成 >=2.2.0 或 >=2.2.0 <3.0.0');
  }
  return groups.some(terms => terms.every(term => {
    if (term === '*') return true;
    const [, op, lower] = OPERATOR.exec(term) ?? [];
    const cmp = compareVersions(version, lower);
    if (op === '>=') return cmp >= 0;
    if (op === '<=') return cmp <= 0;
    if (op === '>') return cmp > 0;
    if (op === '<') return cmp < 0;
    if (op !== '^' && op !== '~') return cmp === 0;
    const [major, minor, patch] = lower.split(/[+-]/, 1)[0].split('.').map(Number);
    const upper = op === '^' && major ? [major + 1, 0, 0]
      : op === '~' || minor ? [major, minor + 1, 0] : [major, minor, patch + 1];
    return cmp >= 0 && compareVersions(version, upper.join('.')) < 0;
  }));
}

export function settingValue(schema, value) {
  const invalid = () => rejectExtension('设置的类型或值无效，请检查「' + schema.title + '」');
  if (schema.type === 'boolean') return typeof value === 'boolean' ? value : invalid();
  if (schema.type === 'number') return Number.isFinite(value) ? value : invalid();
  if (typeof value !== 'string' || value.length > 16384 || value.includes('\0')) return invalid();
  if (schema.type === 'select' && !schema.options.some(x => x.value === value)) return invalid();
  return value;
}

function setting(item) {
  const out = { type: item.type, title: text(item.title, '设置名称') };
  if (!TYPES.has(item.type)) rejectExtension('设置类型无效');
  for (const key of ['secret', 'write', 'required']) {
    if (item[key] !== undefined && typeof item[key] !== 'boolean') rejectExtension('设置标记必须是布尔值');
    if (item[key]) out[key] = true;
  }
  if (out.write && out.type !== 'folder') rejectExtension('只有目录可以申请写入');
  if (out.secret && out.type !== 'string') rejectExtension('密钥必须是文本');
  if (out.type === 'select') {
    if (!Array.isArray(item.options) || !item.options.length) rejectExtension('请选择有效的选项列表');
    out.options = item.options.map(choice => {
      const value = text(record(choice) ? choice.value : choice, '选项值');
      return { value, label: record(choice) ? text(choice.label ?? choice.title ?? value, '选项') : value };
    });
  }
  if (item.default !== undefined) {
    if (out.secret || out.type === 'folder') rejectExtension('目录和密钥必须由用户填写');
    out.default = settingValue(out, item.default);
  }
  return out;
}

function entries(values, kind) {
  if (values === undefined) return {};
  if (!record(values)) rejectExtension('清单字段必须是对象');
  const pairs = Object.entries(values);
  if (kind === 'tools' && pairs.length > 20) rejectExtension('每个扩展最多可提供 20 个工具');
  return Object.fromEntries(pairs.map(([name, spec]) => {
    const pattern = kind === 'settings' ? SETTING : NAME;
    if (!pattern.test(name) || UNSAFE.has(name) || !record(spec)) rejectExtension('清单字段名称或声明无效');
    if (kind === 'settings') return [name, setting(spec)];
    if (/^orbis_/i.test(name)) rejectExtension('orbis_ 名称保留给核心使用');
    const timeoutSec = spec.timeoutSec === undefined ? (kind === 'tools' ? 60 : 300) : spec.timeoutSec;
    if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 600) rejectExtension('超时须在 1 到 600 秒之间');
    const value = { title: text(spec.title, '标题'), timeoutSec };
    if (kind === 'tools') {
      if (!EFFECTS.has(spec.effect)) rejectExtension('不支持的工具 effect');
      value.effect = spec.effect;
    }
    return [name, value];
  }));
}

/** 空串表示能用。已装好的扩展版本不合只是暂时不能启动，不能当成损坏。 */
export function engineProblem(version, engine) {
  return accepts(version, engine) ? '' : '需要 Orbis ' + engine + '，当前是 ' + version;
}

/** installed 用于读取已装好的包：清单仍要完整校验，版本合不合由调用方另行提示。 */
export function validateManifest(raw, version, { installed = false } = {}) {
  if (!record(raw) || raw.protocol !== 1) rejectExtension('不支持此扩展协议，请升级 Orbis');
  if (!isExtensionId(raw.id)) rejectExtension('扩展 id 无效');
  if (!validVersion(raw.version)) rejectExtension('扩展版本号无效');
  const engine = raw.engines === undefined ? '*' : text(raw.engines?.orbis, '所需版本');
  const problem = installed ? '' : engineProblem(version, engine);
  if (problem) rejectExtension('版本不合，这个扩展' + problem);
  const main = typeof raw.main === 'string' ? raw.main.replace(/^\.\//, '') : '';
  if (!main.split('/').every(validPart)) rejectExtension('扩展入口路径无效');
  const permissions = raw.permissions === undefined ? [] : raw.permissions;
  if (!Array.isArray(permissions) || permissions.some(p => !PERMISSIONS.has(p))
    || new Set(permissions).size !== permissions.length) rejectExtension('权限未知或重复');
  const dataVersion = raw.dataVersion === undefined ? 1 : raw.dataVersion;
  if (!Number.isSafeInteger(dataVersion) || dataVersion < 1) rejectExtension('数据版本无效');
  return {
    id: raw.id, name: text(raw.name, '名称'), version: raw.version, protocol: 1,
    publisher: raw.publisher === undefined || raw.publisher === '' ? '' : text(raw.publisher, '发布者'),
    description: raw.description === undefined ? '' : text(raw.description, '说明', 2048, true),
    engines: { orbis: engine }, main, dataVersion, permissions: [...permissions].sort(),
    tools: entries(raw.tools, 'tools'), actions: entries(raw.actions, 'actions'),
    settings: entries(raw.settings, 'settings'),
  };
}

/** SDK 启动垫片由进程宿主额外授权。快照可读但不能作为附件来源，台账目录不在读取集合中。 */
export function permissionArgs({ manifest, readRoots, writeRoots, snapshotDir }, flags = process.allowedNodeEnvironmentFlags) {
  const reads = readRoots.includes('*') ? ['*'] : [...new Set([...readRoots, snapshotDir])];
  return [
    '--permission',
    // 新版 Node 把网络纳入权限模型。旧版不认识此参数，按运行内核的实际能力传入。
    ...(flags.has('--allow-net') ? ['--allow-net'] : []),
    ...reads.map(root => '--allow-fs-read=' + root),
    ...writeRoots.map(root => '--allow-fs-write=' + root),
    ...(manifest.permissions.includes('processes') ? ['--allow-child-process'] : []),
  ];
}

/** 更新确认和变化检测必须比较完全相同的字段。 */
export function authorizationScope(m) {
  return JSON.stringify([m.permissions, m.tools, m.actions, m.publisher,
    Object.entries(m.settings).filter(([, spec]) => spec.type === 'folder' || spec.secret)]);
}

export function authorizationChanged(previous, manifest) {
  return authorizationScope(previous) !== authorizationScope(manifest);
}
