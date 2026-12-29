# Orbis SDK 与单骨架说明

`Orbis`（包名 `orbis-agent`）不只是配套 App 的服务端，它和底层 `@earendil-works/pi-coding-agent` 一样，是一套可被外部程序直接嵌入或远程调用的**多智能体基座**。

---

## 一、四层单骨架

| 层 | 核心模块 | 职责 |
|---|---|---|
| **1. 实例原语与纯算法** | `brand.js` / `config.js` / `bus.js` / `store.js` / `model-groups.js` / `capabilities.js` / `grants.js` | `createConfig`（优先读取 `ORBIS_*`，兼容 `ORBIS_*`）、`createBus`、`createStore`、`createModelGroupStore` 按实例隔离数据目录与事件流，仅 `import` 不碰全局磁盘；能力、授权与调度规则保存在单一声明源。 |
| **2. 多智能体编排内核** | `session-factory.js` / `pi-runner.js` / `policy-hook.js` / `mcp-hook.js` | 负责单 Bot 单轮运行、模型熔断与多端点轮转、全双工旁路响应、部门 `@提及` 并发轮次引擎与空回复三层恢复。 |
| **3. 应用服务与 SDK 门面** | `services/*` / `sdk/index.js` / `sdk/client.js` | 把 Bot/部门、模型组、定时任务、技能/MCP 与全局策略收束到唯一的领域服务层（UI、Jarvis 工具、SDK 三端同源）。 |
| **4. 宿主适配外壳** | `server-main.js` / `http.js` / `ws.js` / `tools.js` / `jarvis-tools.js` | HTTP/WS 协议传输、一次性 nonce 鉴权、以及给大模型调用的 Schema 包装，自身不复制业务规则。 |

---

## 二、进程内嵌入（`orbis-agent/sdk`）

适合将 `Orbis` 直接作为 Node 库嵌入脚本、CLI、自动化编排或自定义宿主；同一进程内可以按需启动多套互相隔离的 `runtime`。

```js
import { createOrbisRuntime } from 'orbis-agent/sdk';

const runtime = await createOrbisRuntime({
  dataDir: './.orbis-state',
  workspace: '/path/to/your/project',
  userName: 'Alice',
  modelGroups: [
    {
      name: 'default',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '<YOUR_API_KEY>',
      api: 'openai-completions',
      models: [{ id: 'gpt-4o', contextWindow: 128000, maxTokens: 16384 }],
    },
  ],
  policy: { dangerous: 'allow', requireProof: true },
});

const unsub = runtime.onEvent((ev) => {
  if (ev.t === 'msg.delta') process.stdout.write(ev.text ?? '');
});

// 1. 直接与主控（mainBot / Orbis）对话并等待本轮结果
const mainReply = await runtime.askMain('总结这个仓库最近三次提交的风险点');
console.log(mainReply.replyText);

// 2. 通过领域服务管理多 Bot 部门与系统设置（与 App / Jarvis 工具同一条主干）
const { room } = runtime.rooms.createDepartment({
  name: '代码审查组',
  lead: '审查组长',
  members: [
    { name: '审查组长', role: 'lead', persona: '拆解审查清单并汇总结论' },
    { name: '安全专家', persona: '专注鉴权、注入与敏感信息检查' },
  ],
});
await runtime.send(room.id, '请 @安全专家 重点审计 server/src/http.js');

unsub();
await runtime.dispose(); // 清空会话、停掉定时器与总线监听，事件循环可直接退出
```

> 2.0 起旧别名 `createPiBotRuntime` / `createPiBotClient` / `PiBotClient` **已删除**：
> 迁移就是把 import 换成 `createOrbisRuntime` / `createOrbisClient` / `OrbisClient`（签名一致）。

### `createOrbisRuntime` 主要字段

- `runtime.askMain(text, opts)`：向主控发消息并等待其完成回复，返回 `{ roomId, userMessage, reply, replyText }`。
- `runtime.send(roomId, text, opts)`：向任意私聊或部门群发消息（异步触发编排轮次，结合 `onEvent` 订阅流式输出）。
- `runtime.runBotOnce({ roomId, botId, prompt, timeoutMs, meta })`：在指定会话跑完单次 Bot 回合。
- `runtime.bots` / `runtime.rooms` / `runtime.models` / `runtime.automations` / `runtime.capabilities` / `runtime.policy`：对应 `server/src/services/*` 的领域服务实例。
- `runtime.abort(roomId)` / `runtime.reset(roomId, { keepMemory })`（默认连记忆一起清） / `runtime.dispose()`。

