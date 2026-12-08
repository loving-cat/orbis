// 聊天里「点一下就打开」的链接解析：网页 / 外部协议 / 附件 / 本地文件。
//
// ## 为什么要有这一层
//
// 以前所有 `onLinkTap` 都直接交给 `normalizeUrl()`，而它只认 http/https：
//   · `./report.html`、`docs/plan.md`、`D:\work\demo.html` 不是域名 →
//     被当成搜词，打开的是 Bing 搜索页；
//   · `demo.html`、`README.md` 长得像域名 → 被拼成 `https://demo.html`（打不开）；
//   · `file:///…`、`D:/…` 直接返回 null —— 点了完全没反应。
//
// 这一层只做**判定**（纯函数、不碰 UI、不碰网络），把聊天里的引用分成七种
// 明确结果，由调用方决定怎么呈现。判定顺序是硬约束，见 [resolveChatLink]。
//
// ★ 安全边界不在这里放宽：通用 WebView 仍然只放行 http/https
//   （`browser_platform_policy.dart` / `normalizeUrl` 一字未改）。本地文件走
//   Orbis 自己的离线预览通道（HTML → OfflineHtmlView，文本/图片 → 原生组件），
//   可执行文件根本不进这条路。

import 'dart:io' show Directory, File, Platform;

import 'package:flutter/foundation.dart' show kIsWeb;

import 'models.dart';

/// 聊天里一条链接的解析结果。
sealed class ChatLinkResolution {
  const ChatLinkResolution();
}

/// 普通网页地址（含需要 `normalizeUrl` 补协议的裸域名 / 搜词）。
final class ChatLinkWebUrl extends ChatLinkResolution {
  const ChatLinkWebUrl(this.url);

  final String url;
}

/// `mailto:` / `tel:` / `sms:` / `magnet:` —— 交给系统应用。
final class ChatLinkExternalUrl extends ChatLinkResolution {
  const ChatLinkExternalUrl(this.uri);

  final Uri uri;
}

/// 命中了当前房间里的同名附件（桌面 / 手机 / 局域网都走这条）。
final class ChatLinkAttachment extends ChatLinkResolution {
  const ChatLinkAttachment(this.file, this.url);

  final Attachment file;
  final String url;
}

/// 本机存在、能站内预览的文件：HTML / Markdown / 图片 / 纯文本 / 代码。
final class ChatLinkLocalPreview extends ChatLinkResolution {
  const ChatLinkLocalPreview({
    required this.path,
    required this.name,
    required this.size,
  });

  final String path;
  final String name;
  final int size;
}

/// 本机存在、只能交给系统默认程序打开的文件：PDF / Office / 音视频…
final class ChatLinkLocalSystemOpen extends ChatLinkResolution {
  const ChatLinkLocalSystemOpen({required this.path, required this.name});

  final String path;
  final String name;
}

/// 本机存在的**目录**：在 Finder / 资源管理器里打开。
///
/// ★ 目录没有扩展名，所以它既不进预览通道，也不走 `isSafeSystemOpenLocalFile`
///   那套白名单 —— 单独一种结果，由调用方用 `Uri.directory` 交给系统。
final class ChatLinkLocalDirectory extends ChatLinkResolution {
  const ChatLinkLocalDirectory({required this.path, required this.name});

  final String path;
  final String name;
}

/// 明确是本地文件引用，但本机没有这个文件 —— 提示一句，绝不拿去搜索。
final class ChatLinkMissingLocalFile extends ChatLinkResolution {
  const ChatLinkMissingLocalFile(this.label);

  final String label;
}

/// 危险协议 / 可执行文件 / 敏感系统路径：静默忽略。
final class ChatLinkRejected extends ChatLinkResolution {
  const ChatLinkRejected();
}

// ---------------------------------------------------------------------------
// 判定用的常量
// ---------------------------------------------------------------------------

const _externalSchemes = {'mailto', 'tel', 'sms', 'magnet'};

/// 这些协议一律不接（通用 WebView 的安全红线同样只放行 http/https）。
const _dangerousSchemes = {
  'javascript',
  'data',
  'content',
  'vbscript',
  'blob',
  'about',
  'chrome',
};

