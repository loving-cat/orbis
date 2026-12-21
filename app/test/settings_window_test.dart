import 'dart:ui' show PointerDeviceKind;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/screens/settings_screen.dart';
import 'package:pi_bot/window_actions.dart';
import 'package:pi_bot/window_chrome.dart';

class _App extends AppState {
  int refreshes = 0;
  @override
  Future<void> loadPairingInfo() async {
    refreshes++;
  }
}

class _Window extends WindowActionsController {
  int toggles = 0, drags = 0;
  @override
  Future<void> toggleMaximize() async {
    toggles++;
  }

  @override
  Future<void> startDrag() async {
    drags++;
  }
}

void main() {
  for (final width in [1280.0, 760.0]) {
    testWidgets('Windows ${width.toInt()} 双击刷新不缩放，标题区域仍可拖动和双击缩放', (
      tester,
    ) async {
      final app = _App()
        ..pairing = {
          'code': '012345',
          'url': 'http://192.168.1.20:8787',
          'expiresAt': DateTime.now().millisecondsSinceEpoch + 60000,
          'qr': {'size': 53, 'bits': '01${'0' * (53 * 53 - 3)}1'},
        };
      final window = _Window();
      addTearDown(window.dispose);
      addTearDown(app.dispose);
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.binding.setSurfaceSize(Size(width, 720));
      await tester.pumpWidget(
        AppScope(
          state: app,
          child: MaterialApp(
            theme: PB.theme(),
            home: WindowChromeScope(
              controller: window,
              platform: TargetPlatform.windows,
              child: const SettingsScreen(),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      Future<void> twice(Finder target) async {
        await tester.tap(target, kind: PointerDeviceKind.mouse);
        await tester.pump(const Duration(milliseconds: 80));
        await tester.tap(target, kind: PointerDeviceKind.mouse);
        await tester.pumpAndSettle();
      }

      expect(find.byTooltip('刷新'), findsNothing);
      final button = find.byTooltip('刷新配对信息');
      final qr = find.byKey(const ValueKey('pairing-qr'));
      expect(
        tester.getCenter(button).dy,
        greaterThan(tester.getBottomLeft(qr).dy),
      );
      final initial = app.refreshes;
      await twice(button);
      expect(window.toggles, 0, reason: '刷新按钮不能触发双击标题栏');
      expect(app.refreshes, greaterThan(initial));
      await tester.drag(button, const Offset(-55, 0));
      expect(window.drags, 0);
      await twice(find.text('设置'));
      expect(window.toggles, 1);
      await tester.drag(find.text('设置'), const Offset(55, 0));
      expect(window.drags, 1);
      await tester.pump(const Duration(milliseconds: 400));
    });
  }
}
