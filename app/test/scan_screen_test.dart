import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:pi_bot/screens/scan_screen.dart';
import 'package:pi_bot/theme.dart';

void main() {
  const method = MethodChannel('dev.steenbakker.mobile_scanner/scanner/method');
  const event = MethodChannel('dev.steenbakker.mobile_scanner/scanner/event');
  const permissions = MethodChannel('flutter.baseflow.com/permissions/methods');
  late PermissionStatus status;
  late List<String> calls;
  Completer<void>? pending;
  bool fail = false;
  bool torchFails = false;
  Completer<void>? stopping;

  Future<void> show(WidgetTester tester) async {
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(event, (call) async => null);
    messenger.setMockMethodCallHandler(permissions, (call) async {
      calls.add(call.method);
      return switch (call.method) {
        'checkPermissionStatus' => status.index,
        'requestPermissions' => {Permission.camera.value: status.index},
        'openAppSettings' => true,
        _ => throw UnsupportedError(call.method),
      };
    });
    messenger.setMockMethodCallHandler(method, (call) async {
      if (call.method == 'state') return 1;
      if (call.method == 'stop' && call.arguments['force'] == true) return null;
      calls.add(call.method);
      if (call.method == 'stop' && stopping != null) await stopping!.future;
      if (call.method == 'toggleTorch' && torchFails)
        throw PlatformException(code: 'gone');
      if (call.method == 'start') {
        if (fail) throw PlatformException(code: 'cameraError');
        if (pending != null) await pending!.future;
        return {
          'textureId': 1,
          'numberOfCameras': 2,
          'currentTorchState': 0,
          'size': {'width': 480.0, 'height': 640.0},
        };
      }
      return null;
    });
    await tester.pumpWidget(
      MaterialApp(theme: PB.theme(), home: const ScanScreen()),
    );
    await tester.pump();
    await tester.pump();
  }

  Future<void> change(WidgetTester tester, AppLifecycleState state) async {
    tester.binding.handleAppLifecycleStateChanged(state);
    await tester.pump();
    await tester.pump();
  }

  setUp(() {
    calls = [];
    status = PermissionStatus.granted;
    pending = null;
    fail = false;
    torchFails = false;
    stopping = null;
  });

  testWidgets('权限已给时预览铺满屏幕，横屏也不会缩成顶栏', (tester) async {
    await show(tester);
    expect(calls.where((v) => v == 'start'), hasLength(1));
    expect(calls, isNot(contains('requestPermissions')));
    expect(find.byType(Texture), findsOneWidget);
    expect(tester.getSize(find.byType(MobileScanner)), const Size(390, 844));
    await tester.binding.setSurfaceSize(const Size(844, 390));
    await tester.pump();
    expect(tester.getSize(find.byType(MobileScanner)), const Size(844, 390));
  });

  testWidgets('退后台停机，回来重查权限且仅重启一次', (tester) async {
    await show(tester);
    await change(tester, AppLifecycleState.inactive);
    await change(tester, AppLifecycleState.paused);
    await change(tester, AppLifecycleState.resumed);
    expect(calls.where((v) => v == 'stop'), hasLength(1));
    expect(calls.where((v) => v == 'start'), hasLength(2));
    expect(calls.where((v) => v == 'checkPermissionStatus'), hasLength(2));
  });

  testWidgets('从系统设置返回后才复查，改为允许时自动打开预览', (tester) async {
    status = PermissionStatus.permanentlyDenied;
    await show(tester);
    await tester.tap(find.text('去系统设置'));
    await tester.pump();
    expect(calls.last, 'openAppSettings');
    await change(tester, AppLifecycleState.inactive);
    status = PermissionStatus.granted;
    await change(tester, AppLifecycleState.resumed);
    expect(calls.where((v) => v == 'start'), hasLength(1));
    expect(find.byType(Texture), findsOneWidget);
  });

  testWidgets('权限弹窗退后台再返回不循环索取权限，手动配对仍然可选', (tester) async {
    status = PermissionStatus.denied;
    await show(tester);
    await change(tester, AppLifecycleState.inactive);
    await change(tester, AppLifecycleState.resumed);
    expect(calls.where((v) => v == 'requestPermissions'), hasLength(1));
    expect(calls, isNot(contains('start')));
    expect(find.text('不用扫码，手动填地址和配对码'), findsOneWidget);
  });

  testWidgets('启动途中关闭页面，等原生相机启动完毕再释放', (tester) async {
    pending = Completer<void>();
    await show(tester);
    expect(calls, contains('start'));
    await tester.pumpWidget(const SizedBox());
    pending!.complete();
    await tester.pump();
    await tester.pump();
    expect(calls, contains('stop'));
    expect(tester.takeException(), isNull);
  });

  testWidgets('旧扫码页仍在释放相机时，重新进入必须等原生停止完成', (tester) async {
    await show(tester);
    stopping = Completer<void>();
    await tester.pumpWidget(const SizedBox());
    await tester.pump();
    expect(calls, contains('stop'));
    await show(tester);
    final starts = calls.where((v) => v == 'start').length;
    stopping!.complete();
    await tester.pump();
    await tester.pump();
    expect(starts, 1);
    expect(calls.where((v) => v == 'start'), hasLength(2));
    expect(find.byType(Texture), findsOneWidget);
  });

  testWidgets('预览可用时原生手电筒异常也能继续扫码', (tester) async {
    await show(tester);
    torchFails = true;
    await tester.tap(find.byTooltip('切换手电筒'));
    await tester.pump();
    expect(calls, contains('toggleTorch'));
    expect(tester.takeException(), isNull);
    expect(find.byType(Texture), findsOneWidget);
  });

  testWidgets('原生相机未应答时可退出，不重复排队启动', (tester) async {
    pending = Completer<void>();
    await show(tester);
    await tester.pump(const Duration(seconds: 6));
    expect(find.text('不用扫码，手动填地址和配对码').hitTestable(), findsOneWidget);
    expect(find.text('重试'), findsNothing);
    pending!.complete();
    await tester.pump();
    await tester.pump();
    expect(find.byType(Texture), findsOneWidget);
  });

  testWidgets('原生初始化失败可重试，成功后移除错误提示', (tester) async {
    fail = true;
    await show(tester);
    expect(find.text('重试'), findsOneWidget);
    fail = false;
    await tester.tap(find.text('重试'));
    await tester.pump();
    await tester.pump();
    expect(find.byType(Texture), findsOneWidget);
    expect(find.text('重试'), findsNothing);
  });

  test('扫码协议拒绝非配对数据和不完整地址，不复用旧凭据', () {
    for (final text in [
      '{"url":"https://example.org"}',
      '{"v":2,"url":"http://192.168.1.5","code":"123456"}',
      '{"url":["http://192.168.1.5"],"code":"123456"}',
      '{"url":"file:///tmp","code":"123456"}',
      '{"url":"https://a:b@example.org","code":"123456"}',
      '{"url":"http://127.0.0.1","code":"123456"}',
      '{"url":"https://example.org?token=foo","code":"123456"}',
      '{"url":"http://192.168.1.5:99999","code":"123456"}',
      '{"url":"https://example.org","code":"123456","fingerprint":"bad"}',
      '{"url":"https://example.org","code":"123456","expiresAt":1}',
      '1234',
      '12345678',
      'https://example.org/?code=abc',
    ]) {
      expect(parsePairPayload(text).isEmpty, isTrue, reason: text);
    }
  });

  test('兼容旧版 JSON、链接、片段和单独六位配对码', () {
    for (final text in [
      '{"v":1,"url":"http://192.168.1.5:8787","code":"012345"}',
      'http://192.168.1.5:8787/pair?code=012345',
      'http://192.168.1.5:8787/#pair?code=012345',
    ]) {
      final result = parsePairPayload(text);
      expect(result.url, 'http://192.168.1.5:8787');
      expect(result.code, '012345');
    }
    expect(parsePairPayload('012345').url, isNull);
    expect(parsePairPayload('012345').code, '012345');
  });
}