/// 站内可以原生预览的扩展名（只读，永远不执行）。
const previewFileExtensions = <String>{
  // 网页 / 文档
  '.html',
  '.htm',
  '.md',
  '.markdown',
  // 图片
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  // 文本 / 代码 / 配置 / 表格
  '.txt',
  '.json',
  '.log',
  '.yml',
  '.yaml',
  '.xml',
  '.css',
  '.scss',
  '.less',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.dart',
  '.py',
  '.sh',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.toml',
  '.ini',
  '.env',
  '.csv',
  '.tsv',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.java',
  '.kt',
  '.go',
  '.rs',
  '.rb',
  '.php',
  '.swift',
  '.vue',
  '.svelte',
  '.gradle',
  '.conf',
  '.cfg',
};

/// 桌面端可以用系统默认程序打开的安全白名单（Office / PDF / 音视频…）。
const systemOpenFileExtensions = <String>{
  '.pdf',
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.xlsm',
  '.ods',
  '.pptx',
  '.ppt',
  '.rtf',
  '.epub',
  '.pages',
  '.numbers',
  '.key',
  '.svg',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.mp3',
  '.wav',
  '.m4a',
  '.flac',
  '.ogg',
};

/// 可执行 / 快捷方式：绝不交给 launchUrl / ShellExecute。
const executableFileExtensions = <String>{
  '.exe',
  '.msi',
  '.com',
  '.scr',
  '.lnk',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
  '.msc',
  '.cpl',
  '.dll',
  '.app',
  '.dmg',
  '.pkg',
  '.command',
};

/// 只用于「这串东西像不像网址里的域名」的常见 TLD。
const _webTlds = <String>{
  'com',
  'org',
  'net',
  'io',
  'dev',
  'app',
  'ai',
  'cn',
  'gov',
  'edu',
  'co',
  'me',
  'gg',
  'tv',
  'uk',
  'jp',
  'de',
  'fr',
  'au',
  'xyz',
  'top',
  'cc',
  'info',
  'biz',
  'site',
  'online',
  'cloud',
  'tech',
  'wiki',
  'so',
};

final _httpPrefix = RegExp(r'^https?://', caseSensitive: false);
final _fileUri = RegExp(r'^file:', caseSensitive: false);
final _winAbsPath = RegExp(r'^[A-Za-z]:[\\/]');
final _posixAbsPath = RegExp(r'^/(?!/)');
final _dotRelative = RegExp(r'^\.{1,2}[\\/]');
/// `~/…`：家目录相对路径（macOS / Linux 上 bot 常这样写）。
final _homeRelative = RegExp(r'^~[\\/]');
final _schemePrefix = RegExp(r'^([A-Za-z][A-Za-z0-9+.\-]*):');
final _queryOrFragment = RegExp(r'[?#]');
final _trailingLocation = RegExp(r'^(.*?)(?::\d+)(?::\d+)?$');
final _singleLetter = RegExp(r'^[A-Za-z]$');
final _bareHostWithPort = RegExp(r'^[A-Za-z0-9.\-]+:\d+$');

/// 当前用户的家目录（`~/…` 展开用）。Web 上没有这个概念，返回 null。
String? _hostHomeDir() {
  if (kIsWeb) return null;
  final env = Platform.environment;
  final home = env['HOME'] ?? env['USERPROFILE'];
  return (home == null || home.trim().isEmpty) ? null : home.trim();
}

/// 盘符根（`C:\` / `D:/`）：整段就是根，不能再砍。
/// 提到顶层是因为它以前在循环里每轮重建一次（循环正则守卫会红）。
final _driveRootRe = RegExp(r'^[A-Za-z]:[\\/]$');

/// 去掉尾部多余的 `/` 或反斜杠：`a/b/` → `a/b`。
/// 根路径（`/`、`C:\`）保持原样 —— 要在资源管理器里打开的正是根。
String _trimTrailingSeparator(String path) {
  var p = path;
  while (p.length > 1 && (p.endsWith('/') || p.endsWith('\\'))) {
    if (_driveRootRe.hasMatch(p)) break;
    p = p.substring(0, p.length - 1);
  }
  return p;
}

bool get _isWindowsHost => !kIsWeb && Platform.isWindows;

bool get _isDesktopHost =>
    !kIsWeb && (Platform.isWindows || Platform.isMacOS || Platform.isLinux);

String _extensionOf(String name) {
  final lower = name.toLowerCase();
  final dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot == lower.length - 1) return '';
  return lower.substring(dot);
}

/// 文件名是否带我们认识的扩展名（可预览 / 系统打开 / 可执行）。
bool hasFileExtension(String name) {
  final extension = _extensionOf(name);
  return previewFileExtensions.contains(extension) ||
      systemOpenFileExtensions.contains(extension) ||
      executableFileExtensions.contains(extension);
}

