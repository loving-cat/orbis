/**
 * 空间子进程的入口，只由主服务启动（见 spaces/manager.js）。
 *
 * config.js 和 store.js 一加载就定死了目录，所以先占住数据目录、收到主服务的配置，再加载其余模块。
 * 模型密钥和来源口令只走父子通道，不进环境变量，也不落盘。
 */
import { readBrandEnv } from './brand.js';
import { markServerBoot } from './data-migration.js';
import { enterSpace } from './spaces/context.js';
import { lockSpace } from './spaces/lock.js';

const LEAVE_MS = 10_000;

const tell = (message, done = () => {}) => { if (process.connected) process.send(message, done); };

function leave() {
  setTimeout(() => process.exit(1), LEAVE_MS).unref();
  // 服务端还没装好收尾，说明没有要保存的东西
  if (!process.emit('SIGTERM')) process.exit(0);
}

if (!process.send) {
  console.error('这个入口由 Orbis 主服务启动，不能单独运行。');
  process.exit(1);
}
process.on('disconnect', leave); // 主服务没了就跟着退，不留孤儿

let receive;
const activated = Promise.withResolvers();
const first = new Promise((resolve) => { receive = resolve; });
process.on('message', (message) => {
  if (message.t === 'stop') leave();
  else if (message.t === 'activate') activated.resolve();
  else receive(message);
});
const init = await first;
const early = [];
receive = (message) => early.push(message);

try {
  await lockSpace(readBrandEnv(process.env, 'HOME'));
} catch (err) {
  await new Promise((done) => tell({ t: 'failed', error: err.message }, done));
  process.exit(1);
}

/** 服务端开始监听后，接上主服务推来的模型、探测结果和事件。 */
async function onListening({ port, runner }) {
  const { setActiveTls } = await import('./tls.js');
  const { watchCounts } = await import('./spaces/counts.js');
  let groups = init.groups;

  function takeHealth(results) {
    for (const [slug, result] of Object.entries(results)) {
      if (!(runner.health.results[slug]?.at > result.at)) runner.health.results[slug] = result;
    }
  }
  /** 只动有变化的组，别的会话和熔断状态照旧。 */
  async function takeGroups(next) {
    const [before, after] = [groups, next].map((list) => new Map(list.map((group) => [group.id, JSON.stringify(group)])));
    groups = next;
    runner.modelGroups.replaceAll(next);
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      if (before.get(id) !== after.get(id)) await runner.applyModelGroupChange(id);
    }
  }

  setActiveTls(init.tls); // 手机连的是主服务的加密端口，界面上的校验码以它为准
  takeHealth(init.health);
  receive = (message) => {
    if (message.t === 'event') runner.bus.emit('event', message.event);
    else if (message.t === 'health') takeHealth(message.results);
    else if (message.t === 'models') void takeGroups(message.groups);
  };
  early.splice(0).forEach(receive);
  watchCounts(runner, (counts) => tell({ t: 'counts', ...counts }));
  tell({ t: 'ready', port });
}

const { id, secret, groups, commands, home, agentDir } = init;
enterSpace({ id, secret, groups, commands, home, agentDir, onListening });
markServerBoot();
const { config } = await import('./config.js');
// 获得锁以后再核对一次，防止排队等锁时旧目录消失。坏数据只允许父进程恢复或停用。
async function prepare() {
  const { checkState } = await import('./state-guard.js');
  const before = checkState(config.dataDir);
  if (config.stateProblem || (before.kind !== 'ok' && (init.initialized || before.kind !== 'empty'))) {
    tell({ t: 'problem', problem: config.stateProblem ?? (before.kind === 'empty' ? 'missing' : before.kind) });
    return;
  }
  if (!init.initialized) {
    const { store } = await import('./store.js');
    // 初建时中断过，已有状态也必须按同一份首启快照核对。
    if (init.protection) store.setDesktopSettings(init.protection);
    if (before.kind === 'empty' || init.protection) {
      const flushed = store.flushNow();
      if (!flushed.ok) throw new Error(flushed.text);
    }
  }
  function intact() {
    const { kind } = checkState(config.dataDir);
    if (kind === 'ok') return true;
    tell({ t: 'problem', problem: kind === 'empty' ? 'missing' : kind });
    return false;
  }
  if (!intact()) return;
  // 登记落盘前不加载调度器、扩展或任务恢复。父进程拒绝或失联时不能自己开始工作。
  tell({ t: 'prepared' });
  await activated.promise;
  // 父进程写登记时目录也可能被移走。此刻已是登记过的空间，绝不能再走空目录初始化。
  if (!intact()) return;
  await import('./server-main.js');
}

await prepare().catch(async (err) => {
  if (process.connected) await new Promise((done) => tell({ t: 'failed', error: err.message }, done));
  process.exit(1);
});