### 六类注入点（T2.3）

全部**可选**，默认值 = 不注入时的老行为（零破坏）。

| 字段 | 传什么 | 默认 |
|---|---|---|
| `config` | `createConfig({...})` 的**整份配置**，或普通对象（按字段覆盖） | 由 `createConfig` 按 `dataDir` / `workspace` / 环境变量算 |
| `store` | `createStore({ memory: true })` 或任何 Store 实现 | 建一个真实的 `Store`（会写 `state.json`）。数据目录里有数据但 `state.json` 用不了时抛 `E_DATA_UNUSABLE`（原因在 `details.problem`），什么都不写 |
| `bus` | `createBus()` 或共享总线 | 新建一条总线 |
| `modelRuntime` | 已建好的模型运行时**实例**（可与别人共用） | 调 `modelRuntimeFactory` / `ModelRuntime.create()` |
| `resourceLoader` | 工厂函数 `(defaults) => loader`，每次建会话调一次 | `new sessionApi.DefaultResourceLoader(defaults)` |
| `tools` / `customTools` | `tools`：追加启用的**内置工具名**；`customTools`：`defineTool()` 的**工具对象** | 只有角色本来该有的那些 |

补充约定：

- **谁建谁拆**：注入的 `store` / `bus` / `modelGroupStore` 归调用方所有，`dispose()` 不会去拆；但本 runtime 经 `onEvent()` 自己挂上的监听会被**逐条摘掉**（共享总线上别人的监听不受影响）。
- **`store` 与 `bus` 是同一根神经**：只给 `store` 时直接沿用它的 `store.bus`（否则 store 发出的 `policy.updated` / `bot.updated` 会落在另一条线上，谁也收不到）；同时给两个且不是同一条会报 `E_INVALID_ARGUMENT`，不替调用方猜。
- `memory: true`（或传一个 `memory: true` 的 store）＝ **真的不吃盘**：连数据目录都不建，`state.json` / `rooms/` / `taskruns/` / `sessions/` / `run-stats.json` 全不写（会话走 `SessionManager.inMemory`），也不会去删宿主的 `instances/`。
- `tools` / `customTools` 必须是数组（`customTools` 每项要带 `name`），否则 `E_INVALID_ARGUMENT` —— 与 `resourceLoader` 一致，不静默当空数组。
- `customTools` / `tools` 追加进来的东西**要走同一道角色与 policy 过滤** —— 往只读角色的会话里塞写工具会被挡掉，注入不是绕过策略的后门。

### 审计与部门预览（T2.10）

```js
// 授权审计检索：按房间 / Bot / 动作 / 结果 / 时间窗（闭区间，毫秒或 ISO 都认）过滤
const page = runtime.capabilities.queryAudit({
  roomId: room.id,
  from: '2026-11-22T00:00:00Z',
  result: 'deny',
  limit: 50,          // 上限 200
  offset: 0,          // 返回 { total, items, nextOffset }
});
const stat = runtime.capabilities.auditSummary({ roomId: room.id }); // 结果/动作/拒绝码分布

// 部门模板预览：开之前先看清会开出来什么样、每个人会拿到哪些工具
const plan = runtime.rooms.previewDepartment({ templateId: 'tpl_xxx' });
// → { room: {leadName, leadFallback, memberCount}, members: [{role, tools, added, removed, reused}], warnings }
```

- 审计记录由授权网关（`grant-gate`）在**每次判定**时写一条（含 `roomId`），本接口只读。
- 预览与真实创建**同源**：角色到工具的映射复用 `role-tools.js`，所以预览说"这个负责人多两个工具"就是真的多两个。
- HTTP 侧同款：`GET /api/audit`、`GET /api/audit/summary`、`POST /api/departments/preview`。

### 稳定档位

