/**
 * 「这一轮已经手动发过的附件」：主动发图与去重表（Mac 实机 UX-2）。
 *
 * 背景：bot 用 `send_image` 发了一张图之后，回合收尾的自动附图 / 产物发现
 * 又会把同一个文件带上一次 —— 聊天里出现两份一模一样的图。
 *
 * 做法：`send_image` 成功落盘后把规范化路径记到当前 session entry 上，
 * 收尾扫描（`collectNewImages` / `collectArtifacts`）按这份集合跳过。
 * 集合只活在这一轮：`turn-executor` 的 finally 会清掉。
 *
 * 单独成模块的原因：`pi-runner.js` 是外观层，行数有预算（见 check-style）。
 */
import { metaFor, normalizeAttachmentPath } from '../attachments.js';
import { recordDelivery, runIdentity } from '../delegated-delivery.js';
import { turnAttachmentSaver } from './claimed-artifacts.js';

/**
 * @param {object} entry 当前 session entry（可能没有）
 * @param {string} filePath 用户/模型给的原始路径
 * @param {object} meta 落盘后的附件元信息
 * @param {(p:string)=>string} normalize 路径规范化函数（attachments.normalizeAttachmentPath）
 */
export function recordSentAttachment(entry, filePath, meta, normalize) {
  if (!entry) return;
  try {
    if (!(entry.sentFiles instanceof Set)) entry.sentFiles = new Set();
    const key = typeof normalize === 'function' ? normalize(filePath) : String(filePath ?? '');
    if (key) entry.sentFiles.add(key);
    if (!Array.isArray(entry.sentMetas)) entry.sentMetas = [];
    entry.sentMetas.push(meta);
  } catch {
    // 去重失败不该让发图失败 —— 最坏结果是多带一份图
  }
}

/**
 * 同步派活拿回来的附件记到派活人这一轮，收尾时和自动产物去重合并后挂上它的气泡。
 * 不能记进 `sentMetas`：那边是"已经发过，别再挂"，语义相反。
 */
export function borrowAttachments(entry, attachments) {
  if (!entry || !attachments?.length) return;
  if (!Array.isArray(entry.borrowedAttachments)) entry.borrowedAttachments = [];
  entry.borrowedAttachments.push(...attachments);
}

/** Bot 主动把一个文件发进聊天（`send_image`）：存成附件、记进去重表、落一条带附件的消息。 */
export function sendImage(runner, { roomId, botId, filePath, caption, laneKey, workDir }) {
  const bot = runner.store.getBot(botId);
  const entry = runner.sessions.get(laneKey ?? `${roomId}:${botId}`);
  const meta = turnAttachmentSaver(entry?.managedContext, workDir || runner.config.workspace, roomId, runner, { botId, mode: entry?.execMode })(filePath);
  entry?.writes?.noteSent?.(filePath);
  recordSentAttachment(entry, filePath, meta, normalizeAttachmentPath); // 本轮已发过：收尾自动附图要跳过
  const attachment = { id: meta.id, name: meta.name, mime: meta.mime, kind: meta.kind, size: meta.size, ...(meta.sha256 ? { sha256: meta.sha256 } : {}) };
  const msg = runner.store.appendMessage({
    roomId, authorType: 'bot', authorId: botId,
    authorName: bot?.name ?? botId,
    authorEmoji: bot?.emoji,
    text: caption ?? '',
    status: 'done',
    attachments: [attachment],
    // ★ 替别人干活时发的图是交付的一部分：不带上身份，成员私聊会挂一个点进去什么都没有的红点
    meta: { via: 'send_image', ...runIdentity(runner.store, roomId, entry) },
  });
  recordDelivery(entry?.delegation, msg);
  return { meta, msg };
}

/**
 * 把「借来的附件」（子 Bot 在主控本轮里产出的）并进本轮回复气泡。
 *
 * 为什么需要这一步：主控同步/异步派活时，子 Bot 的产物要么落在**共享工作区**
 * （收尾扫描本来就会带上），要么落在工作区外（`data/desktop-shots/` 截图、
 * MCP 直接返回的图）。后者收尾扫描看不见 —— 不在这里借过来，用户就看不到图。
 *
 * 去重不是可选项：子 Bot 把文件写在共享工作区时，收尾扫描产出的那份和借用来的
 * 那份是同一个文件（同 sha256 / 同附件 id），一起挂就是一条气泡两张一样的图
 * （Mac 实机 UX-2 的翻版）。所以 `sha256` 与 `id` **任一命中**就跳过。
 *
 * ★ 老消息里的附件**没有 sha256**（`send_image` 早期只写了 id/name/mime/size）：
 *   只按 sha 判重时，工作区里同一张图会被收尾扫描再挂一次。所以缺 sha 的条目
 *   先按 id 回查附件索引补齐（`lookupMeta` 注入是为了让测试与调用方能换数据源）。
 *
 * @param {Array<object>} produced 收尾扫描产出的附件（保留其原顺序）
 * @param {Array<object>} borrowed 子 Bot 交付的附件元信息
 * @param {{lookupMeta?: (id:string)=>object|null}} options 附件索引查询（默认走 attachments.metaFor）
 * @returns {Array<object>}
 */
export function mergeBorrowedAttachments(produced = [], borrowed = [], { lookupMeta = metaFor } = {}) {
  const list = Array.isArray(produced) ? [...produced] : [];
  const shas = new Set();
  const ids = new Set();
  // 缺 sha256 的条目按 id 回查索引补齐：只有 sha 才能认出「同一个文件被重新收了一次」
  const shaOf = (item) => {
    const own = String(item?.sha256 ?? '').trim();
    if (own) return own;
    const id = String(item?.id ?? '').trim();
    if (!id || typeof lookupMeta !== 'function') return '';
    try {
      return String(lookupMeta(id)?.sha256 ?? '').trim();
    } catch {
      return '';
    }
  };
  const remember = (item) => {
    const sha = shaOf(item);
    const id = String(item?.id ?? '').trim();
    if (sha) shas.add(sha);
    if (id) ids.add(id);
  };
  for (const item of list) remember(item);
  for (const item of Array.isArray(borrowed) ? borrowed : []) {
    if (!item || typeof item !== 'object') continue;
    const sha = shaOf(item);
    const id = String(item.id ?? '').trim();
    // 连 id 和 sha 都没有的“附件”挂上去也引用不了，直接丢
    if (!sha && !id) continue;
    if ((sha && shas.has(sha)) || (id && ids.has(id))) continue;
    list.push(item);
    remember(item);
  }
  return list;
}
