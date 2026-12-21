import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:permission_handler/permission_handler.dart';

// 只传递固定分类，原生异常可能携带设备详情或调用栈。
enum ScanFailure { permissionCheck, permissionDenied, scanner, camera, preview }

ScanFailure _startFailure(Object? failure) {
  if (failure is! MobileScannerException) return ScanFailure.scanner;
  return switch (failure.errorCode) {
    MobileScannerErrorCode.permissionDenied => ScanFailure.permissionDenied,
    MobileScannerErrorCode.unsupported => ScanFailure.camera,
    MobileScannerErrorCode.genericError => switch (failure.errorDetails?.code) {
      'MOBILE_SCANNER_CAMERA_ERROR' => ScanFailure.camera,
      'MOBILE_SCANNER_CAMERA_PERMISSION_REQUEST_PENDING' =>
        ScanFailure.permissionCheck,
      // Flutter 的原生初始化异常使用 error，插件也会将其归为 genericError。
      'error' => ScanFailure.scanner,
      _ => ScanFailure.camera,
    },
    _ => ScanFailure.scanner,
  };
}

/// 扫码页传入外部控制器时，mobile_scanner 不负责监听应用生命周期。
class ScanCamera extends ChangeNotifier with WidgetsBindingObserver {
  final controller = MobileScannerController(
    autoStart: false,
    detectionSpeed: DetectionSpeed.noDuplicates,
    formats: const [BarcodeFormat.qrCode],
  );

  PermissionStatus? permission;
  ScanFailure? error;
  bool slow = false;
  Timer? _timer;
  bool _closed = false;
  bool _active = false;
  bool _initialRequest = true;
  int _generation = 0;
  // mobile_scanner 的原生通道所有页面共用。释放也必须入队，不能只等某次 start 完成。
  static Future<void>? _pending;

  static void _enqueue(Future<void> Function() action) {
    final task = (_pending ?? Future<void>.value()).then((_) => action());
    _pending = task;
    unawaited(
      task.whenComplete(() {
        if (identical(task, _pending)) _pending = null;
      }),
    );
  }

  bool get running =>
      _active &&
      !_closed &&
      error == null &&
      controller.value.isRunning &&
      controller.value.size.isFinite &&
      !controller.value.size.isEmpty;

  void attach() {
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_closed) return;
      final state = WidgetsBinding.instance.lifecycleState;
      if (state == null || state == AppLifecycleState.resumed) _resume();
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _resume();
    } else if (_active) {
      _active = false;
      _generation++;
      _timer?.cancel();
      notifyListeners();
      _enqueue(_stop);
    }
  }

  void _resume() {
    if (_active || _closed) return;
    _active = true;
    _start();
  }

  void retry() => _start(request: true);

  Future<void> openSettings() async {
    // openAppSettings 只表示唤起成功。真正回到前台时由 resumed 重新检查。
    try {
      if (await openAppSettings()) return;
    } catch (_) {
      // 系统没有可打开的设置页时仍可手动配对。
    }
    if (_closed) return;
    error = ScanFailure.permissionDenied;
    notifyListeners();
  }

  void _start({bool request = false}) {
    if (_closed || !_active) return;
    final generation = ++_generation;
    bool current() => !_closed && _active && generation == _generation;
    permission = null;
    error = null;
    slow = false;
    _timer?.cancel();
    _timer = Timer(const Duration(seconds: 5), () {
      if (!current() || running) return;
      slow = true;
      notifyListeners();
    });
    notifyListeners();
    // Android 的权限对话框也会触发 inactive/resumed。把启动、停止、释放
    // 排成一列，并在每次等待后判定页面是否仍在前台，避免重复打开相机。
    _enqueue(() async {
      if (!current()) return;
      try {
        var status = await Permission.camera.status;
        if (!current()) return;
        final ask = _initialRequest || request;
        _initialRequest = false;
        if (ask && status.isDenied) status = await Permission.camera.request();
        if (!current()) return;
        permission = status;
        if (!status.isGranted && !status.isLimited) return;
        if (request && controller.value.isRunning) await _stop();
        if (!current()) return;
        await controller.start();
        if (!current()) return;
        // 插件把一部分启动异常放在 state 里，start() 本身会正常返回。
        final value = controller.value;
        if (!value.isRunning || value.error != null) {
          error = _startFailure(value.error);
        } else if (value.size.isEmpty || !value.size.isFinite) {
          error = ScanFailure.preview;
        }
      } catch (failure) {
        if (current()) {
          error = permission == null
              ? ScanFailure.permissionCheck
              : _startFailure(failure);
        }
      } finally {
        if (current()) {
          _timer?.cancel();
          notifyListeners();
        }
      }
    });
  }

  void toggleTorch() {
    if (!running) return;
    final generation = _generation;
    _enqueue(() async {
      if (!running || generation != _generation) return;
      try {
        await controller.toggleTorch();
      } catch (_) {
        // 系统可能刚刚收回闪光灯，预览仍可能可用。
      }
    });
  }

  Future<void> _stop() async {
    try {
      await controller.stop();
    } catch (_) {
      // 相机被系统提前收回时，下一次恢复仍要重新请求预览。
    }
  }

  @override
  void dispose() {
    _closed = true;
    _timer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    // 启动尚未完成时直接 dispose 可能留下随后才创建的原生纹理。
    _enqueue(() async {
      await _stop();
      try {
        await controller.dispose();
      } catch (_) {
        // 系统退出时原生通道可能已经拆除。
      }
    });
    super.dispose();
  }
}
