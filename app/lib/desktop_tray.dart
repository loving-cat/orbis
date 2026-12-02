// 桌面系统托盘桥接（Windows: system_tray.cpp / macOS: MainFlutterWindow.swift）。
//
// ## 为什么是零依赖原生通道
//
// `tray_manager` 之类的插件要往 pubspec 里加依赖（等于改 pubspec.lock），
// 还要跟着 Flutter 模板版本升级；而托盘本来只需要三个动作：
// 装图标、更新文案、右键退出。自己写一个 MethodChannel 就够，
// 出问题也只在这一个文件里。
//
// ## 关窗语义
//
// 点 × 默认是「藏到托盘继续跑」，而不是退出：
// App 是常驻的后台助理（定时任务、团队在干活），关窗就杀掉全部活是反直觉的。
// 想真退出：右键托盘图标 → 退出；或者键盘逃生口 Ctrl/⌘+Shift+Q。
//
// ★ 只有**托盘真的装上**了才允许"关窗进托盘"。否则窗口一藏，用户就再也
//   找不到入口（这比"关窗即退出"糟糕得多），所以 `decideWindowCloseAction`
//   在没有托盘时直接返回 quit。
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// 点窗口关闭按钮时该做什么。
enum DesktopCloseAction { hideToTray, quit }

/// 纯判定：关窗是「藏进托盘」还是「真的退出」。
///
/// @param trayActive 托盘图标是否**真的**装上了（`DesktopTray.init` 返回 true）
/// @param quitting   是否已经在退出流程里（幂等锁）
DesktopCloseAction decideWindowCloseAction({
  required bool trayActive,
  required bool quitting,
}) {
  if (quitting) return DesktopCloseAction.quit;
  if (!trayActive) return DesktopCloseAction.quit;
  return DesktopCloseAction.hideToTray;
}

/// 托盘图标悬停提示：`Orbis · 3 条未读`。
///
/// 中英分开写而不是拼一段通用文案：这是**唯一**在窗口藏起来之后还能看到的
/// 状态，用词必须跟界面一致。
String formatTrayTooltip({
  required String appName,
  required int unreadCount,
  required bool urgent,
  required bool isZh,
}) {
  final name = appName.trim().isEmpty ? 'Orbis' : appName.trim();
  final count = unreadCount < 0 ? 0 : unreadCount;
  if (count == 0) {
    return isZh ? '$name · 在后台运行' : '$name · running in tray';
  }
  if (isZh) {
    final head = urgent ? '$name · 需要你处理' : name;
    return '$head · $count 条未读';
  }
  final head = urgent ? '$name · needs you' : name;
  return count == 1 ? '$head · 1 unread' : '$head · $count unread';
}

/// 原生托盘的桥接层。
///
/// 约定：
///   · 所有方法都**吞掉**平台异常 —— 托盘坏了绝不能影响聊天（和 TaskbarBadge 一致）；
///   · `updateLabels` 自身去重：语言/未读数每次通知都调一次，不能每帧都过通道。
class DesktopTray {
  DesktopTray._();

  static const MethodChannel _channel = MethodChannel('orbis/system_tray');

  /// 托盘左键 / Dock 点击 / 第二个实例启动 → 请把窗口拉回来。
  static VoidCallback? onShowRequested;

  /// 托盘右键菜单选了「退出」 → 请走统一退出流程。
  static VoidCallback? onQuitRequested;

  static bool _initialized = false;
  static String? _lastLabels;

  /// 测试覆写点：设了它就不再碰真 MethodChannel。
  @visibleForTesting
  static Future<Object?> Function(MethodCall call)? debugHandler;

  /// 平台支持吗？（原生侧只在 Windows / macOS 上才有这个通道）
  static bool get isSupported => !kIsWeb && (Platform.isWindows || Platform.isMacOS);

  /// 统一的调用入口。
  ///
  /// ★ `debugHandler` 存在时**不受平台限制**：单测要能在 Linux CI 上验
  ///   "参数怎么拼、去重怎么算"，而不是因为宿主不是 Windows/macOS 就全跳过
  ///   （那样等于什么都没测）。
  static Future<Object?> _invoke(String method, [Map<String, Object?>? args]) async {
    final handler = debugHandler;
    if (handler != null) {
      return handler(args == null ? MethodCall(method) : MethodCall(method, args));
    }
    if (!isSupported) return null;
    if (args == null) return _channel.invokeMethod<Object?>(method);
    return _channel.invokeMethod<Object?>(method, args);
  }

  /// 装图标。返回 true 表示**真的装上了**（只有这时候才允许关窗进托盘）。
  static Future<bool> init({
    required String tooltip,
    required String openLabel,
    required String quitLabel,
  }) async {
    if (debugHandler == null && !isSupported) return false;
    _bindIncoming();
    try {
      final result = await _invoke('init', {
        'tooltip': tooltip,
        'openLabel': openLabel,
        'quitLabel': quitLabel,
      });
      _initialized = result == true;
      if (_initialized) _lastLabels = '$tooltip|$openLabel|$quitLabel';
      return _initialized;
    } catch (_) {
      _initialized = false;
      return false;
    }
  }

  /// 更新悬停提示与菜单文案（相同内容不重复下发）。
  static Future<void> updateLabels({
    required String tooltip,
    required String openLabel,
    required String quitLabel,
  }) async {
    if (!_initialized) return;
    final signature = '$tooltip|$openLabel|$quitLabel';
    if (signature == _lastLabels) return;
    _lastLabels = signature;
    try {
      await _invoke('updateLabels', {
        'tooltip': tooltip,
        'openLabel': openLabel,
        'quitLabel': quitLabel,
      });
    } catch (_) {
      // 下一条通知会再试，这里不打扰业务
    }
  }

  /// 一次性静音气泡（第一次藏到托盘时告诉用户去哪找）。
  static Future<void> showHint({required String title, required String body}) async {
    if (!_initialized) return;
    try {
      await _invoke('showHint', {'title': title, 'body': body});
    } catch (_) {}
  }

  /// 把窗口拉回前台（Dart 侧主动调，比如通知点开之后）。
  static Future<void> showWindow() async {
    if (debugHandler == null && !isSupported) return;
    try {
      await _invoke('showWindow');
    } catch (_) {}
  }

  /// 拆掉图标并让原生侧退出进程。
  ///
  /// 返回 false 表示原生侧没接住（老构建 / 通道断了），调用方要自己兜底退出。
  static Future<bool> disposeAndQuit() async {
    if (debugHandler == null && !isSupported) return false;
    _initialized = false;
    try {
      final result = await _invoke('quit');
      return result == true;
    } catch (_) {
      return false;
    }
  }

  /// 接住原生发来的「请唤起窗口 / 请退出」。
  static void _bindIncoming() {
    if (kIsWeb) return;
    if (!(Platform.isWindows || Platform.isMacOS)) return;
    _channel.setMethodCallHandler((call) async {
      switch (call.method) {
        case 'onShowRequested':
          onShowRequested?.call();
          break;
        case 'onQuitRequested':
          onQuitRequested?.call();
          break;
      }
      return null;
    });
  }

  /// 只给测试用：清掉内部状态与回调。
  @visibleForTesting
  static void resetForTest() {
    _initialized = false;
    _lastLabels = null;
    debugHandler = null;
    onShowRequested = null;
    onQuitRequested = null;
  }
}