bool isExecutableFile(String name) =>
    executableFileExtensions.contains(_extensionOf(name));

bool isPreviewableFile(String name) =>
    previewFileExtensions.contains(_extensionOf(name));

bool isSystemOpenFile(String name) =>
    systemOpenFileExtensions.contains(_extensionOf(name));

/// 会被系统 ShellExecute 直接当程序跑的脚本/代码扩展名。
///
/// ★ 这些扩展名**允许站内只读预览**（见 previewFileExtensions），但绝不能
///   交给 launchUrl / 系统默认程序 —— 双击 .bat 等于执行任意命令。
const _unsafeScriptExtensions = <String>{
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.sh',
  '.bash',
  '.zsh',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.vbs',
  '.vbe',
  '.jse',
  '.wsf',
  '.wsh',
  '.py',
  '.pyw',
  '.rb',
  '.php',
  '.pl',
  '.lua',
  '.r',
  '.jar',
  '.reg',
  '.inf',
  '.hta',
  '.apk',
};

/// 允许交给系统程序打开的纯数据/文本扩展名（只读，不执行）。
const _safeTextSystemExtensions = <String>{
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.log',
  '.yml',
  '.yaml',
  '.xml',
  '.css',
  '.csv',
  '.tsv',
};

const _imageSystemExtensions = <String>{
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
};

/// 顶栏「用系统程序打开」的总闸门：只放行**数据类**文件。
///
/// 可执行文件、脚本、代码一律拒绝 —— 它们只允许走只读的站内预览。
bool isSafeSystemOpenLocalFile(String name) {
  final extension = _extensionOf(name);
  if (extension.isEmpty) return false;
  if (executableFileExtensions.contains(extension)) return false;
  if (_unsafeScriptExtensions.contains(extension)) return false;
  if (extension == '.html' || extension == '.htm') return true;
  if (_safeTextSystemExtensions.contains(extension)) return true;
  if (_imageSystemExtensions.contains(extension)) return true;
  return systemOpenFileExtensions.contains(extension);
}

/// 去掉首尾空白与可选的外层 `<…>` / 引号。
String _unwrap(String raw) {
  var text = raw.trim();
  if (text.length < 2) return text;
  final first = text[0];
  final last = text[text.length - 1];
  final wrapped = (first == '<' && last == '>') ||
      (first == '"' && last == '"') ||
      (first == "'" && last == "'") ||
      (first == '“' && last == '”') ||
      (first == '「' && last == '」');
  if (!wrapped) return text;
  text = text.substring(1, text.length - 1).trim();
  return text;
}

/// `D:\…` 里的 `D:` 是盘符，`app.js:42` 里的 `app.js:` 是文件名，都不是协议。
String? _schemeOf(String text) {
  if (_winAbsPath.hasMatch(text)) return null;
  final match = _schemePrefix.firstMatch(text);
  final scheme = match?.group(1)?.toLowerCase();
  if (scheme == null) return null;
  // `file.ext:42` 会被 scheme 正则吃成 `file.ext` —— 带已知扩展名就当成文件名
  if (hasFileExtension(scheme)) return null;
  return scheme;
}

/// 剥掉 `?query`、`#fragment` 以及代码行号尾缀（`:42` / `:42:7`）。
///
/// ★ 不能误剥盘符：`C:\work\x.html` 的 `C:` 后面没有数字。
String _stripLocationSuffix(String text) {
  var value = text;
  final cut = value.indexOf(_queryOrFragment);
  if (cut > 0) value = value.substring(0, cut);
  final match = _trailingLocation.firstMatch(value);
  if (match != null) {
    final head = match.group(1) ?? '';
    if (head.length > 1 && !_singleLetter.hasMatch(head)) value = head;
  }
  return value;
}

/// 去掉 `?query` / `#fragment` / 行号后的最后一段（兼容 `/` 与 `\`）。
String _basename(String text) {
  var path = text;
  if (_fileUri.hasMatch(path)) {
    try {
      path = Uri.parse(path).toFilePath(windows: _isWindowsHost);
    } catch (_) {
      // 解析不了就用原始字符串，后面按分隔符切
    }
  }
  path = _stripLocationSuffix(path);
  final parts = path.split(RegExp(r'[\\/]'));
  var name = parts.isEmpty ? path : parts.last;
  if (name.isEmpty && parts.length > 1) name = parts[parts.length - 2];
  return _safeDecode(name);
}

