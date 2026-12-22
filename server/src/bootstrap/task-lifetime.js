/** 绑定运行实例的任务写入和会话生命周期。宿主持有的原始 Store 仍然可用。 */

/**
 * 不能替换共享 Store 的 taskRuns，也不能只在外层检查关闭标记。
 * 调用排队等待锁和等待异步归约时都可能关闭，写入者需在最终落盘前检查同一信号。
 */
export function scopedTaskRuns(runs, signal) {
  const guarded = op => signal.aborted
    ? Promise.resolve({ ok: false, code: 'disposed', text: '任务运行时已关闭' }) : op();
  return {
    memory: runs.memory, dir: runs.dir, workspace: runs.workspace,
    read: id => runs.read(id),
    load: id => runs.load(id),
    has: id => runs.has(id),
    listAll: () => runs.listAll(),
    queryView: args => runs.queryView(args),
    findByRequest: (owner, key) => runs.findByRequest(owner, key),
    save: record => guarded(() => runs.save(record, { signal })),
    mutate: (id, op) => guarded(() => runs.mutate(id, { ...op, signal })),
    acceptRequest: op => guarded(() => runs.acceptRequest({ ...op, signal })),
  };
}

/** 工具原先从 store.taskRuns 直接写。只在此实例内替换这一项，保留 Store 私有字段的接收者。 */
export function taskToolStore(store, taskRuns) {
  return new Proxy(store, {
    get(target, name) {
      if (name === 'taskRuns') return taskRuns;
      const value = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** 条目先收到同步中断。底层 abort 可能等待远端响应，关闭不能等模型回包。 */
export function stopTaskSessions(runner) {
  for (const entry of runner.sessions?.values() ?? []) {
    try { entry.turnController?.abort(); } catch { /* 继续停其他会话 */ }
    try { entry.session?.abort?.()?.catch?.(() => {}); } catch { /* 随后还会 disposeAll */ }
  }
}
