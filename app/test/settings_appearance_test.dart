import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/main.dart' show OrbisThemedApplication;
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/settings_appearance.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  for (final platform in [
    TargetPlatform.android,
    TargetPlatform.iOS,
    TargetPlatform.windows,
  ]) {
    testWidgets('偏好设置切换应用主题时仅桌面端同步原生窗口底色', (tester) async {
      SharedPreferences.setMockInitialValues({});
      final state = AppState();
      final locale = LocaleController();
      final nav = GlobalKey<NavigatorState>();
      final initialMode = pbColorMode.value;
      pbColorMode.value = PBColorMode.dark;
      addTearDown(state.dispose);
      addTearDown(locale.dispose);

      const channel = MethodChannel('window_manager');
      final messenger = tester.binding.defaultBinaryMessenger;
      var changes = 0;
      messenger.setMockMethodCallHandler(channel, (call) async {
        if (call.method == 'setBackgroundColor') changes++;
        return false;
      });
      addTearDown(() => messenger.setMockMethodCallHandler(channel, null));

      try {
        await tester.pumpWidget(
          AppScope(
            state: state,
            child: L10n(
              controller: locale,
              child: OrbisThemedApplication(navigatorKey: nav),
            ),
          ),
        );
        await tester.pump();
        nav.currentState!.pushReplacement(
          MaterialPageRoute<void>(
            builder: (_) => const Scaffold(body: SettingsAppearance()),
          ),
        );
        await tester.pumpAndSettle();

        Brightness brightness() =>
            Theme.of(tester.element(find.byType(SettingsAppearance)))
                .brightness;
        expect(brightness(), Brightness.dark);
        await tester.tap(find.byKey(const ValueKey('settings.mode.light')));
        await tester.pumpAndSettle();
        expect(brightness(), Brightness.light);
        expect(changes, platform == TargetPlatform.windows ? 1 : 0);

        await tester.tap(find.byKey(const ValueKey('settings.mode.dark')));
        await tester.pumpAndSettle();
        expect(brightness(), Brightness.dark);
        expect(changes, platform == TargetPlatform.windows ? 2 : 0);
      } finally {
        await tester.pumpWidget(const SizedBox.shrink());
        pbColorMode.value = initialMode;
      }
    }, variant: TargetPlatformVariant.only(platform));
  }
}
