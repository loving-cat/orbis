/// 会话消息的加载：最近一页、往上翻、跳到很久以前的某一条。
library;

import 'api.dart';
import 'attachment_deletions.dart';
import 'message_snapshot_merge.dart';
import 'models.dart';

/// 列表最上面那一行说什么。none = 这一行不出现。
enum HistoryEdge { none, more, loading, failed, start }

/// 一页消息，和接着往两头翻时要带的 id；null = 到头了，或者服务端太旧不会翻页。
/// at = 服务端取这一页的时刻，0 = 服务端太旧没有写。
typedef _Page = ({List<Msg> messages, String? older, String? newer, int at});

class _Room {
  String? older;
  bool paged = false;
  bool loadingOlder = false;
  bool loadingNewer = false;
  bool failed = false;

  /// 上次取最近一页的时刻，再取时只要这之后变过的
  int at = 0;

  /// 上次取的时候是第几次连上的
  int link = 0;

  /// 离最近的很远的一段：中间隔着没取的，所以单独放，接上了再并进去
  _Section? section;

  String? get cursor => section == null ? older : section!.older;
}

class _Section {
  _Section(_Page page) : messages = page.messages, older = page.older, newer = page.newer;

  List<Msg> messages;
  String? older;
  String? newer;
}

class MessageHistory {
  MessageHistory(
    this.messages, {
    required this._client,
    required this._deletions,
    required this._notify,
    required this._onError,
    required this._onEmpty,
  });

  static const _recent = 200;
  static const _batch = 100;

  /// 会话 → 最近的消息，连着往上翻出来的那些
  final Map<String, List<Msg>> messages;
  final Api? Function() _client;
  final AttachmentDeletions _deletions;
  final void Function() _notify;
  final void Function(Object error) _onError;
  final void Function(String roomId) _onEmpty;

  /// 只有真的向服务端取过的会话才在这里：没打开过的会话来了新消息，
  /// messages 里也会有那一条，但历史还没取。
  final _rooms = <String, _Room>{};
  final _loading = <String, Future<void>>{};
  int _link = 0;
  ({String roomId, String id})? _target;

  /// 现在该显示的：一段旧消息，或者最近的。
  List<Msg> shown(String roomId) => _rooms[roomId]?.section?.messages ?? messages[roomId] ?? const [];

  bool inSection(String roomId) => _rooms[roomId]?.section != null;

  Iterable<List<Msg>> get lists => messages.values.followedBy([
    for (final room in _rooms.values)
      if (room.section != null) room.section!.messages,
  ]);

  Msg? find(String roomId, String id) {
    for (final list in [shown(roomId), messages[roomId] ?? const <Msg>[]]) {
      for (final m in list) {
        if (m.id == id) return m;
      }
    }
    return null;
  }

  HistoryEdge edgeOf(String roomId) {
    final room = _rooms[roomId];
    if (room == null) return HistoryEdge.none;
    if (room.loadingOlder) return HistoryEdge.loading;
    if (room.failed) return HistoryEdge.failed;
    if (room.cursor != null) return HistoryEdge.more;
    return room.paged ? HistoryEdge.start : HistoryEdge.none;
  }

  /// 比手上最早的还早：是还没翻到的旧消息，不是新来的。
  bool isBeyond(Msg msg) {
    final list = messages[msg.roomId];
    return _rooms[msg.roomId]?.older != null && list != null && list.isNotEmpty && msg.createdAt < list.first.createdAt;
  }

  void clear() {
    messages.clear();
    _rooms.clear();
    _loading.clear();
    _target = null;
  }

  void forget(String roomId) {
    messages.remove(roomId);
    _rooms.remove(roomId);
  }

  /// 会话关掉了：翻出来的旧消息不留在内存里。
  void release(String roomId) {
    final room = _rooms[roomId], list = messages[roomId];
    if (room == null || list == null) return;
    room
      ..section = null
      ..failed = false
      ..paged = false;
    if (list.length <= _recent) return;
    messages[roomId] = list.sublist(list.length - _recent);
    room.older = messages[roomId]!.first.id;
  }

