# 模块地图

> 找东西先看这张表。新增功能前先确定"它属于哪一层"，别往大文件里再塞。
> 约定：`index/http/ws` 只做接线；纯逻辑单独成文件并配测试；界面只做展示。

## 服务端 `server/src`

| 文件 | 职责 |
|---|---|
| `index.js` | 入口分流：pi CLI 参数交给 pi CLI，否则加载 `server-main.js` |
| `pi-args.js` | 判断「这次是 pi CLI 调用还是服务端」并委派；扩展派子 agent 会拿 `argv[1]` 当 pi 入口 |
| `server-main.js` | 服务端装配：reap 一次性消息 → runner/pairing/services → HTTP/WS → 定时任务调度器 → 信号收工 |
| `config.js` | 配置工厂（`createConfig`）与默认实例；数据目录定位与一次性迁移；优先读取 `ORBIS_*` 环境变量（兼容 `ORBIS_*`） |
| `brand.js` | 品牌常量与 `readBrandEnv` 单一真源（`Orbis` / `loving-cat/orbis`） |
| `bus.js` | 实例级事件总线工厂（`createBus`）与默认总线 |
| `sdk/index.js` | 进程内 Agent SDK 门面（`createOrbisRuntime`、能力声明与 `defineTool` 重导出；2.0 已删旧别名） |
| `sdk/client.js` | 远程 HTTP + WS 客户端 SDK（`createOrbisClient`，自动读取本机 token 与申请 nonce；2.0 已删旧别名） |
| `services/*.js` | 领域服务层（`bots`/`rooms`/`models`/`automations`/`capabilities`/`policy`），供 UI/Jarvis/SDK 三端复用 |
| `capabilities.js` | 能力与权限清单唯一事实源（`ACTIONS`、`TOOL_SPECS`、Jarvis 高危确认判定） |
| `http.js` | REST 路由（鉴权、房间/消息/bot/任务/定时任务/分片上传/附件/政策） |
| `ws.js` | WebSocket：hello 快照、send/abort/ping、事件广播 |
| `version.js` | 服务端版本唯一来源（读 package.json） |
| `update-check.js` | 版本比较与更新判定、按平台挑安装包（纯函数） |
| `update-checker.js` | 查 GitHub Releases（可换镜像）、超时与缓存；只查不装 |
| `store.js` | 实例化存储与落盘工厂（`createStore` + 延迟默认单例）：bots/rooms/devices/sessions/tasks/automations/approvals/policy。落盘有 `stateDirty` 门：纯消息变更（`scheduleSave({state:false})`）不重写 `state.json`，且只在 `writeJsonAtomic` **成功后**才清 dirty |
| `pi-runner.js` | 运行时外观层与生命周期管理（模型注册/熔断/端点轮转/会话池/abort/reset），向 `runner/*` 子模块委派执行与编排 |
| `runner/turn-executor.js` | 单轮会话执行主干（`executeTurn`：受管 scope/租约、主动压缩、技能与经验增量注入、流式事件、三层恢复与产物收集、单轮软截止、续跑守卫与续段标记） |
| `runner/turn-slicing.js` | 时间片与续段接线：软截止超时（`softDeadlineTimeout`）、收尾后工具还在跑就再宽限、续跑守卫（`runContinuationGuard`）、私聊自动续段（`scheduleDmContinuation`）、`STEP_CAP_GRACE` |
| `turn-continuation.js` | 回合收尾判定（纯函数）：`classifyTurnEnding` / `shouldNudge` / `wantsAskFirst` / `nudgePrompt` / `wrapUpPrompt` / `continuationPrompt` / `extractContinuation`，续段标记 `【未完待续】` |
| `runner/group-retry.js` | 群聊上游故障的延时续派：`isUpstreamTransient` 口径、阶梯退避与累计上限、`GroupRetryScheduler`（不持锁、到期复核代数、可取消） |
| `runner/group-orchestrator.js` | 部门群轮次编排（`executeGroupRound` / `dispatchGroupRound`：发言判定、并发派发、`roundEpochs` 代数打断、收尾与游标） |
| `runner/duplex-lane.js` | 全双工旁路 Talk、连发合并与发信分流入口（`sendUserMessage` / `deliverMerged` / `consumeSideContext` / `abortTalkInRoom`） |
| `runner/task-bridge.js` | 请求信封（`withRequestEnvelope`）、受管报告通道与阻塞核验（`collectReport` / `verifyReportWait`）、看门狗与失败升级 |
| `runner/memory-compactor.js` | 主动压缩阈值校准与重试（`planCompaction` / `calibrateKeepRecent` / `compactIfNeeded`）与后台记忆摘要 |
| `runner/runner-utils.js` | 无状态底层常量与辅助函数（`sessionKey` / `textOf` / `throttle` / `emitContext` 等），供 `pi-runner.js` 与 `runner/*` 共用 |
| `session-factory.js` | 造会话：模型/工具/预算/提示词装配；扩展过滤（不加载 context-mode 类） |
| `session-pool.js` | 会话缓存、pending 去重、LRU 驱逐 |
| `session-refresh.js` | 配置变更后标记会话待重载；忙碌会话延后释放，取用时同步预留避免竞态 |
| `provider-updates.js` | 按本轮选中、备用模型的实际依赖协调配置更新；未知或动态路由保留全局保护，地址与凭据成对切换 |
| `model-request-lease.js` | 模型探测请求的超时与取消；底层请求真正结束前保留运行时使用标记，防止超时后提前切换凭据 |
| `retry-messages.js` | 群轮次结束或中断时收尾重试占位，避免消息停留在无人处理的等待状态 |
| `role-tools.js` | 有效负责人判定、内置与自定义工具白名单、角色配置签名（纯逻辑） |
| `direct-message-delivery.js` | 私聊异步输入投递；会话忙时按原模式排队、保留输入并响应取消 |
| `tools.js` | 工具定义（通用 + 主控）：派活/私信/建部门/后台进程/询问卡片… |
| `jarvis-tools.js` | 主控总管家工具（定时任务/部门预算/知识库/本机导入/MCP/模型组与 Jev/全局策略） |
| `chat-redact.js` | 聊天记录敏感 API Key / Token 自动识别与原地打码（纯函数） |
| `duplex-router.js` | 全双工边干边聊分流判定（`side_reply` / `amend` / `abort_replace`，纯函数） |
| `live-work-snapshot.js` | 旁路 Talk 读取当前后台 Work 进度与终端输出的只读快照构造 |
| `group-prompt.js` | 群聊会话层：谁先开口、每人看到什么、提示词拼装（纯逻辑） |
| `group-round.js` | 群轮次决策：该跳过/排队/打断/派发、收尾轮判定（纯函数） |
| `policy-version.js` | 部门规矩的版本标识与变更影响判定：哪些字段影响授权、变更该通知哪些在跑的活（纯函数） |
| `run-slots.js` | 全局运行槽位：同时开跑上限、给人留保底位、等待超时与取消、释放幂等（纯逻辑） |
| `run-stats.js` | 单次运行内汇总模型用量、重试及缺失字段；有界本地明细与按日统计，不保存提示词或凭据。M1 起带长任务埋点：`endedBy`（ok / retry-exhausted / model-idle / stall / abort / auth / quota / slice）、`ttftMsP50/Max`、`sdkRetryWaitMs`、`failKinds`（`RunTiming`；旧记录缺字段照常聚合） |
| `memory-digest.js` | 记忆材料筛选、输入裁剪及稳定消息 ID 增量游标；窗口滑动时不以数组长度替代进度。`buildSummarizePrompt` 拼递归更新提示词（有旧摘要时增量并入，不整份重写） |
| `memory-sanitize.js` | 记忆摘要写入脱敏：抹掉邮箱、PEM 私钥块、Bearer 令牌、赋值式 key/secret；**不处理文件路径**，且不误伤「token 预算」这类正常用语（纯函数） |
| `transcript-budget.js` | 群聊记录按字数预算裁剪、单条超长保留头尾（纯函数） |
| `skills.js` | 技能库：规范化、SKILL.md 解析、按任务挑选（纯函数） |
| `lessons.js` | 经验库：cue/lesson/evidence 校验、按任务挑选、**有上限的注入渲染**（一次≤3条≤600字，只有 active 参与） |
| `lesson-reflect-prompt.js` | 复盘提示词与输出解析（纯函数）：证据必须指到真实 msgId + 原文对得上 |
| `lesson-reflect.js` | 收尾复盘：无工具的一次性会话 → 候选经验（**只进库，等人启用**） |
| `escalation.js` | 出事往上抬：抬给谁、回执写什么 |
| `watchdog.js` | 心跳与卡死判定、收尾 |
| `runner/model-idle.js` | 「等模型」的计时与计数（SPEC-PERF-V1 §4.2 b/c）：`createModelIdleGuard()` 按 `ORBIS_MODEL_IDLE_MS`（默认 180 s，锚点与 TTFT 一致：发请求 / 全部工具结束起算，工具期暂停，`message_update` 与 `auto_retry_start` 重置或顺延）判无进展并回调中止本次请求；`createSdkRetryWatch()` 把连续 2 次 SDK 级失败收敛成**一次**通路失败喂熔断；`announceSdkRetry()` 广播 `bot.retrying`（只带次数/延迟）。`wireModelWait()` 是给 `turn-executor.js` 的一行接线 |
| `runner/model-fallback.js` | 单轮临时切健康模型（SPEC-PERF-V1 §4.2 d）：`shouldSwitchEarly()`（连续第 2 次临时故障 / 第 1 次 `model-idle` / 所属组熔断打开；用户锁定与单链已切过一律不切）、`pickAlternateModel()`（只从已启用组挑，跳过自己/已试/熔断打开，带图要求 vision，`contextWindow` 不够就跳过，优先健康默认模型）、`planFallbackForBot()` 给编排层的一步到位版本；`disposeFallbackSession()` 释放 `${sessionKey}#fb` 的一次性内存会话（摘 sessions + 退订 + dispose，`turn-executor` 的 `finally` 调用），**绝不写 `bot.model`**；`attributeModel()` 保证熔断与统计按实际执行的模型归属 |
| `prompt-input.js` | 拼输入：附件正文、图片、自动附图 |
| `system-prompt.js` | 系统提示词：身份、说话规矩、部门规矩 |
| `reply-format.js` | 回复排版规则：解释与代写正文分开，引用保持原文身份，代码块只承载代码和命令 |
| `mentions.js` | @解析与花名册文本 |
| `model-*.js` | 模型接线：注册（registry）/模型组（groups）/探活（health）/菜单（menu） |
| `model-capacity.js` | 同 ID 模型元数据合并、容量优先级与正整数/最大输出校验（纯逻辑） |
| `model-endpoints.js` | 多端点规范化与局部编辑合并；按唯一完整请求目标保留凭据，省略列表时保留备用端点（纯逻辑） |
| `model-thinking.js` | 思考强度：`reasoning` / 七档 `thinkingLevelMap` / 上游 `thinkingFormat`，含预设与校验（纯逻辑） |
| `model-dispatch.js` | 主控模型目录、默认规则兼容、目录变化的会话刷新及团队成员模型冲突预检 |
| `model-recommend.js` | 按"活的性质"在已启用模型里排序推荐：Jev 判性质、本地按能力挑模型 |
| `decision-router.js` | 快速决策路由框架：决策点注册表（权重/问题/校验器），开 Jev 走它、没开走原逻辑 |
| `decision-credentials.js` | 决策凭据的保留、清空与加密；密钥不可用时拒绝保存新明文，保留已有密文 |
| `jev-client.js` | TypeSafe/Jev 决策模型的传输层：请求组装、failure 归类、答案解析、探活 |
| `mcp.js` | MCP 服务库：规范化、校验、转 pi 配置、测连接（纯逻辑 + 一个 probe） |
| `mcp-hook.js` | 把用户配的 MCP 按 bot 选择注册进会话；给主控的能力清单 |
| `mcp-capability.js` | MCP 能力画像：按名字/命令推断服务属于哪类能力，按任务文字推荐该挂哪几个（纯逻辑） |
| `ego-browser.js` | 驱动用户自己的 ego lite 浏览器：定位 CLI、跑 ESM 脚本、合并 stdout/stderr 并滤掉 ego 自身提示 |
| `mcp-credentials.js` / `mcp-library.js` | MCP 凭据加密、公共摘要、配置编辑与历史迁移；store 仅委派 |
| `mcp-probe*.js` | 真实 MCP 初始化与工具发现、有界 HTTP/SSE、stdio 及进程树清理 |
| `connections.js` / `connections-http.js` | 应用目录、验证结果与过期、并发限制及 Bot 分配路由 |
| `mcp-access.js` | 外部工具分类、配置授权快照及审批摘要（纯逻辑） |
| `local-capabilities.js` | 只读扫描本机 pi 已装的 skill / MCP，供一键导入 |
| `spawn-command.js` | 跨平台启动用户填的命令：Windows 上按 PATHEXT 解析 `.cmd/.bat`、cmd.exe 参数转义、探测进程收尾 |
| `site-draft.js` | 站点接入草稿：抓 → 存草稿 → 用户确认 → 才入库（草稿只在内存） |
| `http-client.js` | 带系统代理探测的 fetch（Node 原生 fetch 不读系统代理）|
| `merge-messages.js` | 连发消息合并：静默窗口 700ms，把"想到一句发一句"拼成一段 |
| `model-reply.js` | 模型错误分类与脱敏展示、认证失败终止重试、真正空回复的限定模型恢复 |
| `providers.js` | 额外 provider 注册与默认模型解析 |
| `context-budget.js` | 上下文预算：容量覆盖、压缩阈值与保留原文上限，为压缩摘要预留空间 |
| `attachments.js` / `extract.js` / `upload-sessions.js` | 附件存取、正文提取、**分片上传**；附件按房间存放，删除先持久化最小标记再清理文件，历史读取与实时推送统一过滤。`extract.js` 只做门面：小文本主线程读，其余交给线程池（`extract-pool.js`），`parseFileInline()` 是主线程与 worker 共用的同一份实现 |
| `extract-pool.js` / `extract-worker.js` | 附件解析线程池：懒启动、默认 1 个 worker（可配 2）、单任务 60 s 超时、`maxOldGenerationSizeMb 1024`；超时/崩溃 terminate 并重建，返回 `extract_timeout` / `extract_crashed`；起不来时调用方回退主线程解析 |
| `shells.js` | 后台进程注册表（启动/读/写/杀、容量与回收） |
| `shell-policy.js` | 命令级规则：归一化、解析、通配匹配、判不了就拒绝（纯函数） |
| `policy-hook.js` | 命令规则的执行点（pi 内联扩展，拦 `tool_call`），并在这里逐次过授权网关 |
| — 权限与授权（P0-1）— | --- |
| `grants.js` | 授权记录与判定（纯逻辑、无 IO）：动作/资源覆盖、派生收窄、父链、有效性 |
| `action-catalog.js` | **动作目录**：一个动作多危险、能不能撤销、要不要认出目标、哪些工具产生它、怎么从入参认出目标 |
| `grant-gate.js` | 授权网关：候选→有效性→父链→覆盖→审计；迁移授权与运行期补登记 |
| `confirm.js` | 不可撤销动作的确认：通道分级（本机 vs 手机）、目标摘要绑定、有效期 |
| `http-admin.js` | HTTP 管理门的分级表：defense/data/probe，nonce 与审计 |
| `desktop-observe.js` | 桌面**观察**（列窗口/截指定窗口）；Windows 侧优先走原生助手的 `windows`（DWM 扩展边框 + WS_EX_TOOLWINDOW 过滤），助手不可用再回退 PowerShell |
| `desktop-input*.js` | 桌面**输入**（`SendInput`，T2 共享桌面）：租约、接管检测、DPI、坐标校验；Windows 侧 `probeEnvironment` / `lastInputAt` / `cursorPosition` / `foregroundTitle` / `sampleInputNoise` / `perform(move·click)` 优先走原生助手，其余动作（scroll / key / text / drag）仍在 PowerShell |
| `native/orbis-desktop-win/src/capture.rs` | 原生截图（Rust）：`PrintWindow(PW_RENDERFULLCONTENT)` 优先、内存 `is_mostly_blank` 判空白后退回屏幕 `BitBlt`；**不写盘**（只回 `pngBase64`，落盘由 Node 决定）；纯 Rust 盒滤波缩放到 `maxEdge`（默认 1600）+ `png` crate `Compression::Fast` 编码 + 轻量 base64；所有 HDC/HBITMAP 走 RAII `Drop`，**不跨请求缓存显示器/DPI/桌面句柄**（§5.4） |
| `native/orbis-desktop-win/src/serve.rs` | 常驻模式：一行一个 `{id,cmd,payload}`、每条响应写完即 flush、非法 JSON/未知命令只回 `{ok:false}` 不退出、stdin EOF 干净退出 |
| `desktop-helper-win.js` | Windows 桌面助手客户端（**阶段 B**：常驻 `serve` + 单次进程兜底）。`callHelperAsync()` 走常驻：按自增 id 匹配响应、按行切 stdout（≥64 MB 缓冲容纳 base64 PNG）、单请求超时（默认 15 s / `capture` 20 s）后杀进程重启、崩溃 200 ms→1 s→5 s 退避、连续 5 次异常退出**自动降级 PowerShell**（绝不无限重启风暴）；`stopDesktopHelper()` 由停机钩子与 `process.once('exit')` 调用，不留孤儿。`callHelper()`（一次性进程）保留作兜底。订阅路径 `helperCandidates`/`resolveHelper`/`verifyHelper`（**先 sha256 后版本**）/`helperState` 不变 |
| `desktop-island.js` | 独立桌面（§5.6 T1）**纯逻辑**：档位选择、启动白名单、窗口消息计划、截帧判定 |
| `desktop-island-win.js` | 独立桌面的 Windows 实现：每岛一个常驻 island server（按行 JSON） |
| `desktop-island-tools.js` | 三个主控专属工具：`desktop_island_launch` / `_observe` / `_input` |
| `git-ops.js` / `git-tools.js` | Git 适配器：G0 读 / G1 本地提交 / G2 push（要手机确认）；G3 明确拒绝 |
| `dm.js` | 私聊开场文案、回执条件与结果、来源和调度关联的保存 |
| `progress-senders.js` / `progress-migration.js` | 根据明确消息或调度关联规划来源补齐，再应用迁移；不通过正文猜测派活人 |
| `hooks.js` | 工具钩子：改写入参 / 拦下（规则存 `data/hooks.json`，判定纯函数） |
| `change-watch.js` | 工作目录快照与改动对比（本轮改了哪些文件） |
| `artifact-watch.js` | 产物回传：只挑交付物扩展名、只挑这一轮新增/改过的、单文件/总量有上限 |
| `automations.js` | 定时任务：排期计算、校验、调度器（时间逻辑纯函数） |
| `coding-baseline.js` | 开发类 bot 的工程基线提示 |
| `relay/frames.js` | 中转帧编解码（base64 + deflateRaw 无损压缩，纯函数） |
| `relay/server.js` | 云侧中转：按 code 把 HTTP/WS 转给电脑侧（可选，默认不启动） |
| `relay/agent.js` | 电脑侧外连客户端（可选，`npm run relay-agent`） |
| `render-html.js` | 把附件渲染成可嵌入展示栏的 HTML：xlsx/csv 表格、docx（图片不内联，换占位）；PDF 不在此列，交给 webview 内核阅读器。sheet/docx 的解析走线程池，`renderFileAsHtmlInline()` 是 worker 与主线程共用的实现 |
| `memory-policy.js` | 记忆摘要的自动触发策略：首次满 10 轮，之后按重要度（决策/口径/纠错/待办/路径）提前触发，琐事攒得更久；纯函数 |
| `web.js` | 搜索与抓网页 |
| `util.js` | id/时间/原子写/日志/错误分类 |
| `tasks/task-dag.js` | 受控子任务 DAG（纯函数）：`normalizeDependsOn()`（去重 / 计划步骤号→真实子任务 id / 跨父与自依赖拒绝）、`detectDependencyCycle()`（DFS 三色环检测，自环与任意长度环 fail-closed）、`dependencyStatus()`（`ready` / `waiting` / `checkpoint` / `upstream_failed` 四态）、`collectUpstreamContext()`（已完成前置压成 ≤1200 字短块）、`readyDownstreamOf()` / `pendingCheckpointKids()` / `isPermanentlyFailed()`。接线在 `task-subtasks.js`（落盘前环检测）、`task-supervisor.js`（选批 + 坑位防死等 + 自动接力）、`task-prompts.js`（注入） |
| `tasks/task-blackboard.js` | 根任务共享黑板（纯函数，数据在 `root.blackboard`）：`appendEntry()`（最多 24 条、超了先淘汰最旧的非 `constraint`、按 `taskRunId+kind+text` 幂等去重、单条 ≤240 字）、`renderBlackboard()`（≤1200 字、约束优先）、`artifactEntryOf()`（交付自动落一条产物，0 次模型调用）。写入方：`task-supervisor.deliver()`（自动）与 `task-blackboard-tool.js`（显式） |
| `tasks/task-blackboard-tool.js` | `task_blackboard` 工具：负责人与成员都能记决定/约束/事实；目标根任务**只取受管上下文**，调用方无法指定任务 id（结构上防跨任务串写） |
| `tasks/task-checkpoint.js` | checkpoint 放行的落地（`approveCheckpoint` / `approveCheckpointsOf` / `needsApprove`）：校验 + 写 `checkpointApprovedAt/By` + 走统一 `notify` 唤醒。不做身份核对（那是工具层）也不自己改 state；`task-supervisor` 只留一行接线 |
| `tasks/task-critic.js` | 独立评审（Critic）纯判定（零 IO）：`CRITIC_MODE`/`resolveCriticMode`（`off|auto|all`）、`shouldRunCritic`（机械未过恒 false / `all` 全审 / `auto` 只看未评审 `expert` 与 `criticRequired`）、`criticTargetKeyOf`（`revision`+最新已结算 `attemptId`+产物指纹）、`buildCriticPrompt`、`parseCriticVerdict`（fail-closed）、`renderCriticFeedback`、`selectCriticModel`（跨组健康优先、本地不外泄）。接线在 `task-supervisor.js` 的 `doVerify` |
| `tasks/task-worker-pool.js` | 成员分身池（纯逻辑）：`resolveCloneConfig`（`ORBIS_WORKER_CLONE`/`ORBIS_MAX_CLONES_PER_BOT`，`off` 时槽位=1）、`effectivePerBotLimit`（被根并发预算裁剪、`upstreamHealth<1` 退回串行）、`cloneLaneKey`/`parseLaneKey`/`baseBotIdOfKey`、`planWorkerSlot`（子任务才开分身；主槽空闲用主槽） |
| `tasks/task-model-tier.js` | 任务难度模型分档（纯逻辑）：`resolveTierMode`（`off`/`explicit`/`auto`）、`tierModelOverrides`、`inferTaskTier`（确定性启发式）、`selectTierModel`（六条硬边界：standard 零扰动 / lockModel / 本地不外泄 / 熔断跳过 / 档位打分 / 同模型不覆盖）、`resolveTaskTier` |
| `runner/session-lanes.js` | 会话泳道键唯一真源：`sessionLaneKey`（`room:bot` / `#fb` / `#clone_<id>` / `#clone_<id>#fb`）、`parseLaneKey`、`baseBotIdOfKey`（房间级中止要剥离后缀）、`releaseLaneSession` / `releaseTurnLane`（用完即焚：摘池 + 退订 + dispose） |
| `tasks/task-worktree-policy.js` | Worktree 隔离纯策略：`WORKTREE_MODE`/`resolveWorktreeMode`、`sanitizeWorktreeId`（白名单 + 去 `..`）、`worktreeBranchOf`（`orbis/task/<safeId>`）、`worktreeRelPathOf`（`.orbis-worktrees/<safeId>`）、`shouldUseWorktree`（子任务限定 + `explicit`/`auto`）、`worktreePromptNote`、`worktreesBypassFileClaims`（**仅双方都隔离**才放宽） |
| `tasks/task-waterfall.js` | 集群全景投影（纯逻辑）：`buildTaskWaterfall`（时间轴 + 每个子任务一条含 C1 依赖/把关、C2 Critic、C3 分身/档位、C4 worktree、token/cost）+ `telemetry`（根预算优先不双计、`byBot`/`byModel`、`counts`）+ `projectBlackboard` + `telemetrySummaryOf`（列表用极小摘要） |
| `tasks/task-worktree.js` | Worktree 生命周期（IO）：`createWorktreeManager` → `prepareWorktree`（幂等复用）/ `mergeWorktree`（脏主仓与冲突双 fail-closed）/ `cleanupWorktree`（只清 active）/ `pruneOrphanWorktrees`。全部走 `locateGit` + `resolveRepoLayout` + `repoTrustVerdict` + 安全参数、`spawnSync` 无 shell、`withRepoWriteLock` 串行化 |
| `runner/stream-bubbles.js` | 气泡收尾与「换条」的落库逻辑（从 `turn-executor.js` 抽出、原样 re-export）：`settleRunningSteps` / `applyPendingReseat` |
| `tasks/task-critic-runner.js` | 评审执行器：`createCriticReviewer` 调 `session-factory` 的 `criticLane` 跑一轮，订阅收集文本与 `usage`，超时 `abort`，`finally` 里 `dispose` + 退订；把「评审不通过」与「评审员自身故障」分开返回（`status: reviewed | error`） |

