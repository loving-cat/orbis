import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/settings_devices.dart';
import 'package:pi_bot/widgets/settings_pairing_panel.dart';
import 'package:pi_bot/widgets/settings_style.dart';

void main() {
  const lan = 'http://192.168.1.42:8787';
  const base = 'http://127.0.0.1:8787';
  int expiry(int seconds) =>
      DateTime.now().millisecondsSinceEpoch + seconds * 1000;

  Future<void> show(
    WidgetTester tester,
    Map<String, dynamic> data, {
    double width = 760,
    String fallback = base,
    VoidCallback? onRefresh,
    bool refreshing = false,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: PB.theme(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: SizedBox(
              width: width,
              child: SettingsPairingPanel(
                pairing: data,
                base: fallback,
                onRefresh: onRefresh,
                refreshing: refreshing,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
  }

  testWidgets('主地址与网卡列表去重，两个按钮分别复制局域网地址和六位码', (tester) async {
    final copied = <String>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        copied.add((call.arguments as Map)['text'] as String);
      }
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    await show(tester, {
      'url': lan,
      'addresses': [
        {'url': lan, 'name': 'Wi-Fi'},
        {'url': '$lan/'},
      ],
      'code': '482913',
      'expiresAt': expiry(90),
    });
    expect(find.text(base), findsNothing);
    expect(find.text(lan), findsOneWidget);
    expect(find.text('其他网络地址'), findsNothing);
    expect(
      tester.getCenter(find.byTooltip('复制地址')).dy,
      closeTo(tester.getCenter(find.byTooltip('复制配对码')).dy, 1),
      reason: '桌面并排时两个操作沿同一基线对齐',
    );
    await tester.tap(find.byTooltip('复制地址'));
    await tester.pump();
    await tester.tap(find.byTooltip('复制配对码'));
    await tester.pump();
    expect(copied, [lan, '482913']);
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
  });

  testWidgets('过滤无效字段，优先使用有效网卡，窄屏能展示长地址和网卡名', (tester) async {
    const other = 'https://a-very-long-local-network-address.example.com:8443';
    await show(tester, {
      'url': 'https://username@example.com',
      'addresses': [
        null,
        {'url': 'https://example.com?token=hidden'},
        {'url': 'http://:1234'},
        {'url': 'http://bad host:8787'},
        {'url': 'http://bad.example.com:99999'},
        {'url': lan, 'name': false},
        {'url': other, 'name': 'Ethernet adapter with a long name 1234567890'},
      ],
      'code': 'broken',
      'expiresAt': expiry(60),
    }, width: 310);
    expect(tester.takeException(), isNull);
    expect(find.textContaining('username'), findsNothing);
    expect(find.textContaining('hidden'), findsNothing);
    expect(find.textContaining('broken'), findsNothing);
    expect(find.textContaining('false'), findsNothing);
    expect(find.text('其他网络地址'), findsOneWidget);
    expect(find.text(lan), findsOneWidget);
    expect(find.text(other), findsOneWidget);
    expect(find.byTooltip('复制地址'), findsNWidgets(2));
    expect(find.byTooltip('复制配对码'), findsNothing);
  });

  testWidgets('网卡数据损坏时可用有效备用地址，无到期时间不显示配对码', (tester) async {
    await show(tester, {
      'url': 3,
      'addresses': {},
      'code': '162534',
    }, fallback: lan);
    expect(tester.takeException(), isNull);
    expect(find.text(lan), findsOneWidget);
    expect(find.text('162534'), findsNothing);
    expect(find.byTooltip('复制配对码'), findsNothing);
  });

  testWidgets('到期立即收起旧码，手动刷新后的新码独立倒计时', (tester) async {
    await show(tester, {'url': lan, 'code': '123456', 'expiresAt': expiry(2)});
    expect(find.text('123456'), findsOneWidget);
    await tester.pump(const Duration(seconds: 3));
    expect(find.text('123456'), findsNothing);
    expect(find.byTooltip('复制配对码'), findsNothing);
    expect(find.textContaining('配对码已过期'), findsOneWidget);
    await show(tester, {'url': lan, 'code': '987654', 'expiresAt': expiry(90)});
    expect(find.text('987654'), findsOneWidget);
    expect(find.byTooltip('复制配对码'), findsOneWidget);
  });

  final qr = find.byKey(const ValueKey('pairing-qr'));

  Map<String, dynamic> matrix(int n) => {
    'size': n,
    // 左上角的第二格和右下角涂黑，可区分矩阵转置和边界裁剪。
    'bits': '01${'0' * (n * n - 3)}1',
  };

  testWidgets('二维码下只展示一处倒计时，刷新时不能重复操作', (tester) async {
    var calls = 0;
    final data = {
      'url': lan,
      'code': '012345',
      'expiresAt': expiry(90),
      'qr': matrix(53),
    };
    final timer = find.textContaining('秒后过期');
    final refresh = find.byTooltip('刷新配对信息');
    await show(tester, data, onRefresh: () => calls++);
    expect(timer, findsOneWidget);
    expect(
      tester.getTopLeft(timer).dy,
      greaterThan(tester.getBottomLeft(qr).dy),
    );
    expect(
      tester.getCenter(refresh).dy,
      closeTo(tester.getCenter(timer).dy, 1),
    );
    await tester.tap(refresh);
    expect(calls, 1);
    await show(tester, data, refreshing: true, onRefresh: () => calls++);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    await tester.tap(refresh);
    expect(calls, 1);
    expect(qr, findsOneWidget);
    expect(find.text('012345'), findsOneWidget);
  });

  testWidgets('二维码与纯手动模式到期时主地址和备用地址均留在原位', (tester) async {
    for (final width in [755.0, 490.0, 320.0]) {
      for (final hasQr in [true, false]) {
        await show(
          tester,
          {
            'url': lan,
            'code': '102030',
            'expiresAt': expiry(2),
            'addresses': [
              {'url': 'http://10.0.0.8:8787', 'name': 'Ethernet'},
            ],
            if (hasQr) 'qr': matrix(53),
          },
          width: width,
          onRefresh: () {},
        );
        final main = tester.getRect(find.text(lan));
        final other = tester.getRect(find.text('其他网络地址'));
        expect(find.text('102030'), findsOneWidget);
        await tester.pump(const Duration(seconds: 3));
        expect(find.text('102030'), findsNothing);
        expect(
          tester.getRect(find.text(lan)),
          main,
          reason: 'width=$width, qr=$hasQr',
        );
        expect(tester.getRect(find.text('其他网络地址')), other);
        expect(find.byTooltip('复制配对码'), findsNothing);
        await tester.pumpWidget(const SizedBox.shrink());
      }
    }
  });

  testWidgets('窄屏过期后保留二维码原位，刷新成功展示新码和倒计时', (tester) async {
    var calls = 0;
    final stale = {
      'url': lan,
      'code': '012345',
      'expiresAt': expiry(2),
      'qr': matrix(53),
    };
    final slot = find.byKey(const ValueKey('pairing-qr-slot'));
    await show(tester, stale, width: 300, onRefresh: () => calls++);
    final bounds = tester.getRect(slot);
    final address = tester.getTopLeft(find.text(lan));
    await tester.pump(const Duration(seconds: 3));
    expect(qr, findsNothing);
    expect(find.text('012345'), findsNothing);
    expect(find.textContaining('秒后过期'), findsNothing);
    expect(find.byTooltip('复制配对码'), findsNothing);
    expect(tester.getRect(slot), bounds);
    expect(tester.getTopLeft(find.text(lan)), address);
    final retry = find.text('重新获取二维码');
    expect(bounds.contains(tester.getCenter(retry)), isTrue);
    await tester.tap(retry);
    expect(calls, 1);
    await show(
      tester,
      stale,
      width: 300,
      refreshing: true,
      onRefresh: () => calls++,
    );
    expect(qr, findsNothing);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    await tester.tapAt(bounds.center);
    expect(calls, 1);
    await show(
      tester,
      {...stale, 'code': '987654', 'expiresAt': expiry(90)},
      width: 300,
      onRefresh: () => calls++,
    );
    expect(qr, findsOneWidget);
    expect(find.text('987654'), findsOneWidget);
    expect(find.textContaining('秒后过期'), findsOneWidget);
    expect(retry, findsNothing);
  });

  testWidgets('旧服务端没有矩阵时手动配对可直接刷新，异常码可重试', (tester) async {
    var calls = 0;
    final data = {'url': lan, 'code': '012345', 'expiresAt': expiry(2)};
    await show(tester, data, width: 295, onRefresh: () => calls++);
    expect(qr, findsNothing);
    expect(find.textContaining('秒后过期'), findsOneWidget);
    await tester.tap(find.byTooltip('刷新配对信息'));
    expect(calls, 1);
    await tester.pump(const Duration(seconds: 3));
    expect(find.text('012345'), findsNothing);
    await tester.tap(find.text('重新获取配对码'));
    expect(calls, 2);
    await show(tester, {'url': lan}, width: 295, onRefresh: () => calls++);
    expect(find.text(lan), findsOneWidget);
    expect(find.text('重新获取二维码'), findsNothing);
    await tester.tap(find.text('重新获取配对码'));
    expect(calls, 3);
    expect(tester.takeException(), isNull);
  });

  testWidgets('连接指引与二维码左侧对齐，备用地址使用次级标题', (tester) async {
    await show(tester, {
      'url': lan,
      'code': '123456',
      'expiresAt': expiry(90),
      'qr': matrix(53),
      'addresses': [
        {'name': 'Ethernet', 'url': 'https://10.0.0.25:8787'},
      ],
    });
    expect(find.textContaining('Wi-Fi'), findsOneWidget);
    final title = find.text('连接手机');
    final others = find.text('其他网络地址');
    expect(
      tester.getTopLeft(title).dx,
      closeTo(tester.getTopLeft(others).dx, 1),
    );
    expect(tester.getBottomLeft(qr).dy, lessThan(tester.getTopLeft(others).dy));
  });

  testWidgets('设备管理展示摘要，桌面行内对齐，窄窗长名称和移除操作保持可读', (tester) async {
    final state = AppState()
      ..devices = [
        {
          'id': 'a',
          'name': 'Phone',
          'lastSeenAt': DateTime.now().millisecondsSinceEpoch,
        },
        {
          'id': 'b',
          'name': 'A long device name with spaces and a suffix for testing',
          'lastSeenAt': 0,
        },
      ];
    addTearDown(state.dispose);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          theme: PB.theme(),
          home: const Scaffold(
            body: SingleChildScrollView(
              child: SettingsStyle(primary: true, child: SettingsDevices()),
            ),
          ),
        ),
      ),
    );
    expect(find.text('设备管理'), findsOneWidget);
    expect(find.textContaining('查看已配对'), findsOneWidget);
    expect(
      tester.getCenter(find.textContaining('最后活跃')).dy,
      closeTo(tester.getCenter(find.text('Phone')).dy, 1),
    );
    await tester.binding.setSurfaceSize(const Size(320, 620));
    await tester.pumpAndSettle();
    expect(find.text('移除').hitTestable(), findsNWidgets(2));
    expect(find.textContaining('suffix for testing'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('最小桌面窗口里二维码和手填信息在首屏并列', (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(760, 520);
    addTearDown(tester.view.reset);
    await show(tester, {
      'url': lan,
      'code': '012345',
      'expiresAt': expiry(90),
      'qr': matrix(53),
    }, width: 524);
    expect(
      tester.getTopRight(qr).dx,
      lessThan(tester.getTopLeft(find.text(lan)).dx),
    );
    expect(find.byTooltip('复制配对码').hitTestable(), findsOneWidget);
    expect(tester.getSize(qr).width, greaterThanOrEqualTo(183));
  });

  testWidgets('桌面二维码排在手填信息左侧，按设备像素绘制并保留四格静区', (tester) async {
    tester.view.devicePixelRatio = 1.25;
    tester.view.physicalSize = const Size(1000, 760);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    const n = 53;
    await show(tester, {
      'url': lan,
      'code': '012345',
      'expiresAt': expiry(90),
      'qr': matrix(n),
    });
    expect(qr, findsOneWidget);
    expect(
      tester.getTopRight(qr).dx,
      lessThan(tester.getTopLeft(find.text(lan)).dx),
    );
    expect(
      tester.getCenter(find.text(lan)).dy,
      lessThan(tester.getCenter(find.text('012345')).dy),
    );
    final boundary = tester.renderObject<RenderRepaintBoundary>(qr);
    await tester.runAsync(() async {
      final image = await boundary.toImage(
        pixelRatio: tester.view.devicePixelRatio,
      );
      try {
        final bytes = (await image.toByteData(
          format: ui.ImageByteFormat.rawRgba,
        ))!;
        expect(image.height, image.width);
        expect(image.width % (n + 8), 0);
        final pitch = image.width ~/ (n + 8);
        expect(pitch, greaterThanOrEqualTo(3));
        for (var y = 0; y < image.height; y++) {
          for (var x = 0; x < image.width; x++) {
            final cell = (x ~/ pitch - 4, y ~/ pitch - 4);
            final dark = cell == (1, 0) || cell == (n - 1, n - 1);
            final rgba = bytes.getUint32((y * image.width + x) * 4);
            if (rgba != (dark ? 0x000000ff : 0xffffffff)) {
              fail('二维码像素 ($x, $y) 与矩阵或四格静区不符');
            }
          }
        }
      } finally {
        image.dispose();
      }
    });
  });

  testWidgets('窄屏把二维码放在地址上方，时限一到同时移除二维码和数字码', (tester) async {
    await show(tester, {
      'url': lan,
      'code': '012345',
      'expiresAt': expiry(2),
      'qr': matrix(57),
    }, width: 300);
    expect(qr, findsOneWidget);
    expect(
      tester.getBottomLeft(qr).dy,
      lessThan(tester.getTopLeft(find.text(lan)).dy),
    );
    expect(tester.getSize(qr).width, greaterThanOrEqualTo(195));
    expect(tester.takeException(), isNull);
    await tester.pump(const Duration(seconds: 3));
    expect(qr, findsNothing);
    expect(find.text('012345'), findsNothing);
    expect(find.text(lan), findsOneWidget);
    expect(find.textContaining('配对码已过期'), findsOneWidget);
  });

  testWidgets('旧服务端、异常矩阵和空间不足时保留手动连接', (tester) async {
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetDevicePixelRatio);
    final data = {'url': lan, 'code': '123456', 'expiresAt': expiry(90)};
    await show(tester, {...data, 'qr': matrix(21)});
    expect(qr, findsOneWidget);
    for (final raw in [
      null,
      'bad',
      {},
      {'size': '21', 'bits': '0' * 441},
      matrix(17),
      matrix(22),
      matrix(181),
      {'size': 21, 'bits': '0' * 440},
      {'size': 21, 'bits': '${'0' * 440}x'},
      {'size': 21, 'bits': List.filled(441, 1)},
      matrix(177),
    ]) {
      await show(tester, {...data, 'qr': raw}, width: 300);
      expect(tester.takeException(), isNull);
      expect(qr, findsNothing);
      expect(find.text(lan), findsOneWidget);
      expect(find.text('123456'), findsOneWidget);
      expect(find.byTooltip('复制配对码'), findsOneWidget);
    }
  });

  testWidgets('地址、授权码或时效无效时即使有矩阵也不显示二维码', (tester) async {
    final data = {
      'url': lan,
      'code': '123456',
      'expiresAt': expiry(90),
      'qr': matrix(41),
    };
    await show(tester, data);
    expect(qr, findsOneWidget);
    for (final patch in [
      {'url': base},
      {'url': 'bad'},
      {'code': null},
      {'code': '01234X'},
      {'expiresAt': expiry(-1)},
      {'expiresAt': null},
    ]) {
      await show(tester, {...data, ...patch});
      expect(qr, findsNothing);
    }
  });
}