String _safeDecode(String value) {
  if (!value.contains('%')) return value;
  try {
    return Uri.decodeComponent(value);
  } catch (_) {
    return value;
  }
}

/// 首段是不是「域名 / 域名:端口」—— 决定 `example.com/docs/index.html`
/// 是网址还是相对路径。
bool _looksLikeWebHost(String text) {
  if (text.startsWith('/') || text.startsWith('\\')) return false;
  final first = text.split('/').first;
  final host = first.split(':').first;
  final dot = host.lastIndexOf('.');
  final tld = dot > 0 && dot < host.length - 1
      ? host.substring(dot + 1).toLowerCase()
      : '';
  // `app.js:42` 长得像 host:port，但 host 部分是文件名 —— 不能拼成 https://
  // ★ `.com` 同时在可执行黑名单里（DOS 时代的 .com），所以必须再排除 TLD。
  if (hasFileExtension(host) && !_webTlds.contains(tld)) return false;
  if (_bareHostWithPort.hasMatch(first)) return true;
  if (tld.isEmpty) return false;
  return _webTlds.contains(tld);
}

/// `./a.md`、`../a.md`、`dir/a.md`、`dir\a.md`。
bool _looksRelative(String text) {
  if (_dotRelative.hasMatch(text)) return true;
  if (!text.contains('/') && !text.contains('\\')) return false;
  if (_looksLikeWebHost(text)) return false;
  return hasFileExtension(_basename(text));
}

/// 带分隔符但没有扩展名的相对路径（`output/demo`）：不是网址，也不该被搜索。
bool _looksLikeBareDirectoryPath(String text) {
  if (_httpPrefix.hasMatch(text)) return false;
  if (!text.contains('/') && !text.contains('\\')) return false;
  if (_looksLikeWebHost(text)) return false;
  return !text.contains(RegExp(r'\s'));
}

String? _toLocalPath(
  String text,
  String? workspace, {
  required bool isWindows,
  String? homeDir,
}) {
  // 尾部多余的 `/` / `\` 先剥掉：`页面流程熟悉/` 与 `页面流程熟悉` 是同一个目录
  final value = _trimTrailingSeparator(text);
  if (_fileUri.hasMatch(value)) {
    try {
      return _trimTrailingSeparator(Uri.parse(value).toFilePath(windows: isWindows));
    } catch (_) {
      return null;
    }
  }
  final windows = isWindows;
  String normalize(String path) =>
      windows ? path.replaceAll('/', '\\') : path;
  final separator = windows ? '\\' : '/';
  // `~/work/x`：家目录相对路径（macOS / Linux 上很常见，以前被当搜词）
  if (_homeRelative.hasMatch(value)) {
    final home = homeDir?.trim() ?? '';
    if (home.isEmpty) return null;
    return normalize('$home$separator${value.substring(2)}');
  }
  if (_winAbsPath.hasMatch(value) || _posixAbsPath.hasMatch(value)) {
    return normalize(value);
  }
  final base = workspace?.trim() ?? '';
  if (base.isEmpty) return null;
  if (value.startsWith('./') || value.startsWith('.\\')) {
    return normalize('$base$separator${value.substring(2)}');
  }
  return normalize('$base$separator$value');
}

ChatLinkAttachment? _matchAttachmentByName(
  String basename,
  Msg? message,
  List<Msg> history,
  String? Function(Attachment file)? fileUrl,
) {
  final wanted = basename.toLowerCase();
  ChatLinkAttachment? pack(Attachment file) {
    final url = fileUrl?.call(file);
    if (url == null || url.isEmpty) return null;
    return ChatLinkAttachment(file, url);
  }

  if (message != null) {
    for (final file in message.attachments) {
      if (_basename(file.name).toLowerCase() != wanted) continue;
      final hit = pack(file);
      if (hit != null) return hit;
    }
  }
  for (var i = history.length - 1; i >= 0; i--) {
    final item = history[i];
    if (identical(item, message)) continue;
    for (final file in item.attachments) {
      if (_basename(file.name).toLowerCase() != wanted) continue;
      final hit = pack(file);
      if (hit != null) return hit;
    }
  }
  return null;
}

