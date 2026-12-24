// Windows 文件夹对话框是同步 COM 调用。弹窗未返回时，界面计时器仍要能运行。
import 'dart:async';
import 'dart:io';
import 'dart:isolate';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/widgets/extension_access.dart';

class _BlockingPicker extends FilePicker {
  _BlockingPicker(this.open, this.signal);
  final SendPort open;
  final String signal;

  @override
  Future<String?> getDirectoryPath({
    String? dialogTitle,
    bool lockParentWindow = false,
    String? initialDirectory,
  }) {
    open.send(true);
    final timeout = Stopwatch()..start();
    while (!File(signal).existsSync() && timeout.elapsed < const Duration(seconds: 3)) {
      sleep(const Duration(milliseconds: 10));
    }
    return Future.value(File(signal).existsSync() ? '选择完成' : '界面线程已阻塞');
  }
}

void main() {
  test('Windows 文件夹选择尚未返回时，UI 线程能接收事件并运行计时器', () async {
    final directory = Directory.systemTemp.createTempSync('orbis-pick-');
    final marker = File('${directory.path}/tick');
    final opened = ReceivePort();
    debugDefaultTargetPlatformOverride = TargetPlatform.windows;
    // 独立测试没有插件注册阶段，退出时恢复 Windows 默认实现。
    Timer? timer;
    opened.listen((_) {
      timer = Timer(const Duration(milliseconds: 30), () => marker.writeAsStringSync('tick'));
    });
    try {
      FilePicker.platform = _BlockingPicker(opened.sendPort, marker.path);
      expect(await pickExtensionSource(false), '选择完成');
      expect(marker.existsSync(), isTrue);
    } finally {
      debugDefaultTargetPlatformOverride = null;
      timer?.cancel();
      opened.close();
      FilePicker.platform = FilePickerWindows();
      if (marker.existsSync()) marker.deleteSync();
      directory.deleteSync();
    }
  });
}
