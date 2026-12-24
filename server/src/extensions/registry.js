/**
 * 本机扩展的已安装版本、授权、配置和升级事务。安装不运行脚本，启动只经宿主回调。
 * 一个扩展的写入顺序串行，握手失败会恢复之前的版本、受管数据和权限。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { VERSION } from '../version.js';
import { loadOrCreateKey } from '../secrets.js';
import { writeJsonAtomic, renameWithRetry } from '../util.js';
import { extensionBlocked } from '../spaces/tool-scope.js';
import { authorizationChanged, authorizationScope, engineProblem, isExtensionId, record, rejectExtension } from './manifest.js';
import { contains, manifestAt, realDir } from './install.js';
import { stageAsync, backupAsync, retireTree } from './package-worker.js';
import { approvalGrant, damagedEntry, nextEntry, publicEntry, runtimeEntry, validateRecord } from './settings.js';

const RECORD = 'registry.json';
const RECOVERY_ERROR = '无法还原升级前的数据。请关闭占用文件的程序并重启 Orbis，再尝试更新。';
const REVISION = /^[a-zA-Z0-9-]{1,80}$/;
const SLOT = /^\.slot-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const slotOf = item => item.packageSlot ?? item.version;

function readRecord(directory) {
  const file = path.join(directory, RECORD);
  if (!fs.lstatSync(file).isFile()) rejectExtension('扩展记录不可用', 'E_STATE');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!record(raw)) rejectExtension('扩展记录不可用', 'E_STATE');
  return raw;
}

function safeError(err) {
  if (err?.status && typeof err?.code === 'string' && err.code.startsWith('E_')) throw err;
  rejectExtension('扩展文件或配置无法访问，请检查目录和权限', 'E_INTERNAL');
}

/** rejectExtension 给出的说法都能公开，其他异常只说大概。 */
const publicReason = err => err?.status ? err.message : '扩展启动失败，请检查安装包和配置';

