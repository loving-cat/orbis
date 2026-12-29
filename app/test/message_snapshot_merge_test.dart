import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/message_snapshot_merge.dart';
import 'package:pi_bot/models.dart';

const _roomId = 'room-1';
const _dm = {
  'id': _roomId,
  'kind': 'dm',
  'botIds': ['bot-1'],
};

class _PendingMessagesApi extends Api {
  _PendingMessagesApi() : super('http://127.0.0.1:1', 'token');

  final requested = Completer<String>();
  final response = Completer<Map<String, dynamic>>();
  final posts = <(String, Object?)>[];

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) {
    requested.complete(path);
    return response.future;
  }

  @override
  Future<Map<String, dynamic>> post(
    String path, [
    Map<String, dynamic>? body,
    String? channel,
  ]) async {
    posts.add((path, body?['botId']));
    return {'room': _dm};
  }
}

Map<String, dynamic> _json(String id, String text, {String status = 'done'}) =>
    {
      'id': id,
      'roomId': _roomId,
      'authorType': 'bot',
      'text': text,
      'status': status,
      'createdAt': 1,
    };

Msg _msg(
  String id, {
  String text = '',
  String status = 'done',
  int steps = 0,
  Map<String, List<String>> reactions = const {},
}) => Msg(
  id: id,
  roomId: _roomId,
  authorType: 'bot',
  authorName: '',
  text: text,
  status: status,
  createdAt: 1,
  steps: [for (var i = 0; i < steps; i++) ToolStep(tool: 'read')],
  reactions: reactions,
);

Msg _winner(MessageSnapshot snapshot, Msg current, Msg fetched) =>
    snapshot.merge(current: [current], fetched: [fetched]).single;

