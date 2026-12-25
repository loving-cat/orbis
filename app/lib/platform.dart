import 'dart:io' show Platform;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/widgets.dart' show WidgetsBinding;

/// 运行环境判断。
///
/// 桌面端 = 宿主（服务端就跑在本机上），本机直连，不需要配对。
/// 手机端 = 远程客户端，必须配对拿 token。
bool get isHostPlatform =>
    !kIsWeb && (Platform.isWindows || Platform.isMacOS || Platform.isLinux);

bool get isMobilePlatform => !kIsWeb && (Platform.isAndroid || Platform.isIOS);

/// 是否跑在 widget test 里（测试不允许悬挂定时器）。
bool isTestBinding() {
  try {
    // 生产环境没有 AutomatedTestWidgetsFlutterBinding
    return WidgetsBinding.instance.runtimeType.toString().contains('Test');
  } catch (_) {
    return false;
  }
}

/// 桌面端默认连的本机地址
const localServerUrl = 'http://127.0.0.1:8787';
