/** 主服务这边的空间：登记表、子进程、转发和管理接口装在一起。没建过空间就什么都不多。 */
import { createSpaceGateway } from './gateway.js';
import { createSpaceManager } from './manager.js';
import { createSpaceRegistry } from './registry.js';
import { createSpaceRoutes } from './routes.js';

export function createSpaces({ runner, ...options }) {
  const { config, modelGroups } = runner;
  const registry = createSpaceRegistry({
    dataDir: config.dataDir, workspace: config.workspace,
    hasModel: (slug) => modelGroups.list().some((group) => group.enabled && group.models.some((model) => group.slugFor(model.id) === slug)),
  });
  const manager = createSpaceManager({ registry, runner, ...options, seal: (id) => gateway.seal(id) });
  const gateway = createSpaceGateway({ manager, runner });
  return {
    forward: gateway.forward, upgrade: gateway.upgrade, routes: createSpaceRoutes({ registry, manager, protection: () => runner.store.desktopSettings() }),
    boot: manager.boot, close: manager.close,
  };
}
