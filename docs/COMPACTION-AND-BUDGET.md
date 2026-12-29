# 上下文压缩与群聊轮次的评估（2026-11-05）

> 已修：`047cab3`（5 个缺陷）、`950af2e`（压缩失败退避重试）、`776f350`（压缩期间不算忙）。
> 下面保留完整分析，供后续阶段（后台预压缩 / 滚动摘要 / 轮次默认值）决策使用。
>
> **2026-11-05 复核**：第 7 项的「400 条扫描」实测不是性能问题
> （单次 0.0093ms，5 bot 群跑 20 轮共 0.9ms，读的是内存 Map 不是磁盘），
> 已降级为观察项。

## 一、上下文压缩：让用户无感知

### 1.1 原先的问题（已修 / 待修）

| # | 问题 | 状态 |
|---|---|---|
| 1 | 主动压缩在建消息与订阅事件之前执行，压缩期间无任何 UI 信号，界面静止 0–5 分钟 | 已修 `047cab3` |
| 2 | 压缩横条落在正在流式的回复之后，顺序与重载后不一致 | 已修 |
| 3 | `ORBIS_AUTO_COMPACT=0` 关不掉主动压缩 | 已修 |
| 4 | ContextChip 在刚压缩完时整个消失（不是跳变，是消失再出现） | 已修 |
| 5 | 压缩失败后只 log，接着照常跑 → 撞 pi 的 98% 阈值，用户经历两段卡顿 | 已修 `950af2e` |
| 6 | 群聊压缩期间 `entry.busy=true`，用户一说话就 `#interruptRoundForUser` 把全群 abort | 已修 `776f350` |
| 7 | 记忆摘要**不进上下文**，纯 UI 展示 | 已修（见「会话记忆」） |
| 7b | 每轮 finally 跑一次 400 条全量扫描 | **不成立** — 实测 0.0093ms/次，读内存 Map |
| 8 | 刚压缩完 `getContextUsage().percent` 是 **null** → 阈值判定直接放过；小窗口里只数正文的粗估把 117k / 128k 报成 45% | 已修（§1.4） |
| 9 | 被长度上限截断（`stopReason: 'length'`、正文为空）时，工具前那句过渡话被标成 `done`：不报错、不压缩、不重试 | 已修（§1.4） |

### 1.2 分阶段落地

**阶段 0（半天，纯观测，零风险）** —— 已完成
- 补事件与横条、修正插入顺序（`047cab3`）
- 让「压缩发生了什么」在界面和日志里都看得见
- ~~砍掉每轮 400 条记忆摘要扫描~~ → 实测无必要：`store.listMessages` 返回的是
  内存 `this.messages` 的 `slice(-400)`，不是磁盘 I/O；整条判定链路 0.0093ms。
  真要做增量计数器省下的也是微秒级，不如把注意力放在下面的「摘要进上下文」。

**阶段 1（2–3 天，后台预压缩）**
- 新增 ticker，只在 `session.isIdle && !entry.busy` 时压缩
- 注意与 `#evictSessions` 的 LRU 竞争：压缩中的会话不能被驱逐
- ~~压缩失败要重试退避~~ → 已完成（`950af2e`）：退避重试 2 次，放弃后冷却 10 分钟，
  并在群里发 `bot.compactFailed` 事件
- ~~群聊场景要区分「后台压缩」与「用户等待中的轮次」~~ → 已完成（`776f350`）：
  压缩期间打 `compactingOnly` 标记，`isRoomBusy` 与 `#interruptRoundForUser`
  都跳过它；压缩结束、回合真正开始时清掉，插话语义恢复原样

**会话记忆** —— 已落地

- 一条记录两段（`memory-persistence.js`）：`notes` 是用户手写的，只有用户能改；`text` 是自动整理的，用户可以改正，之后接着整理。
  两段都在建会话时拼进系统提示，手写的在前。私聊按 `roomId:botId` 存，一个群一份（`roomId:team`）。
- 自动整理（`runner/memory-compactor.js`）：在旧的上面只并入新消息（`ORBIS_MEMORY_RECURSIVE=0` 改成每次看整个窗口），
  分【长期】【最近】两段，最多 1500 字；手写的给模型对照，不抄进来。以用户更正为准，不并列两份相反事实。
  空结果、超时、没写完、脱敏失败都不覆盖旧的。
- 清空以后（`from`）只从新的消息整理，旧话不会再整理回来。
- 写入前脱敏（`memory-sanitize.js`）：邮箱、PEM 私钥块、Bearer 令牌、赋值式 api_key / access_token / secret / password。
  规则锚定在「像赋值 / 像令牌」的形状上，避免误删「token 预算」这类表述；不处理文件路径。
- 开新会话（`runner/new-session.js`）时由用户选留不留记忆。留着时，还没整理进去的那几句先带原话摘录（最多 4000 字），整理过就不再带。

**上下文压缩：线和保留量按窗口算** —— 已落地
- **窗口**：填过的用填的；新模型没填时查 pi 自带的模型目录，查不到按 128,000。
  接口报「太长」时记下它的上限（没写数字就按这次发出去的八成），压缩后自动重试。
  只记在内存里，重启后最多再撞一次；用户改了窗口就重新来。
