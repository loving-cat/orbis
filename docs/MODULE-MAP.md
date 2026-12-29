# 模块地图

> 找东西先看下面这张全量索引。新增功能前先确定"它属于哪一层"，别往大文件里再塞。
> 约定：`index/http/ws` 只做接线；纯逻辑单独成文件并配测试；界面只做展示。
> 体积与拆分进度不在这里手抄 —— 单一真源是 `scripts/file-size-ratchet.json`。

## 全量索引

这一段由 `node scripts/sync-module-map.mjs --write` 生成，**别手改**：
职责说明取自每个文件开头的注释第一句，改职责就去改那个文件，下次生成自动带过来。
CI 用 `node scripts/sync-module-map.mjs --check` 判定它与仓库是否一致。

<!-- module-map:auto:start -->
### 服务端 `server/src`（400 个文件）

| 文件 | 职责 |
|---|---|
| `server/src/action-catalog.js` | 动作目录（**派生层**，事实来源是 `capabilities.js`） |
| `server/src/artifact-dedup.js` | 群产物去重与「改了就要覆盖」的纯逻辑：零 IO、零 clock、不引 store/config |
| `server/src/artifact-watch.js` | 跑完之后把**产物**直接发到群里 |
| `server/src/attachments.js` | 附件（图片/文件）存取 |
| `server/src/audit-query.js` | 授权审计的**检索**（纯逻辑：不读盘、不改状态、不依赖 store） |
| `server/src/automations.js` | 定时任务：到点把一句话交给它，让它在那个会话里跑一轮 |
| `server/src/bootstrap/banner.js` | 启动时打印在控制台的说明：目录、模型，以及手机怎么连 |
| `server/src/bootstrap/server-connections.js` | 服务端的凭据初始化和已下线 MCP 预设清理 |
| `server/src/bootstrap/task-host.js` | 生产任务宿主装配：一个 TaskRuntime + 默认验收 access + 恢复/关闭生命周期 |
| `server/src/bootstrap/task-lifetime.js` | 绑定运行实例的任务写入和会话生命周期 |
| `server/src/brand.js` | Orbis 品牌常量与统一环境变量读取助手 |
| `server/src/bus.js` | (无文件头说明) |
| `server/src/capabilities.js` | 能力清单（Capability Manifest）—— **每一项事实只在这里写一次** |
| `server/src/cdp-client.js` | 极小的 CDP（Chrome DevTools Protocol）客户端 |
| `server/src/change-watch.js` | 看工作目录"这一轮到底改了什么" |
| `server/src/chat-redact.js` | 聊天消息中的明文凭据自动脱敏（纯函数、零 IO） |
| `server/src/chief-summary.js` | 主控总汇总（chief summary）—— 纯逻辑：批次状态机、汇聚就绪判定、三选一动作 |
| `server/src/child-env-typed.js` | 子进程环境的**类型化白名单**：默认什么都不继承，只注入明确列出的键 |
| `server/src/child-env.js` | 子进程环境：只从本进程带白名单里的普通变量 |
| `server/src/circuit-breaker.js` | 熔断器：一条通路（= 一个模型组 = 一份 baseUrl + key）坏掉时， |
| `server/src/claimed-archive.js` | 点名交付的分块核验与存档 |
| `server/src/coding-baseline.js` | 工程基线 —— 造"开发类" bot 时**自动挂上**的那份铁律 |
| `server/src/config.js` | Orbis server 配置 |
| `server/src/confirm.js` | 危险动作的确认（规格 P0-4） |
| `server/src/connections-http.js` | 连接中心路由适配，调用方负责鉴权、请求体读取与响应编码 |
| `server/src/connections.js` | 应用连接目录、短期验证结果和 Bot 分配 |
| `server/src/context-budget.js` | 上下文预算：什么时候压缩、压完留多少、占用读数 |
| `server/src/context-hygiene.js` | 上下文卫生：每次请求前，把发给模型的消息里「不必再带」的部分收起来（纯逻辑） |
| `server/src/context-limit.js` | 模型实际能收多少 |
| `server/src/context-report.js` | 上下文构成报告：会话里到底塞了什么（纯逻辑，不读盘、不碰 store / config） |
| `server/src/coordination/department-policy.js` | 接单路由的**纯判定**（无 IO、无时钟、无随机） |
| `server/src/coordination/department-service.js` | 部门服务：**唯一的「建组 + 交接」操作服务** |
| `server/src/coordination/department-spec.js` | 部门规格准备：把「模板 / 直接给的成员」统一成一份可创建规格 |
| `server/src/coordination/handoff-host.js` | 部门交接的**宿主适配**：真实 Store I/O、按操作找回、持久确认 |
| `server/src/coordination/intake-tool.js` | 接单工具：把这一轮已有理解结果提交为正式接单 |
| `server/src/coordination/intake.js` | 接单应用入口：工具层唯一的业务入口 |
| `server/src/coordination/more-targets.js` | 一句话、一件事里不止一个去处：再建一个组，或者再派给一个部门 |
| `server/src/coordination/task-admission.js` | 首次接单准入：同一次理解轮提出，宿主完成首次持久接单与组织交接 |
| `server/src/coordination/task-context.js` | 受管提交上下文：从**实际执行作用域**取可信身份，并复用统一授权判定 |
| `server/src/coordination/task-insight-tool.js` | 主控自然语言任务入口：进度查询 / 要求修订 / 叫停 |
| `server/src/coordination/task-request-gate.js` | 请求闸门：首次接单的预约、并发抑制与收尾 |
| `server/src/coordination/team-status.js` | 一件事里每个人现在怎样：谁真的在跑、谁停了、为什么停 |
| `server/src/coordination/user-ask.js` | 新建部门默认只建组 |
| `server/src/data-migration.js` | 数据目录迁移与会话路径修复（纯文件操作，不依赖 config / store，可单测） |
| `server/src/decision-credentials.js` | (无文件头说明) |
| `server/src/decision-router.js` | 快速决策路由框架 |
| `server/src/delegated-delivery.js` | 派活的**交付落点**（规格之外，产品决定 2026-11-16） |
| `server/src/delegated-run.js` | 把一件事派给另一个 Bot：在它的私聊里跑一次，忙就排队，跑成了把结果交还给派活人 |
| `server/src/department-preview.js` | 部门模板预览（纯逻辑）：**开之前先看清会开出来什么样** |
| `server/src/desktop-helper-mac.js` | macOS 桌面助手客户端：常驻 NDJSON 进程（对齐 Windows 阶段 B） |
| `server/src/desktop-helper-win.js` | Windows 桌面助手客户端（阶段 A：单次进程） |
| `server/src/desktop-input-mac.js` | macOS 桌面输入实现 —— 薄包装，真正的平台调用在原生助手 `orbis-desktop-mac` 里 |
| `server/src/desktop-input-session.js` | 桌面输入的**装配层**：把租约、接管检测、规划、平台发送串成一次动作 |
| `server/src/desktop-input-win.js` | Windows 桌面输入（`SendInput` + `SetCursorPos` + `GetLastInputInfo`） |
| `server/src/desktop-input.js` | 桌面输入的**纯逻辑**部分：动作怎么规划、坐标怎么换算、键怎么认 |
| `server/src/desktop-island-tools.js` | 「独立桌面」（island，规格 §5.6 的 T1 档）的工具层 |
| `server/src/desktop-island-win.js` | 独立桌面（规格 §5.6 的 T1 档）的 **Windows 实现** |
| `server/src/desktop-island.js` | 独立桌面（island，规格 §5.6 的 T1 档）的**纯逻辑**部分 |
| `server/src/desktop-lease.js` | 桌面输入租约（纯逻辑，无 IO、无时钟） |
| `server/src/desktop-observe.js` | 桌面**观察**能力（只读）：列窗口、截图指定窗口 |
| `server/src/desktop-takeover.js` | 用户接管检测（纯逻辑 + 探针接口） |
| `server/src/diagnostics-log.js` | 模型失败诊断记录（有界、脱敏、可导出） |
| `server/src/direct-message-delivery.js` | 私聊异步投递 |
| `server/src/discovery.js` | 局域网发现：让手机端的「连接」变成"看到附近有哪些电脑"，而不是手抄 IP |
| `server/src/dm.js` | 私聊开场与进度回执：生成文案并保存结果、来源和调度关联 |
| `server/src/dsml-stream-rescue.js` | 上游原始 DSML 工具调用的「流式挽救」适配层（有副作用，不是纯逻辑） |
| `server/src/duplex-router.js` | 忙时意图路由器（纯逻辑、零 IO、不读时钟） |
| `server/src/ego-browser.js` | ego-browser 集成：让 bot 能驱动用户的 ego lite 浏览器 |
| `server/src/escalation.js` | (无文件头说明) |
| `server/src/exec-mode.js` | 执行模式（规格 §8）的**运行时归属**：这个会话现在实际处于哪种模式 |
| `server/src/ext-cli.js` | 试跑一次本地扩展 |
| `server/src/extension-sdk/bootstrap.js` | 扩展启动垫片 |
| `server/src/extension-sdk/index.js` | 开发者入口 |
| `server/src/extensions/action-card.js` | 把已持久化的动作投影到一条兼容旧 App 的系统消息 |
| `server/src/extensions/action-contract.js` | 对外动作的输入、回执与时序 |
| `server/src/extensions/action-invoke.js` | 扩展调用前检查密钥，调用后只接受约定的回执，超时或异常交由台账核对 |
| `server/src/extensions/action-io.js` | 队列的大文件通路和磁盘索引 |
| `server/src/extensions/action-ledger.js` | 每个扩展一条串行的对外动作队列 |
| `server/src/extensions/action-storage.js` | 一个动作一个不可复用的目录 |
| `server/src/extensions/api.js` | 扩展回连 |
| `server/src/extensions/host.js` | 每个启用的扩展一个 MCP 进程 |
| `server/src/extensions/install.js` | 本地扩展包的暂存和校验 |
| `server/src/extensions/manifest.js` | 扩展清单和权限参数的纯校验 |
| `server/src/extensions/mcp-wire.js` | 扩展 MCP 传输层 |
| `server/src/extensions/package-worker.js` | 安装与数据备份由核心自己的工作线程执行 |
| `server/src/extensions/registry.js` | 本机扩展的已安装版本、授权、配置和升级事务 |
| `server/src/extensions/routes.js` | 主服务的用户操作 |
| `server/src/extensions/runtime.js` | 单一服务实例的扩展装配 |
| `server/src/extensions/settings.js` | 扩展配置与实际路径权限 |
| `server/src/extensions/snapshot-maintenance.js` | 按日清理强制结束留下的临时目录，以及未运行扩展的过期动作副本 |
| `server/src/extensions/tool-bindings.js` | 已分配扩展到会话工具的适配 |
| `server/src/extensions/waiting.js` | 等待清单是动作台账的内存投影 |
| `server/src/extract-pool.js` | 附件解析线程池（SPEC-PERF-V1 §6.2） |
| `server/src/extract-worker.js` | 附件解析 worker（SPEC-PERF-V1 §6.2） |
| `server/src/extract.js` | 文件正文提取：把 PDF / Excel / Word / HTML / CSV / MD ... 变成模型能读的文本 |
| `server/src/git-ops.js` | Git 适配器：调用**用户已安装的 Git**（不随包分发），只暴露分级操作 |
| `server/src/git-tools.js` | Git 工具：让负责人/主 Bot 在**授权项目内**做普通 Git 操作 |
| `server/src/grant-audit.js` | 授权判定历史的写入、过期清理和落盘调度 |
| `server/src/grant-context.js` | "这次动作是凭哪一条授权放行的" —— 一个极小的传递层 |
| `server/src/grant-gate.js` | 授权网关：把「这次动作允不允许」收敛到一个入口（有 IO、有状态） |
| `server/src/grant-generation.js` | 实例世代的**续期**（规格 §6.3） |
| `server/src/grant-reconcile.js` | 授权对账（规格 §6.3 / §13.1）—— 把"手里这些授权"和"现在的事实"重新核一遍 |
| `server/src/grant-request-tools.js` | 「Bot 申请一次权限，用户在手机上点一下」的工具层 |
| `server/src/grant-request.js` | 「Bot 申请一次权限，用户在手机上点一下」—— 规格 §6.1 的唯一合法姿势 |
| `server/src/grants.js` | 授权记录与判定（纯逻辑，无 IO、无时钟） |
| `server/src/group-mode.js` | 群聊模式（Scheme B）与「谁该开口」的纯逻辑：零 IO、零 clock、不引 store/config |
| `server/src/group-prompt.js` | 群聊的**会话层**：谁先开口、每个人能看见什么、提示词怎么拼 |
| `server/src/group-round.js` | 群聊调度的**决策层**（纯函数：只回答"该做什么"，不执行任何副作用） |
| `server/src/headless-browser.js` | **无头浏览器**：调研用（规格 `spec-intent-and-habits-v1.md` §1 的"后台"那一档） |
| `server/src/history-tool.js` | 「看聊天记录」工具：读最近的，或者按词、按时间在全部记录里找 |
| `server/src/hooks.js` | 工具调用前的钩子：可以**改写入参**或**直接拦下** |
| `server/src/http-admin.js` | HTTP 侧「管理动作」的判定表（纯逻辑，无 IO） |
| `server/src/http-body.js` | 读完整的正文，超过上限就抛 `code`（http.js 据此回 413） |
| `server/src/http-bots.js` | Bot 的 HTTP 接口：列表、新建、从其他空间复制、修改、删除 |
| `server/src/http-client.js` | 带代理支持的 HTTP 请求 |
| `server/src/http-compress.js` | 大响应 gzip（v2.1.4 手机端省流 · 提交 7） |
| `server/src/http-history.js` | 翻看聊天记录的只读接口：一页消息、会话里的文件、按内容搜索 |
| `server/src/http-memory.js` | 会话记忆的接口：GET 看，PUT 用户改，POST /refresh 重新整理 |
| `server/src/http-private-login.js` | 私聊登录表单入口 |
| `server/src/http.js` | REST 接口 |
| `server/src/image-watch.js` | 看着工作目录，发现 bot **自己刚生成**的图片 |
| `server/src/index.js` | (无文件头说明) |
| `server/src/island-login.js` | 把浏览器的登录态带进独立桌面（规格 §5.6 T1 的"可用性"那一半） |
| `server/src/jarvis-tools.js` | 贾维斯（主控）对话式系统管家工具集（Jarvis Steward Tools） |
| `server/src/jev-client.js` | TypeSafe / Jev 决策模型客户端 |
| `server/src/lesson-reflect-prompt.js` | 复盘提示词与输出解析 —— **纯函数，不 import pi SDK** |
| `server/src/lesson-reflect.js` | (无文件头说明) |
| `server/src/lesson-signals.js` | RSI 确定性信号闸门、TaskRun 客观评估与陈旧候选过期判定（纯函数，无 IO / 无状态） |
| `server/src/lessons.js` | 经验库（lessons）—— 从**实际执行**里长出来的「下次别这么做 / 就这么做」 |
| `server/src/live-work-snapshot.js` | 实时工作台只读快照投影（纯逻辑、零 IO、不读全局时钟） |
| `server/src/local-capabilities.js` | 扫描本机 pi 已装好的技能与 MCP，让用户能一键导入而不是重新手打 |
| `server/src/local-nonce.js` | 一次性 nonce：改安全配置的接口除了 token 还要带它 |
| `server/src/local-token.js` | 本机 token：每次启动随机生成，写进只有当前用户可读的 0600 文件 |
| `server/src/login-ego.js` | 在 ego lite 的单独标签页提交一次标准登录表单 |
| `server/src/mcp-access.js` | 外部工具分类与会话授权快照 |
| `server/src/mcp-approval-summary.js` | 审批卡上的 MCP 参数摘要 —— 能看到"它要干什么"，但看不到凭据 |
| `server/src/mcp-capability.js` | MCP 能力画像：把「这个服务能干什么」变成可判定的标签 |
| `server/src/mcp-credentials.js` | MCP 凭据的加密、编辑合并与公共摘要 |
| `server/src/mcp-fetch.js` | 请求用户填的 MCP 地址 |
| `server/src/mcp-hook.js` | 一个会话怎么用外部 MCP 服务：挂哪些、放行哪些工具名、什么时候连、什么时候断 |
| `server/src/mcp-library.js` | MCP 服务库的公共投影、运行配置、迁移和原子编辑 |
| `server/src/mcp-limits.js` | MCP 服务字段上限 |
| `server/src/mcp-preset-shapes.js` | 预设形状相关 —— **已全部停用** |
| `server/src/mcp-presets.js` | 曾经的内置 MCP 预设 —— **已全部下线** |
| `server/src/mcp-probe-cleanup.js` | 回收本次探测拥有的进程 |
| `server/src/mcp-probe-http.js` | 有响应上限的短时 MCP HTTP 探测 |
| `server/src/mcp-probe-protocol.js` | MCP 探测的消息校验、资源上限和面向用户的固定错误 |
| `server/src/mcp-probe-stdio.js` | 使用跨平台命令启动器执行有界 MCP stdio 探测，并回收探测进程 |
| `server/src/mcp-probe.js` | 完成一次 MCP 初始化和有界工具发现 |
| `server/src/mcp-risk.js` | 成员和部门 Bot 调用外部 MCP 工具一律逐次审批 —— 没有"只读免审批"这一档 |
| `server/src/mcp-tool-registry.js` | MCP 工具名注册表：记住每个 server **最近一次 tools/list 的结果** |
| `server/src/mcp-transport.js` | Bot 的会话怎么连外部 MCP 服务：本地命令怎么启动，远端地址怎么请求 |
| `server/src/mcp.js` | (无文件头说明) |
| `server/src/memory-digest.js` | 记忆摘要的"材料挑选"：纯函数，方便单测 |
| `server/src/memory-persistence.js` | 会话记忆：用户手写的一段、自动整理的一段，存在同一条记录里 |
| `server/src/memory-policy.js` | 记忆摘要的**自动触发策略**：纯函数，方便单测 |
| `server/src/memory-sanitize.js` | 记忆摘要的写入脱敏：纯函数，无 IO、无状态，方便单测 |
| `server/src/mentions.js` | @提及解析 —— 整个组织架构的"调度信号" |
| `server/src/merge-messages.js` | 多段消息合并 —— 用户连发几条时，让模型**一次看到完整意图** |
| `server/src/message-archive.js` | 会话的旧消息存档：`rooms/<会话>.archive.jsonl`，一行一条，旧的在前，只往后加 |
| `server/src/message-history.js` | 翻看会话的全部记录：先是日常列表，再接着读存档，调用方看不出分界 |
| `server/src/message-payload.js` | 打开房间时的消息**瘦身**（v2.1.4 手机端省流 · 提交 7） |
| `server/src/migrate-cli.js` | `orbis migrate` 的命令行外壳（只有参数解析与输出，干活在 `migrate-home.js`） |
| `server/src/migrate-command.js` | 生成一条**真正能跑**的迁移命令 |
| `server/src/migrate-home.js` | `orbis migrate`：把数据从旧品牌目录**复制**到新目录（只复制，绝不动旧目录） |
| `server/src/migration-grants.js` | 迁移兼容授权：把升级前那份全局 policy 如实记成每个 bot 一条根授权 |
| `server/src/model-capacity.js` | 模型元数据合并与容量校验 |
| `server/src/model-dispatch.js` | 主控模型目录、配置刷新判定和新团队模型冲突规划 |
| `server/src/model-endpoints.js` | 模型端点的规范化、目标匹配与局部编辑合并 |
| `server/src/model-groups.js` | 模型组：用户自己加的一套 `baseUrl + key + 一组 modelId` |
| `server/src/model-health.js` | 模型探活 |
| `server/src/model-menu.js` | 模型菜单：内容来自用户启用的模型组（见 model-groups.js） |
| `server/src/model-probe.js` | 模型组连通性探测：支持三协议（OpenAI Completions / OpenAI Responses / Anthropic Messages）、 |
| `server/src/model-recommend.js` | 用决策模型给"这个活该配哪个模型"出主意 |
| `server/src/model-registry.js` | 模型这一层的接线：认 slug、报标签、把用户配的模型组注册进 pi |
| `server/src/model-reply.js` | 模型失败分类、可展示错误与空回复恢复 |
| `server/src/model-request-lease.js` | 模型请求超时后通知调用方并中止网络 |
| `server/src/model-thinking.js` | 思考强度：一个模型「会不会思考、各档位映射到上游哪个值、走哪种思考格式」 |
| `server/src/net-guard.js` | 出站 SSRF 拦截 |
| `server/src/onboarding.js` | 首次授权流程（规格 §13.2）—— **只算该说什么、该让用户选什么，不创建任何授权** |
| `server/src/opening-reply.js` | 私聊开场那一轮的文案收尾（纯逻辑，无 IO、不读时钟） |
| `server/src/opening-turn.js` | 私聊开场那一轮：打个招呼、弹张卡片就停，等用户说要做什么（纯逻辑 + 具名扩展） |
| `server/src/overrides.js` | 用户自定义覆盖层（纯逻辑，无 IO、无时钟）—— 规格 §13.1 四层配置的第②层 |
| `server/src/pair-requests.js` | 连接请求：手机点"附近的电脑"之后，**电脑上要弹窗问一句**才放进来 |
| `server/src/pairing.js` | 配对码 + 二维码 |
| `server/src/pass-marker.js` | `[PASS]` 标记的剥离（纯字符串处理，无 IO） |
| `server/src/pending-migration.js` | 「待迁移模式」的轻量 HTTP 监听（P0-2） |
| `server/src/pi-args.js` | 入口分发：服务端 vs pi CLI |
| `server/src/pi-runner.js` | pi agent 运行时协调器（外观层） |
| `server/src/policy-hook.js` | 命令策略的执行点：拦截 shell 类工具调用，命中规则就阻止执行 |
| `server/src/policy-version.js` | 部门规矩的**版本标识**与变更影响判定（纯函数） |
| `server/src/preferences.js` | 用户习惯（preferences）—— 规格 `docs/spec-intent-and-habits-v1.md` §3 |
| `server/src/privacy-history.js` | 用户消息入库前的凭据保护 |
| `server/src/privacy-runtime.js` | 模型调用边界 |
| `server/src/privacy-text.js` | 模型请求中的文本脱敏 |
| `server/src/private-login-tool.js` | 私聊专用登录工具 |
| `server/src/private-login.js` | 私聊的一次性登录凭据 |
| `server/src/progress-migration.js` | (无文件头说明) |
| `server/src/progress-senders.js` | 根据明确的消息或调度关联规划回执来源补全 |
| `server/src/prompt-input.js` | 把「用户这句话 + 他发的附件」拼成喂给模型的一段输入 |
| `server/src/provider-keys.js` | 当前模型要用的 provider key |
| `server/src/provider-updates.js` | (无文件头说明) |
| `server/src/providers.js` | 额外 provider 注册 |
| `server/src/prune-orphans-cli.js` | `orbis prune-orphans` 的命令行外壳（只有参数解析与输出，干活在 prune-orphans.js） |
| `server/src/prune-orphans.js` | 孤儿文件盘点与清理（`orbis prune-orphans`） |
| `server/src/raw-tool-call.js` | 上游「原始 DSML 工具调用」泄露的识别、剥离与解析（纯逻辑，零 IO / 零时钟） |
| `server/src/reaction-tool.js` | Bot 的表态工具 `react_message`，以及「群聊只回一个表情 → 转成表态」共用的 |
| `server/src/reactions.js` | 表态（reaction）的纯逻辑真源：表情规范化、情绪分类、增删判定、上下文格式化 |
| `server/src/relay-agent.js` | 电脑侧的中转客户端入口 |
| `server/src/relay-server.js` | 中转服务器入口（放在云服务器上跑） |
| `server/src/relay/agent.js` | 电脑侧的中转客户端（agent） |
| `server/src/relay/frames.js` | 中转帧的编解码 |
| `server/src/relay/server.js` | 云服务器侧的「中转」 |
| `server/src/render-html.js` | 把附件渲染成可直接在浏览器栏里显示的 HTML |
| `server/src/reply-format.js` | 回复中的说明、代写正文和原文引用的排版规则 |
| `server/src/repo-lock.js` | 同一个仓库共享元数据的**写锁**（规格 §7.3） |
| `server/src/repo-trust.js` | Git 目标的**信任域判定**（规格 §7.3） |
| `server/src/request-source.js` | 一个请求从哪来、是谁发的：设备凭据、本机 token、回环与中转、Host 与 Origin |
| `server/src/research-browser-tools.js` | 「后台浏览器」工具：调研专用（规格 `spec-intent-and-habits-v1.md` §1） |
| `server/src/restore-state-cli.js` | `orbis restore-state` 的命令行外壳（只有参数解析与输出，干活在 state-guard.js） |
| `server/src/retry-messages.js` | 调度者决定下一步后结清重试占位，不让已结束的尝试永久显示等待 |
| `server/src/retry-policy.js` | 成员任务失败后的**重试决策**（纯函数：只回答"该怎么办"，不执行任何动作） |
| `server/src/role-tools.js` | 角色能力判定、工具白名单与会话配置签名，不读取持久化状态 |
| `server/src/room-activity.js` | 房间侧栏使用聊天顺序选预览，使用实际创建时间排活动 |
| `server/src/run-slots.js` | 全局**运行槽位**（纯逻辑，无副作用）：限制同时开跑的 agent 轮次数量 |
| `server/src/run-stats.js` | 运行统计：已报告用量、请求恢复次数及有界日汇总 |
| `server/src/runner/ask-cards.js` | 用户这句话在回答哪张询问卡 |
| `server/src/runner/bystander-catchup.js` | 旁观成员回归补课：没被叫到的成员游标在轮末会被推进，回来时按内存缺口补一次无模型摘要 |
| `server/src/runner/chief-summary-runner.js` | 主控总汇总的**执行**薄层（Stage 2） |
| `server/src/runner/claimed-artifacts.js` | 受管任务申请完成时，只把本次工作目录中实际存在的点名文件登记为交付证据 |
| `server/src/runner/duplex-lane.js` | 消息入口：统一发信分流（`sendUserMessage`：私聊全双工三路 / 群聊忙碌旁路问答），连发合并（`deliverMerged`） |
| `server/src/runner/group-amend.js` | 群聊补充只投递给一个确定的执行轮 |
| `server/src/runner/group-dispatch.js` | 群聊「派活接力」的公共编排逻辑（不含单轮执行本身） |
| `server/src/runner/group-orchestrator.js` | 群组（部门）多智能体并发轮次编排子模块 |
| `server/src/runner/group-retry.js` | 群聊上游故障的**分钟级延时续派**（T4.1） |
| `server/src/runner/idle-compaction.js` | 后台压缩：房间真正安静下来之后，在空闲时把快到压缩线、或超过预算的会话压小 |
| `server/src/runner/live-view.js` | 旁路看到的工作台：开口前才看，答完再核对一次 |
| `server/src/runner/managed-once.js` | 受管任务在部门群里的「单次执行」：只跑受管上下文指定的那一个 Bot |
| `server/src/runner/memory-compactor.js` | 记忆摘要与主动上下文压缩子模块 |
| `server/src/runner/model-fallback.js` | 单轮临时切健康模型（SPEC-PERF-V1 §4.2 d / §11·3） |
| `server/src/runner/model-idle.js` | 「等模型」的两种可见性（SPEC-PERF-V1 §4.2 b / §4.2 c） |
| `server/src/runner/new-session.js` | 「开新会话」：手上的活先停下，前面的对话不再进模型，聊天记录照旧看得到 |
| `server/src/runner/round-queue.js` | 群轮的房间级串行：锁、等待队列、排空、打断 |
| `server/src/runner/run-settled.js` | `run.settled` 终态事件（路线图 §4 T2.4，对齐 pi 的 `agent_settled`） |
| `server/src/runner/runner-utils.js` | 运行器共享常量与无状态工具函数 |
| `server/src/runner/sent-attachments.js` | 「这一轮已经手动发过的附件」：主动发图与去重表（Mac 实机 UX-2） |
| `server/src/runner/session-injection.js` | T2.3 注入点的归一化（纯逻辑，不读盘、不建实例） |
| `server/src/runner/session-keys.js` | 会话键的构造和解析集中在一个无状态模块，避免会话释放和运行器工具互相导入 |
| `server/src/runner/session-lanes.js` | 会话泳道的释放和退订 |
| `server/src/runner/stop-work.js` | 「停」只走这一条路：停止按钮、HTTP、WS、聊天里说「停」、开新会话 |
| `server/src/runner/stream-bubbles.js` | 气泡收尾与「换条」的落库逻辑（从 `turn-executor.js` 抽出的自包含部分） |
| `server/src/runner/stream-order.js` | 并发群聊的「首字落位」 |
| `server/src/runner/talk-lane.js` | 旁路问答（Talk）：工作在跑时，另开一条只读会话回答用户，不碰工作会话 |
| `server/src/runner/task-bridge.js` | 任务上下文、请求作用域、阶段报告核验与看门狗升级桥接 |
| `server/src/runner/task-notes.js` | 用户对正在跑的任务补充的要求，记到任务自己身上 |
| `server/src/runner/turn-artifacts.js` | 一轮执行里跟文件打交道的部分：开跑前拍基线，收尾时算改了什么、收要带给用户的附件 |
| `server/src/runner/turn-attempt.js` | 一轮执行的「受管尝试」适配层：把执行结果翻译成推进器认识的 attempt 事件 |
| `server/src/runner/turn-draft.js` | 单轮回复草稿状态机（纯逻辑，无 IO）： |
| `server/src/runner/turn-executor.js` | 单 Bot 单轮会话执行循环子模块 |
| `server/src/runner/turn-failure.js` | 单轮失败收尾子模块（纯搬迁自 turn-executor.js 的 catch 块，行为零变化） |
| `server/src/runner/turn-injection.js` | 单轮提示词的两类「按需注入」：技能库（skills）与经验库（lessons） |
| `server/src/runner/turn-input-queue.js` | SDK 会复用同一条会话 |
| `server/src/runner/turn-length-recovery.js` | 「被模型长度上限截断」的抢救（从 `turn-executor.js` 抽出的接线级逻辑） |
| `server/src/runner/turn-slicing.js` | 长任务的分段与续跑（单轮执行的「时间片」机制） |
| `server/src/runner/write-log.js` | 谁在什么时候动过工作目录 |
| `server/src/sandbox-win.js` | Windows 沙箱：Node 侧对 `orbis-sandbox.exe` 的封装 |
| `server/src/sandbox.js` | 挂了 MCP 的 bot，shell 类工具要跑在沙箱里 |
| `server/src/sandboxed-shell.js` | 挂了 MCP 的 bot：把 pi 自带的 bash / powershell 换成沙箱版 |
| `server/src/sdk/client.js` | Orbis 远程 HTTP / WebSocket SDK 客户端 |
| `server/src/sdk/errors.js` | SDK 的类型化错误契约（路线图 §4 T2.5） |
| `server/src/sdk/index.js` | Orbis 进程内 Agent SDK 门面 |
| `server/src/sdk/lessons-facade.js` | 经验库的嵌入 SDK 门面，转发现有能力服务 |
| `server/src/sdk/stability.js` | SDK 导出的**稳定档位**（路线图 §4 T2.9） |
| `server/src/sdk/tasks-facade.js` | 嵌入式任务入口 |
| `server/src/secrets.js` | 敏感字段的加密存储（AES-256-GCM） |
| `server/src/self-service-guard.js` | 防自杀守卫：禁止模型用 shell 杀掉/重启**正在服务它的 Orbis 服务端** |
| `server/src/server-main.js` | (无文件头说明) |
| `server/src/services/automation-service.js` | 定时任务领域服务（SDK / HTTP / Jarvis 工具共用） |
| `server/src/services/bot-copy.js` | 从其他空间复制 Bot：收哪些内容，怎么认出同一次提交（纯判断，不碰存储） |
| `server/src/services/bot-service.js` | Bot 与部门/会话管理领域服务（SDK / HTTP / Agent 工具共用） |
| `server/src/services/capability-service.js` | 能力库领域服务：全局技能、经验库、MCP 服务库与本机 pi 能力导入（SDK / HTTP / Jarvis 共用） |
| `server/src/services/index.js` | 统一领域服务聚合入口 |
| `server/src/services/model-service.js` | 模型组、默认模型与快决策路由（Jev）领域服务（SDK / HTTP / Jarvis 工具共用） |
| `server/src/services/policy-service.js` | 策略与桌面设置领域服务（SDK / HTTP / Jarvis 工具三端共用） |
| `server/src/services/summary-service.js` | 主控总汇总的领域服务（HTTP / SDK / 将来的界面共用这一份） |
| `server/src/services/task-input.js` | 任务提交字段的白名单、默认验收条件和幂等指纹 |
| `server/src/services/task-service.js` | 任务服务 |
| `server/src/session-factory.js` | 建会话（执行层）：把一个 bot 在某房间里"跑起来"需要的全部准备工作 |
| `server/src/session-loader.js` | 建会话时交给 pi 资源加载器的默认参数：扩展、扩展黑名单、附加系统提示与资源开关 |
| `server/src/session-pool.js` | 会话池的**收尾动作**：释放一个会话条目、按条件作废、LRU 驱逐、全部释放 |
| `server/src/session-refresh.js` | 按配置变化标记会话 |
| `server/src/session-roster.js` | 团队花名册快照（只给主控，建会话时生成一次） |
| `server/src/shell-policy.js` | 命令级策略：把「部门规矩」从"给不给 bash"细化到"哪些命令不许跑" |
| `server/src/shells.js` | 后台进程注册表 |
| `server/src/site-draft.js` | 站点接入草稿：主控抓完页面后**先把结论摊给用户看**，确认了才真入库 |
| `server/src/site-probe.js` | 站点登录探测：自动找出「登录路径 + 账号字段 + 口令字段 + token 位置」 |
| `server/src/site-runtime.js` | 站点运行时：管理登录态、把 bot 的查询转发到外部系统 |
| `server/src/sites.js` | 外部 Web 系统的接入配置（纯逻辑：规范化、登录请求构造、token 提取） |
| `server/src/skills.js` | 技能库（skill library）的规范化与匹配 —— 纯函数，无 IO |
| `server/src/space-main.js` | 空间子进程的入口，只由主服务启动（见 spaces/manager.js） |
| `server/src/spaces/context.js` | 本进程是不是某个空间的子进程 |
| `server/src/spaces/counts.js` | 一个空间的未读数和待处理数 |
| `server/src/spaces/gateway.js` | 空间网关：`/s/<编号>/…` 去掉前缀，转给那个空间的子进程 |
| `server/src/spaces/index.js` | 主服务这边的空间：登记表、子进程、转发和管理接口装在一起 |
| `server/src/spaces/lock.js` | 一个空间的数据目录同时只能有一个进程在写 |
| `server/src/spaces/manager.js` | 空间子进程的启动、停用和重启 |
| `server/src/spaces/registry-storage.js` | 空间登记的两份文件：登记表和备份 |
| `server/src/spaces/registry.js` | 空间登记表：有哪些空间、工作目录在哪、要不要启动 |
| `server/src/spaces/routes.js` | 空间管理接口 |
| `server/src/spaces/tool-scope.js` | 空间里的 Bot 能用哪些工具、能碰哪些文件 |
| `server/src/spawn-command.js` | 跨平台启动一条**用户填写的命令**（MCP 本地服务、外部 CLI 探测都走这里） |
| `server/src/state-guard.js` | state.json 的读写关口：只有数据目录真的是空的，才允许新建一份空白数据 |
| `server/src/state-recovery.js` | 启动前的关口：数据还不能用时停在这里，只说明原因，不碰任何持久化状态 |
| `server/src/stop-intent.js` | 听懂「停」：把一句话判成 停下 / 取消 / 重来 / 换成别的，或者都不是（纯逻辑、零 IO、不读时钟） |
| `server/src/storage-housekeeping.js` | 运行数据的**执行**层：真正删文件（路线图之外的运维需求） |
| `server/src/storage-retention.js` | 运行数据的保留策略（**纯逻辑**，零 IO |
| `server/src/store.js` | 内存态 + 落盘持久化 |
| `server/src/system-prompt.js` | 拼一个 bot 的 appendSystemPrompt |
| `server/src/task-routes.js` | 任务 HTTP 路由：鉴权接入、查询/快照与命令翻译 |
| `server/src/task-title.js` | 派活流水 → 任务标题的规范化（纯字符串处理，无 IO） |
| `server/src/tasks/attempt-ledger.js` | Attempt **账本**（纯逻辑，无 IO） |
| `server/src/tasks/claim-match.js` | 完成申请只在宿主提供的候选中选交付 |
| `server/src/tasks/condition-spec.js` | 验收条件写得够不够让机器去查 |
| `server/src/tasks/legacy-task-migration.js` | 旧 `TaskItem` → 历史的**判定与打标**（纯函数，无 IO、不读时钟） |
| `server/src/tasks/run-managed-attempt.js` | 受管执行一步：预留 → 启动 → 登记 → 调用 → 结算 |
| `server/src/tasks/task-attempt-lifecycle.js` | 执行预留的**生命周期规则**（纯逻辑：无 IO、无时钟、无随机） |
| `server/src/tasks/task-attempt.js` | AttemptResult 的构造与**严格校验**（纯逻辑） |
| `server/src/tasks/task-autonomy.js` | 任务自主推进标记：接单后是「一直干到有结果」，还是「每到关口先问我」 |
| `server/src/tasks/task-blackboard-tool.js` | 共享黑板工具：负责人与成员都能把「决定 / 约束 / 事实」写进根任务的同一块黑板 |
| `server/src/tasks/task-blackboard.js` | 根任务级「共享黑板」：全组共用的事实、约束、决定与产物（纯函数） |
| `server/src/tasks/task-bridge.js` | 受管桥接：把生产审批/升级/执行结束事件接回原 TaskRun |
| `server/src/tasks/task-budget-coordinator.js` | 根任务额度协调（B01 / B05：执行身份与生命周期） |
| `server/src/tasks/task-budget.js` | 根任务预算（纯逻辑：无 IO、无时钟、无随机） |
| `server/src/tasks/task-checkpoint.js` | checkpoint 放行的落地（账本 + 唤醒），从推进器里拆出来的一层 |
| `server/src/tasks/task-claim-admission.js` | 任务文件准入 |
| `server/src/tasks/task-commands.js` | 任务命令服务：命令身份、持久回执、阶段恢复与副作用确认的唯一入口 |
| `server/src/tasks/task-contract.js` | 持续任务的**契约常量与迁移表**（纯数据，无 IO、无状态） |
| `server/src/tasks/task-controls.js` | 任务控制：审批/输入到达、取消、改版与早到事实 |
| `server/src/tasks/task-critic-reply.js` | 从评审员的回复里读出结论 |
| `server/src/tasks/task-critic-runner.js` | 独立评审（Critic）的执行器：开一个**只读、纯内存、干净上下文**的会话跑一轮评审 |
| `server/src/tasks/task-critic-verdict.js` | 独立评审的结论校验 |
| `server/src/tasks/task-critic.js` | 独立评审（Critic）的纯判定层：要不要审、审什么、怎么解析、怎么回灌给执行者 |
| `server/src/tasks/task-dag.js` | 受控子任务 DAG：依赖规范化 / 环检测 / 依赖状态 / 上游上下文压缩（纯函数） |
| `server/src/tasks/task-expert-tool.js` | 负责人专业验收判断：只有真实部门负责人在受管验收回合可记一条 |
| `server/src/tasks/task-file-claims.js` | 派活时的文件占用声明：把「这次要动哪些文件」变成可比较的键（纯逻辑，无 IO、无时钟） |
| `server/src/tasks/task-goal.js` | 目标与验收条件的**统一校验**（纯逻辑） |
| `server/src/tasks/task-grant-reclaim.js` | 任务结束时回收**临时授权**（规格 §13.2 第⑤步 / §6.3） |
| `server/src/tasks/task-guardrails.js` | 长任务护栏（Step 3 / T6）：不可恢复错误快停 |
| `server/src/tasks/task-member-tool.js` | 成员派活工具：负责人把工作拆成持久子任务 |
| `server/src/tasks/task-mentions.js` | 负责人正文里的 @ 提及 → 持久子任务派工计划（纯逻辑，无 IO、无时钟） |
| `server/src/tasks/task-model-tier.js` | 任务难度的模型分档：一次执行该用「快 / 标准 / 强」哪一档模型（纯策略） |
| `server/src/tasks/task-next-action.js` | 下一步判定（纯函数，无 IO、无时钟、无随机） |
| `server/src/tasks/task-plan-tool.js` | 负责人**先列计划、再按计划派活**的工具 |
| `server/src/tasks/task-progress.js` | 运行结果的**分类与执行上下文校验**（纯逻辑：无 IO、无时钟） |
| `server/src/tasks/task-projection.js` | TaskRun 用户投影：客户端只看这个形状，不暴露内部字段与模型路由参数 |
| `server/src/tasks/task-prompts.js` | 任务阶段提示词与交付摘要（纯文本，无 IO） |
| `server/src/tasks/task-recovery.js` | 恢复决策（纯函数）：把一次重启/异常后的任务归入且仅归入一种恢复阶段 |
| `server/src/tasks/task-reduce.js` | TaskRun 的**归约器**（纯函数：无 IO、无时钟、无随机） |
| `server/src/tasks/task-report-tool.js` | 受管执行的**阶段报告工具**（真正注册给 SDK 的那一个） |
| `server/src/tasks/task-report.js` | 受管阶段的**报告收集**（不完成任务） |
| `server/src/tasks/task-request-owner.js` | 任务文件损坏后的请求归属 |
| `server/src/tasks/task-request-receipts.js` | 任务请求回执：首次接单前的持久去重、并发预约与崩溃恢复 |
| `server/src/tasks/task-request-result.js` | 请求终态权威读取与发布：query、lifecycle close、publisher 共用 |
| `server/src/tasks/task-result.js` | 任务成果与公开视图 |
| `server/src/tasks/task-run-factory.js` | TaskRun 的工厂与接单意图解析（纯逻辑） |
| `server/src/tasks/task-run-query.js` | TaskRun 的同步查询索引，磁盘是事实源，内存只复用已校验的记录 |
| `server/src/tasks/task-run-store.js` | TaskRun **独立持久存储** |
| `server/src/tasks/task-runtime.js` | 推进器的运行器接线：把 PiRunner 的受管执行接到推进器上 |
| `server/src/tasks/task-scan-guard.js` | 有文件读不出来的任务：停住它自己，文件恢复后自动接着跑 |
| `server/src/tasks/task-stall.js` | 停滞记账：一件事是在推进，还是在原地打转 |
| `server/src/tasks/task-subtasks.js` | 子任务：负责人把工作派给成员时创建的持久 TaskRun |
| `server/src/tasks/task-supervisor.js` | 负责人持续推进器：事件驱动的内部推进、子任务调度与恢复 |
| `server/src/tasks/task-transport.js` | TaskRun 传输 DTO（只做形状转换，不持状态机） |
| `server/src/tasks/task-verification.js` | 可信验收（纯逻辑 + 显式注入的文件访问） |
| `server/src/tasks/task-waterfall.js` | 集群全景投影（纯逻辑，零 IO）：时间线 + Token/费用 + C1–C4 状态徽章的聚合 |
| `server/src/tasks/task-worker-pool.js` | 成员分身池的纯调度逻辑：配额、并发上限、泳道键、真实执行者还原 |
| `server/src/tasks/task-worktree-closed.js` | 独立工作树关着时（`ORBIS_TASK_WORKTREE=off`）用的管理器：不开新树，只给开着时留下的树收口 |
| `server/src/tasks/task-worktree-policy.js` | Worktree 隔离的纯策略：要不要开、开在哪、分支叫什么、什么时候才算「互不干扰」 |
| `server/src/tasks/task-worktree.js` | Worktree 生命周期执行层：准备 / 合入 / 清理 / 扫尾 |
| `server/src/team-delegation-route.js` | 团队成员派活路由与校验（从 `tools.js` 拆出：共享校验 + 主控汇总登记 + 团队群直达） |
| `server/src/text-tokens.js` | 一个 UTF-16 码元算多少 token：中日韩文字和全角字符按 1，其余 4 个算 1 |
| `server/src/tls.js` | 自己签一张证书 —— 局域网里没有可信 CA，HTTPS 只能这么来 |
| `server/src/tool-approval-summary.js` | 审批卡摘要 |
| `server/src/tools.js` | bot 的工具集 |
| `server/src/transcript-budget.js` | 把一段群聊记录裁到指定的**字符预算**内（纯函数，无 IO） |
| `server/src/turn-continuation.js` | 回合收尾判定（纯函数，无 IO）：这一轮是「真的做完 / 真的需要用户」， |
| `server/src/unread.js` | 房间未读数的**单一真源**（纯逻辑：无 IO、无时钟、不读 store） |
| `server/src/update-check.js` | 版本比较与"有没有新版本"的判定（纯函数，无网络、无 IO） |
| `server/src/update-checker.js` | 检查有没有新版本（唯一会发网络请求的一层） |
| `server/src/upload-sessions.js` | 分片上传：大文件不再一次性塞进内存 |
| `server/src/user-dirs.js` | 用户数据目录的**纯计算**（不建目录、不读盘、无模块级副作用） |
| `server/src/util.js` | (无文件头说明) |
| `server/src/version.js` | 服务端版本：唯一来源是 package.json |
| `server/src/watchdog.js` | 心跳看门狗：让"我还活着"这件事可观测，让"卡死了"这件事被发现 |
| `server/src/web.js` | 联网：搜索 + 抓网页 |
| `server/src/work-intent.js` | 听懂正忙时的一句话：在问什么、有没有提要求、还是只是一句反应（纯逻辑、零 IO、不读时钟） |
| `server/src/worktree-writes.js` | 跟踪 Git 把子任务文件写回主目录的过程 |
| `server/src/ws-delta-coalescer.js` | WS 流式增量合并器（v2.1.4 手机端省流） |
| `server/src/ws-presence.js` | WS 投递策略：远程客户端「要不要这一帧」的纯判定（v2.1.4 手机端省流） |
| `server/src/ws.js` | WebSocket 通道：手机 App 的长连接 |

