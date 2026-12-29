import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';

import 'support/history_api.dart';

final _room = Room(id: 'r', name: '会话', kind: 'group', botIds: const []);
final _list = find.byType(ListView).first;

Future<void> _settle(WidgetTester tester, [int frames = 20]) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 16));
  }
}

Future<(AppState, HistoryApi)> _open(
  WidgetTester tester,
  int count, {
  TargetPlatform platform = TargetPlatform.android,
}) async {
  final server = HistoryApi({'r': List.generate(count, HistoryApi.msg)});
  final state = AppState()
    ..rooms = [_room]
    ..api = server;
  addTearDown(state.dispose);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: MaterialApp(theme: ThemeData(platform: platform), home: ChatScreen(room: _room)),
    ),
  );
  await _settle(tester);
  return (state, server);
}

/// 屏幕上看得见的消息：第几条 → 顶边位置
Map<int, double> _visible(WidgetTester tester) {
  final area = tester.getRect(_list);
  final found = <int, double>{};
  for (final e in find.textContaining(RegExp(r'^第 \d+ 条$'), findRichText: true).evaluate()) {
    final widget = e.widget;
    if (widget is! RichText) continue;
    final box = e.renderObject! as RenderBox;
    final y = box.localToGlobal(Offset.zero).dy;
    if (y < area.top || y > area.bottom) continue;
    found[int.parse(RegExp(r'\d+').firstMatch(widget.text.toPlainText())!.group(0)!)] = y;
  }
  return found;
}

int _first(WidgetTester tester) => _visible(tester).keys.reduce((a, b) => a < b ? a : b);
int _last(WidgetTester tester) => _visible(tester).keys.reduce((a, b) => a > b ? a : b);

void main() {
  setUp(() => BlobAvatar.animationsEnabled = false);
  tearDown(() => BlobAvatar.animationsEnabled = true);

  for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
    testWidgets('一根手指一直往上翻到第一条，消息始终跟着手指走（${platform.name}）', (tester) async {
      await _open(tester, 330, platform: platform);
      expect(_last(tester), 329);

      final finger = await tester.startGesture(tester.getCenter(_list));
      await finger.moveBy(const Offset(0, 30));
      await tester.pump(const Duration(milliseconds: 16));
      var before = _visible(tester);
      var steps = 0;
      while (!before.containsKey(0) && steps < 400) {
        steps++;
        await finger.moveBy(const Offset(0, 90));
        await tester.pump(const Duration(milliseconds: 16));
        final after = _visible(tester);
        final both = before.keys.where(after.containsKey).toList();
        expect(both, isNotEmpty, reason: '第 $steps 步：画面整个换掉了，${before.keys} → ${after.keys}');
        for (final i in both) {
          expect(after[i]! - before[i]!, closeTo(90, 1), reason: '第 $steps 步：第 $i 条没跟着手指');
        }
        before = after;
      }
      expect(before, contains(0), reason: '一次没松手，就能翻到第一条');
      await finger.moveBy(const Offset(0, 400));
      await _settle(tester);
      expect(find.text('没有更早的消息了'), findsOneWidget);
      await finger.up();
      await _settle(tester, 60);
    });
  }

  testWidgets('快速一甩，惯性越过扩窗和翻页继续往上滑', (tester) async {
    await _open(tester, 900);
    for (var i = 0; i < 3; i++) {
      await tester.fling(_list, const Offset(0, 500), 9000);
      await _settle(tester, 200);
    }
    expect(_first(tester), lessThan(650), reason: '最近 200 条是 700 起，早就该翻过去了');
  });

  testWidgets('翻上去之后来新消息：画面不动，数字加一；点一下回到最新', (tester) async {
    final (state, _) = await _open(tester, 900);
    await tester.fling(_list, const Offset(0, 500), 6000);
    await _settle(tester, 200);
    final before = _visible(tester);
    state.applyServerEvent({'t': 'msg.new', 'msg': HistoryApi.msg(900)});
    await _settle(tester);
    expect(_visible(tester), before);
    await tester.tap(find.byTooltip('回到最新（下面还有 1 条）'));
    await _settle(tester, 60);
    expect(_last(tester), 900);
  });

  testWidgets('没加载出来时顶上能点着重试', (tester) async {
    final (_, server) = await _open(tester, 230);
    server.down = true;
    for (var i = 0; i < 16; i++) {
      await tester.drag(_list, const Offset(0, 1500));
      await _settle(tester, 4);
    }
    expect(find.text('没加载出来，点一下重试'), findsOneWidget);
    final asked = server.asked.length;
    await tester.drag(_list, const Offset(0, 300));
    await _settle(tester, 4);
    expect(server.asked.length, asked, reason: '失败了不自己反复要');

    server.down = false;
    await _settle(tester); // 入场动画播完再量
    final before = _visible(tester)[30]!;
    await tester.tap(find.text('没加载出来，点一下重试'));
    await _settle(tester);
    expect(_visible(tester)[30], closeTo(before, 1), reason: '接进来时画面不动');
    await tester.drag(_list, const Offset(0, 1200));
    await _settle(tester);
    expect(_first(tester), lessThan(30));
  });

  group('跳到很久以前', () {
    testWidgets('到那一条，往下能一直翻回最新', (tester) async {
      final (state, _) = await _open(tester, 1000);
      await _jump(tester, state, 'm300');
      expect(_visible(tester), contains(300));
      expect(state.history.inSection('r'), isTrue);

      // 到了这一段的底也不许自己往下跑
      await tester.drag(_list, const Offset(0, -900));
      await _settle(tester, 60);
      final still = _visible(tester);
      await _settle(tester, 60);
      expect(_visible(tester), still);

      final finger = await tester.startGesture(tester.getCenter(_list));
      var before = _visible(tester);
      for (var i = 0; i < 500 && _last(tester) != 999; i++) {
        await finger.moveBy(const Offset(0, -200));
        await tester.pump(const Duration(milliseconds: 16));
        final after = _visible(tester);
        expect(before.keys.any(after.containsKey), isTrue, reason: '接上的时候画面整个换掉了：${before.keys} → ${after.keys}');
        before = after;
      }
      expect(_last(tester), 999);
      expect(state.history.inSection('r'), isFalse);
      await finger.up();
      await _settle(tester);
    });

    testWidgets('点箭头直接回到最新；发一句话也会回到最新', (tester) async {
      final (state, _) = await _open(tester, 1000);
      await _jump(tester, state, 'm300');
      await tester.tap(find.byTooltip('回到最新'));
      await _settle(tester);
      expect(_last(tester), 999);
      expect(state.history.inSection('r'), isFalse);

      await _jump(tester, state, 'm500');
      expect(_visible(tester), contains(500));
      await tester.enterText(find.byType(TextField), '好的');
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await tester.tap(find.byTooltip('发送 (Enter)'));
      await _settle(tester);
      expect(state.history.inSection('r'), isFalse);
      expect(_last(tester), 999);
    });

    testWidgets('这条已经没有了：说一声，画面不动', (tester) async {
      final (state, _) = await _open(tester, 1000);
      final before = _visible(tester);
      await _jump(tester, state, 'm5000');
      expect(find.text('找不到这条消息了，可能已经删掉'), findsOneWidget);
      expect(_visible(tester), before);
      await _settle(tester, 300);
    });
  });
}

/// 从别处点过来：界面自己取走目标再跳。
Future<void> _jump(WidgetTester tester, AppState state, String id) async {
  state.history.aim('r', id);
  await _settle(tester, 40);
}
