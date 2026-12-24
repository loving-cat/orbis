/**
 * 本进程是不是某个空间的子进程。
 *
 * 由 `space-main.js` 在加载其他模块之前写入，主服务里一直是 null。
 * 不用环境变量：Bot 跑的命令会继承它。
 */
const KEY = Symbol.for('orbis.space');

/** @returns {{id:string, secret:string, groups:object[], onListening:Function}|null} */
export const spaceContext = () => globalThis[KEY] ?? null;

export function enterSpace(context) {
  globalThis[KEY] = Object.freeze({ ...context });
}
