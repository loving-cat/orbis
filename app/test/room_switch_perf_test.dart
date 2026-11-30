// 重度大群切换的性能回归：
//   · 保活栈：切走的房间不 dispose、不重建，切回来滚动位置还在；
//   · 隐藏房间 0 rebuild / 0 Ticker / 不抢焦点；
//   · 冷开长房间只挂尾部 30 条，上滑扩窗；
//   · 淘汰第 5 个房间不会误清当前活跃房间。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/screens/home_shell.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/md_text.dart';
import 'package:shared_preferences/shared_preferences.dart';

Room _room(String id, String name) =>
    Room(id: id, name: name, kind: 'dm', botIds: const [], lastMessageAt: 1);

/// 200 条带 Markdown 的消息 —— 解析成本就是我们要省掉的那部分。
List<Msg> _history(String roomId, {int count = 200}) {
  return List.generate(count, (i) {
    return Msg(
      id: '$roomId-m$i',
      roomId: roomId,
      authorType: i.isEven ? 'user' : 'bot',
      authorId: i.isEven ? null : 'b1',
      authorName: i.isEven ? '我' : '助手',
      text: '消息 $i\n\n**第 $i 条**：这里是一段带格式的说明文字，用来放大解析成本。',
      status: 'done',
      createdAt: (i + 1) * 1000,
    );
  });
}

class _PerfState extends AppState {
  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> loadSummaries({bool force = false}) async {}

  void replace(String roomId, List<Msg> list) {
    messages[roomId] = list;
    notifyListeners();
  }
}

Finder _slot(String roomId) => find.byWidgetPredicate(
  (widget) => widget is ChatScreen && widget.key == ValueKey(roomId),
  skipOffstage: false,
);

ListView _listOf(WidgetTester tester, String roomId) {
  return tester.widget<ListView>(
    find
        .descendant(of: _slot(roomId), matching: find.byType(ListView))
        .first,
  );
}

ScrollController _scrollOf(WidgetTester tester, String roomId) =>
    _listOf(tester, roomId).controller!;

Future<void> _settle(WidgetTester tester, [int frames = 25]) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 16));
  }
}

Future<_PerfState> _mount(
  WidgetTester tester, {
  required List<Room> rooms,
  required String initialRoomId,
  int count = 200,
}) async {
  tester.view.physicalSize = const Size(1600, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  final state = _PerfState()
    ..rooms = rooms
    ..bots = [Bot(id: 'b1', name: '助手', role: 'main')];
  for (final room in rooms) {
    state.messages[room.id] = _history(room.id, count: count);
  }
  addTearDown(state.dispose);

  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(home: HomeShell(initialRoomId: initialRoomId)),
      ),
    ),
  );
  await _settle(tester);
  return state;
}

