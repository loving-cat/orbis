// 恢复流程走一遍真的：真服务端遇到坏文件 → App 认出原因 → 用 App 的命令恢复 → 服务端自己接着启动。
//
// 两边各自的单测都用自己写的假数据，改了 /health 的字段名或命令名时谁也不会红，所以要有这一条。
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/server/health.dart';
import 'package:pi_bot/server/launcher.dart';
import 'package:pi_bot/server/locate.dart';
import 'package:pi_bot/server/options.dart';

/// 只监听本机、不在局域网里广播，也不碰开发者自己的模型配置。
class _Options extends ServerLaunchOptions {
  const _Options({super.entryPath, super.nodePath, super.dataDir, super.port, required this.temp});

  final String temp;

  @override
  Map<String, String> envForPort(int actualPort, {int? tlsPort}) => {
    ...super.envForPort(actualPort),
    'ORBIS_HOST': '127.0.0.1',
    'ORBIS_TLS': '0',
    'ORBIS_DISCOVERY': '0',
    'ORBIS_PROBE': '0',
    'ORBIS_WORKSPACE': '$temp/workspace',
    'PI_CODING_AGENT_DIR': '$temp/agent',
  };
}

void main() {
  test('坏文件 → 说明原因 → 恢复 → 接着启动', () async {
    final server = Directory('../server').absolute;
    final node = await findNode(Directory.current.path);
    if (node == null || !Directory('${server.path}/node_modules').existsSync()) {
      markTestSkipped('没有 node 或服务端依赖没装（cd server && npm install），跳过');
      return;
    }
    final temp = Directory.systemTemp.createTempSync('orbis-recovery-flow-');
    final data = Directory('${temp.path}${Platform.pathSeparator}data');
    File('${data.path}/state-backup/state.v2.json')
      ..createSync(recursive: true)
      ..writeAsStringSync('{"version":2,"bots":{},"rooms":{}}');
    final stateFile = File('${data.path}/state.json')..writeAsStringSync('{"version":2,"bo');

    final socket = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    final port = socket.port;
    await socket.close();
    final launcher = LocalServerLauncher(
      stateDir: Directory('${temp.path}/app')..createSync(),
      options: _Options(
        entryPath: '${server.path}/src/index.js',
        nodePath: node,
        dataDir: data.path,
        port: port,
        temp: temp.path,
      ),
    );
    final state = AppState();
    addTearDown(() async {
      state.dispose();
      await launcher.stop();
      try {
        temp.deleteSync(recursive: true);
      } catch (_) {}
    });

    final url = 'http://127.0.0.1:$port';
    final started = await launcher.ensureRunning(baseUrl: url, waitFor: const Duration(seconds: 60));
    expect(started.ok, isTrue, reason: started.error);
    expect(started.port, port);

    await state.connectLocal(url: url);
    final problem = state.migrationStatus.problem;
    expect(problem?.kind, 'damaged');
    expect(normalizeDataDir(problem!.dataDir), normalizeDataDir(data.path));
    expect(problem.backupAt, isNotNull);
    expect(state.link, LinkState.offline);
    expect(stateFile.readAsStringSync(), '{"version":2,"bo', reason: '说明原因的时候不能动原文件');

    final restored = await launcher.runCommand(['restore-state', '--data', problem.dataDir]);
    expect(restored.ok, isTrue, reason: restored.error);

    final deadline = DateTime.now().add(const Duration(seconds: 60));
    MigrationStatus? status;
    while (status?.needed != false && DateTime.now().isBefore(deadline)) {
      await Future<void>.delayed(const Duration(milliseconds: 200));
      final body = await fetchHealthBody(url);
      if (body != null) status = MigrationStatus.fromHealth(body);
    }
    expect(status?.needed, isFalse, reason: '服务端要自己发现文件好了：\n${launcher.logLines.take(20).join('\n')}');
  }, timeout: const Timeout(Duration(minutes: 3)));
}