新增后端能力的落点：

- 新的**数据**：加在 `store.js` 的对应 section（tasks/automations 已经这么放）；
- 新的**纯算法**：单独文件 + `tests/` 里配测试（如 `shell-policy.js`、`automations.js`）；
- 新的**路由**：只写参数校验与调用，逻辑放到模块里；
- 新的**执行期拦截**：走 `policy-hook.js` 这类 pi 内联扩展，不往 runner 里塞判断；
- 新的**能产生副作用的动作**：在 `action-catalog.js` 登记（动作条目 + 工具映射 + 目标认法），
  否则网关看不见它。迁移授权的动作清单从目录推导，不用手改第二处。

### 命令行工具 `server/tools`

| 文件 | 讲什么 |
|---|---|
| `perf-report.mjs` | 只读性能报告：读 `run-stats.json` 与 `sessions/*.jsonl`，输出时间花在哪、失败运行时长占比与判定耗时、`endedBy` 分布、TTFT、缓存命中。**只打聚合**，不含正文 / 路径 / 供应商身份；`--data=DIR` 指定数据目录，`--json` 出机器可读结果 |
| `desktop-parity.mjs` | 桌面口径对拍：同一台机器上分别用 PowerShell 与原生助手取一遍屏幕/DPI/会话/光标/前台标题/窗口矩形，逐项比对并给出误差（构成 §5.5 的验收证据） |
| `check-desktop-helper-version.mjs` | 校验助手 exe 的版本与协议号和 Node 侧常量一致（CI 与构建脚本共用，避免两边各写一份解析） |