- **线**：系统提示和工具每轮都发、压不掉，比例只按剩下的地方算。开口前到六成就压；
  空闲时提前一点压，大窗口再受 `contextBudget` 管；压完留三成原文。
- **保留量**：每次模型回完都重算，从最新一条往回数真实 token，再换算成 pi 的计数
  （pi 按「字符数 / 4」数，中文直接给它会多留好几倍）。用户或主控设过的
  `reserveTokens` / `keepRecentTokens` 照用，只有接口刚拒收的那一次让路。
- **图片**：一次请求最多带 16 MB，超过就从最旧的收起，收到一半，原图路径留在消息里。
  接口报请求体太大时，再按它收得下的量降。
- **要总结的内容**超过窗口六成时，只取最近的部分。
- 代码在 `context-budget.js`、`context-limit.js`、`context-hygiene.js`；
  测试是 `context-overhead.mjs`、`context-hygiene.mjs` 和整条链路的 `long-chat.mjs`。

**不建议做**：检索式记忆（要额外向量库与 embedding 推理）、LLMLingua（本地常驻服务再加一路推理，与省延迟目标相悖）。

### 1.3 参考文献

> ⚠️ 核实程度说明：本机对 arxiv / aclanthology / dblp 的网络访问被策略拒绝，
> 以下条目是靠多来源检索交叉核对的**元数据**，未逐篇打开 PDF 原文。
> 引用前请自行打开链接确认。

| 方向 | 论文 | 编号 |
|---|---|---|
| 分层记忆 / 分页上下文 | MemGPT: Towards LLMs as Operating Systems | arXiv 2310.08560 |
| 递归摘要 | Recursively Summarizing Enables Long-Term Dialogue Memory | arXiv 2308.15022 |
| 树式检索摘要 | RAPTOR: Recursive Abstractive Processing for Tree-Organized Retrieval | arXiv 2401.18059 |
| 记忆层 | Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory | arXiv 2504.19413 |
| 时序知识图记忆 | Zep: A Temporal Knowledge Graph Architecture for Agent Memory | arXiv 2501.13956 |
| 自组织记忆 | A-MEM: Agentic Memory for LLM Agents | arXiv 2502.12110 |
| 注意力汇 / 流式 | Efficient Streaming Language Models with Attention Sinks | arXiv 2309.17453 |
| 提示词压缩 | LLMLingua: Compressing Prompts for Accelerated Inference | arXiv 2310.05736 |
| 长上下文压缩 | LongLLMLingua | ACL 2024 (2024.acl-long.91) |
| 无限注意力 | Leave No Context Behind (Infini-attention) | arXiv 2404.07143 |
| 位置外推 | LongRoPE: Extending LLM Context Window Beyond 2 Million Tokens | arXiv 2402.13753 |
| 长上下文评测 | Lost in the Middle: How Language Models Use Long Contexts | arXiv 2307.03172 |
| 长上下文基准 | LongBench: A Bilingual, Multitask Benchmark for Long Context | arXiv 2308.14508 |
| 产品实现 | Letta (原 MemGPT) 官方文档 | docs.letta.com |
| 离线计算 | Sleep-time Compute（编号未核实） | 未核实 |

### 1.4 小上下文窗口（≤128k）的补盲与截断止血

**真机现场**（`nemotron-3.5-super-vl`，128k 窗口）：老会话残留 5 篇技能全文 + 工具定义 +
摘要已占 ~117k。轮内连调 3 次工具后，第 4 次请求到 **124,339 / 128,000（97.1%）**，
模型返回 `output: 1 / stopReason: 'length' / 正文为空`；而工具调用前它顺口吐过的过渡话
已在 `committed` 里 —— 旧代码只看「有没有正文」，把那半句话标成 `done` 收尾。

四处改动（`server/src/context-budget.js`、`runner/turn-length-recovery.js`、
`runner/memory-compactor.js`、`skills.js`）：

| 位置 | 做法 |
|---|---|
| 占用估计 | `estimateUsagePercent`：`fixedOverheadOf`（system + 工具定义，每轮都发）+ 逐条消息保守估算。中文按 **1 token/字**（`chars/4` 会把中文占用低估到四分之一，这正是「实际 117k、界面 45%」的来源），与框架估计取较大值；拿不到窗口返回 `null`，不拿 0 冒充「很空」 |
| 压缩阈值 | `percent` 为 null 或小窗口时用估算兜底，且**只往上抬**（`Math.max`）—— 绝不用更小的估算盖掉可信真实读数（abort-placeholder 回归）。`planCompaction({ force })` 用于「本轮已被截断」时跳过阈值与失败冷却 |
| 截断抢救 | 判 → 强制压缩一次 → 让它基于工具结果续答一次；压完仍截断 / 压不了则返回 `notice`，正文末尾追加「这不是完整结论」。上游已有明确错误时不先强压（压完照样错）。**不抛异常**：抢救失败只是「这轮没完整结论」，不该把整轮升级成失败 |
| 技能注入 | 小窗口收到 **2 条 / 6,000 字**（大窗口维持 5 条）。技能是**参考**不是必需输入 —— 少给两条比整轮被截断划算 |

