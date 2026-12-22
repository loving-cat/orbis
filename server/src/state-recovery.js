/**
 * 启动前的关口：数据还不能用时停在这里，只说明原因，不碰任何持久化状态。
 *
 * 两种情况，先后顺序不能反：
 *   1. 数据目录里有东西，但 state.json 用不了（见 state-guard.js）→ 恢复模式；
 *   2. 新目录是空的，1.7 的旧目录有数据 → 待迁移模式（见 pending-migration.js）。
 * 从 1.7 升上来的用户，旧目录都还留着。先判 2 的话，state.json 一丢，界面就会
 * 提示他「迁移」，一点就把很久以前的数据搬回来。
 *
 * 恢复模式每隔几秒看一眼文件，好了就接着正常启动：文件被短暂占用时没人在电脑前，
 * 手机也能自己连回来；用备份恢复之后也不用再重启。
 */
import { log } from './util.js';
import { buildRestoreCommand } from './migrate-command.js';
import { serveHoldPage, servePendingMigrationMode } from './pending-migration.js';
import { backupTime, checkState, problemText } from './state-guard.js';
import { VERSION } from './version.js';

export { backupState } from './state-guard.js';

const RECHECK_MS = 3000;

/**
 * 需要先处理数据就停在这里。
 *
 * 恢复模式的说明页一直占着端口，正式监听的前一刻才让出来。中途空着的话，桌面 App
 * 会以为服务端没了，再拉起一个，两个进程抢同一份数据。
 *
 * @returns {Promise<(() => Promise<unknown>)|null>} 监听之前要调用的「让出端口」；null = 这次不再往下启动
 */
export async function holdStartup(cfg) {
  if (cfg.stateProblem) {
    const recovery = serveStateRecovery(cfg);
    await recovery.ready;
    return (await recovery.listening).close;
  }
  if (!cfg.legacyDataDir) return async () => {};
  await servePendingMigrationMode(cfg);
  return null;
}

/** `/health` 的内容。目录与命令只给本机看：这个监听没有鉴权。 */
export function recoveryHealth({ cfg, problem, backupAt = null, local = true }) {
  const base = {
    ok: true,
    serverName: cfg.serverName,
    version: VERSION,
    auth: cfg.trustLocal ? 'local' : 'token',
    tls: null,
    stateProblem: problem,
  };
  if (!local) return { ...base, hint: '电脑上的数据文件出了问题，服务端没有继续启动。请在运行 Orbis 的电脑上处理。' };
  return {
    ...base,
    dataDir: cfg.dataDir,
    backupAt,
    restoreCommand: backupAt == null ? null : buildRestoreCommand({ dataDir: cfg.dataDir }),
    hint: problemText(problem) + '原来的文件没有动过。',
  };
}

const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** 本机打开网页时看到的说明：命令行部署没有桌面 App，靠这一页知道怎么办。 */
function recoveryPage(info) {
  const steps = info.restoreCommand
    ? `<p>${escapeHtml(new Date(info.backupAt).toLocaleString('zh-CN'))} 有一份正常的备份。要用它恢复，执行：</p>
<pre>${escapeHtml(info.restoreCommand)}</pre>`
    : info.dataDir ? '<p>没有可用的备份。如果这些数据不要了，把数据目录改个名字再启动，就会从空白开始。</p>' : '';
  return `<!doctype html><html lang="zh"><meta charset="utf-8">
<title>Orbis · 数据需要处理</title>
<style>
  body{font:15px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;max-width:720px;margin:8vh auto;padding:0 20px;color:#1c1c1e}
  code,pre{background:#f2f2f7;border-radius:6px}code{padding:2px 6px}pre{padding:12px;overflow:auto}
</style>
<h1>数据需要处理，Orbis 没有继续启动</h1>
<p>${escapeHtml(info.hint)}</p>
${info.dataDir ? `<p>数据目录：<br><code>${escapeHtml(info.dataDir)}</code></p>` : ''}
${steps}
<p>文件恢复正常后，Orbis 会自己接着启动，不用重启。</p>
</html>`;
}

/**
 * 恢复模式。不写任何文件；`ready` 在 state.json 恢复正常之后完成，监听由调用方关。
 *
 * @returns {{listening: Promise<{port:number, close:Function}>, ready: Promise<void>}}
 */
export function serveStateRecovery(cfg, { installSignalHandlers = true, recheckMs = RECHECK_MS } = {}) {
  let problem = cfg.stateProblem;
  const backupAt = backupTime(cfg.dataDir);
  const healthOf = (local) => recoveryHealth({ cfg, problem, backupAt, local });
  const listening = serveHoldPage(cfg, {
    healthOf, pageOf: (local) => recoveryPage(healthOf(local)), installSignalHandlers,
  });
  const ready = listening.then(async ({ port }) => {
    const info = healthOf(true);
    log(`[Orbis] ⚠️  ${info.hint}`);
    log(`          数据目录：${cfg.dataDir}`);
    if (info.restoreCommand) {
      log(`          用 ${new Date(info.backupAt).toLocaleString('zh-CN')} 的备份恢复：${info.restoreCommand}`);
    } else {
      log('          没有可用的备份。');
    }
    log(`          说明：http://127.0.0.1:${port}/    文件恢复正常后会自己接着启动。`);
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, recheckMs).unref()); // 监听关掉以后不再占着进程
      const { kind } = checkState(cfg.dataDir, { waitMs: 0 });
      if (kind === 'ok') break;
      // 目录被清空：可能是用户要从空白开始，也可能是磁盘掉了。重启一次再决定，不在这里新建。
      if (kind !== 'empty') problem = kind;
    }
    log('[Orbis] 数据文件恢复正常，接着启动。');
  });
  return { listening, ready };
}
