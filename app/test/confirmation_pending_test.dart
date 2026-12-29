import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/widgets/room_pending_banner.dart';

/// 僵尸「待确认」角标（v2.1.2 的 Section 1）。
///
/// 真机现场：确认卡在别处（手机）批了、或者早就过期了，但侧边栏与房间列表上
/// 那个「待确认」角标一直挂着 —— 点进去没有可点的东西，点卡片也没反应。
///
/// 根因两条：
///   1. 决策没写回消息（卡片永远停在“待确认”）；
///   2. 角标判定只看本地历史消息，没有任何“权威清单”兜底。
///
/// 所以这里守：
///   · `detectRoomPendingAction` 的三道兜底（有结论 / 本地过期 / 权威清单没它）；
///   · 收到 `confirmation.created / decided / updated` 后，权威清单与本地卡片
///     都要**即时**同步（不能等下次拉 `/api/state`）；
///   · 断线期间来的，重连以后照样能点。
class _TestState extends AppState {
  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> loadSummaries({bool force = false}) async {}
}

Msg confirmationMsg({
  required String id,
  Map<String, dynamic>? meta,
}) =>
    Msg(
      id: 'm_$id',
      roomId: 'r1',
      authorType: 'bot',
      authorName: '助手',
      text: '想把 3 个提交推到 origin/main',
      status: 'done',
      kind: 'confirmation',
      createdAt: DateTime.now().millisecondsSinceEpoch,
      meta: {
        'confirmationId': id,
        'summary': 'main → origin/main',
        'irreversible': true,
        ...?meta,
      },
    );

_TestState _newState({List<Msg> messages = const []}) {
  final state = _TestState()
    ..rooms = [
      Room(id: 'r1', kind: 'dm', name: '甲', botIds: const ['b1'], leadBotId: 'b1'),
    ]
    ..bots = [Bot(id: 'b1', name: '甲', role: 'member')]
    ..messages['r1'] = [...messages];
  return state;
}

/// 只答状态接口，给什么由用例说了算。
class _StateApi extends Api {
  _StateApi(this.answer) : super('http://state.test', '');

  FutureOr<Map<String, dynamic>> Function() answer;
  final skipped = <String?>[];

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    if (path != '/api/state') return {};
    skipped.add(query?['skip']);
    return answer();
  }
}

Map<String, dynamic> _waiting(List<String> confirmations) =>
    {'pendingApprovalIds': <String>[], 'pendingConfirmationIds': confirmations};

Map<String, dynamic> _hello({bool skip = true, String room = '甲'}) => {
  't': 'hello',
  'rooms': [{'id': 'r1', 'kind': 'dm', 'name': room, 'botIds': ['b1']}],
  'bots': [{'id': 'b1', 'name': '甲'}],
  'summaries': <Object>[],
  'capabilities': {'stateSkip': skip},
};

