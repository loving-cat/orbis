/// 扩展状态、动作等待清单与合并通知。支持能力和所有异步结果都绑定到当前服务。
library;

import 'dart:async';

import 'package:flutter/foundation.dart';

import 'api.dart';
import 'extensions_models.dart';
export 'extensions_models.dart';

class ExtensionsController extends ChangeNotifier {
  ExtensionsController({this.onNotice, this.delay = const Duration(seconds: 3)});

  final void Function(ExtensionNotice notice)? onNotice;
  final Duration delay;
  int _epoch = 0, _revision = 0, _readId = 0;
  Object? _identity;
  int _transport = 0;
  Api? _client;
  bool _supported = false, _manage = false, _loading = false;
  String? _error;
  bool _disposed = false;
  final _installed = <String, ExtensionInfo>{};
  final _pending = <String, ExtensionAction>{};
  final _latest = <String, ExtensionAction>{};
  final _changes = <String, int>{};
  final _versions = <String, int>{};
  final _notices = <String, Map<String, ExtensionAction>>{};
  final _notifiedErrors = <String>{};
  final _outcomes = <String, String>{};
  final _errors = <String, Timer>{};
  Timer? _flush, _expiry, _reload;

  int get epoch => _epoch;
  int get revision => _revision;
  bool get supported => _supported;
  bool get canManage => _supported && _manage;
  bool get loading => _loading;
  String? get error => _error;
  List<ExtensionInfo> get items => List.unmodifiable(_installed.values);
  List<ExtensionAction> get waiting => List.unmodifiable(_pending.values);
  ExtensionInfo? find(String id) => _installed[id];
  ExtensionAction? latest(String actionId) => _latest[actionId] ?? _pending[actionId];
  int pendingForRoom(String roomId) => _pending.values.where((a) => a.roomId == roomId).length;
  int pendingFor(String id) => _pending.values.where((a) => a.extensionId == id).length;

  void bindApi(Api? api, {Object? identity}) {
    final next = api == null ? null : identity ?? '${api.baseUrl}|${api.token.hashCode}';
    final changed = _identity != next;
    final visible = _supported;
    // 页面身份与 HTTP 请求代次是两件事。即使表单保留，也不能让旧请求使用新的凭据。
    if (!identical(api, _client)) {
      _transport++;
      _invalidateRead();
    }
    if (changed) {
      _identity = next;
      _reset();
    }
    _client = api;
    if (changed && visible) notifyListeners();
  }

  void setSupported(bool value) {
    if (_supported == value) return;
    if (!value) _reset();
    _supported = value;
    notifyListeners();
  }

  void _reset() {
    _epoch++;
    _readId++;
    _revision++;
    _loading = _supported = _manage = false;
    _error = null;
    _installed.clear();
    _pending.clear();
    _changes.clear();
    _versions.clear();
    _latest.clear();
    _notices.clear();
    _notifiedErrors.clear();
    _outcomes.clear();
    _flush?.cancel();
    _expiry?.cancel();
    _reload?.cancel();
    for (final timer in _errors.values) {
      timer.cancel();
    }
    _errors.clear();
  }

  @override
  void dispose() {
    _disposed = true;
    _reset();
    _client = null;
    _identity = null;
    super.dispose();
  }

  bool _current(int at) => !_disposed && supported && _epoch == at;

  Future<T> _run<T>(Future<T> Function(ExtensionsApi client) fn, {bool manage = false}) async {
    final at = epoch;
    final client = _client;
    final transport = _transport;
    bool current() => _current(at) && transport == _transport;
    if (!current() || client == null || (manage && !canManage)) {
      throw const ExtensionServiceChanged();
    }
    try {
      final result = await fn(ExtensionsApi(client, current));
      if (!current()) throw const ExtensionServiceChanged();
      return result;
    } catch (_) {
      if (!current()) throw const ExtensionServiceChanged();
      rethrow;
    }
  }

  ExtensionInfo _parse(Object? value, [String? expected]) {
    if (value is! Map<String, dynamic>) throw const FormatException('Invalid extension');
    final info = ExtensionInfo.fromJson(value);
    if (!validExtensionId(info.id) || (expected != null && expected != info.id)) {
      throw const FormatException('Unknown extension');
    }
    return info;
  }

  Future<void> refresh() async {
    if (!_supported || _client == null) return;
    final serial = ++_readId, at = epoch, since = revision;
    final versions = Map.of(_versions);
    _loading = true;
    _error = null;
    notifyListeners();
    try {
      final data = await _run((client) => client.list());
      if (!_current(at) || serial != _readId) return;
      final raw = data['extensions'];
      if (raw is! List) throw const FormatException('Invalid extension list');
      final next = <String, ExtensionInfo>{};
      for (final entry in raw) {
        final info = _parse(entry);
        next[info.id] = info;
      }
      for (final current in _installed.entries) {
        if (versions[current.key] != _versions[current.key]) next[current.key] = current.value;
      }
      _manage = data['canManage'] == true;
      _installed
        ..clear()
        ..addAll(next);
      applySnapshot(data['extensionActions'], since: since);
    } catch (error) {
      if (!_current(at) || serial != _readId) return;
      // 能不能管理只听服务端的。读不到时改成只读，会把用户正在填的设置一起收走。
      _error = error is ApiException ? error.message : 'Extension list unavailable';
    } finally {
      if (_current(at) && serial == _readId) {
        _loading = false;
        notifyListeners();
      }
    }
  }