### 客户端 `app/lib`（308 个文件）

| 文件 | 职责 |
|---|---|
| `app/lib/api.dart` | 响应体超过这个大小就丢给 isolate 解码：UTF-8 + JSON 在主线程做会把帧卡住 |
| `app/lib/app_log.dart` | 应用自身的错误日志 |
| `app/lib/app_state.dart` | 全局状态：连接、房间、消息、流式输出 |
| `app/lib/appearance_save_controller.dart` | 单次外观写入的固定快照 |
| `app/lib/attachment_deletions.dart` | 按服务连接保存删除事件与快照版本，阻止旧消息重新带回已删除附件 |
| `app/lib/attachment_external_open.dart` | 一次附件打开的状态 |
| `app/lib/attachment_preview_request.dart` | 站内文本阅读支持的扩展名（代码 / 配置 / 表格都按纯文本读） |
| `app/lib/avatar_appearance.dart` | 仅接受完整的 #RRGGBB |
| `app/lib/badge_summary.dart` | 一次角标汇总：未读消息 + 待审批 + 待用户拍板的任务 |
| `app/lib/bot_appearance_save.dart` | 外观保存绑定到原连接 |
| `app/lib/bot_copy.dart` | 从其他空间复制 Bot：读那边有哪些，把改好的内容交给现在这个空间新建 |
| `app/lib/bot_model_selection.dart` | 将模型写入队列绑定到原服务端和 Bot，成功响应只回写仍相同的连接 |
| `app/lib/bot_roster.dart` | 花名册快照、推送与单次保存回执分开处理，既防止旧读取回滚，也避免误报保存失败 |
| `app/lib/bot_thinking_levels.dart` | Bot 能选哪几档思考，由它用的模型决定 |
| `app/lib/browser_navigation.dart` | 网络主框架地址的比较键 |
| `app/lib/browser_pane_state.dart` | 展示栏状态、完整导航历史与多栏活动顺序 |
| `app/lib/browser_platform_policy.dart` | 桌面展示栏的网页导航与原生资源限制 |
| `app/lib/chat_input_action.dart` | 桌面回车由快捷键区分发送和换行 |
| `app/lib/chat_layout.dart` | 聊天栏宽度超过这个值就进入「宽屏」：内容列按比例扩展、左右均分留白 |
| `app/lib/chat_link_resolver.dart` | 聊天里一条链接的解析结果 |
| `app/lib/chat_scroll_follow.dart` | 聊天列表的追底调度 |
| `app/lib/chat_window.dart` | 聊天列表现在挂着哪一段 |
| `app/lib/clipboard_image_macos.dart` | 检查图片是否带有完整的 PNG 文件签名 |
| `app/lib/clipboard_image.dart` | 剪贴板图片的文件名、内容和可选临时路径 |
| `app/lib/connections_controller.dart` | 连接列表与操作请求 |
| `app/lib/connections_draft.dart` | 验证表单草稿并生成增量配置 |
| `app/lib/connections_filters.dart` | 非空凭据只提交新增值 |
| `app/lib/connections_models.dart` | 连接目录提供的接入入口 |
| `app/lib/decision_mode.dart` | 快速决策（Jev）的接入方式 |
| `app/lib/desktop_pane_layout.dart` | 桌面栏宽分配：压缩偏好宽度，空间不足时将已打开的右栏并排浮层展示 |
| `app/lib/desktop_shortcuts.dart` | 桌面端快捷键：按**系统习惯**绑定，不要硬编码 Ctrl |
| `app/lib/desktop_tray.dart` | 点窗口关闭按钮时该做什么 |
| `app/lib/discovery.dart` | 局域网发现：喊一嗓子，服务端应答，于是手机能"看到附近的电脑" |
| `app/lib/error_text.dart` | 把任意异常转成当前语言下的可读文案 |
| `app/lib/extension_activity.dart` | (无文件头说明) |
| `app/lib/extensions_api.dart` | 扩展中心的用户操作只走主服务，所有写请求均在发起时申请单次凭据 |
| `app/lib/extensions_controller.dart` | 扩展状态、动作等待清单与合并通知 |
| `app/lib/extensions_models.dart` | 扩展管理和批准卡的只读投影 |
| `app/lib/frame_log.dart` | 帧耗时采样 —— 只在启动时带了环境变量 `ORBIS_FRAME_LOG=<文件路径>` 才工作 |
| `app/lib/grant_view.dart` | 授权记录的展示口径（纯逻辑，无网络、无 Widget） |
| `app/lib/highlight.dart` | 代码高亮：一个够用就好的小分词器 |
| `app/lib/html_preview_document.dart` | (无文件头说明) |
| `app/lib/html_preview_environment.dart` | 有界等待原生资源 |
| `app/lib/html_preview_loader.dart` | HTML 扩展名或附件 MIME 命中时提供网页预览，不通过内容嗅探执行其他文件 |
| `app/lib/html_preview_platform_policy.dart` | 内部预览只承载宿主创建的空白页和隔离文档，不导航到网络或文件地址 |
| `app/lib/ime_guard.dart` | 输入法组词状态判断 —— 中文/日文/韩文用户按回车时到底是"选候选词"还是"提交" |
| `app/lib/l10n/app_strings.dart` | 支持的语言 |
| `app/lib/l10n/l10n.dart` | 语言偏好：内存态 + 落盘 |
| `app/lib/l10n/strings/area.dart` | 文案按区域拆分，每个区域一个文件、中英同放 |
| `app/lib/l10n/strings/avatar.dart` | (无文件头说明) |
| `app/lib/l10n/strings/chat.dart` | (无文件头说明) |
| `app/lib/l10n/strings/common.dart` | (无文件头说明) |
| `app/lib/l10n/strings/desktop.dart` | (无文件头说明) |
| `app/lib/l10n/strings/errors.dart` | (无文件头说明) |
| `app/lib/l10n/strings/extension_cards.dart` | (无文件头说明) |
| `app/lib/l10n/strings/extension_events.dart` | (无文件头说明) |
| `app/lib/l10n/strings/extensions.dart` | 扩展中心的安装、配置与管理 |
| `app/lib/l10n/strings/model.dart` | (无文件头说明) |
| `app/lib/l10n/strings/onboarding.dart` | (无文件头说明) |
| `app/lib/l10n/strings/panel.dart` | (无文件头说明) |
| `app/lib/l10n/strings/panel2.dart` | (无文件头说明) |
| `app/lib/l10n/strings/privacy.dart` | 请求脱敏设置与本地演示 |
| `app/lib/l10n/strings/registry.dart` | 全部区域 |
| `app/lib/l10n/strings/room.dart` | (无文件头说明) |
| `app/lib/l10n/strings/settings.dart` | (无文件头说明) |
| `app/lib/l10n/strings/settings2.dart` | (无文件头说明) |
| `app/lib/l10n/strings/spaces.dart` | 空间：名字、状态、连不上的原因和提醒 |
| `app/lib/library_dedup.dart` | 资料库里的一条「逻辑文件」：一个最新版 + 它包含的所有历史 id |
| `app/lib/main.dart` | 开发用：`--dart-define=ORBIS_URL=http://127.0.0.1:8787 --dart-define=ORBIS_TOKEN=test-token` |
| `app/lib/markdown_inline.dart` | 行内内容的可见文字、类型，以及显式链接的目标 |
| `app/lib/memory_requests.dart` | 一个会话的记忆：用户自己写的一段，自动整理的一段 |
| `app/lib/message_history.dart` | 会话消息的加载：最近一页、往上翻、跳到很久以前的某一条 |
| `app/lib/message_snapshot_merge.dart` | 合并房间消息的 HTTP 快照与请求期间收到的 WebSocket 更新 |
| `app/lib/mobile_alert.dart` | /// 审批 / 需要用户拍板 → true（更醒目的视觉 + 更长的自动收起时间） |
| `app/lib/model_display.dart` | 精简且可区分模型组的模型展示信息 |
| `app/lib/model_group_capacity.dart` | 模型容量输入 |
| `app/lib/model_presets.dart` | 常见模型服务商预设与发现模型排序逻辑（纯逻辑，无 Flutter 依赖） |
| `app/lib/model_selection_save.dart` | 同一服务连接与 Bot 共用写入队列 |
| `app/lib/models.dart` | 协议数据模型：与 server/src/*.js 一一对应 |
| `app/lib/motion.dart` | 全局动效 token |
| `app/lib/native.dart` | 调用 Android 原生能力：常驻前台服务 + 电池优化白名单 |
| `app/lib/notify.dart` | 本地通知：机器人干完活时推给你，不用一直盯着 App |
| `app/lib/onboarding_model.dart` | 首次授权页的**归类与判定**（纯逻辑，无网络、无 Widget） |
| `app/lib/open_file.dart` | 附件文件名 → 安全的**单段**文件名（纯函数，可单测） |
| `app/lib/overlay_focus_keeper.dart` | 浮层开合时搬运焦点 |
| `app/lib/pair_request.dart` | 连接请求（"附近的电脑"那条路） |
| `app/lib/pairing_info.dart` | 配对码和设备列表并行读取，独立报告错误，过期请求不影响当前主机 |
| `app/lib/paste_paths.dart` | macOS `autofs` 目录前缀：对其调用 `existsSync()` 可能触发内核阻塞等待，必须跳过 |
| `app/lib/pending_decisions.dart` | /// 这条审批卡在服务端还有效吗？ |
| `app/lib/pick_folder.dart` | 让用户在这台电脑上选一个文件夹 |
| `app/lib/pinned_http.dart` | 证书指纹固定（certificate pinning） |
| `app/lib/platform.dart` | 运行环境判断 |
| `app/lib/private_login_api.dart` | 网站登录仅限已认证的当前连接 |
| `app/lib/progress_messages.dart` | 只有明确的完成结果才表示成功或失败 |
| `app/lib/reaction_palette.dart` | 表态的情绪档位（与服务端 reactions.js 的 MOOD_TABLE 一致） |
| `app/lib/reconnect_sweep.dart` | 重连之后，哪些房间的本地消息需要重新拉一次 |
| `app/lib/request_outbox.dart` | 请求 outbox：保存完整不可变请求信封与所属服务，支持原操作重传 |
| `app/lib/room_activity.dart` | 房间预览与活动排序，兼容仅广播消息 ID 的旧服务端 |
| `app/lib/room_drafts.dart` | 没发出去的草稿：按会话存取并落盘，带凭据的只放内存 |
| `app/lib/save_file.dart` | 把附件存到用户选的位置 |
| `app/lib/scope.dart` | 用 InheritedNotifier 把 AppState 发给整棵树，避免引 provider 依赖 |
| `app/lib/screens/bot_copy_form.dart` | 从其他空间复制 Bot 的第二页：照源填好，看过、改好再新建 |
| `app/lib/screens/bot_copy_screen.dart` | 从其他空间复制 Bot 的第一页：按空间列出别处的 Bot，挑一个去看和改 |
| `app/lib/screens/bots_screen.dart` | (无文件头说明) |
| `app/lib/screens/chat_screen.dart` | (无文件头说明) |
| `app/lib/screens/home_shell.dart` | 外层容器：宽屏左右分栏（左边会话列表 + 右边对话），窄屏走原来的单页导航 |
| `app/lib/screens/host_connect_screen.dart` | 桌面端专用：本机服务端连不上时的兜底页 |
| `app/lib/screens/migration_gate.dart` | 「数据还没迁移」的阻断页 |
| `app/lib/screens/pair_screen.dart` | 手机配对入口，支持扫码、附近电脑批准和手动连接 |
| `app/lib/screens/rooms_screen.dart` | /// 宽屏分栏里当左栏用：点会话不跳页，交给 onSelect |
| `app/lib/screens/scan_camera.dart` | 扫码页传入外部控制器时，mobile_scanner 不负责监听应用生命周期 |
| `app/lib/screens/scan_screen.dart` | 扫出来的配对信息 |
| `app/lib/screens/settings_screen.dart` | 设置页 |
| `app/lib/screens/space_unavailable_screen.dart` | 「这个空间暂时进不去」的说明页：写清原因，给出修好它和回个人空间的办法 |
| `app/lib/screens/state_recovery_screen.dart` | 「数据文件用不了」的说明页 |
| `app/lib/server_connection.dart` | 换机只在目标 /api/state 认证和结构验证完成后切换，不提前覆盖旧连接 |
| `app/lib/server_socket.dart` | 每次建立实时连接只使用当前服务的证书和凭据 |
| `app/lib/server/health_client.dart` | 启动器和端口探测共用的健康检查请求，统一超时、正文上限和连接清理 |
| `app/lib/server/health.dart` | 健康响应正文的原始字节上限 |
| `app/lib/server/launcher.dart` | 本机服务端启动编排 |
| `app/lib/server/local_token.dart` | 读取服务端每次启动生成的本机 token |
| `app/lib/server/locate.dart` | 路径与运行时查找：服务端入口、node、npm、端口探活 |
| `app/lib/server/options.dart` | 本机服务端的启动参数与结果类型 |
| `app/lib/server/port_picker.dart` | 偏好端口被占用时，桌面端自己挑一个空闲端口 |
| `app/lib/server/server_log.dart` | 服务端日志文件的读写封装 |
| `app/lib/server/spawn_posix.dart` | POSIX 服务端启动脚本：独立进程组运行，日志直连文件后释放辅助进程 |
| `app/lib/server/state_problem.dart` | 恢复模式：数据目录里有东西，但 `state.json` 用不了（`/health` 的 `stateProblem`） |
| `app/lib/server/supervisor.dart` | 启动本机服务端，并让它独立于 App 运行 |
| `app/lib/settings_writer.dart` | 设置请求只接收当前主机的应答，写入确认后直接更新相应字段 |
| `app/lib/space_actions.dart` | 空间的动作：进不去时电脑上能做什么，以及动作进行中按钮变灰、失败写出原因 |
| `app/lib/space_connection.dart` | 当前在哪个空间：切换、记住选择、连不上时的原因，以及别的空间的提醒点开去哪儿 |
| `app/lib/space_labels.dart` | 空间在界面上怎么称呼：名字、状态和连不上的原因，列表、说明页和通知共用 |
| `app/lib/space_route.dart` | 通知点开去哪儿：`space:<编号>:<会话或扩展>` |
| `app/lib/spaces_api.dart` | 空间接口：读清单谁都能用，其余只有运行 Orbis 的电脑能用 |
| `app/lib/spaces_controller.dart` | 主机上有哪些空间：清单、管理动作，以及别的空间有新的待批准时提醒一声 |
| `app/lib/spaces_models.dart` | 空间清单的数据：回包逐项核对，坏掉的条目丢掉，不认识的状态不当成能用 |
| `app/lib/task_bot_name.dart` | 任务面板里的「这是谁」统一从这一处解析 |
| `app/lib/task_kanban_model.dart` | 任务看板的**归类纯逻辑**（W5a） |
| `app/lib/task_run_api.dart` | TaskRun HTTP API：只封装协议，不持状态 |
| `app/lib/task_run_children.dart` | 子任务进度和版本向量 |
| `app/lib/task_run_controller.dart` | TaskRun 控制器：绑定服务身份与连接代次，合并快照/增量，执行任务级命令 |
| `app/lib/task_run_merge.dart` | TaskRun 纯合并：拒绝旧回包、检测缺口、按权威快照恢复 |
| `app/lib/task_run_models.dart` | TaskRun 用户投影模型（独立于旧 TaskItem） |
| `app/lib/task_run_waterfall_models.dart` | C5：集群全景的模型（详情接口 `GET /api/task-runs/:id` 才下发） |
| `app/lib/taskbar_badge.dart` | 与原生通道同名（Windows: flutter_window.cpp / macOS: MainFlutterWindow.swift） |
| `app/lib/text_utils.dart` | 把 Markdown 压成纯文本，给「列表预览 / 通知 / 单行摘要」这类地方用 |
| `app/lib/theme_colors.dart` | 中性表面和文字不随 Bot 的个性色变化 |
| `app/lib/theme_mode.dart` | 界面明暗模式 |
| `app/lib/theme.dart` | 双栏布局和会话跳转共用的逻辑像素宽度阈值 |
| `app/lib/token_count.dart` | 把带单位的写法换算成 tokens |
| `app/lib/typing_restore.dart` | (无文件头说明) |
| `app/lib/update_info.dart` | 更新检查的**纯逻辑**部分：解析服务端返回、判断是否值得提示 |
| `app/lib/update_installer.dart` | 更新包下载、落盘与 Windows 安装程序拉起（与 UI 解耦，便于单测） |
| `app/lib/update_poller.dart` | 更新检查调度器：启动时延后检查一次（按条件弹窗），之后定期静默复查 |
| `app/lib/widgets/activity_monitor.dart` | 输入框左上角的「谁在干活」轮播 |
| `app/lib/widgets/anchored_menu.dart` | 浮层里的一项：比 FloatingMenuEntry 多一个副标题 |
| `app/lib/widgets/app_logo.dart` | 应用图标（黑洞） |
| `app/lib/widgets/appear_once.dart` | 消息「第一次上屏」的入场动画（240ms / 8px 上浮） |
| `app/lib/widgets/approval_card.dart` | 「要动手了，批不批」卡片 |
| `app/lib/widgets/ask_card.dart` | 「要用户拿个主意」的卡片 |
| `app/lib/widgets/attachment_actions.dart` | 完整下载原附件并交给系统程序，反馈不包含附件地址 |
| `app/lib/widgets/attachment_preview_content.dart` | 附件的阅读内容 |
| `app/lib/widgets/attachment_preview_router.dart` | 附件正文与展示按钮共用入口，按真实栏宽选择侧栏或二级预览 |
| `app/lib/widgets/attachment_preview_scope.dart` | 附件入口使用的实际布局能力 |
| `app/lib/widgets/attachment_preview_surface.dart` | 可用宽度不足时使用独立二级阅读页，不改变已打开的会话详情栏 |
| `app/lib/widgets/attachment_view.dart` | 消息里的附件：**独立成块**（不再塞进聊天气泡里） |
| `app/lib/widgets/automation_sheet.dart` | 定时任务面板：列出这个会话的定时任务，能加、能停、能立刻跑一次、能删 |
| `app/lib/widgets/avatar_appearance_choices.dart` | 共用颜色选择器 |
| `app/lib/widgets/avatar_appearance_picker.dart` | 外观草稿选择器 |
| `app/lib/widgets/avatar_character_painter.dart` | 柔软几何角色：同色侧面、宽过渡明暗、平行胶囊眼与微表情 |
| `app/lib/widgets/avatar_character.dart` | 角色轮廓与面部参数 |
| `app/lib/widgets/avatar_life.dart` | 头像"活着"那部分需要的全局状态 |
| `app/lib/widgets/avatar_projection.dart` | 归一化头像平面的透视投影 |
| `app/lib/widgets/avatar_solid.dart` | 连续侧壁的数据：顶点色连接表面，同向实体覆盖消除内部共享边的抗锯齿接缝 |
| `app/lib/widgets/avatar.dart` | 兼容头像入口，使用统一角色绘制并保留可访问名称 |
| `app/lib/widgets/blob_avatar.dart` | 角色头像宿主，协调交互、动画及独立绘制模块 |
| `app/lib/widgets/bot_add_button.dart` | 成员页右上角的「+」：新建一个 Bot，或者从其他空间复制 |
| `app/lib/widgets/bot_appearance_controls.dart` | 形象与颜色的即时选择入口 |
| `app/lib/widgets/bot_appearance_feedback.dart` | 外观选择的保存进度、结果和重试入口 |
| `app/lib/widgets/bot_appearance_section.dart` | 将外观选择绑定到当前服务和 Bot 的共享保存队列 |
| `app/lib/widgets/bot_delete_confirm.dart` | 删除助手前的二次确认 |
| `app/lib/widgets/bot_run_section.dart` | 「运行参数」—— 面板的「详情」页里那一段：这个会话到底用谁、用什么模型、 |
| `app/lib/widgets/browser_pane.dart` | 展示栏的网页与文档阅读界面 |
| `app/lib/widgets/changed_files.dart` | 一轮回复下面那一行「改了哪些文件」 |
| `app/lib/widgets/chat_mode_switch.dart` | 群聊模式的两段切换器：`lead`（负责人统筹）↔ `open`（全员群聊） |
| `app/lib/widgets/chat_search_hits.dart` | 侧栏搜索的「聊天内容」：在全部聊天记录里找，新的在前，点一下打开会话并跳到那条 |
| `app/lib/widgets/chief_summary_card.dart` | 主控总汇总的右上角浮窗（规格 `docs/SPEC-CHIEF-SUMMARY.md` §4） |
| `app/lib/widgets/composer_palette.dart` | 光标前是否正在输入 `@成员` 触发词 |
| `app/lib/widgets/composer_paste_menu.dart` | 输入框右键 / 长按菜单：始终给一个「粘贴」，并统一走支持粘图的回调 |
| `app/lib/widgets/confirmation_card.dart` | 确认卡片：不可撤销动作 / 高危动作 / 权限申请 |
| `app/lib/widgets/connections_cards.dart` | 验证状态的文案 key |
| `app/lib/widgets/connections_detail.dart` | 验证状态的文案 key |
| `app/lib/widgets/connections_editor.dart` | 连接配置表单 |
| `app/lib/widgets/connections_import.dart` | 本机连接选择与导入结果，凭据值不进入界面 |
| `app/lib/widgets/connections_section.dart` | 应用目录、已配置连接与管理入口 |
| `app/lib/widgets/context_chip.dart` | 会话头部那个「上下文 42%」的小圆环 |
| `app/lib/widgets/conversation_people.dart` | 会话系统行的人员摘要 |
| `app/lib/widgets/create_group_dialog.dart` | 「新建群」对话框 |
| `app/lib/widgets/decision_section.dart` | 设置里的「快速决策」区块 |
| `app/lib/widgets/default_model_picker.dart` | 配好模型组之后让用户挑一个默认模型 |
| `app/lib/widgets/desktop_approval_section.dart` | 设置里「这台电脑上的批准与操作」面板（系统标签页，和授权面板同页） |
| `app/lib/widgets/desktop_window_frame.dart` | 页面保持全尺寸，只在控制角绘制窗口操作 |
| `app/lib/widgets/diagnostics_sheet.dart` | 后台诊断日志面板（Mac 实机 UX-4） |
| `app/lib/widgets/empty_note.dart` | 列表里什么都没有时，中间那块图标加两行字 |
| `app/lib/widgets/extension_access.dart` | 共享的权限说明、确认窗口和安装流程 |
| `app/lib/widgets/extension_action_card.dart` | 聊天和扩展历史共用的批准卡 |
| `app/lib/widgets/extension_action_preview.dart` | 只从动作台账读取审批时的文件副本 |
| `app/lib/widgets/extension_detail.dart` | 扩展详情使用一套保存操作 |
| `app/lib/widgets/extension_settings.dart` | 扩展设置在本机保留草稿 |
| `app/lib/widgets/extensions_section.dart` | 响应式扩展中心 |
| `app/lib/widgets/floating_menu.dart` | 悬浮菜单里的一项 |
| `app/lib/widgets/gate_page.dart` | 进主界面之前的说明页骨架：图标 + 标题，下面是各页自己的内容（迁移、数据恢复共用） |
| `app/lib/widgets/grant_audit_table.dart` | 判定记录表 |
| `app/lib/widgets/grants_section.dart` | 授权面板（设置在「系统」标签页里） |
| `app/lib/widgets/group_limits_section.dart` | 设置里的「群聊轮次」区块 |
| `app/lib/widgets/history_edge_row.dart` | 消息列表最上面那一行：上面还有、正在取、没取到、到头了 |
| `app/lib/widgets/html_attachment_preview.dart` | HTML 附件的加载、预览和源码切换 |
| `app/lib/widgets/kanban_lessons_strip.dart` | 任务看板顶部的待确认经验折叠审阅条（默认收起为 1 行，0 条时占 0 像素） |
| `app/lib/widgets/kanban_unreadable_strip.dart` | 任务看板顶部的提示：有任务自己的文件读不出来，没有卡片可以写原因（没有时占 0 像素） |
| `app/lib/widgets/language_card.dart` | 设置页的语言切换：点一下立即生效并落盘 |
| `app/lib/widgets/lesson_actions_dialog.dart` | 经验编辑与「转为技能」共用对话框（看板折叠条与设置页经验中心复用） |
| `app/lib/widgets/lesson_adoption_banner.dart` | 候选经验「一键采纳」卡（C5） |
| `app/lib/widgets/lessons_section.dart` | 经验中心的筛选、查阅和采纳操作 |
| `app/lib/widgets/local_capabilities_section.dart` | 「本机已装」区块：把用户在终端 pi 里已经装好的东西一键导进来 |
| `app/lib/widgets/log_section.dart` | 设置里的「日志」：告诉用户日志在哪、一键打开目录 |
| `app/lib/widgets/main_bot_mark.dart` | 主助手的 Orbis 星环 |
| `app/lib/widgets/mcp_section.dart` | 兼容已有 MCP 面板入口，统一展示应用连接中心 |
| `app/lib/widgets/md_quote.dart` | 带独立复制入口的引用正文 |
| `app/lib/widgets/md_text.dart` | Markdown 渲染（面向 agent 输出，流式友好） |
| `app/lib/widgets/memory_tab.dart` | 会话右侧「记忆」页：你写的一段、自动整理的一段，各改各的 |
| `app/lib/widgets/message_actions.dart` | 长按消息 → 底部操作面板 |
| `app/lib/widgets/message_anchor_rail.dart` | 聊天区右侧的滑轮式滚动条（可拖拽） |
| `app/lib/widgets/message_cards.dart` | (无文件头说明) |
| `app/lib/widgets/mobile_alert_popup.dart` | /// 测试用：强制按移动端渲染（避免依赖真实平台） |
| `app/lib/widgets/mobile_connect_section.dart` | 手机端「连接」页：我连的是哪台电脑 / 是不是加密 / 怎么换一台 |
| `app/lib/widgets/mobile_main_bot.dart` | 手机主控是会话列表首行，随列表滚动，不覆盖服务端的隐藏与置顶偏好 |
| `app/lib/widgets/model_capacity_fields.dart` | 模型卡片只展示和回传输入 |
| `app/lib/widgets/model_editor_directory.dart` | 模型组编辑器的目录和工作区 |
| `app/lib/widgets/model_editor_fields.dart` | 模型连接与容量编辑共用的标签和输入区，必填字段和可选字段保持同一基线 |
| `app/lib/widgets/model_group_editor.dart` | 设置里的「模型组」区块 |
| `app/lib/widgets/model_picker_field.dart` | 给 bot 选模型 —— 精简分组辨识展示卡片 + 可展开原始编辑与列表挑选 |
| `app/lib/widgets/model_preset_strip.dart` | 可复用的服务商预设选择条（首次引导与设置页新增模型组共用） |
| `app/lib/widgets/model_setup_gate.dart` | 没有任何模型组时的一站式首次配 Key 引导页 |
| `app/lib/widgets/msg_quote_strip.dart` | 气泡上方的引用条：这条消息在回应谁、回应的是哪句话 |
| `app/lib/widgets/msg_ref_chip.dart` | 展示私信接收方与往来数量，点击打开只读会话查看器 |
| `app/lib/widgets/new_session_dialog.dart` | 「开新会话」：先选记忆留着还是一起忘掉 |
| `app/lib/widgets/no_scrollbar.dart` | 不画滚动条（滚动本身照常可用） |
| `app/lib/widgets/offline_html_view.dart` | 仅加载宿主生成的离线文档 |
| `app/lib/widgets/pair_nearby.dart` | 附近的电脑：列表 + 搜索/重新搜索 |
| `app/lib/widgets/pair_request_dialog.dart` | 弹在电脑上的"这台手机想连接，允许吗" |
| `app/lib/widgets/pair_request_prompt.dart` | 有手机请求连接时，在电脑上弹窗让人点允许或拒绝 |
| `app/lib/widgets/pairing_qr.dart` | 桌面配对二维码 |
| `app/lib/widgets/pairing_refresh.dart` | 配对时效与刷新操作 |
| `app/lib/widgets/permission_setup_gate.dart` | 首次授权页（规格 §13.2） |
| `app/lib/widgets/privacy_demo.dart` | 离线演示只有固定样例，不接收聊天、凭据或请求接口 |
| `app/lib/widgets/privacy_section.dart` | 只修改服务端明确支持的请求脱敏设置，演示使用独立的本地状态 |
| `app/lib/widgets/private_login.dart` | 单次网站登录入口独立于聊天和演示，账号密码不会进入设置草稿 |
| `app/lib/widgets/progress_notice.dart` | 聚合展示部门进度回执，点击查看完整回执明细 |
| `app/lib/widgets/reaction_bar.dart` | 把稳定 actorId 解析成当前显示名（Bot 改名后实时生效） |
| `app/lib/widgets/room_library.dart` | 「资料库」：这个会话里出现过的**所有附件**，按"谁给的"分两组 |
| `app/lib/widgets/room_panel.dart` | 点聊天顶部的胶囊 → 从右边滑出来的面板 |
| `app/lib/widgets/room_pending_banner.dart` | 检测单个会话是否存在待用户确认 / 审批 / 回复的阻塞项 |
| `app/lib/widgets/room_task_panel.dart` | 右侧面板里的任务区：这个会话当前的根任务与跟进情况 |
| `app/lib/widgets/server_config_section.dart` | 设置里的「本机服务端」：查看并修改启动配置 |
| `app/lib/widgets/settings_appearance.dart` | 用两张小型界面样例选择明暗模式，和主窗口的切换按钮共用偏好 |
| `app/lib/widgets/settings_devices.dart` | 退出连接、移除设备、丢弃草稿都需要明确选择，返回或点遮罩保留现状 |
| `app/lib/widgets/settings_form_actions.dart` | 表单和快捷键共用相同的保存入口 |
| `app/lib/widgets/settings_layout.dart` | 分区和页签固定在滚动内容之外，调整窗口时保留同一棵表单 |
| `app/lib/widgets/settings_list_toolbar.dart` | 设置列表的搜索与筛选栏 |
| `app/lib/widgets/settings_navigation.dart` | 一处声明分区与可直接访问的页面，侧栏、子导航和搜索使用同一份入口 |
| `app/lib/widgets/settings_pairing_panel.dart` | 设置连接页的宿主配对面板，展示局域网地址和有效期内的六位码 |
| `app/lib/widgets/settings_panel.dart` | 设置区块的公共表面 |
| `app/lib/widgets/settings_style.dart` | 设置工作区的表面、文字和控件规格 |
| `app/lib/widgets/site_setup.dart` | 网站接入表单 |
| `app/lib/widgets/sites_section.dart` | 系统接入面板（设置里的「系统接入」标签页） |
| `app/lib/widgets/skeleton.dart` | 骨架屏：加载时给形状，不要留白 |
| `app/lib/widgets/skill_inspector.dart` | 技能的阅读、编辑和草稿预览共用一个面板，保持列表位置和编辑选区 |
| `app/lib/widgets/skills_library.dart` | 技能库面板（设置在「技能」标签页里） |
| `app/lib/widgets/space_form.dart` | 新建空间和改名的对话框 |
| `app/lib/widgets/space_switcher.dart` | 左上角的空间入口：写着现在在哪个空间，点开换到别的空间 |
| `app/lib/widgets/spaces_section.dart` | 设置里的「空间」页：新建、改名、启停、恢复和「允许运行命令」 |
| `app/lib/widgets/streaming_markdown_view.dart` | 自适应流式追字渲染器： |
| `app/lib/widgets/task_board.dart` | 房间顶栏的「任务」浮层 —— **只读 TaskRun，不再有旧的 TaskItem 双轨 |
| `app/lib/widgets/task_kanban.dart` | 全局任务看板（W5b）：四列 + 顶部统计 + 「只看等我的」+ 成员过滤 |
| `app/lib/widgets/task_run_card.dart` | TaskRun 状态卡与详情：只展示状态与回调，不持状态机 |
| `app/lib/widgets/task_run_sheet.dart` | TaskRun 详情页：状态、预算、缺项与任务级控制 |
| `app/lib/widgets/task_waterfall_section.dart` | 集群全景：Token/费用仪表盘 + 子任务瀑布流 + 共享黑板（C5） |
| `app/lib/widgets/teach_dialog.dart` | 「教它做一项任务」对话框 |
| `app/lib/widgets/theme_toggle_button.dart` | 明暗模式切换按钮：一圈渐变环 + 旋转的日月图标 |
| `app/lib/widgets/thinking_shimmer.dart` | 轻量级 Grok 风格思考流光：单层线性渐变 ShaderMask，零离屏模糊 |
| `app/lib/widgets/thinking_slider.dart` | 粒子物理参数（确定性种子，避免每帧随机分配） |
| `app/lib/widgets/toast.dart` | 轻提示（toast）—— 悬浮在窗口右上角，不占布局、不挡输入 |
| `app/lib/widgets/tool_steps.dart` | 工具调用状态：默认只显示运行中提示 |
| `app/lib/widgets/update_banner.dart` | 左侧栏顶部的常驻更新提示条 |
| `app/lib/widgets/update_check_button.dart` | 「检查更新」按钮：手动问一次有没有新版本，有就走和首页一样的更新流程 |
| `app/lib/widgets/update_prompt.dart` | 更新提示：问用户要不要下载，确认后才真正开始下载 |
| `app/lib/widgets/user_msg_error_hint.dart` | 用户气泡下方的失败提示 |
| `app/lib/widgets/user_name_section.dart` | 设置里的「我是谁」 |
| `app/lib/widgets/window_buttons.dart` | 角落中的轻量控制簇 |
| `app/lib/widgets/window_escape_guard.dart` | 窗口逃生口：`Esc` 关最上面一层，`Ctrl/⌘ + Shift + Q` 退出应用 |
| `app/lib/widgets/window_resize_overlay.dart` | 算出"拖动之后窗口该是哪块矩形"（逻辑像素） |
| `app/lib/widgets/window_title_bar.dart` | 窗口缩放组件与几何计算的公共导出 |
| `app/lib/window_actions.dart` | 窗口状态与原生动作端口 |
| `app/lib/window_chrome.dart` | 整个窗口共用同一动作控制器与平台布局 |
| `app/lib/window_escape.dart` | 窗口的**逃生口**（规格 `spec-intent-and-habits-v1.md` §2 第 3 条） |
| `app/lib/window_state.dart` | 窗口位置/大小记忆 |
| `app/lib/ws_frame.dart` | 共享 WS 帧解码：直连文本帧、relay 二进制 UTF-8 JSON 都接受 |
| `app/lib/ws_presence.dart` | 手机端 / 桌面端的「可见性」口径（与服务端 `ws-presence.js` 配对） |

> 其中 30 个文件还没有文件头说明（表格里写 "（无文件头说明）"）：给它们补一句 `/** … */`（Dart 用 `///`），下一轮生成就会显示出来。
<!-- module-map:auto:end -->

