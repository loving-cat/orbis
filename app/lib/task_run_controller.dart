/// TaskRun 控制器：绑定服务身份与连接代次，合并快照/增量，执行任务级命令。
library;

import 'dart:async';

import 'package:flutter/foundation.dart';

import 'api.dart';
import 'task_run_api.dart';
import 'task_run_merge.dart';
import 'task_run_models.dart';

class TaskRunBusinessException implements Exception {
  TaskRunBusinessException(this.message, {this.code});
  final String message;
  final String? code;
  @override
  String toString() => message;
}

class TaskRunController extends ChangeNotifier {
  TaskRunController({Api? api}) {
    bindApi(api);
  }

  TaskRunApi? _client;
  final TaskRunMerge _merge = TaskRunMerge();
  String? _identity;
  int _epoch = 0;
  bool _loading = false;
  int _refreshId = 0;
  int _incompleteEvents = 0;
  String? _error;
  int _commandSeq = 0;
  bool _lastReplay = false;
  int _activeCount = 0;
  bool _activeComplete = true;
  List<String> _unreadable = const [];
  Map<String, dynamic>? _pendingCommand;

  TaskRunMerge get merge => _merge;
  List<TaskRun> get tasks => _merge.all;
  String? get identity => _identity;
  int get epoch => _epoch;
  bool get loading => _loading;
  String? get error => _error;
  bool get lastReplay => _lastReplay;
  int get activeCount => _activeCount;
  bool get activeComplete => _activeComplete;

  /// 自己的文件读不出来的任务（id）。它们没有卡片可以写原因，由看板顶部单独提示。
  List<String> get unreadable => _unreadable;

  List<TaskRun> forRoom(String roomId, {bool includeDone = false}) =>
      _merge.forRoom(roomId, includeDone: includeDone);

  void bindApi(Api? api, {String? identity}) {
    _client = api == null ? null : TaskRunApi(api);
    final next = identity ?? (api == null ? null : '${api.baseUrl}|${(api.token ?? '').hashCode}');
    if (next != _identity) {
      _identity = next;
      resetForServer(next);
    }
  }

  void resetForServer(String? identity) {
    _epoch += 1;
    _refreshId += 1;
    _loading = false;
    _identity = identity;
    _merge.clear();
    _error = null;
    _pendingCommand = null;
    _activeCount = 0;
    _activeComplete = true;
    _unreadable = const [];
    notifyListeners();
  }

  void _readUnreadable(Map body) {
    final ids = body['unreadable'];
    _unreadable = ids is List ? ids.whereType<String>().toList(growable: false) : const [];
  }

  /// 服务端 hello：权威活跃快照 + 最近终态 + 完整性元信息。
  void applyHello(Map<String, dynamic> event) {
    final server = event['server'];
    final identity = (server is Map ? server['serverInstanceId'] as String? : null) ??
        (event['serverInstanceId'] as String?) ??
        (event['serverName'] as String?) ??
        (event['version'] as String?);
    if (identity != null && identity != _identity) resetForServer(identity);
    // 上一连接仍在路上的分页不能覆盖本次 hello 的完整性。
    _refreshId += 1;
    _loading = false;
    final meta = event['taskRunMeta'];
    final active = (event['taskRuns'] as List?) ?? const [];
    final recent = (event['recentTaskRuns'] as List?) ?? const [];
    _merge.applySnapshot(<String, dynamic>{
      'tasks': [...active, ...recent],
      'cursor': event['cursor'] ?? _merge.cursor,
      if (meta is Map) 'sourceComplete': meta['sourceComplete'],
    });
    if (meta is Map) {
      _activeCount = meta['activeCount'] is num ? (meta['activeCount'] as num).toInt() : _activeCount;
      _activeComplete = meta['sourceComplete'] != false && meta['hasMore'] != true && meta['activeComplete'] == true;
      _readUnreadable(meta);
    }
    _error = null;
    notifyListeners();
    if (!_activeComplete) {
      if (meta is! Map || meta['hasMore'] != false) unawaited(refresh());
    } else {
      final incoming = active.whereType<Map>().map((m) => m['id']).whereType<String>().toSet();
      for (final cached in _merge.all.where((t) => t.isActive)) {
        if (!incoming.contains(cached.id)) unawaited(_refreshOne(cached.id));
      }
    }
  }

