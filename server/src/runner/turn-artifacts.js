/**
 * 一轮执行里跟文件打交道的部分：开跑前拍基线，收尾时算改了什么、收要带给用户的附件。
 *
 * 从 `turn-executor.js` 搬出（那边贴着行预算）。执行器只管什么时候拍、什么时候收，
 * 这里管收哪些、怎么去重。别人同时写的文件不算这一轮的，谁写的见 `write-log.js`。
 */
import path from 'node:path';
import fs from 'node:fs';
import { collectNewImages, snapshotImages } from '../image-watch.js';
import { collectDedupedArtifacts } from '../artifact-watch.js';
import { diffSnapshots, snapshotWorkspace, summarizeChanges } from '../change-watch.js';
import { readBrandEnv } from '../brand.js';
import { log } from '../util.js';
import { turnAttachmentSaver } from './claimed-artifacts.js';
import { mergeBorrowedAttachments } from './sent-attachments.js';
import { trackWorktreeWrites } from '../worktree-writes.js';
import { openWrites } from './write-log.js';

const list = (value) => (Array.isArray(value) ? value : []);
/** 快照是什么时候拍的。续段沿用上一段的快照，"谁写的"也要从那时候看起 */
const takenAt = new WeakMap();
const tracked = new WeakMap();
function snapshot(root) {
  const at = Date.now();
  const snap = snapshotWorkspace(root);
  takenAt.set(snap, at);
  return snap;
}

/**
 * @param {object} p
 * @param {object} p.runner
 * @param {object} p.entry 当前会话条目（手动发过的图、借来的附件都挂在它上面）
 * @param {string} p.roomId
 * @param {boolean} p.isManaged
 * @param {string|null} p.workDir worktree 子任务自己的工作目录
 * @param {string} p.lane 泳道键
 * @param {object|null} [p.parentWrites] 同步派活的那一轮：这一轮写的文件也算它的
 */
