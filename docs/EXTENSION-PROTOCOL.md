# Orbis 扩展协议 v1

> **第 4A 步。** 服务端提供动作卡片、等待清单和安装确认，作者可以使用开发命令和示例。扩展中心界面和图形批准卡在第 4B 步实现。
> 2.2 的整体安排见 [SPEC-2.2.md](SPEC-2.2.md)。

扩展是一个文件夹：一份清单，加一段 Node 程序。装进 Orbis 后，它作为独立进程运行，能做三件事：

1. **给 Bot 加工具**，例如查素材、读报表。
2. **把任务交给 Bot 团队**，带上自己的验收条件，做完拿回结果。
3. **对外发布内容**，每一条都先由用户批准，再由核心安排执行。

核心不给它三样东西：模型密钥，批准自己动作的权力，修改现有 Bot 人设、记忆和会话的接口。

[管理入口](#management) · [通道](#channels) · [包和清单](#manifest) · [权限](#permissions) · [生命周期](#lifecycle) · [工具](#tools) · [接口](#api) · [任务](#tasks) · [对外动作](#actions) · [隐藏工具](#hooks) · [作者 SDK](#sdk) · [兼容](#versioning) · [v1 不做](#later)

<a id="management"></a>

## 接入与验收

当前开发树仍使用已发布的 2.1.5 版本号。版本约束校验取本机实际版本。下面的 2.2.0 清单示例要求新版核心，联调时应把测试清单的最低版本设为实际兼容的版本。已发布的 2.1.5 安装包不包含扩展宿主。

主服务就绪后启动已启用的扩展，全部连上再恢复任务，最多等 5 秒。没有启用扩展时不打开回连端口，普通聊天提示和工具保持原样。只读查询和管理操作都要经过现有设备鉴权。所有变更请求使用原有的 JSON、客户端标识和单次 `mcp` 用途凭据。未提供通道标记、本机令牌和固定令牌按本机通道处理，不能冒充手机确认。

| 主服务请求 | 用户操作与结果 |
|---|---|
| `GET /api/extensions`、`GET /api/extensions/:id` | 获取清单、版本、工具体积、运行状态、脱敏日志和已填写密钥名称。返回 `{extensions, canManage, extensionActions}` 或 `{extension, canManage}`。`canManage` 表示本机连接有管理权限。`extensionActions` 和 `/api/state` 里的是同一份。`toolTokens` 估算分配给 Bot 的工具名称、描述和参数结构占用，`toolBytes` 仍保留。版本不合或安装记录损坏的也会列出，`error` 写明原因，后者带 `damaged: true` |
| `POST /api/extensions/install` | 本机传入文件夹或 ZIP 的绝对路径 `source`。首次安装保持停用。更新时建议传 `expect` 指定原扩展 ID，选错包会提示实际名称与 ID。同一 ID 支持更新、同版重装和退回数据格式兼容的旧版。安装记录损坏时重新安装即可，旧目录改名保留 |
| `PATCH /api/extensions/:id` | 本机设置 `settings`、`botIds`、`rooms`、`maxOpen` 和 `enabled`。不传密钥保留原值，传 null 清除 |
| `POST /api/extensions/:id/enable`、`POST /api/extensions/:id/disable` | 只有本机能够启用。配对手机也能停用 |
| `DELETE /api/extensions/:id` | 本机卸载包，保留业务数据和动作记录 |
| `GET /api/extensions/:id/actions` | 列表按从新到旧返回 `{actions, hasMore}`。`limit` 默认 50，最大 200。把本页最后一条的编号作为 `before` 取下一页。可传 `open=1` 筛选未结束的动作 |
| `GET /api/extensions/:id/actions/:actionId` | 查看冻结的动作详情。追加 `/files/:index` 下载编号从 0 开始的审批副本，禁止内联执行 |
| `POST /api/extensions/:id/actions/:actionId/decide` | 传入 `decision`。批准用 approve，拒绝用 deny。对已批准但尚未执行的动作使用 deny 会取消排期，开始执行后不可撤回。人工核对或记录损坏时用 `done` 或 `not_done`。仅限手机时须由已配对设备经 device 通道确认 |

安装、保存设置、启用、停用均返回 `{extension}`，使用与详情相同的字段。安装记录的 `source` 包含 `path` 和 `kind`（`folder` 或 `zip`）。重新加载时再次提交 `source.path` 和 `expect`，保留当前启用状态。

更新涉及权限、工具、动作、发布者、目录或密钥声明的变化时，返回 HTTP 403 和 `{code: "E_CONFIRM", error, manifest, fingerprint, retryable: false}`。对照已安装的清单展示差异，用户同意后，把收到的指纹作为 `confirm` 再提交。授权内容再次变化时会返回新的指纹。布尔值 `true` 无效。

WebSocket 的 hello 在 `capabilities` 声明 `extensions: true`。设备登录后可从 `/api/state` 的 `extensionActions` 读取最新的 100 条待办。首次读取失败时省略该字段。动作变化通过 `extension.action` 发送，包含待处理标记、扩展名、摘要、原因、截止时间和卡片所在会话。若有卡片或刚撤掉卡片，`unreadCount` 是该会话当前未读数。

扩展进程仅能通过本次启动的回连 URL 访问第 6 节接口，不使用上表的管理凭据。启动函数可查询既有记录和报告状态，只有完成握手与安装登记后才允许提交或取消。任务详情只复制本扩展获准的验收文件，核心不向扩展返回原件位置。审批附件按安装分目录，卸载重装后的扩展读不到之前的内容。批准什么时候失效，见[第 8 节](#actions)。

扩展包中的依赖由作者随包提供。扩展进程不能加载原生模块（`.node`）或创建工作线程，声明 `processes` 也不能开启这两项能力。ZIP 接受反斜杠分隔的目录，跳过已校验的 __MACOSX 和 .DS_Store。无 UTF-8 标记时优先使用 UTF-8，解码失败才尝试系统编码。支持普通单卷的 STORE 与 DEFLATE，不接收 ZIP64、加密、多卷、路径冲突或链接。权限模型只约束正常遵守协议的代码，启用前需审阅扩展来源和权限。动作执行超时后旧进程须退出，重启仅核对未决结果，未确认前不重复外发。

<a id="channels"></a>

## 1. 两条通道

```text
                MCP（标准输入输出）
             握手、工具调用、执行动作、事件
  Orbis 核心 ───────────────────────────▶ 扩展进程
             ◀───────────────────────────
              HTTP（只在本机，带临时令牌）
             提交任务、提交动作、报告状态
```

- **核心调用扩展**用 MCP，走标准输入输出。版本是 `2025-11-25`。协议库是已有依赖 `@earendil-works/pi-mcp`，核心是唯一的客户端。
- **扩展调用核心**用 HTTP。新版 MCP 取消了服务器主动请求客户端，所以反方向不走 MCP。
- 这个 HTTP 接口单独监听 `127.0.0.1` 的随机端口，不经过主服务端口。局域网和中继都访问不到它。

<a id="manifest"></a>

## 2. 包和清单

```text
asset-library/
  orbis-extension.json   清单
  package.json           写上 { "type": "module" }
  main.js                入口
  node_modules/          依赖随包带齐
```

```json
{
  "protocol": 1,
  "id": "asset-library",
  "name": "素材库",
  "version": "1.0.0",
  "publisher": "Orbis",
  "description": "登记图片和文案，Bot 按关键词查找和取用",
  "engines": { "orbis": ">=2.2.0" },
  "main": "main.js",
  "permissions": ["tasks"],
  "tools": {
    "search": { "title": "查素材", "effect": "read" },
    "add": { "title": "登记素材", "effect": "write" },
    "share": { "title": "分享素材", "effect": "outbound" }
  },
  "actions": {
    "share": { "title": "把素材分享到外部平台", "timeoutSec": 300 }
  },
  "settings": {
    "folder": { "type": "folder", "title": "素材目录", "required": true },
    "shareToken": { "type": "string", "title": "分享平台的令牌", "secret": true }
  },
  "dataVersion": 1
}
```

| 字段 | 规则 |
|---|---|
| `protocol` | 协议版本，整数。高于核心支持的版本就拒绝启用，并提示升级 Orbis |
| `id` | 2–24 个字符，小写字母开头，只用小写字母、数字和 `-`。发布后不能改 |
| `engines.orbis` | 需要的 Orbis 版本，不满足就拒绝启用 |
| `main` | 入口文件，必须在包内。用 Orbis 自带的 Node 运行，用户不用另装环境 |
| `permissions` | 见第 3 节。出现不认识的权限就拒绝启用 |
| `tools` | 给 Bot 用的工具。代码里有、清单里没写的，不会给 Bot |
| `actions` | 会对外做的事。清单里没写的动作提交不了 |
| `settings` | 设置表单。类型有 `string`、`number`、`boolean`、`select`、`folder`。`secret` 加密保存，界面只显示“已填写” |
| `dataVersion` | 数据格式版本。更新后升高时，核心先备份数据目录，再启动新版 |

从文件夹或 zip 安装。安装时不执行包里的脚本，也不联网下载依赖。包里有符号链接、有指向包外的路径，或者解压后超过 200 MB，一律拒绝。

<a id="permissions"></a>

## 3. 权限

**能强制的才叫权限。** 核心用 Node 自带的权限模型（`--permission`）启动扩展，没声明的访问直接报 `ERR_ACCESS_DENIED`。

| 声明 | 能做什么 | 由谁拦截 |
|---|---|---|
| 不用声明 | 读自己的包，读写自己的数据目录和交换目录，访问网络（支持独立网络权限的 Node 显式传入 --allow-net） | 启动参数 |
| `folder` 类型的设置 | 读用户选中的文件夹，选择本身就是授权。加 `"write": true` 才能写 | 启动参数 |
| `tasks` | 在用户选定的会话里建任务 | 接口检查 |
| `workspace` | 读整个工作目录 | 启动参数 |
| `files` | 读写这台电脑上的任意文件 | 启动参数 |
| `processes` | 启动其他程序。被启动的程序不受以上限制，界面按“不受限制”提示 | 启动参数 |

工作目录或用户选中的文件夹如果包含 Orbis 的数据目录，就拒绝启用，否则扩展能顺带读到本机令牌。

**这些限制防的是误操作，防不住恶意代码。** 两点要在安装界面写明：

- 声明了 `files` 或 `processes` 的扩展能读到本机令牌，理论上可以冒充用户点批准。这类扩展只装自己写的，或者完全信得过的。
- 网络访问限制不了。

所以 v1 只支持在本机安装，不做公开市场。

<a id="lifecycle"></a>

## 4. 生命周期

安装 → 填设置 → 选给谁用 → 启用 → 运行。

**启动。** 服务端就绪后再启动扩展。先完成 MCP 握手，再调用 `orbis_start`，15 秒内没成功就算启动失败。

```json
{
  "protocol": 1,
  "extension": { "id": "asset-library", "version": "1.0.0" },
  "api": { "url": "http://127.0.0.1:51234/api/ext/v1", "token": "本次启动的令牌" },
  "dataDir": "扩展自己的数据目录",
  "exchangeDir": "与 Bot 共用的交换目录",
  "settings": { "folder": "D:/素材", "shareToken": "用户填写的值" }
}
```

令牌和密钥只在这里传一次，不放进环境变量，出现在日志里时打码。每次启动都换新令牌，旧令牌立即失效。

| 情况 | 核心怎么做 |
|---|---|
| 改了设置 | 重启扩展，用新设置再调一次 `orbis_start` |
| 崩溃与开机握手失败 | 仅对已安装且已启用的扩展，隔 1 秒、5 秒、30 秒各重启一次。10 分钟内第四次崩溃就停下，标为“异常”并显示最后的日志 |
| 重启期间被调用 | 工具返回“扩展正在重启”。其他扩展和 Bot 不受影响 |
| 停止 | 关闭标准输入，正在做的事收到取消信号，最多等 0.5 秒收尾，再结束整个进程树。正在执行对外动作时不等，直接结束 |
| 更新 | 新包安装到新目录，版本目录已占用时使用独立的 .slot-UUID 目录。只有数据格式升高才备份扩展数据。权限、工具或动作有变化要重新确认。升级中断后，按已落盘的安装记录还原匹配的完整数据副本，未完成的包可重装。还原失败时保留副本并禁止启动、更新和卸载，关闭占用文件的程序后重启 Orbis 再试 |
| 空间回收 | 保留当前与上一实际使用的包。动作结束满 7 天后按日清理附件副本，保留动作记录与原文件。未决或损坏的记录不清理。安装、更新、卸载和提交途中被强制结束留下的临时目录，下次启动后清掉 |
| 停用 | 撤下工具，作废令牌，暂停已批准的动作。停用、异常或版本不合期间，用户照样可以批准、拒绝和核对，恢复运行后再执行。只看不会改动记录，没核对完的恢复后继续自动核对 |
| 卸载 | 取消尚未执行的动作并更新聊天卡片，再删除包。保留业务数据与动作记录。结果不明的仍可按原动作编号查看和核对，不会再发出 |

**核心被强制结束时，** 扩展读到输入关闭会自己收尾退出，正在执行对外动作的立刻退出，免得和重启后的核对撞上。Windows 例外：系统会立刻结束扩展，没有收尾时间。扩展直接启动的程序一起结束，经命令行窗口启动的（`exec`、`.cmd`）会留下。所以重要数据先写临时文件再改名，启动程序用 `spawn` 或 `execFile`。

| 内容 | 位置 |
|---|---|
| 包 | `<数据目录>/extensions/<id>/<版本>/` |
| 扩展的数据 | `<数据目录>/extension-data/<id>/` |
| 动作记录 | `<数据目录>/extension-actions/<id>/` |
| 交换目录 | `<工作目录>/_extensions/<id>/` |

<a id="tools"></a>

## 5. 工具

**名字。** Bot 看到的是 `ext__<扩展>__<工具>`，例如 `ext__asset-library__search`。工具名最长 32 个字符，`orbis_` 开头的保留给核心。

**effect 决定要不要批准。** 三列对应设置里「修改文件和执行命令」的三档，主控沿用自己现有的规则。

| `effect` | 含义 | 允许 | 需批准 | 只读 |
|---|---|---|---|---|
| `read` | 只查询 | 直接用 | 直接用 | 直接用 |
| `write` | 改扩展自己的数据 | 直接用 | 每次批准 | 不提供 |
| `outbound` | 提交对外动作，自己不发布 | 直接用 | 直接用，动作另行批准 | 不提供 |

`effect` 是作者的声明，核心无法验证真假。

**谁能用。** 默认谁都不能用，由用户在扩展中心选择 Bot。主控的提示里会多一行“谁有哪个扩展”，方便派活。Talk 旁路和独立评审不带扩展工具。

**调用者。** 每次调用都在 `_meta["orbis/caller"]` 里带上身份，由核心填写，模型改不了。

```json
{ "botId": "bot_1", "botName": "小美", "roomId": "dm_1", "taskRunId": null, "callId": "call_9f2c" }
```

一个进程同时服务多个 Bot，工具要能并发调用。

**结果和文件。**

- 返回文字或图片。文字超过 20 KB 时，核心把全文存进交换目录，只给模型开头、结尾和文件路径。
- 文件传绝对路径，不传内容。交换目录 Bot 和扩展都能读写，Bot 可以用 `send_image` 把里面的文件发给用户。
- 受管任务里也能用 `send_image` 发交换目录里的文件，前提是扩展已启用并且分给了这个 Bot，任务从哪来都一样。独立工作树可使用已授权扩展返回的主交换目录绝对路径。核心按文件的实际路径核对，不扩大其他主目录访问权，越界链接不放行。自动附件与点名归档不会抓取交换目录。
- 工具抛出的错误会把原因告诉 Bot，密钥已隐藏，出错位置写进扩展日志。报错要写清楚接下来怎么办，例如“没有找到「新品海报」，可用分类：海报、短视频”。
- 交换目录不算 Bot 的产出，不会自动附到消息上。里面放一份 `.gitignore`，不会被提交进用户的仓库。

**上限。** 默认 60 秒超时，清单里用 `timeoutSec` 最多调到 600。用户停止 Bot 时，扩展会收到 MCP 的取消通知。每个扩展最多 20 个工具，每个工具的说明和参数合计不超过 4 KB。工具说明每轮都会发给模型，扩展中心显示它占多少上下文。

<a id="api"></a>

## 6. 扩展调用核心的接口

地址是 `orbis_start` 给的 `api.url`，请求头带 `Authorization: Bearer <令牌>`。

| 请求 | 需要 | 作用 |
|---|---|---|
| `GET /rooms` | `tasks` | 列出可以建任务的会话，带 `roomId`、名字和负责的 Bot |
| `POST /tasks` | `tasks` | 提交任务 |
| `GET /tasks`、`GET /tasks/{id}` | `tasks` | 查自己的任务。列表最多 50 个，不带 `result`，`?open=1` 只列没结束的 |
| `POST /tasks/{id}/cancel` | `tasks` | 取消任务 |
| `POST /actions` | 清单里有 `actions` | 提交对外动作 |
| `GET /actions`、`GET /actions/{id}` | 清单里有 `actions` | 默认列出自己的最新 200 条，`?open=1` 列出全部未结束的动作。用编号取单条详情 |
| `POST /actions/{id}/cancel` | 清单里有 `actions` | 撤回还没执行的动作 |
| `PUT /status` | 无 | 报告自身状态，例如 `{ "state": "attention", "message": "账号登录已过期" }`，恢复后报 `ok` |

扩展和界面的动作列表都省略 `payload` 和 `preview`。`target` 最多 120 字，`summary` 最多 250 字。作者 SDK 的 `ctx.actions.list()` 返回摘要数组，`ctx.actions.get(id)` 返回完整内容。

没有批准接口，也没有读取聊天记录、记忆和密钥的接口。

**`key` 防重复。** 提交任务和动作都要带 `key`：1–80 个字符，只用字母、数字、`-`、`_`。同一个 `key` 重复提交，返回原来那一条，已经结束的也一样。内容变了会报冲突，要换新的 `key`。卸载重装以前用过的动作 `key` 仍算用过，只返回编号和状态。

出错时返回 `{ "error": "说明", "code": "E_KEY_CONFLICT", "retryable": false }`。

| `code` | HTTP | 含义 |
|---|---|---|
| `E_INVALID` | 400 | 字段缺失或格式不对 |
| `E_TOKEN` | 401 | 令牌无效或已更换 |
| `E_PERMISSION` | 403 | 清单里没有声明 |
| `E_ROOM` | 403 | 用户没有允许在这个会话建任务 |
| `E_NOT_FOUND` | 404 | 不存在，或者不是这个扩展提交的 |
| `E_KEY_CONFLICT` | 409 | 同一个 `key`，内容不同 |
| `E_STATE` | 409 | 当前状态不能这样操作 |
| `E_LIMIT` | 429 | 超过上限，稍后可重试 |
| `E_INTERNAL` | 500 | 核心出错，稍后可重试 |

上限：请求体 1 MB，每个扩展同时 3 个未完成任务（扩展中心可调），等待批准的动作 100 条。

<a id="tasks"></a>

## 7. 任务

```json
{
  "key": "week-52-copy",
  "roomId": "room_1",
  "title": "写三条新品文案",
  "detail": "语气轻松，突出新配色",
  "deliverables": ["drafts/week-52.json"],
  "acceptance": ["正好三条", "每条不超过 80 字"]
}
```

- 任务进入现有的[任务引擎](TASK-RUN-PROTOCOL.md)。在群里交给负责人，在私聊里交给那个 Bot。任务卡标明“来自扩展：素材库”。
- 每个任务最多执行 30 次，用完就停下，由用户决定要不要追加。
- `title` 一行，最长 200 字。`detail` 最长 2000 字，更长的资料放进交换目录，在 `detail` 里写路径。
- `deliverables` 最多 20 条，每条 300 字。`acceptance` 最多 20 条，每条 500 字，由独立评审逐条核对，不写就按“已按要求交付”验收。
- 进度看 `phase`：`active` 进行中，`needs_user` 等用户处理，`paused` 已暂停，`done` 已结束。等用户处理或已取消时，`reason` 写明原因。
- 结束后 `state` 是 `completed` 或 `cancelled`，没结束时为空。
- 完成后 `result.summary` 是负责人交付时的原话，最长 8000 字。`result.files` 是通过验收的文件，会复制一份到交换目录，扩展不用额外权限就能读。

```json
{
  "id": "tr_8c1f", "key": "week-52-copy", "roomId": "room_1", "title": "写三条新品文案",
  "phase": "done", "state": "completed", "reason": "",
  "result": {
    "summary": "三条文案写好了，第二条用了新配色的名字。",
    "files": [{ "name": "week-52.json", "path": "<交换目录>/tasks/tr_8c1f/week-52.json", "mime": "application/json", "size": 412 }]
  }
}
```

扩展需要模型时也走这里，由 Bot 来做。v1 没有直接调用模型的接口。

<a id="actions"></a>

## 8. 对外动作

发帖、发邮件、改外部系统的数据都算对外动作。扩展负责提交和执行，批准由用户做，什么时候执行由核心决定。

```text
提交 → pending ──批准──▶ approved ──到时间──▶ executing ──▶ done / failed
          │                 ▲                     │
          ├─ denied         │ 确认没发出          │ 超时、崩溃、断电
          ├─ expired        │                     ▼
          └─ cancelled      └────────────────  unknown ──确认已发出──▶ done
```

```json
{
  "key": "post-1042",
  "type": "share",
  "target": "示例平台 / 官方号",
  "summary": "分享新品图",
  "preview": "**新配色上架**，周五开售",
  "payload": { "text": "新配色上架，周五开售" },
  "files": ["<交换目录>/new.png"],
  "runAt": 1798160400000,
  "expiresAt": 1798164000000
}
```

`preview`、`files`、`runAt`、`expiresAt` 可以不写，时间是毫秒时间戳。

1. **批准什么就发什么。** 提交时核心把内容和附件存一份副本，批准卡显示副本，执行也用副本。卡片可以展开，查看完整的 `payload` 和附件。附件必须来自扩展自己能读的目录。
2. **批准只对这一条有效。** 由用户在界面上批准，没有给扩展和 Bot 的批准接口。沿用「仅限手机确认」设置，打开后电脑上的批准不算数。批准之后，设置、密钥、权限或动作定义变了，还没执行的退回 `pending`，由用户重新确认。变更已授权目录的读写权限、停用期间变更账号再换回原值，都需要重新批准。加 Bot、调上限、安装权限没变的更新，不影响已批准的动作。
3. **卡片发到相关的会话。** 在工具调用里提交时，把 `callId` 放进请求头 `X-Orbis-Call`，卡片就发到那个会话。后台提交可以带 `taskId`，卡片发到那个任务所在的会话。没有相关会话、原会话已删除或隐藏时，卡片发到主控私聊。已发出的卡片原地更新。需要处理但丢失的卡片会在启动、动作变化或读取等待清单时补发。损坏记录只进等待清单，恢复可读后补回卡片。
4. **先记录，再执行。** 核心把 `executing` 写盘后才调用扩展。中途断电，重启后是 `unknown`，不会直接再发一次。
5. **不明就先核对。** 核心让扩展去平台查。确认已发出就收口，确认没发出才重新执行。查不出来，隔 1 分钟、10 分钟、1 小时再查，仍然不行就请用户选择“已经发出”或“没发出，重新发送”。核对期间设置或权限变了，就不再自动核对，直接请用户选择，选“没发出”后回到 `pending`。
6. **记录损坏也不会重发。** 动作 ID 由扩展和 `key` 算出，每个动作一个目录。目录在就说明提交过，读不出内容时停在 `unknown`，由用户按平台上的实际情况选“已经发出”或“没发出”结案，不会再执行。只是一时被别的程序占用的，能读之后自动恢复。
7. **过期不补发。** 没写 `runAt` 的 7 天内有效。写了的默认到点后 1 小时内有效，电脑关机错过时间就标为过期，不会开机后突然发出去。
8. **一次一个。** 同一个扩展同时只执行一个动作。

扩展执行后要说清结果：

| 扩展的返回 | 含义 | 核心怎么做 |
|---|---|---|
| `{ "status": "done", "url": "…" }` | 已发出 | 标为完成，卡片显示链接 |
| `{ "status": "failed", "message": "…" }` | 确定没发出 | 标为失败 |
| `{ "status": "failed", "retryable": true }` | 确定没发出，可以再试 | 有效期内自动再试，最多 3 次 |
| 抛错、超时、进程退出 | 不知道发没发 | 标为不明，写明原因，开始核对 |

记录里的 `approvedBy` 目前只会是 `user`。以后增加自动批准，只改“谁来批准”，其余步骤不变。

<a id="hooks"></a>

## 9. 隐藏工具

核心通过这几个 MCP 工具通知扩展，它们不会出现在 Bot 的工具里。

| 名字 | 什么时候调用 | 返回 | 要不要实现 |
|---|---|---|---|
| `orbis_start` | 每次启动 | `{ "protocol": 1 }` | 必须 |
| `orbis_action_execute` | 执行已批准的动作 | 见第 8 节 | 有 `actions` 时必须 |
| `orbis_action_check` | 核对结果不明的动作 | `done`、`not_done` 或 `unknown` | 强烈建议。没有它，不明的动作都要用户判断 |
| `orbis_event` | 任务或动作的状态变化 | 忽略 | 可选 |

事件只有 `task.changed` 和 `action.changed`，带 `id` 和新状态。它只是提醒，不落盘也不重放。扩展启动时用 `?open=1` 查一遍，补上错过的变化。

<a id="sdk"></a>

## 10. 作者 SDK

`orbis-agent/extension` 由核心提供，不用安装。协议不依赖它，它只是把上面这些包成一个函数。

```js
import { defineExtension } from 'orbis-agent/extension';

defineExtension({
  async start(ctx) {
    // 打开数据，补上停机期间错过的变化
  },

  tools: {
    share: {
      description: '把素材分享到外部平台，会先请用户批准',
      input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      async run({ id }, ctx) {
        const asset = await findAsset(id);
        const action = await ctx.actions.submit({
          key: `share-${id}`,
          type: 'share',
          target: '示例平台 / 官方号',
          summary: `分享 ${asset.title}`,
          payload: { title: asset.title },
          files: [asset.path],
        });
        return `已提交，等用户批准（${action.id}）`;
      },
    },
  },

  actions: {
    share: {
      async execute(action, ctx) {
        const post = await publish(action.payload, action.files, ctx.settings.shareToken);
        return { status: 'done', url: post.url };
      },
      async check(action, ctx) {
        const post = await findPost(action.key, ctx.settings.shareToken);
        return post ? { status: 'done', url: post.url } : { status: 'not_done' };
      },
    },
  },
});
```

- `ctx` 里有 `caller`、`signal`、`settings`、`dataDir`、`exchangeDir`、`log`、`tasks`、`actions`、`status`。
- `ctx.signal` 在调用被取消或扩展停止时触发。停止时最多还有 0.5 秒收尾。
- `console.log` 自动写进扩展日志，不会弄坏协议。
- 访问外网自动走用户的代理设置，回连核心始终直连。
- 发布时尽量把 `key` 带给平台，核对时才查得到。
- `check` 拿不准就返回 `unknown`。平台上暂时查不到，不等于没发出。

开发时可以用[素材库示例](../server/examples/extensions/asset-library/README.md)试跑以下命令。

| 开发命令 | 作用 |
|---|---|
| `orbis ext check <目录> [--settings 文件]` | 按安装规则校验并启动一次，列出工具、动作、上下文估算、实际权限和目录，提示清单与代码的差异以及缺失的核对函数 |
| `orbis ext call <目录> <工具> '<JSON>' [--settings 文件]` | 调用一次工具。PowerShell 可用 `'@参数.json'` 代替 JSON 字符串 |

设置文件是 UTF-8 JSON 对象。结果写到标准输出，日志和错误写到标准错误，失败返回非零退出码。没有全局命令时，可在 `server` 目录用 `node src/index.js ext …`。

每次命令用临时目录，结束后清理。提交任务时用 `demo` 会话，任务和对外动作只校验、打印，不派给 Bot 或执行。扩展代码会实际运行，仍可联网和读写获准的目录，请使用可信代码和单独的测试素材。

<a id="versioning"></a>

## 11. 兼容

- 增加字段、接口或事件不升协议版本。扩展遇到不认识的字段要忽略。
- 改变含义或删除内容才升版本。核心同时支持上一版，至少一个中版本。
- 现有的 MCP 服务照旧，每次调用都要批准。扩展是另一条路，两者互不影响。
- 嵌入用的 `orbis-agent/sdk` 和远程用的 `orbis-agent/client` 不变，只增加同一套任务方法。

<a id="later"></a>

## 12. v1 不做

- 扩展自带的页面。清单保留 `ui` 字段，v1 只有设置表单、批准卡和状态。
- 自动批准、直接调用模型、扩展之间互相调用。
- Node 以外的语言。
- 拦截或改写现有 Bot 的提示词和工具调用。
- 公开市场和自动更新。
