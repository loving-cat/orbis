import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/widgets/room_pending_banner.dart';
import 'package:shared_preferences/shared_preferences.dart';

Msg askMsg(String id, {String text = '你现在想做什么？', Map<String, dynamic>? meta}) => Msg(
      id: id,
      roomId: 'dm-1',
      authorType: 'bot',
      authorId: 'b1',
      authorName: '榜单撰写',
      text: text,
      status: 'done',
      kind: 'ask',
      createdAt: 1000,
      meta: meta ?? {'askId': 'ask-1', 'options': []},
    );

Msg botMsg(String id, String text) => Msg(
      id: id,
      roomId: 'dm-1',
      authorType: 'bot',
      authorId: 'b1',
      authorName: '榜单撰写',
      text: text,
      status: 'done',
      createdAt: 900,
    );

Msg userMsg(String id, String text) => Msg(
      id: id,
      roomId: 'dm-1',
      authorType: 'user',
      authorId: null,
      authorName: '我',
      text: text,
      status: 'done',
      createdAt: 1100,
    );

Room dm({Msg? last}) => Room(
      id: 'dm-1',
      name: '榜单撰写',
      kind: 'dm',
      botIds: const ['b1'],
      lastMessageAt: 1000,
      lastMessage: last,
    );

/// 只实现 /api/state：给 `_pendingApprovalIds` 一份权威清单。
class _StateApi extends Api {
  _StateApi(this.pendingApprovalIds) : super('http://127.0.0.1:1', 't');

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

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('首开私聊的开场问候 + 询问卡片不算「待你处理」', () {
    final state = AppState();
    addTearDown(state.dispose);
    final room = dm();
    state.messages[room.id] = [
      botMsg('m1', '我是榜单撰写，负责整理和建榜。你现在想做什么？'),
      askMsg('m2'),
    ];
    expect(
      detectRoomPendingAction(state, room),
      isNull,
      reason: '用户还没说过话，这是 bot 刚坐下开口，不该挂待回复',
    );
  });

  test('聊过一轮之后 bot 再问，就算「待你处理」', () {
    final state = AppState();
    addTearDown(state.dispose);
    final room = dm();
    state.messages[room.id] = [
      botMsg('m1', '我是榜单撰写，负责整理和建榜。'),
      askMsg('m2', text: '开新榜单还是续做现有的？'),
      userMsg('m3', '先看看数据'),
      askMsg('m4', text: '要 A 股还是美股？'),
    ];
    final hit = detectRoomPendingAction(state, room);
    expect(hit, isNotNull);
    expect(hit!.kind, PendingActionKind.ask);
    expect(hit.summary, contains('A 股'));
  });

  test('开场轮次标记过 opening 的问句也不弹（老数据兜底）', () {
    final state = AppState();
    addTearDown(state.dispose);
    final room = dm();
    state.messages[room.id] = [
      botMsg('m1', '我是榜单撰写。'),
      userMsg('m2', '你好'),
      askMsg('m3', meta: {'askId': 'a', 'opening': true}),
    ];
    expect(detectRoomPendingAction(state, room), isNull);
  });

  test('审批与确认不受影响，照常计入待处理', () {
    final state = AppState();
    addTearDown(state.dispose);
    final room = dm();
    state.messages[room.id] = [
      Msg(
        id: 'ap',
        roomId: room.id,
        authorType: 'bot',
        authorId: 'b1',
        authorName: '榜单撰写',
        text: '要执行 git push 吗',
        status: 'done',
        kind: 'approval',
        createdAt: 1200,
        meta: {'approvalId': 'ap-1', 'summary': 'git push origin main'},
      ),
    ];
    final hit = detectRoomPendingAction(state, room);
    expect(hit, isNotNull);
    expect(hit!.kind, PendingActionKind.approval);
    expect(hit.actionId, 'ap-1');
  });

  test('已回答过的 ask 不计入', () {
    final state = AppState();
    addTearDown(state.dispose);
    final room = dm();
    state.messages[room.id] = [
      userMsg('m0', '早'),
      askMsg('m1', meta: {'askId': 'a', 'answer': 'A 股'}),
    ];
    expect(detectRoomPendingAction(state, room), isNull);
  });
  test('老版本开场白卡（无 meta.opening）之后用户已聊过 → 不再算待回复', () {
    final state = AppState();
    addTearDown(state.dispose);
    final room = dm();
    state.messages[room.id] = [
      botMsg('m1', '我是榜单撰写，负责整理和建榜。'),
      // 老数据：开场白那张 ask 卡没有 meta.opening 标记
      askMsg('m2', text: '你现在想做什么？'),
      userMsg('m3', '帮我建个 A 股榜单'),
      botMsg('m4', '好的，已经在跑了。'),
      // 团队进展镜像回执也一样不该被当成「未回答」
      Msg(
        id: 'm5',
        roomId: room.id,
        authorType: 'bot',
        authorId: 'b1',
        authorName: '榜单撰写',
        text: '进展：已抓取 200 只股票',
        status: 'done',
        createdAt: 1300,
        meta: {'progress': true},
      ),
    ];
    expect(
      detectRoomPendingAction(state, room),
      isNull,
      reason: '用户之后已经发过言，这张旧卡属于过去的对话（幽灵「等你回复」）',
    );
  });

