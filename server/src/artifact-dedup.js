/**
 * 群产物去重与「改了就要覆盖」的纯逻辑：零 IO、零 clock、不引 store/config。
 *
 * ## 为什么要有这一层
 *
 * 真机事故：一个房间里堆了 22 份一模一样的 `verify-foreign-instance-2.0.2.md`。
 * 根因是每轮收尾都无条件 `saveFromPath` —— 只要这一轮动过这个文件，
 * 就再存一份新的附件、再挂一条消息。文件没变也照挂。
 *
 * 于是资料库里全是重复副本，用户勾掉一条，下一轮又冒出来。
 *
 * 这里把判定收成三个纯函数：
 *   · `artifactLogicalKey`：两个附件是不是「同一个东西」（同一个逻辑文件）；
 *   · `buildRoomArtifactIndex`：这个房间里每种逻辑文件最新的一条是哪个；
 *   · `decideArtifactAction`：这一次该「新附带 / 跳过重复 / 覆盖旧版」。
 *
 * `supersede` 解决的是另一半问题：改了就**覆盖**，而不是并排再来一份。
 */

/** 路径规范化：去前导 `./`、统一正斜杠、小写。 */
function normalizeRelPath(relPath) {
  return String(relPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .toLowerCase();
}

/**
 * 逻辑键：同一个键 = 用户眼里「同一个文件」。
 *
 * 优先用工作目录里的相对路径（能区分 `a/报告.md` 与 `b/报告.md`），
 * 没有路径的老附件退回按文件名。都取小写，避免大小写抖动重复。
 *
 * @param {{relPath?:string|null, name?:string|null}} p
 * @returns {string}
 */
export function artifactLogicalKey({ relPath = null, name = null } = {}) {
  const rel = normalizeRelPath(relPath);
  if (rel) return rel;
  return String(name ?? '').trim().toLowerCase();
}

/**
 * 扫一个房间的消息，得到「每种逻辑文件最新的那条附件」。
 *
 * 从**最新往旧**扫，先见到的那条就是最新版（同一键后面的旧版直接忽略）。
 *
 * @param {Array<object>} messages
 * @returns {Map<string, {id:string, name:string, relPath:string|null, sha256:string|null, size:number|null}>}
 */
export function buildRoomArtifactIndex(messages = []) {
  const index = new Map();
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const attachments = list[i]?.attachments;
    if (!Array.isArray(attachments)) continue;
    for (const att of attachments) {
      if (!att || typeof att !== 'object') continue;
      const key = artifactLogicalKey({ relPath: att.relPath, name: att.name });
      if (!key || index.has(key)) continue;
      index.set(key, {
        id: String(att.id ?? ''),
        name: String(att.name ?? ''),
        relPath: att.relPath ?? null,
        sha256: att.sha256 ?? null,
        size: Number.isFinite(Number(att.size)) ? Number(att.size) : null,
      });
    }
  }
  return index;
}

/**
 * 这一次该怎么处理一个待附带的产物？
 *
 * 三种结果：
 *   · `attach`            —— 这个逻辑文件还没出现过，正常附带；
 *   · `skip_duplicate`    —— 内容与已有的完全一致，**不要再存一份**；
 *   · `supersede`         —— 内容确实变了 → 覆盖旧版（带上 previousId）。
 *
 * 老数据兼容：早期附件没有 `sha256`。这时只要大小相同、且不是明确的
 * `modified`，就当作没变（宁可少挂一份，也不要再堆 22 份）。
 *
 * @param {Map<string, object>} index
 * @param {{relPath?:string|null, name?:string|null, size?:number|null, sha256?:string|null, kind?:string}} candidate
 * @returns {{action:'attach'|'skip_duplicate'|'supersede', key:string, existingId?:string, previousId?:string|null}}
 */
export function decideArtifactAction(index, candidate = {}) {
  const key = artifactLogicalKey({ relPath: candidate.relPath, name: candidate.name });
  let prev = index instanceof Map ? index.get(key) : null;
  if (!prev && candidate.relPath && candidate.name) {
    // ★ 老附件没有 relPath（早期只存了文件名），新产物带子目录路径：
    //   按路径找不到就会误判成「没见过」，于是同一份文件在资料库里裂成两条。
    //   这里回查一次「纯文件名」键，只有命中的那条**确实没有路径**时才认，
    //   所以 a/报告.md 与 b/报告.md 依然互不干扰。
    const legacy = index instanceof Map
      ? index.get(artifactLogicalKey({ name: candidate.name }))
      : null;
    if (legacy && !legacy.relPath) prev = legacy;
  }
  if (!prev) return { action: 'attach', key };

  const nextSha = candidate.sha256 ? String(candidate.sha256) : null;
  const prevSha = prev.sha256 ? String(prev.sha256) : null;

  // 两边都有指纹：逐字节相同 = 完全没改
  if (nextSha && prevSha) {
    if (nextSha === prevSha) {
      return { action: 'skip_duplicate', key, existingId: prev.id };
    }
    return { action: 'supersede', key, previousId: prev.id ?? null };
  }

  // 老记录没有指纹：同大小且不是明确的修改 → 认为是同一份
  const nextSize = Number.isFinite(Number(candidate.size)) ? Number(candidate.size) : null;
  const prevSize = Number.isFinite(Number(prev.size)) ? Number(prev.size) : null;
  const sameSize = nextSize != null && prevSize != null && nextSize === prevSize;
  if (!prevSha && sameSize && candidate.kind !== 'modified') {
    return { action: 'skip_duplicate', key, existingId: prev.id };
  }

  return { action: 'supersede', key, previousId: prev.id ?? null };
}
