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

    test('群内中间协作（groupInternal）不算未读也不弹强提醒；收尾汇报与决策卡正常算气泡', () {
      final state = _BadgeState()
        ..rooms = [_room(lastReadAt: 50)]
        ..bots = [
          Bot(id: 'b1', name: '负责人', role: 'dept'),
          Bot(id: 'b2', name: '开发成员', role: 'dept'),
        ]
        ..foreground = true;
      addTearDown(state.dispose);

      // 中间成员互相讨论 / 派活：有 groupInternal，绝不能加未读或弹前台卡
      state.handleFrameForTest({
        't': 'msg.done',
        'msg': {
          'id': 'm_internal',
          'roomId': _roomId,
          'authorType': 'bot',
          'authorId': 'b2',
          'authorName': '开发成员',
          'text': '已跑完第 4 章测试，@负责人 请审阅',
          'status': 'done',
          'createdAt': 100,
          'doneAt': 120,
          'meta': {'groupInternal': true},
        },
      });
      expect(state.rooms.first.unreadCount, 0, reason: '群内中间讨论不该加未读气泡');
      expect(state.activeMobileAlert.value, isNull, reason: '群内中间讨论不该弹强提醒');

      // 整个团队完成后的收尾汇报（groupClosing）：必须加未读并提醒
      state.handleFrameForTest({
        't': 'msg.done',
        'msg': {
          'id': 'm_closing',
          'roomId': _roomId,
          'authorType': 'bot',
          'authorId': 'b1',
          'authorName': '负责人',
          'text': '团队已全部完成并验收通过。',
          'status': 'done',
          'createdAt': 200,
          'doneAt': 220,
          'meta': {'groupClosing': true},
        },
      });
      expect(state.rooms.first.unreadCount, 1, reason: '团队收尾汇报必须算 1 条未读');
      expect(state.activeMobileAlert.value?.id, 'm_closing');
      expect(state.activeMobileAlert.value?.urgent, isFalse);

      // 中途需要人做决定（approval / ask / confirmation）：即使带 groupInternal 也必须算未读并强提醒
      state.handleFrameForTest({
        't': 'msg.new',
        'msg': {
          'id': 'm_decide',
          'roomId': _roomId,
          'authorType': 'bot',
          'authorId': 'b2',
          'authorName': '开发成员',
          'kind': 'ask',
          'text': '是否跳过未发布章节？',
          'status': 'done',
          'createdAt': 300,
          'meta': {'groupInternal': true},
        },
      });
      expect(state.rooms.first.unreadCount, 2);
      expect(state.activeMobileAlert.value?.id, 'm_decide');
      expect(state.activeMobileAlert.value?.urgent, isTrue);
    });

    test('成员私聊收到团队进度回执（meta.progress）不覆盖 lastMessage、不把成员顶上侧边栏', () {
      final dmOld = Room(
        id: 'dm_worker',
        name: '开发成员',
        kind: 'dm',
        botIds: const ['b2'],
        lastMessageAt: 100,
        lastMessage: Msg(
          id: 'dm_direct',
          roomId: 'dm_worker',
          authorType: 'bot',
          authorId: 'b2',
          authorName: '开发成员',
          text: '私聊正文结论',
          status: 'done',
          createdAt: 100,
        ),
      );
      final groupActive = Room(
        id: 'r_group',
        name: '研究组',
        kind: 'group',
        botIds: const ['b1', 'b2'],
        leadBotId: 'b1',
        lastMessageAt: 500,
      );
      final state = _BadgeState()
        ..rooms = [groupActive, dmOld]
        ..bots = [
          Bot(id: 'b1', name: '负责人', role: 'dept'),
          Bot(id: 'b2', name: '开发成员', role: 'dept'),
        ];
      addTearDown(state.dispose);

      state.handleFrameForTest({
        't': 'msg.new',
        'msg': {
          'id': 'm_prog',
          'roomId': 'dm_worker',
          'authorType': 'bot',
          'authorId': 'b2',
          'authorName': '开发成员',
          'text': '在群里交完了第 11 件事',
          'status': 'done',
          'createdAt': 9000,
          'meta': {'progress': true, 'fromRoomId': 'r_group'},
        },
      });

      final dm = state.rooms.firstWhere((r) => r.id == 'dm_worker');
      expect(dm.lastMessage?.id, 'dm_direct', reason: 'progress 回执不能抢占私聊摘要');
      expect(dm.lastMessageAt, 100, reason: 'progress 回执不能改写私聊时间');
      expect(state.rooms.first.id, 'r_group', reason: '成员私聊不能被进度回执顶到群聊前面');
      expect(dm.unreadCount, 0);
    });

    test('msg.deleted 删除临时气泡时，回退到最新一条非进度消息并重排，绝不退回 progress 回执', () {
      Msg mkMsg(String id, int createdAt, {bool progress = false, String text = '正文'}) => Msg(
        id: id,
        roomId: 'dm_worker',
        authorType: 'bot',
        authorId: 'b2',
        authorName: '开发成员',
        text: text,
        status: 'done',
        createdAt: createdAt,
        meta: progress ? {'progress': true, 'fromRoomId': 'r_group'} : null,
      );

      final direct = mkMsg('dm_direct', 100, text: '直接对话结论');
      final prog = mkMsg('m_prog', 200, progress: true, text: '群里交完第 3 件事');
      final temp = mkMsg('m_temp', 300, text: '[PASS]');

      final dmRoom = Room(
        id: 'dm_worker',
        name: '开发成员',
        kind: 'dm',
        botIds: const ['b2'],
        lastMessageAt: 300,
        lastMessage: temp,
      );
      final other = Room(
        id: 'r_other',
        name: '其他会话',
        kind: 'dm',
        botIds: const ['b1'],
        lastMessageAt: 150,
      );
      final state = _BadgeState()..rooms = [dmRoom, other];
      addTearDown(state.dispose);
      state.messages['dm_worker'] = [direct, prog, temp];

      state.handleFrameForTest({'t': 'msg.deleted', 'roomId': 'dm_worker', 'msgId': 'm_temp'});
      final dm = state.rooms.firstWhere((r) => r.id == 'dm_worker');
      expect(dm.lastMessage?.id, 'dm_direct', reason: '必须跳过 progress 回执退回直接对话');
      expect(dm.lastMessageAt, 100);
      expect(state.rooms.first.id, 'r_other', reason: '时间回退后排序要让位给 150 的会话');

      // 若剩下的已加载消息全是 progress 回执，则清空预览，绝不让 progress 占住预览
      state.messages['dm_worker'] = [prog, temp];
      dm.lastMessage = temp;
      state.handleFrameForTest({'t': 'msg.deleted', 'roomId': 'dm_worker', 'msgId': 'm_temp'});
      expect(dm.lastMessage, isNull);
    });

    test('taskRun.updated / applyHello / resetForServer 实时联动任务栏角标', () {
      final calls = <(int, bool)>[];
      TaskbarBadge.debugHandler = (count, urgent) async {
        calls.add((count, urgent));
      };
      final state = _BadgeState()..rooms = [_room()];
      addTearDown(state.dispose);

      // 场景 A：taskRun.updated 进入 needs_you → 立即亮红 1；取消后立即清零
      state.handleFrameForTest({
        't': 'taskRun.updated',
        'taskRun': {
          'id': 'tr_1',
          'rootTaskId': 'tr_1',
          'roomId': _roomId,
          'state': 'waiting_input',
          'phase': 'needs_user',
          'revision': 1,
          'storeVersion': 1,
          'sequence': 1,
          'title': '等你确认',
          'updatedAt': 100,
        },
      });
      expect(state.badgeSummary.pendingAttentionTasks, 1);
      expect(state.badgeSummary.hasUrgent, isTrue);
      expect(calls, [(1, true)], reason: '任务进入 needs_you 时应立即下发 (1, true)');

      calls.clear();
      state.handleFrameForTest({
        't': 'taskRun.updated',
        'taskRun': {
          'id': 'tr_1',
          'rootTaskId': 'tr_1',
          'roomId': _roomId,
          'state': 'cancelled',
          'phase': 'done',
          'revision': 1,
          'storeVersion': 2,
          'sequence': 2,
          'title': '等你确认',
          'updatedAt': 200,
        },
      });
      expect(state.badgeSummary.total, 0);
      expect(state.badgeSummary.hasUrgent, isFalse);
      expect(calls, [(0, false)], reason: '任务取消后必须立即把任务栏角标清到 0');

      // 场景 B：applyHello 快照写入与切服重置（resetForServer）同样即时同步
      calls.clear();
      state.taskRuns.applyHello({
        'serverInstanceId': 's1',
        'taskRuns': [
          {
            'id': 'tr_2',
            'rootTaskId': 'tr_2',
            'roomId': _roomId,
            'state': 'waiting_approval',
            'phase': 'needs_user',
            'revision': 1,
            'storeVersion': 1,
            'sequence': 1,
            'title': '等你审批',
            'updatedAt': 300,
          },
        ],
      });
      expect(calls, [(1, true)], reason: 'hello 快照带 needs_you 时应立即下发 (1, true)');

      calls.clear();
      state.taskRuns.resetForServer('s2');
      expect(calls, [(0, false)], reason: '切服清空 taskRuns 后应立即清零角标');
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
