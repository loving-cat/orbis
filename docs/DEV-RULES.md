# Orbis 开发铁规（v1.2）

> 给人和 AI Agent 的**入口页**：这里只写规则本身，细节在别处。
>
> · 权限层收束计划（第 0、1 节讲边界与验收）：[`spec-convergence-v1.md`](spec-convergence-v1.md)
> · 每个源文件干什么：[`MODULE-MAP.md`](MODULE-MAP.md)
> · 踩过的坑（血泪史）：[`PITFALLS.md`](PITFALLS.md)
>
> 分工很干脆：**第 1 节每条都有脚本把关**，违反就是红；**第 2 节不自动检查**，
> review 时逐条看。拿不准某条属于哪一节，就问「有没有脚本能把它判红」。

## 1. 铁规（每条都有脚本把关）

统一格式：**规则 → 检查脚本 → 红了怎么办**。

### 1.1 文件体积：新文件 <= 500 行，历史大文件只降不升

- 新运行时文件不超过 500 行。历史名单中的文件同时受 `scripts/file-size-ratchet.json` 上限和
  基准提交实际行数约束，取两者中较小的值。降到 450 行及以下才移出名单。
  `pi-runner.js` 和 `runner` 中原先超过 500 行的模块也按实际行数防止增长。
  纯文案词典不参与体积检查。
  当前 >= 2000 行的有 7 个，是这块的重点：
  `app/lib/screens/chat_screen.dart`、`app/lib/app_state.dart`、`server/src/store.js`、
  `server/src/tasks/task-supervisor.js`、`server/src/tools.js`、`server/src/http.js`、
  `app/lib/widgets/room_panel.dart`。
- `node scripts/check-style.mjs` 默认将工作树与本地 `HEAD` 比较，包含已暂存的修改。
  审查已提交的改动时用 `node scripts/check-style.mjs --ratchet-base=HEAD~1`，
  也可指定其他基准提交。显式指定的提交必须在本地可读。无 Git 副本仅检查静态上限。
  CI 在 Linux 上额外对比推送前的提交或 PR 目标提交，覆盖整批变更。首次创建分支没有历史基准时保留常规检查。
- 超出基准或列表上限时，将新增逻辑拆成独立模块；调整 `scripts/file-size-ratchet.json` 不会豁免与基准提交的净增长检查。
- 禁止为了压缩行数而删除或掏空 `★` 踩坑/不变量注释；确实需要先拆再改时，先做纯重构拆出子模块。
- 名单上限只降不升，日常收紧与清理已达标条目（<= 450 行）用：
  `node scripts/check-style.mjs --tighten-ratchet`（会顺带摘掉已删除和已降到移出线以下的条目）。

### 1.2 纯逻辑模块的依赖、时钟与回归测试

- 纯逻辑模块在文件头说明边界，不引入 store、config 或 IO。时钟由参数传入，
  允许使用 `now = Date.now()` 作为可注入的默认值。
- 在 `scripts/check-style.mjs` 的 `PURE_MODULES` 登记模块，回归默认放在 `server/tests/` 下的
  同名 `.mjs` 文件。共用一套业务夹具或保留测试子目录时，用 `TEST_OVERRIDES` 明确映射。
  所有对应测试必须在 `server/tests/all.mjs` 注册。
- 运行 `node scripts/check-style.mjs` 校验登记、依赖和时钟。
- **红了怎么办**：把 IO、随机、时钟移到调用方；补一个真会失败的测试，别写空壳。

### 1.3 runner 单向依赖与行数预算

- **规则**：`server/src/pi-runner.js` <= 850 行；`server/src/runner/*.js` <= 1350 行；
  `runner/*.js` 不许反向导入 `server/src/pi-runner.js`。
- **检查**：`node scripts/check-style.mjs`
- **红了怎么办**：共用能力下沉到独立模块，runner 之间用显式参数，不要回指外观层。

### 1.4 测试不许假绿

- **规则**：同步 runner 里不许挂 async 用例；异步 runner 里每个 `test(...)` 都要 `await`。
  丢掉 promise 的用例会打印 ✓ 但断言从没跑过。
- **检查**：`node scripts/check-style.mjs`（末尾的假绿守卫）
- **红了怎么办**：给 runner 换成串行 await 写法，或把用例改成同步。

### 1.5 能力清单只有一个真源

- **规则**：新增能力/工具只改 `server/src/capabilities.js`；派生层里不许再手写工具名。
- **检查**：`node server/scripts/check-capability-drift.mjs`
- **红了怎么办**：删掉派生层里手写的名字，让它从真源派生。

### 1.6 文档与代码一致

- **规则**：权限层的一致性（只读漂移 / allow 档覆盖 / 新主体 / 审计完整 / 窄范围
  fail-closed / 空范围不限等）必须与文档同步；`app/pubspec.lock` 的源必须是官方源。
- **检查**：`node server/scripts/check-consistency.mjs`
- **红了怎么办**：按输出点名的那一项，改代码或改对应文档，别只改一边。