每个导出都有 `stable` / `beta` / `internal` 三档之一，档位与弃用流程见
[`docs/SDK-STABILITY.md`](SDK-STABILITY.md)。一句话版：`stable` 保证「一版弃用、一版删除」，
`internal` 别用（兼容别名与派生层都在这一档）。

### 会话文件（可移植）

会话是**一条 `(房间, Bot)` 一份的 JSONL 文件**，格式与接线见
[`docs/SDK-SESSION-FORMAT.md`](SDK-SESSION-FORMAT.md)：文件在 `<dataDir>/sessions/`，
`state.json` 的 `sessions["<roomId>:<botId>"]` 存它的绝对路径；
`runtime.store.setSessionFile(roomId, botId, file)` 这一行就能接上**外部造好的**会话。

### 类型（TypeScript）

声明文件由 **JSDoc 生成**（`server/tsconfig.types.json` → `server/types/`，不入库，`npm run types` 随时重生），`exports` 每一项都带了 `types`，所以 `import { createOrbisRuntime } from 'orbis-agent/sdk'` 开箱就有类型：

```ts
import { createOrbisRuntime, defineTool, Type } from 'orbis-agent/sdk';
import type { OrbisRuntime, OrbisRuntimeOptions } from 'orbis-agent/sdk';
```

- `OrbisRuntimeOptions` / `OrbisRuntime` 是手写的 JSDoc typedef（`src/sdk/index.js`），**与本文表格是同一份契约的两种写法**，改一边必须改另一边。
- `defineTool()` 的 `parameters` 要 typebox 的 `TSchema`，所以 `Type` 由 SDK 重导出 —— 宿主不用自己装 typebox（版本必须与 pi 内部那个一致）。
- 门禁：`npm run check:types` 用 `tsc --noEmit` 检查 `examples/sdk/`，改错字段名会在 CI 上红（`.github/workflows/ci.yml` 的 `sdk-types` job）。

---

### 任务提交与恢复（2.2）

创建嵌入式运行时时传入 `taskIntake: true`。未开启时调用 `runtime.tasks` 的方法会抛出 `E_CONFIG_INVALID`。同一个数据目录只能交给一个活动的服务端或嵌入运行时写入。

```js
// runtime 由 createOrbisRuntime({ taskIntake: true, ... }) 创建，roomId 来自 runtime.tasks.rooms()。
const unsubscribe = runtime.tasks.onChange(({ id, key, phase, state }) => {
  if (state === 'completed') {
    const { result } = runtime.tasks.get(id);
    console.log(key, result.summary, result.files.filter(f => !f.missing));
  }
});
await runtime.tasks.recover();
const task = await runtime.tasks.submit({
  key: 'feedback_week_52', roomId, title: '整理本周用户反馈',
  detail: '只用已授权的本周材料', deliverables: ['反馈摘要.md'],
  acceptance: ['按问题类型归类', '每类列出来源'],
});
// 进程保留运行直至需要停止，已结束的重复提交也可直接查询。
const current = runtime.tasks.get(task.id);
const open = runtime.tasks.list({ open: true, limit: 10 });
// 不再需要通知时调用 unsubscribe()。宿主关闭时 await runtime.dispose()。
```

- `rooms()` 返回可用会话的 `roomId`、名称和 `leadBotId`。私聊交给该 Bot，群聊交给负责人。关闭独立评审时不接受新的私聊任务。
- `submit(input)`、`cancel(id, reason?)`、`recover()` 返回 Promise。读取 `get(id)`、`list(options?)` 和 `rooms()` 是同步操作。`onChange(fn)` 同步返回取消订阅函数，只通知任务阶段或终态的变化。
- 同一调用方重试同一内容须使用相同 `key`。同号改内容报 `E_KEY_CONFLICT`。发生可重试的写盘错误时保留原编号，以便补齐交接。重复取消返回原取消状态，不能取消已完成的任务。
- `list` 只列出本调用方的根任务，最新创建的在前，最多 50 条，不返回成果。完成后用 `get` 读取负责人最后一次申请完成的原话与获准交付的附件。嵌入接口可读取存档路径 `path`，文件已删除时检查 `missing`。
- 重建运行时后由宿主明确调用 `recover()`，创建时不会自动推进旧任务。它只恢复本 SDK 的任务树，先补交接，再核对未结算执行。评审中断只重启评审，结果未知且无法验证时需要人工处理。成功返回 `{ok:true, already:false}`，再次调用返回 `already:true`。目录读取或交接写盘失败时报 `E_INTERNAL`，修复后可重试。关闭时阻断该运行时的新写入及迟到的回调，宿主提供的 Store 仍归宿主管理。
- 需要文件交付时请配置独立的 `dataDir` 和工作目录。受管任务的点名文件、自动附件与手动发图存入本实例。内存模式没有持久附件库，只适合文字交付，自动附件不落盘，受管发图会提示需要存储。
- 参数错误为 `E_INVALID_ARGUMENT`，无可用会话、编号冲突、当前状态不允许、达到限额分别为 `E_ROOM`、`E_KEY_CONFLICT`、`E_STATE`、`E_LIMIT`。其他主体的任务返回 `E_NOT_FOUND`。

