import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import 'chat_link_resolver.dart' show isSafeSystemOpenLocalFile;

/// 附件文件名 → 安全的**单段**文件名（纯函数，可单测）。
///
/// ★ 为什么不能直接用附件名字：这个名字来自消息，是可构造的。
///   `../../.bashrc`、`C:\Windows\win.ini`、`\\server\share\a.pdf` 这类值一旦
///   直接拼进 `File('$tempDir/$name')`，就不是「在临时目录落个文件」而是
///   「往任意路径写字节」—— 写完还会被交给 ShellExecute 打开。
///
/// 处理方式：只取最后一段、清洗不合法字符、去掉前导点（隐藏文件 / `..`）、
/// 长度封顶。清洗后为空则回退成 `attachment`，保证调用方永远拿到可落盘的名字。
String sanitizeAttachmentFileName(String raw) {
  var name = raw;
  // NUL 与控制字符先干掉：它们能截断路径、也能让某些系统 API 行为异常
  name = name.replaceAll(RegExp(r'[\x00-\x1F\x7F]'), '');
  // 只保留最后一段：`a/b/c.pdf` → `c.pdf`，`..\..\x` → `x`
  final parts = name.split(RegExp(r'[\\/]'));
  name = parts.isEmpty ? '' : parts.last;
  // 盘符 / UNC 留下的冒号、以及 Windows 上的保留字符统一成下划线
  name = name.replaceAll(':', '_');
  name = name.replaceAll(RegExp(r'[<>"|?*]'), '_');
  // 前导点（隐藏文件、`..`、`...`）一律去掉 —— 清完是空就交给下面的兜底
  name = name.replaceFirst(RegExp(r'^\.+'), '');
  name = name.trim();
  if (name.isEmpty) return 'attachment';
  // 长度封顶：留出扩展名，别让超长文件名把路径撑爆
  if (name.length > 120) {
    final dot = name.lastIndexOf('.');
    final ext = (dot > 0 && name.length - dot <= 12) ? name.substring(dot) : '';
    name = '${name.substring(0, 120 - ext.length)}$ext';
  }
  return name;
}

/// 「用系统程序打开」——桌面端专用的一条捷径。
///
/// 附件躺在**服务端的工作目录**里，客户端手上只有字节 —— 所以要先落到临时文件，
/// 再交给系统默认程序（PDF 给阅读器、xlsx 给表格、png 给看图）。
///
/// 为什么值得做：手机上"预览不了 PDF"是常态，但电脑上用户想看原样，
/// 而不是我们抽出来的文字。**不试图自己渲染** —— 那是另一个产品。
///
/// 失败不抛错，只回一句人话（调用方拿去提示）。
Future<String?> openWithSystemApp({
  required String name,
  required List<int> bytes,
  required String tempDir,
  /// 交给系统的那一步；单测注入假实现，避免真的弹出预览器。
  Future<bool> Function(Uri uri)? launch,
}) async {
  // Web 没有"本地程序"这回事；移动端交给各自的分享/打开机制（暂不做）
  if (kIsWeb || Platform.isAndroid || Platform.isIOS) return '这个平台上不支持用系统程序打开';

  final safeName = sanitizeAttachmentFileName(name);
  // ★ 纵深防御：UI 按钮已经按这张名单禁用过了，这里是**最后一道**——
  //   任何别的调用方（通知、深链、以后的自动化）都不该把脚本交给 ShellExecute。
  if (!isSafeSystemOpenLocalFile(safeName)) {
    return '出于安全考虑，不把 .${_ext(safeName)} 这类文件交给系统打开';
  }

  try {
    final root = Directory(tempDir);
    if (!root.existsSync()) root.createSync(recursive: true);
    // 每次一个独立随机子目录：同名附件不会互相覆盖，也便于整目录清理
    final dir = root.createTempSync('open-');

    // ★ 判越界一律用**解析后的真实路径**，不能拿真实根去比未解析的 dir.path：
    //   macOS 上临时目录是 `/var/folders/…`，resolve 之后变成 `/private/var/folders/…`；
    //   Windows 上还有 8.3 短路径与盘符大小写（`C:` vs `c:`）两种写法。
    //   拿 "/private/var/…" 去 startsWith 比 "/var/…" 必假 —— 合法附件会被误报越界。
    final rootReal = root.resolveSymbolicLinksSync();
    final dirReal = dir.resolveSymbolicLinksSync();
    if (!_isInside(rootReal, dirReal)) return '打不开：临时目录越界（已阻止）';
    // 用**解析后的目录**拼文件，后面所有比较都在同一套坐标系里
    final file = File('$dirReal${Platform.pathSeparator}$safeName');

    await file.writeAsBytes(bytes, flush: true);
    // 写完再验一次：确认真正落到的就是刚验过的那个路径（挡软链接替换）
    if (!_isInside(rootReal, file.resolveSymbolicLinksSync())) {
      return '打不开：临时目录越界（已阻止）';
    }

    // 桌面端：launchUrl 走的是 ShellExecute / xdg-open，等于双击那个文件
    final opener = launch ?? launchUrl;
    final ok = await opener(Uri.file(file.path));
    return ok ? null : '系统没有能打开 .${_ext(safeName)} 的程序';
  } catch (err) {
    return '打不开：$err';
  }
}

/// `child` 是否严格位于 `parent` 之内（等于 parent 本身也不算）。
///
/// Windows 的文件系统大小写不敏感（盘符还会出现 `C:` / `c:` 两种写法），
/// 所以那边统一转小写再比；macOS/Linux 保持原样（它们是大小写敏感的）。
bool _isInside(String parent, String child) {
  final fold = Platform.isWindows ? (String s) => s.toLowerCase() : (String s) => s;
  final root = fold(parent);
  final base = root.endsWith(Platform.pathSeparator) ? root : '$root${Platform.pathSeparator}';
  final target = fold(child);
  return target.length > base.length && target.startsWith(base);
}

String _ext(String name) {
  final i = name.lastIndexOf('.');
  return i >= 0 && i < name.length - 1 ? name.substring(i + 1) : '(未知)';
}

/// 在系统的文件管理器里打开一个文件夹（桌面端）。打不开不报错：它只是个方便的入口。
Future<void> openFolder(String dir) async {
  final opener = Platform.isWindows ? 'explorer' : Platform.isMacOS ? 'open' : 'xdg-open';
  try {
    await Process.run(opener, [dir]);
  } catch (_) {}
}

/// 临时目录按"这次会话"分开放，避免不同附件的同名文件互相覆盖。
String attachmentTempDir({String? base}) {
  final root = base ?? Directory.systemTemp.path;
  return '$root${Platform.pathSeparator}Orbis-attachments';
}

/// 把字节复制到剪贴板（文本附件用）。
Future<void> copyTextSilently(String text) =>
    Clipboard.setData(ClipboardData(text: text));
