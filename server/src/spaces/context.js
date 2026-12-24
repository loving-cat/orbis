/**
 * 本进程是不是某个空间的子进程。
 *
 * 由 `space-main.js` 在加载其他模块之前写入，主服务里一直是 null。
 * 不用环境变量：Bot 跑的命令会继承它。
 */
const KEY = Symbol.for('orbis.space');

/**
 * `commands` 是「允许运行命令」，`home` 是主服务的数据目录，`agentDir` 是用户自己的 pi 目录。
 *
 * @returns {{id:string, secret:string, groups:object[], commands:boolean, home:string, agentDir:string, onListening:Function}|null}
 */
export const spaceContext = () => globalThis[KEY] ?? null;

/** 是空间，而且没打开「允许运行命令」。 */
export const commandsOff = () => Boolean(spaceContext()) && spaceContext().commands !== true;

export function enterSpace(context) {
  globalThis[KEY] = Object.freeze({ ...context });
}
