import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/desktop_approval_section.dart';
import 'package:pi_bot/widgets/settings_style.dart';

class _Settings extends AppState {
  final writes = <Map<String, dynamic>>[];
  @override
  Future<void> loadDesktopSettings() async {}
  @override
  Future<String?> setDesktopSettings(Map<String, dynamic> patch) async {
    writes.add(patch);
    return null;
  }
}

void main() {
  Future<_Settings> show(WidgetTester tester, int ms) async {
    await tester.binding.setSurfaceSize(const Size(1040, 850));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final state = _Settings()..desktopSettings = {'awayAfterMs': ms};
    addTearDown(state.dispose);
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          theme: PB.theme(),
          home: const Scaffold(body: DesktopApprovalSection()),
        ),
      ),
    );
    return state;
  }

  SettingsToggleRow row(WidgetTester tester) =>
      tester.widgetList<SettingsToggleRow>(find.byType(SettingsToggleRow)).last;
  testWidgets('离开等待默认值与服务端一小时上限一致', (tester) async {
    final state = await show(tester, 0);
    expect(row(tester).value, isFalse);
    row(tester).onChanged!(true);
    expect(state.writes.single, {'awayAfterMs': 3600000});
    expect(row(tester).subtitle, contains('60'));
    await tester.pumpAndSettle();
  });
  testWidgets('不足一分钟的有效空闲时间也能关闭', (tester) async {
    final state = await show(tester, 5000);
    expect(row(tester).value, isTrue);
    expect(row(tester).subtitle, isNot(contains('90')));
    row(tester).onChanged!(false);
    expect(state.writes.single, {'awayAfterMs': 0});
    await tester.pumpAndSettle();
  });
}
