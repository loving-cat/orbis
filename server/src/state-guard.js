/**
 * state.json 的读写关口：只有数据目录真的是空的，才允许新建一份空白数据。
 *
 * ## 为什么需要
 *
 * 以前「读不出来」和「第一次启动」走同一条路：拿空白状态接着跑，下一次保存就把
 * 原文件盖掉，Bot、会话、已配对的手机全没了。文件损坏、丢失、被别的程序占用、
 * 被更新的版本写过，都会这样。现在这几种情况一律抛错，原文件一个字节都不动：
 *
 *   · 服务端停在恢复模式，说明原因，等用户处理（见 state-recovery.js）；
 *   · 嵌入 SDK 时，宿主收到 `E_DATA_UNUSABLE`。
 *
 * 检查放在读取这一步，不能只放在启动入口：谁先创建 Store，谁就会盖掉数据。
 *
 * 目录里的 `state-backup/`：`state.v2.json` 是最近一份正常的备份；恢复时换下来的
 * 原文件也留在这里，不删除。
 */
import fs from 'node:fs';
import path from 'node:path';

import { log, renameWithRetry, sleepSync, writeJsonAtomic } from './util.js';

/** state.json 的格式版本。改了它，旧版本就打不开用户的数据。 */
export const STATE_VERSION = 2;

const STATE_FILE = 'state.json';
const KEEP_DIR = 'state-backup';
/** 文件名带版本号：更新的版本只写它自己那份，退回来时这份还在。 */
const BACKUP_FILE = `state.v${STATE_VERSION}.json`;
const BACKUP_EVERY_MS = 60 * 60 * 1000;
/** 这些目录里有文件，就说明数据目录用过。密钥、证书、空目录第一次启动就会有，不算。 */
const USED_DIRS = ['rooms', 'sessions', 'taskruns', KEEP_DIR];
/** 短暂占用（杀毒、同步盘）会报的错误。 */
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);

const PROBLEM_TEXT = Object.freeze({
  damaged: '数据文件 state.json 坏了，读不出内容。',
  missing: '数据目录里有以前的记录，但 state.json 不见了。',
  newer: '数据文件 state.json 是更新版本的 Orbis 写的，这个版本打不开。',
  locked: '数据文件 state.json 现在读不了，可能被别的程序占用，或者没有权限。',
});

/** 给人看的原因。 */
export const problemText = (kind) => PROBLEM_TEXT[kind] ?? PROBLEM_TEXT.damaged;

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** 占用通常很快消失：翻倍着等，最多等 `waitMs`。 */
function readPatiently(file, waitMs) {
  for (let wait = 100; ; wait *= 2) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (!BUSY.has(err?.code) || wait > waitMs) throw err;
      sleepSync(wait);
    }
  }
}

