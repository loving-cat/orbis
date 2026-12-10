/// 房间预览与活动排序，兼容仅广播消息 ID 的旧服务端。
part of 'app_state.dart';

/// 一次旧服回读的修订标记。按消息合并飞行期间的增量，已翻过的聊天页也能保住新正文。
class _RoomPreviewRead {
  final updates = <String, Map<String, dynamic>>{};

  void record(Map<String, dynamic> ev) {
    final id = ev['msgId'];
    if (id is! String) return;
    final patch = switch (ev['t']) {
      'msg.delta' when ev['text'] is String => {
        'text': ev['text'],
        'status': 'streaming',
      },
      'msg.error' => {'error': ev['error'], 'status': 'error'},
      'msg.steps' when ev['steps'] is List => {'steps': ev['steps']},
      'msg.reactions' when ev['reactions'] is Map => {
        'reactions': ev['reactions'],
      },
      _ => null,
    };
    if (patch != null) (updates[id] ??= {}).addAll(patch);
  }
}

extension _RoomActivity on AppState {
  Room? _previewRoom(String roomId) =>
      rooms.where((r) => r.id == roomId).firstOrNull;

  Comparator<Room> get _roomOrder {
    final mainId = bots.where((x) => x.isMain).firstOrNull?.id;
    int rank(Room r) =>
        (r.pinned ? 2 : 0) +
        (r.kind == 'dm' && mainId != null && r.botIds.firstOrNull == mainId
            ? 1
            : 0);
    return (a, b) {
      final priority = rank(b) - rank(a);
      if (priority != 0) return priority;
      final activity = b.lastMessageAt.compareTo(a.lastMessageAt);
      return activity != 0 ? activity : a.id.compareTo(b.id);
    };
  }

  void _setRoomPreview(Room room, Msg? last, int at) {
    room.lastMessage = last;
    if (room.lastMessageAt == at) return;
    room.lastMessageAt = at;
    rooms = [...rooms]..sort(_roomOrder);
  }

  bool _applyRoomPreview(Room room, Object? raw) {
    if (raw is! Map ||
        raw['lastMessageAt'] is! num ||
        !raw.containsKey('lastMessage')) {
      return false;
    }
    final message = raw['lastMessage'];
    if (message != null &&
        (message is! Map<String, dynamic> || message['roomId'] != room.id)) {
      return false;
    }
    _roomPreviewReads.remove(room.id);
    _setRoomPreview(
      room,
      message == null ? null : _visibleMessage(message as Map<String, dynamic>),
      (raw['lastMessageAt'] as num).toInt(),
    );
    return true;
  }

  void _touchRoom(
    Msg msg, {
    Object? projection,
    bool appended = false,
    String? insertBefore,
  }) {
    final room = _previewRoom(msg.roomId);
    if (room == null || _applyRoomPreview(room, projection)) return;
    final pending = _roomPreviewReads.containsKey(room.id);
    if (msg.isProgress) {
      // 满房里增加进度消息也可能裁掉刚回读的早期普通消息。
      if (appended && pending) unawaited(_readRoomPreview(room));
      return;
    }
    final last = room.lastMessage;
    final at = last == null || last.isProgress
        ? msg.createdAt
        : math.max(room.lastMessageAt, msg.createdAt);
    final appendedLast = appended && insertBefore == null;
    final updatedLast = appendedLast || last?.id == msg.id || last == null
        ? msg
        : last;
    _setRoomPreview(room, updatedLast, at);
    // 常规追加已给出新的聊天尾和最新活动。旧端的插队、或未完成回读中的修订需要核实。
    if (appendedLast && msg.createdAt >= at) {
      _roomPreviewReads.remove(room.id);
    } else if (pending || (insertBefore != null && last?.id != insertBefore)) {
      unawaited(_readRoomPreview(room));
    }
  }

  void _applyRoomDelta(String roomId, String msgId, String? text) {
    _bumpRoomActivity(roomId);
    final loaded = _find(roomId, msgId);
    final preview = _previewRoom(roomId)?.lastMessage;
    // 权威预览可能是同一消息的瘦快照，也可能是页外消息，不能拿它替换聊天里的完整气泡。
    final copies = {
      if (loaded != null) loaded,
      if (preview != null && preview.id == msgId) preview,
    };
    var firstText = false;
    for (final msg in copies) {
      if (msg.text.trim().isEmpty && (text?.trim().isNotEmpty ?? false)) firstText = true;
      msg.text = text ?? msg.text;
      msg.status = 'streaming';
    }
    if (copies.isNotEmpty) {
      streamTick.value++;
      _bumpStreamTick(msgId);
    }
    if (copies.isEmpty || firstText) _notify();
  }