判定本身是纯函数 `lengthTruncationOf`：取消 / 步数上限 / 请求超时（abort 后 `stopReason`
也可能是 `length`）都不算截断，不拿它们去强压续答。
用例见 `server/tests/turn-length-truncation.mjs`（15 项）与 `skill-injection-live.mjs`。

## 二、群聊轮次预算

### 2.1 当前默认值

```js
leadTurns: 15,     // 部门老大每次发言最多跑几轮
memberTurns: 15,   // 普通成员每次发言最多跑几轮
maxRuns: 20,       // 一条用户消息最多触发几次 bot 运行
maxSteps: 30,      // 单次最多来回几轮
turnMaxMs: 600000, // 单段最长 10 分钟（到点叫它收尾，然后接下一段，不是硬断）
```

> **`turnMaxMs` 现在是「单段时间片」，不再是「单轮硬上限」**：到点先 steer 一条收尾通知
> （报进度、说还差什么），再给 `TURN_GRACE_MS`（默认 3 分钟）宽限；宽限里工具还在出结果就
> 再宽限一次；硬上限 `TURN_HARD_MAX_MS`（默认单段×3）。收住的记「让出」（`stop:'yielded'`）
> 并按续段自动接着做，**不记失败** —— 以前 10 分钟一到就把正在干活的轮次砍断，长任务必挂。
> 受管任务由推进器续跑；非受管群聊把同一个 bot 重新排进本轮队列（占它自己的发言预算，所以有界）。

### 2.2 核实出的结构性问题

1. **`maxRuns=20` 在 N≤6 的部门里是死参数**：每 bot 预算 `15N`，只有 N≥7 时 20 才会先触发。3–6 人部门永远由 `leadTurns/memberTurns` 先卡住。
   注：任务**根预算**默认不再受 `maxRuns` 约束（只有用户显式改过 `maxRuns` 才收紧，见 `TASK-RUN-PROTOCOL.md`）。
2. **静默缺口（部分已修）**：per-bot 预算跳过原先只在 `item.fromId` 非空时留痕，用户自己 @ 时零痕迹 —— 本次已修。
3. **`turnMaxMs` 会被重试放大**：`retry-policy.js` 对超时重试一次，最坏 `2×600s + 3s ≈ 20 分钟`。
   2.0 起时间片到点走「收尾 → 让出 → 续段」而不是超时失败，重试放大不再是主路径。
4. **收尾轮不受任何预算约束**，实际 runs 上限 = `min(15N, maxRuns) + 1`。
5. **开销结构**：轮次主要买 token（每次 run 重发完整 system prompt + ≤30 条/≤12000 字 transcript），几乎不买时延（时延由波数决定，同波并发）。
6. **迁移缺口**：只在 `leadTurns===4 && memberTurns===2` 精确匹配时升级，`4/3` 这类组合永远不会升级且无提示。

### 2.3 建议区间

| 参数 | 建议 | 理由 |
|---|---|---|
| `leadTurns` / `memberTurns` | 12–20（当前 15 合理） | 覆盖多数多步任务，再高主要是在烧 token |
| `maxRuns` | 改为 ≈`3N` 或废弃 | 当前值在中小部门永不生效，形同虚设 |
| `maxSteps` | 20–40（当前 30 合理） | — |
| `turnMaxMs` | 600–900s，**优先改「超时不重试」** | 重试让最坏耗时翻倍，比调大上限更重要 |

> 这些区间是代码结构推断，**具体值需要线上数据**才能定。

### 2.4 评估方案（未实施）

复用 `room-lock.mjs` / `group-cursor.mjs` / `closing-turn.mjs` 里已经打桩 `PiRunner.prototype.run` 的骨架，写 `group-budget-sim.mjs` 做蒙特卡洛：

- 维度：`N ∈ {2,3,4,6,8,12}` × 行为分布 `p_reply / p_all / p_pass / p_fail / p_user_interrupt`
- 输出：runs 的 P50/P90/P99、waves、skipped_by_turn_budget、silent_terminations、tokens_est（chars/4 估）
- **前置缺口**：行为分布必须从线上日志估，否则只是假设

### 2.5 前置观测缺口

- 没有 `/api/metrics`；`log()` 只写 stdout
- 消息里的 `usage` 在本机实测 84 条中 35 条有，但全是 `totalTokens: 0`
- **建议先加一条 `round.done` 结构化记录**（纯观测，不改默认值）：记录本轮 runs、waves、终止原因、是否触发预算截断、token 估算。有它之后才能谈默认值优化。

### 2.6 待查

本机 `state.json` 里 `maxSteps: 100` 与 `turnMaxMs: 30min` 是**非默认值**，且 `groupLimitsMigrated` 为 `undefined` —— 来源不明，需单独排查是历史遗留还是被某次操作写入。
