// 输入框右键 / 长按菜单：粘贴项必须在，并且**真实右键事件**不会被
// `_tapToReattach` 失焦秒关（这是实机回归的根因）。
import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/clipboard_image.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/widgets/composer_paste_menu.dart';

final room = Room(id: 'fx-room', name: '验证会话', kind: 'dm', botIds: const []);

class _State extends AppState {
  _State() {
    rooms = [room];
    bots = [Bot(id: 'b1', name: '数据工程师', persona: '')];
  }

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}
}

Future<void> pumpChat(WidgetTester tester, AppState state) async {
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(
          // AdaptiveTextSelectionToolbar 按 Theme.platform 选桌面版工具栏
          theme: ThemeData(platform: TargetPlatform.windows),
          home: Scaffold(
            body: SizedBox(width: 900, height: 700, child: ChatScreen(room: room)),
          ),
        ),
      ),
    ),
  );
  // 不能用 pumpAndSettle：忙时输入区有持续动画，永远 settle 不了
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
}

Finder composerFieldFinder() => find.descendant(
  of: find.byKey(const ValueKey('composer-capsule')),
  matching: find.byType(TextField),
);

Finder editableFinder() => find.descendant(
  of: composerFieldFinder(),
  matching: find.byType(EditableText),
);

/// 装一个只回文本的剪贴板；图片读取换成假实现，绝不碰系统剪贴板。
void mockClipboard(WidgetTester tester, String text) {
  final oldReader = clipboardImageReader;
  clipboardImageReader = () async => null;
  addTearDown(() => clipboardImageReader = oldReader);

  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
    if (call.method == 'Clipboard.getData') {
      return <String, dynamic>{'text': text};
    }
    if (call.method == 'Clipboard.hasStrings') {
      return <String, dynamic>{'value': true};
    }
    return null;
  });
  addTearDown(
    () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
  );
}

/// 真实鼠标右键：down + up，然后给菜单两帧渲染时间。
Future<void> rightClick(WidgetTester tester, Offset location) async {
  final gesture = await tester.createGesture(
    kind: PointerDeviceKind.mouse,
    buttons: kSecondaryMouseButton,
  );
  await gesture.down(location);
  await tester.pump();
  await gesture.up();
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
}

/// 菜单里真实的粘贴按钮（不手动调 contextMenuBuilder）。
ContextMenuButtonItem pasteItem(WidgetTester tester) {
  final toolbar = tester.widget<AdaptiveTextSelectionToolbar>(
    find.byType(AdaptiveTextSelectionToolbar),
  );
  return toolbar.buttonItems!.firstWhere(
    (item) => item.type == ContextMenuButtonType.paste,
    orElse: () => throw StateError('右键菜单里必须有「粘贴」'),
  );
}

/// 在 Windows 平台下跑一段用例。
///
/// ★ 必须在**用例体内**还原（try/finally）：flutter_test 在 test body 结束后
///   立刻校验 foundation debug 变量，addTearDown 太晚，会被判成"测试改了全局"。
Future<void> withWindowsPlatform(Future<void> Function() body) async {
  debugDefaultTargetPlatformOverride = TargetPlatform.windows;
  try {
    await body();
  } finally {
    debugDefaultTargetPlatformOverride = null;
  }
}