### 1.7 台账里的路径与 commit 必须真实存在

- **规则**：`docs/` 台账反引号里的仓内路径要真实存在；引用的 commit 要在 HEAD 历史上。
- **检查**：`node scripts/check-spec-progress.mjs`
- **红了怎么办**：路径写错就改路径；还没落地的用“待新增 / 未开始”这类标记写在同一行。

### 1.8 不新增旧品牌残留

- **规则**：旧品牌串（env 前缀 / 请求头 / 包名 / 原生产物）只许变少，不许新增。
- **检查**：`node scripts/check-legacy.mjs --strict`
- **红了怎么办**：新代码用新名字；确实要引用历史，用行内豁免标记并写清理由。

### 1.9 不提交凭据、token、本机私密路径

- **规则**：仓库里不出现密钥、token、个人目录绝对路径；日志与错误信息也不回显它们。
- **检查**：`node scripts/check-secrets.mjs`（CI 另有 secret scan）
- **红了怎么办**：换成占位符或环境变量；已经提交过的要轮换凭据，删文件不算完。

### 1.10 依赖锁定、只走官方源

- **规则**：Flutter 依赖用锁文件安装（`flutter pub get --enforce-lockfile`）；
  `app/pubspec.lock` 里不许出现镜像地址。
- **检查**：`node server/scripts/check-consistency.mjs` 的锁文件那一项
- **红了怎么办**：把 `PUB_HOSTED_URL` 换回官方源再解析，别提交镜像版锁文件。

### 1.11 测试与类型检查全绿

- **规则**：仓库的全量测试、脚本自测、analyze 都必须绿才能提交（命令见第 3 节）。
- **检查**：就是你手里那条命令；CI 全量跑一遍。
- **红了怎么办**：先修红的，再谈新功能。别用“本地过了”当理由跳过。

### 1.12 第三方许可证清单与代码一致

- **规则**：`docs/LICENSES.md` 必须覆盖当前依赖树里实际装进来的第三方包，
  且与代码/锁文件对得上（Node 侧 `package.json` + 递归 `node_modules`、Dart 侧
  `pubspec.lock`）。**GPL / AGPL 等不兼容许可证不许随包分发**；依赖增删、版本
  变化后必须同步更新清单，不许靠“清单里没写就当作没有”。
  分档判定：直接依赖漏登记 → 红；传递依赖与平台专用包 → 只提示；带锁文件源的
  生态（pubspec / cargo）按版本严判。
- **检查**：`node scripts/check-licenses.mjs --check`（清单 ↔ 机器对账，已进 CI 的
  server job 与 app job）
- **红了怎么办**：按输出把缺的条目补进 `docs/LICENSES.md`（带版本与许可证），
  发现不兼容许可证就先换依赖或停用，别只改清单蒙过去；新依赖的一笔提交里
  一起补清单。

### 1.13 符号必须导得进来、工具 `execute` 必须两参

- **规则**：`server/src` 里不许有「用了没导」「导了对方没有」「模块路径写错」；
  工具定义的 `execute` 要么是 `(_toolCallId, params)` 起步，要么是真无参 / 恒拒绝的占位工具。
  这一类事故的共同点是**编译期就能判、运行期才炸**（被 try/catch 吞掉，或只在某条分支上）。
- **检查**：`node scripts/check-js-symbols.mjs`（TS2304/2552/2305/2307/2614 + AST 形参检查；
  CI 挂在装了 devDependencies 的 sdk-types job）
- **红了怎么办**：漏导就补 import；路径写错就改路径；工具形参按 SDK 签名写。
  别用 try/catch 把它藏起来 —— 被吞掉的 ReferenceError 只会变成「功能静默失效」。

### 1.14 Flutter 图标只用 Lucide、循环里不重新编译正则

- **规则**：新代码一律 `LucideIcons.*`（存量 `Icons.*` 只降不升，基线在
  `scripts/style-guards.mjs` 的 `ICONS_BASELINE`）；`for` / `while` / `do` 的**循环体**里
  不许 `new RegExp(...)` / `RegExp(...)`（循环头里构造只编译一次，允许）。
- **检查**：`node scripts/check-style.mjs`（风格守卫部分，判定在 `scripts/style-guards.mjs`）
- **红了怎么办**：图标换成 `LucideIcons.*`；正则提到函数顶部/模块级 `final` 缓存起来。
  确实必须每轮重建的，在那一行（或上一行）写 `regex-loop-ok: <原因>` 并说明为什么。

### 1.15 发版元数据锁定

- `server/package.json` 与 `app/pubspec.yaml` 的核心版本一致且都是合法 semver，
  允许标准预发布 `X.Y.Z-alpha|beta|rc.N`，禁 `-win`、`-macos` 和日期后缀。
  Flutter 版本必须带一个正整数构建号 `+N`。当前正式版基线为 `2.1.5+38`，
  同版开发可保持 `+38`，更换核心版本必须递增。每次正式发布后按正式标签的
  `app/pubspec.yaml` 同步 `scripts/check-release-meta.mjs` 中的 `PUBLISHED`，供无 Git 副本校验。
