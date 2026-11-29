import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/server/port_picker.dart';

/// 起一个只回 /health 的本机服务端（真 HTTP，端口 0）。
Future<HttpServer> serveHealth(Map<String, dynamic> body) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  server.listen((req) async {
    req.response.headers.contentType = ContentType.json;
    req.response.write(jsonEncode(body));
    await req.response.close();
  });
  return server;
}

/// 用假的探测函数驱动 choosePort：不碰真网络，纯逻辑可测。
void main() {
  group('偏好端口可用时', () {
    test('偏好端口空着 → 直接用偏好端口，没有提示', () async {
      final r = await choosePort(8787, probe: (p) async => PortProbeKind.free);
      expect(r.port, 8787);
      expect(r.reused, false);
      expect(r.notice, isNull);
      expect(r.problem, isNull);
    });

    test('★ 偏好端口上已是健康 Orbis → 复用，不新起', () async {
      final r = await choosePort(
        8787,
        probe: (p) async =>
            p == 8787 ? PortProbeKind.orbis : PortProbeKind.free,
      );
      expect(r.port, 8787);
      expect(r.reused, true, reason: '应复用已有实例');
      expect(r.problem, isNull);
    });
  });

  group('偏好端口被占用时', () {
    test('★ 被非 Orbis 占用、下一个空闲 → 用下一个，带实际端口', () async {
      final r = await choosePort(
        8787,
        probe: (p) async => switch (p) {
          8787 => PortProbeKind.occupied,
          8788 => PortProbeKind.free,
          _ => PortProbeKind.occupied,
        },
      );
      expect(r.port, 8788);
      expect(r.reused, false);
      expect(r.notice, contains('8787'));
      expect(r.notice, contains('8788'));
    });

    test('★ 邻口上已有 Orbis → 不复用，继续往后找', () async {
      final r = await choosePort(
        8787,
        probe: (p) async => switch (p) {
          8787 => PortProbeKind.occupied,
          8788 => PortProbeKind.orbis, // 邻口的 Orbis 也不能连
          8789 => PortProbeKind.free,
          _ => PortProbeKind.occupied,
        },
      );
      expect(r.port, 8789, reason: '应跳过邻口的 Orbis');
      expect(r.reused, false);
    });

    test('连续多个被占，找到第一个空闲的', () async {
      final r = await choosePort(
        8787,
        probe: (p) async => p < 8792 ? PortProbeKind.occupied : PortProbeKind.free,
      );
      expect(r.port, 8792);
    });

    test('无权限的端口也跳过', () async {
      final r = await choosePort(
        8787,
        probe: (p) async => switch (p) {
          8787 => PortProbeKind.blocked,
          8788 => PortProbeKind.free,
          _ => PortProbeKind.occupied,
        },
      );
      expect(r.port, 8788);
      expect(r.notice, contains('没有权限'));
    });
  });

  group('数据目录身份（野实例不复用）', () {
    test('★ 偏好端口上是别的数据目录的 Orbis → 不复用，顺延空闲端口并说清原因', () async {
      final r = await choosePort(
        8787,
        expectedDataDir: 'D:/orbis/data',
        probe: (p) async => switch (p) {
          8787 => PortProbeKind.foreignOrbis,
          8788 => PortProbeKind.free,
          _ => PortProbeKind.occupied,
        },
      );
      expect(r.port, 8788);
      expect(r.reused, false, reason: '绝不能复用别的数据目录实例');
      expect(r.notice, contains('另一数据目录'));
      expect(r.notice, contains('8788'));
    });

    test('★ probePort：dataDir 不同 → foreignOrbis；相同 → orbis；旧版无字段 → orbis', () async {
      final server = await serveHealth({
        'ok': true, 'serverName': 'Orbis', 'version': '2.0.0', 'auth': 'local',
        'dataDir': 'D:/mine/orbis/data', 'pid': 1,
      });
      addTearDown(server.close);
      expect(
        await probePort(server.port, expectedDataDir: 'D:/other/orbis/data'),
        PortProbeKind.foreignOrbis,
      );
      expect(
        await probePort(server.port, expectedDataDir: 'D:/mine/orbis/data/'),
        PortProbeKind.orbis,
      );
      expect(await probePort(server.port), PortProbeKind.orbis,
          reason: '不传期望目录时按旧行为复用');

      final old = await serveHealth({'ok': true, 'serverName': 'Orbis', 'version': '2.0.0'});
      addTearDown(old.close);
      expect(
        await probePort(old.port, expectedDataDir: 'D:/whatever'),
        PortProbeKind.orbis,
        reason: '旧版服务端没有 dataDir，不能因此拒连',
      );
    });
  });

  group('全部不可用', () {
    test('★ 探测范围内全被占 → 失败，原因可读', () async {
      final r = await choosePort(
        8787,
        maxAttempts: 20,
        probe: (p) async => PortProbeKind.occupied,
      );
      expect(r.problem, isNotNull);
      expect(r.problem, contains('8787'));
      expect(r.problem, contains('设置'));
      expect(r.reused, false);
    });

    test('试的次数不超过上限', () async {
      final tried = <int>[];
      await choosePort(
        8787,
        maxAttempts: 5,
        probe: (p) async {
          tried.add(p);
          return PortProbeKind.occupied;
        },
      );
      // 偏好端口 1 次 + 往后 5 次
      expect(tried.length, 6);
      expect(tried.first, 8787);
      expect(tried.last, 8792);
    });

    test('端口号不会越过 65535', () async {
      final tried = <int>[];
      await choosePort(
        65534,
        maxAttempts: 20,
        probe: (p) async {
          tried.add(p);
          return PortProbeKind.occupied;
        },
      );
      expect(tried.every((p) => p <= 65535), true);
    });
  });

  group('偏好端口不被改动', () {
    test('★ 换端口后，调用方传的偏好值不被修改', () async {
      const preferred = 8787;
      final r = await choosePort(
        preferred,
        probe: (p) async =>
            p == preferred ? PortProbeKind.occupied : PortProbeKind.free,
      );
      expect(r.port, isNot(preferred), reason: '应该换到别的端口');
      expect(preferred, 8787, reason: '偏好值是 const，不该被改');
    });
  });

  group('提示文案', () {
    test('换端口时给出人话提示', () async {
      final r = await choosePort(
        8787,
        probe: (p) async =>
            p == 8787 ? PortProbeKind.occupied : PortProbeKind.free,
      );
      expect(r.notice, isNotNull);
      expect(r.notice, contains('已改用'));
    });

    test('偏好端口直接可用时没有提示', () async {
      final r = await choosePort(8787, probe: (p) async => PortProbeKind.free);
      expect(r.notice, isNull);
    });
  });

  group('加密监听端口（chooseFreePort）', () {
    test('偏好端口空着 → 就用它', () async {
      expect(await chooseFreePort(8443, probe: (p) async => PortProbeKind.free), 8443);
    });

    test('★ 被占用 → 往后找第一个空闲的', () async {
      final port = await chooseFreePort(
        8443,
        probe: (p) async => p == 8443 ? PortProbeKind.occupied : PortProbeKind.free,
      );
      expect(port, 8444);
    });

    test('★ 邻口是别的 Orbis 也跳过（加密腿不复用别人的实例）', () async {
      final port = await chooseFreePort(
        8443,
        probe: (p) async {
          if (p == 8443) return PortProbeKind.occupied;
          if (p == 8444) return PortProbeKind.orbis;
          return PortProbeKind.free;
        },
      );
      expect(port, 8445, reason: '不能把手机的加密连接指到别的实例上');
    });

    test('全都被占 → 返回 null（服务端按自己的降级逻辑走，不拦启动）', () async {
      expect(
        await chooseFreePort(8443, maxAttempts: 3, probe: (p) async => PortProbeKind.occupied),
        isNull,
      );
    });

    test('没权限的端口也跳过', () async {
      expect(
        await chooseFreePort(
          8443,
          probe: (p) async => p == 8443 ? PortProbeKind.blocked : PortProbeKind.free,
        ),
        8444,
      );
    });

    test('探测次数不超过上限', () async {
      var calls = 0;
      await chooseFreePort(
        8443,
        maxAttempts: 5,
        probe: (p) async {
          calls += 1;
          return PortProbeKind.occupied;
        },
      );
      expect(calls, lessThanOrEqualTo(6), reason: '偏好端口 + maxAttempts 个');
    });
  });
}