  /// 重新连上了：断线期间来的消息手上没有，每个会话下次打开时再取一次。
  void reconnected() => _link++;

  /// 打开过、断线期间又有新动静的会话。列表上的「待处理」照手上的消息算，不能等点开再取。
  /// 服务端太旧就不算，每个都要整页重取，太费流量。
  Iterable<String> behind(List<Room> rooms) => [
    for (final Room(:id, lastMessage: last) in rooms)
      if (last != null && (_rooms[id]?.at ?? 0) > 0 && find(id, last.id)?.updatedAt != last.updatedAt) id,
  ];

  /// 取最近的一页。取过、之后又没断过线，就不再取，force 除外。
  Future<void> load(String roomId, {bool force = false}) {
    if (!force && _rooms[roomId]?.link == _link) return Future.value();
    if (!force && _loading[roomId] != null) return _loading[roomId]!;
    late final Future<void> request;
    request = _load(roomId).whenComplete(() {
      if (identical(_loading[roomId], request)) _loading.remove(roomId);
    });
    return _loading[roomId] = request;
  }

  Future<void> _load(String roomId) async {
    final client = _client();
    if (client == null) return;
    final current = _guard(client), link = _link;
    final snap = MessageSnapshot.capture(messages[roomId]);
    try {
      final page = await _fetch(client, roomId, _recent, since: _rooms[roomId]?.at ?? 0);
      if (!current()) return;
      final list = messages[roomId] ?? const <Msg>[];
      // 翻出来的旧消息和这一页接得上就留着，接不上就不要了
      final first = page.older == null ? null : page.messages.where((m) => !m.isInternal).firstOrNull;
      final joint = first == null ? 0 : list.indexWhere((m) => m.id == first.id);
      final kept = joint > 0 ? list.sublist(0, joint) : const <Msg>[];
      messages[roomId] = [
        ...kept,
        ...snap.merge(current: list.sublist(kept.length), fetched: page.messages),
      ];
      final room = _rooms.putIfAbsent(roomId, _Room.new)
        ..at = page.at
        ..link = link;
      if (kept.isEmpty) room.older = page.older;
      _join(roomId, room);
      _notify();
      if (messages[roomId]!.isEmpty) _onEmpty(roomId);
    } catch (err) {
      if (!current()) return;
      _onError(err);
      _notify();
    }
  }

  /// 往上再取一页。
  Future<void> loadOlder(String roomId) async {
    final room = _rooms[roomId], client = _client();
    final cursor = room?.cursor;
    if (client == null || room == null || cursor == null || room.loadingOlder) return;
    final current = _guard(client);
    room
      ..loadingOlder = true
      ..failed = false;
    _notify();
    try {
      final page = await _fetch(client, roomId, _batch, before: cursor);
      // 等的时候换了一段、或者重新取过，这一页就接不上了
      if (!current() || !identical(_rooms[roomId], room) || room.cursor != cursor) return;
      final section = room.section;
      if (section == null) {
        messages[roomId] = _joined(page.messages, messages[roomId] ?? const []);
        room.older = page.older;
      } else {
        section
          ..messages = _joined(page.messages, section.messages)
          ..older = page.older;
      }
      room.paged = true;
    } catch (_) {
      room.failed = true;
    } finally {
      room.loadingOlder = false;
      _notify();
    }
  }

  /// 正看着一段旧消息时往下再取一页，和最近的接上了就并成一份。
  Future<void> loadNewer(String roomId) async {
    final room = _rooms[roomId], client = _client();
    final section = room?.section;
    if (client == null || room == null || section?.newer == null || room.loadingNewer) return;
    final current = _guard(client);
    room.loadingNewer = true;
    try {
      final page = await _fetch(client, roomId, _batch, after: section!.newer);
      if (!current() || !identical(room.section, section)) return;
      section
        ..messages = _joined(section.messages, page.messages)
        ..newer = page.newer;
      _join(roomId, room);
      _notify();
    } catch (_) {
      // 再往下滑会重新取
    } finally {
      room.loadingNewer = false;
    }
  }

