import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/discovery.dart';
import 'package:pi_bot/pinned_http.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/pair_screen.dart';
import 'package:pi_bot/screens/scan_screen.dart';
import 'package:pi_bot/theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _State extends AppState {
  int loads = 0;
  int connections = 0;
  @override
  Future<void> loadPairingInfo() async {
    loads++;
  }

  @override
  Future<void> refresh() async {}
  @override
  Future<void> loadOnboarding() async {}
  @override
  void connect() {
    connections++;
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late _State state;
  final pin = 'ab' * 32;
  const url = 'https://192.168.1.12:8443';
  setUp(() {
    final original = HttpOverrides.current;
    addTearDown(() => HttpOverrides.global = original);
    SharedPreferences.setMockInitialValues({});
    state = _State()..serverFingerprint = 'cd' * 32;
    addTearDown(state.dispose);
  });

  test('配对响应缺少设备凭据时不覆盖原主机或切成本地直连', () async {
    state.serverUrl = 'http://192.168.0.3:8787';
    for (final invalid in [null, 42, '  ', [], 'abc\nxyz']) {
      await http.runWithClient(
        () async {
          await expectLater(
            state.pairWithCode(url, '123456'),
            throwsA(isA<FormatException>()),
          );
        },
        () => MockClient(
          (_) async => http.Response(jsonEncode({'token': invalid}), 200),
        ),
      );
      expect(state.serverUrl, 'http://192.168.0.3:8787');
      expect(state.connections, 0);
    }
  });

  test('桌面配对成功事件更新正在使用的配对快照', () {
    state.applyServerEvent({'t': 'pairing.rotated'});
    expect(state.loads, 0);
    state.pairing = {'code': '123456'};
    state.applyServerEvent({'t': 'pairing.rotated'});
    expect(state.loads, 1);
  });

  Future<NavigatorState> scan(
    WidgetTester tester, {
    bool allowed = false,
  }) async {
    final navigator = GlobalKey<NavigatorState>();
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('flutter.baseflow.com/permissions/methods'),
      (call) async => allowed ? 1 : 4,
    );
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('dev.steenbakker.mobile_scanner/scanner/method'),
      (call) async => switch (call.method) {
        'state' => 1,
        'start' => {
          'textureId': 1,
          'size': {'width': 480.0, 'height': 640.0},
        },
        _ => null,
      },
    );
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          navigatorKey: navigator,
          theme: PB.theme(),
          home: const Scaffold(body: Text('original')),
        ),
      ),
    );
    navigator.currentState!.push(
      MaterialPageRoute(builder: (_) => PairScreen(discovery: () async => [])),
    );
    await tester.pumpAndSettle();
    final button = find.text('扫码连接');
    expect(button, findsOneWidget);
    await tester.ensureVisible(button);
    await tester.tap(button);
    await tester.pumpAndSettle();
    expect(find.byType(ScanScreen), findsOneWidget);
    return navigator.currentState!;
  }

  testWidgets('扫码用新主机指纹换取设备凭据，保存后退出换机页', (tester) async {
    final calls = <http.Request>[];
    await http.runWithClient(
      () async {
        await scan(tester, allowed: true);
        final detect = tester
            .widget<MobileScanner>(find.byType(MobileScanner))
            .onDetect!;
        detect(
          const BarcodeCapture(barcodes: [Barcode(rawValue: 'unrelated')]),
        );
        await tester.pump();
        expect(find.textContaining('二维码无效'), findsOneWidget);
        expect(calls, isEmpty);
        final payload = BarcodeCapture(
          barcodes: [
            Barcode(
              rawValue: jsonEncode({
                'v': 1,
                'url': url,
                'code': '012345',
                'fingerprint': pin,
                'expiresAt': DateTime.now().millisecondsSinceEpoch + 90000,
              }),
            ),
          ],
        );
        detect(payload);
        detect(payload);
        await tester.pumpAndSettle();
      },
      () => MockClient((request) async {
        calls.add(request);
        expect((HttpOverrides.current as FingerprintPin).fingerprint, pin);
        if (request.url.path == '/api/state') {
          expect(request.headers['authorization'], 'Bearer fixture-device');
          return http.Response(
            jsonEncode({
              'server': {},
              'bots': [],
              'rooms': [],
              'pendingConfirmationIds': [],
            }),
            200,
          );
        }
        return http.Response(jsonEncode({'token': 'fixture-device'}), 200);
      }),
    );
    expect(calls.map((r) => r.url.toString()), [
      '$url/api/pair',
      '$url/api/state?skip=tasks',
    ]);
    expect(jsonDecode(calls.first.body)['code'], '012345');
    expect(state.serverFingerprint, pin);
    expect(state.connections, 1);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('server_tls_fingerprint'), pin);
    expect(find.text('original'), findsOneWidget);
  });

  testWidgets('只扫出六位码时不向示例地址或上次主机发请求', (tester) async {
    state.serverUrl = 'https://example.org';
    final navigator = await scan(tester);
    navigator.pop(parsePairPayload('012345'));
    await tester.pumpAndSettle();
    expect(find.byType(PairScreen), findsOneWidget);
    expect(find.text('012345'), findsOneWidget);
    expect(find.text('https://example.org'), findsNothing);
    expect(state.connections, 0);
  });

  testWidgets('审批发送中不能切到手动地址或配对码，等待时只有取消能恢复操作', (tester) async {
    final sending = Completer<http.Response>();
    final approval = Completer<http.Response>();
    await http.runWithClient(
      () async {
        await tester.pumpWidget(
          AppScope(
            state: state,
            child: MaterialApp(
              theme: PB.theme(),
              home: PairScreen(
                discovery: () async => [
                  DiscoveredHost(
                    name: 'desk',
                    hostname: 'desk',
                    version: '2.1.4',
                    port: 8787,
                    urls: const [url],
                    pairing: true,
                    approve: true,
                    fingerprint: pin,
                  ),
                ],
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('desk'));
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.text('请求连接'));
        await tester.tap(find.text('请求连接'));
        await tester.pump();
        TextButton manual() =>
            tester.widget(find.widgetWithText(TextButton, '找不到？手动填地址'));
        expect(manual().onPressed, isNull);
        expect(
          tester
              .widget<TextButton>(
                find.widgetWithText(TextButton, '或者用电脑上显示的配对码'),
              )
              .onPressed,
          isNull,
        );
        sending.complete(http.Response(jsonEncode({'id': 'a' * 32}), 200));
        await tester.pump();
        await tester.pump();
        expect(manual().onPressed, isNull);
        await tester.ensureVisible(find.text('取消'));
        await tester.tap(find.text('取消'));
        await tester.pump();
        expect(manual().onPressed, isNotNull);
        approval.complete(http.Response(jsonEncode({'status': 'denied'}), 200));
        await tester.pumpAndSettle();
        expect(state.connections, 0);
      },
      () => MockClient(
        (req) => req.method == 'POST' ? sending.future : approval.future,
      ),
    );
  });

  testWidgets('取消附近电脑请求后可立即扫码，迟来的批准不能覆盖新目标', (tester) async {
    final approval = Completer<http.Response>();
    final old = HttpOverrides.current;
    await http.runWithClient(
      () async {
        await tester.pumpWidget(
          AppScope(
            state: state,
            child: MaterialApp(
              theme: PB.theme(),
              home: PairScreen(
                discovery: () async => [
                  DiscoveredHost(
                    name: 'desk',
                    hostname: 'desk',
                    version: '2.1.4',
                    port: 8787,
                    urls: const [url],
                    pairing: true,
                    approve: true,
                    fingerprint: pin,
                  ),
                ],
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('desk'));
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.text('请求连接'));
        await tester.tap(find.text('请求连接'));
        await tester.pump();
        await tester.pump();
        final cancel = find.text('取消');
        await tester.ensureVisible(cancel);
        await tester.tap(cancel);
        await tester.pump();
        final button = tester.widget<FilledButton>(
          find.widgetWithText(FilledButton, '扫码连接'),
        );
        expect(button.onPressed, isNotNull);
        approval.complete(
          http.Response(
            jsonEncode({'status': 'approved', 'token': 'fixture-late'}),
            200,
          ),
        );
        await tester.pumpAndSettle();
        expect(state.connections, 0);
        expect(HttpOverrides.current, same(old));
      },
      () => MockClient((req) async {
        if (req.method == 'POST')
          return http.Response(jsonEncode({'id': 'a' * 32}), 200);
        return approval.future;
      }),
    );
  });

  testWidgets('等待审批期间切换连接，旧主机批准不会触发凭据验证', (tester) async {
    final approval = Completer<http.Response>();
    final old = HttpOverrides.current;
    var reads = 0;
    await http.runWithClient(
      () async {
        await tester.pumpWidget(
          AppScope(
            state: state,
            child: MaterialApp(
              theme: PB.theme(),
              home: PairScreen(
                discovery: () async => [
                  DiscoveredHost(
                    name: 'desk',
                    hostname: 'desk',
                    version: '2.1.4',
                    port: 8787,
                    urls: const [url],
                    pairing: true,
                    approve: true,
                    fingerprint: pin,
                  ),
                ],
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        await tester.tap(find.text('desk'));
        await tester.pumpAndSettle();
        await tester.ensureVisible(find.text('请求连接'));
        await tester.tap(find.text('请求连接'));
        await tester.pump();
        await tester.pump();
        final current = Api('https://new.example.invalid', 'new');
        state.api = current;
        approval.complete(
          http.Response(
            jsonEncode({'status': 'approved', 'token': 'fixture-late'}),
            200,
          ),
        );
        await tester.pumpAndSettle();
        expect(state.connections, 0);
        expect(reads, 0);
        expect(state.api, same(current));
        expect(HttpOverrides.current, same(old));
      },
      () => MockClient((req) async {
        if (req.method == 'POST')
          return http.Response(jsonEncode({'id': 'a' * 32}), 200);
        if (req.url.path == '/api/state') {
          reads++;
          return http.Response(
            jsonEncode({
              'server': {},
              'bots': [],
              'rooms': [],
              'pendingConfirmationIds': [],
            }),
            200,
          );
        }
        return approval.future;
      }),
    );
  });

  testWidgets('换机时退出配对页，迟到的网络响应不能替换原连接', (tester) async {
    final reply = Completer<http.Response>();
    state.serverUrl = 'https://example.org';
    var sent = false;
    await http.runWithClient(
      () async {
        final nav = await scan(tester);
        nav.pop(
          parsePairPayload(
            jsonEncode({
              'v': 1,
              'url': url,
              'code': '012345',
              'fingerprint': pin,
            }),
          ),
        );
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 500));
        expect(sent, isTrue);
        nav.pop();
        await tester.pumpAndSettle();
        reply.complete(
          http.Response(jsonEncode({'token': 'fixture-late'}), 200),
        );
        await tester.pump();
        expect(state.serverUrl, 'https://example.org');
        expect(state.connections, 0);
      },
      () => MockClient((_) {
        sent = true;
        return reply.future;
      }),
    );
  });
}
