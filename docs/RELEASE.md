# 发布约定（版本号 / tag / 资产命名）

给 agent 看的：这一页是**硬规则**。能机械化的部分已做成门禁（`scripts/check-release-meta.mjs`，CI 每次都跑），
剩下的靠这里说清。一句话：**版本号只有一个，纯 semver；平台只出现在资产文件名里，绝不出现在 tag 里。**

## 1. tag 必须是纯 semver `vX.Y.Z`

```
✅ v1.3.0
✅ v2.0.0-alpha.1        ← 预发布，必须同时勾 Pre-release（见 §2.1）
❌ v1.3.0-win.20261022
❌ v1.3.0-macos
```

**为什么**：`server/src/update-check.js` 按 semver 解析 tag，`-` 之后算**预发布**，
而预发布**小于**同版本正式版（`compareVersions` 里 `if (!pb.pre.length) return -1`）：

| 远端 tag | 当前版本 | 内置更新检查的结论 |
|---|---|---|
| `v1.2.1` | `1.2.0` | ✅ 提示更新 |
| `v1.2.0-win.20261022` | `1.2.0` | ❌ 「远端版本比当前旧」→ 不提示 |
| `v1.2.1-win.20261022` | `1.2.1` | ❌ 「远端版本比当前旧」→ 不提示 |

**违反会怎样**：这个版本对所有已装用户**永久不可见**，更新提示形同虚设。

## 2. Pre-release 勾选：预发布必须勾，正式版绝不勾

更新检查走 GitHub 的 `/releases/latest`，该接口**不返回** Pre-release 和 Draft。

| 场景 | 勾 Pre-release | 勾错的后果 |
|---|---|---|
| alpha / beta / rc | ✅ 必须 | 稳定版用户会被推上预发布版 |
| 正式版 GA | ❌ 不能 | 这个版本对所有用户不可见（同 §1） |

## 3. 版本号唯一真源是 `server/package.json`

`app/pubspec.yaml` 的 `version:` 核心部分必须与它一致（`+N` 是构建号，只增不减）：

```
server/package.json    "version": "2.1.3"
app/pubspec.yaml       version: 2.1.3+36
```

**两处都必须过 `node scripts/check-release-meta.mjs`**：核心版本一致、合法 semver ——
允许标准预发布 `X.Y.Z-alpha|beta|rc.N`（如 `2.2.0-rc.1`），禁 `-win` / `-macos` / 日期后缀；
`+N` 只能是纯数字。只 bump 一处就是红。

读取方：`server/src/version.js`（`/health`、ws hello、serverInfo 都用它）与各打包脚本（产物名取自它）。

## 4. 资产命名：`orbis-<平台>-v<版本>.<扩展名>`

```
orbis-windows-v1.3.0-setup.exe   ← Windows 一键安装（推荐给普通用户）
orbis-windows-v1.3.0.zip         ← Windows 免安装（要解压自己运行）
orbis-macos-v1.3.0.dmg
orbis-android-v1.3.0.apk
```

平台词**两侧必须有分隔符**：`PLATFORM_RULES` 用 `[-_. ]win[-_. ]` 这种带边界的匹配，
因为无锚点的 `/win/` 会命中 `darwin`，把 Mac 包推给 Windows 用户。
**不要把 `.zip` 当万能兜底**：zip 判不出平台，`pickAssetFor()` 返回 `null`，App 只能退化成「打开发布页」。

**同时挂 setup.exe 和 zip 时**：`PLATFORM_RULES` 里 `.exe` 排在平台词之前，
`pickAssetFor()` 按规则序号取最优，所以选中的一定是安装包，跟上传顺序无关
（回归在 `server/tests/update-check.mjs`）。

## 5. 多平台可以增量挂到同一个 release

各平台构建时间不同，不必等齐：`gh release upload v1.3.0 dist/orbis-windows-v1.3.0.zip --clobber`。
找不到本平台资产的客户端会自动退到发布页（`UpdateInfo.canDownload == false`），不会崩也不会装错包。
**tag 与 commit 的对应关系要写进 release notes**，否则 Mac 端后补 DMG 时不知道从哪个提交构建。

## 6. 三个「永远不删」的身份标识（已由门禁锁定）

| 标识 | 值 | 为什么不动 |
|---|---|---|
| Android `applicationId` | `com.pibot.pi_bot` | 改了手机装不上更新，必须卸载重装（聊天数据在应用私有目录） |
| macOS `PRODUCT_BUNDLE_IDENTIFIER` | `io.pibot.piBot` | 改了等于新应用：权限、钥匙串、偏好全部重来 |
| Inno `AppId` GUID | `{{7A31C4E8-…}` | 升级替换旧安装靠它；改了会并列装两份 |

这三条由 `scripts/check-release-meta.mjs` 判定（读 `app/android/app/build.gradle.kts`、
`app/macos/Runner/Configs/AppInfo.xcconfig`、`scripts/installer/orbis.iss`）。改之前先想清楚上面那三条后果。

## 7. 提交身份只用 noreply 邮箱

仓库是公开的，**每个提交的作者 / 提交者邮箱任何人都能看到**，而且进了历史就删不掉。

```bash
# 每台开发机、每个 agent 环境都要设（地址在 GitHub 设置 → Emails 里看）
git config --global user.email "<id>+<账号>@users.noreply.github.com"
```

**违反会怎样**：macOS 没配邮箱时 git 会用 `用户名@主机名.local` 把主机名公开；用 QQ 邮箱等于公开 QQ 号。
两种都发生过（2026-10），只能改写整个历史、强推全部分支和 tag 来清 —— 提交前自己先跑：

