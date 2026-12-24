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
import { renameWithRetry } from '../util.js';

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

const isRow = (row) => SPACE_ID.test(row?.id) && typeof row.name === 'string'
  && typeof row.workspace === 'string' && typeof row.defaultModel === 'string';

function parse(text) {
  let data;
  try { data = JSON.parse(text); } catch { return { problem: 'damaged' }; }
  if (Number(data?.version) > VERSION) return { problem: 'newer' };
  if (data?.version !== VERSION || !Array.isArray(data.spaces) || !data.spaces.every(isRow)) return { problem: 'damaged' };
  return { rows: data.spaces };
}

/** 刷到磁盘再换名：断电最容易弄坏刚写的文件。 */
function writeDurably(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  renameWithRetry(tmp, file);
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
  const file = path.join(home, 'registry.json');
  const backup = path.join(home, 'registry.backup.json');
  let rows = [];
  let problem = null;

  function read(from) {
    try {
      return parse(fs.readFileSync(from, 'utf8'));
    } catch (err) {
      return { problem: err.code === 'ENOENT' ? 'missing' : 'locked' };
    }
  }

  /** 目录里有没有空间留下的东西。都没有才算「没建过」。 */
  function used() {
    try {
      return fs.readdirSync(home).some((name) => SPACE_ID.test(name) || name === path.basename(backup));
    } catch (err) {
      return err.code !== 'ENOENT';
    }
  }

  function load() {
    const found = read(file);
    problem = found.problem === 'missing' && !used() ? null : found.problem ?? null;
    rows = found.rows ?? [];
  }

  function save(next) {
    if (problem) reject(409, 'SPACE_REGISTRY', PROBLEMS[problem]);
    fs.mkdirSync(home, { recursive: true });
    const text = JSON.stringify({ version: VERSION, spaces: next }, null, 2);
    writeDurably(file, text);
    rows = next;
    writeDurably(backup, text);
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

  function checkWorkspace(chosen) {
    const dir = String(chosen ?? '').trim();
    if (!dir) return '';
    if (!path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      reject(400, 'SPACE_WORKSPACE', '找不到这个工作目录：' + dir);
    }
    if (overlaps(dir, dataDir)) reject(400, 'SPACE_WORKSPACE', '工作目录不能放在 Orbis 的数据目录里，也不能包含它。');
    if (overlaps(dir, workspace)) reject(400, 'SPACE_WORKSPACE', '工作目录不能和个人空间的相同或互相包含。');
    const taken = rows.find((row) => overlaps(dir, workspaceOf(row)));
    if (taken) reject(400, 'SPACE_WORKSPACE', `工作目录不能和「${taken.name}」的相同或互相包含。`);
    return dir;
  }

  function checkName(input) {
    const name = String(input ?? '').replace(/\s+/g, ' ').trim();
    if (!name || name.length > 30) reject(400, 'SPACE_NAME', '名称要写 1 到 30 个字。');
    return name;
  }

  load();
  return {
    paths, workspaceOf,
    get problem() { return problem && { code: problem, text: PROBLEMS[problem], canRestore: Boolean(read(backup).rows) }; },
    list: () => rows,
    get: (id) => rows.find((row) => row.id === id) ?? null,

    /** 同一个操作号、同样的内容返回原来那个，点两次或断线重发只建一个。 */
    create({ opId, name, defaultModel, workspace: chosen, commands }) {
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
        id: 's' + crypto.randomBytes(5).toString('hex'), name: checkName(name), workspace: checkWorkspace(chosen),
        defaultModel, commands: commands === true, enabled: true, initialized: false,
        createdAt: Date.now(), op: { id: opId, digest },
      };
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
      const { rows: kept } = read(backup);
      if (!kept) reject(409, 'SPACE_REGISTRY', PROBLEMS[problem] + '也没有可用的备份。');
      if (fs.existsSync(file)) renameWithRetry(file, path.join(home, `registry.bad-${Date.now()}.json`));
      writeDurably(file, fs.readFileSync(backup, 'utf8'));
      load();
    },
  };
}
