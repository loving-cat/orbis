// 桌面任务栏（Windows）/ Dock（macOS）角标桥接。
//
// ## 为什么单独一层
//
// 角标只有一个数字，但**下发时机**在 AppState 的很多处（收到消息、已读、
// 审批到达、任务变 needs_you）。如果各处自己调 MethodChannel，很容易出现
// 「同一帧里连发三次」「消息和审批各显示各的」。所以：
//   · 数字由 badge_summary.dart 的单一真源算；
//   · 这里只负责**去重 + 下发**，并且吞掉所有平台异常（角标失败绝不能影响聊天）。
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// 与原生通道同名（Windows: flutter_window.cpp / macOS: MainFlutterWindow.swift）。
const MethodChannel _channel = MethodChannel('orbis/taskbar_badge');

class TaskbarBadge {
  TaskbarBadge._();

  /// 测试覆写点：设了它就不再碰真 MethodChannel。
  @visibleForTesting
  static Future<void> Function(int count, bool urgent)? debugHandler;

  static int _lastCount = -1;
  static bool _lastUrgent = false;

  /// 同步一次角标。相同 `(count, urgent)` 不重复下发。
  static Future<void> update({required int count, bool urgent = false}) async {
    final safeCount = count < 0 ? 0 : count;
    if (safeCount == _lastCount && urgent == _lastUrgent) return;
    _lastCount = safeCount;
    _lastUrgent = urgent;
    final handler = debugHandler;
    if (handler != null) {
      await handler(safeCount, urgent);
      return;
    }
    if (kIsWeb) return;
    if (!(Platform.isWindows || Platform.isMacOS)) return;
    try {
      await _channel.invokeMethod<void>('setBadge', {
        'count': safeCount,
        'urgent': urgent,
      });
    } catch (_) {
      // 原生侧没装 / 通道不可用（老构建、单元测试、无 UI 环境）都不该抛给业务
    }
  }

  /// 只给测试用：清掉去重状态。
  @visibleForTesting
  static void resetForTest() {
    _lastCount = -1;
    _lastUrgent = false;
  }
}