void main() {

  test('空菜单也补上粘贴项（空输入框 / 剪贴板是截图时默认会没有它）', () {
    final items = composerMenuItemsWithPaste(const [], () {});
    expect(items, hasLength(1));
    expect(items.single.type, ContextMenuButtonType.paste);
    expect(items.single.onPressed, isNotNull);
  });

  test('已有粘贴项 → 只换回调，位置不变', () {
    var called = 0;
    final items = composerMenuItemsWithPaste([
      const ContextMenuButtonItem(type: ContextMenuButtonType.copy, onPressed: null),
      const ContextMenuButtonItem(type: ContextMenuButtonType.paste, onPressed: null),
      const ContextMenuButtonItem(type: ContextMenuButtonType.selectAll, onPressed: null),
    ], () => called++);
    expect(items.map((i) => i.type).toList(), [
      ContextMenuButtonType.copy,
      ContextMenuButtonType.paste,
      ContextMenuButtonType.selectAll,
    ]);
    items[1].onPressed!();
    expect(called, 1);
  });

  test('没有粘贴项 → 插在复制后面；没有复制就放首位', () {
    final withCopy = composerMenuItemsWithPaste([
      const ContextMenuButtonItem(type: ContextMenuButtonType.cut, onPressed: null),
      const ContextMenuButtonItem(type: ContextMenuButtonType.copy, onPressed: null),
      const ContextMenuButtonItem(type: ContextMenuButtonType.selectAll, onPressed: null),
    ], () {});
    expect(withCopy.map((i) => i.type).toList(), [
      ContextMenuButtonType.cut,
      ContextMenuButtonType.copy,
      ContextMenuButtonType.paste,
      ContextMenuButtonType.selectAll,
    ]);

    final noCopy = composerMenuItemsWithPaste([
      const ContextMenuButtonItem(type: ContextMenuButtonType.selectAll, onPressed: null),
    ], () {});
    expect(noCopy.first.type, ContextMenuButtonType.paste);
  });

  testWidgets('★ 真实鼠标右键（已聚焦、有文字）→ 菜单不被失焦秒关，粘贴可用', (tester) async {
    await withWindowsPlatform(() async {
      mockClipboard(tester, 'sk-live-右键粘贴');
      final state = _State();
      addTearDown(state.dispose);
      await pumpChat(tester, state);

      final fieldFinder = composerFieldFinder();
      final field = tester.widget<TextField>(fieldFinder);
      await tester.enterText(fieldFinder, 'hello world');
      await tester.pump();

      final editable = tester.state<EditableTextState>(editableFinder());
      expect(editable.widget.focusNode.hasFocus, isTrue, reason: '输入框应已聚焦');

      await rightClick(tester, tester.getCenter(fieldFinder));

      expect(
        find.byType(AdaptiveTextSelectionToolbar),
        findsOneWidget,
        reason: '★ 右键菜单必须留在屏幕上（曾被 _tapToReattach 的 unfocus 秒关）',
      );
      expect(
        editable.widget.focusNode.hasFocus,
        isTrue,
        reason: '右键后输入框不能失焦',
      );
      expect(pasteItem(tester).onPressed, isNotNull);
      expect(find.text('Paste'), findsOneWidget);

      await tester.tap(find.text('Paste'));
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 10));
      }
      expect(field.controller!.text, contains('sk-live-右键粘贴'));
    });
  });

  testWidgets('★ 真实右键（有选区）→ 复制 / 剪切 / 全选 / 粘贴都在，选区不丢', (tester) async {
    await withWindowsPlatform(() async {
      mockClipboard(tester, '粘进来的字');
      final state = _State();
      addTearDown(state.dispose);
      await pumpChat(tester, state);

      final fieldFinder = composerFieldFinder();
      final field = tester.widget<TextField>(fieldFinder);
      await tester.enterText(fieldFinder, '一段被选中的文字');
      field.controller!.selection = const TextSelection(baseOffset: 0, extentOffset: 4);
      await tester.pump();

      await rightClick(tester, tester.getCenter(fieldFinder));

      final toolbar = tester.widget<AdaptiveTextSelectionToolbar>(
        find.byType(AdaptiveTextSelectionToolbar),
      );
      final types = toolbar.buttonItems!.map((i) => i.type).toList();
      expect(types, contains(ContextMenuButtonType.copy));
      expect(types, contains(ContextMenuButtonType.cut));
      expect(types, contains(ContextMenuButtonType.selectAll));
      expect(types, contains(ContextMenuButtonType.paste));
      expect(
        field.controller!.selection.isCollapsed,
        isFalse,
        reason: '右键不能把用户刚选好的文字清掉',
      );
    });
  });

  testWidgets('★ 空输入框 + 真实右键 → 也有粘贴项，点击能插入', (tester) async {
    await withWindowsPlatform(() async {
      mockClipboard(tester, '空框右键也能粘');
      final state = _State();
      addTearDown(state.dispose);
      await pumpChat(tester, state);

      final fieldFinder = composerFieldFinder();
      final field = tester.widget<TextField>(fieldFinder);
      await tester.tap(fieldFinder);
      await tester.pump();
      expect(field.controller!.text, isEmpty);

      await rightClick(tester, tester.getCenter(fieldFinder));

      expect(find.byType(AdaptiveTextSelectionToolbar), findsOneWidget);
      expect(pasteItem(tester).onPressed, isNotNull);

      await tester.tap(find.text('Paste'));
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 10));
      }
      expect(field.controller!.text, '空框右键也能粘');
    });
  });

  testWidgets('★ 输入框文字右侧空白处右键：同样命中 TextField 弹出菜单', (tester) async {
    await withWindowsPlatform(() async {
      mockClipboard(tester, '空白处右键');
      final state = _State();
      addTearDown(state.dispose);
      await pumpChat(tester, state);

      final fieldFinder = composerFieldFinder();
      await tester.enterText(fieldFinder, '短');
      await tester.pump();

      final rect = tester.getRect(fieldFinder);
      // 文字右侧的空白（仍属于 TextField 的盒子）
      await rightClick(tester, Offset(rect.right - 24, rect.center.dy));

      expect(find.byType(AdaptiveTextSelectionToolbar), findsOneWidget);
      expect(pasteItem(tester).onPressed, isNotNull);
    });
  });
  testWidgets('★ 触屏长按 520ms 松手：粘贴菜单不被 _tapToReattach 关掉', (tester) async {
    await withWindowsPlatform(() async {
      mockClipboard(tester, '长按粘贴');
      final state = _State();
      addTearDown(state.dispose);
      await pumpChat(tester, state);

      final fieldFinder = composerFieldFinder();
      // 有文字时长按才会选中一个词：这正是用户长按粘贴的场景
      await tester.enterText(fieldFinder, '长按选我');
      await tester.pump();

      final gesture = await tester.startGesture(tester.getCenter(fieldFinder));
      await tester.pump(const Duration(milliseconds: 520));
      // 显式时间戳：长度守卫（>300ms）在假时钟下也能被真实验证
      await gesture.up(timeStamp: const Duration(milliseconds: 520));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));

      expect(
        find.byType(AdaptiveTextSelectionToolbar),
        findsOneWidget,
        reason: '长按 > 300ms 的旧判定（原 600ms）会在松手时把菜单关掉',
      );
      expect(pasteItem(tester).onPressed, isNotNull);
    });
  });
}