/// 一条聊天链接的判定入口。
///
/// 优先级（硬顺序）：
///   1. http/https（host 非空）→ [ChatLinkWebUrl]
///   2. `mailto:` / `tel:` / `sms:` / `magnet:` → [ChatLinkExternalUrl]
///   3. `javascript:` / `data:` / `content:` → [ChatLinkRejected]
///   4. 像一个域名（含 `example.com/…`、`localhost:3000/…`）→ [ChatLinkWebUrl]
///   5. 像文件引用（file:// / 盘符绝对路径 / POSIX 绝对路径 / 相对路径 / 带已知扩展名的裸文件名）
///      a. 当前消息或本房间近期消息里有同名附件 → [ChatLinkAttachment]
///      b. 可执行文件 → [ChatLinkRejected]（绝不 ShellExecute）
///      c. 可站内预览（HTML / Markdown / 图片 / 文本 / 代码）→ [ChatLinkLocalPreview]
///      d. 系统程序白名单（PDF / Office / 音视频）→ [ChatLinkLocalSystemOpen]
///      e. 本机存在同名**目录** → [ChatLinkLocalDirectory]（Finder / 资源管理器打开）
///      f. 其它 → [ChatLinkMissingLocalFile]（绝不走搜索引擎）
///   6. 其余 → [ChatLinkWebUrl]（裸域名 / 搜词仍按 `normalizeUrl` 的老规矩处理）
///
/// [fileExists] / [fileSize] 可在单测里注入，避免依赖真实磁盘路径。
ChatLinkResolution resolveChatLink(
  String raw, {
  Msg? message,
  List<Msg> history = const [],
  String? workspace,
  String? Function(Attachment file)? fileUrl,
  bool? isDesktop,
  bool Function(String path)? fileExists,
  int Function(String path)? fileSize,
  // ★ 路径分隔符与 file:// 解析按哪个平台来（默认按当前主机）。
  //   显式传 true/false 让单测在任意主机上都能确定性地验证两个平台的行为：
  //   否则「Windows 路径」用例只能在 Windows runner 上绿，macOS/Linux 上
  //   拼出来的分隔符不同（甚至 file:///D:/… 会变成 /D:/…）必然红。
  bool? isWindows,
  // ★ 目录判定也走注入：单测不碰真实磁盘；默认用 dart:io 的 Directory。
  bool Function(String path)? dirExists,
  // `~/…` 展开用的家目录；默认取 HOME / USERPROFILE。
  String? homeDir,
}) {
  final text = _unwrap(raw);
  if (text.isEmpty) return const ChatLinkRejected();

  // 1) 明确 http(s)：host 必须非空（`http://` 这种不算）
  if (_httpPrefix.hasMatch(text)) {
    final uri = Uri.tryParse(text);
    if (uri != null && uri.host.isNotEmpty) return ChatLinkWebUrl(text);
  }

  final scheme = _schemeOf(text);
  // 2) 外部协议
  if (scheme != null && _externalSchemes.contains(scheme)) {
    final uri = Uri.tryParse(text);
    if (uri != null && uri.scheme.isNotEmpty) return ChatLinkExternalUrl(uri);
  }
  // 3) 域名 / 域名:端口（`localhost:3000/a.html` 在 _schemeOf 里会被当成协议）
  if (!_fileUri.hasMatch(text) && _looksLikeWebHost(text)) {
    return ChatLinkWebUrl(text);
  }
  // 4) 危险协议：file: 只允许白名单里的文件类型（见 5b/5c/5d）
  if (scheme != null && _dangerousSchemes.contains(scheme)) {
    return const ChatLinkRejected();
  }
  if (scheme != null && scheme != 'file') return const ChatLinkRejected();

  final isFileUri = _fileUri.hasMatch(text);
  final windowsAbsolute = _winAbsPath.hasMatch(text);
  final posixAbsolute = _posixAbsPath.hasMatch(text);
  final dotRelative = _dotRelative.hasMatch(text);
  // `~/My Docs/x`：家目录相对路径（路径里可能有空格，不能等它掉进「像目录」兜底）
  final homeRelative = _homeRelative.hasMatch(text);
  final relative = _looksRelative(text);

  // `README.md#安装`、`demo.html?v=1`、`app.js:42`：先剥掉锚点/查询/行号再判裸文件名
  final bareText = _stripLocationSuffix(text);
  final bareName = !bareText.contains('/') &&
      !bareText.contains('\\') &&
      !bareText.contains(':');
  final bareFile = bareName && hasFileExtension(bareText);


  // 5) 文件 / 本地路径引用
  if (isFileUri || windowsAbsolute || posixAbsolute || homeRelative || relative || bareFile) {
    final name = _basename(text);
    if (name.isEmpty) return const ChatLinkRejected();

    final attachment = _matchAttachmentByName(
      name,
      message,
      history,
      fileUrl,
    );
    if (attachment != null) return attachment;

    // 可执行文件绝不交给系统：即使它就躺在磁盘上
    if (isExecutableFile(name)) return const ChatLinkRejected();

    final desktop = isDesktop ?? _isDesktopHost;
    final platformWindows = isWindows ?? _isWindowsHost;
    final home = homeDir ?? _hostHomeDir();
    final isDir = dirExists ?? _dirExists;
    final localPath = desktop
        ? _toLocalPath(_stripLocationSuffix(text), workspace, isWindows: platformWindows, homeDir: home)
        : null;
    // ★ 目录（`页面流程熟悉/`、`~/work/x`、`file:///…/dir`）：
    //   没有扩展名，既不该进预览、也不该被当「找不到的文件」——
    //   在 Finder / 资源管理器里打开才对。必须排在 file:// 白名单拒绝之前。
    final directoryPath = localPath == null ? null : _existingDirectory(localPath, isDir);
    if (directoryPath != null) {
      return ChatLinkLocalDirectory(path: directoryPath, name: name);
    }

    final previewable = isPreviewableFile(name);
    final systemOpenable = isSystemOpenFile(name);
    // file:// 只放行认得的文件类型 —— `file:///etc/passwd`、hosts 这类必须拒绝
    if (isFileUri && !previewable && !systemOpenable) {
      return const ChatLinkRejected();
    }

    if (desktop && (previewable || systemOpenable)) {
      final path = localPath;
      if (path != null) {
        final exists = fileExists ?? _fileExists;
        var resolved = path;
        if (!exists(resolved)) {
          final decoded = _safeDecodePath(path);
          if (decoded != resolved && exists(decoded)) {
            resolved = decoded;
          } else {
            return ChatLinkMissingLocalFile(name);
          }
        }
        if (previewable) {
          final size = fileSize ?? _fileSize;
          return ChatLinkLocalPreview(
            path: resolved,
            name: name,
            size: size(resolved),
          );
        }
        return ChatLinkLocalSystemOpen(path: resolved, name: name);
      }
    }
    // 明确是本地路径/文件，但没有附件、本机也没有（或这个平台开不了）→ 只提示
    return ChatLinkMissingLocalFile(name);
  }

  // `output/demo`、`页面流程熟悉/`（目录引用，没有扩展名）也不该掉进搜索
  if (dotRelative || _looksLikeBareDirectoryPath(text)) {
    final name = _basename(text);
    if (isDesktop ?? _isDesktopHost) {
      final path = _toLocalPath(
        _stripLocationSuffix(text),
        workspace,
        isWindows: isWindows ?? _isWindowsHost,
        homeDir: homeDir ?? _hostHomeDir(),
      );
      final directoryPath = path == null ? null : _existingDirectory(path, dirExists ?? _dirExists);
      if (directoryPath != null) return ChatLinkLocalDirectory(path: directoryPath, name: name);
    }
    return ChatLinkMissingLocalFile(name);
  }

  // 6) 其余交回老逻辑：裸域名补 https，普通词照旧搜索
  return ChatLinkWebUrl(text);
}

bool _dirExists(String path) {
  try {
    return Directory(path).existsSync();
  } catch (_) {
    return false;
  }
}

/// 路径本身或它的 URI 解码版是不是一个存在的目录；返回最终可用的那个路径。
String? _existingDirectory(String path, bool Function(String) isDir) {
  if (isDir(path)) return path;
  final decoded = _safeDecodePath(path);
  if (decoded != path && isDir(decoded)) return decoded;
  return null;
}

bool _fileExists(String path) {
  try {
    return File(path).existsSync();
  } catch (_) {
    return false;
  }
}

int _fileSize(String path) {
  try {
    return File(path).lengthSync();
  } catch (_) {
    return 0;
  }
}

String _safeDecodePath(String path) {
  if (!path.contains('%')) return path;
  try {
    return Uri.decodeFull(path);
  } catch (_) {
    return path;
  }
}

/// 这个文件名能不能站内预览（供 UI / 地址栏判断用）。
bool canPreviewLocalFile(String name) =>
    !isExecutableFile(name) && isPreviewableFile(name);
