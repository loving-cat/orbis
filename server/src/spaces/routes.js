/**
 * 空间管理接口。读清单谁都能用，其余只限运行 Orbis 的这台电脑。
 *
 * 身份、一次性凭据和操作记录由 http.js 统一处理（见 http-admin.js 的表）。
 */
import { backupTime, restoreState } from '../state-guard.js';
import { reject } from './registry.js';

const ITEM = /^\/api\/spaces\/([^/]+)(?:\/(start|stop|restore))?$/;

export function createSpaceRoutes({ registry, manager }) {
  /** 原因、目录和设置只给本机看。 */
  function detail(space) {
    const row = registry.get(space.id);
    if (!row) return space;
    return {
      ...space, reason: manager.reasonOf(row.id), workspace: registry.workspaceOf(row),
      defaultModel: row.defaultModel, commands: row.commands,
      backupAt: space.state === 'problem' ? backupTime(registry.paths(row.id).data) : null,
    };
  }

  const view = (local) => ({
    spaces: local ? manager.list().map(detail) : manager.list(), canManage: local, problem: registry.problem,
  });

  async function answer({ method, pathname, local, read }) {
    if (method === 'GET' && pathname === '/api/spaces') return view(local);
    if (!local) reject(403, 'LOCAL_ONLY', '空间只能在运行 Orbis 的电脑上管理。');
    if (method === 'POST' && pathname === '/api/spaces/restore') {
      registry.restore();
      manager.boot();
      return view(local);
    }
    if (registry.problem) reject(409, 'SPACE_REGISTRY', registry.problem.text);

    let [, id, action] = ITEM.exec(pathname) ?? [];
    if (method === 'POST' && pathname === '/api/spaces') {
      const before = registry.list();
      const row = registry.create(await read() ?? {});
      if (!before.includes(row)) manager.start(row.id);
      id = row.id;
    } else if (!registry.get(id)) {
      reject(404, 'SPACE_NOT_FOUND', '没有这个空间。');
    } else if (method === 'PATCH' && !action) {
      const { name, commands } = await read() ?? {};
      const switched = typeof commands === 'boolean' && commands !== registry.get(id).commands;
      registry.update(id, { name, ...(switched && { commands }) });
      manager.announce();
      if (switched) manager.reload(id);
    } else if (method === 'POST' && action === 'restore') {
      const result = restoreState(registry.paths(id).data);
      if (!result.ok) reject(409, 'SPACE_RESTORE', result.text);
      if (!result.already) manager.start(id);
    } else if (method === 'POST' && action) {
      manager[action](id);
    } else reject(404, 'NOT_FOUND', '没有这个接口。');
    return { space: detail(manager.list().find((space) => space.id === id)) };
  }

  return async (request) => {
    try {
      return { status: 200, body: await answer(request) };
    } catch (err) {
      if (!err.status) throw err;
      return { status: err.status, body: { error: err.message, code: err.code } };
    }
  };
}
