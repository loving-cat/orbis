import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/settings_screen.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/log_section.dart';
import 'package:pi_bot/widgets/user_name_section.dart';
import 'package:shared_preferences/shared_preferences.dart';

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
    Map<String, dynamic>? pairing,
  }) async {
    SharedPreferences.setMockInitialValues({});
    final state = _State()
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

  testWidgets('桌面纵向导航，日志与称呼并排，刷新仍调用原入口', (tester) async {
    final state = await show(tester, 1280);
    final first = tester.getCenter(find.text('连接').first);
    final last = tester.getCenter(find.text('高级'));
    expect(last.dy, greaterThan(first.dy + 150));
    await tester.tap(find.text('服务端').first);
    await tester.pumpAndSettle();
    final logs = tester.getRect(find.byType(LogSection));
    final name = tester.getRect(find.byType(UserNameSection));
    expect(logs.right, lessThan(name.left));
    expect(logs.top, closeTo(name.top, 1));
    expect(logs.bottom, closeTo(name.bottom, 1));
    await tester.drag(find.byType(ListView).first, const Offset(0, -540));
    await tester.pumpAndSettle();
    expect(find.byTooltip('刷新').hitTestable(), findsOneWidget);
    await tester.tap(find.byTooltip('刷新').first);
    await tester.pump();
    expect(state.refreshes, 1);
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
    await tester.tap(save);
    await tester.pump();
    expect(state.userName, 'Nova');
  });

  testWidgets('长英文按钮在小窗可见，实际端口与偏好端口均保留', (tester) async {
    final state = await show(tester, 340, language: AppLanguage.en);
    state.activePort = 9123;
    await tester.tap(find.text('Server').first);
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
