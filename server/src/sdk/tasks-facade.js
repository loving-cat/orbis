/** 嵌入式任务入口。身份由 SDK 固定，受理、鉴权和调度统一交给任务服务。 */
import { asOrbisError, orbisError, ORBIS_ERROR_CODES as CODE } from './errors.js';

const SDK = Object.freeze({ requesterId: 'sdk', source: Object.freeze({ kind: 'sdk' }) });

/**
 * @typedef {{ key:string, roomId:string, title:string, detail?:string, deliverables?:string[], acceptance?:string[] }} TaskInput
 * @typedef {{id:string, key:string, phase:'active'|'needs_user'|'paused'|'done', state:''|'completed'|'cancelled'}} TaskChange
 * @typedef {{id:string, name?:string, mime?:string, size?:number, sha256?:string|null, path?:string, missing?:boolean}} TaskFile
 * @typedef {TaskChange & {roomId:string, title:string, reason:string, createdAt:number, updatedAt:number, result?:{summary:string, files:TaskFile[]}}} TaskView
 */

/** @param {object|null} host @param {() => void} assertAlive */
export function createTasksFacade(host, assertAlive) {
  function check() {
    assertAlive();
    if (!host) throw orbisError(CODE.E_CONFIG_INVALID, '使用任务接口需在创建运行时设置 taskIntake: true');
  }
  function translate(err) {
    return asOrbisError(err, CODE.E_INTERNAL, { retryable: err?.retryable === true });
  }
  function read(fn) {
    check();
    try { return fn(); } catch (err) { throw translate(err); }
  }
  async function run(fn) {
    check();
    try {
      const result = await fn();
      assertAlive();
      return result;
    } catch (err) {
      assertAlive();
      throw translate(err);
    }
  }

  return {
    /** @param {TaskInput} input @returns {Promise<TaskView>} */
    submit: input => run(() => host.tasks.submit(SDK, input)),
    /** @param {string} id @returns {TaskView} */
    get: id => read(() => host.tasks.get(SDK, id)),
    /** @param {{open?: boolean, limit?: number}} [options] @returns {TaskView[]} */
    list: options => read(() => host.tasks.list(SDK, options)),
    /** @param {string} id @param {string} [reason] @returns {Promise<TaskView>} */
    cancel: (id, reason) => run(() => host.tasks.cancel(SDK, id, reason)),
    /** @returns {Array<{roomId:string, name:string, leadBotId:string}>} */
    rooms: () => read(() => host.tasks.rooms(SDK)),
    /** @param {(change:TaskChange) => void} fn @returns {() => void} */
    onChange: fn => read(() => host.tasks.onChange(SDK, fn)),
    /** 初始化后由嵌入方明确请求恢复，不能返回共享存储上的工作树或其他任务明细。
     * @returns {Promise<{ok:boolean, already:boolean}>} */
    recover: () => run(async () => {
      const report = await host.recover();
      return { ok: report.ok === true, already: report.already === true };
    }),
  };
}
