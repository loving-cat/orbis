// 右侧面板：整块可滚 + 常显滑动条 + 矮窗口也能看到「记忆摘要」。
//
// 回归点（实机反馈）：窗口一矮，顶部头像区 + 任务区把下面四个页签挤没；
// 记忆页签以前是裸 Column，根本滚不动 —— 永远看不到最下面的摘要卡片。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/memory_requests.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/room_panel.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _longSummary = '一、偏好与要求：用户要求所有回复先说结论，再给依据。\n'
    '二、项目背景：这是一个多智能体协作的桌面端应用，群聊里有负责人和若干成员。\n'
    '三、最近进展：自然群聊已上线，正在修「忙头像常驻 Ticker」和面板滚动问题。\n'
    '四、注意：不要把中间过程念白发到群里，想好了再说。';

Room groupRoom() => Room(
  id: 'r-group',
  name: '测试部门',
  kind: 'group',
  botIds: const ['b1', 'b2', 'b3', 'b4', 'b5'],
  botNames: const ['小一', '小二', '小三', '小四', '小五'],
  leadBotId: 'b1',
  leadName: '小一',
);

class _State extends AppState {
  _State() {
    bots = [
      for (var i = 1; i <= 5; i++)
        Bot(id: 'b$i', name: '小$i', persona: '测试'),
    ];
    rooms = [groupRoom()];
  }

  @override
  Future<void> bootLocalServer({bool manual = false}) async {}

  @override
  Future<void> connectLocal({String? url}) async {}

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<MemorySummary?> loadMemory(String roomId, {String? botId}) async =>
      MemorySummary(
        notes: _longSummary,
        summary: _longSummary,
        at: DateTime.now().millisecondsSinceEpoch - 3600 * 1000,
        count: 12,
      );

  @override
  Future<MemorySummary?> refreshMemory(
    String roomId, {
    String? botId,
    bool incremental = false,
  }) async =>
      loadMemory(roomId, botId: botId);
}

Future<void> pumpPanel(
  WidgetTester tester,
  AppState state, {
  double width = 420,
  double height = 460,
}) async {
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: width,
              height: height,
              child: RoomPanel(room: groupRoom()),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('★ 矮窗口打开「记忆」：整块可滚、常显滑条，滚到底能点摘要卡', (tester) async {
    final state = _State();
    addTearDown(state.dispose);
    await pumpPanel(tester, state);

    await tester.tap(find.text('记忆'));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull, reason: '矮窗口不该有 RenderFlex overflow');

    final scroller = find.byKey(const ValueKey('room-panel-scroll'));
    expect(scroller, findsOneWidget, reason: '面板必须用统一滚动容器');
    final view = tester.widget<SingleChildScrollView>(scroller);

    // 常显滑动条（thumbVisibility 必须有 controller，否则会断言失败）
    expect(find.byType(Scrollbar), findsWidgets);
    final bar = tester.widget<Scrollbar>(
      find.ancestor(of: scroller, matching: find.byType(Scrollbar)).first,
    );
    expect(bar.thumbVisibility, isTrue);
    expect(view.controller, isNotNull);

    // 420×460 下内容必须真的超出可视区，否则这条用例什么也没验证
    expect(
      view.controller!.position.maxScrollExtent,
      greaterThan(0),
      reason: '内容比窗口高，面板必须能滚',
    );

    await tester.drag(scroller, const Offset(0, -260));
    await tester.pumpAndSettle();
    expect(view.controller!.offset, greaterThan(0), reason: '拖动后要真的滚动');

    // 滚到底能看到摘要卡片；点一下「查看全文」会打开全文弹窗
    final viewFull = find.text(
      L10n.of(tester.element(scroller)).t('room.viewFull'),
    );
    expect(viewFull, findsOneWidget);
    final rect = tester.getRect(viewFull);
    expect(rect.top, greaterThanOrEqualTo(0));
    expect(rect.bottom, lessThanOrEqualTo(460), reason: '摘要卡片要进入可视区');

    await tester.tap(viewFull);
    await tester.pumpAndSettle();
    expect(find.byType(Dialog), findsOneWidget, reason: '点卡片要看得到全文');
    expect(find.textContaining('一、偏好与要求'), findsWidgets);
  });

  testWidgets('切换页签回到顶部，不把上一页的滚动位置带过去', (tester) async {
    final state = _State();
    addTearDown(state.dispose);
    await pumpPanel(tester, state);

    await tester.tap(find.text('记忆'));
    await tester.pumpAndSettle();
    final scroller = find.byKey(const ValueKey('room-panel-scroll'));
    final view = tester.widget<SingleChildScrollView>(scroller);
    await tester.drag(scroller, const Offset(0, -200));
    await tester.pumpAndSettle();
    expect(view.controller!.offset, greaterThan(0));

    await tester.tap(find.text('详情'));
    await tester.pumpAndSettle();
    expect(view.controller!.offset, 0, reason: '换页签要回到顶部');
  });
}
