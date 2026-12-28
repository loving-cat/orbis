# 第三方组件许可证清单

> 由 `node scripts/check-licenses.mjs` 生成，**不要手改**。
> 来源是"真的装在机器上的东西"（`server/node_modules`、`app/.dart_tool`、`native/*/Cargo.lock`），
> 不是手写的依赖列表 —— 规格 §14.2 要求核对的是锁文件与打包清单，不是记忆。

生成时间：2026-12-28　｜　共 362 个组件：✅ 宽松 361　⚠️ 需复核 1

## 判定规则

| 判定 | 包含 | 处置 |
|---|---|---|
| ✅ 宽松 | MIT / ISC / Apache-2.0 / BSD / 0BSD / Unlicense / CC0 / PSF-2.0 | 可以随包分发 |
| ⚠️ 需复核 | LGPL / MPL / EPL / CDDL / CC-BY / 复合表达式 | 人看一眼：动态链接、修改义务、署名要求 |
| ⛔ 不可用 | GPL / AGPL / SSPL | 随包分发会传染，必须换掉 |
| ❓ 未知 | 读不到 license 字段，目录里也没 LICENSE | 当成不可用，直到核实 |

## ⚠️ 需复核

- **duck@0.1.12** — BSD

## 全量清单

| 组件 | 版本 | 许可证 | 判定 | 来源 |
|---|---|---|---|---|
| @anthropic-ai/sdk | 0.129.0 | MIT | ✅ 宽松 | node_modules |
| @aws-sdk/client-bedrock-runtime | 3.1127.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/core | 3.978.3 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-env | 3.972.74 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-http | 3.972.76 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-ini | 3.973.19 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-login | 3.972.81 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-node | 3.972.86 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-node | 3.972.82 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-process | 3.972.74 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-sso | 3.973.18 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/credential-provider-web-identity | 3.972.80 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/eventstream-handler-node | 3.972.36 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/middleware-eventstream | 3.972.31 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/middleware-websocket | 3.972.56 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/nested-clients | 3.997.48 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/signature-v4-multi-region | 3.996.48 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/token-providers | 3.1150.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/token-providers | 3.1127.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/types | 3.974.6 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws-sdk/xml-builder | 3.972.41 | Apache-2.0 | ✅ 宽松 | node_modules |
| @aws/lambda-invoke-store | 0.3.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| @babel/runtime | 7.29.10 | MIT | ✅ 宽松 | node_modules |
| @earendil-works/pi-agent-core | 1.12.0 | MIT | ✅ 宽松 | node_modules |
| @earendil-works/pi-ai | 1.12.0 | MIT | ✅ 宽松 | node_modules |
| @earendil-works/pi-codemode | 1.12.0 | MIT | ✅ 宽松 | node_modules |
| @earendil-works/pi-coding-agent | 1.12.0 | MIT | ✅ 宽松 | node_modules |
| @earendil-works/pi-mcp | 1.12.0 | MIT | ✅ 宽松 | node_modules |
| @earendil-works/pi-schema | 1.12.0 | MIT | ✅ 宽松 | node_modules |
| @earendil-works/pi-telemetry | 1.12.0 | MIT | ✅ 宽松 | node_modules |
| @earendil-works/pi-tui | 1.12.0 | MIT | ✅ 宽松 | node_modules |
| @google/genai | 3.6.1 | Apache-2.0 | ✅ 宽松 | node_modules |
| @isaacs/nonrecursive-glob-match | 1.1.13 | BlueOak-1.0.0 | ✅ 宽松 | node_modules |
| @napi-rs/canvas | 0.1.80 | MIT | ✅ 宽松 | node_modules |
| @napi-rs/canvas-win32-x64-msvc | 0.1.80 | MIT | ✅ 宽松 | node_modules |
| @protobufjs/aspromise | 1.1.2 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @protobufjs/base64 | 1.1.2 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @protobufjs/codegen | 2.0.5 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @protobufjs/eventemitter | 1.1.1 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @protobufjs/fetch | 1.1.1 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @protobufjs/float | 1.0.2 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @protobufjs/path | 1.1.2 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @protobufjs/pool | 1.1.0 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @protobufjs/utf8 | 1.1.2 | BSD-3-Clause | ✅ 宽松 | node_modules |
| @silvia-odwyer/photon-node | 0.3.4 | Apache-2.0 | ✅ 宽松 | node_modules |
| @smithy/core | 3.36.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| @smithy/credential-provider-imds | 4.5.2 | Apache-2.0 | ✅ 宽松 | node_modules |
| @smithy/fetch-http-handler | 5.8.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| @smithy/node-http-handler | 4.12.1 | Apache-2.0 | ✅ 宽松 | node_modules |
| @smithy/signature-v4 | 5.7.4 | Apache-2.0 | ✅ 宽松 | node_modules |
| @smithy/types | 4.19.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| @stablelib/base64 | 1.0.1 | MIT | ✅ 宽松 | node_modules |
| @types/node | 26.6.11 | MIT | ✅ 宽松 | node_modules |
| @types/retry | 0.12.0 | MIT | ✅ 宽松 | node_modules |
| @xmldom/xmldom | 0.8.15 | MIT | ✅ 宽松 | node_modules |
| adler-32 | 1.3.1 | Apache-2.0 | ✅ 宽松 | node_modules |
| adler2 | 2.0.1 | 0BSD OR MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| agent-base | 9.0.0 | MIT | ✅ 宽松 | node_modules |
| agent-base | 7.1.4 | MIT | ✅ 宽松 | node_modules |
| ansi-regex | 5.0.1 | MIT | ✅ 宽松 | node_modules |
| ansi-styles | 4.3.0 | MIT | ✅ 宽松 | node_modules |
| argparse | 1.0.10 | MIT | ✅ 宽松 | node_modules |
| args | 2.7.0 | MIT | ✅ 宽松 | pubspec |
| async | 2.13.1 | MIT | ✅ 宽松 | pubspec |
| balanced-match | 4.0.4 | MIT | ✅ 宽松 | node_modules |
| base64-js | 1.5.1 | MIT | ✅ 宽松 | node_modules |
| bignumber.js | 9.3.1 | MIT | ✅ 宽松 | node_modules |
| bitflags | 1.3.2 | MIT/Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| boolbase | 1.0.0 | ISC | ✅ 宽松 | node_modules |
| boolean_selector | 2.1.2 | MIT | ✅ 宽松 | pubspec |
| bowser | 2.14.1 | MIT | ✅ 宽松 | node_modules |
| brace-expansion | 5.0.12 | MIT | ✅ 宽松 | node_modules |
| buffer-equal-constant-time | 1.0.1 | BSD-3-Clause | ✅ 宽松 | node_modules |
| camelcase | 5.3.1 | MIT | ✅ 宽松 | node_modules |
| cfb | 1.2.2 | Apache-2.0 | ✅ 宽松 | node_modules |
| cfg-if | 1.0.5 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| chalk | 6.0.0 | MIT | ✅ 宽松 | node_modules |
| characters | 1.4.1 | MIT | ✅ 宽松 | pubspec |
| cheerio | 1.2.0 | MIT | ✅ 宽松 | node_modules |
| cheerio-select | 2.1.0 | BSD-2-Clause | ✅ 宽松 | node_modules |
| cliui | 6.0.0 | ISC | ✅ 宽松 | node_modules |
| clock | 1.1.3 | MIT | ✅ 宽松 | pubspec |
| code_assets | 2.2.0 | MIT | ✅ 宽松 | pubspec |
| codepage | 1.15.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| collection | 1.19.1 | MIT | ✅ 宽松 | pubspec |
| color-convert | 2.0.1 | MIT | ✅ 宽松 | node_modules |
| color-name | 1.1.4 | MIT | ✅ 宽松 | node_modules |
| core-util-is | 1.0.3 | MIT | ✅ 宽松 | node_modules |
| crc-32 | 1.2.2 | Apache-2.0 | ✅ 宽松 | node_modules |
| crc32fast | 1.5.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| cross_file | 0.3.5+5 | MIT | ✅ 宽松 | pubspec |
| cross-spawn | 7.1.2 | MIT | ✅ 宽松 | node_modules |
| crypto | 3.0.8 | MIT | ✅ 宽松 | pubspec |
| css-select | 5.2.2 | BSD-2-Clause | ✅ 宽松 | node_modules |
| css-what | 6.2.2 | BSD-2-Clause | ✅ 宽松 | node_modules |
| csslib | 1.0.2 | MIT | ✅ 宽松 | pubspec |
| cupertino_icons | 1.0.9 | MIT | ✅ 宽松 | pubspec |
| data-uri-to-buffer | 4.0.1 | MIT | ✅ 宽松 | node_modules |
| dbus | 0.7.15 | MIT | ✅ 宽松 | pubspec |
| debug | 4.4.3 | MIT | ✅ 宽松 | node_modules |
| decamelize | 1.2.0 | MIT | ✅ 宽松 | node_modules |
| desktop_drop | 0.5.0 | MIT | ✅ 宽松 | pubspec |
| diff | 8.0.4 | BSD-3-Clause | ✅ 宽松 | node_modules |
| dijkstrajs | 1.0.3 | MIT | ✅ 宽松 | node_modules |
| dingbat-to-unicode | 1.0.2 | BSD-2-Clause | ✅ 宽松 | node_modules |
| dom-serializer | 2.0.0 | MIT | ✅ 宽松 | node_modules |
| domelementtype | 2.3.0 | BSD-2-Clause | ✅ 宽松 | node_modules |
| domhandler | 5.0.3 | BSD-2-Clause | ✅ 宽松 | node_modules |
| domutils | 3.2.2 | BSD-2-Clause | ✅ 宽松 | node_modules |
| duck | 0.1.12 | BSD | ⚠️ 需复核 | node_modules |
| ecdsa-sig-formatter | 1.0.11 | Apache-2.0 | ✅ 宽松 | node_modules |
| emoji-regex | 8.0.0 | MIT | ✅ 宽松 | node_modules |
| encoding-sniffer | 0.2.1 | MIT | ✅ 宽松 | node_modules |
| entities | 4.5.0 | BSD-2-Clause | ✅ 宽松 | node_modules |
| entities | 7.0.1 | BSD-2-Clause | ✅ 宽松 | node_modules |
| entities | 6.0.1 | BSD-2-Clause | ✅ 宽松 | node_modules |
| extend | 3.0.2 | MIT | ✅ 宽松 | node_modules |
| fake_async | 1.3.3 | MIT | ✅ 宽松 | pubspec |
| fast-sha256 | 1.3.0 | Unlicense | ✅ 宽松 | node_modules |
| fdeflate | 0.3.7 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| fetch-blob | 3.2.0 | MIT | ✅ 宽松 | node_modules |
| ffi | 2.2.0 | MIT | ✅ 宽松 | pubspec |
| file | 7.0.1 | MIT | ✅ 宽松 | pubspec |
| file_picker | 8.3.7 | MIT | ✅ 宽松 | pubspec |
| file_selector_linux | 0.9.4+1 | MIT | ✅ 宽松 | pubspec |
| file_selector_macos | 0.9.5+2 | MIT | ✅ 宽松 | pubspec |
| file_selector_platform_interface | 2.7.0 | MIT | ✅ 宽松 | pubspec |
| file_selector_windows | 0.9.3+6 | MIT | ✅ 宽松 | pubspec |
| find-up | 4.1.0 | MIT | ✅ 宽松 | node_modules |
| flate2 | 1.1.11 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| flutter_inappwebview | 6.2.0-beta.3 | MIT | ✅ 宽松 | pubspec |
| flutter_inappwebview_android | 1.2.0-beta.3 | MIT | ✅ 宽松 | pubspec |
| flutter_inappwebview_internal_annotations | 1.3.0 | MIT | ✅ 宽松 | pubspec |
| flutter_inappwebview_ios | 1.2.0-beta.3 | MIT | ✅ 宽松 | pubspec |
| flutter_inappwebview_linux | 0.1.0-beta.1 | MIT | ✅ 宽松 | pubspec |
| flutter_inappwebview_macos | 1.2.0-beta.3 | MIT | ✅ 宽松 | pubspec |
| flutter_inappwebview_platform_interface | 1.4.0-beta.3 | MIT | ✅ 宽松 | pubspec |
| flutter_inappwebview_web | 1.2.0-beta.3 | MIT | ✅ 宽松 | pubspec |
| flutter_inappwebview_windows | 0.7.0-beta.3 | MIT | ✅ 宽松 | pubspec |
| flutter_lints | 5.0.0 | MIT | ✅ 宽松 | pubspec |
| flutter_local_notifications | 18.0.1 | MIT | ✅ 宽松 | pubspec |
| flutter_local_notifications_linux | 5.0.0 | MIT | ✅ 宽松 | pubspec |
| flutter_local_notifications_platform_interface | 8.0.0 | MIT | ✅ 宽松 | pubspec |
| flutter_plugin_android_lifecycle | 2.0.35 | MIT | ✅ 宽松 | pubspec |
| formdata-polyfill | 4.0.10 | MIT | ✅ 宽松 | node_modules |
| frac | 1.1.2 | Apache-2.0 | ✅ 宽松 | node_modules |
| gaxios | 7.3.1 | Apache-2.0 | ✅ 宽松 | node_modules |
| gcp-metadata | 8.1.2 | Apache-2.0 | ✅ 宽松 | node_modules |
| get-caller-file | 2.0.5 | ISC | ✅ 宽松 | node_modules |
| get-east-asian-width | 1.6.0 | MIT | ✅ 宽松 | node_modules |
| google-auth-library | 10.9.1 | Apache-2.0 | ✅ 宽松 | node_modules |
| google-logging-utils | 1.1.3 | Apache-2.0 | ✅ 宽松 | node_modules |
| graceful-fs | 4.2.11 | ISC | ✅ 宽松 | node_modules |
| highlight.js | 10.7.3 | BSD-3-Clause | ✅ 宽松 | node_modules |
| hooks | 2.2.0 | MIT | ✅ 宽松 | pubspec |
| hosted-git-info | 9.0.3 | ISC | ✅ 宽松 | node_modules |
| html | 0.15.7 | MIT | ✅ 宽松 | pubspec |
| htmlparser2 | 10.1.0 | MIT | ✅ 宽松 | node_modules |
| http | 1.6.0 | MIT | ✅ 宽松 | pubspec |
| http_parser | 4.1.2 | MIT | ✅ 宽松 | pubspec |
| http-proxy-agent | 9.1.0 | MIT | ✅ 宽松 | node_modules |
| https-proxy-agent | 7.0.6 | MIT | ✅ 宽松 | node_modules |
| https-proxy-agent | 9.1.0 | MIT | ✅ 宽松 | node_modules |
| iconv-lite | 0.6.3 | MIT | ✅ 宽松 | node_modules |
| ignore | 7.0.8 | MIT | ✅ 宽松 | node_modules |
| image_picker | 1.2.4 | MIT | ✅ 宽松 | pubspec |
| image_picker_android | 0.8.13+25 | MIT | ✅ 宽松 | pubspec |
| image_picker_for_web | 3.1.1 | MIT | ✅ 宽松 | pubspec |
| image_picker_ios | 0.8.13+15 | MIT | ✅ 宽松 | pubspec |
| image_picker_linux | 0.2.2 | MIT | ✅ 宽松 | pubspec |
| image_picker_macos | 0.2.2+1 | MIT | ✅ 宽松 | pubspec |
| image_picker_platform_interface | 2.11.2 | MIT | ✅ 宽松 | pubspec |
| image_picker_windows | 0.2.2 | MIT | ✅ 宽松 | pubspec |
| immediate | 3.0.6 | MIT | ✅ 宽松 | node_modules |
| inherits | 2.0.4 | ISC | ✅ 宽松 | node_modules |
| intl | 0.20.3 | MIT | ✅ 宽松 | pubspec |
| is-fullwidth-code-point | 3.0.0 | MIT | ✅ 宽松 | node_modules |
| isarray | 1.0.0 | MIT | ✅ 宽松 | node_modules |
| isexe | 2.0.0 | ISC | ✅ 宽松 | node_modules |
| jiti | 2.7.0 | MIT | ✅ 宽松 | node_modules |
| jni | 1.2.1 | MIT | ✅ 宽松 | pubspec |
| jni_util | 1.0.0 | MIT | ✅ 宽松 | pubspec |
| json_annotation | 4.12.0 | MIT | ✅ 宽松 | pubspec |
| json-bigint | 1.0.0 | MIT | ✅ 宽松 | node_modules |
| json-schema-to-ts | 3.1.1 | MIT | ✅ 宽松 | node_modules |
| jszip | 3.10.2 | (MIT OR GPL-3.0-or-later) | ✅ 宽松 | node_modules |
| jwa | 2.0.1 | MIT | ✅ 宽松 | node_modules |
| jws | 4.0.1 | MIT | ✅ 宽松 | node_modules |
| leak_tracker | 11.0.2 | MIT | ✅ 宽松 | pubspec |
| leak_tracker_flutter_testing | 3.0.10 | MIT | ✅ 宽松 | pubspec |
| leak_tracker_testing | 3.0.2 | MIT | ✅ 宽松 | pubspec |
| libphonenumber-js | 1.13.19 | MIT | ✅ 宽松 | node_modules |
| lie | 3.3.0 | MIT | ✅ 宽松 | node_modules |
| lints | 5.1.1 | MIT | ✅ 宽松 | pubspec |
| locate-path | 5.0.0 | MIT | ✅ 宽松 | node_modules |
| logging | 1.3.0 | MIT | ✅ 宽松 | pubspec |
| long | 5.3.2 | Apache-2.0 | ✅ 宽松 | node_modules |
| lop | 0.4.2 | BSD-2-Clause | ✅ 宽松 | node_modules |
| lovely-mermaid | 0.3.3 | Apache-2.0 | ✅ 宽松 | node_modules |
| lru-cache | 11.5.3 | BlueOak-1.0.0 | ✅ 宽松 | node_modules |
| lucide_icons_flutter | 3.1.25 | MIT | ✅ 宽松 | pubspec |
| mammoth | 1.13.0 | BSD-2-Clause | ✅ 宽松 | node_modules |
| marked | 18.0.11 | MIT | ✅ 宽松 | node_modules |
| marked-cjk-friendly | 0.1.2 | MIT | ✅ 宽松 | node_modules |
| matcher | 0.12.20 | MIT | ✅ 宽松 | pubspec |
| material_color_utilities | 0.13.0 | MIT | ✅ 宽松 | pubspec |
| meta | 1.19.0 | MIT | ✅ 宽松 | pubspec |
| mime | 2.1.0 | MIT | ✅ 宽松 | pubspec |
| minimatch | 11.0.13 | BlueOak-1.0.0 | ✅ 宽松 | node_modules |
| miniz_oxide | 0.8.9 | MIT OR Zlib OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| miniz_oxide | 0.9.1 | MIT OR Zlib OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| mobile_scanner | 6.0.11 | MIT | ✅ 宽松 | pubspec |
| ms | 2.1.3 | MIT | ✅ 宽松 | node_modules |
| node-domexception | 1.0.0 | MIT | ✅ 宽松 | node_modules |
| node-fetch | 3.3.2 | MIT | ✅ 宽松 | node_modules |
| nth-check | 2.1.1 | BSD-2-Clause | ✅ 宽松 | node_modules |
| objective_c | 9.6.4 | MIT | ✅ 宽松 | pubspec |
| openai | 7.59.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| option | 0.2.4 | BSD-2-Clause | ✅ 宽松 | node_modules |
| orbis-desktop-win | 0.2.0 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| orbis-sandbox | 0.2.0 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| p-limit | 2.3.0 | MIT | ✅ 宽松 | node_modules |
| p-locate | 4.1.0 | MIT | ✅ 宽松 | node_modules |
| p-retry | 4.6.2 | MIT | ✅ 宽松 | node_modules |
| p-try | 2.2.0 | MIT | ✅ 宽松 | node_modules |
| package_config | 3.0.0 | MIT | ✅ 宽松 | pubspec |
| pako | 1.0.11 | (MIT AND Zlib) | ✅ 宽松 | node_modules |
| parse5 | 7.3.0 | MIT | ✅ 宽松 | node_modules |
| parse5-htmlparser2-tree-adapter | 7.1.0 | MIT | ✅ 宽松 | node_modules |
| parse5-parser-stream | 7.1.2 | MIT | ✅ 宽松 | node_modules |
| partial-json | 0.1.7 | MIT | ✅ 宽松 | node_modules |
| path | 1.9.1 | MIT | ✅ 宽松 | pubspec |
| path_provider_linux | 2.2.2 | MIT | ✅ 宽松 | pubspec |
| path_provider_platform_interface | 2.1.3 | MIT | ✅ 宽松 | pubspec |
| path_provider_windows | 2.3.0 | MIT | ✅ 宽松 | pubspec |
| path-exists | 4.0.0 | MIT | ✅ 宽松 | node_modules |
| path-key | 3.1.1 | MIT | ✅ 宽松 | node_modules |
| pdf-parse | 2.4.5 | Apache-2.0 | ✅ 宽松 | node_modules |
| pdfjs-dist | 5.4.296 | Apache-2.0 | ✅ 宽松 | node_modules |
| permission_handler | 11.4.0 | MIT | ✅ 宽松 | pubspec |
| permission_handler_android | 12.1.0 | MIT | ✅ 宽松 | pubspec |
| permission_handler_apple | 9.6.5 | MIT | ✅ 宽松 | pubspec |
| permission_handler_html | 0.1.4+1 | MIT | ✅ 宽松 | pubspec |
| permission_handler_platform_interface | 4.4.1 | MIT | ✅ 宽松 | pubspec |
| permission_handler_windows | 0.2.4 | MIT | ✅ 宽松 | pubspec |
| petitparser | 7.1.0 | MIT | ✅ 宽松 | pubspec |
| platform | 3.2.0 | MIT | ✅ 宽松 | pubspec |
| plugin_platform_interface | 2.1.8 | MIT | ✅ 宽松 | pubspec |
| png | 0.17.16 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| pngjs | 5.0.0 | MIT | ✅ 宽松 | node_modules |
| process-nextick-args | 2.0.1 | MIT | ✅ 宽松 | node_modules |
| proper-lockfile | 4.1.2 | MIT | ✅ 宽松 | node_modules |
| protobufjs | 7.6.6 | BSD-3-Clause | ✅ 宽松 | node_modules |
| proxy-agent-negotiate | 1.1.0 | MIT | ✅ 宽松 | node_modules |
| pub_semver | 2.2.1 | MIT | ✅ 宽松 | pubspec |
| qrcode | 1.5.4 | MIT | ✅ 宽松 | node_modules |
| quickjs-wasi | 3.6.2 | MIT | ✅ 宽松 | node_modules |
| readable-stream | 2.3.8 | MIT | ✅ 宽松 | node_modules |
| record_use | 1.1.1 | MIT | ✅ 宽松 | pubspec |
| require-directory | 2.1.1 | MIT | ✅ 宽松 | node_modules |
| require-main-filename | 2.0.0 | ISC | ✅ 宽松 | node_modules |
| retry | 0.12.0 | MIT | ✅ 宽松 | node_modules |
| retry | 0.13.1 | MIT | ✅ 宽松 | node_modules |
| safe-buffer | 5.1.2 | MIT | ✅ 宽松 | node_modules |
| safe-buffer | 5.2.1 | MIT | ✅ 宽松 | node_modules |
| safer-buffer | 2.1.2 | MIT | ✅ 宽松 | node_modules |
| screen_retriever | 0.2.2 | MIT | ✅ 宽松 | pubspec |
| screen_retriever_linux | 0.2.2 | MIT | ✅ 宽松 | pubspec |
| screen_retriever_macos | 0.2.2 | MIT | ✅ 宽松 | pubspec |
| screen_retriever_platform_interface | 0.2.2 | MIT | ✅ 宽松 | pubspec |
| screen_retriever_windows | 0.2.2 | MIT | ✅ 宽松 | pubspec |
| semver | 7.8.6 | ISC | ✅ 宽松 | node_modules |
| set-blocking | 2.0.0 | ISC | ✅ 宽松 | node_modules |
| setimmediate | 1.0.5 | MIT | ✅ 宽松 | node_modules |
| shared_preferences | 2.5.6 | MIT | ✅ 宽松 | pubspec |
| shared_preferences_android | 2.5.5 | MIT | ✅ 宽松 | pubspec |
| shared_preferences_foundation | 2.6.2 | MIT | ✅ 宽松 | pubspec |
| shared_preferences_linux | 2.4.1 | MIT | ✅ 宽松 | pubspec |
| shared_preferences_platform_interface | 2.4.2 | MIT | ✅ 宽松 | pubspec |
| shared_preferences_web | 2.4.3 | MIT | ✅ 宽松 | pubspec |
| shared_preferences_windows | 2.4.1 | MIT | ✅ 宽松 | pubspec |
| shebang-command | 2.0.0 | MIT | ✅ 宽松 | node_modules |
| shebang-regex | 3.0.0 | MIT | ✅ 宽松 | node_modules |
| signal-exit | 3.0.7 | ISC | ✅ 宽松 | node_modules |
| simd-adler32 | 0.3.10 | MIT | ✅ 宽松 | cargo (orbis-desktop-win) |
| source_span | 1.10.2 | MIT | ✅ 宽松 | pubspec |
| sprintf-js | 1.0.3 | BSD-3-Clause | ✅ 宽松 | node_modules |
| ssf | 0.11.2 | Apache-2.0 | ✅ 宽松 | node_modules |
| stack_trace | 1.12.2 | MIT | ✅ 宽松 | pubspec |
| standardwebhooks | 1.1.1 | MIT | ✅ 宽松 | node_modules |
| stream_channel | 2.1.4 | MIT | ✅ 宽松 | pubspec |
| string_decoder | 1.1.1 | MIT | ✅ 宽松 | node_modules |
| string_scanner | 1.4.1 | MIT | ✅ 宽松 | pubspec |
| string-width | 4.2.3 | MIT | ✅ 宽松 | node_modules |
| strip-ansi | 6.0.1 | MIT | ✅ 宽松 | node_modules |
| term_glyph | 1.2.2 | MIT | ✅ 宽松 | pubspec |
| test_api | 0.7.12 | MIT | ✅ 宽松 | pubspec |
| timezone | 0.10.1 | MIT | ✅ 宽松 | pubspec |
| ts-algebra | 2.0.0 | MIT | ✅ 宽松 | node_modules |
| tslib | 2.8.1 | 0BSD | ✅ 宽松 | node_modules |
| typebox | 1.3.27 | MIT | ✅ 宽松 | node_modules |
| typed_data | 1.4.0 | MIT | ✅ 宽松 | pubspec |
| typescript | 5.9.3 | Apache-2.0 | ✅ 宽松 | node_modules |
| underscore | 1.13.8 | MIT | ✅ 宽松 | node_modules |
| undici | 8.12.4 | MIT | ✅ 宽松 | node_modules |
| undici | 7.30.2 | MIT | ✅ 宽松 | node_modules |
| undici-types | 8.9.0 | MIT | ✅ 宽松 | node_modules |
| url_launcher | 6.3.3 | MIT | ✅ 宽松 | pubspec |
| url_launcher_android | 6.3.35 | MIT | ✅ 宽松 | pubspec |
| url_launcher_ios | 6.4.2 | MIT | ✅ 宽松 | pubspec |
| url_launcher_linux | 3.2.3 | MIT | ✅ 宽松 | pubspec |
| url_launcher_macos | 3.2.6 | MIT | ✅ 宽松 | pubspec |
| url_launcher_platform_interface | 2.3.2 | MIT | ✅ 宽松 | pubspec |
| url_launcher_web | 2.4.3 | MIT | ✅ 宽松 | pubspec |
| url_launcher_windows | 3.1.6 | MIT | ✅ 宽松 | pubspec |
| util-deprecate | 1.0.2 | MIT | ✅ 宽松 | node_modules |
| vector_math | 2.4.4 | MIT | ✅ 宽松 | pubspec |
| vm_service | 15.4.0 | MIT | ✅ 宽松 | pubspec |
| web | 1.1.2 | MIT | ✅ 宽松 | pubspec |
| web_socket | 1.0.1 | MIT | ✅ 宽松 | pubspec |
| web_socket_channel | 3.0.3 | MIT | ✅ 宽松 | pubspec |
| web-streams-polyfill | 3.3.3 | MIT | ✅ 宽松 | node_modules |
| whatwg-encoding | 3.1.1 | MIT | ✅ 宽松 | node_modules |
| whatwg-mimetype | 4.0.0 | MIT | ✅ 宽松 | node_modules |
| which | 2.0.2 | ISC | ✅ 宽松 | node_modules |
| which-module | 2.0.1 | ISC | ✅ 宽松 | node_modules |
| win32 | 5.15.0 | MIT | ✅ 宽松 | pubspec |
| window_manager | 0.5.2 | MIT | ✅ 宽松 | pubspec |
| windows_aarch64_gnullvm | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows_aarch64_gnullvm | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows_aarch64_msvc | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows_aarch64_msvc | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows_i686_gnu | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows_i686_gnu | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows_i686_gnullvm | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows_i686_gnullvm | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows_i686_msvc | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows_i686_msvc | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows_x86_64_gnu | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows_x86_64_gnu | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows_x86_64_gnullvm | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows_x86_64_gnullvm | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows_x86_64_msvc | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows_x86_64_msvc | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows-sys | 0.59.0 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows-sys | 0.59.0 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| windows-targets | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-desktop-win) |
| windows-targets | 0.52.6 | MIT OR Apache-2.0 | ✅ 宽松 | cargo (orbis-sandbox) |
| wmf | 1.0.2 | Apache-2.0 | ✅ 宽松 | node_modules |
| word | 0.3.0 | Apache-2.0 | ✅ 宽松 | node_modules |
| wrap-ansi | 6.2.0 | MIT | ✅ 宽松 | node_modules |
| ws | 8.23.4 | MIT | ✅ 宽松 | node_modules |
| xdg_directories | 1.1.0 | MIT | ✅ 宽松 | pubspec |
| xlsx | 0.18.5 | Apache-2.0 | ✅ 宽松 | node_modules |
| xml | 7.1.0 | MIT | ✅ 宽松 | pubspec |
| xmlbuilder | 10.1.1 | MIT | ✅ 宽松 | node_modules |
| y18n | 4.0.3 | ISC | ✅ 宽松 | node_modules |
| yaml | 2.9.0 | ISC | ✅ 宽松 | node_modules |
| yaml | 3.1.4 | MIT | ✅ 宽松 | pubspec |
| yargs | 15.4.1 | MIT | ✅ 宽松 | node_modules |
| yargs-parser | 18.1.3 | ISC | ✅ 宽松 | node_modules |
| zlib-rs | 0.6.9 | Zlib | ✅ 宽松 | cargo (orbis-desktop-win) |
