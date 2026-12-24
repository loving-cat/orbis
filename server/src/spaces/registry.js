/**
 * 空间登记表：有哪些空间、工作目录在哪、要不要启动。只有主服务写。
 *
 * 每次写两份。读不出来时整张表停用，等用户用备份恢复。不扫目录重建，也不用空表盖掉：
 * 那样停用的空间会自己跑起来，或者全部消失。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { insideRoot, realpathish } from '../repo-trust.js';
import { registryStorage } from './registry-storage.js';

const VERSION = 1;
export const SPACE_ID = /^s[0-9a-f]{10}$/;
const PROBLEMS = {
  damaged: '空间登记表坏了，读不出内容。',
  missing: '空间登记表不见了。',
  newer: '空间登记表是更新版本的 Orbis 写的，这个版本打不开。',
  locked: '空间登记表现在读不了，可能被别的程序占用，或者没有权限。',
};

/** 用户填错或状态不允许。`status` 是 HTTP 状态码。 */
export function reject(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

const OP_ID = /^[\w-]{8,64}$/;
const MODEL_SLUG = /^[^/]+\/.+$/;
const DIGEST = /^[a-f0-9]{64}$/;
const PROTECTION = ['allowLocalApproval', 'privacyMasking', 'privacyPersonal'];

function validRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return false;
  const ids = new Set(), ops = new Set();
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !SPACE_ID.test(row.id) || ids.has(row.id)
        || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 30
        || typeof row.workspace !== 'string' || (row.workspace && !path.isAbsolute(row.workspace)) || row.workspace.includes('\0')
        || typeof row.defaultModel !== 'string' || !MODEL_SLUG.test(row.defaultModel) || row.defaultModel.includes('\0')
        || typeof row.enabled !== 'boolean' || typeof row.initialized !== 'boolean' || typeof row.commands !== 'boolean'
        || !Number.isSafeInteger(row.createdAt) || row.createdAt <= 0
        || typeof row.op?.id !== 'string' || !OP_ID.test(row.op.id) || ops.has(row.op.id)
        || typeof row.op.digest !== 'string' || !DIGEST.test(row.op.digest)) return false;
    if (row.protection !== undefined && !PROTECTION.every(key => typeof row.protection?.[key] === 'boolean')) return false;
    ids.add(row.id);
    ops.add(row.op.id);
  }
  return true;
}

function parse(text) {
  let data;
  try { data = JSON.parse(text); } catch { return { problem: 'damaged' }; }
  if (Number(data?.version) > VERSION) return { problem: 'newer' };
  if (data?.version !== VERSION || !validRows(data.spaces)
      || (data.generation !== undefined && (typeof data.generation !== 'string' || !/^[a-f0-9]{32}$/.test(data.generation)))) {
    return { problem: 'damaged' };
  }
  return { rows: data.spaces, generation: data.generation };
}

const folded = (dir) => {
  const real = realpathish(dir);
  return process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
};
/** 相同或互相包含。按真实路径比，链接和 Windows 短路径绕不过去。 */
function overlaps(a, b) {
  const [x, y] = [folded(a), folded(b)];
  return insideRoot(x, y) || insideRoot(y, x);
}