### 「一个事实只存一份」的几处约定

| 事实 | 唯一来源 | 谁读它 |
|---|---|---|
| 动作多危险 / 能不能撤销 / 要不要目标 | `action-catalog.js` 的 `ACTIONS` | 网关审计、确认框架、迁移授权 |
| 哪些工具产生哪个动作 | `action-catalog.js` 的 `TOOLS` | 网关覆盖面、迁移授权 |
| 只读模式放行哪些工具 | `role-tools.js` 的 `READONLY_ALLOW` | 会话工具集、迁移授权（只读档） |
| 谁是主 Bot / 谁能单用某工具 | `role-tools.js` 的 `CHIEF_ONLY_TOOLS` | 会话工具集、迁移授权 |

以前「动作多危险」被抄成三份，实测后果是审计里 risk 恒为 null、
窄范围授权靠“认不出目标”就能绕过。加新动作时照上面四处对齐。

## 客户端 `app/lib`

| 位置 | 职责 |
|---|---|
| `app_state.dart` | 连接、房间、消息、流式、任务、定时任务、模型组…（**状态与请求**） |
| `attachment_deletions.dart` | 附件删除版本与缓存过滤，拒绝旧请求结果；重连遗漏删除事件时使历史缓存失效 |
| `models.dart` | 数据模型：Msg / Room / Bot / TaskItem / Automation / ChangedSummary… |
| `task_run_models.dart` / `task_run_merge.dart` | TaskRun 用户投影解析与纯合并：revision/sequence/storeVersion、旧回包拒绝、缺口检测 |
| `tasks/task-request-result.js` | 请求终态投影：WS request.result 与 HTTP 查询共用 |
| `bootstrap/task-host.js` | 生产启动唯一任务宿主装配：一个 runtime、默认验收 access、recover/关闭生命周期 |
| `coordination/task-insight-tool.js` | 主控自然语言任务进度查询/修订工具；稳定命令身份与重放 |
| `tasks/task-expert-tool.js` | 负责人专业验收判断记录；机械验收消费同任务/版本/条件判断 |
| `relay/agent.js` | relay 本地桥接；诊断 path query 脱敏 |
| `tasks/task-commands.js` | 命令回执/阶段恢复/应用事实/作用域预检唯一入口；路由只翻译 HTTP |
| `request_outbox.dart` | 请求完整信封持久化、原操作重传、服务归属与 ACK 阶段清理 |
| `task_run_api.dart` / `task_run_controller.dart` | 任务 HTTP 协议与控制器：连接 epoch、快照/增量、幂等命令；协议见 `docs/TASK-RUN-PROTOCOL.md` |
| `widgets/task_run_card.dart` / `widgets/task_run_sheet.dart` | 聊天入口状态卡与任务详情/任务级控制；只展示与回调。C5 起详情弹窗打开即 `fetchDetail` 并嵌入瀑布流 |
| `widgets/task_waterfall_section.dart` | 集群全景面板：Token/费用仪表盘（预算进度、按成员/模型消耗）+ 子任务瀑布流（甘特条、分身/档位/复核/worktree 徽章、「放行」）+ 共享黑板 |
| `widgets/lesson_adoption_banner.dart` | 候选经验「一键采纳卡」：0 条时 0 像素；无证据禁用采纳；最多 2 条 + 「还有 N 条」 |
| `task_run_waterfall_models.dart` | C5 明细模型（`TaskRunWaterfall` / `Item` / `Telemetry` / `Critic` / `Worktree` / `BlackboardEntry`）；经 `task_run_models.dart` re-export，外部 import 不变 |
| `ws_frame.dart` | 共享 WS 帧解码：文本/合法 UTF-8 二进制 JSON，直连与 relay 共用 |
| `api.dart` | HTTP 封装（含分片上传 `uploadChunked`） |
| `update_info.dart` | 更新响应解析 + 要不要提示的规则（纯逻辑，有测试） |
| `widgets/update_prompt.dart` | 更新提示弹窗、带进度下载、下载完成提示 |
| `widgets/skills_library.dart` | 技能库面板：搜索/增删改/启停/导入 SKILL.md |
| `connections_models.dart` / `connections_filters.dart` / `connections_controller.dart` | 应用连接模型、搜索与状态判定、请求和会话切换防护 |
| `widgets/connections_*.dart` | 应用连接目录、卡片、编辑、导入及工具与 Bot 分配详情；说明见 `docs/APP-CONNECTIONS.md` |
| `app/lib/server/options.dart` | 启动配置、端口与数据目录的环境变量映射、启动结果 |
| `app/lib/server/locate.dart` | 服务端/Node/npm 定位；支持 macOS App Resources、Windows 的 nvm-windows / fnm / Volta / Scoop、PATH 与用户覆盖；版本目录按数值降序 |
| `app/lib/server/health.dart` | 有大小上限的健康响应读取与服务身份格式校验（纯逻辑） |
| `app/lib/server/spawn_posix.dart` | POSIX 独立进程组启动脚本，日志直写文件并释放辅助进程 |
| `app/lib/server/supervisor.dart` / `app/lib/server/launcher.dart` / `app/lib/server/server_log.dart` | 进程与 PID 管理、启动编排及日志；Windows/POSIX 平台分流 |
| `model_group_capacity.dart` | 模型卡片草稿、稳定行标识、容量解析与保存协议（纯逻辑） |
| `model_selection_save.dart` / `bot_model_selection.dart` | 模型即时保存的串行队列、最后选择优先、响应未知处理与服务端标识同步 |
| `html_preview_*.dart` / `widgets/html_attachment_preview.dart` / `widgets/offline_html_view.dart` | 有界HTML读取、隔离文档、平台策略与预览界面；说明及验收入口见 `docs/HTML-PREVIEW.md` |
| `chat_scroll_follow.dart` | 聊天追底调度：帧后挂载、有限补跳、用户滚动取消和内容尺寸变化跟随 |
| `chat_input_action.dart` | 聊天输入的平台动作：桌面保留原生换行，移动软键盘使用发送；按键发送仍由输入组件处理 |
| `progress_messages.dart` | 回执结果判定、发送人去重和连续回执分组（纯逻辑） |
| `widgets/progress_notice.dart` / `widgets/conversation_people.dart` | 回执入口与明细、限宽的人员摘要；状态及分组规则来自逻辑层 |
| `widgets/model_group_editor.dart` | 模型组编辑装配：接口配置、独立模型卡片、思考强度选项拉取、连接测试与保存 |
| `widgets/model_capacity_fields.dart` | 模型卡片与列表摘要展示；单独编辑 ID、显示名、上下文窗口、最大输出与思考强度，向上回传操作 |
| `widgets/server_config_section.dart` | 共用本机启动配置对话框，保存后调用状态层重启并报告结果 |
| `screens/host_connect_screen.dart` | 宿主启动与失败页；重试、查看日志和打开启动配置 |
| `screens/` | 页面：home_shell / chat_screen / rooms_screen / bots_screen / settings / pair / scan |
| `widgets/` | 可复用组件：`tool_steps`、`changed_files`、`task_board`、`automation_sheet`、`ask_card`、**`approval_card`**、`md_text`、`attachment_view`、`avatar*`、`desktop_window_frame`… |
| `widgets/avatar_character.dart` / `widgets/avatar_character_painter.dart` | 稳定角色参数与缓存的伪三维绘制；不管理交互或动画资源 |
| `widgets/avatar_projection.dart` | 视线到yaw/pitch的透视变换，供前脸、眼睛与侧壁共用（纯逻辑） |
| `widgets/avatar_solid.dart` | 连续侧壁网格、顶点颜色及同向实体覆盖面，按深度排列三角面 |
| `widgets/blob_avatar.dart` / `widgets/avatar_life.dart` | 头像交互、动画生命周期、指针阻尼与群成员组合；设计约束见 `docs/AVATAR.md` |
| `theme.dart` | 颜色/字号/圆角；新增图标需核对当前依赖字体的实际字形 |
| `theme_colors.dart` | 从主控头像色派生按钮、用户气泡、链接和选中颜色；按文字与背景对比度调整亮度，状态色独立 |
| `avatar_appearance.dart` / `widgets/avatar_appearance_picker.dart` | 头像颜色与形状校验、种子回退和外观编辑草稿；保存复用 Bot 更新接口 |
| `appearance_save_controller.dart` / `bot_appearance_save.dart` | 按服务连接与 Bot 共用外观自动保存队列；连续选择合并为最后一次，失败可重试 |
| `widgets/bot_appearance_section.dart` / `widgets/bot_appearance_controls.dart` | 头像下的形象和颜色入口，连接保存状态；私聊详情、群聊成员与花名册共用 |
| `markdown_inline.dart` / `widgets/md_quote.dart` | 共用行内文本解析、邮箱识别、引用正文复制和引用块展示；选择范围由 `md_text` 统一管理 |
| `clipboard_image.dart` / `clipboard_image_macos.dart` | 剪贴板图片平台分流；Windows PowerShell、macOS PNG/TIFF 读取与临时文件清理 |
| `l10n/` | 界面文案：区域化扁平 key 词表（中英同放）、语言切换与查询；`L10n.s(context).t(key)` 取值，`tf` 做插值 |
| `token_count.dart` | 容量单位换算：`1M` / `256K` / 纯数字三种写法等价；裸小数不合法 |
| `paste_paths.dart` | 粘贴文本里的文件路径识别：整段路径与「文字+路径」两种形态，只认真实存在的文件，完整链接不参与路径匹配 |
| `error_text.dart` | 服务端错误码 → 当前语言文案；词表缺该 code 时退回服务端原文 |
| `widgets/model_setup_gate.dart` / `widgets/default_model_picker.dart` | 无模型组时的配置引导与默认模型选择 |
| `window_state.dart` | 窗口位置/大小记忆：编码、解析、夹回可见区（纯函数） |
| `window_actions.dart` | 共用窗口动作控制器，处理原生放大/还原、最小化、关闭、拖动及全屏状态 |
| `window_chrome.dart` | 分栏边缘归属、标题工具区局部避让和空白拖拽区，不预留全宽标题行 |
| `widgets/desktop_window_frame.dart` / `widgets/window_buttons.dart` | 全高页面与角落自绘窗口控制簇；Mac 左侧、Windows 右侧，共用主题和操作符 |
| `widgets/window_resize_overlay.dart` | Windows/Linux 原生缩放热区和几何函数；Mac 不挂载此覆盖层 |
| `browser_pane_state.dart` | 右侧通用展示栏状态：开关、历史、网页/文件模式与交互活动记录 |
| `browser_navigation.dart` | 同一 WebView 内的导航序号、主框架地址链和错误归属判定，规范化空根路径并保留查询区别 |
| `desktop_pane_layout.dart` | 桌面实际栏宽分配、偏好压缩与附件内联预览的可用空间判定（纯逻辑） |
| `attachment_external_open.dart` | 附件外部打开状态、并发请求合并及下载到系统程序的交接 |
| `attachment_preview_request.dart` | 不可变附件预览请求、格式识别与原始/展示地址派生 |
| `widgets/attachment_preview_scope.dart` / `attachment_preview_router.dart` | 真实布局约束下的统一附件入口，选择右侧阅读栏或独立二级页 |
| `widgets/attachment_preview_content.dart` / `attachment_preview_surface.dart` | 两种阅读位置共用的文件内容与二级预览容器，HTML保持离线沙箱 |
| `widgets/attachment_actions.dart` | 文件预览工具栏中的下载、系统打开与状态反馈 |
| `browser_platform_policy.dart` | 展示栏的导航与 webview 策略（放开 cookies/localStorage 以便登录，但禁 file:/JS bridge）；与附件预览沙箱是两套配置 |
| `widgets/browser_pane.dart` | 展示栏界面：地址栏 + 前进后退 + webview；PDF 交内核阅读器渲染真版式 |
| `app_log.dart` | 界面层错误落盘（app.log）、打开日志目录 |

