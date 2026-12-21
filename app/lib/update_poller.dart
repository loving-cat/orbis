import 'dart:async';

import 'update_info.dart';

/// 更新检查调度器：启动时延后检查一次（按条件弹窗），之后定期静默复查。
///
/// 为什么定期复查不弹窗：桌面端常驻系统托盘经常开好几天，
/// 后台查到新版本时只更新 [AppState.updateInfo] 点亮前台提示条，
/// 不在用户干活中途突然弹模态框打断操作。
class UpdatePoller {
  UpdatePoller({
    required this.check,
    required this.onPrompt,
    required this.dismissedVersion,
    this.initialDelay = const Duration(seconds: 4),
    this.interval = const Duration(hours: 6),
  });

  final Future<UpdateInfo?> Function() check;
  final Future<void> Function(UpdateInfo info) onPrompt;
  final String Function() dismissedVersion;
  final Duration initialDelay;
  final Duration interval;

  Timer? _initialTimer;
  Timer? _periodicTimer;
  bool _started = false;
  bool _disposed = false;
  bool _checking = false;

  /// 幂等启动：重复调用不会叠加多个定时器。
  void start() {
    if (_started || _disposed) return;
    _started = true;
    _initialTimer = Timer(initialDelay, () => unawaited(_runInitial()));
    _periodicTimer = Timer.periodic(interval, (_) => unawaited(_runPeriodic()));
  }

  Future<void> _runInitial() async {
    if (_disposed || _checking) return;
    _checking = true;
    UpdateInfo? info;
    try {
      info = await check();
    } finally {
      _checking = false;
    }
    if (_disposed || info == null) return;
    if (!shouldPromptUpdate(info, dismissedVersion())) return;
    await onPrompt(info);
  }

  Future<void> _runPeriodic() async {
    if (_disposed || _checking) return;
    _checking = true;
    try {
      await check();
    } finally {
      _checking = false;
    }
  }

  void dispose() {
    _disposed = true;
    _initialTimer?.cancel();
    _initialTimer = null;
    _periodicTimer?.cancel();
    _periodicTimer = null;
  }
}
