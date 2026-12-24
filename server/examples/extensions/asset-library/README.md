# 素材库扩展

这个示例用四个工具完成一条流程。登记素材后，请获授权的 Bot 写文案。用户可以先看分享目标、文案和图片副本，确认后才由宿主调用执行器。本地模拟平台可以故意丢失回执，方便观察自动核对。

## 先试运行

使用支持扩展的 Orbis 2.2 开发版和 Node.js 22.19 或更高版本。在仓库的 `server` 目录或已安装的 npm 包 `orbis-agent` 根目录运行。扩展目录是 `examples/extensions/asset-library`，SDK 由宿主提供，示例无需安装依赖。

先建一个空的测试素材目录，在扩展目录和素材目录**之外**保存 `settings.json`。把 `folder` 换成本机已存在目录的绝对路径。Windows 可以用正斜杠。令牌可选，模拟平台不验证令牌，不要填写真实凭据。

```json
{
  "folder": "/tmp/orbis-assets",
  "platform": "http://127.0.0.1:19381"
}
```

使用 Bash 或 zsh 时，先检查声明、工具、动作、权限与上下文用量，再用不同命令登记和查找同一份素材。

```sh
sample=examples/extensions/asset-library
orbis ext check "$sample" --settings settings.json
orbis ext call "$sample" add '{"id":"spring","title":"新品海报","category":"春季"}' --settings settings.json
orbis ext call "$sample" search '{"keyword":"海报","category":"春季"}' --settings settings.json
orbis ext call "$sample" request-copy '{"id":"spring","roomId":"demo"}' --settings settings.json
orbis ext call "$sample" share '{"id":"spring","key":"spring-1"}' --settings settings.json
```

如果全局命令不可用，在仓库的 `server` 目录里把 `orbis` 换成 `node src/index.js`。PowerShell 可以将参数写进 UTF-8 JSON 文件，避免命令行吞掉双引号。

```powershell
$sample = "examples/extensions/asset-library"
$folder = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString()))
@{ folder = $folder.FullName } | ConvertTo-Json | Set-Content settings.json -Encoding UTF8
@{ id = "spring"; title = "新品海报"; category = "春季" } | ConvertTo-Json | Set-Content add.json -Encoding UTF8
@{ keyword = "海报" } | ConvertTo-Json | Set-Content search.json -Encoding UTF8
node src/index.js ext check $sample --settings settings.json
node src/index.js ext call $sample add "@add.json" --settings settings.json
node src/index.js ext call $sample search "@search.json" --settings settings.json
```

CLI 预演使用本次命令专属的临时台账和交换目录。任务只打印，不派给 Bot。分享只打印待批准的动作，不联系平台。工具可以实际修改授权的素材目录，所以请用测试目录。预演结束后交换目录里的图片和演示任务、动作都会消失。素材目录只保存素材与真实交付的文案，任务编号、动作编号及请求关联保存在扩展自己的数据目录。用已有素材预演派稿或分享，不会覆盖真实关联。

## 只有桌面版时

桌面安装包不含此示例。把仓库 `server/examples/extensions/asset-library` 整个目录，或 npm 包内同名示例，复制到一个可写的测试目录。在测试目录下准备上面的设置和参数文件。

Windows 在安装目录找到 `node.exe` 和 `server` 文件夹，将下方的 `$app` 设为实际安装目录。如果没有随包的 Node，用系统的 `node` 代替 `& "$app/node.exe"`。

```powershell
& "$app/node.exe" "$app/server/src/index.js" ext check ./asset-library --settings settings.json
& "$app/node.exe" "$app/server/src/index.js" ext call ./asset-library add "@add.json" --settings settings.json
& "$app/node.exe" "$app/server/src/index.js" ext call ./asset-library search "@search.json" --settings settings.json
```

macOS 使用系统 Node，并按实际安装位置调整应用路径。

```sh
entry="/Applications/Orbis.app/Contents/Resources/server/src/index.js"
node "$entry" ext check ./asset-library --settings settings.json
node "$entry" ext call ./asset-library search '{}' --settings settings.json
```

## 在宿主中试一次分享

1. 在示例目录用 `node mock-platform.mjs` 启动本机模拟平台。要模拟第一次接收成功后断开连接，改用 `node mock-platform.mjs --drop`。只监听本机 19381 端口，数据在内存中，重启会清空。演示期间请保持同一进程运行。
2. 安装素材库目录，填写可读写的测试素材目录，把扩展分给要调用工具的 Bot，并授权一个用于写文案的会话，最后启用扩展。示例只声明任务权限和这个素材目录，不需要整个工作区或子进程权限。
3. 将一张 `cover.png` 放到素材目录的顶层。调用 `add`，传入 `{"id":"cover","title":"新品海报","category":"春季","file":"cover.png"}`。素材编号用 1 到 48 个小写字母、数字、短横线或下划线，以字母或数字开头。编号不可重复。图片可选，支持 PNG、JPEG、WebP 和 GIF。
4. 调用 `request-copy`，传入 `id` 和实际获授权的 `roomId`。验收通过后，扩展从任务详情取回负责人的交付正文，写入素材记录。还没写完时再调用会返回原任务，写完或取消后再调用就是重写。调用 `search`，用 `keyword` 或 `category` 过滤，返回文案、最近一次分享状态和图片的交换目录路径。Bot 可将该路径交给 `send_image`。图片丢失或记录损坏的素材会带上 `error`，不影响查其他素材。
5. 调用 `share`，传入 `{"id":"cover","key":"cover-1","target":"示例平台 / 官方号"}`。没有文案时用标题。核对目标、预览和图片，在配对手机上批准。平台只会收到批准时的副本。用 `GET http://127.0.0.1:19381/posts/cover-1` 核对结果，再次检索素材时应看到 `shareStatus` 为 `done`。

## 改成自己的扩展

- 在 `orbis-extension.json` 和 `main.js` 里同步声明工具名。查询选 `read`，登记和派任务选 `write`，提交外发选 `outbound`。修改后用 `ext check` 复查。
- `add` 把元数据先写入临时文件，再改名为 `orbis-asset-<id>.json`。图片保留在原处。任务完成事件和启动补读都会按任务编号对照素材，避免漏掉停机期间的交付。
- 每次**新的**分享需要新的 `key`，同一请求重试沿用原编号。平台收到 `POST /posts/<key>` 后按编号去重。若连接中断，扩展用 `GET /posts/<key>` 核对。只有编号、目标、文字和图片都与批准时的内容匹配，且收到明确的 `done`，才确认已发出。编号冲突时平台返回带 `conflict` 的 409，本次分享以失败结束，不再重发。收到带 `not_done` 的 404 才认定未发出。其他回执保持结果不明，交给宿主继续核对。
- 模拟平台接受 JSON 字段 `target`、`text` 和 Base64 编码的 `image`，总计最多 16 MiB。接入其他平台时，需要适配 `publish` 的请求格式、幂等键与回执校验。实际服务应持久保存幂等记录。平台地址使用 HTTPS 或本机 HTTP。令牌通过密钥设置 `token` 提供，不写进工具参数、源码或素材记录。