  void applyEvent(Map<String, dynamic> event, {int? epoch}) {
    if (epoch != null && epoch != _epoch) return;
    final result = _merge.applyEvent(event);
    final incomplete = event['sourceComplete'] == false;
    final lostCompleteness = incomplete && _activeComplete;
    if (incomplete) {
      _incompleteEvents += 1;
      _activeComplete = false;
    }
    if (result.gap) unawaited(refresh());
    if (result.changed || lostCompleteness) notifyListeners();
  }

  Future<void> _refreshOne(String id) async {
    final client = _client;
    if (client == null) return;
    final epoch = _epoch;
    try {
      final body = await client.snapshot(id);
      if (epoch != _epoch) return;
      if (_merge.applyEvent(body).changed) notifyListeners();
    } catch (_) {}
  }

  /// 扫描完整性与翻页独立。旧服务只有 complete 与 nextCursor，保留原分页协议。
  Future<void> refresh() async {
    final client = _client;
    if (client == null) return;
    final request = ++_refreshId;
    final incompleteAtStart = _incompleteEvents;
    _loading = true;
    notifyListeners();
    try {
      String? cursor;
      final cursors = <String>{};
      var sourceComplete = true;
      var complete = false;
      var count = 0;
      final fetched = <String>{};
      for (var page = 0; page < 10; page += 1) {
        final body = await client.page(scope: 'active', limit: 200, cursor: cursor);
        if (request != _refreshId) return;
        _readUnreadable(body);
        // 原始 Map 直接进入合并器，手工重建会丢掉阶段、阻塞原因和子任务版本等字段。
        final raws = ((body['tasks'] as List?) ?? const []).whereType<Map>();
        for (final raw in raws) {
          final id = raw['id'];
          if (id is String && id.isNotEmpty) fetched.add(id);
        }
        _merge.applySnapshot(body);
        count = body['activeCount'] is num ? (body['activeCount'] as num).toInt() : count;
        sourceComplete = sourceComplete && body['sourceComplete'] != false;
        final hasMore = body['hasMore'] ?? (body['complete'] != true);
        if (hasMore != true) {
          // 仍合并可验证的任务，但分页期间若有扫描失败事件，旧请求无法证明已恢复。
          complete = sourceComplete && body['complete'] == true && incompleteAtStart == _incompleteEvents;
          break;
        }
        final next = body['nextCursor'];
        if (next is! String || next.trim().isEmpty || !cursors.add(next)) break;
        cursor = next;
      }
      _activeCount = count;
      _activeComplete = complete;
      if (complete) {
        for (final cached in _merge.all.where((t) => t.isActive)) {
          if (!fetched.contains(cached.id)) unawaited(_refreshOne(cached.id));
        }
      }
      _error = null;
    } catch (err) {
      if (request != _refreshId) return;
      _activeComplete = false;
      _error = '$err';
    } finally {
      if (request == _refreshId) {
        _loading = false;
        notifyListeners();
      }
    }
  }

  Future<void> refreshHistory() async {
    final client = _client;
    if (client == null) return;
    final epoch = _epoch;
    try {
      final body = await client.page(scope: 'history', limit: 100);
      if (epoch != _epoch) return;
      _merge.applySnapshot(body);
      notifyListeners();
    } catch (_) {}
  }