界面约定：

- 面板类组件拆成 `widgets/xxx_sheet.dart`：组件只做展示与回调，
  "打开面板"的装配写成同文件的 `showXxxSheet(context, state, room)`；
  页面里只留一行调用。
- 新增图标一律用 `LucideIcons.*`（不用 Material 的 `Icons.*`）。MaterialIcons 字体
  已被 tree-shake 到 ~2.7KB，混用有"真机空白、组件测试发现不了"的风险；
  确已存在且能渲染的旧 `Icons.*` 不必回改。详见 `docs/PITFALLS.md` 第 7 条。
- 加完图标要 `flutter clean` 后再 release 构建并验真机。

## 已知偏大的文件（下次优先拆）

| 文件 | 行数 | 计划拆法 |
|---|---|---|
| `app/lib/screens/chat_screen.dart` | ~3747 | 消息列表 / 输入区 / 顶栏 三块独立；消息气泡单独成文件 |
| `app/lib/app_state.dart` | ~3464 | 连接、消息、任务与设置模块拆成协作者 |
| `server/src/pi-runner.js` | ~5290 | Phase 2 拆分目标：`runtime/model-hub.js` + `runtime/turn-runner.js` + `runtime/memory-compactor.js` |
| `server/src/store.js` | ~2870 | 按域拆：rooms / bots / tasks / automations / persist（保持 `createStore` 单一入口） |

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
