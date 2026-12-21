// 聊天栏布局参数（纯函数）+ 输入框与内容列对齐。
import 'dart:ui' show PointerDeviceKind;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/chat_layout.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/theme.dart';

final room = Room(id: 'fx-room', name: '验证会话', kind: 'dm', botIds: const []);

class _State extends AppState {
  _State() {
    rooms = [room];
    bots = [Bot(id: 'b1', name: '数据工程师', persona: '')];
  }

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}
}

Future<void> pumpChat(WidgetTester tester, AppState state, double width) async {
  // 测试画布默认只有 800 宽；不放大 view 的话 SizedBox(1400) 会被裁到 800，
  // 宽屏分支根本走不到。
  tester.view.physicalSize = Size(width, 800);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(
          home: Scaffold(
            body: SizedBox(width: width, height: 700, child: ChatScreen(room: room)),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
}

void main() {
  for (final name in ['智能体测试员', '课程项目导师']) {
    testWidgets('聊天标题「$name」静止和悬停时均优先使用随包中文字体', (tester) async {
      final state = _State();
      addTearDown(state.dispose);
      final bot = state.bots.single..name = name;
      final dm = Room(id: 'dm', name: '旧名称', kind: 'dm', botIds: [bot.id]);
      state.rooms = [dm];
      await tester.pumpWidget(
        AppScope(
          state: state,
          child: MaterialApp(
            theme: PB.theme(),
            home: ChatScreen(room: dm, embedded: true),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 300));
      final bar = find.byType(AppBar);
      final title = find.descendant(of: bar, matching: find.text(name));
      final rich = find.descendant(of: title, matching: find.byType(RichText));
      final arrow = find.descendant(
        of: bar,
        matching: find.byIcon(LucideIcons.chevronRight),
      );

      // 读取合并 AppBar 默认样式后的实际文本，避免只检查局部 TextStyle。
      void checkTitle() {
        final style = tester.widget<RichText>(rich).text.style!;
        expect(style.fontFamily, PB.fontFamily);
        expect(style.fontFamilyFallback, PB.fontFallback);
        expect(style.fontFamilyFallback!.first, PB.cjkFamily);
        expect(style.fontSize, PB.fsSm);
        expect(style.fontWeight, FontWeight.w500);
      }

      expect(arrow, findsNothing);
      checkTitle();
      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: Offset.zero);
      await mouse.moveTo(tester.getCenter(title));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 200));
      expect(arrow, findsOneWidget);
      checkTitle();
      await mouse.removePointer();
    });
  }

  for (final mode in PBColorMode.values) {
    testWidgets('聊天标题 ${mode.name} 悬停浮起、点击开侧栏、移开收起阴影', (tester) async {
      final previous = pbColorMode.value;
      addTearDown(() => pbColorMode.value = previous);
      pbColorMode.value = mode;
      final state = _State();
      addTearDown(state.dispose);
      await tester.pumpWidget(
        AppScope(
          state: state,
          child: MaterialApp(
            theme: PB.theme(light: mode == PBColorMode.light),
            home: ChatScreen(room: room, embedded: true),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 300));
      final bar = find.byType(AppBar);
      final title = find.descendant(of: bar, matching: find.text(room.name));
      final arrow = find.descendant(
        of: bar,
        matching: find.byIcon(LucideIcons.chevronRight),
      );
      final surfaces = find.ancestor(
        of: title,
        matching: find.byType(DecoratedBox),
      );
      Iterable<BoxShadow> shadows() => tester
          .widgetList<DecoratedBox>(surfaces)
          .map((box) => box.decoration)
          .whereType<BoxDecoration>()
          .expand<BoxShadow>((box) => box.boxShadow ?? const [])
          .where((shadow) => shadow.color.a > 0);

      final rest = tester.getCenter(title);
      expect(shadows(), isEmpty);
      expect(arrow, findsNothing);
      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: Offset.zero);
      await mouse.moveTo(rest);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 200));
      expect(arrow, findsOneWidget);
      expect(tester.getCenter(title).dy, closeTo(rest.dy - 1, 0.01));
      final shadow = shadows().single;
      if (mode == PBColorMode.light) {
        expect(shadow.color.a, inInclusiveRange(.04, .10));
        expect(shadow.blurRadius, inInclusiveRange(6.0, 12.0));
      } else {
        expect(shadow.color.a, closeTo(.36, .001));
        expect(shadow.offset, const Offset(0, 3));
        expect(shadow.blurRadius, 12);
      }
      expect(tester.getCenter(title).dx, rest.dx);
      final capsule = find.ancestor(
        of: arrow,
        matching: find.byWidgetPredicate((widget) {
          if (widget is! DecoratedBox) return false;
          final box = widget.decoration;
          return box is BoxDecoration &&
              box.color == PB.bgElevated &&
              box.boxShadow?.contains(shadow) == true;
        }),
      );
      expect(tester.getRect(capsule).contains(tester.getCenter(arrow)), isTrue);
      await tester.tap(arrow);
      expect(state.panelOpen, isTrue);
      await mouse.removePointer();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 200));
      expect(shadows(), isEmpty);
      expect(arrow, findsNothing);
      expect(tester.getCenter(title), rest);
    });
  }

  group('chatLayoutFor：窄栏', () {
    test('窄栏吃满：左 12、右 24（避开锚点轨）', () {
      final layout = chatLayoutFor(500);
      expect(layout.sidePad, kChatSidePad);
      expect(layout.rightPad, kChatRightRailPad);
      expect(layout.contentW, 500 - kChatSidePad - kChatRightRailPad);
    });

    test('920 是窄栏上限：仍走最小边距', () {
      final layout = chatLayoutFor(kChatWideBreakpoint);
      expect(layout.sidePad, kChatSidePad);
      expect(layout.rightPad, kChatRightRailPad);
      expect(layout.contentW, 920 - kChatSidePad - kChatRightRailPad);
    });
  });

  group('chatLayoutFor：宽屏', () {
    test('刚过 920：内容列最小舒适宽 880，左右均分', () {
      final layout = chatLayoutFor(1000);
      expect(layout.contentW, kChatWideContentMin);
      expect(layout.sidePad, 60);
      expect(layout.rightPad, 60);
    });

    test('超宽：内容列封顶 kChatContentMax，左右继续均分', () {
      final layout = chatLayoutFor(1600);
      expect(layout.contentW, kChatContentMax);
      expect(layout.sidePad, (1600 - kChatContentMax) / 2);
      expect(layout.rightPad, layout.sidePad);
    });

    test('不变量：内容列 + 左右留白 = 栏宽；内容不超上限、单调不减', () {
      var lastContent = 0.0;
      for (var w = 300.0; w <= 2400; w += 10) {
        final layout = chatLayoutFor(w);
        expect(
          layout.contentW + layout.sidePad + layout.rightPad,
          closeTo(w, 0.01),
          reason: 'w=$w',
        );
        expect(layout.contentW, lessThanOrEqualTo(kChatContentMax));
        // 920→928 跨分支时内容列会从「吃满」切到「最小舒适宽 880」，
        // 允许这一个台阶；同一分支内必须单调不减。
        if (w > kChatWideBreakpoint + 10) {
          expect(layout.contentW, greaterThanOrEqualTo(lastContent - 0.01));
        }
        expect(layout.rightPad, greaterThanOrEqualTo(kChatRightRailPad));
        lastContent = layout.contentW;
      }
    });
  });

  group('气泡宽度随内容列', () {
    test('★ 宽屏 1920：Bot 封顶 960、用户封顶 720', () {
      final layout = chatLayoutFor(1920);
      expect(layout.contentW, kChatContentMax);
      expect(layout.botBubbleMax, 960.0);
      expect(layout.userBubbleMax, 720.0);
    });

    test('★ 窄屏 600：按比例收缩且不溢出内容列', () {
      final layout = chatLayoutFor(600);
      expect(layout.botBubbleMax, closeTo(layout.contentW * 0.85, 0.01));
      expect(layout.userBubbleMax, closeTo(layout.contentW * 0.72, 0.01));
      expect(layout.botBubbleMax, lessThanOrEqualTo(layout.contentW));
      expect(layout.userBubbleMax, lessThan(layout.botBubbleMax));
    });
  });

  group('输入框与内容列对齐', () {
    testWidgets('宽屏下输入框跟着内容列内缩（不再比正文宽一截）', (tester) async {
      final state = _State();
      addTearDown(state.dispose);
      await pumpChat(tester, state, 1400);

      final capsule = tester.getRect(
        find.byKey(const ValueKey('composer-capsule')),
      );
      final layout = chatLayoutFor(1400);
      expect(
        capsule.left,
        greaterThanOrEqualTo(layout.sidePad - 1),
        reason: '输入框左边缘应对齐内容列（留白 ${layout.sidePad}）',
      );
      expect(
        capsule.right,
        lessThanOrEqualTo(1400 - layout.rightPad + 1),
        reason: '右侧也要让出与内容列相同的留白',
      );
    });

    testWidgets('★ 1400x940 的真机尺寸下，输入框确实贴在窗口底部', (tester) async {
      final state = _State();
      addTearDown(state.dispose);
      await pumpChat(tester, state, 1400);

      final rect = tester.getRect(
        find.byKey(const ValueKey('composer-capsule')),
      );
      expect(rect.bottom, lessThanOrEqualTo(800 + 1),
          reason: '输入框底边必须在 800 高的可视区内（pumpChat 用的是 800 高）');
      expect(rect.top, greaterThan(600), reason: '输入框应在窗口底部区域');
    });

    testWidgets('窄栏仍保持最小边距（不被宽屏规则误伤）', (tester) async {
      final state = _State();
      addTearDown(state.dispose);
      await pumpChat(tester, state, 700);

      final capsule = tester.getRect(
        find.byKey(const ValueKey('composer-capsule')),
      );
      expect(capsule.left, lessThan(40), reason: '窄栏不该出现大留白');
    });
  });
}
