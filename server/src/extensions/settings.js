/**
 * 扩展配置与实际路径权限。凭据仅在宿主内解开，公开状态只返回已填写的字段名。
 * 文件权限、提交动作允许引用的附件范围都从同一组经验证的目录产生。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { encrypt, decrypt, isEncrypted } from '../secrets.js';
import { dataDirs, extensionBlocked } from '../spaces/tool-scope.js';
import { contains, realDir } from './install.js';
import { permissionArgs, record, rejectExtension, settingValue } from './manifest.js';

const ID = /^[a-zA-Z0-9_-]{1,80}$/;
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function ids(input, label) {
  if (!Array.isArray(input) || input.some(v => typeof v !== 'string' || !ID.test(v))) {
    rejectExtension('请检查' + label + '编号');
  }
  return [...new Set(input)].sort();
}

function requireKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) rejectExtension('扩展密钥不可用，未保存明文', 'E_STATE');
}

function credentials(item, key) {
  if (!item?.sealed) {
    if (item?.secretKeys?.length) rejectExtension('扩展凭据记录不完整', 'E_STATE');
    return {};
  }
  requireKey(key);
  try {
    if (!isEncrypted(item.sealed)) throw Error();
    const payload = JSON.parse(decrypt(item.sealed, key));
    if (payload.id !== item.id || payload.installId !== item.installId || !record(payload.values)) throw Error();
    if (JSON.stringify(Object.keys(payload.values).sort()) !== JSON.stringify(item.secretKeys)) throw Error();
    return payload.values;
  } catch {
    rejectExtension('扩展凭据解密失败，请恢复原密钥或重新配置', 'E_STATE');
  }
}

function checkedFolder(folder, roots) {
  const selected = realDir(folder);
  const { workspace, dataDir } = roots;
  // 个人的和每个空间的数据都算
  if (dataDirs(dataDir).some((place) => contains(selected, place) || (contains(place, selected) && !contains(workspace, selected)))) {
    rejectExtension('不能授权 Orbis 数据目录或其内部文件夹', 'E_PERMISSION');
  }
  return selected;
}

function completeValues(schema, current, changes, active, roots) {
  const settings = {}, secrets = {};
  for (const [name, spec] of Object.entries(schema)) {
    let value = current[name];
    if (Object.hasOwn(changes, name)) value = changes[name];
    if (value === null || value === '') value = undefined;
    if (value === undefined) value = spec.default;
    if (value === undefined || (typeof value === 'string' && !value.trim())) {
      if (active && spec.required) rejectExtension('请先填写「' + spec.title + '」');
      continue;
    }
    const valid = settingValue(spec, value);
    if (spec.secret) secrets[name] = valid;
    else settings[name] = spec.type === 'folder' ? checkedFolder(valid, roots) : valid;
  }
  return { settings, secrets };
}

function checkScope({ permissions }) {
  const reason = extensionBlocked(permissions);
  if (reason) rejectExtension(reason, 'E_PERMISSION');
}

function assignment(input) {
  const botIds = ids(input.botIds ?? [], 'Bot');
  const rooms = ids(input.rooms ?? [], '会话');
  const maxOpen = input.maxOpen ?? 3;
  if (!Number.isSafeInteger(maxOpen) || maxOpen < 1) rejectExtension('任务额度须为正整数');
  if (typeof input.enabled !== 'boolean') rejectExtension('启用状态无效');
  return { botIds, rooms, maxOpen, enabled: input.enabled };
}

export function publicEntry(item) {
  const { sealed, installId, previous, approvalEpoch, ...out } = item;
  return structuredClone(out);
}

/** 安装记录读不出来时的占位。用户看得到它，但只能重新安装或卸载。 */
export function damagedEntry(id, error) {
  return {
    id, version: '', manifest: { id, name: id, permissions: [], tools: {}, actions: {}, settings: {} },
    enabled: false, botIds: [], rooms: [], settings: {}, secretKeys: [], damaged: true, error,
  };
}

function withEpoch(fields, item) {
  // 旧版记录没有代次，原始散列必须保持不变。
  return hash(item.approvalEpoch ? [...fields, item.approvalEpoch] : fields);
}

export function grantRevision(item) {
  return withEpoch([item.installId, item.manifest, item.settings, item.sealed, item.botIds, item.rooms, item.maxOpen], item);
}

/**
 * 批准只跟“发什么、以谁的身份发”绑定，即权限、动作定义、设置和密钥。
 * 加 Bot、调任务上限、装权限没变的更新都不算，已批准的排期照常执行。
 */
function approvalFields(item) {
  const { permissions, actions } = item.manifest;
  const fields = [item.installId, permissions, actions, item.settings, item.sealed];
  const writable = Object.entries(item.manifest.settings)
    .filter(([key, spec]) => spec.type === 'folder' && spec.write && item.settings[key])
    .map(([key]) => key).sort();
  if (writable.length) fields.push(writable);
  return fields;
}

/** 动作归哪次安装、批准还算不算数，只看安装记录就能判断，扩展没在运行时也一样。 */
export function approvalGrant(item) {
  return { approvalRevision: withEpoch(approvalFields(item), item), installScope: hash([item.installId]) };
}

