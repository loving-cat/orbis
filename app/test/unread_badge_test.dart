// Phase 3：未读数单一真源 / 数字胶囊 / 桌面角标 / 手机前台提醒。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/badge_summary.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/mobile_alert.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/rooms_screen.dart';
import 'package:pi_bot/taskbar_badge.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/mobile_alert_popup.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _roomId = 'r_unread';

Room _room({
  String id = _roomId,
  String name = '未读群',
  int unreadCount = 0,
  bool unread = false,
  bool hidden = false,
  int? lastReadAt,
}) => Room(
  id: id,
  name: name,
  kind: 'group',
  botIds: const ['b1'],
  leadBotId: 'b1',
  lastMessageAt: 1,
  unreadCount: unreadCount,
  unread: unread,
  hidden: hidden,
  lastReadAt: lastReadAt,
);

/// 故意只实现 /api/state：验证「房间从未加载消息」时角标仍用服务端清单。
class _StateApi extends Api {
  _StateApi({required this.pendingApprovalIds}) : super('http://127.0.0.1:1', 't');

  final List<String> pendingApprovalIds;

  @override
  Future<Map<String, dynamic>> get(
    String path, {
    Map<String, String>? query,
  }) async {
    if (path == '/api/state') {
      return {'rooms': const [], 'pendingApprovalIds': pendingApprovalIds};
    }
    return const {};
  }

  @override
  Future<void> markRoomRead(String roomId, {int? readAt}) async {}
}

class _BadgeState extends AppState {
  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> loadSummaries({bool force = false}) async {}
}