  Future<ExtensionInfo> _load(
    String? id,
    Future<Map<String, dynamic>> Function(ExtensionsApi) fn, {
    bool manage = false,
    bool read = false,
  }) async {
    final at = epoch;
    final version = id == null ? null : _versions[id];
    final data = await _run(fn, manage: manage);
    if (!_current(at)) throw const ExtensionServiceChanged();
    final item = _parse(data['extension'], id);
    if (read && _versions[id] != version) return find(item.id) ?? item;
    if (read) _manage = data['canManage'] == true;
    _versions[item.id] = (_versions[item.id] ?? 0) + 1;
    _installed[item.id] = item;
    if (!read) _invalidateRead();
    notifyListeners();
    return item;
  }

  void _invalidateRead() {
    _readId++;
    _loading = false;
  }

  Future<ExtensionInfo> detail(String id) => _load(id, (a) => a.detail(id), read: true);

  Future<ExtensionInfo> install(String source, {String? expect, String? confirm}) =>
      _load(expect, (a) => a.install(source, expect: expect, confirm: confirm), manage: true);

  Future<ExtensionInfo> configure(String id, Map<String, dynamic> patch) =>
      _load(id, (a) => a.configure(id, patch), manage: true);

  Future<ExtensionInfo> setEnabled(String id, bool enabled) =>
      _load(id, (a) => a.setEnabled(id, enabled), manage: enabled);

  Future<void> uninstall(String id) async {
    final at = epoch;
    await _run((a) => a.uninstall(id), manage: true);
    if (!_current(at)) throw const ExtensionServiceChanged();
    _invalidateRead();
    _installed.remove(id);
    _versions[id] = (_versions[id] ?? 0) + 1;
    notifyListeners();
  }

  ExtensionAction _parseAction(Map<String, dynamic> json, String id, [String? ref]) {
    final item = ExtensionAction.fromJson(json);
    if (!item.valid || item.extensionId != id || (ref != null && item.id != ref)) {
      throw const FormatException('Invalid extension action');
    }
    return item;
  }

  Future<ExtensionActionPage> actions(String id, {String? before, bool open = false, int limit = 50}) async {
    final data = await _run((a) => a.actions(id, before: before, open: open, limit: limit));
    final entries = data['actions'];
    if (entries is! List) throw const FormatException('Invalid action list');
    return ExtensionActionPage(
      actions: [for (final entry in entries.whereType<Map<String, dynamic>>()) _parseAction(entry, id)],
      hasMore: data['hasMore'] == true,
    );
  }

  Future<ExtensionAction> action(String id, String ref) async {
    final at = epoch, start = _changes[ref];
    final result = _parseAction(await _run((a) => a.action(id, ref)), id, ref);
    if (!_current(at)) throw const ExtensionServiceChanged();
    if (start != _changes[ref] && latest(ref)?.status != result.status) {
      return latest(ref) ?? result;
    }
    return result;
  }

  Future<Uint8List> actionFile(String id, String ref, int index) => _run((a) => a.actionFile(id, ref, index));

  Future<ExtensionAction> decide(String id, String ref, String decision, {required String channel}) async {
    final at = epoch, start = _changes[ref];
    final result = _parseAction(await _run((a) => a.decide(id, ref, decision, channel: channel)), id, ref);
    if (!_current(at)) throw const ExtensionServiceChanged();
    // 立即执行时，完成事件有可能比批准请求的 HTTP 回包更早到。
    if (start != _changes[ref]) return latest(ref) ?? result;
    _receive(result);
    return result;
  }

  /// 服务端读不出清单时会省略它，不能把上次的待办误删。期间送达的事件优先。
  void applySnapshot(Object? actions, {int? since}) {
    if (!_supported || actions is! List) return;
    final now = DateTime.now().millisecondsSinceEpoch;
    final next = <String, ExtensionAction>{};
    for (final raw in actions.whereType<Map<String, dynamic>>()) {
      final row = ExtensionAction.fromJson({...raw, 'needsUser': true});
      if (row.valid && (row.status == 'pending' || row.status == 'unknown') && !row.expiredAt(now)) {
        next[row.id] = row;
      }
    }
    if (since != null) {
      for (final entry in _changes.entries) {
        if (entry.value <= since) continue;
        final row = _pending[entry.key];
        if (row == null) {
          next.remove(entry.key);
        } else {
          next[entry.key] = row;
        }
      }
    }
    _pending
      ..clear()
      ..addAll(next);
    _latest.removeWhere((id, _) => since == null || (_changes[id] ?? 0) <= since);
    _scheduleExpiry();
    notifyListeners();
  }

