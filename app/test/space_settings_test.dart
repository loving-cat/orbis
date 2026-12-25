// 新空间里的设置页：全机只有一份的东西（网站登录、鼠标键盘）不出现，其余照常（SPEC-2.2-SPACES 第 5 节）。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/settings_screen.dart';
import 'package:pi_bot/widgets/privacy_demo.dart';
import 'package:pi_bot/widgets/private_login.dart';
import 'package:pi_bot/widgets/settings_navigation.dart';
import 'package:pi_bot/widgets/settings_style.dart';
import 'package:pi_bot/widgets/toast.dart';

import 'support/space_host.dart';

void main() {
  for (final space in [null, ops]) {
    testWidgets(space == null ? '个人空间照旧' : '新空间里没有网站登录和鼠标键盘，本机批准和网站集成还在', (tester) async {
      final server = SpaceHost(), here = space == null ? '' : '/s/$space', mine = space == null;
      server.on['$here/api/desktop-settings'] = () => {
        'settings': {
          'trustPhantomInput': false, 'allowLocalApproval': true, 'awayAfterMs': 0,
          'privacyMasking': true, 'privacyPersonal': true, 'privateLoginAvailable': true,
        },
        'privateLoginTransportAllowed': true,
        'environment': {'syntheticSource': false},
      };
      server.on['$here/api/sites'] = () => {'sites': []};
      await server.online(() async {
        await tester.binding.setSurfaceSize(const Size(1200, 1600));
        addTearDown(() => tester.binding.setSurfaceSize(null));
        final state = await SpaceApp.open(server, space: space), locale = LocaleController(initial: AppLanguage.zh);
        state.hello();
        await tester.pump();
        await tester.pumpWidget(AppScope(state: state, child: L10n(controller: locale, child: const MaterialApp(home: SettingsScreen(initial: SettingsPage.approvals)))));
        await tester.pumpAndSettle();
        expect(state.inNewSpace, !mine);
        expect(find.byType(SettingsToggleRow), findsNWidgets(mine ? 3 : 1));
        expect(find.text('允许在这台电脑上批准'), findsOneWidget);
        expect(find.textContaining('鼠标'), mine ? findsWidgets : findsNothing);

        await tester.tap(find.byKey(const ValueKey('settings.page.privacy')));
        await tester.pumpAndSettle();
        expect(find.byType(PrivateLoginEntry), mine ? findsOneWidget : findsNothing);
        expect(tester.widget<PrivacyDemo>(find.byType(PrivacyDemo)).loginAvailable, mine);
        expect(find.textContaining('网站登录'), mine ? findsWidgets : findsNothing);
        expect(find.byType(SettingsToggleRow), findsNWidgets(2), reason: '脱敏开关每个空间各管各的');

        await tester.tap(find.byKey(const ValueKey('settings.page.sites')));
        await tester.pumpAndSettle();
        expect(server.sent, contains('$here/api/sites'));
        await tester.pumpWidget(const SizedBox());
        await tester.pump(kToastErrorDuration * 2);
        state.dispose();
        locale.dispose();
      });
    });
  }
}
