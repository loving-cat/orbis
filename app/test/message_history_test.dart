import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/message_history.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/widgets/room_pending_banner.dart';

import 'support/history_api.dart';

List<int> _ids(List<Msg> list) => [for (final m in list) int.parse(m.id.substring(1))];
List<int> _range(int from, int to) => [for (var i = from; i <= to; i++) i];

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late AppState state;
  late HistoryApi server;

  /// 服务端有 0..count-1 这么多条
  void connect(int count) {
    server = HistoryApi({'r': List.generate(count, HistoryApi.msg)});
    state = AppState()
      ..rooms = [Room(id: 'r', name: '会话', kind: 'group', botIds: const [])]
      ..api = server;
    addTearDown(state.dispose);
  }

  /// 重新连上时服务端先发来的那条
  const hello = <String, dynamic>{'t': 'hello', 'rooms': <Object>[], 'bots': <Object>[], 'summaries': <Object>[]};

  void arrive(int i) {
    final json = HistoryApi.msg(i);
    server.rooms['r']!.add(json);
    state.applyServerEvent({'t': 'msg.new', 'msg': json});
  }

  test('没打开过的会话先来了新消息，打开时照样把历史取回来', () async {
    connect(30);
    arrive(30);
    expect(_ids(state.messages['r']!), [30]);
    await state.loadMessages('r');
    expect(_ids(state.messages['r']!), _range(0, 30));

    await state.loadMessages('r');
    expect(server.asked.length, 1, reason: '取过就不再取');
  });

  test('同时打开两次只取一次', () async {
    connect(30);
    await Future.wait([state.loadMessages('r'), state.loadMessages('r')]);
    expect(server.asked.length, 1);
  });

  test('一直往上翻到第一条，不重不漏', () async {
    connect(450);
    await state.loadMessages('r');
    expect(state.history.edgeOf('r'), HistoryEdge.more);
    await state.history.loadOlder('r');
    expect(_ids(state.messages['r']!), _range(150, 449));
    await state.history.loadOlder('r');
    await state.history.loadOlder('r');
    expect(_ids(state.messages['r']!), _range(0, 449));
    expect(state.history.edgeOf('r'), HistoryEdge.start);

    await state.history.loadOlder('r');
    expect(server.asked.length, 4, reason: '到头了就不再问');
  });

  test('一共没多少条的会话，顶上什么都不写', () async {
    connect(20);
    await state.loadMessages('r');
    expect(state.history.edgeOf('r'), HistoryEdge.none);
  });

  test('旧版服务端不会翻页：和以前一样，也不去要', () async {
    connect(450);
    server.old = true;
    await state.loadMessages('r');
    expect(state.history.edgeOf('r'), HistoryEdge.none);
    await state.history.loadOlder('r');
    expect(server.asked.length, 1);
    expect(await state.history.reveal('r', 'm3'), isFalse, reason: '取回来的不是那一段');
  });

  test('没取到就说没取到，再点一次接着取', () async {
    connect(450);
    await state.loadMessages('r');
    server.down = true;
    await state.history.loadOlder('r');
    expect(state.history.edgeOf('r'), HistoryEdge.failed);
    expect(_ids(state.messages['r']!), _range(250, 449));
    server.down = false;
    await state.history.loadOlder('r');
    expect(_ids(state.messages['r']!), _range(150, 449));
  });

  test('重连重新取最近一页，翻出来的旧消息还在', () async {
    connect(450);
    await state.loadMessages('r');
    await state.history.loadOlder('r');
    _range(450, 459).forEach(server.add);
    await state.loadMessages('r', force: true);
    expect(_ids(state.messages['r']!), _range(150, 459));
    await state.history.loadOlder('r');
    expect(_ids(state.messages['r']!), _range(50, 459), reason: '从原来翻到的地方接着翻');
  });

  test('断线期间来的太多、接不上了，就从最近的重新开始', () async {
    connect(450);
    await state.loadMessages('r');
    await state.history.loadOlder('r');
    _range(450, 799).forEach(server.add);
    await state.loadMessages('r', force: true);
    expect(_ids(state.messages['r']!), _range(600, 799));
    await state.history.loadOlder('r');
    expect(_ids(state.messages['r']!), _range(500, 799));
  });

  test('取旧消息的同时重新取过，晚到的那页不乱接', () async {
    connect(450);
    await state.loadMessages('r');
    final gate = server.gate = Completer();
    final older = state.history.loadOlder('r');
    server.gate = null;
    _range(450, 799).forEach(server.add);
    await state.loadMessages('r', force: true);
    gate.complete();
    await older;
    expect(_ids(state.messages['r']!), _range(600, 799));
    expect(state.history.edgeOf('r'), HistoryEdge.more);
  });

  test('跳到很久以前：先看那一段，往下翻到接上为止，期间来的新消息不丢', () async {
    connect(1000);
    await state.loadMessages('r');
    expect(await state.history.reveal('r', 'm300'), isTrue);
    expect(state.history.inSection('r'), isTrue);
    expect(_ids(state.history.shown('r')), _range(250, 350));
    expect(_ids(state.messages['r']!), _range(800, 999), reason: '最近的那份不动');

    arrive(1000);
    await state.history.loadOlder('r');
    expect(_ids(state.history.shown('r')), _range(150, 350));
    for (var i = 0; i < 5; i++) {
      await state.history.loadNewer('r');
    }
    expect(state.history.inSection('r'), isFalse);
    expect(_ids(state.messages['r']!), _range(150, 1000));
    await state.history.loadOlder('r');
    expect(_ids(state.messages['r']!), _range(50, 1000));
  });

  test('要跳的那条本来就在手上，不去取', () async {
    connect(1000);
    await state.loadMessages('r');
    expect(await state.history.reveal('r', 'm900'), isTrue);
    expect(server.asked.length, 1);
    await state.history.reveal('r', 'm300');
    expect(await state.history.reveal('r', 'm900'), isTrue);
    expect(state.history.inSection('r'), isFalse, reason: '目标在最近的那份里，换回来');
  });

  test('离最近的不远，取来就直接接上', () async {
    connect(1000);
    await state.loadMessages('r');
    expect(await state.history.reveal('r', 'm770'), isTrue);
    expect(state.history.inSection('r'), isFalse);
    expect(_ids(state.messages['r']!), _range(720, 999));
  });

  test('没有这条说没有，连不上说连不上', () async {
    connect(1000);
    await state.loadMessages('r');
    expect(await state.history.reveal('r', 'm5000'), isFalse);
    expect(state.lastError, isNull);
    server.down = true;
    expect(await state.history.reveal('r', 'm3'), isNull);
    expect(state.lastError, contains('连不上'));
    expect(state.history.inSection('r'), isFalse);
  });

  test('旧消息上的表情和附件删除照样生效', () async {
    connect(1000);
    server.rooms['r']![300] = HistoryApi.msg(300, extra: {
      'attachments': [{'id': 'f1', 'name': '报价.pdf', 'mime': 'application/pdf', 'size': 1, 'kind': 'file'}],
    });
    await state.loadMessages('r');
    await state.history.reveal('r', 'm300');
    Msg old() => state.history.shown('r').firstWhere((m) => m.id == 'm300');
    expect(old().attachments.length, 1);
    state.applyServerEvent({
      't': 'msg.reactions', 'roomId': 'r', 'msgId': 'm300', 'reactions': {'👍': ['user']},
    });
    expect(old().reactions, {'👍': ['user']});
    state.applyServerEvent({'t': 'attachments.deleted', 'ids': ['f1']});
    expect(old().attachments, isEmpty);
  });

  test('还没翻到的旧消息变了，不会冒到最下面', () async {
    connect(450);
    await state.loadMessages('r');
    state.applyServerEvent({'t': 'msg.updated', 'msg': HistoryApi.msg(3, text: '改过')});
    expect(_ids(state.messages['r']!), _range(250, 449));
    state.applyServerEvent({'t': 'msg.updated', 'msg': HistoryApi.msg(450)});
    expect(state.messages['r']!.last.id, 'm450', reason: '新的照样收');
  });

  test('会话关掉，翻出来的旧消息不留；再打开从最近的开始', () async {
    connect(450);
    await state.loadMessages('r');
    await state.history.loadOlder('r');
    state.history.release('r');
    expect(_ids(state.messages['r']!), _range(250, 449));
    await state.history.loadOlder('r');
    expect(_ids(state.messages['r']!), _range(150, 449));
  });

  group('重连只取变过的', () {
    test('改过的、新来的、删掉的、挪走的、收起的都对，没变的还是手上那份', () async {
      connect(300);
      await state.loadMessages('r');
      final kept = state.messages['r']!.first;
      server
        ..change(250, {'text': '改过'})
        ..change(251, {'meta': {'internal': true}})
        ..add(300);
      final list = server.rooms['r']!..removeWhere((m) => m['id'] == 'm252');
      list.add({...list.removeAt(list.indexWhere((m) => m['id'] == 'm253')), 'updatedAt': ++server.clock});
      await state.loadMessages('r', force: true);
      expect(server.sent, [200, 4], reason: '改的、收起的、新来的、挪走的各一条');
      expect(_ids(state.messages['r']!), [..._range(100, 250), ..._range(254, 300), 253]);
      expect(state.messages['r']!.firstWhere((m) => m.id == 'm250').text, '改过');
      expect(state.messages['r']!.first, same(kept));

      await state.loadMessages('r', force: true);
      expect(server.sent.last, 0);
    });

    test('手上少一条，或者改动时间和服务端不一样，就整页重取', () async {
      connect(300);
      await state.loadMessages('r');
      state.messages['r']!.removeAt(150);
      await state.loadMessages('r', force: true);
      expect(server.sent, [200, 0, 200]);
      expect(_ids(state.messages['r']!), _range(100, 299));

      server.change(280, {'text': '改过', 'updatedAt': 5}); // 服务端的钟往回拨过
      await state.loadMessages('r', force: true);
      expect(server.sent, [200, 0, 200, 0, 200]);
      expect(state.messages['r']!.firstWhere((m) => m.id == 'm280').text, '改过');
    });

    test('老服务端每次都整页取', () async {
      connect(300);
      server.old = true;
      await state.loadMessages('r');
      await state.loadMessages('r', force: true);
      expect(server.asked.last.containsKey('since'), isFalse);
      expect(server.sent, [200, 200]);
    });

    test('断线前在跑、现在还在跑的，不显示成中断；已经跑完的拿到结果', () async {
      connect(20);
      server
        ..change(18, {'status': 'streaming', 'text': '在跑'})
        ..change(19, {'status': 'streaming', 'text': '快好了'});
      await state.loadMessages('r');
      server.change(19, {'status': 'done', 'text': '好了'});
      state.applyServerEvent(hello);
      expect(state.messages['r']!.any((m) => m.isLive), isFalse, reason: '回话之前先不转圈');
      await pumpEventQueue();
      expect([for (final m in state.messages['r']!.skip(18)) (m.status, m.text)], [('streaming', '在跑'), ('done', '好了')]);
    });

    test('断线时没开着的会话，重连后点进去也有断线期间的消息', () async {
      connect(30);
      await state.loadMessages('r');
      server.add(30);
      state.applyServerEvent(hello);
      await pumpEventQueue();
      expect(server.asked.length, 1, reason: '没打开就先不取');

      state.openRoom('r');
      await state.loadMessages('r');
      expect(_ids(state.messages['r']!), _range(0, 30));
      expect(server.sent, [30, 1]);
      await state.loadMessages('r');
      expect(server.asked.length, 2, reason: '之后没再断过，就不再取');
    });

    test('打开过的会话断线期间来了确认卡，重连后列表上马上提示，不用等点开', () async {
      connect(30);
      await state.loadMessages('r');
      server
        ..add(30)
        ..change(30, {'authorType': 'bot', 'kind': 'confirmation', 'meta': {'confirmationId': 'cf'}});
      final again = {...hello, 'rooms': [{'id': 'r', 'name': '会话', 'kind': 'group', 'lastMessage': server.rooms['r']!.last}]};
      state.applyServerEvent(again);
      await pumpEventQueue();
      expect(detectRoomPendingAction(state, state.rooms.single)?.kind, PendingActionKind.confirmation);
      expect(server.sent, [30, 1]);

      state.applyServerEvent(again);
      await pumpEventQueue();
      expect(server.asked.length, 2, reason: '没有新动静就先不取');
    });

    test('重连以前发出的请求，回来得再晚也不算取过', () async {
      connect(30);
      final gate = server.gate = Completer<void>();
      final early = state.loadMessages('r');
      state.applyServerEvent(hello);
      server.gate = null;
      gate.complete();
      await early;
      server.add(30);
      await state.loadMessages('r');
      expect(_ids(state.messages['r']!), _range(0, 30));
    });
  });

  test('会话删了或换了服务端，不留旧账', () async {
    connect(450);
    await state.loadMessages('r');
    await state.history.reveal('r', 'm3');
    state.applyServerEvent({'t': 'room.deleted', 'roomId': 'r'});
    expect(state.history.shown('r'), isEmpty);
    expect(state.history.edgeOf('r'), HistoryEdge.none);
    await state.loadMessages('r');
    expect(_ids(state.messages['r']!), _range(250, 449));
  });
}