  void applyEvent(Map<String, dynamic> event) {
    if (!_supported || _disposed) return;
    if (event['t'] == 'extension.action') {
      final row = ExtensionAction.fromJson(event);
      if (row.valid && event['needsUser'] is bool) _receive(row);
    } else if (event['t'] == 'extension.changed') {
      final id = event['id'];
      if (id is! String || !validExtensionId(id)) return;
      _revision++;
      // 事件到达时，使在途旧详情作废，包括等待复核的瞬时异常。
      _versions[id] = (_versions[id] ?? 0) + 1;
      _scheduleRefresh();
      if (event['status'] == 'error') {
        if (_errors[id]?.isActive != true) _errors[id] = Timer(delay, () => _checkError(id));
      } else {
        _notifiedErrors.remove(id);
        _errors.remove(id)?.cancel();
      }
      notifyListeners();
    }
  }

  void _receive(ExtensionAction row) {
    final prior = latest(row.id);
    _changes.remove(row.id);
    _changes[row.id] = ++_revision;
    _latest[row.id] = row;
    while (_changes.length > 1024) {
      _latest.remove(_changes.keys.first);
      _changes.remove(_changes.keys.first);
    }
    final awaiting = row.needsUser && !row.expiredAt(DateTime.now().millisecondsSinceEpoch);
    if (awaiting) {
      _pending[row.id] = row;
      if (prior?.needsUser != true || prior?.status != row.status) _enqueue(row, 'attention');
    } else {
      _pending.remove(row.id);
      if (row.status == 'failed' || row.status == 'expired') _outcome(row, row.status);
    }
    _scheduleExpiry();
    notifyListeners();
  }

  void _outcome(ExtensionAction row, String outcome) {
    if (_outcomes[row.id] == outcome) return;
    _outcomes[row.id] = outcome;
    if (_outcomes.length > 1024) _outcomes.remove(_outcomes.keys.first);
    _enqueue(row, outcome);
  }

  void _scheduleExpiry() {
    _expiry?.cancel();
    int? soonest;
    for (final row in _pending.values) {
      final time = row.expiresAt;
      if (row.status == 'pending' && time != null && (soonest == null || time < soonest)) soonest = time;
    }
    if (soonest == null) return;
    final millis = soonest - DateTime.now().millisecondsSinceEpoch;
    _expiry = Timer(Duration(milliseconds: millis.clamp(1, 86400000)), () {
      final now = DateTime.now().millisecondsSinceEpoch;
      _pending.removeWhere((_, row) {
        if (!row.expiredAt(now)) return false;
        _outcome(row, 'expired');
        return true;
      });
      _scheduleExpiry();
      notifyListeners();
    });
  }

  void _scheduleRefresh() {
    if (_reload?.isActive == true) return;
    _reload = Timer(const Duration(milliseconds: 160), () => unawaited(refresh()));
  }

  Future<void> _checkError(String id) async {
    final ticket = _errors[id];
    final at = epoch;
    try {
      final item = await detail(id);
      if (_errors[id] != ticket ||
          !_current(at) ||
          item.state != 'error' ||
          !item.enabled ||
          !_notifiedErrors.add(id))
        return;
      onNotice?.call(ExtensionNotice(extensionId: id, name: item.name, kind: 'error', count: 1));
    } catch (_) {
      // 正在卸载或暂时离线，没有确认仍在运行的错误就不发通知。
    } finally {
      if (_errors[id] == ticket) _errors.remove(id);
    }
  }

  void _enqueue(ExtensionAction row, String kind) {
    if (onNotice == null) return;
    final key = '${row.extensionId}:$kind';
    (_notices[key] ??= {})[row.id] = row;
    if (_flush?.isActive == true) return;
    _flush = Timer(delay, () {
      final batches = _notices.entries.toList();
      _notices.clear();
      for (final entry in batches) {
        final kind = entry.key.split(':').last;
        final batch = entry.value;
        if (kind == 'attention') batch.removeWhere((id, _) => !_pending.containsKey(id));
        if (batch.isEmpty) continue;
        final target = batch.values.last;
        onNotice?.call(
          ExtensionNotice(
            extensionId: target.extensionId,
            name: target.name.isEmpty ? find(target.extensionId)?.name ?? target.extensionId : target.name,
            kind: kind,
            // 新通知会顶掉同一会话的上一条，所以写现在一共有几条，不写这一批来了几条。
            count: kind == 'attention' ? pendingFor(target.extensionId) : batch.length,
            roomId: target.roomId,
            actionId: target.id,
          ),
        );
      }
    });
  }
}
