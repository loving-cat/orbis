import 'dart:async';

import 'package:flutter/material.dart';
import 'package:pi_bot/api.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/settings_screen.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/log_section.dart';
import 'package:pi_bot/widgets/user_name_section.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _PairApi extends Api {
  _PairApi() : super('https://example.invalid', null);
  bool fail = false;
  int loads = 0;
  Completer<void>? pending;
  @override
  Future<Map<String, dynamic>> get(
    String path, {
    Map<String, String>? query,
  }) async {
    if (path == '/api/devices') return {'devices': []};
    if (path != '/api/pairing') throw StateError(path);
    loads++;
    await pending?.future;
    if (fail) throw ApiException('offline');
    return {
      'url': 'http://192.168.1.20:8787',
      'code': '654321',
      'expiresAt': DateTime.now().millisecondsSinceEpoch + 60000,
      'qr': {'size': 53, 'bits': '01${'0' * (53 * 53 - 3)}1'},
    };
  }
}

class _State extends AppState {
  int refreshes = 0;

  @override
  Future<void> refresh() async => refreshes++;

  @override
  Future<bool> saveUserName(String name) async {
    userName = name;
    notifyListeners();
    return true;
  }
}

void main() {
  Future<_State> show(
    WidgetTester tester,
    double width, {
    AppLanguage language = AppLanguage.zh,
    _PairApi? client,
    Map<String, dynamic>? pairing,
  }) async {
    SharedPreferences.setMockInitialValues({});
    final state = _State()
      ..api = client
      ..userName = 'Alex'
      ..serverUrl = 'http://127.0.0.1:8787'
      ..pairing = pairing;
    final locale = LocaleController(initial: language);
    addTearDown(locale.dispose);
    addTearDown(state.dispose);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.binding.setSurfaceSize(Size(width, 900));
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: L10n(
          controller: locale,
          child: MaterialApp(theme: PB.theme(), home: const SettingsScreen()),
        ),
      ),
    );
    await tester.pump();
    return state;
  }

  testWidgets('过期配对码能原地重试，成功前不显示旧码，等待中只调用一次', (tester) async {
    final api = _PairApi()..fail = true;
    final state = await show(
      tester,
      1280,
      client:api,
      pairing: {
        'url': 'http://192.168.1.20:8787',
        'code': '012345',
        'expiresAt': DateTime.now().millisecondsSinceEpoch - 1000,
        'qr': {'size': 53, 'bits': '01${'0' * (53 * 53 - 3)}1'},
      },
    );
    await tester.pumpAndSettle();
    expect(api.loads,1);
    state.api = api; // 相同连接重复绑定，不清空旧码，也不额外发起刷新。
    await tester.pumpAndSettle();
    expect(api.loads,1);
    expect(state.pairing?['code'],'012345');
    final retry = find.text('重新获取二维码');
    final qr = find.byKey(const ValueKey('pairing-qr'));
    expect(qr, findsNothing);
    expect(find.text('012345'), findsNothing);
    await tester.tap(retry);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(api.loads, 2);
    expect(find.textContaining('配对信息刷新失败'), findsOneWidget);
    expect(retry, findsOneWidget);
    api.fail = false;
    api.pending = Completer<void>();
    final point = tester.getCenter(retry);
    await tester.tap(retry);
    await tester.pump();
    await tester.tapAt(point);
    await tester.pump();
    expect(api.loads, 3);
    expect(qr, findsNothing);
    api.pending!.complete();
    await tester.pumpAndSettle();
    expect(qr, findsOneWidget);
    expect(find.text('654321'), findsOneWidget);
    expect(find.byTooltip('刷新配对信息'), findsOneWidget);
    expect(retry, findsNothing);
    await tester.pump(const Duration(seconds: 4));
    await tester.pumpAndSettle();
  });

  testWidgets('桌面概览与日志、称呼对齐，刷新位于概览标题行', (tester) async {
    final state = await show(tester, 1280);
    final first = tester.getCenter(
      find.byKey(const ValueKey('settings.page.connect')),
    );
    final last = tester.getCenter(
      find.byKey(const ValueKey('settings.page.audit')),
    );
    expect(last.dy, greaterThan(first.dy + 150));
    await tester.tap(find.byKey(const ValueKey('settings.page.overview')));
    await tester.pumpAndSettle();
    final logs = tester.getRect(find.byType(LogSection));
    final name = tester.getRect(find.byType(UserNameSection));
    expect(logs.bottom, lessThan(name.top));
    expect(logs.left, closeTo(name.left, 1));
    expect(logs.right, closeTo(name.right, 1));
    expect(tester.getRect(find.text('本机服务端')).top, lessThan(110));
    expect(
      tester.getCenter(find.byTooltip('刷新')).dy,
      closeTo(tester.getCenter(find.text('本机服务端')).dy, 2),
    );
    expect(find.byTooltip('刷新').hitTestable(), findsOneWidget);
    await tester.tap(find.byTooltip('刷新').first);
    await tester.pump();
    expect(state.refreshes, 1);
  });

  testWidgets('偏好设置可直达外观，和主窗口共用明暗偏好并保留语言入口', (tester) async {
    final mode = pbColorMode.value;
    addTearDown(() => pbColorMode.value = mode);
    pbColorMode.value = PBColorMode.dark;
    await show(tester, 1280);
    await tester.tap(find.byKey(const ValueKey('settings.page.advanced')));
    await tester.pumpAndSettle();
    final light = find.byKey(const ValueKey('settings.mode.light'));
    expect(light, findsOneWidget);
    await tester.tap(light);
    await tester.pumpAndSettle();
    final prefs = await SharedPreferences.getInstance();
    expect(isLightMode, isTrue);
    expect(prefs.getString('ui_color_mode'), 'light');
    await tester.tap(find.byKey(const ValueKey('settings.mode.dark')));
    await tester.pumpAndSettle();
    expect(isLightMode, isFalse);
    expect(prefs.getString('ui_color_mode'), 'dark');
    await tester.tap(find.byKey(const ValueKey('language-en')));
    await tester.pumpAndSettle();
    expect(find.text('Light'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('缩窄窗口改为横向导航，保留正在修改的用户称呼', (tester) async {
    final state = await show(tester, 1240);
    await tester.tap(find.text('服务端').first);
    await tester.pumpAndSettle();
    final name = find.descendant(
      of: find.byType(UserNameSection),
      matching: find.byType(TextField),
    );
    await tester.enterText(name, 'Nova');
    await tester.pump();
    await tester.binding.setSurfaceSize(const Size(360, 900));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(
      tester.getCenter(find.text('连接').first).dy,
      tester.getCenter(find.text('高级')).dy,
    );
    expect(find.text('Nova'), findsOneWidget);
    final editor = find.descendant(
      of: name,
      matching: find.byType(EditableText),
    );
    expect(tester.widget<EditableText>(editor).focusNode.hasFocus, isTrue);
    expect(
      tester.getRect(find.byType(LogSection)).bottom,
      lessThan(tester.getRect(find.byType(UserNameSection)).top),
    );
    final save = find.descendant(
      of: find.byType(UserNameSection),
      matching: find.text('保存'),
    );
    await tester.ensureVisible(save);
    // 数据目录较长会让标题换行，等待滚动后的布局完成再核对点击位置。
    await tester.pumpAndSettle();
    expect(save.hitTestable(), findsOneWidget);
    await tester.tap(save);
    await tester.pump();
    expect(state.userName, 'Nova');
  });

  testWidgets('长英文按钮在小窗可见，实际端口与偏好端口均保留', (tester) async {
    final state = await show(tester, 340, language: AppLanguage.en);
    state.activePort = 9123;
    await tester.tap(find.byKey(const ValueKey('settings.tab.server')));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(find.text('8787'), findsOneWidget);
    expect(find.text('9123'), findsOneWidget);
    expect(find.text('Edit launch settings'), findsOneWidget);
    expect(find.byType(LogSection), findsOneWidget);
  });

  testWidgets('连接优先展示手机可达的地址，不把缺失的码或损坏条目渲染出来', (tester) async {
    await show(
      tester,
      375,
      pairing: {
        'url': 'http://192.168.1.20:8787',
        'addresses': [
          null,
          4,
          {'url': 'bad://broken', 'name': 5},
          {'url': 'http://10.0.0.3:8787', 'name': 'Wi-Fi'},
        ],
      },
    );
    expect(tester.takeException(), isNull);
    expect(find.text('http://192.168.1.20:8787'), findsOneWidget);
    expect(find.text('http://10.0.0.3:8787'), findsOneWidget);
    expect(find.text('bad://broken'), findsNothing);
    expect(find.text('null'), findsNothing);
    expect(find.byTooltip('复制配对码'), findsNothing);
  });
}
