# Orbis 2.2 第 4 步：扩展中心

> **4A、4B 都已实现并通过复审。** 整体安排见 [SPEC-2.2.md](SPEC-2.2.md) 第 4 节，对外约定见[扩展协议 v1](EXTENSION-PROTOCOL.md)。
> 分两段做：**4A 服务端、开发命令和示例**，**4B 界面**。每段做完先停下交审，通过后再做下一段。

**目标：用户在电脑上装好一个扩展，分给 Bot 用。Bot 提交的对外动作，用户在手机上看清内容，点批准，就能看到发出去的结果。**

[现状](#facts) · [边界](#limits) · [4A 服务端、开发命令和示例](#server) · [4B 界面](#app) · [改哪些文件](#files) · [测试](#tests) · [交审](#review)

<a id="facts"></a>

## 1. 现状

第 3 步的宿主、动作台账和管理接口都能用，但用户看不到，也管不了。下面每一条都对照代码确认过，第 4、9 条实际跑出来过。

| # | 现象 | 原因 | 在哪修 |
|---|---|---|---|
| 1 | 装扩展、批准动作只能直接调接口 | 还没有界面 | 第 4 节 |
| 2 | 有动作等批准，手机没有任何提示 | 卡片是系统消息，未读和通知只认 Bot 的消息。状态接口里也没有等待清单 | 3.1、3.2、4.5 |
| 3 | 后台提交的动作没有卡片 | 没有相关会话就不发 | 3.1 |
| 4 | 记录攒多了，扩展再也启动不了 | 动作列表不限条数，还带全文。攒到 2700 条时超过作者 SDK 的 8 MB 上限，在 `start()` 里查一次列表就失败 | 3.3 |
| 5 | 更新扩展时，不知道改了什么就要点确认 | 只回一句“已变化”，带上 `confirm: true` 就放行 | 3.4 |
| 6 | 改一次代码就要重新选一次文件夹 | 没有记下安装来源 | 3.4 |
| 7 | `write` 工具的批准卡只写“素材库 · 登记素材” | 没带参数，用户不知道要登记什么 | 3.5 |
| 8 | 占多少上下文算不准 | 只有字节数。中文一个字 3 字节，约 1 个 token | 3.5 |
| 9 | 清单写对了也被拒绝，给的原因还是错的 | 版本写成 `>= 2.2.0`，中间多一个空格，就提示“需要 Orbis >= 2.2.0，当前是 2.2.0” | 3.6 |
| 10 | 写扩展没有样板，也没有检查工具 | 还没做 | 3.7、3.8 |

<a id="limits"></a>

## 2. 边界

**必须守住**

- 没装扩展时，发给模型的请求不变，聊天里不多出任何消息。
- `state.json` 的格式和版本号不变。退回 2.1.5 后，卡片就是一条普通的系统消息。
- 批准和管理只能由用户在界面上做。扩展接口里没有这两种入口。
- 动作台账是唯一真源。卡片、等待清单、角标和通知都从它算出来，丢了能重建。
- 旧 App 连新服务端，看到文字卡片。新 App 连旧服务端，不显示扩展页。
- 不加依赖，不加开关和环境变量，不改 CI。

**这一步不做**

- 扩展自带的页面、公开市场、自动更新、按规则自动批准、批量批准。
- iOS 推送。打开 App 时能看到未读和角标。
- 把示例扩展放进安装包。
- Bot 正忙时提交的任务，最多晚 15 秒才开始。不影响结果，等以后改推进器时一起处理。
- 空间，在第 5 步做。

<a id="server"></a>

## 3. 4A 服务端、开发命令和示例

### 3.1 每个动作都有一张卡片

- **现在**　`server/src/extensions/runtime.js` 的 `actionMessage` 只在动作有会话时发卡片，也没写是谁提交的、要发到哪。
- **改成**
  1. **发到哪。** 先发到相关会话。没有会话、会话已删或已隐藏，就发到主控的私聊（`store.ensureDm`）。已经发过的，一直在原处更新。
  2. **不会丢。** 还要用户处理、卡片却不在了（会话被删、旧消息被清理），就补发一张。状态变化时和启动时各查一次。
  3. **旧 App 看得懂。** 正文三行：“待批准：分享新品图”“素材库 · 示例平台 / 官方号”“请用新版 App，或在电脑的扩展页处理”。`authorName` 填扩展名，会话列表的预览才不会缺名字。
  4. **新 App 靠 `meta` 画。** 结束的卡片只用 `meta` 就能显示，不必再查详情。

| `meta` 字段 | 内容 |
|---|---|
| `extensionActionId`、`extensionId`、`name` | 动作编号、扩展编号、扩展名 |
| `status`、`needsUser`、`manual` | 状态，要不要用户处理，是不是要用户判断发没发出 |
| `title`、`target`、`summary` | 动作标题、目标账号（截到 120 字）、摘要（截到 250 字） |
| `message`、`url` | 原因（截到 300 字）、发出后的链接 |
| `runAt`、`expiresAt` | 排期和截止时间 |

- **要不要用户处理**　三种：`pending`、标了 `manual` 的 `unknown`、记录损坏。写成 `server/src/extensions/action-contract.js` 里的一个纯函数，卡片、未读和等待清单都用它。
- **未读**　`server/src/unread.js` 的 `isCountableUnreadMessage` 多认一种：`meta.needsUser === true` 的系统消息。处理完自动消失。又一次需要用户时（例如改了设置，批准退回），更新卡片要带上晚于已读时间的 `doneAt`，看过一遍的会话才会重新出现未读。
- **不进 Bot 的上下文**　群聊交接时，`server/src/group-prompt.js` 的 `transcriptFor` 会把系统消息一起交给下一个 Bot。过滤条件加一项，带 `extensionActionId` 的不算。
- **注意**　损坏的记录读不出会话和摘要，不发卡片，只进等待清单。
- **算做完**
  - 群里提交的动作，卡片在群里。后台提交的，卡片在主控私聊，未读加 1。
  - 从批准到完成始终是同一张卡片，处理完未读消失。
  - 动作还在等批准时删掉那个群，重启后卡片出现在主控私聊。
  - 群里下一个 Bot 收到的请求里没有卡片文字。

### 3.2 等待清单

- **改成**
  1. `server/src/extensions/waiting.js`（新）在内存里记着哪些动作在等用户，动作变化时更新。
  2. 启动时在后台读一遍 `extension-actions` 下的所有目录，已卸载的也读，只看没结束的。这时还标着 `executing` 的都是上次被中断的，先算需要处理，扩展恢复后自动更正。
  3. `/api/state` 加 `extensionActions`，最多 100 条，新的在前。每条有 `extensionId`、`id`、`name`、`roomId`、`summary`、`status`、`expiresAt`。过了截止时间的待批准不列。启动时的读取没做完就等它，读取失败就不带这个字段。
  4. 事件 `extension.action` 加 `needsUser`、`name`、`roomId`、`summary`、`message`、`expiresAt`，有卡片时再加 `unreadCount`，就是这个会话现在的未读数。App 直接用，不自己加减。
  5. hello 的 `capabilities` 加 `extensions: true`，在 `server/src/ws.js`。
- **注意**　`roomId` 是卡片所在的会话，点通知才跳得过去。`server/src/http.js` 不能变长，把 `/api/state` 里现有的两份待处理清单和这一份合成一个函数。
- **算做完**　重启前后清单一样。一台设备批准后，另一台不刷新也能收到变化。扩展卸载后，结果不明的动作仍在清单里，能处理掉。

### 3.3 动作列表有上限

| 接口 | 改成 |
|---|---|
| 扩展用的 `GET /actions` | 最新 200 条。`?open=1` 列出全部没结束的 |
| 界面用的 `GET /api/extensions/{id}/actions` | 新的在前。`limit` 默认 50，最多 200。`before=<动作编号>` 取更早的。返回 `{ actions, hasMore }` |

- 两边的列表都不带 `payload` 和 `preview`，目标和摘要按卡片的长度截断。要看全文就查单个。
- 先挑字段再复制，不要整条复制完再删。
- **位置**　`server/src/extensions/action-ledger.js` 已有 498 行，先把 `invoke` 和 `hasSecret` 搬到 `server/src/extensions/action-invoke.js`（新）。`ctx.actions.list()` 的类型一起改。
- **算做完**　有 3000 条历史、每条 3 KB 内容时，扩展能启动，`ctx.actions.list()` 能返回，响应在 1 MB 以内。

### 3.4 安装和更新

- **记住来源。** 安装记录加 `source: { path, kind }`，`kind` 是 `folder` 或 `zip`。「重新加载」就是用这个路径再装一次，不另开接口。`server/src/extensions/settings.js` 的 `validateRecord` 只留认识的字段，要一起加。
- **不会装错。** 请求可以带 `expect: "<扩展编号>"`。包里的编号对不上就拒绝，并说明选中的是哪个扩展。
- **先看清改了什么，再确认。** 权限、工具、动作、发布者、目录或密钥设置有变化时，返回 403 `E_CONFIRM`，带新的 `manifest` 和 `fingerprint`。`fingerprint` 是 `authorizationChanged` 比较的那些内容的散列。界面列出差异，用户同意后带 `confirm: "<fingerprint>"` 再提交。内容又变了就再问一次。`confirm: true` 不再接受。
- **第一次安装不问。** 装好是停用状态，用户在详情里看过权限再启用。
- **返回同一种样子。** 安装、改设置、启用、停用都返回 `{ extension }`，字段和 `GET` 一致。`GET` 的响应多一个 `canManage`，说明这个连接能不能管理，和 `server/src/extensions/routes.js` 拦截时用同一个判断。
- **算做完**　改代码后重新加载，新代码生效，已批准的排期还在。加一个权限再更新，响应里能看到新旧差别，用旧的 `fingerprint` 提交会被拒绝。拿「报表」更新「素材库」会被拒绝。

### 3.5 批准卡和上下文占用

- **`write` 工具的批准卡**　写成“素材库 · 登记素材：title=新品海报, tags=[2 项]”。摘要用现有的 `mcpApprovalSummary`，再过一遍扩展自己的密钥打码。只在真要发卡片时才算。由 `server/src/extensions/tool-bindings.js` 提供，`server/src/policy-hook.js` 只改取摘要的那一行。
- **上下文占用**　列表和详情加 `toolTokens`，把工具名、说明和参数算在一起，中文一个字算 1，其余 4 个字符算 1。`server/src/context-budget.js` 里已有这套算法，抽成一个函数共用。
- **算做完**　批准卡上看得到要登记的标题，看不到密钥。

### 3.6 清单写法放宽

| 写法 | 现在 | 改成 |
|---|---|---|
| `"main": "./main.js"` | 拒绝 | 接受，存成 `main.js` |
| `">= 2.2.0"` | 当成版本不够 | 接受 |
| `"2.x"` | 当成版本不够 | 拒绝，说明写法不支持，给一个正确的例子 |
| `"publisher": ""` | 拒绝 | 等同没写 |
| `description` 里有换行 | 拒绝 | 接受 |
| ZIP 里有不合格的路径 | 只说“路径无效” | 写出是哪个文件 |

### 3.7 开发命令

`server/src/ext-cli.js`（新），由 `server/src/index.js` 分派，要排在 `isPiInvocation` 之前。

| 命令 | 做什么 |
|---|---|
| `orbis ext check <目录>` | 按正式安装的规则检查，再启动一次。列出工具、动作、上下文占用、实际生效的权限和目录。清单和代码对不上的要指出来：清单没写的工具、代码里没有的工具、没有 `check` 的动作 |
| `orbis ext call <目录> <工具> '<JSON>'` | 启动一次，调用这个工具，打印结果 |

- **不碰用户的数据。** 在临时目录里跑，用完清掉。宿主、接口、台账和安装这几个模块现在都不加载 `server/src/config.js` 和 `server/src/store.js`，要保持这样。
- **设置**从 `--settings <文件>` 读，内容是一个 JSON 对象。缺必填项就停下，列出缺哪几项。
- **参数可以写成 `@文件`。** PowerShell 会吃掉 JSON 里的引号。
- **扩展提交的任务和动作**照常检查，只打印，不派给 Bot，也不执行。动作用真的台账。任务的字段检查从 `server/src/services/task-service.js` 搬到 `server/src/services/task-input.js`（新），两边共用。
- 结果写到标准输出，日志写到标准错误。失败时写清原因，退出码不是 0。
- **算做完**　对示例扩展两条命令都能用。故意写错工具名、缺设置、启动时抛错，都能看懂原因。跑完以后用户的数据目录没有任何变化。

### 3.8 示例扩展「素材库」

放在 `server/examples/extensions/asset-library/`（新）。照着它和它的 `README.md` 就能写出新扩展。说明里要写清怎么运行 3.7 的两条命令，包括只装了桌面版、没有全局 `orbis` 命令的情况。

| 工具 | `effect` | 做什么 |
|---|---|---|
| `search` | `read` | 按关键词和分类查素材。命中的图片复制到交换目录，Bot 可以直接发给用户。结果带上分享状态，用户问“发出去了吗”，Bot 答得上来 |
| `add` | `write` | 登记一个素材。先写临时文件再改名 |
| `request-copy` | `write` | 请 Bot 团队给素材写文案，带验收条件。做完后把文案存进这个素材 |
| `share` | `outbound` | 提交分享动作。同一个素材第二次分享要换 `key` |

- **设置**　素材目录（必填）、分享平台的令牌（密钥）、平台地址（默认连本机的模拟平台）。
- **模拟平台**　`mock-platform.mjs`，手动启动。按 `key` 去重，能按 `key` 查。加 `--drop` 就收下内容但断开连接，用来看“结果不明，自动核对”。
- **类型检查**　`server/tsconfig.examples.json` 加上 `examples/extensions/**/*.js`，`paths` 把 `orbis-agent/extension` 指到生成的类型。试过，写错字段名会报错。
- **打包**　加进 `server/package.json` 的 `files` 和 `server/scripts/check-pack.mjs` 的必需清单。不用第三方依赖。
- **版本**　`engines.orbis` 先写 `>=2.1.5`，第 6 步升版本号时改成 `>=2.2.0`。

### 3.9 文档

- `docs/EXTENSION-PROTOCOL.md`：第 8 节第 3 条（没有相关会话的发到主控私聊）、动作列表的上限、安装接口的新字段、第 10 节的两条命令。补一句：原生模块（`.node`）和工作线程在扩展里不能用。
- `docs/MODULE-MAP.md` 用脚本生成。

<a id="app"></a>

## 4. 4B 界面

### 4.1 入口

- 设置的「应用」分组加「扩展」页。hello 里没有 `extensions: true` 就不显示，切换服务端后重新判断。
- 状态放在 `app/lib/extensions_controller.dart`（新），写法照 `app/lib/task_run_controller.dart`：绑定服务身份，换服务端就清空，迟到的响应不生效。`app/lib/app_state.dart` 只接线。
- 接口放在 `app/lib/extensions_api.dart`（新），是 `app/lib/api.dart` 的一部分。`/api/extensions` 的变更请求和 `/api/mcp` 用同一种单次凭据。安装和更新要复制文件再启动，超时放宽到 3 分钟。

### 4.2 列表和详情

状态从上往下，先符合哪条就是哪条：

| 显示 | 条件 |
|---|---|
| 异常 | `damaged`，有 `error`，或 `status` 是 `error`。下面写原因 |
| 已停用 | 没有启用 |
| 需要处理 | 扩展报告了 `attention`。下面写它给的说明 |
| 正在启动 | `starting` 或 `restarting` |
| 运行中 | 其余 |

有动作在等用户时，这一行另外显示数量，和上面的状态无关。

**详情从上到下**　状态和启用开关，能做什么，会对外做什么，权限，上下文占用，给谁用，能在哪些会话建任务，设置，动作记录，日志，更新和卸载。没有的部分不显示。

**权限用大白话写：**

| 清单里 | 界面上 |
|---|---|
| 什么都没写 | 只能读写它自己的文件夹，可以访问网络 |
| 目录设置 | 可以读取「素材目录」。带 `write` 的写“可以读取和修改” |
| `tasks` | 可以在你选的会话里给 Bot 派任务 |
| `workspace` | 可以读取整个工作目录 |
| `files` | 可以读写这台电脑上的所有文件 |
| `processes` | 可以运行其他程序，不受限制 |

- 每个扩展都写明：网络访问限制不了，只装信得过的扩展。
- 有 `files` 或 `processes` 的用警告色，启用前再确认一次：“它能读到本机令牌，理论上可以冒充你点批准。只装自己写的，或者完全信得过的。”
- 上下文占用写成“每轮约 320 token，只算在分到它的 Bot 上”。

### 4.3 安装、设置和卸载

- **安装**　「从文件夹加载」和「选择 ZIP」。装完进入详情，按顺序提示：填设置、选 Bot、启用。
- **更新**　「重新加载」用上次的路径，也可以另选。收到 `E_CONFIRM` 时只列出变化：多了什么权限、工具、动作、目录和密钥，少了什么。同意后带 `fingerprint` 重新提交。
- **保存**　设置、Bot、会话和任务上限共用一个「保存」，合成一次请求，只带改过的部分，扩展只重启一次。Bot 和会话的名单先去掉已经不存在的，否则服务端会拒绝整次修改。
- **密钥**　只显示“已填写”，可以更换或清除。
- **提醒后果**　改设置时写明“已批准还没执行的动作要重新批准”。卸载时写明会取消几条动作，数据和记录会保留。
- **谁能管理**　看 `canManage`。不能管理的连接只能看、停用和批准。
- **算做完**　从空白开始，只用界面装好素材库并启用。改代码后点「重新加载」生效。只点一次保存，扩展只重启一次。

### 4.4 批准卡

| 状态 | 卡片显示 | 按钮 |
|---|---|---|
| 等批准 | 扩展、目标账号、摘要、预览、图片、时间。能展开看完整内容 | 批准、拒绝 |
| 已批准 | 什么时候发出。扩展没在运行时写“等扩展恢复运行后发出” | 取消发出 |
| 执行中，自动核对中 | 正在做什么 | 无 |
| 等用户判断 | 原因，加一句“请到平台上看一眼” | 已经发出、没发出 |
| 已完成 | 链接 | 无 |
| 失败、拒绝、取消、过期 | 一行灰字，失败写原因 | 无 |

- 需要按钮或预览时才查详情，图片看得见才加载。结束的卡片只用 `meta`。
- 批准看的是台账里的副本，图片从 `/files/{序号}` 取，不读原文件。
- 在哪里能批准和现有确认卡一样：手机上能批。电脑上看「允许在这台电脑上批准」，关掉时提示去手机上批。拒绝和停用不受限制。请求如实带上通道。
- 详情里有 `stale: true` 的，说明扩展已换过，只留「拒绝」。
- 点「没发出」之前要让用户知道后果。一般写“会重新发送”。扩展已换过或记录损坏的写“会记成失败，要重新提交”。
- 提交失败就显示服务端给的原因，再重新读一次详情，不要留在旧状态。
- 选卡片的代码从 `app/lib/screens/chat_screen.dart` 搬到 `app/lib/widgets/message_cards.dart`（新），再加这一种。扩展页的动作记录用同一张卡片，会话已删的、记录损坏的也能在那里处理。

### 4.5 未读、角标和通知

| 发生了什么 | 未读和角标 | 通知 |
|---|---|---|
| 需要用户处理，包括又一次需要 | 加 | 高优先级 |
| 失败，或过期没发出 | 不加 | 普通，一次 |
| 扩展在运行中变成异常 | 不加 | 普通，一次 |
| 完成、取消、拒绝、执行中 | 不加，处理完的减掉 | 无 |

- 实时靠 `extension.action` 和 `extension.changed`。连上时读一次 `GET /api/extensions`，里面有同一份清单，不为它多拉整份状态。刷新时以 `/api/state` 的清单为准。角标把清单条数算进去，本地也按 `expiresAt` 去掉过期的。
- 3 秒内来了好几条就合成一条：“素材库有 20 条动作等你批准”。一次提交一周内容时，手机不会连响 20 次。
- 安装或更新失败会自动退回，中间也会短暂报异常。所以收到异常先等 3 秒，再读一次，扩展仍然启用并且还是异常才通知。
- 点通知进入卡片所在的会话。没有会话的，或者会话已经被删的，进入扩展详情。异常通知进入详情时，原因和日志要直接看得到。
- `extension.action` 带了 `unreadCount`，就更新 `roomId` 那个会话的未读。撤掉卡片时也会带。
- 会话列表和右栏的“等你处理”也认这种卡片，在 `app/lib/widgets/room_pending_banner.dart`。

### 4.6 任务卡

`projectTaskRun` 给扩展提交的任务加 `source: { kind, id, name }`，其他任务不加。任务卡和详情写“来自扩展：素材库”。服务端这一处在 `server/src/tasks/task-transport.js`，放在 4A 一起做。

### 4.7 手机

手机上只有列表、详情、停用和批准。安装、设置、分配和卸载不显示，写一句“请在电脑上管理”。停用前提醒：重新启用要到电脑上操作。中英文都要有，窄屏按钮不换行，深浅色都看得清。

<a id="files"></a>

## 5. 改哪些文件

| 新文件 | 内容 |
|---|---|
| `server/src/extensions/action-card.js`（新） | 3.1，从 `runtime.js` 搬出来再改 |
| `server/src/extensions/waiting.js`（新） | 3.2 |
| `server/src/extensions/action-invoke.js`（新） | 3.3，从台账搬出 |
| `server/src/services/task-input.js`（新） | 3.7，纯逻辑 |
| `server/src/ext-cli.js`（新） | 3.7 |
| `server/examples/extensions/asset-library/`（新） | 3.8 |
| `app/lib/extensions_controller.dart`（新）、`app/lib/extensions_api.dart`（新）、`app/lib/extensions_models.dart`（新） | 4.1 |
| `app/lib/widgets/extensions_section.dart`（新）、`app/lib/widgets/extension_detail.dart`（新） | 4.2、4.3 |
| `app/lib/widgets/extension_action_card.dart`（新）、`app/lib/widgets/message_cards.dart`（新） | 4.4 |
| `app/lib/l10n/strings/extensions.dart`（新） | 中英文字，登记到 `app/lib/l10n/strings/registry.dart` |

下面这些不能比现在更长（见[开发规则](DEV-RULES.md) 1.1），先搬再加：

| 文件 | 现在的行数 | 怎么腾 |
|---|---|---|
| `app/lib/screens/chat_screen.dart` | 4657 | 选卡片的代码搬走，约 60 行 |
| `app/lib/app_state.dart` | 4037 | 扩展的状态和通知都放进新控制器 |
| `server/src/http.js` | 2285 | 三份待处理清单合成一个函数 |
| `app/lib/models.dart` | 1492 | 扩展的模型放新文件 |
| `server/src/policy-hook.js` | 674 | 只改一行 |
| `server/src/group-prompt.js` | 522 | 只改一个条件 |
| `app/lib/api.dart` | 479 | 新接口放进新文件，这里只加一行 `part`，从别处省出来 |

其他文件上限 500 行。已经接近的有 `server/src/extensions/action-ledger.js`（498）、`app/lib/widgets/settings_navigation.dart`（489）、`app/lib/screens/settings_screen.dart`（486）、`app/lib/widgets/settings_layout.dart`（484）、`server/src/extensions/registry.js`（441）。

<a id="tests"></a>

## 6. 测试

每一条修复都要有一个修复前会失败的测试。

| 新测试 | 覆盖 |
|---|---|
| `server/tests/extension-center.mjs`（新） | 真实服务端加示例扩展和模拟平台：安装、分配、查素材、提交分享、用手机身份批准、完成。再用 `--drop` 走一遍，平台上只能有一条 |
| `server/tests/extension-cards.mjs`（新） | 3.1、3.2，包括重启、删会话、卸载 |
| `server/tests/extension-cli.mjs`（新） | 3.7，用子进程真的跑命令 |
| `app/test/extensions_controller_test.dart`（新） | 清单、事件、切换服务端、合并通知 |
| `app/test/extensions_page_test.dart`（新） | 电脑和手机两种样子、确认差异、一次保存 |
| `app/test/extension_action_card_test.dart`（新） | 4.4 的每种状态，中英文 |

- 新的服务端测试登记到 `server/tests/all.mjs`，否则不会被跑到。`task-input.js` 登记到 `scripts/check-style.mjs` 的 `PURE_MODULES`，对应的测试指到现有的 `server/tests/task-service.mjs`。
- **临时目录先取真实路径。** 写 `fs.realpathSync.native(fs.mkdtempSync(…))`。GitHub 的 Windows 机器用短路径（`RUNNER~1`），macOS 的临时目录要经过一个链接，扩展的读取权限只认真实路径。不这样写，本机全过，CI 必红。
- **交审前换短路径再跑一遍扩展测试。** 建一个名字很长的目录，用 `cmd /c for %I in (<目录>) do @echo %~sI` 取得短路径，设成 `TEMP` 和 `TMP`。
- 服务端和 Flutter 的全套测试不要同时跑。电脑开着代理时，先去掉 `HTTP_PROXY` 和 `HTTPS_PROXY`。

<a id="review"></a>

## 7. 交审

**开工前**　先看 `git status` 和 `git log`。工作区里可能有别人没提交的改动，不要回退或覆盖。

**每段交审时给出**

- 改了哪些文件，每个文件为什么改。
- 每条“算做完”对应哪个测试，修复前失败、修复后通过的输出。
- 全部测试和门禁的结果，包括短路径那一遍。
- 4B 另外给截图：电脑和手机、深色和浅色、中文和英文。再给一段在 Windows 和 Android 上走通目标那句话的记录。
- 和这份规格不一样的地方，以及理由。规格写错了可以改，但要先说，不要默默绕开。

不提交、不推送。改过的文件保存为 CRLF，没有纯 LF 行。

**审核会做的事**

| 段 | 检查 |
|---|---|
| 4A | 重跑第 1 节的 2 到 10。3000 条历史、短路径、中途断电、用旧的 `fingerprint` 更新。没装扩展时，逐字节比对发给模型的请求 |
| 4B | 在 Windows 和 Android 上从安装走到完成。旧 App 连新服务端，新 App 连 2.1.5。一次来 20 条动作。用到一半切换服务端 |

macOS 真机放在第 6 步，这一步靠 CI 里的服务端和界面测试。

**会直接退回的情况**

- 扩展接口、示例或开发命令里出现批准或管理的入口。
- 卡片、未读、等待清单或通知各自判断要不要用户处理。
- 没装扩展时，发给模型的内容变了。
- 只测单个函数，没有用示例扩展走过真实服务端。
- 为了行数删掉 `★` 注释，或者放宽体积上限。
- 加了规格里没有的开关、规则或工具。
