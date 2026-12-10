import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';

typedef Json = Map<String, dynamic>;

class _LegacyApi extends Api {
  _LegacyApi(this.roomId) : super('http://127.0.0.1:1', null);
  final String roomId;
  final pages = <Completer<Json>>[];
  final limits = <int>[];
  Json? state;

  @override
  Future<Json> get(String path, {Map<String, String>? query}) async {
    if (path == '/api/state') return state!;
    if (path != '/api/rooms/$roomId/messages') return {};
    expect(query?['steps'], 'lite');
    limits.add(int.parse(query!['limit']!));
    final page = Completer<Json>();
    pages.add(page);
    return page.future;
  }
}

List<Json> _rows(dynamic rows) => (rows as List).cast<Json>();

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late Json delivery, deletion, tied;
  setUpAll(() async {
    final result = await Process.run(
      Platform.environment['ORBIS_TEST_NODE'] ?? 'node',
      ['tests/room-activity.mjs', '--frames'],
      workingDirectory: '../server',
      stdoutEncoding: utf8,
      stderrEncoding: utf8,
    );
    expect(result.exitCode, 0, reason: '${result.stderr}');
    final line = const LineSplitter()
        .convert(result.stdout as String)
        .singleWhere((s) => s.startsWith('{"delivery":'));
    final frames = jsonDecode(line) as Json;
    delivery = frames['delivery'] as Json;
    deletion = frames['deletion'] as Json;
    tied = frames['tied'] as Json;
  });

  AppState replay(Json scenario, {Api? api}) {
    final state = AppState()..api = api;
    state.rooms = _rows(scenario['before']).map(Room.fromJson).toList();
    addTearDown(state.dispose);
    return state;
  }

  void expectPreview(
    AppState state,
    Json scenario,
    String? messageId,
    int time,
    String firstRoom,
  ) {
    final room = state.rooms.singleWhere((r) => r.id == scenario['a']);
    expect(room.lastMessage?.id, messageId);
    expect(room.lastMessageAt, time);
    expect(state.rooms.first.id, scenario[firstRoom]);
  }

  void loadTail(AppState state) {
    final id = deletion['a'] as String;
    state.messages[id] = _rows(deletion['page']).map(Msg.fromJson).toList();
    expect(state.messages[id], hasLength(200));
    expect(
      state.messages[id]!.where((m) => !m.isProgress).single.id,
      'temporary',
    );
  }

  Json bareDelete(String id) => {
    't': 'msg.deleted',
    'roomId': deletion['a'],
    'msgId': id,
  };
  Json message(String id, int at) => {
    'roomId': deletion['a'],
    'id': id,
    'text': id,
    'authorType': 'user',
    'createdAt': at,
  };

  test('真实跨部门 WS 插队保留聊天尾预览，旧流收尾不倒退，移动及删除活动源后仍与 Store 一致', () {
    final state = replay(delivery);
    final a = delivery['a'] as String;
    state.messages[a] = [
      state.rooms.singleWhere((r) => r.id == a).lastMessage!,
    ];
    state.handleFrameForTest(delivery['inserted'] as Json);
    expect(state.messages[a]!.map((m) => m.id), delivery['order']);
    expectPreview(state, delivery, 'writing', 300, 'a');
    state.handleFrameForTest(delivery['finished'] as Json);
    expectPreview(state, delivery, 'writing', 300, 'a');
    expect(state.rooms.first.lastMessage!.text, 'finished');
    state.handleFrameForTest(delivery['moved'] as Json);
    expectPreview(state, delivery, delivery['id'] as String, 300, 'a');
    state.handleFrameForTest(delivery['movedBack'] as Json);
    expectPreview(state, delivery, 'writing', 300, 'a');
    state.handleFrameForTest(delivery['deleted'] as Json);
    expectPreview(state, delivery, 'writing', 100, 'b');
  });

  test('同毫秒的第二个房间发来普通 WS 消息，列表与服务端的重连顺序一致', () {
    final state = replay(tied);
    expect(state.rooms.first.id, tied['b']);
    state.handleFrameForTest(tied['event'] as Json);
    final ids = state.rooms.map((r) => r.id).toList();
    expect(ids, [tied['a'], tied['b']]);
    expect(ids, _rows(tied['after']).map((r) => r['id']));
  });

  test('插队投影保留的旧流式预览和已加载气泡都继续接收正文', () {
    final state = replay(delivery);
    final a = delivery['a'] as String;
    state.messages[a] = [state.rooms.singleWhere((r) => r.id == a).lastMessage!];
    state.handleFrameForTest(delivery['inserted'] as Json);
    state.handleFrameForTest({
      't': 'msg.delta',
      'roomId': a,
      'msgId': 'writing',
      'text': '插队后继续写',
    });
    expect(state.messages[a]!.singleWhere((m) => m.id == 'writing').text, '插队后继续写');
    expect(state.rooms.first.lastMessage?.text, '插队后继续写');
    expectPreview(state, delivery, 'writing', 300, 'a');
  });

  test('200 条局部缓存接真实删除帧恢复页外 direct，再次删除得到权威空预览', () {
    final a = deletion['a'] as String;
    final api = _LegacyApi(a);
    final state = replay(deletion, api: api);
    loadTail(state);
    final room = state.rooms.first..unreadCount = 17;
    state.handleFrameForTest(deletion['deleted'] as Json);
    expectPreview(state, deletion, 'direct', 100, 'b');
    expect(state.messages[a], hasLength(199));
    expect(state.messages[a]!.every((m) => m.isProgress), isTrue);
    expect(room.unreadCount, 17);
    state.handleFrameForTest(deletion['empty'] as Json);
    expectPreview(state, deletion, null, 10, 'b');
    expect(api.pages, isEmpty);
  });

  test('旧服裸删除仅读取该房历史，不覆盖 200 条聊天缓存或未读', () async {
    final a = deletion['a'] as String;
    final api = _LegacyApi(a);
    final state = replay(deletion, api: api);
    loadTail(state);
    final room = state.rooms.first..unreadCount = 13;
    state.handleFrameForTest(bareDelete('temporary'));
    expect(api.pages, hasLength(1));
    expect(api.limits.single, greaterThan(200));
    api.pages.single.complete({'messages': deletion['history']});
    await Future<void>.delayed(Duration.zero);
    expectPreview(state, deletion, 'direct', 100, 'b');
    expect(state.messages[a], hasLength(199));
    expect(room.unreadCount, 13);
    state.handleFrameForTest(bareDelete('direct'));
    api.state = {
      'rooms': [
        {
          'id': a,
          'createdAt': 10,
          'lastMessageAt': 1199,
          'lastMessage': _rows(deletion['history']).last,
        },
      ],
    };
    api.pages.last.complete({
      'messages': _rows(deletion['history']).skip(1).toList(),
    });
    await Future<void>.delayed(Duration.zero);
    expectPreview(state, deletion, null, 10, 'b');
    expect(state.rooms, hasLength(2));
  });

  test('旧服连续删除回包逆序，以及同房后续 WS 活动，不允许过期回读覆盖', () async {
    final a = deletion['a'] as String;
    final api = _LegacyApi(a);
    final state = replay(deletion, api: api);
    loadTail(state);
    state.handleFrameForTest(bareDelete('temporary'));
    state.handleFrameForTest(bareDelete('off-page'));
    expect(api.pages, hasLength(2));
    api.pages.last.complete({
      'messages': [message('survived', 180)],
    });
    await Future<void>.delayed(Duration.zero);
    api.pages.first.complete({'messages': deletion['history']});
    await Future<void>.delayed(Duration.zero);
    expectPreview(state, deletion, 'survived', 180, 'a');
    state.handleFrameForTest(bareDelete('survived'));
    state.handleFrameForTest({'t': 'msg.new', 'msg': message('newer', 400)});
    api.pages.last.complete({'messages': deletion['history']});
    await Future<void>.delayed(Duration.zero);
    expectPreview(state, deletion, 'newer', 400, 'a');
  });

  test('旧服回读期间页外流式气泡继续写字，恢复预览时保留新帧的正文', () async {
    final a = deletion['a'] as String;
    final api = _LegacyApi(a);
    final state = replay(deletion, api: api);
    loadTail(state);
    state.handleFrameForTest(bareDelete('temporary'));
    expect(api.pages, hasLength(1));
    state.handleFrameForTest({
      't': 'msg.delta',
      'roomId': a,
      'msgId': 'stream',
      'text': 'new text',
    });
    api.pages.single.complete({
      'messages': [
        {...message('stream', 110), 'status': 'streaming', 'text': 'old text'},
      ],
    });
    await Future<void>.delayed(Duration.zero);
    expectPreview(state, deletion, 'stream', 110, 'b');
    expect(
      state.rooms.singleWhere((r) => r.id == a).lastMessage?.text,
      'new text',
    );
    state.handleFrameForTest({
      't': 'msg.delta',
      'roomId': a,
      'msgId': 'stream',
      'text': 'after read',
    });
    expect(state.rooms.singleWhere((r) => r.id == a).lastMessage?.text, 'after read');
    expect(state.messages[a]!.any((m) => m.id == 'stream'), isFalse);
  });

  test('满房收到进度消息可能裁去页外 direct，旧服回读也遵守这个修订', () async {
    final a = deletion['a'] as String;
    final api = _LegacyApi(a)
      ..state = {
        'rooms': [
          {'id': a, 'createdAt': 10, 'lastMessageAt': 500},
        ],
      };
    final state = replay(deletion, api: api);
    loadTail(state);
    state.handleFrameForTest(bareDelete('temporary'));
    state.handleFrameForTest({
      't': 'msg.new',
      'msg': {
        ...message('progress-latest', 500),
        'meta': {'progress': true},
      },
    });
    expect(api.pages, hasLength(2));
    api.pages.last.complete({
      'messages': _rows(deletion['history']).skip(1).toList(),
    });
    await Future<void>.delayed(Duration.zero);
    api.pages.first.complete({'messages': deletion['history']});
    await Future<void>.delayed(Duration.zero);
    expectPreview(state, deletion, null, 10, 'b');
  });

  test('旧服回读到真正空房时，排除已删气泡时间，保留独立的空房业务时间', () async {
    final a = deletion['a'] as String;
    for (final (raw, expected) in [(300, 10), (75, 75)]) {
      final api = _LegacyApi(a)
        ..state = {
          'rooms': [
            {'id': a, 'createdAt': 10, 'lastMessageAt': raw},
          ],
        };
      final state = replay(deletion, api: api);
      state.handleFrameForTest(bareDelete('temporary'));
      expect(api.pages, hasLength(1));
      api.pages.single.complete({'messages': []});
      await Future<void>.delayed(Duration.zero);
      expectPreview(state, deletion, null, expected, 'b');
    }
  });

  test('同一 API 的新连接复用房间 ID 时，旧房间回读丢弃', () async {
    final a = deletion['a'] as String;
    final api = _LegacyApi(a);
    final state = replay(deletion, api: api);
    loadTail(state);
    state.handleFrameForTest(bareDelete('temporary'));
    expect(api.pages, hasLength(1));
    state.disconnect(keepConfig: true);
    api.pages.single.complete({'messages': deletion['history']});
    final before = state.rooms.first.lastMessageAt;
    await Future<void>.delayed(Duration.zero);
    expect(state.rooms.first.lastMessageAt, before);
    state.handleFrameForTest(bareDelete('temporary'));
    state.handleFrameForTest({
      't': 'hello',
      'rooms': [
        {
          'id': a,
          'lastMessage': message('new-connection', 500),
          'lastMessageAt': 500,
        },
      ],
      'bots': [],
      'summaries': [],
    });
    api.pages.last.complete({'messages': deletion['history']});
    await Future<void>.delayed(Duration.zero);
    expect(state.rooms.single.lastMessage?.id, 'new-connection');
  });

  test('排序保留服务端的用户置顶优先、同为置顶时主控优先', () {
    final state = AppState()
      ..bots = [Bot(id: 'main', name: 'main', role: 'main')];
    addTearDown(state.dispose);
    void room(String id, String bot, bool pinned) => state.handleFrameForTest({
      't': 'room.updated',
      'room': {
        'id': id,
        'kind': 'dm',
        'pinned': pinned,
        'botIds': [bot],
      },
    });
    room('main', 'main', false);
    room('pinned', 'worker', true);
    expect(state.rooms.first.id, 'pinned');
    room('main', 'main', true);
    expect(state.rooms.first.id, 'main');
  });
}