/** 目录里有没有文件。看不了的目录按有算：宁可停下来问，也不能当成空的。 */
function hasFile(dir) {
  try {
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).some((entry) => entry.isFile());
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

// 旧版允许没有这些表。存在却读成了错误的类型时，不能让 Store 以空表覆盖原数据。
const LIST_FIELDS = ['tasks', 'automations', 'approvals', 'approvalGrants', 'botOverrides', 'grants'];
const recordTable = value => isRecord(value) && Object.values(value).every(isRecord);

function validTables(state) {
  if (!recordTable(state.bots) || !recordTable(state.rooms)) return false;
  if (['devices', 'archives'].some(key => Object.hasOwn(state, key) && !recordTable(state[key]))) return false;
  if (Object.hasOwn(state, 'sessions') && (!isRecord(state.sessions)
      || !Object.values(state.sessions).every(file => typeof file === 'string'))) return false;
  if (Object.hasOwn(state, 'memorySummaries') && !isRecord(state.memorySummaries)) return false;
  return LIST_FIELDS.every(key => !Object.hasOwn(state, key) || Array.isArray(state[key]));
}

/** Windows 的编辑器和脚本常在开头加 BOM，内容其实是好的。 */
function parseState(text) {
  let state;
  try { state = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return { kind: 'damaged' }; }
  if (Number(state?.version) > STATE_VERSION) return { kind: 'newer' };
  return state?.version === STATE_VERSION && validTables(state)
    ? { kind: 'ok', state } : { kind: 'damaged' };
}

/**
 * 看一眼数据目录能不能用，不写任何文件。
 *
 * @param {string} dataDir
 * @param {{waitMs?:number}} [opts] 文件被占用时最多等多久
 * @returns {{kind:'ok', state:object}|{kind:'empty'|'damaged'|'missing'|'newer'|'locked'}}
 */
export function checkState(dataDir, { waitMs = 800 } = {}) {
  try {
    return parseState(readPatiently(path.join(dataDir, STATE_FILE), waitMs));
  } catch (err) {
    if (err?.code !== 'ENOENT') return { kind: 'locked' };
    return { kind: USED_DIRS.some((name) => hasFile(path.join(dataDir, name))) ? 'missing' : 'empty' };
  }
}

/** 数据目录现在的问题；能用、或者真的是空的，返回 null。 */
export function stateProblem(dataDir, opts) {
  const { kind } = checkState(dataDir, opts);
  return kind === 'ok' || kind === 'empty' ? null : kind;
}

/** 读出状态。真的是空目录返回 null，由调用方新建；用不了就抛错，不写任何文件。 */
export function loadState(dataDir) {
  const found = checkState(dataDir);
  if (found.kind === 'ok') return found.state;
  if (found.kind === 'empty') return null;
  throw Object.assign(new Error(problemText(found.kind) + '为了不盖掉原来的数据，没有继续启动。'), {
    code: 'STATE_UNUSABLE', details: { problem: found.kind },
  });
}

/** 上次留备份的时间。服务端启动成功后才开始留，嵌入 SDK 时不往宿主的目录里多写文件。 */
const backedUp = new Map();

export function saveState(dataDir, state) {
  writeJsonAtomic(path.join(dataDir, STATE_FILE), state);
  // 服务端常常连开几周，只在启动时留一份会太旧
  if (performance.now() - (backedUp.get(dataDir) ?? Infinity) > BACKUP_EVERY_MS) backupState(dataDir);
}

/** 把现在这份正常的 state.json 留作备份。留不成只记日志，不影响使用。 */
export function backupState(dataDir) {
  backedUp.set(dataDir, performance.now());
  try {
    copyDurably(path.join(dataDir, STATE_FILE), path.join(dataDir, KEEP_DIR, BACKUP_FILE));
  } catch (err) {
    log('⚠️  state.json 的备份没有写成（不影响使用）：', err?.message || err);
  }
}

/** 刷到磁盘以后再换名：断电最容易弄坏刚写的文件，不能连备份一起坏。 */
function copyDurably(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.tmp-${process.pid}`;
  fs.copyFileSync(from, tmp);
  try {
    // 核对即将替换的那一份，避免检查后源文件被改写，连最后一份正常备份也被覆盖。
    const { kind } = parseState(fs.readFileSync(tmp, 'utf8'));
    if (kind !== 'ok') throw new Error(problemText(kind));
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    renameWithRetry(tmp, to);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

/** 备份是什么时候的（毫秒）；没有、或者备份自己也用不了，返回 null。 */
export function backupTime(dataDir) {
  try {
    const file = path.join(dataDir, KEEP_DIR, BACKUP_FILE);
    return parseState(fs.readFileSync(file, 'utf8')).kind === 'ok' ? Math.round(fs.statSync(file).mtimeMs) : null;
  } catch {
    return null;
  }
}

/**
 * 用上次正常的备份恢复。原来的文件挪进 `state-backup/`，不删除。
 *
 * @returns {{ok:true, already?:boolean, backupAt?:number, kept?:string|null}|{ok:false, text:string}}
 */
export function restoreState(dataDir, { at = Date.now() } = {}) {
  if (checkState(dataDir).kind === 'ok') return { ok: true, already: true };
  const backupAt = backupTime(dataDir);
  if (backupAt == null) return { ok: false, text: '没有可用的备份。' };
  const file = path.join(dataDir, STATE_FILE);
  let kept = path.join(dataDir, KEEP_DIR, `replaced-${at}.json`);
  try {
    if (fs.existsSync(file)) renameWithRetry(file, kept);
    else kept = null;
    copyDurably(path.join(dataDir, KEEP_DIR, BACKUP_FILE), file);
  } catch (err) {
    return { ok: false, text: '恢复没有完成：' + (err?.message || err) };
  }
  return { ok: true, backupAt, kept };
}