/** 配置变化时保留未提交密钥。更新不能自动把原密钥降级成公开文本。 */
export function nextEntry(previous, manifest, patch, roots) {
  checkScope(manifest);
  if (!record(patch) || (patch.settings !== undefined && !record(patch.settings))) rejectExtension('扩展配置格式无效');
  const changes = patch.settings ?? {};
  if (Object.keys(changes).some(k => !Object.hasOwn(manifest.settings, k))) rejectExtension('设置未在清单中声明');
  const grant = assignment({ enabled: false, ...previous, ...patch });
  const installId = previous?.installId ?? crypto.randomUUID();
  const current = credentials(previous, previous?.sealed ? roots.secretsKey : null);
  const keep = Object.fromEntries(Object.entries({ ...previous?.settings, ...current })
    .filter(([key]) => manifest.settings[key] && manifest.settings[key].type === previous.manifest.settings[key]?.type
      && Boolean(manifest.settings[key].secret) === Boolean(previous.manifest.settings[key]?.secret)));
  const { settings, secrets } = completeValues(manifest.settings, keep, changes, grant.enabled, roots);
  const secretKeys = Object.keys(secrets).sort();
  let sealed = '';
  if (secretKeys.length) {
    requireKey(roots.secretsKey);
    sealed = JSON.stringify(secrets) === JSON.stringify(current)
      ? previous.sealed : encrypt(JSON.stringify({ id: manifest.id, installId, values: secrets }), roots.secretsKey);
  }
  const item = {
    id: manifest.id, version: manifest.version, manifest, installId, ...grant, settings, secretKeys,
    sealed, revision: crypto.randomUUID(),
  };
  if (previous?.source) item.source = previous.source;
  // 停用时没有调度器。每次更换批准条件都留下新代次，换回原值也不能让旧批准复活。
  if (previous) {
    const changed = hash(approvalFields(previous)) !== hash(approvalFields(item));
    if (changed || previous.approvalEpoch) item.approvalEpoch = changed ? item.revision : previous.approvalEpoch;
  }
  item.grantRevision = grantRevision(item);
  return item;
}

/** 落盘快照必须能通过相同校验，禁止被改动的设置将密钥显示给调用端。 */
export function validateRecord(item, manifest) {
  if (!record(item) || item.id !== manifest.id || item.version !== manifest.version
      || typeof item.installId !== 'string' || !item.installId || typeof item.revision !== 'string'
      || (item.approvalEpoch !== undefined && (typeof item.approvalEpoch !== 'string' || !ID.test(item.approvalEpoch)))
      || typeof item.sealed !== 'string' || !record(item.settings) || !Array.isArray(item.secretKeys)
      || item.secretKeys.some(k => !manifest.settings[k]?.secret)
      || Object.keys(item.settings).some(k => !manifest.settings[k] || manifest.settings[k].secret)
      || item.grantRevision !== grantRevision({ ...item, manifest })) {
    rejectExtension('扩展配置损坏或清单已改变', 'E_STATE');
  }
  return {
    id: manifest.id, manifest, version: manifest.version, ...assignment(item), settings: item.settings,
    secretKeys: item.secretKeys, sealed: item.sealed, installId: item.installId,
    revision: item.revision, grantRevision: item.grantRevision,
    ...(record(item.source) && ['folder', 'zip'].includes(item.source.kind)
      && typeof item.source.path === 'string' && path.isAbsolute(item.source.path) && !item.source.path.includes('\0')
      ? { source: { path: item.source.path, kind: item.source.kind } } : {}),
    ...(item.approvalEpoch ? { approvalEpoch: item.approvalEpoch } : {}),
  };
}

export function runtimeEntry(item, roots, packageDir) {
  const { id, manifest } = item;
  checkScope(manifest);
  const { workspace, dataDir } = roots;
  const { settings, secrets } = completeValues(manifest.settings, {
    ...item.settings, ...credentials(item, item.sealed ? roots.secretsKey : null),
  }, {}, item.enabled, roots);
  const storage = realDir(path.join(dataDir, 'extension-data', id), true);
  const exchangeDir = realDir(path.join(workspace, '_extensions', id), true);
  // 审批副本按安装分目录。换版本后仍读得到已批准的附件，重装后的同名扩展读不到。
  const grant = approvalGrant(item);
  const snapshotDir = realDir(path.join(dataDir, 'extension-actions', id, 'snapshots', grant.installScope), true);
  const ignore = path.join(exchangeDir, '.gitignore');
  if (!fs.lstatSync(ignore, { throwIfNoEntry: false })) fs.writeFileSync(ignore, '*\r\n', { flag: 'wx' });
  const reads = new Set([packageDir, storage, exchangeDir]), writes = new Set([storage, exchangeDir]);
  if (manifest.permissions.includes('workspace')) reads.add(workspace);
  for (const [name, spec] of Object.entries(manifest.settings)) {
    if (spec.type !== 'folder' || !settings[name]) continue;
    reads.add(settings[name]);
    if (spec.write) writes.add(settings[name]);
  }
  const unrestricted = manifest.permissions.includes('files');
  const runtime = {
    ...publicEntry(item), ...grant,
    packageDir, workspace, dataDir: storage, exchangeDir, snapshotDir,
    settings: { ...settings, ...secrets },
    readRoots: unrestricted ? ['*'] : [...reads], writeRoots: unrestricted ? ['*'] : [...writes],
  };
  return { ...runtime, permissionArgs: permissionArgs(runtime) };
}
