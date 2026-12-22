/// TaskRun 纯合并：拒绝旧回包、检测缺口、按权威快照恢复。
///
/// 不依赖 Flutter/网络，便于单测。
library;

import 'task_run_models.dart';

class TaskRunMergeResult {
  const TaskRunMergeResult({
    this.changed = false,
    this.stale = false,
    this.gap = false,
  });
  final bool changed;
  final bool stale;
  final bool gap;
}

/// 父记录按 storeVersion 排序，子任务摘要按同一目标版本内的分量排序。
class TaskRunMerge {
  final Map<String, TaskRun> _byId = <String, TaskRun>{};
  int _cursor = 0;

  int get cursor => _cursor;
  List<TaskRun> get all => List<TaskRun>.unmodifiable(_byId.values.toList()..sort(
        (a, b) => b.updatedAt.compareTo(a.updatedAt),
      ));

  TaskRun? byId(String id) => _byId[id];

  void applyDetail(TaskRun detail) => _apply(detail);

  // 子任务不一定触发父记录写入。所有入口只允许完整、可比较的子集合推进，
  // 不让旧详情或未扫描的子集合借父版本更新冲掉已知分工。
  TaskRunMergeResult _apply(TaskRun next) {
    if (next.id.isEmpty) return const TaskRunMergeResult();
    final current = _byId[next.id];
    if (current != null &&
        (next.storeVersion < current.storeVersion || next.revision < current.revision ||
            (next.storeVersion == current.storeVersion && next.revision != current.revision))) {
      return const TaskRunMergeResult(stale: true);
    }
    final gap = current != null && next.storeVersion > current.storeVersion + 1;
    var merged = next;
    if (current != null && next.revision == current.revision) {
      final order = _progressOrder(next, current);
      final sameParent = next.storeVersion == current.storeVersion;
      final advance = order == TaskRunChildrenOrder.newer;
      final trustworthy = order != TaskRunChildrenOrder.unverified;
      final hasDetail = trustworthy && next.hasDetail;
      if (sameParent && !advance && !hasDetail) return TaskRunMergeResult(stale: !trustworthy);
      // 同版只能替换派生字段。详情受同一版本规则约束，轻量推送保留已有明细。
      final body = sameParent ? current : next;
      final progress = advance || (!sameParent && trustworthy) ? next : current;
      final detail = hasDetail ? next : current;
      if (sameParent || !trustworthy || (!hasDetail && current.hasDetail)) {
        merged = body.withProjection(progress: progress, detail: detail);
      }
    }
    _byId[next.id] = merged;
    if (next.storeVersion > _cursor) _cursor = next.storeVersion;
    return TaskRunMergeResult(changed: true, gap: gap);
  }

  TaskRunChildrenOrder _progressOrder(TaskRun next, TaskRun current) {
    if (next.childrenComplete == false) return TaskRunChildrenOrder.unverified;
    final previous = current.childrenVersion;
    final incoming = next.childrenVersion;
    if (previous != null) {
      return incoming?.compareToPrevious(previous) ?? TaskRunChildrenOrder.unverified;
    }
    // 旧服务的同版回包只可补明细。首次拿到可靠的分量时建立基准。
    return incoming == null ? TaskRunChildrenOrder.same : TaskRunChildrenOrder.newer;
  }

  TaskRun _decode(Map raw, {required bool partial}) {
    final json = raw.cast<String, dynamic>();
    return TaskRun.fromJson(partial ? {...json, 'childrenComplete': false} : json);
  }

  void clear() {
    _byId.clear();
    _cursor = 0;
  }

  /// 权威快照：与增量共用 per-record storeVersion 规则；不因缺席推定删除。
  TaskRunMergeResult applySnapshot(Map<String, dynamic> json) {
    final list = (json['tasks'] as List?) ?? const [];
    var changed = false;
    for (final raw in list.whereType<Map>()) {
      // 列表的 sourceComplete 说的是整个目录。任务自己标了完整就以它为准：别的任务的坏文件与它无关。
      final partial = json['sourceComplete'] == false && raw['childrenComplete'] != true;
      if (_apply(_decode(raw, partial: partial)).changed) changed = true;
    }
    final cursor = json['cursor'];
    if (cursor is num && cursor.toInt() > _cursor) _cursor = cursor.toInt();
    return TaskRunMergeResult(changed: changed);
  }

  /// 增量事件：拒绝同版本重复与旧版本；跨度大于 1 报告缺口。
  TaskRunMergeResult applyEvent(Map<String, dynamic> json) {
    final raw = json['taskRun'];
    if (raw is! Map) return const TaskRunMergeResult();
    return _apply(_decode(raw, partial: json['sourceComplete'] == false));
  }

  /// 某房间活跃任务（子任务默认折叠在根任务上）。
  /// 某个会话的任务列表。
  ///
  /// ★ 只返回**根任务**：子任务是父任务内部的执行分工，
  ///   一起平铺出来会让用户以为「5 个任务在抢同一个负责人」，
  ///   实际上它们是同一件事的 4 份分工。子任务通过父任务的
  ///   childrenSummary 展示「谁在跟、做到哪」。
  List<TaskRun> forRoom(String roomId, {bool includeDone = false}) {
    return all
        // ★ 发起会话或执行部门都算「这个房间的任务」：
        //   mainbot 派给部门群的活，用户在部门群右侧栏里也要看得到、能解除阻塞。
        .where((t) =>
            (t.roomId == roomId || t.departmentId == roomId) &&
            t.isRoot &&
            (includeDone || t.isActive))
        .toList(growable: false);
  }

  /// 某个根任务下的子任务（用于详情页展开）。
  List<TaskRun> childrenOf(String rootId) {
    return all.where((t) => t.rootTaskId == rootId && !t.isRoot).toList(growable: false);
  }
}