## 三、远程调用已运行的 Orbis 服务端（`orbis-agent/client`）

如果桌面端或常驻服务已经在后台运行，可以通过 HTTP + WebSocket 客户端连过去，服务端管理员接口所需的一次性 `nonce` 会自动向 `/api/local-nonce` 申请。

```js
import { createOrbisClient } from 'orbis-agent/client';

const client = createOrbisClient({
  baseUrl: 'http://127.0.0.1:8787',
  dataDir: process.env.ORBIS_HOME || process.env.ORBIS_HOME, // 自动读取 local-token，也可直接传 token
});

const conn = await client.connectEvents((ev) => {
  if (ev.t === 'msg.done') console.log(ev.msg?.authorName, ev.msg?.text);
});

const rooms = await client.listRooms();
const dm = rooms.find((r) => r.kind === 'dm');
await client.send(dm.id, '帮我列出当前启用的定时任务');

await conn.close();
```

---

### 从远端操作任务

使用支持任务视图的 2.2 服务端。请先升级服务端，再使用新版 `client.tasks`。远程提交和取消前会先用一次只读请求检查任务视图。响应可追加未知字段，客户端只提取约定字段。列表仍会拒绝旧版分页结构、非法状态和不应出现的交付正文，避免发出无法可靠去重的写请求。远程 SDK 作为配对用户操作，能查看全部任务，返回值不含本机文件路径。

```js
const queued = await client.tasks.submit({
  key: 'review_52', roomId: dm.id, title: '总结本周反馈', acceptance: ['提供三条可核对的结论'],
});
const view = await client.tasks.get(queued.id);
const pending = await client.tasks.list({ open: true });
if (view.state === 'completed') console.log(view.result.summary);
// 需要取消时调用 await client.tasks.cancel(queued.id, '需求变更')。
```

远程方法均为异步。取消前由客户端读取任务版本，复用控制命令接口。服务端报错沿用 `E_HTTP`，可读 `error.details.serverCode`、`error.details.status` 和 `error.details.payload.retryable`。字段、阶段和兼容约定见[任务协议](TASK-RUN-PROTOCOL.md#task-service)。

### 独立进程中的业务扩展

在扩展包入口从 `orbis-agent/extension` 导入 `defineExtension`。Orbis 启动扩展时提供这个入口。每次工具调用从 `ctx.caller` 读取宿主绑定的 Bot、会话和任务，使用 `ctx.signal` 响应取消。任务和动作通过 `ctx.tasks`、`ctx.actions` 操作。只有核心收到用户批准后才会调用对应动作的执行器。安装、配置、超时和恢复约定见[扩展协议 v1](EXTENSION-PROTOCOL.md)。

## 四、扩展能力（单一事实源）

新增内置工具或高风险能力时：
1. 在 `server/src/capabilities.js` 的 `ACTIONS` 与 `TOOL_SPECS` 中登记动作归属、风险级别、是否可撤销与目标提取规则（`action-catalog`、`role-tools`、`migration-grants` 会自动派生）；
2. 用从 `orbis-agent/sdk` 重导出的 `defineTool` 定义 Schema 与执行逻辑（共享逻辑优先放进 `server/src/services/*`）；
3. 运行 `cd server && node scripts/check-capability-drift.mjs && node scripts/check-consistency.mjs` 守住防漂移不变量。