void main() {
  group('重连', () {
    test('断线期间来的确认卡，重连后能点；会话和 Bot 不再要第二遍', () async {
      final api = _StateApi(() => _waiting([]));
      final state = _newState(messages: [confirmationMsg(id: 'cf_offline')])..api = api;
      addTearDown(state.dispose);
      await state.refresh();
      expect(state.isConfirmationStillPending('cf_offline'), isFalse, reason: '断线前的清单里还没有它');

      api.answer = () => _waiting(['cf_offline']);
      state.applyServerEvent(_hello());
      await pumpEventQueue();
      expect(state.isConfirmationStillPending('cf_offline'), isTrue);
      expect(detectRoomPendingAction(state, state.rooms.single)?.kind, PendingActionKind.confirmation);
      expect(api.skipped, ['tasks', 'tasks,rooms,bots']);
      expect(state.bots.single.name, '甲');
    });

    test('等清单的时候又来了一张，不被旧清单盖掉', () async {
      final late = Completer<Map<String, dynamic>>();
      final api = _StateApi(() => late.future);
      final state = _newState(messages: [confirmationMsg(id: 'cf_new')])..api = api;
      addTearDown(state.dispose);
      final loading = state.refresh();
      state.applyServerEvent({'t': 'confirmation.created', 'confirmation': {'id': 'cf_new', 'decision': null}});
      api.answer = () => _waiting(['cf_new']);
      late.complete(_waiting([]));
      await loading;
      await pumpEventQueue();
      expect(state.isConfirmationStillPending('cf_new'), isTrue);
      expect(api.skipped.length, 2);
    });

    test('列表以 hello 的为准，先要、晚到的整份状态不盖掉它', () async {
      final late = Completer<Map<String, dynamic>>();
      final state = _newState()..api = _StateApi(() => late.future);
      addTearDown(state.dispose);
      final loading = state.refresh();
      state.applyServerEvent(_hello(skip: false, room: '新名字'));
      late.complete({..._waiting([]), 'rooms': [{'id': 'r1', 'kind': 'dm', 'name': '旧名字', 'botIds': ['b1']}]});
      await loading;
      expect(state.rooms.single.name, '新名字');
    });

    test('老服务端不会少发，重连时就不去要', () async {
      final api = _StateApi(() => _waiting([]));
      final state = _newState()..api = api;
      addTearDown(state.dispose);
      state.applyServerEvent(_hello(skip: false));
      await pumpEventQueue();
      expect(api.skipped, isEmpty);
    });
  });

  test('★ 权威清单：created 进、decided 出，卡片 meta 同步（不需要重拉 /api/state）', () {
    final card = confirmationMsg(id: 'cf_ws_1');
    final state = _newState(messages: [card]);
    addTearDown(state.dispose);
    // 已经跟服务端同步过一轮（生产里来自 /api/state 的 pendingConfirmationIds）
    state.setPendingConfirmationIdsForTest({'cf_ws_1'});

    // 服务端广播：新建一条待确认
    state.applyServerEvent({
      't': 'confirmation.created',
      'confirmation': {
        'id': 'cf_ws_1',
        'decision': null,
        'expiresAt': DateTime.now().millisecondsSinceEpoch + 60000,
      },
    });
    expect(state.isConfirmationStillPending('cf_ws_1'), isTrue);
    expect(detectRoomPendingAction(state, state.rooms.first),
        isNotNull, reason: '还在等用户点 → 应该有「待确认」角标');

    // 用户在手机上批了 → 广播 confirmation.decided
    state.applyServerEvent({
      't': 'confirmation.decided',
      'confirmation': {'id': 'cf_ws_1', 'decision': 'approved'},
    });
    expect(state.isConfirmationStillPending('cf_ws_1'), isFalse,
        reason: '权威清单必须立刻去掉它');
    expect(state.messages['r1']!.first.meta?['decision'], 'approved',
        reason: '本地卡片也要立刻改成已批准（否则按钮还能再点）');
    expect(detectRoomPendingAction(state, state.rooms.first), isNull,
        reason: '角标必须立刻消失');
  });

  test('★ confirmation.updated（权限申请批准后的那条）也会清掉角标', () {
    final state = _newState(messages: [confirmationMsg(id: 'cf_ws_2')]);
    addTearDown(state.dispose);
    state.setPendingConfirmationIdsForTest({'cf_ws_2'});
    state.applyServerEvent({
      't': 'confirmation.created',
      'confirmation': {'id': 'cf_ws_2', 'decision': null},
    });
    expect(state.isConfirmationStillPending('cf_ws_2'), isTrue);

    // grant.request 批准分支发的是 confirmation.updated（不是 decided）
    state.applyServerEvent({
      't': 'confirmation.updated',
      'confirmation': {'id': 'cf_ws_2', 'decision': 'approved'},
    });
    expect(state.isConfirmationStillPending('cf_ws_2'), isFalse);
    expect(detectRoomPendingAction(state, state.rooms.first), isNull);
  });

  test('★ 已过期的确认卡不再触发「待确认」角标', () {
    final state = _newState(messages: [
      confirmationMsg(id: 'cf_stale', meta: {
        'expiresAt': DateTime.now().millisecondsSinceEpoch - 1000,
      }),
    ]);
    addTearDown(state.dispose);
    // 权威清单里也没有它（服务端已按过期过滤）
    state.applyServerEvent({
      't': 'confirmation.decided',
      'confirmation': {'id': 'cf_stale', 'decision': 'expired'},
    });
    expect(detectRoomPendingAction(state, state.rooms.first), isNull);
  });

  test('★ 本地历史里的僵尸卡：权威清单没有它 → 不计入角标', () {
    final state = _newState(messages: [
      confirmationMsg(id: 'cf_zombie'),
      // 另一条确实还在等的卡，用来证明“有而不用”不是把整块都关掉了
      confirmationMsg(id: 'cf_live'),
    ]);
    addTearDown(state.dispose);
    // 权威清单里只有 cf_live（cf_zombie 早就被处理/清理了）
    state.setPendingConfirmationIdsForTest({'cf_live'});
    final hit = detectRoomPendingAction(state, state.rooms.first);
    expect(hit, isNotNull);
    expect(hit!.actionId, 'cf_live',
        reason: '僵尸卡 cf_zombie 不该被选中（它不在权威清单里）');
  });
}
