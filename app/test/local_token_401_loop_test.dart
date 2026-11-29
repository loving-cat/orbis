// 本机免密模式遇到 401：重读 token 重试一次，仍 401 就停掉重连循环并给出可操作说明。
//
// 实机问题：mainbot 改了模型组后，8787 上可能还剩一个「另一个数据目录」的
// Orbis 野实例；正牌服务端换了端口，客户端却拿着旧端口 + 旧 token 无限 401。
// 表现是「离线 · 自动重连中」一直转圈，用户不知道发生了什么。
//
// ★ 这个文件只放纯 test()：testWidgets 会把 HttpClient 换成固定 400 的假实现。
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/server/options.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 假服务端：/health 说得清自己是谁（dataDir 故意与期望不同），其它一律 401。
Future<HttpServer> serveForeignOrbis({required String dataDir}) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  server.listen((req) async {
    if (req.uri.path == '/health') {
      req.response.headers.contentType = ContentType.json;
      req.response.write(jsonEncode({
        'ok': true,
        'serverName': 'Orbis',
        'version': '2.0.0',
        'auth': 'local',
        'dataDir': dataDir,
        'pid': 4242,
      }));
    } else {
      req.response.statusCode = 401;
      req.response.headers.contentType = ContentType.json;
      req.response.write('{"error":"UNAUTHORIZED"}');
    }
    await req.response.close();
  });
  return server;
}

void main() {
  test('★ 本机免密 401：重读 token 重试一次仍失败 → 停止循环并写清原因', () async {
    SharedPreferences.setMockInitialValues({});
    final dir = Directory.systemTemp.createTempSync('orbis-401-');
    addTearDown(() => dir.deleteSync(recursive: true));
    File('${dir.path}/local-token').writeAsStringSync('tok-stale\n');

    final server = await serveForeignOrbis(dataDir: 'D:/another/orbis/data');
    addTearDown(server.close);

    final state = AppState();
    addTearDown(state.dispose);
    state.serverLauncher.options = ServerLaunchOptions(dataDir: dir.path);
    state.localTokenDirsOverride = [dir.path];

    await state.connectLocal(url: 'http://127.0.0.1:${server.port}');

    expect(state.link, LinkState.offline,
        reason: '401 之后不能再停在 connecting 无限重连');
    expect(state.serverProblem, isNotNull);
    expect(state.serverProblem, contains('401'));
    expect(state.serverProblem, contains('重新启动服务端'),
        reason: '要告诉用户点哪里能恢复');
    expect(state.serverProblem, contains('another/orbis/data'),
        reason: '把端口上实际的数据目录说出来，用户才知道连错了实例');
    expect(state.localToken, isEmpty, reason: '被拒的 token 不该继续留在内存里');
    expect(state.serverRetryPaused, isTrue,
        reason: '不回退暂停，后台看门狗 4 秒后又撞一遍 401，界面永远转圈');
  });

  test('★ 仍然 401 时只重试一次就停（不会每秒无限撞接口）', () async {
    SharedPreferences.setMockInitialValues({});
    final dir = Directory.systemTemp.createTempSync('orbis-401-count-');
    addTearDown(() => dir.deleteSync(recursive: true));
    File('${dir.path}/local-token').writeAsStringSync('tok-stale\n');

    var stateHits = 0;
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(server.close);
    server.listen((req) async {
      if (req.uri.path == '/health') {
        req.response.headers.contentType = ContentType.json;
        req.response.write(jsonEncode({
          'ok': true, 'serverName': 'Orbis', 'version': '2.0.0',
          'auth': 'local', 'dataDir': dir.path,
        }));
      } else {
        if (req.uri.path == '/api/state') stateHits += 1;
        req.response.statusCode = 401;
        req.response.write('{}');
      }
      await req.response.close();
    });

    final state = AppState();
    addTearDown(state.dispose);
    state.serverLauncher.options = ServerLaunchOptions(dataDir: dir.path);
    state.localTokenDirsOverride = [dir.path];

    await state.connectLocal(url: 'http://127.0.0.1:${server.port}');

    expect(stateHits, 2, reason: '首次 + 重读 token 后重试一次，然后必须停');
    expect(state.link, LinkState.offline);
  });
}
