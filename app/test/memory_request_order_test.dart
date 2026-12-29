import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/memory_requests.dart';
import 'package:pi_bot/models.dart';

class _PendingApi extends Api {
  _PendingApi() : super('http://127.0.0.1:1', 'test');
  final reads = <Completer<Map<String, dynamic>>>[];
  final refreshes = <Completer<Map<String, dynamic>>>[];
  final edits = <(String, Completer<Map<String, dynamic>>)>[];
  final bodies = <Map<String, dynamic>>[];

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) {
    final done = Completer<Map<String, dynamic>>();
    reads.add(done);
    return done.future;
  }

  @override
  Future<Map<String, dynamic>> post(
    String path, [
    Map<String, dynamic>? body,
    String? channel,
  ]) {
    final done = Completer<Map<String, dynamic>>();
    refreshes.add(done);
    return done.future;
  }

  @override
  Future<Map<String, dynamic>> put(String path, [Map<String, dynamic>? body]) {
    final done = Completer<Map<String, dynamic>>();
    bodies.add(body!);
    edits.add(((body['auto'] ?? body['notes']) as String, done));
    return done.future;
  }
}

Map<String, dynamic> _reply(String text, {String bot = 'a'}) => {'notes': '', 'auto': text, 'botId': bot};

AppState _state(_PendingApi api) => AppState()
  ..api = api
  ..rooms = [
    Room(id: 'r', name: '群', kind: 'group', botIds: ['a', 'b']),
  ];