void main() {
  setUp(() {
    BlobAvatar.animationsEnabled = false;
    SharedPreferences.setMockInitialValues({});
    TaskbarBadge.resetForTest();
  });
  tearDown(() {
    TaskbarBadge.debugHandler = null;
    BlobAvatar.animationsEnabled = true;
  });

  group('纯逻辑', () {
    test('formatBadgeCount：0 空 / 1 / 99 / 100 → 99+', () {
      expect(formatBadgeCount(0), '');
      expect(formatBadgeCount(-3), '');
      expect(formatBadgeCount(1), '1');
      expect(formatBadgeCount(99), '99');
      expect(formatBadgeCount(100), '99+');
    });

    test('computeBadgeSummary：只累加未隐藏房间，urgent 单独算', () {
      final summary = computeBadgeSummary(
        rooms: [
          _room(id: 'a', unreadCount: 3),
          _room(id: 'b', unread: true),
          _room(id: 'c', unreadCount: 5, hidden: true),
          _room(id: 'd'),
        ],
        pendingApprovals: 2,
        pendingAttentionTasks: 1,
      );
      expect(summary.unreadMessages, 4);
      expect(summary.urgentCount, 3);
      expect(summary.total, 7);
      expect(summary.hasUrgent, isTrue);
      expect(
        summary,
        const BadgeSummary(
          unreadMessages: 4,
          pendingApprovals: 2,
          pendingAttentionTasks: 1,
        ),
      );
    });

    test('Room.effectiveUnreadCount：条数优先，手动未读至少 1', () {
      expect(_room(unreadCount: 5).effectiveUnreadCount, 5);
      expect(_room(unread: true).effectiveUnreadCount, 1);
      expect(_room().hasUnread, isFalse);
    });
  });

  group('AppState', () {
    test('msg.done 非当前房间累加未读，同一 id 不重复累加', () {
      final state = _BadgeState()
        ..rooms = [_room(lastReadAt: 50)]
        ..bots = [Bot(id: 'b1', name: '助手', role: 'main')];
      addTearDown(state.dispose);

      state.handleFrameForTest({
        't': 'msg.done',
        'msg': {
          'id': 'm1',
          'roomId': _roomId,
          'authorType': 'bot',
          'authorId': 'b1',
          'authorName': '助手',
          'text': '做完了',
          'status': 'done',
          'createdAt': 100,
        },
      });
      expect(state.rooms.first.unreadCount, 1);
      // 同一条再 done 一次（服务端重推/更新时间）不能变 2
      state.handleFrameForTest({
        't': 'msg.updated',
        'msg': {
          'id': 'm1',
          'roomId': _roomId,
          'authorType': 'bot',
          'authorId': 'b1',
          'authorName': '助手',
          'text': '做完了（补一句）',
          'status': 'done',
          'createdAt': 100,
        },
      });
      expect(state.rooms.first.unreadCount, 1);
    });

    test('room.read：清零并推进 lastReadAt', () {
      final state = _BadgeState()..rooms = [_room(unreadCount: 4, lastReadAt: 10)];
      addTearDown(state.dispose);
      state.handleFrameForTest({
        't': 'room.read',
        'roomId': _roomId,
        'lastReadAt': 999,
        'unreadCount': 0,
      });
      expect(state.rooms.first.unreadCount, 0);
      expect(state.rooms.first.unread, isFalse);
      expect(state.rooms.first.lastReadAt, 999);
    });

    test('跨端：电脑上看过（room.read）之后才说完的回复，按 doneAt 计 1 条未读', () async {
      final state = _BadgeState()
        ..rooms = [_room(lastReadAt: 50)]
        ..bots = [Bot(id: 'b1', name: '助手', role: 'main')];
      addTearDown(state.dispose);
      Map<String, dynamic> reply(String status, {int? doneAt}) => {
        'id': 'm_long',
        'roomId': _roomId,
        'authorType': 'bot',
        'authorId': 'b1',
        'authorName': '助手',
        'text': status == 'done' ? '长任务跑完了' : '',
        'status': status,
        'createdAt': 100,
        if (doneAt != null) 'doneAt': doneAt,
      };
      // 开跑：占位气泡 createdAt = 100
      state.handleFrameForTest({'t': 'msg.new', 'msg': reply('streaming')});
      // 用户在电脑上看了一眼：已读位同步到 200（越过了占位气泡的 createdAt）
      state.handleFrameForTest({
        't': 'room.read',
        'roomId': _roomId,
        'lastReadAt': 200,
        'unreadCount': 0,
      });
      expect(state.rooms.first.unreadCount, 0);
      // 300 才说完：手机上必须计 1 条未读
      state.handleFrameForTest({'t': 'msg.done', 'msg': reply('done', doneAt: 300)});
      expect(state.rooms.first.unreadCount, 1);
      await state.markRoomRead(_roomId);
      expect(state.rooms.first.unreadCount, 0);
    });

    test('老服务端没下发 doneAt：回落 createdAt（已读之前开跑的不计）', () {
      final state = _BadgeState()
        ..rooms = [_room(lastReadAt: 200)]
        ..bots = [Bot(id: 'b1', name: '助手', role: 'main')];
      addTearDown(state.dispose);
      state.handleFrameForTest({
        't': 'msg.done',
        'msg': {
          'id': 'm_old',
          'roomId': _roomId,
          'authorType': 'bot',
          'authorId': 'b1',
          'authorName': '助手',
          'text': '老版本的回复',
          'status': 'done',
          'createdAt': 100,
        },
      });
      expect(state.rooms.first.unreadCount, 0);
    });

    test('markRoomRead：乐观清零 + 下发角标', () async {
      final calls = <(int, bool)>[];
      TaskbarBadge.debugHandler = (count, urgent) async {
        calls.add((count, urgent));
      };
      final state = _BadgeState()..rooms = [_room(unreadCount: 2)];
      addTearDown(state.dispose);
      await state.markRoomRead(_roomId);
      expect(state.rooms.first.unreadCount, 0);
      expect(state.rooms.first.hasUnread, isFalse);
      expect(calls.isNotEmpty, isTrue, reason: '角标要跟着下发给原生');
    });

    test('房间回复 + 审批 → badgeSummary 累加且 urgent 生效', () {
      final state = _BadgeState()
        ..rooms = [_room(unreadCount: 2)];
      addTearDown(state.dispose);
      state.messages[_roomId] = [
        Msg(
          id: 'ap1',
          roomId: _roomId,
          authorType: 'bot',
          authorId: 'b1',
          authorName: '助手',
          text: '想执行：rm -rf',
          status: 'done',
          createdAt: 200,
          kind: 'approval',
          meta: {'approvalId': 'a1'},
        ),
      ];
      expect(state.badgeSummary.unreadMessages, 2);
      expect(state.badgeSummary.pendingApprovals, 1);
      expect(state.badgeSummary.hasUrgent, isTrue);
      expect(state.badgeSummary.total, 3);
    });
  });

  group('事件回归', () {
    test('room.created 会 fall-through 到 room.updated，把新房间加进列表', () {
      final state = _BadgeState()..rooms = [_room(id: 'r_old', name: '旧群')];
      addTearDown(state.dispose);
      state.handleFrameForTest({
        't': 'room.created',
        'room': {
          'id': 'r_new',
          'name': '新群',
          'kind': 'group',
          'botIds': ['b1'],
          'leadBotId': 'b1',
          'lastMessageAt': 5,
        },
      });
      expect(state.rooms.map((r) => r.id), contains('r_new'));
      expect(state.rooms.firstWhere((r) => r.id == 'r_new').name, '新群');
    });

    test('msg.new 的审批卡（status=done）要计未读并强提醒；msg.updated 不重复', () {
      final state = _BadgeState()
        ..rooms = [_room(lastReadAt: 50)]
        ..bots = [Bot(id: 'b1', name: '助手', role: 'main')];
      addTearDown(state.dispose);

      final approval = {
        'id': 'ap1',
        'roomId': _roomId,
        'authorType': 'bot',
        'authorId': 'b1',
        'authorName': '助手',
        'text': '想执行：rm -rf build',
        'status': 'done',
        'kind': 'approval',
        'createdAt': 100,
        'meta': {'approvalId': 'a1', 'decision': 'pending'},
      };
      state.handleFrameForTest({'t': 'msg.new', 'msg': approval});
      expect(state.rooms.first.unreadCount, 1, reason: '终态卡也算一条未读');
      expect(state.activeMobileAlert.value?.urgent, isTrue);
      expect(state.activeMobileAlert.value?.roomId, _roomId);

      // 同一张卡被修订（状态/正文变化）不能再来一次
      state.handleFrameForTest({
        't': 'msg.updated',
        'msg': {...approval, 'text': '想执行：rm -rf build（已补充说明）'},
      });
      expect(state.rooms.first.unreadCount, 1, reason: 'msg.updated 不该重复计未读');
    });

    test('approval.created/decided 实时增减权威待审批数（房间未加载也生效）', () async {
      final state = _BadgeState()
        ..api = _StateApi(pendingApprovalIds: ['a1', 'a2'])
        ..rooms = [_room()];
      addTearDown(state.dispose);
      await state.refresh();
      expect(state.badgeSummary.pendingApprovals, 2);

      state.handleFrameForTest({
        't': 'approval.created',
        'approval': {'id': 'a3', 'roomId': 'r_never_loaded', 'status': 'pending'},
      });
      expect(state.badgeSummary.pendingApprovals, 3);

      state.handleFrameForTest({
        't': 'approval.decided',
        'approval': {'id': 'a1', 'roomId': 'r_never_loaded', 'status': 'approved'},
      });
      expect(state.badgeSummary.pendingApprovals, 2);
    });
  });

  group('RoomsScreen 数字胶囊', () {
    testWidgets('显示未读条数，超过 99 截断为 99+', (tester) async {
      tester.view.physicalSize = const Size(900, 700);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final state = _BadgeState()
        ..rooms = [
          _room(id: 'r1', name: '甲群', unreadCount: 3),
          _room(id: 'r2', name: '乙群', unreadCount: 120),
        ]
        ..bots = [Bot(id: 'b1', name: '助手', role: 'main')];
      addTearDown(state.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: MaterialApp(home: RoomsScreen()),
          ),
        ),
      );
      await tester.pump(const Duration(milliseconds: 200));

      expect(find.byKey(const ValueKey('unread-r1')), findsOneWidget);
      expect(find.text('3'), findsWidgets);
      expect(find.text('99+'), findsOneWidget);
    });
  });

  group('MobileAlertBanner', () {
    Widget banner(AppState state, {bool forceMobile = true}) {
      return AppScope(
        state: state,
        child: L10n(
          controller: LocaleController(),
          child: MaterialApp(
            home: MobileAlertBanner(
              forceMobile: forceMobile,
              child: const Scaffold(body: Text('页面')),
            ),
          ),
        ),
      );
    }

    testWidgets('前台收到其它房间回复 → 弹卡；点关闭不留 pending timer', (tester) async {
      final state = _BadgeState()..rooms = [_room()];
      addTearDown(state.dispose);
      await tester.pumpWidget(banner(state));
      state.activeMobileAlert.value = MobileAlert(
        id: 'a1',
        roomId: _roomId,
        title: '助手',
        body: '做完了',
        urgent: false,
        at: DateTime.now(),
      );
      await tester.pump();
      expect(find.text('助手'), findsOneWidget);
      expect(find.text('做完了'), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('mobile-alert-close')));
      await tester.pump();
      expect(find.text('助手'), findsNothing);
      expect(state.activeMobileAlert.value, isNull);
    });

    testWidgets('紧急审批 → 更醒目 + 点击跳房间并关闭', (tester) async {
      final state = _BadgeState()..rooms = [_room()];
      addTearDown(state.dispose);
      await tester.pumpWidget(banner(state));
      state.activeMobileAlert.value = MobileAlert(
        id: 'a2',
        roomId: _roomId,
        title: '需要你拍板',
        body: '批准删除？',
        urgent: true,
        at: DateTime.now(),
      );
      await tester.pump();
      expect(find.text('需要你拍板'), findsOneWidget);
      expect(find.text('需拍板'), findsOneWidget);

      await tester.tap(find.text('批准删除？'));
      await tester.pump();
      expect(state.takePendingRoom(), _roomId, reason: '点击要跳到对应房间');
      expect(find.text('需要你拍板'), findsNothing);
    });

    testWidgets('非移动端（forceMobile: false）不渲染浮层', (tester) async {
      final state = _BadgeState()..rooms = [_room()];
      addTearDown(state.dispose);
      await tester.pumpWidget(banner(state, forceMobile: false));
      state.activeMobileAlert.value = MobileAlert(
        id: 'a3',
        roomId: _roomId,
        title: '助手',
        body: '做完了',
        urgent: false,
        at: DateTime.now(),
      );
      await tester.pump();
      expect(find.text('助手'), findsNothing);
    });
  });
}
