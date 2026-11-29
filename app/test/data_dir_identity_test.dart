import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/server/health.dart';
import 'package:pi_bot/server/launcher.dart';
import 'package:pi_bot/server/options.dart';

/// 回归：桌面端「我期望的数据目录」必须和服务端**实际使用的**目录是同一个。
///
/// 踩过的坑：用户用 `ORBIS_HOME` 指了一个目录（或写成相对路径）时，服务端会
/// 跟着用它（相对路径还按 `server/` 这个 cwd 解析），而 App 这边只看自己的设置，
/// 于是拿默认目录去和 `/health` 的 `dataDir` 比 —— 永远不等，把自己的服务端
/// 当成「别人的野实例」，连抢两个端口后报启动失败。
void main() {
  group('resolveDataDirPath：对齐服务端的 path.resolve', () {
    test('相对路径拼到基准目录上（服务端 cwd 是 server/）', () {
      expect(
        resolveDataDirPath('data', base: '/opt/orbis/server'),
        '/opt/orbis/server/data',
      );
      expect(
        resolveDataDirPath('./data/', base: '/opt/orbis/server'),
        '/opt/orbis/server/data',
      );
      expect(
        resolveDataDirPath('../shared/data', base: '/opt/orbis/server'),
        '/opt/orbis/shared/data',
      );
    });

    test('绝对路径原样（只做斜杠归一与收尾）', () {
      expect(resolveDataDirPath('/var/lib/orbis/data'), '/var/lib/orbis/data');
      expect(resolveDataDirPath('/var/lib/orbis/data/'), '/var/lib/orbis/data');
      expect(resolveDataDirPath('  /a/b  '), '/a/b');
      if (Platform.isWindows) {
        expect(resolveDataDirPath(r'D:\Orbis\data'), 'D:/Orbis/data');
        expect(resolveDataDirPath('D:/Orbis/data/'), 'D:/Orbis/data');
        expect(resolveDataDirPath('D:/a/../b'), 'D:/b');
      }
    });

    test('空值不编造路径', () {
      expect(resolveDataDirPath(''), '');
      expect(resolveDataDirPath('   '), '');
    });
  });

  test('expectedDataDir：显式设置优先，且被解析成绝对路径', () {
    final launcher = LocalServerLauncher(
      stateDir: Directory.systemTemp.createTempSync('orbis-expdir-'),
      options: const ServerLaunchOptions(port: 8787, dataDir: 'my data'),
    );
    addTearDown(() {
      try {
        launcher.stateDir.deleteSync(recursive: true);
      } catch (_) {}
    });

    final expected = launcher.expectedDataDir;
    expect(expected, isNotEmpty);
    expect(
      expected.endsWith('my data'),
      isTrue,
      reason: '设置的目录必须原样出现在解析结果里，不能被替换成默认目录：$expected',
    );
    // 必须是绝对路径 —— 否则和服务端 /health 的 dataDir（绝对）永远比不相等
    expect(
      resolveDataDirPath(expected, base: '/'),
      expected,
      reason: '解析结果本身应当已经是绝对路径：$expected',
    );
  });

  test('预期目录能匹配服务端自己解析出来的 dataDir（真跑服务端 config）', () async {
    final serverDir = Directory('../server').absolute.path;
    if (!File('$serverDir/src/config.js').existsSync()) {
      markTestSkipped('没有 server/ 目录，跳过');
      return;
    }
    final node = Platform.environment['ORBIS_TEST_NODE'] ?? 'node';

    // 让服务端在 ORBIS_HOME=relhome 下解析一次，看它真用哪个目录
    final res = await Process.run(
      node,
      [
        '--input-type=module',
        '-e',
        "const {config} = await import('./src/config.js');process.stdout.write(config.dataDir);",
      ],
      workingDirectory: serverDir,
      environment: {'ORBIS_HOME': 'relhome'},
      runInShell: true,
    );
    if (res.exitCode != 0) {
      markTestSkipped('node 跑不起来（${res.exitCode}），跳过');
      return;
    }
    final actual = (res.stdout as String).trim();
    expect(actual, isNotEmpty, reason: '服务端应当解析出一个 dataDir');

    // App 侧按同样的规则解析同一个值，必须得到同一个目录
    final dartSide = resolveDataDirPath('relhome', base: serverDir);
    expect(
      normalizeDataDir(dartSide),
      normalizeDataDir(actual),
      reason: 'App 与服务端对同一个 ORBIS_HOME 必须解析到同一目录，否则 /health 的 dataDir 比对永远失败',
    );
  });
}
