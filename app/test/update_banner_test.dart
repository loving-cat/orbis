import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/update_info.dart';
import 'package:pi_bot/update_installer.dart';
import 'package:pi_bot/update_poller.dart';
import 'package:pi_bot/widgets/update_banner.dart';
import 'package:pi_bot/widgets/update_prompt.dart';

const _available = UpdateInfo(
  ok: true,
  update: true,
  current: '2.1.4',
  latest: 'v2.1.5',
  notes: '更新内容',
  pageUrl: 'https://example.com/releases',
  assetUrl: 'https://example.com/orbis-setup.exe',
  assetName: 'orbis-setup.exe',
  assetSize: 2048,
);

Widget _wrap(AppState state, Widget child) => AppScope(
      state: state,
      child: MaterialApp(home: Scaffold(body: child)),
    );

void main() {
  group('UpdateBanner', () {
    testWidgets('无更新 / 检查失败 / 已有最新时隐藏', (tester) async {
      final state = AppState();
      addTearDown(state.dispose);

      await tester.pumpWidget(_wrap(state, const UpdateBanner()));
      expect(find.byKey(const ValueKey('rooms-update-banner')), findsNothing);

      state.updateInfo = const UpdateInfo(ok: true, update: false, current: '2.1.4', latest: 'v2.1.4');
      await tester.pumpWidget(_wrap(state, const UpdateBanner()));
      expect(find.byKey(const ValueKey('rooms-update-banner')), findsNothing);

      state.updateInfo = const UpdateInfo(ok: false, update: true, current: '2.1.4', latest: 'v2.1.5');
      await tester.pumpWidget(_wrap(state, const UpdateBanner()));
      expect(find.byKey(const ValueKey('rooms-update-banner')), findsNothing);
    });

    testWidgets('即使点过「以后再说」仍显示更新条，点击打开更新弹窗', (tester) async {
      final state = AppState()
        ..updateInfo = _available
        ..skippedUpdateVersion = 'v2.1.5';
      addTearDown(state.dispose);

      await tester.pumpWidget(_wrap(state, const UpdateBanner()));
      final banner = find.byKey(const ValueKey('rooms-update-banner'));
      expect(banner, findsOneWidget);
      expect(find.text('发现新版本 v2.1.5'), findsOneWidget);
      expect(find.text('立即更新'), findsOneWidget);

      await tester.tap(banner);
      await tester.pumpAndSettle();
      expect(find.text('更新内容'), findsOneWidget);
      expect(find.widgetWithText(FilledButton, '下载'), findsOneWidget);

      await tester.tap(find.text('以后再说'));
      await tester.pumpAndSettle();
    });
  });

  group('UpdatePoller', () {
    test('首查按 skipped 决定是否弹窗，定期复查只静默 check，dispose 停止', () async {
      var checks = 0;
      var prompts = 0;
      final poller = UpdatePoller(
        initialDelay: const Duration(milliseconds: 20),
        interval: const Duration(milliseconds: 50),
        dismissedVersion: () => '',
        check: () async {
          checks += 1;
          return _available;
        },
        onPrompt: (_) async {
          prompts += 1;
        },
      );
      poller.start();
      poller.start(); // 幂等
      await Future<void>.delayed(const Duration(milliseconds: 140));
      poller.dispose();
      final afterDispose = checks;
      await Future<void>.delayed(const Duration(milliseconds: 120));

      expect(checks, greaterThanOrEqualTo(2));
      expect(prompts, 1, reason: '定期复查只更新状态，不再重复弹窗');
      expect(checks, afterDispose, reason: 'dispose 后不应再触发复查');
    });

    test('首查遇到已忽略版本时不弹窗', () async {
      var prompts = 0;
      final poller = UpdatePoller(
        initialDelay: const Duration(milliseconds: 10),
        interval: const Duration(hours: 6),
        dismissedVersion: () => 'v2.1.5',
        check: () async => _available,
        onPrompt: (_) async {
          prompts += 1;
        },
      );
      poller.start();
      await Future<void>.delayed(const Duration(milliseconds: 40));
      poller.dispose();
      expect(prompts, 0);
    });
  });

  group('downloadUpdateToTempFile', () {
    HttpOverrides? prevOverrides;
    setUp(() {
      prevOverrides = HttpOverrides.current;
      HttpOverrides.global = null;
    });
    tearDown(() => HttpOverrides.global = prevOverrides);

    test('流式落盘并上报进度', () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(server.close);
      final payload = List<int>.generate(4096, (i) => i % 256);
      server.listen((req) async {
        req.response.contentLength = payload.length;
        req.response.add(payload.sublist(0, 1024));
        await req.response.flush();
        req.response.add(payload.sublist(1024));
        await req.response.close();
      });

      final seen = <double>[];
      final file = await downloadUpdateToTempFile(
        'http://127.0.0.1:${server.port}/installer.exe',
        seen.add,
      );
      try {
        expect(await file.exists(), isTrue);
        expect(await file.readAsBytes(), payload);
        expect(seen, isNotEmpty);
        expect(seen.last, 1.0);
      } finally {
        if (await file.exists()) await file.delete();
      }
    });

    test('非 200 抛 UpdateHttpStatus 且不留临时文件', () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(server.close);
      server.listen((req) async {
        req.response.statusCode = 404;
        await req.response.close();
      });

      final before = Directory.systemTemp
          .listSync()
          .where((e) => e.path.contains('orbis-update-'))
          .map((e) => e.path)
          .toSet();
      await expectLater(
        () => downloadUpdateToTempFile(
          'http://127.0.0.1:${server.port}/missing.exe',
          (_) {},
        ),
        throwsA(isA<UpdateHttpStatus>()),
      );
      final after = Directory.systemTemp
          .listSync()
          .where((e) => e.path.contains('orbis-update-'))
          .map((e) => e.path)
          .toSet();
      expect(after.difference(before), isEmpty);
    });

    test('取消信号中断下载并清理临时文件', () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(server.close);
      final started = Completer<void>();
      server.listen((req) async {
        req.response.contentLength = 10000;
        req.response.add(List<int>.filled(512, 7));
        await req.response.flush();
        if (!started.isCompleted) started.complete();
        await Future<void>.delayed(const Duration(seconds: 5));
        try {
          await req.response.close();
        } catch (_) {}
      });

      final before = Directory.systemTemp
          .listSync()
          .where((e) => e.path.contains('orbis-update-'))
          .map((e) => e.path)
          .toSet();
      final cancel = Completer<void>();
      final task = downloadUpdateToTempFile(
        'http://127.0.0.1:${server.port}/slow.exe',
        (_) {},
        cancelSignal: cancel.future,
      );
      await started.future;
      cancel.complete();
      await expectLater(task, throwsA(isA<UpdateDownloadCancelled>()));
      final after = Directory.systemTemp
          .listSync()
          .where((e) => e.path.contains('orbis-update-'))
          .map((e) => e.path)
          .toSet();
      expect(after.difference(before), isEmpty);
    });
  });

  group('launchWindowsInstallerAndQuit & 完成弹窗', () {
    test('启动成功后才调用 quit；启动失败绝不 quit', () async {
      final calls = <String>[];
      final ok = await launchWindowsInstallerAndQuit(
        r'C:\tmp\orbis-setup.exe',
        starter: (_) async => calls.add('start'),
        quit: () async => calls.add('quit'),
      );
      expect(ok, isNull);
      expect(calls, ['start', 'quit']);

      calls.clear();
      final err = await launchWindowsInstallerAndQuit(
        r'C:\tmp\orbis-setup.exe',
        starter: (_) async => throw StateError('blocked'),
        quit: () async => calls.add('quit'),
      );
      expect(err, contains('blocked'));
      expect(calls, isEmpty);
    });

    testWidgets('showDownloadDoneDialog(showInstallNow: true) 显示并触发一键安装', (tester) async {
      String? installedPath;
      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (context) => Scaffold(
              body: ElevatedButton(
                onPressed: () => showDownloadDoneDialog(
                  context,
                  path: r'C:\tmp\orbis-setup.exe',
                  info: _available,
                  showInstallNow: true,
                  onInstallNow: (path) async {
                    installedPath = path;
                    return null;
                  },
                ),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );

      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(find.widgetWithText(FilledButton, '立即安装并关闭'), findsOneWidget);
      expect(find.widgetWithText(TextButton, '打开所在目录'), findsOneWidget);

      await tester.tap(find.widgetWithText(FilledButton, '立即安装并关闭'));
      await tester.pumpAndSettle();
      expect(installedPath, r'C:\tmp\orbis-setup.exe');
    });
  });
}