void main() {
  test('存哪段就发哪段；自动整理的那段顺带给还不分段的服务端一份整的', () async {
    final api = _PendingApi();
    final state = _state(api);
    addTearDown(state.dispose);
    final notes = state.saveMemory('r', '手写的', notes: true);
    api.edits.single.$2.complete({'notes': '手写的', 'auto': '整理的', 'summary': '手写的 整理的', 'botId': 'a'});
    final got = await notes;
    expect([got?.notes, got?.summary], ['手写的', '整理的']);
    unawaited(state.saveMemory('r', '改过的'));
    await Future<void>.delayed(Duration.zero);
    expect(api.bodies, [
      {'notes': '手写的', 'botId': 'a'},
      {'auto': '改过的', 'summary': '改过的', 'botId': 'a'},
    ]);
    api.edits.last.$2.complete(_reply('改过的'));
  });

  test('先发的 GET 与增量 POST 均返回当前人工值，默认 bot 和首成员共享记忆', () async {
    final api = _PendingApi();
    final state = _state(api);
    addTearDown(state.dispose);
    final read = state.loadMemory('r');
    final refresh = state.refreshMemory('r', botId: 'a', incremental: true);
    final saved = state.saveMemory('r', '人工定稿');
    api.edits.single.$2.complete(_reply('人工定稿'));
    await saved;
    api.reads.single.complete(_reply('旧模型'));
    api.refreshes.single.completeError(StateError('过时的网络错误'));
    for (final result in await Future.wait([read, refresh])) {
      expect(result?.summary, '人工定稿');
    }
    expect(state.memorySummaries['r:a']?.summary, '人工定稿');
    expect(state.memorySummaries['r']?.summary, '人工定稿');
    expect(state.lastError, isNull);
  });

  test('房间索引尚未载入时，用服务端返回的 botId 对齐默认读与显式首成员保存', () async {
    final api = _PendingApi();
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    final read = state.loadMemory('r');
    final save = state.saveMemory('r', '定稿', botId: 'a');
    api.edits.single.$2.complete(_reply('定稿'));
    await save;
    api.reads.single.complete(_reply('旧的默认 bot 快照'));
    expect((await read)?.summary, '定稿');
    expect(state.memorySummaries['r']?.summary, '定稿');
    expect(state.memorySummaries['r:a']?.summary, '定稿');
  });

  test('默认成员查找的旧错误在房间就绪后等待同成员 PUT 并返回已确认值', () async {
    final api = _PendingApi();
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    final read = state.loadMemory('r');
    final refresh = state.refreshMemory('r', incremental: true);
    expect(api.reads, hasLength(2));
    state.handleFrameForTest({
      't': 'room.created',
      'room': {
        'id': 'r',
        'kind': 'group',
        'botIds': ['a', 'b'],
      },
    });
    final save = state.saveMemory('r', '定稿', botId: 'a');
    for (final lookup in api.reads) {
      lookup.completeError(StateError('过期的成员查询失败'));
    }
    await Future<void>.delayed(Duration.zero);
    api.edits.single.$2.complete(_reply('已确认的定稿'));
    for (final result in await Future.wait([read, refresh, save])) {
      expect(result?.summary, '已确认的定稿');
    }
    expect(state.lastError, isNull);
    expect(api.refreshes, isEmpty);
  });

  test('未载入房间的默认保存先解析身份，随后显式清空仍按同一个成员串行', () async {
    final api = _PendingApi();
    final state = AppState()..api = api;
    addTearDown(state.dispose);
    final first = state.saveMemory('r', '先保存');
    final clear = state.saveMemory('r', '', botId: 'a');
    expect(api.edits, isEmpty);
    api.reads.single.complete(_reply('旧值'));
    await Future<void>.delayed(Duration.zero);
    expect(api.edits.map((edit) => edit.$1), ['先保存']);
    api.edits.first.$2.complete(_reply('先保存'));
    await Future<void>.delayed(Duration.zero);
    expect(api.edits.map((edit) => edit.$1), ['先保存', '']);
    api.edits.last.$2.complete(_reply(''));
    for (final result in await Future.wait([first, clear])) {
      expect(result?.summary, '');
    }
  });

  test('在途 GET 在人工 PUT 确认前先返回，会等到脱敏后的真实保存值', () async {
    final api = _PendingApi();
    final state = _state(api);
    addTearDown(state.dispose);
    final read = state.loadMemory('r', botId: 'a');
    final save = state.saveMemory('r', '请求里的原文');
    bool returned = false;
    final observed = read.then((value) {
      returned = true;
      return value;
    });
    api.reads.single.complete(_reply('旧快照'));
    await Future<void>.delayed(Duration.zero);
    expect(returned, false);
    expect(state.memorySummaries, isEmpty);
    api.edits.single.$2.complete(_reply('服务端脱敏后的定稿'));
    for (final value in await Future.wait([observed, save])) {
      expect(value?.summary, '服务端脱敏后的定稿');
    }
  });

  test('save→clear 按提交顺序传送，同期静默请求等待人工操作；同房另一 bot 独立读', () async {
    final api = _PendingApi();
    final state = _state(api);
    addTearDown(state.dispose);
    final first = state.saveMemory('r', '先保存', botId: 'a');
    final clear = state.saveMemory('r', '');
    final silent = state.refreshMemory('r', botId: 'a', incremental: true);
    final other = state.loadMemory('r', botId: 'b');
    expect(api.edits.map((e) => e.$1), ['先保存']);
    expect(api.refreshes, isEmpty);
    api.reads.single.complete(_reply('乙的记忆', bot: 'b'));
    expect((await other)?.summary, '乙的记忆');
    api.edits.first.$2.complete(_reply('先保存'));
    await Future<void>.delayed(Duration.zero);
    expect(api.edits.map((e) => e.$1), ['先保存', '']);
    api.edits.last.$2.complete(_reply(''));
    for (final result in await Future.wait([first, clear, silent])) {
      expect(result?.summary, '');
    }
    expect(state.memorySummaries['r:b']?.summary, '乙的记忆');
  });

  test('切连接后同房同成员的旧应答、保存错误和队列不能写到新连接', () async {
    final old = _PendingApi();
    final state = _state(old);
    addTearDown(state.dispose);
    final read = state.loadMemory('r');
    final save = state.saveMemory('r', '旧服务保存');
    final queued = state.saveMemory('r', '旧服务清空');
    final current = _PendingApi();
    state.api = current;
    final loaded = state.loadMemory('r');
    current.reads.single.complete(_reply('新服务内容'));
    expect((await loaded)?.summary, '新服务内容');
    if (old.edits.length > 1) old.edits[1].$2.complete(_reply('旧服务清空'));
    old.edits.first.$2.completeError(StateError('旧连接断开'));
    old.reads.single.complete(_reply('旧连接应答'));
    for (final result in await Future.wait([read, save, queued])) {
      expect(result, isNull);
    }
    expect(old.edits.length, 1);
    expect(state.lastError, isNull);
    expect(state.memorySummaries['r']?.summary, '新服务内容');
  });

  test('生成期间发起的 GET 无论先后回包，最终结果来自生成', () async {
    for (final readFirst in [true, false]) {
      final api = _PendingApi();
      final state = _state(api);
      addTearDown(state.dispose);
      final refresh = state.refreshMemory('r', incremental: true);
      final read = state.loadMemory('r');
      if (readFirst) {
        api.reads.single.complete(_reply('GET 取样时的旧值'));
        await read;
      }
      api.refreshes.single.complete(_reply('已更新的结论'));
      expect((await refresh)?.summary, '已更新的结论');
      if (!readFirst) {
        api.reads.single.complete(_reply('GET 取样时的旧值'));
        expect((await read)?.summary, '已更新的结论');
      }
      expect(state.memorySummaries['r:a']?.summary, '已更新的结论');
    }
  });

  test('旧连接的读成功或身份查询出错，都不等待新连接的同名默认成员查找', () async {
    final old = _PendingApi();
    final next = _PendingApi();
    final state = AppState()..api = old;
    addTearDown(state.dispose);
    final results = <MemorySummary?>[];
    final read = state.loadMemory('r', botId: 'a').then(results.add);
    final lookup = state.loadMemory('r').then(results.add);
    final otherRead = state.loadMemory('r', botId: 'b').then(results.add);
    state.api = next;
    final saving = state.saveMemory('r', '新服定稿');
    old.reads.first.complete(_reply('旧服摘要'));
    old.reads[1].completeError(StateError('旧连接已关闭'));
    old.reads[2].completeError(StateError('另一成员的旧请求失败'));
    await Future<void>.delayed(Duration.zero);
    final settledBeforeNewLookup = results.length;
    next.reads.single.complete(_reply('新服原值'));
    await Future<void>.delayed(Duration.zero);
    next.edits.single.$2.complete(_reply('新服定稿'));
    await Future.wait([read, lookup, otherRead]);
    expect(settledBeforeNewLookup, 3);
    expect(results, [null, null, null]);
    expect((await saving)?.summary, '新服定稿');
    expect(state.lastError, isNull);
  });

  test('当前保存失败可重试，失败不清除上次成功的值', () async {
    final api = _PendingApi();
    final state = _state(api);
    addTearDown(state.dispose);
    final initial = state.saveMemory('r', '已保存');
    api.edits.single.$2.complete(_reply('已保存'));
    await initial;
    final failed = state.saveMemory('r', '新值');
    api.edits.last.$2.completeError(StateError('暂时失败'));
    await expectLater(failed, throwsStateError);
    expect(state.memorySummaries['r']?.summary, '已保存');
    final retry = state.saveMemory('r', '新值');
    api.edits.last.$2.complete(_reply('新值'));
    expect((await retry)?.summary, '新值');
  });
}
