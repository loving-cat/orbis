/// 主机上有哪些空间：清单、管理动作，以及别的空间有新的待批准时提醒一声。
///
/// 跟着主机走。切换空间、本机令牌轮换都不清空，换了主机才清空。
library;

import 'dart:async';

import 'package:flutter/foundation.dart';

import 'api.dart';
import 'spaces_api.dart';
import 'spaces_models.dart';
export 'spaces_api.dart' show SpaceInput;
export 'spaces_models.dart';

class SpacesController extends ChangeNotifier {
  SpacesController({this.onNotice, this.delay = const Duration(seconds: 3)});

  /// 别的空间多出了待批准的事。几条一起来只提醒一次。
  final void Function(SpaceInfo space)? onNotice;
  final Duration delay;

  Api? _client;
  Object? _identity;
  int _epoch = 0, _revision = 0, _readId = 0;
  bool _supported = false, _manage = false, _loading = false, _disposed = false;
  Object? _error;
  SpacesProblem? _problem;
  List<SpaceInfo> _items = const [];
  String _current = personalSpaceId;

  /// 每个空间上一次看到的待处理数。只在变多时提醒。
  final _seen = <String, int>{};
  final _due = <String>{};
  Timer? _flush, _reload;

  bool get supported => _supported;
  bool get canManage => _supported && _manage;
  bool get loading => _loading;
  Object? get error => _error;
  SpacesProblem? get problem => _problem;
  List<SpaceInfo> get items => _items;
  SpaceInfo? find(String id) => _items.where((space) => space.id == id).firstOrNull;

  /// 建过新空间。没有的话界面上什么都不多。
  bool get hasMore => _items.length > 1;

  /// 用户正在看的空间。它自己的消息走原来的提醒，不在这里重复。
  String get current => _current;
  set current(String id) {
    if (id == _current) return;
    _current = id;
    notifyListeners();
  }

  int get pendingElsewhere =>
      _items.where((space) => space.id != _current).fold(0, (sum, space) => sum + space.pending);

  void bind(Api? client, {Object? identity}) {
    if (_disposed) return;
    _client = client;
    _readId++;
    _loading = false;
    if (_identity == identity) return;
    _identity = identity;
    final visible = _supported;
    _reset();
    if (visible) notifyListeners();
  }

  void setSupported(bool value) {
    if (_supported == value || _disposed) return;
    if (!value) _reset();
    _supported = value;
    notifyListeners();
  }

  void _reset() {
    _epoch++;
    _readId++;
    _supported = _manage = _loading = false;
    _error = _problem = null;
    _items = const [];
    _seen.clear();
    _due.clear();
    _flush?.cancel();
    _reload?.cancel();
  }

  @override
  void dispose() {
    _disposed = true;
    _reset();
    _client = null;
    super.dispose();
  }

  Future<void> refresh() async {
    final client = _client;
    if (client == null || !_supported) return;
    final serial = ++_readId, since = _revision;
    bool current() => !_disposed && serial == _readId;
    _loading = true;
    notifyListeners();
    try {
      final data = await SpacesApi(client).list();
      if (!current()) return;
      final rows = parseSpaces(data['spaces']);
      if (rows == null) throw const FormatException('Invalid space list');
      _manage = data['canManage'] == true;
      _problem = SpacesProblem.tryParse(data['problem']);
      _error = null;
      // 读的时候又来了推送：公开的几项以推送为准，只补上本机才有的设置
      _apply(since == _revision ? rows : [for (final space in _items) space.withDetailsOf(rows.where((r) => r.id == space.id).firstOrNull)]);
    } catch (error) {
      if (current()) _error = error;
    } finally {
      if (current()) {
        _loading = false;
        notifyListeners();
      }
    }
  }

  void applyEvent(Object? raw) {
    if (!_supported || _disposed) return;
    final rows = parseSpaces(raw);
    if (rows == null) return;
    _revision++;
    final stale = rows.length != _items.length || rows.any((space) {
      final known = find(space.id);
      return known == null || known.state != space.state || known.name != space.name;
    });
    _apply([for (final space in rows) space.withDetailsOf(find(space.id))]);
    // 原因、目录这些只有本机看得到，登记表好没好也不在推送里
    if (stale && (_manage || _problem != null) && _reload?.isActive != true) {
      _reload = Timer(const Duration(milliseconds: 160), () => unawaited(refresh()));
    }
    notifyListeners();
  }

  void _apply(List<SpaceInfo> rows) {
    _items = List.unmodifiable(rows);
    for (final space in rows) {
      final before = _seen[space.id];
      _seen[space.id] = space.pending;
      // 第一次看到的只亮红点，不弹提醒
      if (before != null && space.pending > before && space.id != _current) _due.add(space.id);
    }
    _seen.removeWhere((id, _) => find(id) == null);
    if (_due.isEmpty || onNotice == null || _flush?.isActive == true) return;
    _flush = Timer(delay, () {
      final due = _due.toList();
      _due.clear();
      for (final id in due) {
        final space = find(id);
        if (space != null && space.pending > 0 && id != _current) onNotice?.call(space);
      }
    });
  }

  /// 做一次管理动作，返回改完的空间。中途换了主机就返回 null，失败照原样抛给界面。
  Future<SpaceInfo?> _change(Future<Map<String, dynamic>> Function(SpacesApi api) send) async {
    final client = _client, epoch = _epoch;
    if (client == null || !canManage) return null;
    bool current() => !_disposed && epoch == _epoch;
    try {
      final space = SpaceInfo.tryParse((await send(SpacesApi(client)))['space']);
      if (!current()) return null;
      if (space != null) {
        _revision++;
        final known = find(space.id) != null;
        _apply([for (final row in _items) row.id == space.id ? space : row, if (!known) space]);
        notifyListeners();
      }
      return space;
    } catch (_) {
      if (!current()) return null;
      rethrow;
    }
  }

  Future<SpaceInfo?> create(String opId, SpaceInput input) => _change((api) => api.create(opId, input));
  Future<SpaceInfo?> rename(String id, String name) => _change((api) => api.update(id, name: name));
  Future<SpaceInfo?> setCommands(String id, bool on) => _change((api) => api.update(id, commands: on));
  Future<SpaceInfo?> start(String id) => _change((api) => api.start(id));
  Future<SpaceInfo?> stop(String id) => _change((api) => api.stop(id));
  Future<SpaceInfo?> restore(String id) => _change((api) => api.restore(id));

  /// 登记表坏了：用备份恢复，再把清单读回来。
  Future<void> restoreRegistry() async {
    await _change((api) => api.restoreRegistry());
    await refresh();
  }
}
