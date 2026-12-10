import 'dart:async';

import 'api.dart';
import 'models.dart';

/// 记忆页的 GET、生成与人工保存共享一个房间/成员状态。保存串行发送，
/// 避免旧编辑在服务端最后落地。过期的读请求也向调用方返回最后确认的人工值。
class MemoryRequests {
  MemoryRequests(this._client, this._firstBot, this._notify, this._onError);

  final Api? Function() _client;
  final String? Function(String roomId) _firstBot;
  final void Function() _notify;
  final void Function(Object error) _onError;
  final summaries = <String, MemorySummary>{};
  final _slots = <String, _MemorySlot>{};
  final _defaultBots = <String, String>{};
  final _resolvingEdits = <String, Future<void>>{};
  int _connection = 0;
  int _order = 0;

  void reset() {
    _connection++;
    _slots.clear();
    _defaultBots.clear();
    _resolvingEdits.clear();
    summaries.clear();
  }

  Future<MemorySummary?> load(String roomId, String? botId) => _request(
    roomId,
    botId,
    (client, bot) => client.get(
      '/api/rooms/$roomId/memory',
      query: {if (bot != null) 'botId': bot},
    ),
    read: true,
  );

  Future<MemorySummary?> refresh(
    String roomId,
    String? botId,
    bool incremental,
  ) => _request(
    roomId,
    botId,
    (client, bot) => client.post('/api/rooms/$roomId/memory/refresh', {
      if (bot != null) 'botId': bot,
      if (incremental) 'incremental': true,
    }),
  );

  Future<MemorySummary?> save(String roomId, String? botId, String text) =>
      _request(
        roomId,
        botId,
        (client, bot) => client.saveMemory(roomId, text, botId: bot),
        edit: true,
      );

  Future<MemorySummary?> _request(
    String roomId,
    String? botId,
    Future<Map<String, dynamic>> Function(Api client, String? botId) send, {
    bool edit = false,
    bool read = false,
  }) async {
    final client = _client();
    if (client == null) return null;
    final connection = _connection;
    final revision = ++_order;
    bool connected() =>
        connection == _connection && identical(client, _client());
    String? defaultBot() => _firstBot(roomId) ?? _defaultBots[roomId];
    var bot = botId ?? defaultBot();
    final olderLookup = _resolvingEdits[roomId];
    final lookup = bot == null && edit ? Completer<void>() : null;
    if (lookup != null) _resolvingEdits[roomId] = lookup.future;
    late final Future<MemorySummary?> result;
    try {
      if (olderLookup != null) await olderLookup;
      if (!connected()) return null;
      bot ??= defaultBot();
      Map<String, dynamic>? snapshot;
      // 房间索引还未抵达时，由服务端解析默认成员。GET 的响应直接复用，
      // PUT/POST 在有了实际身份后再进入对应队列。
      if (bot == null) {
        snapshot = await client.get('/api/rooms/$roomId/memory');
        if (!connected()) return null;
        bot = snapshot['botId'] as String?;
        if (bot != null) _defaultBots[roomId] = bot;
      }
      final target = bot;
      result = _send(
        roomId,
        target,
        revision,
        edit,
        read,
        connected,
        () => read && snapshot != null
            ? Future.value(snapshot)
            : send(client, target),
      );
    } catch (err) {
      if (!connected()) return null;
      if (!edit) {
        // 查询身份期间，hello 或另一个默认成员保存可能已经确认实际成员。
        // 失败的旧查询也按该成员的读写顺序结算。
        final resolving = _resolvingEdits[roomId];
        if (resolving != null) await resolving;
        if (!connected()) return null;
        final target = defaultBot();
        if (target != null) {
          return _send(
            roomId, target, revision, edit, read, connected, () => Future.error(err),
          );
        }
      }
      _onError(err);
      _notify();
      if (edit) rethrow;
      return null;
    } finally {
      if (lookup != null) {
        if (identical(_resolvingEdits[roomId], lookup.future))
          _resolvingEdits.remove(roomId);
        lookup.complete();
      }
    }
    return result;
  }

  Future<MemorySummary?> _send(
    String roomId,
    String? bot,
    int revision,
    bool edit,
    bool read,
    bool Function() connected,
    Future<Map<String, dynamic>> Function() send,
  ) async {
    final key = bot == null ? roomId : '$roomId:$bot';
    final slot = _slots.putIfAbsent(key, _MemorySlot.new);
    void publish(MemorySummary value) {
      summaries[key] = value;
      if (bot == (_firstBot(roomId) ?? _defaultBots[roomId]))
        summaries[roomId] = value;
    }

    Future<MemorySummary?> afterEdits() async {
      while (connected() && slot.pending != null) {
        await slot.pending;
      }
      if (!connected()) return null;
      final value = slot.confirmed;
      if (value != null) publish(value);
      return value;
    }

    final previous = slot.pending;
    // GET 可以在生成期间先展示快照，生成成功后才返回的旧快照不再发布。
    bool obsolete() => revision < slot.writeRevision ||
        (read && (revision < slot.readRevision || revision < slot.writeResponse));
    if ((!edit && previous != null) || obsolete()) return afterEdits();
    if (read) {
      slot.readRevision = revision;
    } else {
      slot.writeRevision = revision;
    }
    final done = edit ? Completer<void>() : null;
    if (done != null) slot.pending = done.future;
    try {
      if (previous != null) await previous;
      if (!connected()) return null;
      final json = await send();
      if (!connected()) return null;
      final resolving = _resolvingEdits[roomId];
      if (!edit && resolving != null) await resolving;
      if (!connected()) return null;
      if (edit || !obsolete()) {
        final value = MemorySummary.fromJson(json);
        slot.confirmed = value;
        if (!read) slot.writeResponse = ++_order;
        if (!obsolete()) {
          publish(value);
          _notify();
          return value;
        }
      }
    } catch (err) {
      if (!connected()) return null;
      final resolving = _resolvingEdits[roomId];
      if (!edit && resolving != null) await resolving;
      if (connected() && !obsolete()) {
        final last = slot.confirmed;
        if (last != null) publish(last);
        _onError(err);
        _notify();
        if (edit) rethrow;
        return null;
      }
    } finally {
      if (done != null) {
        if (identical(slot.pending, done.future)) slot.pending = null;
        done.complete();
      }
    }
    return afterEdits();
  }
}

class _MemorySlot {
  int readRevision = 0;
  int writeRevision = 0;
  int writeResponse = 0;
  Future<void>? pending;
  MemorySummary? confirmed;
}