export function openTurnFiles({ runner, entry, roomId, isManaged, workDir, lane, parentWrites = null }) {
  const root = isManaged && workDir ? workDir : runner.config.workspace;
  const persist = isManaged && runner.store.memory ? null : turnAttachmentSaver(isManaged, root, roomId, runner);
  // 独立树本身是本任务的产物目录，允许树内脚本输出。宿主必须能用任务记录核实实际根。
  const { taskRunId, rootTaskId } = entry.managedContext ?? {};
  const task = isManaged && taskRunId && runner.store.taskRuns?.read(taskRunId)?.taskRun;
  const assigned = task?.worktree?.worktreePath;
  const main = task && rootTaskId && taskRunId !== rootTaskId
    ? runner.store.taskRuns.read(rootTaskId)?.taskRun : task;
  // ★ 聊天里派的任务（根记录在、没有 source）可接收独占写入时的脚本产物。并发时不猜测归属。
  //   带 source 的任务要把文件交给扩展或 API，只收核对得上的；查不到根记录时也从严。
  const forChat = main && main.id === (rootTaskId ?? taskRunId) && !main.parentTaskId && !Object.hasOwn(main, 'source');
  const dedicated = assigned && path.resolve(assigned) === path.resolve(root)
    && path.resolve(root) !== path.resolve(runner.config.workspace);
  const writes = openWrites(runner, { root, lane, parent: parentWrites, managed: isManaged, strict: isManaged && !forChat });
  // 独立目录的例外只跟着本轮扫描的根，不能传给下一级共享目录的委派。
  const restricted = writes.restricted && !dedicated;
  entry.writes = writes.turn;
  const opened = Date.now();
  let beforeImages = null;
  let observer;
  /** 开跑前到现在，别人动过手吗；没有是 null */
  const others = () => writes.judge(takenAt.get(files.before) ?? opened);

  // 对外任务的自动附件会进入评审和扩展交换目录，不能把时间窗或命令参数当成交付凭据。
  // 点名补登记及显式 send_image 由各自的权限检查处理。
  function ownership(who, rel, info) {
    if (observer.foreign(rel, info)) return 'theirs';
    if (observer.owns(rel, info)) return 'mine';
    if (restricted) return writes.confirms(rel) ? 'mine' : 'theirs';
    const owner = who?.whose(rel, info);
    // 同步委派继承任务边界。无法确认的并发产物留在原目录，不进入自动附件或变更摘要。
    return writes.taskBound && owner === 'unsure' ? 'theirs' : owner;
  }

  // 冻结前后都要确认版本，尤其防止写入事件乱序导致另一个脚本的内容被记给自己。
  function verified(file, sha) {
    const rel = path.relative(root, file);
    const st = fs.lstatSync(file);
    const info = { mtime: st.mtimeMs, ctime: st.ctimeMs };
    if (observer.foreign(rel, info) || !(observer.owns(rel, info) || writes.confirms(rel, sha))) {
      throw Error('文件归属或内容已改变');
    }
  }
  const save = !restricted || !persist ? persist : (file, opts) => {
    verified(file);
    const meta = persist(file, { ...opts, checkContent: sha => verified(file, sha) });
    verified(file, meta.sha256);
    return meta;
  };

  const files = {
    /** 开跑前的快照；没拍（关了变更监视）是 null */
    before: null,
    /** 收尾时的快照，也是下一段的基线；`changes()` 跑过才有 */
    after: null,

    /** 订阅这一轮的会话事件，顺带记下什么时候在写文件。返回退订函数 */
    watch(onEvent) {
      const off = entry.session.subscribe((event) => {
        writes.note(event);
        onEvent(event);
      });
      return () => {
        off?.();
        writes.close(entry.sentFiles);
        entry.writes = null;
      };
    },

    /**
     * 开跑前拍基线。
     *
     * ★ 续段沿用上一段开跑前的快照（执行器回传 beforeFiles）：每段从零算，
     *   「改了 0 个文件」会被推进器当成卡住。
     */
    start(inherited) {
      observer = trackWorktreeWrites(root, entry.managedContext?.rootTaskId, inherited && tracked.get(inherited));
      beforeImages = save && runner.config.autoAttachImages ? snapshotImages(root) : null;
      const watch = readBrandEnv(process.env, 'WATCH_CHANGES') !== '0';
      files.before = (isManaged && workDir ? null : inherited) ?? (watch ? snapshot(root) : null);
      if (files.before) tracked.set(files.before, observer);
    },

    /** 这一段改了哪些文件（没有就是 null） */
    changes() {
      if (!files.before) return null;
      try {
        files.after = snapshot(root);
        tracked.set(files.after, observer);
        const who = others();
        const diff = diffSnapshots(files.before, files.after, {
          whose: (rel, info) => !restricted && who?.wrote(rel) && !observer.foreign(rel, info)
            ? 'mine' : ownership(who, rel, info),
        });
        return diff.total ? summarizeChanges(diff) : null;
      } catch {
        return null;
      }
    },

    /**
     * 收集这一轮要挂到回复气泡上的附件。
     *
     * @param {Array<object>} borrowed 外部借来的附件（汇总轮把各部门交回的图借过来）
     * @returns {{reply: Array<object>, all: Array<object>}} reply 挂气泡；all 另含手动发过的，用于交付记录
     */
    collect(borrowed) {
      // ★ 这一轮已经用 send_image 手动发过的文件不再自动带（Mac 实机 UX-2）
      const sentFiles = entry?.sentFiles instanceof Set ? entry.sentFiles : null;
      const who = others();
      const left = new Set();
      const whose = (rel, info) => {
        const owner = ownership(who, rel, info);
        if (owner === 'theirs') left.add(rel);
        return owner;
      };
      const images = beforeImages
        ? collectNewImages(root, beforeImages, {
            save,
            excludePaths: sentFiles,
            whose,
            onError: (err) => log('自动附图失败：', err?.message || err),
          })
        : [];
      const roomMessages = runner.store.listMessages(roomId, { limit: 200 });
      // 派出去的活已经带着图直投到这个房间：自己的气泡不再挂第二份（下面的文档本来就按房间去重）
      const posted = new Set(roomMessages.filter((m) => m.kind === 'delegated' && m.createdAt >= entry?.startedAt)
        .flatMap((m) => list(m.attachments)).map((a) => a.sha256).filter(Boolean));
      const produced = images.filter((a) => !posted.has(a.sha256));

      if (save && runner.config.autoAttachArtifacts !== false && files.before) {
        // ★ 去重与覆盖：内容没变就不再挂第二份，改了用新的覆盖旧的
        //   （真机事故：一个房间堆了 22 份一模一样的同名产物）。
        try {
          produced.push(...collectDedupedArtifacts({ root, before: files.before,
            excludePaths: sentFiles, roomMessages, whose,
            save, onError: (err, rel) => log(`自动带产物失败（${rel ?? ''}）：`, err?.message || err) }));
        } catch (err) { log('自动带产物失败：', err?.message || err); }
      }

      // 留个底：用户说"东西没发过来"时，日志里要查得到
      if (left.size) log(`收尾时未确认归属，跳过 ${left.size} 个文件：`, [...left].slice(0, 5).join('、'));

      // ★ 借来的附件（同步/异步派活、汇总轮）在工作区外，收尾扫描看不到：
      //   并进回复气泡，并按 id/sha256 去重 —— 共享工作区里的那份两边都有，
      //   不去重就是一条气泡挂两张一样的图。
      const reply = mergeBorrowedAttachments(produced, [...list(borrowed), ...list(entry?.borrowedAttachments)]);

      // 交付记录（任务回执 / SDK artifacts）要包含手动 send_image 的那几张：
      // 它们确实交付了，只是不该在聊天里再出现一次。
      return { reply, all: [...reply, ...list(entry?.sentMetas)] };
    },
  };
  return files;
}