void main() {
  test('loadMessages 收下历史，保留 GET 期间的 msg.done 和插队的 msg.new', () async {
    final api = _PendingMessagesApi();
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    final reply = _json('reply', '开头', status: 'streaming');
    final tail = _json('tail', '后一条');
    state.messages[_roomId] = [Msg.fromJson(reply), Msg.fromJson(tail)];

    final loading = state.loadMessages(_roomId, force: true);
    expect(await api.requested.future, '/api/rooms/$_roomId/messages');
    state.handleFrameForTest({'t': 'msg.done', 'msg': _json('reply', '完整回复')});
    state.handleFrameForTest({
      't': 'msg.new',
      'msg': _json('new', '新消息'),
      'insertBefore': 'tail',
    });
    final updates = [
      ('reply', 'done', '完整回复'),
      ('new', 'done', '新消息'),
      ('tail', 'done', '后一条'),
    ];
    List<(String, String, String)> visible() =>
        state.messages[_roomId]!.map((m) => (m.id, m.status, m.text)).toList();
    expect(visible(), updates);

    api.response.complete({
      'messages': [_json('history', '历史'), reply, tail],
    });
    await loading;
    expect(visible(), [('history', 'done', '历史'), ...updates]);
  });

  test('GET 收起成员私聊的派活过程后，新消息按可见兄弟定位', () async {
    final api = _PendingMessagesApi();
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    final tail = _json('tail', '留在私聊的消息');
    final worker = _json('worker', '成员的执行过程');
    state.messages[_roomId] = [Msg.fromJson(tail)];
    final loading = state.loadMessages(_roomId, force: true);
    await api.requested.future;
    state.handleFrameForTest({
      't': 'msg.new',
      'msg': worker,
      'insertBefore': 'tail',
    });
    state.handleFrameForTest({
      't': 'msg.new',
      'msg': _json('new', '新消息'),
      'insertBefore': 'worker',
    });
    Iterable<String> visibleIds() => state.messages[_roomId]!.map((m) => m.id);
    expect(visibleIds(), ['new', 'worker', 'tail']);
    api.response.complete({
      'messages': [
        {
          ...worker,
          'meta': {'internal': true},
        },
        _json('history', '历史'),
        tail,
      ],
    });
    await loading;
    expect(visibleIds(), ['history', 'new', 'tail']);
  });

  for (final received in [true, false]) {
    test(received ? '空私聊 GET 期间收到新消息，跳过问候' : '合并后仍为空的私聊发起问候', () async {
      final api = _PendingMessagesApi();
      final state = AppState()
        ..api = api
        ..rooms = [Room.fromJson(_dm)];
      addTearDown(state.dispose);
      final loading = state.loadMessages(_roomId);
      await api.requested.future;
      if (received) {
        state.handleFrameForTest({'t': 'msg.new', 'msg': _json('new', '问候')});
      }
      api.response.complete({'messages': []});
      await loading;
      expect(
        state.messages[_roomId]!.map((m) => m.id),
        received ? ['new'] : isEmpty,
      );
      expect(api.posts, received ? isEmpty : [('/api/rooms/dm', 'bot-1')]);
    });
  }

  for (final failed in [false, true]) {
    test('切换 API 后忽略旧 GET 的${failed ? '异常' : '成功响应'}', () async {
      final api = _PendingMessagesApi();
      final state = AppState()..api = api;
      addTearDown(state.dispose);
      final loading = state.loadMessages(_roomId);
      await api.requested.future;
      state.api = _PendingMessagesApi();
      final current = [_msg('current')];
      state.messages[_roomId] = current;
      state.lastError = '当前提示';
      if (failed) {
        api.response.completeError(StateError('旧请求失败'));
      } else {
        api.response.complete({
          'messages': [_json('stale', '旧连接的消息')],
        });
      }
      await loading;
      expect(state.messages[_roomId], same(current));
      expect(state.lastError, '当前提示');
    });
  }

  group('MessageSnapshot', () {
    test('无缓存或空缓存时按 GET 顺序载入', () {
      final fetched = [_msg('a'), _msg('b')];
      for (final empty in <List<Msg>?>[null, []]) {
        final snapshot = MessageSnapshot.capture(empty);
        expect(snapshot.merge(current: empty, fetched: fetched), fetched);
      }
    });

    test('请求期间移除的旧 id 不复活，GET 已清理的旧项从缓存移除', () {
      final current = [_msg('deleted'), _msg('obsolete'), _msg('kept')];
      final snapshot = MessageSnapshot.capture(current);
      current.removeAt(0);
      current.first.text = '修改过的旧项';
      final kept = _msg('kept');
      final extra = _msg('extra');
      final fetched = [_msg('deleted'), kept, extra];
      expect(snapshot.merge(current: current, fetched: fetched), [kept, extra]);
      expect(snapshot.merge(current: null, fetched: fetched), [extra]);
      expect(snapshot.merge(current: current, fetched: []), isEmpty);
    });

    test('两侧的终态均优先于 streaming 和 retrying', () {
      for (final status in ['streaming', 'retrying']) {
        final live = _msg('m', status: status, text: '更长的正文', steps: 2);
        final snapshot = MessageSnapshot.capture([live]);
        for (final status in ['done', 'aborted', 'error']) {
          final terminal = _msg('m', status: status);
          expect(_winner(snapshot, live, terminal), same(terminal));
          expect(_winner(snapshot, terminal, live), same(terminal), reason: '等回话时才收尾的');
          expect(_winner(MessageSnapshot.capture([terminal]), terminal, live), same(live), reason: '早就收尾、服务端说还在跑');
        }
      }
    });

    test('双 live 依次比较最新正文长度、实际步数，同分取 GET', () {
      final local = _msg('m', status: 'retrying');
      final snapshot = MessageSnapshot.capture([local]);
      local.text = 'AB';
      local.steps.add(ToolStep(tool: 'read'));
      final shorter = _msg('m', status: 'streaming', text: 'C', steps: 2);
      final longer = _msg('m', status: 'streaming', text: 'CDE');
      expect(_winner(snapshot, local, shorter), same(local));
      expect(_winner(snapshot, local, longer), same(longer));

      final equalLength = _msg('m', status: 'streaming', text: 'CD');
      expect(_winner(snapshot, local, equalLength), same(local));
      equalLength.steps.add(ToolStep(tool: 'write'));
      expect(_winner(snapshot, local, equalLength), same(equalLength));
      equalLength.steps.add(ToolStep(tool: 'read'));
      expect(_winner(snapshot, local, equalLength), same(equalLength));
    });

    test('双终态，原引用未变取 GET，替换过引用则取 current', () {
      final old = _msg('m');
      final snapshot = MessageSnapshot.capture([old]);
      final fetched = _msg('m', text: '服务端补全');
      final replacement = _msg('m');
      expect(_winner(snapshot, old, fetched), same(fetched));
      expect(_winner(snapshot, replacement, fetched), same(replacement));
      final absent = MessageSnapshot.capture([_msg('another-id')]);
      expect(_winner(absent, replacement, fetched), same(fetched));
    });

    test('双终态检测同实例的状态与正文变化，仅步数变化时取 GET', () {
      final local = _msg('m', text: '原文');
      final snapshot = MessageSnapshot.capture([local]);
      final fetched = _msg('m', text: '服务端补全');
      local.status = 'aborted';
      expect(_winner(snapshot, local, fetched), same(local));
      local.status = 'done';
      local.text = '修订';
      expect(_winner(snapshot, local, fetched), same(local));
      local.text = '原文';
      local.steps.add(ToolStep(tool: 'read'));
      expect(_winner(snapshot, local, fetched), same(fetched));
    });

    test('表态按值冻结，保留同一 Map 内同一 actor 列表的原地修改', () {
      final actors = ['bot:one', 'bot:two'];
      final local = _msg('m', reactions: {'👍': actors});
      final snapshot = MessageSnapshot.capture([local]);
      actors[1] = 'bot:three';
      expect(_winner(snapshot, local, _msg('m')), same(local));
    });

    test('表态键插入顺序不影响比较，保留 actor 列表顺序', () {
      final local = _msg(
        'm',
        reactions: {
          'z': ['2', '1'],
          'a': ['3'],
        },
      );
      final snapshot = MessageSnapshot.capture([local]);
      final fetched = _msg('m');
      expect(local.reactions.keys, ['z', 'a']);
      local.reactions = {
        'a': ['3'],
        'z': ['2', '1'],
      };
      expect(_winner(snapshot, local, fetched), same(fetched));
      local.reactions['z'] = ['1', '2'];
      expect(_winner(snapshot, local, fetched), same(local));
    });

    test('actor 与表态键含分隔符时仍能辨别不同列表和字段边界', () {
      final local = _msg(
        'm',
        reactions: {
          'x': ['a,b', 'c|y:d'],
        },
      );
      final snapshot = MessageSnapshot.capture([local]);
      final fetched = _msg('m');
      local.reactions = {
        'x': ['a', 'b,c|y:d'],
      };
      expect(_winner(snapshot, local, fetched), same(local));
      local.reactions = {
        'x': ['a,b', 'c'],
        'y': ['d'],
      };
      expect(_winner(snapshot, local, fetched), same(local));
    });

    test('新增消息从头、中、尾按本地顺序插入，跳过 GET 清理的兄弟', () {
      final a = _msg('a');
      final obsolete = _msg('obsolete');
      final snapshot = MessageSnapshot.capture([a, obsolete]);
      final current = [
        _msg('head1'),
        _msg('head2'),
        a,
        _msg('mid1'),
        obsolete,
        _msg('mid2'),
        _msg('b'),
        _msg('tail1'),
        _msg('tail2'),
      ];
      final fetched = [_msg('past'), _msg('a'), _msg('extra'), _msg('b')];
      final merged = snapshot.merge(current: current, fetched: fetched);
      expect(merged.map((m) => m.id), [
        'past',
        'head1',
        'head2',
        'a',
        'extra',
        'mid1',
        'mid2',
        'b',
        'tail1',
        'tail2',
      ]);
      expect(merged.first, same(fetched.first));
      expect(merged.last, same(current.last));
    });

    test('GET 调整兄弟顺序时保持新增消息相对次序', () {
      final a = _msg('a');
      final b = _msg('b');
      final first = _msg('first');
      final second = _msg('second');
      final snapshot = MessageSnapshot.capture([a, b]);
      expect(snapshot.merge(current: [first, a, second, b], fetched: [b, a]), [
        first,
        second,
        b,
        a,
      ]);
    });
  });
}
