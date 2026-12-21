import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/settings_screen.dart';
import 'package:pi_bot/theme.dart';

class _Api extends Api {
  _Api() : super('https://example.invalid', null);
  bool fixed = true, failsCode = false, failsDevices = false;
  int loads = 0;
  String name = 'new';
  Completer<void>? pause;
  @override
  Future<Map<String, dynamic>> get(
    String path, {
    Map<String, String>? query,
  }) async {
    if (path == '/api/pairing') {
      loads++;
      await pause?.future;
      if (failsCode) throw ApiException('code missing');
      return fixed
          ? {'static': true}
          : {
              'code': '123456',
              'url': 'https://example.invalid',
              'expiresAt': DateTime.now().millisecondsSinceEpoch + 60000,
            };
    }
    if (path == '/api/devices') {
      if (failsDevices) throw ApiException('devices missing');
      return {
        'devices': [
          {'id': 'device', 'name': name},
        ],
      };
    }
    throw StateError(path);
  }
}

void main() {
  test('设备请求失败不污染成功的固定令牌状态，配对失败也能读取设备', () async {
    final client = _Api()..failsDevices = true;
    final s = AppState()..api = client;
    addTearDown(s.dispose);
    await s.loadPairingInfo();
    expect(s.pairingLoadFailed, isFalse);
    client.failsDevices = false;
    client.failsCode = true;
    await s.loadPairingInfo();
    expect(s.pairingLoadFailed, isTrue);
    expect(s.devices.single['name'], 'new');
  });

  Future<AppState> show(WidgetTester t, _Api client) async {
    await t.binding.setSurfaceSize(const Size(1100, 850));
    addTearDown(() => t.binding.setSurfaceSize(null));
    final s = AppState()..api = client;
    addTearDown(s.dispose);
    await t.pumpWidget(
      AppScope(
        state: s,
        child: MaterialApp(theme: PB.theme(), home: const SettingsScreen()),
      ),
    );
    await t.pump();
    await t.pump();
    return s;
  }

  testWidgets('固定令牌下可以刷新恢复配对码模式', (t) async {
    final client = _Api();
    final s = await show(t, client);
    expect(client.loads, 1);
    expect(find.byTooltip('刷新'), findsOneWidget);
    client.fixed = false;
    await t.tap(find.byTooltip('刷新'));
    await t.pump();
    await t.pump();
    expect(client.loads, 2);
    expect(s.pairing?['code'], '123456');
  });

  testWidgets('配对读取中换服务应立即拉新资料，不能等待旧服务结束', (t) async {
    final old = _Api()
      ..name = 'old'
      ..pause = Completer<void>();
    final s = await show(t, old);
    final fresh = _Api()..fixed = false;
    s.api = fresh;
    await t.pump();
    await t.pump();
    await t.pump();
    final loads = fresh.loads;
    old.pause!.complete();
    await t.pump();
    expect(loads, 1);
    expect(s.devices.single['name'], 'new');
    expect(s.pairing?['code'], '123456');
  });
}
