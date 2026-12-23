/**
 * 跑完之后把**产物**直接发到群里。
 *
 * 图片由 image-watch.js 自动带上；导出的表格 / PDF / 报表也在这里直接发出来，
 * 不需要再去工作目录里翻找。
 *
 * 三条约束，都是防"把消息撑爆"：
 *   · 只认**交付物**的扩展名（表格、文档、PDF、压缩包…），源码不算；
 *   · 只认这一轮**新增或改过**的文件（快照差异），不把整个工作目录端上来；
 *   · 单文件 ≤10MB、最多 5 个、合计 ≤25MB，超了就跳过并在日志里说一声。
 *
 * 图片不在这里处理（image-watch.js 已经会把新图带上），避免重复附件。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { diffSnapshots, snapshotWorkspace } from './change-watch.js';

import { normalizeAttachmentPath as normalizePath } from './attachments.js';
import { buildRoomArtifactIndex, decideArtifactAction } from './artifact-dedup.js';

/** 算"交付物"的扩展名。源码（.py/.js/.ts/.dart…）不算 —— 那是 changed_files 的事。 */
export const ARTIFACT_EXT = /\.(pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|rtf|html?|json|zip|tar|gz|7z|rar)$/i;

/** 这些目录里的东西不是产出（用户投进来的输入、临时目录） */
const SKIP_PREFIX = ['_inbox/', '.scratch/', 'tmp/', 'temp/'];

export const ARTIFACT_LIMITS = {
  maxFiles: 5,
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 25 * 1024 * 1024,
};

/**
 * 找出这一轮产出的交付物。
 *
 * @param {string} root 工作目录
 * @param {Map<string,{size:number,mtime:number}>} before 跑之前的快照
 * @param {object} [opts]
 * @returns {Array<{file:string, rel:string, size:number}>} 新的在前
 */
export function collectArtifacts(root, before, opts = {}) {
  const { maxFiles, maxFileBytes, maxTotalBytes } = { ...ARTIFACT_LIMITS, ...opts };
  if (!before) return [];

  let diff;
  try {
    diff = diffSnapshots(before, opts.after ?? snapshotWorkspace(root), { whose: opts.whose });
  } catch {
    return [];
  }

  const exclude = opts.excludePaths ?? null;
  /**
   * ★ 分清「新增」和「修改」：
   *   · added    = 这一轮新写出来的文件；
   *   · modified = 已经存在、这一轮被改过的文件。
   *   去重判定要用它（老数据没有指纹时，"同大小 + 非修改" 才算同一份）。
   */
  const tagKind = (list, kind) => list.map((f) => ({ ...f, kind }));
  const candidates = [...tagKind(diff.added, 'added'), ...tagKind(diff.modified, 'modified')]
    .filter((f) => ARTIFACT_EXT.test(f.path) && !f.path.toLowerCase().split('/').includes('_extensions'))
    .filter((f) => !SKIP_PREFIX.some((prefix) => f.path.startsWith(prefix)))
    .filter((f) => f.size > 0 && f.size <= maxFileBytes)
    // 这一轮已经用 send_image 手动发过的文件不再自动带一遍（Mac 实机 UX-2）
    .filter((f) => !exclude || !exclude.has(normalizePath(path.join(root, ...f.path.split('/')))));

  // 新的在前：同一轮里最后写出来的通常才是最终版
  const withTime = [];
  for (const f of candidates) {
    const abs = path.join(root, ...f.path.split('/'));
    try {
      const { mtimeMs: mtime, ctimeMs: ctime } = fs.statSync(abs);
      const unsure = opts.whose?.(f.path, { mtime, ctime }) === 'unsure';
      withTime.push({ file: abs, rel: f.path, size: f.size, mtime, unsure });
    } catch {
      // 刚被删了 / 没权限：跳过
    }
  }
  // ★ 说不清是谁写的排最后：名额不够时不能挤掉确定是自己的
  withTime.sort((a, b) => a.unsure - b.unsure || b.mtime - a.mtime);

  const out = [];
  let total = 0;
  for (const item of withTime) {
    if (out.length >= maxFiles) break;
    if (total + item.size > maxTotalBytes) continue;
    total += item.size;
    out.push({ file: item.file, rel: item.rel, size: item.size, kind: item.kind });
  }
  return out;
}

/** 读文件算 sha256；读不了返回 null（由调用方按"没有指纹"处理）。 */
function sha256Of(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * 收集这一轮产物并**去重 / 覆盖**，返回真正要挂到消息上的附件。
 *
 * 与 `collectArtifacts` 的区别：它只看「这一轮动了哪些文件」，
 * 不看「这个房间里已经挂过什么」。于是同一个文件每轮都再存一份 ——
 * 真机上一个房间堆了 22 份一模一样的报告。
 *
 * 这里对着房间已有附件（`roomMessages`）逐个判定：
 *   · skip_duplicate → 跳过（不保存、不附带）；
 *   · attach / supersede → 保存，并把新结果写回索引（本轮内也不重复）。
 *
 * 纯 IO 搬运都在这一层，判定逻辑全在 artifact-dedup.js（纯函数，可单测）。
 *
 * @param {object} p
 * @param {string} p.root 工作目录
 * @param {Map} p.before 跑之前的工作目录快照
 * @param {Set<string>|null} [p.excludePaths] 这一轮手动发过的文件
 * @param {(path:string, info:object)=>string} [p.whose] 谁写的（见 runner/write-log.js）
 * @param {Array<object>} [p.roomMessages] 房间消息（用来建已有附件索引）
 * @param {(file:string, opts:object)=>object} p.save 保存函数（通常是 saveFromPath）
 * @param {(err:Error, rel?:string)=>void} [p.onError]
 * @returns {Array<object>} 实际保存下来的附件元信息
 */
export function collectDedupedArtifacts({
  root,
  before,
  after = null,
  excludePaths = null,
  whose = null,
  roomMessages = [],
  save,
  onError = null,
} = {}) {
  if (typeof save !== 'function') return [];
  const items = collectArtifacts(root, before, { excludePaths, whose, after });
  if (!items.length) return [];

  const index = buildRoomArtifactIndex(roomMessages);
  const saved = [];
  for (const item of items) {
    try {
      const sha256 = sha256Of(item.file);
      const decision = decideArtifactAction(index, {
        relPath: item.rel,
        name: path.basename(item.file),
        size: item.size,
        sha256,
        kind: item.kind,
      });
      if (decision.action === 'skip_duplicate') continue;
      const meta = save(item.file, {
        relPath: item.rel,
        supersedes: decision.previousId ?? null,
      });
      if (!meta) continue;
      saved.push(meta);
      // 本轮内又改了一次同一个文件时，按"最新这一份"继续判
      index.set(decision.key, {
        id: String(meta.id ?? ''),
        name: String(meta.name ?? ''),
        relPath: item.rel ?? null,
        sha256: meta.sha256 ?? sha256,
        size: Number.isFinite(Number(meta.size)) ? Number(meta.size) : item.size,
      });
    } catch (err) {
      onError?.(err, item.rel);
    }
  }
  return saved;
}