/** `hasModel(slug)`：这个模型在不在已启用的模型组里。 */
export function createSpaceRegistry({ dataDir, workspace, hasModel }) {
  const home = path.join(dataDir, 'spaces');
  const storage = registryStorage(home, parse);
  let rows = [];
  let problem = null;

  /** 目录里有没有空间留下的东西。都没有才算「没建过」。 */
  function used() {
    try {
      return fs.readdirSync(home).some((name) => SPACE_ID.test(name) || name === 'registry.backup.json' || name === 'registry.commit.json');
    } catch (err) {
      return err.code !== 'ENOENT';
    }
  }

  function load() {
    const found = storage.load();
    problem = found.problem === 'missing' && !used() ? null : found.problem ?? null;
    rows = found.rows ?? [];
  }

  function save(next) {
    if (problem) reject(409, 'SPACE_REGISTRY', PROBLEMS[problem]);
    if (!validRows(next)) reject(400, 'SPACE_REGISTRY', '空间登记项不完整。');
    const generation = crypto.randomBytes(16).toString('hex');
    try { storage.save(JSON.stringify({ version: VERSION, generation, spaces: next }, null, 2)); }
    catch { reject(503, 'SPACE_REGISTRY_WRITE', '空间登记没有保存，请检查磁盘后重试。'); }
    rows = next;
  }

  const paths = (id) => {
    const root = path.join(home, id);
    return {
      root, data: path.join(root, 'data'), workspace: path.join(root, 'workspace'),
      agent: path.join(root, 'pi'), log: path.join(root, 'server.log'),
    };
  };
  /** 登记里空着就是默认工作目录，这样数据目录整个搬走也能用。 */
  const workspaceOf = (row) => row.workspace || paths(row.id).workspace;

  // 校验登记路径当下实际指向的位置。默认目录允许尚未创建，但不能以链接借用其他目录。
  function checkWorkspace(candidate) {
    const dir = workspaceOf(candidate);
    const meta = fs.statSync(dir, { throwIfNoEntry: false });
    if (!path.isAbsolute(dir) || (meta && !meta.isDirectory()) || (candidate.workspace && !meta)) {
      reject(400, 'SPACE_WORKSPACE', '工作目录不存在或不再是目录：' + dir);
    }
    if (candidate.workspace) {
      if (overlaps(dir, dataDir)) reject(400, 'SPACE_WORKSPACE', '工作目录不能放在 Orbis 的数据目录里，也不能包含它。');
    } else {
      const expected = path.join(folded(dataDir), 'spaces', candidate.id, 'workspace');
      if (folded(dir) !== expected || (!meta && fs.lstatSync(dir, { throwIfNoEntry: false }))) {
        reject(400, 'SPACE_WORKSPACE', '默认工作目录已指向别处，请检查后重试。');
      }
    }
    if (overlaps(dir, workspace)) reject(400, 'SPACE_WORKSPACE', '工作目录不能和个人空间的相同或互相包含。');
    const taken = rows.find((row) => row.id !== candidate.id && overlaps(dir, workspaceOf(row)));
    if (taken) reject(400, 'SPACE_WORKSPACE', `工作目录不能和「${taken.name}」的相同或互相包含。`);
  }

  function checkName(input) {
    const name = String(input ?? '').replace(/\s+/g, ' ').trim();
    if (!name || name.length > 30) reject(400, 'SPACE_NAME', '名称要写 1 到 30 个字。');
    return name;
  }

  load();
  return {
    paths, workspaceOf, checkWorkspace,
    get problem() {
      if (!problem) return null;
      const copy = storage.backup();
      const warning = copy.legacy ? '旧版备份无法核对启用状态，恢复后所有空间将先停用。' : '';
      return { code: problem, text: PROBLEMS[problem] + warning, canRestore: Boolean(copy.rows) };
    },
    list: () => rows,
    get: (id) => rows.find((row) => row.id === id) ?? null,

    /** 同一个操作号、同样的内容返回原来那个，点两次或断线重发只建一个。 */
    create({ opId, name, defaultModel, workspace: chosen, commands }, settings) {
      if (typeof opId !== 'string' || !/^[\w-]{8,64}$/.test(opId)) reject(400, 'SPACE_OP', '缺少操作号。');
      const digest = crypto.createHash('sha256')
        .update(JSON.stringify([name, defaultModel, chosen ?? '', commands === true])).digest('hex');
      const made = rows.find((row) => row.op?.id === opId);
      if (made) {
        if (made.op.digest !== digest) reject(409, 'SPACE_OP', '这个操作号已经用来建了另一个空间。');
        return made;
      }
      if (!hasModel(defaultModel)) reject(400, 'SPACE_MODEL', '请选一个已启用的模型组里的模型。');
      const row = {
        id: 's' + crypto.randomBytes(5).toString('hex'), name: checkName(name), workspace: String(chosen ?? '').trim(),
        defaultModel, commands: commands === true, enabled: true, initialized: false,
        // 只取服务端已生效的偏好，客户端请求体不能替换首启值。
        ...(settings && { protection: Object.fromEntries(PROTECTION.map((key) => [key, settings[key]])) }),
        createdAt: Date.now(), op: { id: opId, digest },
      };
      checkWorkspace(row);
      save([...rows, row]);
      return row;
    },

    update(id, { name, ...patch }) {
      const change = name === undefined ? patch : { ...patch, name: checkName(name) };
      const next = { ...rows.find((row) => row.id === id), ...change };
      save(rows.map((row) => (row.id === id ? next : row)));
      return next;
    },

    /** 用备份恢复。坏的那份改名留着。 */
    restore() {
      if (!problem) return;
      const { text: kept, legacy, rows: prior } = storage.backup();
      if (!kept) reject(409, 'SPACE_REGISTRY', PROBLEMS[problem] + '也没有可用的备份。');
      const safe = legacy
        ? JSON.stringify({ version: VERSION, spaces: prior.map(row => ({ ...row, enabled: false })) }, null, 2)
        : kept;
      try { storage.restore(safe); }
      catch { reject(503, 'SPACE_REGISTRY_WRITE', '恢复没有完成，请检查磁盘后重试。'); }
      load();
      if (legacy && !problem) save(rows);
    },
  };
}