export function createExtensionRegistry({
  dataDir, workspace, version = VERSION, secretsKey,
  start = async () => {}, stop = async () => {}, onChange = () => {}, beforeUninstall = async () => {},
}) {
  const records = new Map();
  const running = new Map();
  const errors = new Map();
  const pending = new Map();
  const blocked = new Set();
  let staging = Promise.resolve();
  const cleaning = new Set();
  // 清不掉只是多占空间，不能把做完的安装、更新或卸载说成失败，也不能盖过真正的错误。剩下的下次启动再清。
  const removeChild = (folder, target) => {
    let done;
    try { done = retireTree(folder, target); } catch { return; }
    cleaning.add(done);
    done.finally(() => cleaning.delete(done));
  };

  function blockRecovery(id) {
    blocked.add(id);
    errors.set(id, RECOVERY_ERROR);
  }
  let ready = false;
  let closed = false;
  let packageRoot;

  function packages() {
    return realDir(path.join(dataDir, 'extensions'), true);
  }

  function roots() {
    const home = realDir(dataDir, true);
    const work = realDir(workspace, true);
    if (contains(work, home)) rejectExtension('工作目录不能包含 Orbis 数据目录', 'E_PERMISSION');
    return {
      dataDir: home, workspace: work,
      get secretsKey() {
        if (secretsKey === undefined) secretsKey = loadOrCreateKey(home);
        return secretsKey;
      },
    };
  }

  function packageHome(id, create = false) {
    if (!isExtensionId(id)) rejectExtension('扩展 id 无效');
    return realDir(path.join(packages(), id), create);
  }

  function versionPath(id, value) {
    if (typeof value !== 'string' || !/^\d[\da-z.+-]{0,99}$/i.test(value)) rejectExtension('扩展版本无效');
    return path.join(packageHome(id), value);
  }

  function activeDir(id, item) {
    const canonical = versionPath(id, item.version);
    if (item.packageSlot == null) return realDir(canonical);
    if (typeof item.packageSlot !== 'string' || !SLOT.test(item.packageSlot)) rejectExtension('包目录标识无效', 'E_STATE');
    return realDir(path.join(packageHome(id), item.packageSlot));
  }

  function loadedItem(id, raw) {
    const folder = activeDir(id, raw);
    const checked = validateRecord(raw, manifestAt(folder, version, { installed: true }));
    if (checked.id !== id) rejectExtension('扩展目录与清单不符', 'E_STATE');
    if (raw.packageSlot) checked.packageSlot = raw.packageSlot;
    if (typeof raw.retainedVersion === 'string') checked.retainedVersion = raw.retainedVersion;
    if (typeof raw.retainedSlot === 'string' && SLOT.test(raw.retainedSlot)) checked.retainedSlot = raw.retainedSlot;
    return checked;
  }

  // 只清理能通过清单核验的本扩展版本目录。不依据版本号大小猜测上一次实际安装。
  function pruneVersions(item, folder) {
    const keep = item.previous ? slotOf(item.previous) : item.retainedSlot ?? item.retainedVersion;
    let names;
    try { names = fs.readdirSync(folder); } catch { return; }
    for (const name of names) {
      if (name === keep || name === slotOf(item)) continue;
      const side = SLOT.test(name);
      if (!side && (!keep || !/^\d[\da-z.+-]{0,99}$/i.test(name))) continue;
      try {
        const dir = realDir(path.join(folder, name));
        const manifest = manifestAt(dir, version, { installed: true });
        if (manifest.id === item.id && (side || manifest.version === name)) removeChild(folder, dir);
      } catch { /* 无法确认归属或目录被占用时保留，留待下次重试。 */ }
    }
  }

  /** 版本不合，或者空间关掉了命令，照样列出来。启动前还会再查一次，这里只负责告诉用户为什么不能用。 */
  function checkUsable(id) {
    const { engines, permissions } = records.get(id).manifest;
    const problem = engineProblem(version, engines.orbis);
    const reason = problem ? problem + '，请安装适配的版本' : extensionBlocked(permissions);
    if (reason) errors.set(id, reason);
    else errors.delete(id);
  }

  function load() {
    if (ready) return;
    if (!fs.lstatSync(path.join(dataDir, 'extensions'), { throwIfNoEntry: false })) {
      ready = true;
      return;
    }
    packageRoot = packages();
    for (const id of fs.readdirSync(packageRoot)) {
      if (!isExtensionId(id)) continue;
      try {
        const folder = packageHome(id);
        const raw = readRecord(folder);
        const entry = loadedItem(id, raw);
        if (raw.previous) entry.previous = loadedItem(id, raw.previous);
        records.set(id, entry);
        try { recover(entry, folder); }
        catch { blockRecovery(id); continue; }
        checkUsable(id);
        pruneVersions(entry, folder);
      } catch {
        // 不加载无法核实的代码，也不覆盖原来的配置或中止其他扩展。
        errors.set(id, '扩展清单、版本或安装记录无法核实，请重新安装或卸载');
      }
    }
    ready = true;
  }

  function get(id) {
    load();
    const item = records.get(id), error = errors.get(id);
    if (!item) return error ? damagedEntry(id, error) : null;
    return { ...publicEntry(item), ...(error ? { error } : {}) };
  }

  /** 台账判断用户的选择要用。停用、异常或版本不合时也有，记录读不出来或已卸载时没有。 */
  function grant(id) {
    load();
    const item = records.get(id);
    return item ? { actions: item.manifest.actions, ...approvalGrant(item) } : null;
  }

  function list() {
    load();
    return [...new Set([...records.keys(), ...errors.keys()])].sort().map(get);
  }

  function runtime(item) {
    const folder = activeDir(item.id, item);
    validateRecord(item, manifestAt(folder, version));
    return runtimeEntry(item, roots(), folder);
  }

  function resolve(id) {
    load();
    if (blocked.has(id)) return null;
    if (running.has(id)) return running.get(id);
    const item = records.get(id);
    if (!item || errors.has(id)) return null;
    return runtime(item);
  }

  function serialize(id, action) {
    const run = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (closed) rejectExtension('扩展管理器已关闭', 'E_STATE');
      if (blocked.has(id)) rejectExtension(RECOVERY_ERROR, 'E_STATE');
      try { return await action(); }
      catch (err) { return safeError(err); }
    });
    pending.set(id, run);
    return run.finally(() => { if (pending.get(id) === run) pending.delete(id); });
  }

  function notify(id) {
    try { Promise.resolve(onChange(id)).catch(() => {}); } catch { /* 监听方不能改变已完成的事务。 */ }
  }

  async function launch(item, cfg, options) {
    const { id } = item;
    running.set(id, cfg);
    try {
      const status = await start(cfg, options);
      if (status?.ok === false) throw Error();
      errors.delete(id);
    } catch (err) {
      try { await stop(id); } catch { /* 停止失败不能盖过启动失败的原因。 */ }
      running.delete(id);
      // 只放行宿主打过码的原因。其他异常可能带着凭据，绝不透传。
      rejectExtension(err?.redacted ? err.message : '扩展启动失败，请检查配置和扩展日志', 'E_STATE');
    }
  }

  async function halt(id) {
    if (running.has(id)) await stop(id);
    running.delete(id);
  }

  function persist(item) {
    writeJsonAtomic(path.join(packageHome(item.id), RECORD), item);
  }

  /**
   * 版本更新前在包树中留副本，运行中的扩展只能读自己的版本目录。
   * 先复制再改名，名字带上当时安装记录的编号：重启后看到它，就知道副本完整，而且那次更新没有完成。
   */
  async function backup(folder, cfg, revision) {
    if (!REVISION.test(revision)) rejectExtension('安装记录的版本标识无效', 'E_STATE');
    const draft = fs.mkdtempSync(path.join(folder, '.copying-'));
    const saved = path.join(folder, '.rollback-' + revision);
    try {
      await backupAsync(cfg.dataDir, draft);
      renameWithRetry(draft, saved);
    } catch (err) { removeChild(folder, draft); throw err; }
    return saved;
  }

  function restore(snapshot, original, folder) {
    // 刚写过的数据常被杀毒软件占着。最多等 1.3 秒，还不放开才停下来，请用户重启后再还原。
    const move = (from, to) => renameWithRetry(from, to, { attempts: 8 });
    const parked = snapshot + '-failed';
    realDir(snapshot);
    const kept = fs.lstatSync(original, { throwIfNoEntry: false });
    if (kept) {
      realDir(original);
      removeChild(folder, parked);
      move(original, parked);
    }
    try { move(snapshot, original); }
    catch (err) { if (kept) move(parked, original); throw err; }
    removeChild(folder, parked);
  }

  /** 上次更新途中断电。记录还是旧版，说明新版没有启动成功，但可能已经改过数据，用更新前的副本换回来。 */
  function recover(item, folder) {
    if (!REVISION.test(item.revision)) throw Error('安装记录的版本标识无效');
    const names = fs.readdirSync(folder);
    const saved = '.rollback-' + item.revision;
    if (names.includes(saved)) {
      const parent = realDir(path.join(dataDir, 'extension-data'), true);
      restore(path.join(folder, saved), path.join(parent, item.id), folder);
    }
    for (const name of names) {
      if (name === saved || !/^\.(?:copying|rollback)-/.test(name)) continue;
      removeChild(folder, path.join(folder, name));
    }
  }

  async function apply(next, previous, replacing = false) {
    const { id } = next;
    const wasRunning = running.has(id);
    const previousError = errors.get(id);
    if (!replacing && previous?.packageSlot) next.packageSlot = previous.packageSlot;
    const cfg = next.enabled ? runtime(next) : null;
    const upgrading = previous && replacing;
    const fallback = previous?.previous ?? (upgrading ? previous : null);
    if (!cfg && fallback) next.previous = fallback;
    // previous 是停用期间待迁移的完整记录。retainedVersion 只标识应保留的历史程序包。
    const keep = fallback?.version ?? previous?.retainedVersion;
    if (keep) next.retainedVersion = keep;
    const priorSlot = fallback ? fallback.packageSlot : previous?.retainedSlot;
    if (priorSlot) next.retainedSlot = priorSlot;
    await halt(id);
    let snapshot;
    try {
      // 停用期间可以连续更新，实际数据格式由最后运行过的版本决定。
      if (cfg && fallback && next.manifest.dataVersion > fallback.manifest.dataVersion) {
        snapshot = await backup(packageHome(id), cfg, previous.revision);
      }
      // orbis_start 中就能回调本地接口。必须先切换可见身份，失败则立即撤销。
      records.set(id, next);
      if (cfg) await launch(next, cfg);
      persist(next);
    } catch (err) {
      await halt(id);
      // 握手成功后写盘仍可能失败，保留旧记录在本次进程中的损坏或不兼容提示。
      if (previousError) errors.set(id, previousError);
      const original = fallback ?? previous;
      if (original) records.set(id, original);
      else records.delete(id);
      if (snapshot) {
        try { restore(snapshot, cfg.dataDir, packageHome(id)); }
        catch {
          records.set(id, previous);
          blockRecovery(id);
          notify(id);
          rejectExtension(RECOVERY_ERROR, 'E_STATE');
        }
      }
      if (previous?.previous) persist(original);
      if (wasRunning && original?.enabled) {
        try { await launch(original, runtime(original)); }
        catch (e) { errors.set(id, '旧版重新启动失败：' + publicReason(e)); }
      }
      // 旧进程恢复后必须重新订阅任务，继续调度仍然有效的已批动作。
      notify(id);
      throw err;
    }
    checkUsable(id);
    if (upgrading) pruneVersions(next, packageHome(id));
    if (snapshot) removeChild(packageHome(id), snapshot);
    notify(id);
    return get(id);
  }

  async function install(source, options = {}) {
    let staged;
    try {
      load();
      if (closed) rejectExtension('扩展管理器已关闭', 'E_STATE');
      packageRoot = packages();
      // ZIP 在解包前没有可信 ID。只让一份暂存占用内存，后续按扩展分别串行。
      const work = staging.then(() => stageAsync(packageRoot, source, version));
      staging = work.then(() => {}, () => {});
      staged = await work;
    } catch (err) {
      return safeError(err);
    }
    const { manifest } = staged;
    const { id } = manifest;
    return serialize(id, async () => {
      if (options.expect !== undefined && options.expect !== id) {
        rejectExtension('选中的是「' + manifest.name + '」(' + id + ')，与要更新的扩展不符');
      }
      const old = records.get(id);
      const used = old?.previous ?? old;
      if (used && used.manifest.dataVersion > manifest.dataVersion) rejectExtension('不能降级已使用的数据版本', 'E_STATE');
      if (old && authorizationChanged(old.manifest, manifest)) {
        const fingerprint = createHash('sha256').update(authorizationScope(manifest)).digest('hex');
        if (options.confirm !== fingerprint) {
          throw Object.assign(Error('扩展授权已变化，请查看新清单并重新确认'), {
            code: 'E_CONFIRM', status: 403, retryable: false, manifest, fingerprint,
          });
        }
      }
      const next = nextEntry(old, manifest, options, roots());
      next.source = staged.source;
      // 原来的安装记录读不出来：旧目录挪开留着，按新装处理。业务数据在别处，不受影响。
      const damaged = !old && errors.has(id) ? path.join(packages(), '.damaged-' + id + '-' + randomUUID()) : null;
      if (damaged) renameWithRetry(packageHome(id), damaged);
      const home = packageHome(id, true);
      // 绝不原地改写当前包或历史包。新目录只有在安装记录原子替换后才成为启动目标。
      let destination = versionPath(id, manifest.version);
      if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
        next.packageSlot = '.slot-' + randomUUID();
        destination = path.join(home, next.packageSlot);
      }
      try {
        renameWithRetry(staged.root, destination);
        return await apply(next, old, true);
      } catch (err) {
        if (damaged) {
          // writeJsonAtomic 失败时会在新目录下留下临时文件，必须先移走新目录才能换回旧版。
          const failed = path.join(packages(), '.failed-' + id + '-' + randomUUID());
          renameWithRetry(home, failed);
          renameWithRetry(damaged, home);
          removeChild(packages(), failed);
        } else if (!old) removeChild(packages(), home);
        else removeChild(home, destination);
        throw err;
      }
    }).finally(() => removeChild(packageRoot, staged.temp));
  }

  function configure(id, patch) {
    return serialize(id, () => {
      load();
      const previous = records.get(id);
      if (!previous) rejectExtension('找不到已安装的扩展', 'E_NOT_FOUND');
      // 即使用户移走了目录或更换了密钥，仍能停用旧进程并保留原设置供恢复。
      if (patch?.enabled === false && Object.keys(patch).length === 1) {
        return apply({ ...previous, enabled: false, revision: randomUUID() }, previous);
      }
      return apply(nextEntry(previous, previous.manifest, patch, roots()), previous);
    });
  }

  async function uninstall(id) {
    return serialize(id, async () => {
      load();
      if (!records.has(id) && !errors.has(id)) rejectExtension('找不到已安装的扩展', 'E_NOT_FOUND');
      await halt(id);
      await beforeUninstall(id);
      const root = packages();
      const parked = fs.mkdtempSync(path.join(root, '.uninstall-'));
      try {
        renameWithRetry(packageHome(id), path.join(parked, 'package'));
        records.delete(id);
        errors.delete(id);
        notify(id);
      } finally { removeChild(root, parked); }
      return { id, ok: true };
    });
  }

  async function startAll() {
    load();
    return Promise.all([...records.keys()].filter(id => !blocked.has(id)).map(id => serialize(id, async () => {
      const item = records.get(id);
      if (!item?.enabled || running.has(id)) return;
      try { await launch(item, runtime(item), { boot: true }); }
      catch (err) { errors.set(id, publicReason(err)); }
      notify(id);
    })));
  }

  async function close() {
    closed = true;
    await staging;
    await Promise.allSettled([...pending.values()]);
    await Promise.allSettled([...running.keys()].map(halt));
    await Promise.allSettled([...cleaning]);
  }

  return {
    get, grant, list, resolve, install, configure, startAll, uninstall, close,
    enable: id => configure(id, { enabled: true }),
    disable: id => configure(id, { enabled: false }),
  };
}