  void _moveRoomMessage(Map<String, dynamic> ev) {
    final roomId = ev['roomId'], msgId = ev['msgId'], raw = ev['msg'];
    if (roomId is! String || msgId is! String || raw is! Map<String, dynamic>) {
      return;
    }
    final list = messages[roomId];
    final idx = list?.indexWhere((m) => m.id == msgId) ?? -1;
    if (list != null && idx >= 0) {
      list.removeAt(idx);
      final moved = _visibleMessage(raw);
      final after = list.indexWhere((m) => m.id == ev['afterId']);
      if (!moved.isInternal) {
        list.insert(after >= 0 ? after + 1 : list.length, moved);
      }
    }
    final room = _previewRoom(roomId);
    if (room != null && !_applyRoomPreview(room, ev['roomPreview'])) {
      unawaited(_readRoomPreview(room));
    }
  }

  void _deleteRoomMessage(Map<String, dynamic> ev) {
    final roomId = ev['roomId'], msgId = ev['msgId'];
    if (roomId is! String || msgId is! String) return;
    _retireStreamTick(msgId);
    final list = messages[roomId];
    final removed = list?.where((m) => m.id == msgId).firstOrNull;
    list?.removeWhere((m) => m.id == msgId);
    final room = _previewRoom(roomId);
    if (room == null || _applyRoomPreview(room, ev['roomPreview'])) return;
    final previous = room.lastMessage;
    final deletedAt =
        removed?.createdAt ??
        (previous?.id == msgId ? previous?.createdAt : null);
    if (api != null) {
      unawaited(_readRoomPreview(room, deletedAt: deletedAt));
    } else if (previous?.id == msgId &&
        list != null &&
        list.isNotEmpty &&
        (room.messageCount == list.length + 1 ||
            (room.messageCount == 0 && list.length < 199))) {
      // 离线的小缓存可先移除已知删掉的气泡。缺少服务端空房时间时保留原时间。
      final remaining = list.where((m) => !m.isProgress);
      final next = remaining.lastOrNull;
      final at = next == null
          ? room.lastMessageAt
          : remaining.fold<int>(0, (at, m) => math.max(at, m.createdAt));
      _setRoomPreview(room, next, at);
    }
  }

  Future<void> _readRoomPreview(Room room, {int? deletedAt}) async {
    final client = api;
    if (client == null) return;
    // 每次回读都是该房间的新修订。hello、断线或后续权威投影会作废这次修订。
    final revision = _RoomPreviewRead();
    _roomPreviewReads[room.id] = revision;
    bool current() =>
        !_disposed &&
        identical(api, client) &&
        identical(_roomPreviewReads[room.id], revision) &&
        identical(_previewRoom(room.id), room);
    try {
      final response = await client.get(
        '/api/rooms/${room.id}/messages',
        query: {'limit': '2147483647', 'steps': 'lite'},
      ); // 旧端按自身 maxMessagesPerRoom 限制
      if (!current() || response['messages'] is! List) return;
      final history = response['messages'] as List;
      Map<String, dynamic>? last;
      var at = 0;
      for (final row in history.whereType<Map<String, dynamic>>()) {
        if ((row['meta'] as Map?)?['progress'] == true) continue;
        last = row;
        at = math.max(at, (row['createdAt'] as num?)?.toInt() ?? 0);
      }
      if (last == null) {
        // v2.1.3 的房间行可能还存着进度回执或被删气泡的时间。
        final snapshot = await client.get('/api/state');
        if (!current()) return;
        final record = (snapshot['rooms'] as List?)
            ?.whereType<Map>()
            .where((r) => r['id'] == room.id)
            .firstOrNull;
        if (record == null) return;
        final businessAt = (record['lastMessageAt'] as num?)?.toInt();
        at = (record['createdAt'] as num?)?.toInt() ?? 0;
        if (history.isEmpty &&
            deletedAt != null &&
            businessAt != null &&
            businessAt > 0 &&
            businessAt != deletedAt) {
          at = businessAt;
        }
      }
      _setRoomPreview(
        room,
        last == null
            ? null
            : _visibleMessage({...last, ...?revision.updates[last['id']]}),
        at,
      );
      _notify();
    } catch (_) {
      // 旧端或网络暂不可用，后续 WS 快照仍是权威来源。
    } finally {
      if (identical(_roomPreviewReads[room.id], revision)) {
        _roomPreviewReads.remove(room.id);
      }
    }
  }
}
