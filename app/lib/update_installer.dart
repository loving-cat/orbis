import 'dart:async';
import 'dart:io';

import 'package:file_picker/file_picker.dart';

/// 更新包下载、落盘与 Windows 安装程序拉起（与 UI 解耦，便于单测）。

/// 安装程序启动成功后用于退出主应用的回调（由 main.dart 注册、dispose 清除）。
Future<void> Function()? onQuitForUpdateInstall;

/// 下载被用户取消（内部信号，供 update_prompt 映射为取消语义）。
class UpdateDownloadCancelled implements Exception {
  const UpdateDownloadCancelled();
}

/// 服务端返回非 200（内部信号，界面按当前语言拼文案）。
class UpdateHttpStatus implements Exception {
  const UpdateHttpStatus(this.status);

  final int status;
}

/// 兼容内存字节流测试与移动端的默认下载实现。
Future<List<int>> defaultUpdateFetcher(
  String url,
  void Function(double progress) onProgress, {
  Future<void>? cancelSignal,
}) async {
  final client = HttpClient()
    ..connectionTimeout = const Duration(seconds: 20);
  var cancelled = false;
  try {
    unawaited(
      (cancelSignal ?? Completer<void>().future).then((_) {
        cancelled = true;
        client.close(force: true);
      }),
    );

    final req = await client.getUrl(Uri.parse(url));
    req.headers.set('user-agent', 'Orbis-updater');
    final res = await req.close();
    if (res.statusCode != 200) {
      throw UpdateHttpStatus(res.statusCode);
    }
    final total = res.contentLength;
    final chunks = <int>[];
    await for (final chunk in res) {
      if (cancelled) throw const UpdateDownloadCancelled();
      chunks.addAll(chunk);
      if (total > 0) onProgress(chunks.length / total);
    }
    if (cancelled) throw const UpdateDownloadCancelled();
    onProgress(1);
    return chunks;
  } on UpdateDownloadCancelled {
    rethrow;
  } catch (_) {
    if (cancelled) throw const UpdateDownloadCancelled();
    rethrow;
  } finally {
    client.close(force: true);
  }
}

/// 桌面端流式下载到系统临时文件：不把上百兆安装包整包放进内存。
///
/// 取消或任何异常时都会关闭句柄并删掉半截临时文件，不留垃圾。
Future<File> downloadUpdateToTempFile(
  String url,
  void Function(double progress) onProgress, {
  Future<void>? cancelSignal,
}) async {
  final client = HttpClient()
    ..connectionTimeout = const Duration(seconds: 20);
  final stamp = DateTime.now().microsecondsSinceEpoch;
  final tempFile = File('${Directory.systemTemp.path}${Platform.pathSeparator}orbis-update-$stamp.tmp');
  IOSink? sink;
  var cancelled = false;
  var succeeded = false;
  try {
    unawaited(
      (cancelSignal ?? Completer<void>().future).then((_) {
        cancelled = true;
        client.close(force: true);
      }),
    );

    final req = await client.getUrl(Uri.parse(url));
    req.headers.set('user-agent', 'Orbis-updater');
    final res = await req.close();
    if (res.statusCode != 200) {
      throw UpdateHttpStatus(res.statusCode);
    }
    final total = res.contentLength;
    var received = 0;
    sink = tempFile.openWrite();
    await for (final chunk in res) {
      if (cancelled) throw const UpdateDownloadCancelled();
      sink.add(chunk);
      received += chunk.length;
      if (total > 0) onProgress(received / total);
    }
    await sink.flush();
    await sink.close();
    sink = null;
    if (cancelled) throw const UpdateDownloadCancelled();
    if (received <= 0) {
      throw const FormatException('empty update file');
    }
    onProgress(1);
    succeeded = true;
    return tempFile;
  } on UpdateDownloadCancelled {
    rethrow;
  } catch (_) {
    if (cancelled) throw const UpdateDownloadCancelled();
    rethrow;
  } finally {
    if (sink != null) {
      try {
        await sink.close();
      } catch (_) {}
    }
    client.close(force: true);
    if (!succeeded) {
      await _safeDelete(tempFile);
    }
  }
}

/// 桌面端让用户选保存位置并把临时文件移过去（跨盘自动回退 copy + delete）。
Future<String?> saveTempUpdateFile({
  required String name,
  required File tempFile,
}) async {
  try {
    final path = await FilePicker.platform.saveFile(fileName: name);
    if (path == null) return null;
    final target = File(path);
    if (await target.exists()) {
      await target.delete();
    }
    try {
      await tempFile.rename(path);
    } on FileSystemException {
      await tempFile.copy(path);
      await _safeDelete(tempFile);
    }
    return path;
  } finally {
    await _safeDelete(tempFile);
  }
}

/// 当前环境是否支持在下载完成后一键启动 Windows 安装程序并退出。
bool canLaunchWindowsInstaller(String path) =>
    Platform.isWindows &&
    path.toLowerCase().endsWith('.exe') &&
    onQuitForUpdateInstall != null;

/// 先分离启动安装程序，成功后再调用退出回调；启动失败绝不退出当前应用。
Future<String?> launchWindowsInstallerAndQuit(
  String path, {
  Future<void> Function(String exePath)? starter,
  Future<void> Function()? quit,
}) async {
  try {
    if (starter == null && !File(path).existsSync()) {
      return '找不到安装包：$path';
    }
    if (starter != null) {
      await starter(path);
    } else {
      await Process.start(path, const [], mode: ProcessStartMode.detached);
    }
  } catch (err) {
    return '$err';
  }
  await (quit ?? onQuitForUpdateInstall)?.call();
  return null;
}

/// 在系统文件管理器里显示某个文件（选中它，而不是只打开目录）。
Future<void> revealInFileManager(String path) async {
  try {
    final file = File(path);
    if (!file.existsSync()) {
      final parent = file.parent;
      if (!parent.existsSync()) return;
      path = parent.path;
    }
    if (Platform.isWindows) {
      await Process.run('explorer', ['/select,', path]);
    } else if (Platform.isMacOS) {
      await Process.run('open', ['-R', path]);
    } else if (Platform.isAndroid) {
      // Android 没有“在文件管理器里显示”的统一入口，这里就不作了
    } else {
      await Process.run('xdg-open', [File(path).parent.path]);
    }
  } catch (_) {
    // 打不开目录无伤大雅：文件已经落盘，用户知道自己存的哪里
  }
}

Future<void> _safeDelete(File file) async {
  try {
    if (await file.exists()) await file.delete();
  } catch (_) {}
}