```bash
node scripts/check-secrets.mjs --push origin/main HEAD
```

## 发布清单

```bash
# 1. 在 main 上确认工作区干净、门禁全绿
cd server && node tests/all.mjs
cd ../app && flutter analyze --no-pub && flutter test --no-pub
cd .. && node scripts/check-style.mjs && node scripts/check-spec-progress.mjs \
  && node scripts/check-release-meta.mjs && node scripts/sync-module-map.mjs --check \
  && node scripts/check-secrets.mjs
# 2. bump 版本（server/package.json + app/pubspec.yaml 两处，check-release-meta 当场核对）
# 3. 提交 + 打 tag + 推（tag 必须是纯 semver）
git commit -am "chore(release): X.Y.Z" && git tag vX.Y.Z && git push origin main vX.Y.Z

# 4. 各平台构建（从 tag 对应的提交构建，不要从半路的分支）
# 4a. Windows 原生 helper 先编（干净机器上必须做；产物在 server/resources/）
#     没改 native/ 时可以不编：两条各加 -Check 跑一次（核 exe 在、版本对、sha256 对），
#     都打印 OK 才能跳过。check-spec-progress 不核这些 exe（gitignore 的产物它按约定跳过）
powershell -File scripts/build-sandbox-win.ps1      # → server/resources/orbis-sandbox.exe
powershell -File scripts/build-desktop-win.ps1      # → server/resources/orbis-desktop-win.exe
# 4b. 安装包与客户端产物
# Windows 随包分发时固定使用 Node v24.18.0，非捆绑模式和 macOS 仍使用系统 Node。
powershell -File scripts/pack-windows.ps1 -WithNode -Zip   # dist/orbis-windows{,.zip}
powershell -File scripts/pack-windows-setup.ps1            # dist/orbis-windows-v<版本>-setup.exe
./scripts/pack-macos.sh                                    # dist/orbis-macos-v<版本>.dmg
node scripts/pack-android.mjs                              # dist/orbis-android-v<版本>.apk

# 5. 建 release（预发布 → ★必须勾 --prerelease；正式版 → ★绝不勾）
gh release create vX.Y.Z --title "Orbis vX.Y.Z" --notes-file <说明> \
  dist/orbis-windows-vX.Y.Z-setup.exe dist/orbis-windows-vX.Y.Z.zip \
  dist/orbis-macos-vX.Y.Z.dmg dist/orbis-android-vX.Y.Z.apk
```

### npm 包（`orbis-agent`，T2.6）

SDK 是**另一个发布物**：安装包和 npm 包各自发布，但版本号同源（都是 `server/package.json`）。

```bash
# 随包分发的依赖里有 GPL/AGPL 就是事故。它读 server/node_modules 与 app/.dart_tool/package_config.json，
# 所以**必须先**两边依赖都装好：
cd server && npm install && cd ../app && flutter pub get && cd ..
node scripts/check-licenses.mjs --check

cd server
npm run check:pack           # files 白名单 / 体积上限 / exports.types 指向
npm run check:pack-install   # 空目录 npm i <tgz>，再跑一遍 examples/sdk/01
npm publish --tag alpha      # 预发布一律用 dist-tag，不要抢 latest
```

要点：`prepack` 会自动重建 `types/` 并复制 `LICENSE` 与 `docs/SDK.md`（三者都不入库）；
`files` 是**白名单**，新增运行时目录要显式加；`exports` 每项必须带 `types`、`./package.json` 必须可达；
体积上限在 `server/scripts/check-pack.mjs`（解包 12MB / 压缩 4MB），要调大先说清「多出来的是什么」。
**tgz 必须在干净 clone 上打**，且不进 git（`server/*.tgz` 已 ignore），交付走 release 附件。

## 预发布版的三个「不能用完整版本号」的地方

完整版本（`2.1.3-alpha.1`）只用在：tag / 资产名 / 服务端 API 返回 / 界面展示。
下面三处**必须是纯数字**，否则编译/签名/安装会直接失败（脚本已处理，改脚本时别改回去）：

| 位置 | 要求 | 谁在算 |
|---|---|---|
| Windows PE 版本资源（`VersionInfoVersion`） | `A.B.C.D` | `scripts/pack-windows-setup.ps1` 传 `/DAppFileVersion=<X.Y.Z>.0` |
| macOS `CFBundleShortVersionString` | `X.Y.Z` | `scripts/pack-macos.sh` 传 `--build-name=<X.Y.Z>` |
| Android `versionCode` | 整数 | `app/pubspec.yaml` 的 `+N` |

## 平台差异不要写进版本号

同一个版本号 = 同一份代码 = 同一套服务端。平台差异只体现在**构建产物**和
`docs/WINDOWS.md` / `docs/MACOS.md` 的验收记录里。两个平台各要独立版本号，说明代码又分叉了 ——
那是[平台边界与共享规则](PLATFORMS.md) 要解决的问题。

## 仍在使用的 CLI

```bash
orbis migrate --dry-run   # 只报告会搬什么；旧目录迁移，幂等、只复制不删除
orbis prune-orphans --older-than 7d --apply   # 孤儿房间/会话挪到 orphans-backup-<时间戳>/
orbis restore-state       # state.json 用不了时，用上次正常的备份恢复；原来的文件挪进 state-backup/
```

删除数据必须由用户显式触发：启动时只做「把卡在 streaming 的消息改成已中断」的收尾，**不删文件**。

> 1.4 / 1.7 → 2.0 的过渡（弃用告警版、`@remove-2.0` 兼容层、破坏性变更表、逐版回滚步骤）
> 已随 2.0 GA 走完并从正文移除；需要考古时看 `git log --follow -- docs/RELEASE.md`。