- Android `applicationId`、macOS `PRODUCT_BUNDLE_IDENTIFIER`、Windows Inno `AppId` 三个
  身份标识不许改（后果见 `docs/RELEASE.md` §6）。
- **检查**：`node scripts/check-release-meta.mjs`（CI 的 server job）
- **红了怎么办**：版本号只改一处就补另一处；三个标识确实要改，先读 `docs/RELEASE.md`
  确认你接受「装不上更新 / 权限全失效 / 并列装两份」的后果。

### 1.16 模块地图必须与源码一致

- **规则**：`docs/MODULE-MAP.md` 的全量索引段由生成器维护（文件清单 + 文件头首句），
  不许手改；加文件、改文件头之后要重新生成。
- **检查**：`node scripts/sync-module-map.mjs --check`
- **红了怎么办**：`node scripts/sync-module-map.mjs --write` 重新生成并一起提交。
  想改某个文件的职责说明，去改那个文件开头的注释。

## 2. 评审清单（不自动检查，review 时逐条看）

- **新业务域不进那 7 个超大文件。** 拆大文件时先抽接口、再搬实现，同一步里不改行为。
- **模型/外部系统的结构化输出**必须过「解析 → 白名单或 schema 校验 → 归一与降级」，
  不能直接写进状态或 UI。用一个“乱输出”的假实现跑一遍，系统应该降级而不是崩。
- **改系统提示或工具描述要带回归测试。** 能用机制或 promptSnippet 解决的，不加静态规则。
- **控制流尽量平**（卫语句、查表）。热路径上不做 IO，也不做序列化
  （「循环里 `new RegExp`」已经从这一节升到 1.14 的硬门禁）。
- **注释写“为什么”和外部平台的怪癖。** 改代码时顺手清掉过时或错位的注释；
  插入新函数时别把旧 JSDoc 挤离它原来的函数。
- **日志和错误信息不回显 token、凭据、本机私密路径**，包括 URL 里的 `?token=`。
- **一笔提交只做一件事**，写清为什么、附实测结果；回归测试要先红后绿。
- **交叉 review**：问题清单带严重度和位置；开发方逐条判定「真问题 / 误报 / 延后」
  并写理由，不照单全改。

## 3. 提交前自检（可直接复制，与 `.github/workflows/ci.yml` 一致）

```powershell
node scripts/check-js-symbols.mjs
node scripts/check-style.mjs
node scripts/check-spec-progress.mjs
node scripts/check-release-meta.mjs
node scripts/sync-module-map.mjs --check
node scripts/check-legacy.mjs --strict
node scripts/check-secrets.mjs
node scripts/check-licenses.mjs --check
node scripts/tests/all.mjs
cd server; node scripts/check-capability-drift.mjs; node scripts/check-consistency.mjs; node tests/all.mjs; cd ..
cd app; $env:PUB_HOSTED_URL='https://pub.dev'; flutter pub get --enforce-lockfile; flutter analyze --no-pub; flutter test --no-pub; cd ..
```

另外三项手工检查：

- `git ls-files -i -c --exclude-standard` 输出为空（没有被 .gitignore 挡掉却已入库的文件）；
- 改过的文件里没有纯 LF 行（Windows 换行门禁会翻车）；
- `app/pubspec.lock` 没有意外改动。

只在 CI 跑、本地按需跑（需要 dev 依赖）：

- `npm run types`、`npm run check:types`
- `npm run check:pack`、`npm run check:pack-install`
- 原生助手版本检查、各平台构建与打包

## 4. 增补规则

- **新的铁规必须和它的检查脚本放在同一笔提交里。** 没有脚本的规则只能进第 2 节。
- 规则只在 CI 里能红、本地跑不动的，要在规则里写清“为什么”，别让人以为自己漏跑了。

### 变更记录（只记版本与重大变迁）

| 版本 | 主要变迁 |
|---|---|
| v1.2 | 新增 1.13「符号与工具签名」（`scripts/check-js-symbols.mjs`，编译期拦漏导/坏路径/单参 execute）、1.14「图标与循环正则」（`scripts/style-guards.mjs`）、1.15「发版元数据锁定」（`scripts/check-release-meta.mjs`）、1.16「模块地图同步」（`scripts/sync-module-map.mjs --check`）；「不在循环里 `new RegExp`」从第 2 节升到 1.14；第 3 节自检同步加四条命令。 |
| v1.1 | 补 1.12「第三方许可证清单与代码一致」（`scripts/check-licenses.mjs --check` 已是真闸门，进 CI 的 server job 与 app job），第 3 节提交前自检同步加入该命令。 |
| v1.0 | 首版：把散在 check-style / check-capability-drift / check-consistency / check-spec-progress / check-legacy / check-secrets 里的铁规收拢成一页；新增文件体积棘轮（500 行上限 + 历史大文件只降不升 + `ratchet-raise` 口子）；评审清单与提交前自检独立成节。 |