  /// 任务级命令：发出前保存完整不可变命令信封；成功才清理，未知结果保留可重试。
  Future<TaskRun?> control(
    TaskRun task, {
    required String type,
    String? ref,
    String? text,
    String? decision,
    String? reason,
    String? commandId,
    int? expectedRevision,
    int? extraRuns,
    int? extraTokens,
    String? childTaskRunId,
  }) async {
    final client = _client;
    if (client == null) return null;
    final effectiveId = commandId ?? _nextCommandId(task, type);
    final envelope = <String, dynamic>{
      'commandId': effectiveId,
      'taskId': task.id,
      'type': type,
      'ref': ref,
      'text': text,
      'decision': decision,
      'reason': reason,
      'expectedRevision': expectedRevision ?? task.revision,
      if (extraRuns != null) 'extraRuns': extraRuns,
      if (extraTokens != null) 'extraTokens': extraTokens,
      if (childTaskRunId != null) 'childTaskRunId': childTaskRunId,
    };
    _pendingCommand = envelope;
    final epoch = _epoch;
    try {
      final body = await client.control(
        task: task, type: type, commandId: effectiveId,
        expectedRevision: envelope['expectedRevision'] as int,
        ref: ref, text: text, decision: decision, reason: reason,
        extraRuns: extraRuns, extraTokens: extraTokens, childTaskRunId: childTaskRunId,
      );
      if (epoch != _epoch) return null;
      if (body['ok'] == false || body['accepted'] == false) {
        throw TaskRunBusinessException(
          (body['text'] as String?) ?? (body['code'] as String?) ?? '操作未被服务端接受',
          code: body['code'] as String?,
        );
      }
      _lastReplay = body['replayed'] == true;
      // 保留最近一次命令信封：未知结果/重复回包都可按原操作重试
      final updated = body['taskRun'];
      // 命令回包本身是轻量快照：它不含 waterfall / telemetry。
      // 若这个任务此前已经拉过明细，就要**再拉一次详情**，否则用户点完
      // 「放行」后瀑布流上的按钮与数字还是旧的（他会以为没生效）。
      final hadDetail = _merge.byId(task.id)?.hasDetail == true;
      if (updated is Map) {
        _merge.applyEvent(body);
        notifyListeners();
      }
      if (hadDetail) {
        // 刷新失败不影响主命令结果：命令已经成功落了
        unawaited(fetchDetail(task.id).catchError((Object _) => null));
      }
      return _merge.byId(task.id);
    } catch (err) {
      if (err is TaskRunBusinessException) rethrow;
      rethrow;
    }
  }

  /// 拉一次完整详情（含瀑布流 / 遥测 / 黑板）。
  ///
  /// ★ 为什么要单独一个入口：列表与 WS 增量都不带明细，只有单条详情接口带。
  ///   写回使用共用合并规则，轻量推送不会把明细冲成 null。
  Future<TaskRun?> fetchDetail(String taskRunId) async {
    final client = _client;
    if (client == null) return _merge.byId(taskRunId);
    final epoch = _epoch;
    final detail = await client.fetchDetail(taskRunId);
    if (detail == null || epoch != _epoch) return _merge.byId(taskRunId);
    _merge.applyDetail(detail);
    notifyListeners();
    return _merge.byId(taskRunId);
  }

  /// 一键放行某个等把关的子任务（C5：瀑布流里的「放行」）。
  ///
  /// 放行成功后**主动刷新父任务详情**：子任务那一行的「等把关」徽章与
  /// 遥测里的 `checkpointsPending` 都变了，不刷新用户会重复点。
  Future<TaskRun?> approveCheckpoint(TaskRun task, String childTaskRunId) async {
    final parent = _merge.byId(task.parentTaskId ?? task.id) ?? task;
    final result = await control(
      parent, type: 'approve_checkpoint', childTaskRunId: childTaskRunId,
    );
    await fetchDetail(parent.id).catchError((Object _) => null);
    return result;
  }

  /// 原操作未知结果重试：使用发出前保存的命令信封，不重新拼字段。
  Future<TaskRun?> retryLastControl() async {
    final envelope = _pendingCommand;
    if (envelope == null) return null;
    final task = _merge.byId(envelope['taskId'] as String);
    if (task == null) return null;
    return control(
      task,
      type: envelope['type'] as String,
      ref: envelope['ref'] as String?,
      text: envelope['text'] as String?,
      decision: envelope['decision'] as String?,
      reason: envelope['reason'] as String?,
      commandId: envelope['commandId'] as String,
      expectedRevision: envelope['expectedRevision'] as int,
      // ★ 必须带上：同一个 commandId 的内容指纹要和第一次完全一致，
      //   否则服务端按内容判指纹不符，重试会被拒（而且用户看不懂为什么）。
      extraRuns: envelope['extraRuns'] as int?,
      extraTokens: envelope['extraTokens'] as int?,
      childTaskRunId: envelope['childTaskRunId'] as String?,
    );
  }

  String _nextCommandId(TaskRun task, String type) {
    _commandSeq += 1;
    return 'cmd_${type}_${task.id}_${_commandSeq}_${DateTime.now().microsecondsSinceEpoch}'
        .replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
  }

  void clearError() {
    _error = null;
    notifyListeners();
  }
}