void main() {
  setUp(() {
    BlobAvatar.animationsEnabled = false;
    SharedPreferences.setMockInitialValues({});
  });
  tearDown(() => BlobAvatar.animationsEnabled = true);

  testWidgets('★ 两个长群来回切：ChatScreen 不重建、滚动位置保留', (tester) async {
    final state = await _mount(
      tester,
      rooms: [_room('r1', '甲群'), _room('r2', '乙群')],
      initialRoomId: 'r1',
    );

    final before = tester.state<State>(_slot('r1'));
    final scroll = _scrollOf(tester, 'r1');
    scroll.jumpTo(scroll.position.maxScrollExtent - 420);
    await _settle(tester, 6);
    final offset = scroll.position.pixels;

    await tester.tap(find.text('乙群').last);
    await _settle(tester);

    expect(_slot('r1'), findsOneWidget, reason: '切走的房间要留在保活栈里');
    expect(
      identical(tester.state<State>(_slot('r1')), before),
      isTrue,
      reason: '保活命中时不能 dispose/重建 ChatScreen',
    );
    expect(state.activeRoomId, 'r2');

    await tester.tap(find.text('甲群').last);
    await _settle(tester);

    expect(state.activeRoomId, 'r1');
    expect(
      _scrollOf(tester, 'r1').position.pixels,
      closeTo(offset, 0.5),
      reason: '切回来滚动位置要保留',
    );
  });

  testWidgets('★ 隐藏房间 0 rebuild / 0 Ticker，活跃房间收消息也不抢焦点', (tester) async {
    final state = await _mount(
      tester,
      rooms: [_room('r1', '甲群'), _room('r2', '乙群')],
      initialRoomId: 'r1',
    );

    await tester.tap(find.text('乙群').last);
    await _settle(tester);

    var hiddenBuilds = 0;
    debugOnRebuildDirtyWidget = (element, builtOnce) {
      final widget = element.widget;
      if (widget is ChatScreen && widget.key == const ValueKey('r1')) {
        hiddenBuilds++;
      }
    };
    addTearDown(() => debugOnRebuildDirtyWidget = null);

    // 活跃房间持续来新消息（真实场景：另一个群在流式输出）
    for (var i = 0; i < 3; i++) {
      state.replace('r2', [
        ...state.messages['r2']!,
        Msg(
          id: 'r2-live-$i',
          roomId: 'r2',
          authorType: 'bot',
          authorId: 'b1',
          authorName: '助手',
          text: '流式新增 $i',
          status: 'streaming',
          createdAt: 900000 + i,
        ),
      ]);
      await _settle(tester, 2);
    }

    expect(hiddenBuilds, 0, reason: '隐藏房间不该跟着重建');

    final hiddenContext = tester.element(_slot('r1'));
    expect(
      TickerMode.valuesOf(hiddenContext).enabled,
      isFalse,
      reason: '隐藏房间必须 0 Ticker',
    );
    expect(state.activeRoomId, 'r2', reason: '隐藏房间不能抢 activeRoomId');
  });

  testWidgets('★ 冷开 200 条只挂尾部窗口，上滑扩窗', (tester) async {
    await _mount(
      tester,
      rooms: [_room('r1', '甲群')],
      initialRoomId: 'r1',
    );

    expect(
      find.text('消息 199', findRichText: true),
      findsOneWidget,
      reason: '尾部最新一条要在屏幕上',
    );
    expect(
      find.text('消息 0', findRichText: true),
      findsNothing,
      reason: '200 条历史不该一次性全挂',
    );
    final mounted = find.byType(MdText, skipOffstage: false).evaluate().length;
    expect(mounted, lessThanOrEqualTo(36), reason: '首屏只挂尾部 30 条左右');

    // 往上翻（拖动手势会带 dragDetails，才会触发扩窗）
    final list = find.descendant(
      of: _slot('r1'),
      matching: find.byType(ListView),
    );
    for (var i = 0; i < 8; i++) {
      await tester.drag(list.first, const Offset(0, 600));
      await _settle(tester, 3);
      final pixels = _scrollOf(tester, 'r1').position.pixels;
      if (pixels > 3000) break; // 扩窗把偏移整体推下去了（+新增历史的高度）
    }

    // 扩到窗口起点后，滚到最顶看到的是更早的历史（没扩窗时这里是 170）
    _scrollOf(tester, 'r1').jumpTo(0);
    await _settle(tester, 4);
    expect(
      find.text('消息 130', findRichText: true),
      findsWidgets,
      reason: '上滑到顶附近要往前扩 40 条（170 → 130）',
    );
  });

  testWidgets('★ 清空会话再追加新消息：不白屏（窗口下标复位）', (tester) async {
    final state = await _mount(
      tester,
      rooms: [_room('r1', '甲群')],
      initialRoomId: 'r1',
    );
    expect(find.text('消息 199', findRichText: true), findsOneWidget);

    // 开启新会话 = 消息被清空
    state.replace('r1', const <Msg>[]);
    await _settle(tester, 4);

    Msg fresh(int i) => Msg(
      id: 'r1-new-$i',
      roomId: 'r1',
      authorType: 'bot',
      authorId: 'b1',
      authorName: '助手',
      text: '新消息 $i',
      status: 'done',
      createdAt: 900000 + i,
    );
    state.replace('r1', [fresh(0), fresh(1)]);
    await _settle(tester, 6);

    expect(
      find.text('新消息 0', findRichText: true),
      findsOneWidget,
      reason: '窗口下标没复位会算成 childCount 0 → 整片白屏',
    );
    expect(find.text('新消息 1', findRichText: true), findsOneWidget);
  });
  testWidgets('★ 淘汰第 5 个房间时，不误清当前活跃房间的 activeRoomId', (tester) async {
    final state = await _mount(
      tester,
      rooms: [
        _room('r1', '一号'),
        _room('r2', '二号'),
        _room('r3', '三号'),
        _room('r4', '四号'),
        _room('r5', '五号'),
      ],
      initialRoomId: 'r1',
      count: 60,
    );

    for (final name in ['二号', '三号', '四号', '五号']) {
      await tester.tap(find.text(name).last);
      await _settle(tester);
    }

    expect(state.activeRoomId, 'r5', reason: '淘汰旧房间不能把活跃房间清空');
    expect(_slot('r5'), findsOneWidget);
    expect(_slot('r1'), findsNothing, reason: '第 5 个房间进来时最旧的被淘汰');
  });
}
