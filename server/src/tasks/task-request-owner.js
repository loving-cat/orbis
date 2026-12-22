/**
 * 任务文件损坏后的请求归属。仅在扫描发现任务文件却读不出来时用于排除无关请求。
 * 任务文件仍是唯一接单事实，孤立的归属副本不算接单，2.1.5 也不会扫描子目录。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../util.js';

const VALID_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const ownerFile = (dir, id) => path.join(dir, '.request-owners', 'id-' + id + '.json');
const digest = (id, requesterId, requestId) =>
  crypto.createHash('sha256').update(JSON.stringify([id, requesterId, requestId])).digest('hex');

export function readRequestOwner(dir, id) {
  if (typeof id !== 'string' || !VALID_ID.test(id)) return null;
  try {
    const { requesterId, requestId, checksum } = JSON.parse(fs.readFileSync(ownerFile(dir, id), 'utf8'));
    if (typeof requesterId !== 'string' || !VALID_ID.test(requesterId)
        || typeof requestId !== 'string' || !VALID_ID.test(requestId)) return null;
    if (digest(id, requesterId, requestId) !== checksum) return null;
    return { requesterId, requestId };
  } catch { return null; }
}

/** 同一存储实例的正常读取只检查一次。只读目录中补写失败不妨碍有效任务继续读取。 */
export class RequestOwners {
  #known = new Map();

  remember(store, run, creating = false) {
    if (store.memory) return;
    const { id, request: { requesterId, requestId } } = run;
    const known = this.#known.get(id);
    if (!creating && known?.requesterId === requesterId && known.requestId === requestId) return;
    const owner = { requesterId, requestId };
    const previous = creating ? null : readRequestOwner(store.dir, id);
    if (previous?.requesterId !== requesterId || previous?.requestId !== requestId) {
      try {
        writeJsonAtomic(ownerFile(store.dir, id), { ...owner, checksum: digest(id, requesterId, requestId) });
      } catch (err) {
        // 新任务必须先落归属再落任务。失败时还没有接单，调用方可以安全重试。
        if (creating) throw err;
      }
    }
    this.#known.set(id, owner);
  }

  mayHold(store, issue, requesterId, requestId) {
    if (!issue.id) return true;
    const owner = this.#known.get(issue.id) ?? readRequestOwner(store.dir, issue.id);
    if (owner) return owner.requesterId === requesterId && owner.requestId === requestId;

    // 升级前已经坏掉的旧记录没有归属副本。只能为残片中的完整请求号保留冲突，
    // 不能把一个无法识别的文件当成所有请求的旧单。扫描仍保留问题、暂停对应任务树。
    let text;
    try { text = fs.readFileSync(path.join(store.dir, issue.id + '.json'), 'utf8'); }
    catch { return false; }
    for (const match of text.matchAll(/"requestId"\s*:\s*"([a-zA-Z0-9_-]{1,80})"/g)) {
      if (match[1] === requestId) return true;
    }
    return false;
  }
}
