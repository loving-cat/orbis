import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/settings_pairing_panel.dart';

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
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: PB.theme(),
        home: Scaffold(
          body: SingleChildScrollView(
            child: SizedBox(
              width: width,
              child: SettingsPairingPanel(pairing: data, base: fallback),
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
}