  /// 让这条消息进到列表里，隔得远就换成它附近的一段。
  /// false = 服务端也没有这条；null = 没取到，原因已经报过了。
  Future<bool?> reveal(String roomId, String id) async {
    await load(roomId);
    if (shown(roomId).any((m) => m.id == id)) return true;
    if (find(roomId, id) != null) return leave(roomId);
    final room = _rooms[roomId], client = _client();
    if (client == null || room == null) return null;
    final current = _guard(client);
    try {
      final page = await _fetch(client, roomId, _batch, around: id);
      if (!current() || !identical(_rooms[roomId], room)) return null;
      if (!page.messages.any((m) => m.id == id)) return false;
      room
        ..section = _Section(page)
        ..failed = false
        ..paged = true;
      _join(roomId, room);
      _notify();
      return true;
    } on ApiException catch (err) {
      if (err.status == 404) return false;
      _onError(err);
    } catch (err) {
      _onError(err);
    }
    _notify();
    return null;
  }

  /// 回到最近的消息。本来就是最近的返回 false。
  bool leave(String roomId) {
    final room = _rooms[roomId];
    if (room?.section == null) return false;
    room!
      ..section = null
      ..failed = false;
    _notify();
    return true;
  }

  /// 打开会话后要跳到哪条。会话界面自己来取，取一次就没了。
  void aim(String roomId, String id) {
    _target = (roomId: roomId, id: id);
    _notify();
  }

  String? takeTarget(String roomId) {
    final target = _target;
    if (target?.roomId != roomId) return null;
    _target = null;
    return target!.id;
  }

  void _join(String roomId, _Room room) {
    final section = room.section;
    if (section == null) return;
    final recent = messages[roomId] ?? const <Msg>[];
    final ids = {for (final m in recent) m.id};
    if (section.newer != null && !section.messages.any((m) => ids.contains(m.id))) return;
    messages[roomId] = _joined(section.messages, recent);
    room
      ..older = section.older
      ..section = null;
  }

  static List<Msg> _joined(List<Msg> before, List<Msg> after) {
    final ids = {for (final m in after) m.id};
    return [...before.where((m) => !ids.contains(m.id)), ...after];
  }

  /// 换了服务端、或者附件删除记录变了，等到的结果就作废。
  bool Function() _guard(Api client) {
    _deletions.bind(client);
    final epoch = _deletions.epoch;
    return () => identical(_client(), client) && epoch == _deletions.epoch;
  }

  Future<_Page> _fetch(Api client, String roomId, int limit, {String? before, String? after, String? around, int since = 0}) async {
    final res = await client.get(
      '/api/rooms/$roomId/messages',
      // steps=lite：已完成消息只带 stepCount，老服务端忽略该参数
      query: {
        'limit': '$limit',
        'steps': 'lite',
        if (before != null) 'before': before,
        if (after != null) 'after': after,
        if (around != null) 'around': around,
        if (since > 0) 'since': '$since',
      },
    );
    final got = ((res['messages'] as List?) ?? const [])
        .whereType<Map<String, dynamic>>()
        .map((json) => _deletions.filter(Msg.fromJson(json)))
        .toList();
    final whole = res['page'] is List ? _whole(messages[roomId] ?? const [], got, res['page'] as List) : got;
    if (whole == null) return _fetch(client, roomId, limit);
    return (messages: whole, older: res['older'] as String?, newer: res['newer'] as String?, at: (res['at'] as num?)?.toInt() ?? 0);
  }

  /// 服务端只发了变过的：没变的用手上那份，照 [page]（编号和改动时间）拼回整页。
  /// 手上缺一条、或者改动时间不一样，就拼不成，返回 null。
  static List<Msg>? _whole(List<Msg> have, List<Msg> changed, List<dynamic> page) {
    final known = {for (final m in have) m.id: m, for (final m in changed) m.id: m};
    final whole = changed.where((m) => m.isInternal).toList();
    for (final row in page) {
      final msg = row is List && row.length == 2 ? known[row[0]] : null;
      if (msg == null || msg.updatedAt != (row[1] ?? 0)) return null;
      whole.add(msg);
    }
    return whole;
  }
}
