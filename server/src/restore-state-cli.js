/**
 * `orbis restore-state` 的命令行外壳（只有参数解析与输出，干活在 state-guard.js）。
 *
 * 用法：
 *   orbis restore-state                # 用上次正常的备份恢复默认数据目录
 *   orbis restore-state --data <dir>   # 指定数据目录
 *
 * 退出码：0 = 恢复成功，或者 state.json 本来就是好的；1 = 没有备份 / 参数错误 / 恢复失败。
 * 恢复模式里的服务端发现文件好了会自己接着启动，不需要先停掉它。
 */
import { restoreState } from './state-guard.js';
import { userDataPaths } from './user-dirs.js';

export const RESTORE_HELP = `用法：orbis restore-state [--data <目录>]

用上次正常的备份恢复 state.json（Bot、会话、已配对的手机）。
原来的文件挪进 <数据目录>/state-backup/，不删除；聊天内容、任务和上传的文件不受影响。
`;

/** @returns {Promise<number>} 退出码 */
export async function runRestoreStateCli(argv = []) {
  let dataDir = userDataPaths().target;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === '--help' || arg === '-h') { process.stdout.write(RESTORE_HELP); return 0; }
    const value = arg === '--data' ? argv[i += 1] : arg.startsWith('--data=') ? arg.slice('--data='.length) : null;
    if (!value || String(value).startsWith('-')) {
      process.stderr.write(`看不懂的参数：${arg}\n\n${RESTORE_HELP}`);
      return 1;
    }
    dataDir = value;
  }

  const out = restoreState(dataDir);
  if (!out.ok) {
    process.stderr.write(`✗ ${out.text}\n`);
    return 1;
  }
  process.stdout.write(out.already
    ? '✓ state.json 是好的，什么都没做。\n'
    : `✓ 已用 ${new Date(out.backupAt).toLocaleString('zh-CN')} 的备份恢复。\n`
      + (out.kept ? `  原来的文件留在：${out.kept}\n` : ''));
  return 0;
}
