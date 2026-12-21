import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:pi_bot/widgets/main_bot_mark.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/bots_screen.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';

class _State extends AppState {
  final patches = <Map<String, dynamic>>[];

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> refresh() async {}

  @override
  Future<bool> tryUpdateBot(String botId, Map<String, dynamic> patch) async {
    patches.add(patch);
    return true;
  }
}

void main() {
  final badge = find.byKey(const ValueKey('main-bot-badge'));
  final orbit = find.byKey(const ValueKey('main-bot-orbit'));
  late _State app;
  setUp(() {
    app = _State();
    BlobAvatar.animationsEnabled = false;
  });
  tearDown(() {
    BlobAvatar.animationsEnabled = true;
    app.dispose();
  });

  Widget host(Widget child) => AppScope(
    state: app,
    child: MaterialApp(theme: PB.theme(), home: child),
  );

  testWidgets('大头像用 Orbis 角标兼容两代默认符号，自定义和忙碌标志优先', (tester) async {
    Widget avatar(String? symbol, {bool main = true, Widget? busy}) => host(
      Center(
        child: BlobAvatar(
          seed: 'not-hard-coded',
          color: Colors.purple,
          size: 46,
          ring: main,
          emoji: symbol,
          badge: busy,
          animate: false,
        ),
      ),
    );
    for (final symbol in ['π', '◉', null, '']) {
      await tester.pumpWidget(avatar(symbol));
      if (symbol != null && symbol.isNotEmpty)
        expect(find.text(symbol), findsNothing);
      expect(badge, findsOneWidget);
      expect(tester.getSize(badge).width, inInclusiveRange(13, 17));
    }
    await tester.pumpWidget(avatar('☀'));
    expect(find.text('☀'), findsOneWidget);
    expect(badge, findsNothing);
    await tester.pumpWidget(avatar('π', main: false));
    expect(badge, findsNothing);
    await tester.pumpWidget(
      avatar('π', busy: const CircularProgressIndicator()),
    );
    expect(badge, findsNothing);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
  });

  testWidgets('角标中空区域只有一条前景亮带，后半圈被星体遮住', (tester) async {
    await tester.pumpWidget(
      host(
        const Center(
          child: RepaintBoundary(child: MainBotMark.badge(size: 16)),
        ),
      ),
    );
    final surface = tester.renderObject<RenderRepaintBoundary>(
      find.ancestor(of: badge, matching: find.byType(RepaintBoundary)).first,
    );
    await tester.runAsync(() async {
      final image = await surface.toImage(pixelRatio: 8);
      try {
        final pixels = (await image.toByteData(
          format: ui.ImageByteFormat.rawRgba,
        ))!;
        expect(image.width, 128);
        // 在中心竖线上从上到下统计亮带的连通段，防止又画成两个相交的环。
        var segments = 0;
        var bright = false;
        for (var y = 42; y <= 86; y++) {
          final green = pixels.getUint8((y * image.width + 64) * 4 + 1);
          final next = green > 165;
          if (!bright && next) segments++;
          bright = next;
        }
        expect(segments, 1);
      } finally {
        image.dispose();
      }
    });
  });

  testWidgets('标题只在主 Bot 默认头像上显示星环，角色和符号决定展示', (tester) async {
    final bot = Bot(id: 'main-test', name: 'Ari', role: 'main', emoji: 'π');
    final room = Room(
      id: 'private',
      name: bot.name,
      kind: 'dm',
      botIds: [bot.id],
    );
    app.bots = [bot];
    app.rooms = [room];
    Future<void> render() async {
      await tester.pumpWidget(host(ChatScreen(room: room, embedded: true)));
      await tester.pump(const Duration(milliseconds: 300));
    }

    await render();
    final title = find.descendant(of: find.byType(AppBar), matching: orbit);
    expect(title, findsOneWidget);
    expect(tester.getSize(title), const Size.square(22));
    expect(bot.emoji, 'π');
    bot.emoji = '◉';
    await render();
    expect(title, findsOneWidget);
    bot.role = 'member';
    await render();
    expect(orbit, findsNothing);
    bot.role = 'main';
    bot.emoji = 'X';
    await render();
    expect(orbit, findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  for (final main in [true, false]) {
    testWidgets('编辑符号保留原始数据及用户修改 main=$main', (tester) async {
      await tester.binding.setSurfaceSize(const Size(900, 1400));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final bot = Bot(
        id: 'chief',
        name: 'Ari',
        role: main ? 'main' : 'member',
        emoji: 'π',
      );
      app.bots = [bot];
      await tester.pumpWidget(host(const BotsScreen()));
      expect(badge, main ? findsOneWidget : findsNothing);
      Future<void> edit(String? symbol) async {
        await tester.tap(find.text(bot.name).first);
        await tester.pumpAndSettle();
        final input = find.byWidgetPredicate(
          (w) => w is TextField && w.decoration?.labelText == '符号标记',
        );
        expect(input, findsOneWidget);
        expect(
          tester.widget<TextField>(input).controller!.text,
          main ? '' : 'π',
        );
        if (symbol != null) {
          await tester.enterText(input, symbol);
          await tester.pump();
        }
        final save = find.widgetWithText(FilledButton, '保存');
        await tester.ensureVisible(save);
        await tester.tap(save);
        await tester.pumpAndSettle();
      }

      await edit(null);
      expect(app.patches, hasLength(1));
      expect(app.patches.single['emoji'] ?? bot.emoji, 'π');
      expect(bot.emoji, 'π');
      await edit('☀');
      expect(app.patches.last['emoji'], '☀');
    });
  }
}