  test('非阻塞 ask（带默认选项）不算待回复；显式 blocking 才算', () {
    final state = AppState();
    addTearDown(state.dispose);
    final room = dm();
    state.messages[room.id] = [
      botMsg('m1', '我是榜单撰写。'),
      userMsg('m2', '随便看看'),
      askMsg('m3', text: '要不要顺手加个自选？', meta: {
        'askId': 'a1',
        'options': ['要', '不要'],
        'defaultOption': '不要',
      }),
    ];
    expect(
      detectRoomPendingAction(state, room),
      isNull,
      reason: '服务端 ask_user 默认会带 defaultOption：bot 已按默认值继续，没卡住',
    );

    state.messages[room.id] = [
      botMsg('m1', '我是榜单撰写。'),
      userMsg('m2', '随便看看'),
      askMsg('m3', text: '要不要顺手加个自选？', meta: {
        'askId': 'a2',
        'options': ['要', '不要'],
        'defaultOption': '不要',
        'blocking': true,
      }),
    ];
    final hit = detectRoomPendingAction(state, room);
    expect(hit, isNotNull, reason: '显式阻塞的 ask 仍然要等用户');
    expect(hit!.kind, PendingActionKind.ask);
  });

  test('团队任务只在团队群挂待处理，不重复挂到发起它的私聊', () {
    final state = AppState();
    addTearDown(state.dispose);
    final teamRoom = Room(
      id: 'r-team',
      name: 'Orbis研发组',
      kind: 'group',
      botIds: const ['b1'],
    );
    state.rooms = [teamRoom, dm()];
    state.taskRuns.applyHello({
      'taskRuns': [
        {
          'id': 'tr_team',
          'roomId': 'dm-1',
          'rootTaskId': 'tr_team',
          'parentTaskId': null,
          'revision': 1,
          'sequence': 1,
          'storeVersion': 1,
          'state': 'waiting_input',
          'stateText': '等用户确认',
          'title': '发布 2.1.0',
          'scope': '',
          'deliverables': <String>[],
          'verificationCount': 0,
          'unmet': <String>[],
          'blockedReason': '',
          'phase': 'needs_user',
          'departmentId': 'r-team',
          'leadBotId': 'b1',
          'leadBotName': '技术分析员',
          'updatedAt': 1000,
        },
      ],
    });

    final inTeam = detectRoomPendingAction(state, teamRoom);
    expect(inTeam, isNotNull, reason: '团队群要显示这条待处理');
    expect(inTeam!.kind, PendingActionKind.taskNeedsUser);
    expect(
      detectRoomPendingAction(state, dm()),
      isNull,
      reason: '部门活不该在发起它的私聊里再挂一遍',
    );
  });

  test('服务端权威清单说审批已不在 → 历史审批卡不再误报待批准', () async {
    final state = AppState();
    addTearDown(state.dispose);
    state.api = _StateApi(['ap-other']);
    await state.refresh();
    final room = dm();
    state.messages[room.id] = [
      Msg(
        id: 'ap-old',
        roomId: room.id,
        authorType: 'bot',
        authorId: 'b1',
        authorName: '榜单撰写',
        text: '要执行 git push 吗',
        status: 'done',
        kind: 'approval',
        createdAt: 1200,
        meta: {'approvalId': 'ap-old', 'summary': 'git push origin main'},
      ),
    ];
    expect(state.isApprovalStillPending('ap-old'), isFalse);
    expect(
      detectRoomPendingAction(state, room),
      isNull,
      reason: '服务端清单里没有它 → 这张卡早就处理完了，只是历史消息还留着',
    );
  });

  test('房间还在思考/流式时，普通 needs_user 不提前挂「等你回复」，等停笔再显示', () {
    final state = AppState();
    addTearDown(state.dispose);
    final room = dm();
    state.rooms = [room];
    state.taskRuns.applyHello({
      'taskRuns': [
        {
          'id': 'tr_busy_wait',
          'roomId': room.id,
          'rootTaskId': 'tr_busy_wait',
          'parentTaskId': null,
          'revision': 1,
          'sequence': 1,
          'storeVersion': 1,
          'state': 'waiting_input',
          'stateText': '等待补充',
          'title': '说明下一步',
          'scope': '',
          'deliverables': <String>[],
          'verificationCount': 0,
          'unmet': <String>[],
          'blockedReason': '',
          'phase': 'needs_user',
          'departmentId': null,
          'leadBotId': 'b1',
          'leadBotName': '技术分析员',
          'updatedAt': 1000,
        },
      ],
    });

    state.typing[room.id] = true;
    expect(
      detectRoomPendingAction(state, room),
      isNull,
      reason: 'Bot 还在思考写回复，不能抢先把「等你回复」亮出来',
    );

    state.typing[room.id] = false;
    final hit = detectRoomPendingAction(state, room);
    expect(hit, isNotNull);
    expect(hit!.kind, PendingActionKind.taskNeedsUser);

    // 真实审批仍立即显示
    state.taskRuns.applyHello({
      'taskRuns': [
        {
          'id': 'tr_busy_appr',
          'roomId': room.id,
          'rootTaskId': 'tr_busy_appr',
          'parentTaskId': null,
          'revision': 1,
          'sequence': 1,
          'storeVersion': 1,
          'state': 'waiting_approval',
          'stateText': '等待批准',
          'title': '批准删除',
          'scope': '',
          'deliverables': <String>[],
          'verificationCount': 0,
          'unmet': <String>[],
          'blockedReason': '',
          'phase': 'needs_user',
          'departmentId': null,
          'leadBotId': 'b1',
          'leadBotName': '技术分析员',
          'updatedAt': 2000,
        },
      ],
    });
    state.typing[room.id] = true;
    expect(detectRoomPendingAction(state, room)?.kind, PendingActionKind.approval);
  });
}
