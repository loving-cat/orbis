import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/rooms_screen.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';

class _State extends AppState {
  final opened = <String>[];
  final read = <String>[];
  final created = <String>[];
  final edits = <String>[];

  @override
  Future<void> updateRoom(String roomId, Map<String, dynamic> patch) async {
    if (patch['hidden'] == false) edits.add(roomId);
  }

  void refreshList() => notifyListeners();

  @override
  Future<void> markRoomRead(String roomId) async => read.add(roomId);

  @override
  Future<Room?> ensureDm(String botId) async {
    created.add(botId);
    return Room(id: 'restored', name: 'Ari', kind: 'dm', botIds: [botId]);
  }
}

void main() {
  late _State state;
  late Room mainRoom;
  late Room userPin;
  late Room team;
  setUp(() {
    BlobAvatar.animationsEnabled = false;
    mainRoom = Room(id: 'mine', name: 'Ari', kind: 'dm', botIds: ['primary']);
    userPin = Room(
      id: 'priority',
      name: '优先处理',
      kind: 'dm',
      botIds: ['peer'],
      pinned: true,
      lastMessageAt: 500,
    );
    team = Room(
      id: 'team',
      name: '团队会话',
      kind: 'group',
      botIds: ['primary', 'peer'],
      lastMessageAt: 300,
    );
    state = _State()
      ..link = LinkState.online
      ..bots = [
        Bot(id: 'peer', name: userPin.name),
        Bot(id: 'primary', name: 'Ari', role: 'main'),
      ]
      ..rooms = [userPin, team, mainRoom];
  });
  tearDown(() {
    state.dispose();
    BlobAvatar.animationsEnabled = true;
  });

  Future<void> show(WidgetTester t, {bool embedded = false}) async {
    t.view.devicePixelRatio = 1;
    t.view.physicalSize = const Size(390, 844);
    addTearDown(t.view.reset);
    await t.pumpWidget(
      AppScope(
        state: state,
        child: L10n(
          controller: LocaleController(),
          child: MaterialApp(
            home: RoomsScreen(
              embedded: embedded,
              onSelect: (r) => state.opened.add(r.id),
            ),
          ),
        ),
      ),
    );
    await t.pump();
  }

  final main = find.byWidgetPredicate((w) => w is Text && w.data == 'Ari');
  final tab = find.byKey(const ValueKey('rooms-tab-all'));

  testWidgets('手机主控在筛选栏下第一行，随列表滚动，重排仍优先且点击更新已读', (t) async {
    state.rooms.addAll(
      List.generate(
        30,
        (i) => Room(id: 'd$i', name: '会话$i', kind: 'dm', botIds: ['peer']),
      ),
    );
    mainRoom.unreadCount = 3;
    await show(t);
    final top = t.getTopLeft(main).dy;
    final filters = t.getTopLeft(tab).dy;
    expect(t.getBottomLeft(find.text('任务看板')).dy, lessThan(filters));
    expect(top, greaterThan(t.getBottomLeft(tab).dy));
    expect(find.ancestor(of: main, matching: find.byType(ListView)), findsOneWidget);
    expect(top, lessThan(t.getTopLeft(find.text(userPin.name)).dy));
    expect(state.rooms.first, same(userPin));
    expect(find.byKey(const ValueKey('unread-mine')), findsOneWidget);
    expect(find.byKey(const ValueKey('pin-priority')), findsOneWidget);
    final list = find.byType(ListView).first;
    await t.drag(list, const Offset(0, -64));
    await t.pumpAndSettle();
    expect(t.getTopLeft(main).dy, lessThan(top));
    expect(t.getTopLeft(main).dy - t.getTopLeft(tab).dy, closeTo(top - filters, .01));
    await t.drag(list, const Offset(0, -640));
    await t.pumpAndSettle();
    expect(main.hitTestable(), findsNothing);
    await t.drag(list, const Offset(0, 1000));
    await t.pumpAndSettle();
    expect(t.getTopLeft(main).dy, top);
    state.handleFrameForTest({
      't': 'room.updated',
      'room': {
        'id': 'team',
        'kind': 'group',
        'name': '新团队',
        'botIds': ['primary', 'peer'],
        'lastMessageAt': 999,
        'pinned': true,
      },
    });
    await t.pump();
    expect(t.getTopLeft(main).dy, top);
    state.rooms = [team, mainRoom, userPin]; // 模拟重连后的全量快照
    state.refreshList();
    await t.pump();
    expect(t.getTopLeft(main).dy, top);
    await t.tap(main);
    expect(state.opened, ['mine']);
    expect(state.read, ['mine']);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('筛选与搜索仅在匹配时将主控放在首行，只有主控时列表不为空', (t) async {
    await show(t);
    for (final token in ['groups', 'bots', 'pending', 'all']) {
      await t.tap(find.byKey(ValueKey('rooms-tab-$token')));
      await t.pumpAndSettle();
      if (token == 'bots' || token == 'all') {
        expect(main, findsOneWidget);
        expect(t.getTopLeft(main).dy, lessThan(t.getTopLeft(find.text(userPin.name)).dy));
      } else {
        expect(main, findsNothing);
      }
      if (token == 'groups') expect(find.text(team.name), findsOneWidget);
      if (token == 'pending') expect(find.text('没有待处理的事项'), findsOneWidget);
    }
    await t.tap(find.byIcon(LucideIcons.search));
    await t.pumpAndSettle();
    await t.enterText(find.byType(TextField), '没有匹配项');
    await t.pumpAndSettle();
    expect(main, findsNothing);
    expect(find.text('没找到「没有匹配项」'), findsOneWidget);
    await t.enterText(find.byType(TextField), 'Ari');
    await t.pumpAndSettle();
    expect(main, findsOneWidget);
    expect(find.text('没找到「Ari」'), findsNothing);
    await t.tap(find.byIcon(LucideIcons.x));
    state.rooms = [mainRoom];
    state.refreshList();
    await t.pumpAndSettle();
    expect(main, findsOneWidget);
    expect(find.text('还没有会话'), findsNothing);
    expect(tab, findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.iOS));

  testWidgets('主控专属待处理与忙碌状态不重复，待处理已清时按正常空态显示', (t) async {
    final approval = Msg(
      id: 'action',
      roomId: 'mine',
      authorType: 'bot',
      authorId: 'primary',
      authorName: 'Ari',
      text: '请确认',
      kind: 'approval',
      status: 'done',
      createdAt: 30,
      meta: {'approvalId': 'ap-1', 'summary': '确认操作'},
    );
    state.messages['mine'] = [approval];
    await show(t);
    await t.tap(find.byKey(const ValueKey('rooms-tab-pending')));
    await t.pumpAndSettle();
    expect(main, findsOneWidget);
    expect(find.byKey(const ValueKey('pending-mine')), findsOneWidget);
    expect(find.byKey(const ValueKey('rooms-pending-count')), findsOneWidget);
    expect(find.text('没有待处理的事项'), findsNothing);
    approval.meta!['decision'] = 'allow';
    state.typing['mine'] = true;
    state.refreshList();
    await t.pump();
    expect(find.byKey(const ValueKey('pending-mine')), findsNothing);
    expect(find.text('没有待处理的事项'), findsOneWidget);
    expect(main, findsNothing);
    await t.tap(tab);
    await t.pump();
    expect(find.text('正在干活…'), findsOneWidget);
    expect(main, findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('手机隐藏主控时保留安全入口但不展示预览，缺失私聊只在点按时补建', (t) async {
    state.rooms = [
      Room(
        id: 'hidden',
        kind: 'dm',
        name: 'Ari',
        botIds: ['primary'],
        topic: '隐藏的消息',
        hidden: true,
      ),
    ];
    await show(t);
    expect(main, findsOneWidget);
    expect(t.getTopLeft(main).dy, greaterThan(t.getBottomLeft(tab).dy));
    expect(find.textContaining('隐藏的消息'), findsNothing);
    await t.tap(main);
    expect(state.opened, ['hidden']);
    expect(state.edits, isEmpty);
    await t.tap(find.byTooltip('取消隐藏'));
    expect(state.edits, ['hidden']);
    state.rooms = [team];
    state.refreshList();
    await t.pumpAndSettle();
    expect(main, findsOneWidget);
    expect(state.created, isEmpty);
    expect(t.getTopLeft(main).dy, greaterThan(t.getBottomLeft(tab).dy));
    expect(t.getTopLeft(main).dy, lessThan(t.getTopLeft(find.text(team.name)).dy));
    await t.tap(main);
    await t.pumpAndSettle();
    expect(state.created, ['primary']);
    expect(state.opened, ['hidden', 'restored']);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('非主控成员不可冒充，手机长按主控行不提供无效取消置顶或隐藏', (t) async {
    await show(t);
    await t.longPress(main);
    await t.pumpAndSettle();
    expect(find.text('置顶'), findsNothing);
    expect(find.text('取消置顶'), findsNothing);
    expect(find.text('从侧边栏隐藏'), findsNothing);
    expect(find.text('标为未读'), findsOneWidget);
    expect(find.text('删除这个对话'), findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('普通成员即使是花名册首项也不固定', (t) async {
    state.bots.removeLast();
    state.rooms = [userPin];
    await show(t);
    expect(
      t.getTopLeft(find.text(userPin.name)).dy,
      greaterThan(t.getTopLeft(tab).dy),
    );
    expect(main, findsNothing);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('桌面侧栏继续使用原会话排序和筛选规则', (t) async {
    await show(t, embedded: true);
    expect(
      t.getTopLeft(main).dy,
      greaterThan(t.getTopLeft(find.text(userPin.name)).dy),
    );
    await t.tap(find.byKey(const ValueKey('rooms-tab-groups')));
    await t.pumpAndSettle();
    expect(main, findsNothing);
    expect(find.text(team.name), findsOneWidget);
  }, variant: TargetPlatformVariant.only(TargetPlatform.windows));
}
