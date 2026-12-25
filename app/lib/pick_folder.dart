/// 让用户在这台电脑上选一个文件夹。取消时返回 null。
library;

import 'dart:isolate';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart';

/// file_picker 8 的 Windows 目录选择是同步 COM 调用，等用户时不能占用 UI isolate。
/// 只传已注册的选择器方法，其他平台仍由主 isolate 调用平台通道。
Future<String?> pickFolder() {
  final pick = FilePicker.platform.getDirectoryPath;
  if (!kIsWeb && defaultTargetPlatform == TargetPlatform.windows) {
    return Isolate.run(pick);
  }
  return pick();
}
