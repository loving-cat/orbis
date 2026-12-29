/**
 * 空间里的 Bot 能用哪些工具、能碰哪些文件。组工具清单时和每次调用前都来问这里。
 *
 * 分两档，看「允许运行命令」开没开。关着时没有命令、git、浏览器和 MCP，只能读写工作目录里的文件，
 * 另外能读上传区，评审要看那里的存档。开着时和个人空间一样，只少了全机共用的那几样。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OPAQUE_SCRIPT_TOOLS, actionForTool } from '../capabilities.js';
import { ACTION } from '../grants.js';
import { insideRealRoot, insideRoot, realpathish } from '../repo-trust.js';
import { commandsOff, spaceContext } from './context.js';

/** 一台电脑只有一份：鼠标键盘和模型组（代填网站登录也算）。两档都不给。 */
const SHARED_TOOLS = /^(desktop_\w+|browser_login|manage_model_group)$/;
const SHARED_ACTIONS = new Set([ACTION.desktopObserve, ACTION.desktopInput]);
/** 会启动程序的动作。git 也算，提交会运行仓库里的钩子。 */
const COMMAND_ACTIONS = new Set([
  ACTION.cmdExec, ACTION.cmdBackground, ACTION.gitRead, ACTION.gitCommit, ACTION.gitPush, ACTION.gitDestructive, ACTION.mcpAdd,
]);
/** 和上面配套，但能力表里没有写动作的工具。 */
const COMMAND_TOOLS = new Set([...OPAQUE_SCRIPT_TOOLS, 'read_shell', 'list_local_capabilities']);
const READS = new Set(['read', 'ls', 'find', 'grep']);
const WRITES = new Set(['write', 'edit']);

const OFF = '这个空间没有打开「允许运行命令」';

/** 这个工具为什么不能用。能用就是空。 */
export function toolBlocked(name) {
  if (!spaceContext()) return '';
  if (SHARED_TOOLS.test(name)) return '新空间里不能操作桌面、代填网站登录或改模型组，请用户自己来。';
  if (!commandsOff() || !(COMMAND_TOOLS.has(name) || COMMAND_ACTIONS.has(actionForTool(name)?.action))) return '';
  return `${OFF}，没有 ${name}。能靠读写文件和抓网页做完的就那样做，确实要跑命令时请用户在电脑上打开。`;
}

/** 向用户申请权限时，做不了的动作不列出来：批了也没有工具可用。 */
export const actionBlocked = (action) => Boolean(spaceContext())
  && (SHARED_ACTIONS.has(action) || (commandsOff() && COMMAND_ACTIONS.has(action)));

/** 会话能用的工具：点名启用的，和自带实现的。同名时后者盖住内置的。 */
export function allowedTools(names, customTools) {
  const custom = customTools.filter((tool) => !toolBlocked(tool.name));
  return { tools: [...names.filter((name) => !toolBlocked(name)), ...custom.map((tool) => tool.name)], customTools: custom };
}

export const mcpBlocked = () => (commandsOff() ? OFF + '，不能添加或连接 MCP' : '');

/** `files` 和 `processes` 能碰整台电脑。 */
export const extensionBlocked = (permissions) => (commandsOff() && permissions.some((name) => name === 'files' || name === 'processes')
  ? OFF + '，不能用会读写整台电脑或启动程序的扩展' : '');

/** 系统提示里要去掉的段落，和要补的一句话。 */
export function scopePrompt() {
  if (!spaceContext()) return { omit: [], note: '' };
  const can = commandsOff()
    ? '能读写工作目录里的文件、搜索和抓网页。不能跑命令、用 git、开浏览器、接 MCP，也不能操作桌面、代填网站登录或改模型组。'
      + '确实要跑命令时，请用户在电脑上给这个空间打开「允许运行命令」。'
    : '不能操作桌面、代填网站登录或改模型组。';
  return {
    omit: commandsOff() ? ['uiOrder', 'viewVsResearch'] : ['uiOrder'],
    note: `【这个空间能做什么】${can}要改模型组，请用户在设置里改。和前面说的不一致时，以这条为准。`,
  };
}

/** 按 pi 的规矩把工具参数解成完整路径。 */
function locate(text, cwd) {
  let file = text;
  if (process.platform === 'win32') file = file.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?=\/|$)/i, '$1:/');
  if (/^~(?=[\\/]|$)/.test(file)) file = path.join(os.homedir(), file.slice(1));
  if (/^file:\/\//.test(file)) file = fileURLToPath(file);
  return path.resolve(cwd, file);
}

/** 断掉的链接也算有。看不了的按有算，让 pi 去报原因。 */
function exists(file) {
  try { fs.lstatSync(file); return true; } catch (err) { return err.code !== 'ENOENT'; }
}

/** 照原样找不到时，pi 会换几种写法再找，为的是文件名里的特殊空格、拆开的重音和弯引号。按它的顺序先替它找准。 */
function seek(text, cwd) {
  const curly = (name) => name.replace(/'/g, '\u2019');
  return [text, text.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')].flatMap((name) => {
    const apart = name.normalize('NFD');
    return [name, name.replace(/ (AM|PM)\./gi, '\u202F$1.'), apart, curly(name), curly(apart)];
  }).map((name) => locate(name, cwd)).find(exists) ?? locate(text, cwd);
}

/**
 * 这次调用为什么不行。可以就是空。
 *
 * 文件工具的路径查过以后写回参数，pi 拿到的就是查过的那个位置。除了新写的文件，没有的不交给 pi，免得它自己换个写法找到别处去。
 */
function callBlocked(name, input, { cwd, config }) {
  const reason = toolBlocked(name);
  if (reason || !commandsOff() || !(READS.has(name) || WRITES.has(name)) || input?.path === undefined) return reason;
  const { workspace, dataDir } = config;
  const roots = WRITES.has(name) ? [workspace] : [workspace, path.join(dataDir, 'uploads')];
  let file = null;
  try { file = (name === 'write' ? locate : seek)(String(input.path), cwd); } catch { /* 写坏的 file:// 地址 */ }
  if (!file || !roots.some((root) => insideRealRoot(root, file).ok)) {
    return `只能${WRITES.has(name) ? '写' : '读'}这个空间工作目录里的文件，${input.path} 不在里面。请用相对路径，要用别处的文件请用户发到聊天里。`;
  }
  if (name !== 'write' && !exists(file)) return `找不到 ${input.path}。`;
  const rel = path.relative(cwd, file).split(path.sep).join('/') || '.';
  input.path = insideRoot(cwd, file) ? rel.replace(/^(?=~)/, './') : file;
  return '';
}

/** 每次调用前查一遍。要排在策略钩子前面，做不了的事不该先弹批准卡。 */
export const createScopeExtension = (place) => ({
  name: 'orbis-space-scope',
  hidden: true,
  factory(pi) {
    pi.on('tool_call', (event) => {
      const reason = callBlocked(event?.toolName, event?.input, place);
      return reason ? { block: true, reason } : undefined;
    });
  },
});

/** Orbis 放数据的所有位置，扩展不能碰。每个空间的目录都可能用链接挪到别的盘，所以现查真实位置。 */
export function dataDirs(own) {
  const home = spaceContext()?.home ?? own;
  const spaces = path.join(home, 'spaces');
  const names = fs.existsSync(spaces) ? fs.readdirSync(spaces) : [];
  return [own, home, spaces, ...names.map((name) => path.join(spaces, name))].map((dir) => realpathish(dir));
}
