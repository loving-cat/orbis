# AGENTS.md — 给编码 Agent 的入口

本仓库的规矩都写成了**可执行的脚本**。不要读一堆散文，先跑命令。

## 1. 必跑门禁（提交前跑完，任何一条红就先修）

| 管什么 | 命令 |
|---|---|
| 符号/导入/工具 `execute` 形参 | `node scripts/check-js-symbols.mjs` |
| 风格、纯逻辑边界、假绿用例、体积棘轮、图标、循环正则 | `node scripts/check-style.mjs` |
| 文档里的路径与 commit 是否真实存在 | `node scripts/check-spec-progress.mjs` |
| 发版元数据（版本号一致、三个平台身份锁定） | `node scripts/check-release-meta.mjs` |
| 模块地图与源码一致 | `node scripts/sync-module-map.mjs --check` |
| 旧品牌串只许变少 | `node scripts/check-legacy.mjs --strict` |
| 不提交凭据 / 本机路径 | `node scripts/check-secrets.mjs` |
| 第三方许可证清单 | `node scripts/check-licenses.mjs --check` |
| 打包脚本自测 | `node scripts/tests/all.mjs` |
| 服务端全量单测 | `cd server && node tests/all.mjs` |
| 客户端 | `cd app && flutter analyze --no-pub && flutter test --no-pub` |

CI 跑的是同一套（`.github/workflows/ci.yml`）。本地过了不算数，除非命令和 CI 一样。

## 2. 先看哪张表

- **某个文件是干什么的**：`docs/MODULE-MAP.md`（全量索引，自动生成，别手改）。
- **规则本身**：`docs/DEV-RULES.md`（第 1 节每条都有脚本把关；第 2 节 review 时逐条看）。
- **踩过的坑**：`docs/PITFALLS.md`（能被门禁接管的，条目已经缩成"已由门禁 X 拦截"）。
- **发版**：`docs/RELEASE.md`（硬规则，含发布清单）。
- **目录**：`server/src`（Node 服务端，纯 ESM 无构建）、`app/lib`（Flutter，一套代码三端）、
  `server/tests` 与 `app/test`（回归）、`scripts`（门禁与打包）、`native`（Rust 原生助手）。

## 3. 无法机械化的五条红线

1. **拆大文件先抽接口、再搬实现**，同一步里不改行为（否则 review 无法判定"只是搬家"）。
2. **模型或外部系统的结构化输出必须过「解析 → schema/白名单校验 → 归一与降级」**；
   用一个"乱输出"的假实现跑一遍，要降级，不能崩，也不能直接写进状态或 UI。
3. **不猜可测量的行为**：延迟、体积、通过率这类结论要有测试、埋点或 benchmark 撑着，
   报告里贴真实输出；"我估计"不算证据。
4. **能改机制就别加静态提示词**：系统提示里每多一条禁令都是一次永久 token 成本，
   优先在代码里拦住（门禁、schema、默认值）。
5. **一笔提交只做一件事**，说明写"为什么"和实测结果；回归测试先红后绿，
   不许写"永远绿"的空壳用例。

## 4. 两条容易翻车的手工作业

- 改动文件保持 **CRLF**（纯 LF 行 = 0）；`app/pubspec.lock` 必须 0 diff。
- 不要上调 `scripts/file-size-ratchet.json` 的上限；确实拆不开，在提交说明里写
  `ratchet-raise: <路径> <旧>→<新>，原因：…`，review 时逐字核对。
