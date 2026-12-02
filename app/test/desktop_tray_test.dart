import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/desktop_tray.dart';
import 'package:pi_bot/widgets/window_escape_guard.dart';

/// 系统托盘（关窗进后台 + 右键退出）。
///
/// 守三件事：
///   1. **关窗语义**：托盘没装上就不许"藏起来"（否则窗口没了、用户再也找不到）；
///   2. **文案**：托盘是窗口藏起来之后唯一能看到的状态，中英文都得对；
///   3. **通道交互**：`updateLabels` 要去重（不然每次 notify 都过一次通道）、
///      退出走 `quit`、键盘逃生口必须走统一退出，而不是 `close()`（那只会藏窗口）。
void main() {
  tearDown(DesktopTray.resetForTest);

  group('decideWindowCloseAction', () {
    test('托盘可用 → 藏到托盘', () {
      expect(
        decideWindowCloseAction(trayActive: true, quitting: false),
        DesktopCloseAction.hideToTray,
      );
    });

    test('★ 托盘没装上 → 直接退出（绝不能藏一个点不到的窗口）', () {
      expect(
        decideWindowCloseAction(trayActive: false, quitting: false),
        DesktopCloseAction.quit,
      );
    });

    test('已经在退出流程里 → 一律退出（幂等，不再去隐藏）', () {
      expect(
        decideWindowCloseAction(trayActive: true, quitting: true),
        DesktopCloseAction.quit,
      );
    });
  });

  group('formatTrayTooltip', () {
    test('中文：无未读=在后台运行；有未读带条数；紧急换措辞', () {
      expect(
        formatTrayTooltip(appName: 'Orbis', unreadCount: 0, urgent: false, isZh: true),
        'Orbis · 在后台运行',
      );
      expect(
        formatTrayTooltip(appName: 'Orbis', unreadCount: 3, urgent: false, isZh: true),
        'Orbis · 3 条未读',
      );
      expect(
        formatTrayTooltip(appName: 'Orbis', unreadCount: 3, urgent: true, isZh: true),
        'Orbis · 需要你处理 · 3 条未读',
      );
    });

    test('英文：单复数与紧急措辞', () {
      expect(
        formatTrayTooltip(appName: 'Orbis', unreadCount: 0, urgent: false, isZh: false),
        'Orbis · running in tray',
      );
      expect(
        formatTrayTooltip(appName: 'Orbis', unreadCount: 1, urgent: false, isZh: false),
        'Orbis · 1 unread',
      );
      expect(
        formatTrayTooltip(appName: 'Orbis', unreadCount: 5, urgent: false, isZh: false),
        'Orbis · 5 unread',
      );
      expect(
        formatTrayTooltip(appName: 'Orbis', unreadCount: 5, urgent: true, isZh: false),
        'Orbis · needs you · 5 unread',
      );
    });

    test('空名字回退成 Orbis；负数未读按 0 算', () {
      expect(
        formatTrayTooltip(appName: '  ', unreadCount: -3, urgent: false, isZh: true),
        'Orbis · 在后台运行',
      );
    });
  });

  group('DesktopTray 通道交互', () {
    test('★ updateLabels 去重：相同内容只下发一次', () async {
      DesktopTray.resetForTest();
      final calls = <MethodCall>[];
      DesktopTray.debugHandler = (call) async {
        calls.add(call);
        return call.method == 'init' ? true : null;
      };
      expect(
        await DesktopTray.init(tooltip: 't', openLabel: '打开', quitLabel: '退出'),
        isTrue,
      );
      expect(calls.map((c) => c.method).toList(), ['init']);

      await DesktopTray.updateLabels(tooltip: 't', openLabel: '打开', quitLabel: '退出');
      expect(calls.length, 1, reason: '和 init 时一模一样 → 不该再下发');

      await DesktopTray.updateLabels(tooltip: 't2', openLabel: '打开', quitLabel: '退出');
      expect(calls.length, 2, reason: '内容变了要下发');

      await DesktopTray.updateLabels(tooltip: 't2', openLabel: '打开', quitLabel: '退出');
      expect(calls.length, 2, reason: '重复内容继续去重');
      expect((calls.last.arguments as Map)['tooltip'], 't2');
    });

    test('init 失败（原生侧没装托盘）→ false，且之后不再下发 label', () async {
      DesktopTray.resetForTest();
      final calls = <MethodCall>[];
      DesktopTray.debugHandler = (call) async {
        calls.add(call);
        return false;
      };
      expect(await DesktopTray.init(tooltip: 't', openLabel: 'o', quitLabel: 'q'), isFalse);
      await DesktopTray.updateLabels(tooltip: 'x', openLabel: 'o', quitLabel: 'q');
      expect(calls.map((c) => c.method).toList(), ['init'],
          reason: '没装上托盘时更新文案没有意义');
    });

    test('★ disposeAndQuit：走 quit 方法并返回原生是否接住', () async {
      DesktopTray.resetForTest();
      final calls = <String>[];
      DesktopTray.debugHandler = (call) async {
        calls.add(call.method);
        if (call.method == 'init') return true;
        if (call.method == 'quit') return true;
        return null;
      };
      await DesktopTray.init(tooltip: 't', openLabel: 'o', quitLabel: 'q');
      expect(await DesktopTray.disposeAndQuit(), isTrue);
      expect(calls, ['init', 'quit']);
    });

    test('原生没接住 quit → false（调用方要自己兜底 windowManager.destroy）', () async {
      DesktopTray.resetForTest();
      DesktopTray.debugHandler = (call) async => call.method == 'quit' ? false : true;
      expect(await DesktopTray.disposeAndQuit(), isFalse);
    });

    test('showHint 只在装好之后发', () async {
      DesktopTray.resetForTest();
      final calls = <String>[];
      DesktopTray.debugHandler = (call) async {
        calls.add(call.method);
        return call.method == 'init' ? true : null;
      };
      await DesktopTray.showHint(title: 'a', body: 'b');
      expect(calls, isEmpty, reason: '没初始化就别打扰原生');
      await DesktopTray.init(tooltip: 't', openLabel: 'o', quitLabel: 'q');
      await DesktopTray.showHint(title: 'a', body: 'b');
      expect(calls, ['init', 'showHint']);
    });
  });

  group('WindowEscapeGuard 逃生口', () {
    Future<void> pumpGuard(
      WidgetTester tester, {
      required VoidCallback? onQuit,
      required VoidCallback onClose,
    }) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: WindowEscapeGuard(
              canPop: false,
              paneOpen: false,
              onPop: () {},
              onClosePane: () {},
              onQuit: onQuit,
              // CallbackShortcuts 要有焦点才收得到键：给一个 autofocus 的节点
              child: Focus(
                autofocus: true,
                child: Builder(
                  builder: (context) => Center(
                    child: TextButton(
                      onPressed: onClose,
                      child: const Text('close-me'),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pump();
    }

    testWidgets('★ Ctrl+Shift+Q 调 onQuit（而不是 windowManager.close）', (tester) async {
      var quit = 0;
      await pumpGuard(tester, onQuit: () => quit += 1, onClose: () {});
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyQ);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pump();
      expect(quit, 1, reason: '无边框窗口没有系统菜单，这条是最后的出口');
    });

    testWidgets('★ ⌘+Shift+Q（macOS）同样调 onQuit', (tester) async {
      var quit = 0;
      await pumpGuard(tester, onQuit: () => quit += 1, onClose: () {});
      await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyQ);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
      await tester.pump();
      expect(quit, 1);
    });

    testWidgets('不传 onQuit 时保持旧行为（不抛异常）', (tester) async {
      await pumpGuard(tester, onQuit: null, onClose: () {});
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyQ);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pump();
      // 老路径会调 windowManager.close()（测试环境没有原生实现，异常被吞掉）
      expect(tester.takeException(), isNull);
    });
  });
}