## 测试地图

| 层 | 命令 |
|---|---|
| 服务端统一入口 | `cd server && node tests/all.mjs`（无需真实模型，具体文件以入口列表为准） |
| 额外本机中转回归 | `cd server && node tests/relay.mjs`、`node tests/relay-limits.mjs`（随机端口与假服务端） |
| 自建样本解析 | `cd server && node tests/extract.mjs`（不设置外部样本环境变量时只读自建样本） |
| 客户端全量 | `cd app && flutter test` |
| 静态检查 | `cd app && flutter analyze` |
| macOS 打包 | `./scripts/pack-macos.sh`（完整 Xcode 原生构建；`--no-build` 复用已有 Release App） |
| Windows 打包 | `powershell -File scripts/pack-windows.ps1`（临时目录干净构建后回填 Release；扫描本机路径与 `.pdb`；`-NoBuild` 复用、`-WithNode` 带 node.exe、`-Zip` 出压缩包） |
| 打包脚本单测 | `node scripts/tests/all.mjs`；macOS 分支 `bash scripts/tests/pack-macos-test.sh`；Windows 分支 `powershell -File scripts/tests/pack-windows-test.ps1` |
| `tasks/task-guardrails.js` | 长任务护栏（T6）：`classifyNonRetriableFailure()` 判定「不必再试」的失败（`decideRetry` 的 auth/quota/aborted + 模型配置缺失 + 执行器显式 `impossible`/`nonRetriable` + 审批被拒），**明确放行** 429/5xx/model-idle/空回复/context_length/普通工具错；`handBackBlockedBy()` 判断父任务是否该跳过「取消并交回负责人重排」。纯函数，接线在 `task-supervisor.js`（`stopForNonRetriable`）与 `task-controls.js` |
