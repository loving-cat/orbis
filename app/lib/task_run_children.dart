/// 子任务进度和版本向量。父记录的持久版本不随子任务单独推进。
part of 'task_run_models.dart';

/// 每个 Bot 在名单中占一行。取消不算交付，也不再需要跟进。
class TaskRunChild {
  const TaskRunChild({
    required this.botId,
    required this.name,
    required this.state,
    required this.done,
    this.total = 1,
    this.completed = 0,
    this.cancelled = 0,
    bool? following,
  }) : following = following ?? (!done && state != 'cancelled' && state != 'completed');

  final String botId;
  final String name;
  final String state;
  final bool done;
  final int total;
  final int completed;
  final int cancelled;
  final bool following;

  factory TaskRunChild.fromJson(Map<String, dynamic> json) {
    final state = _asString(json['state']);
    final done = state != 'cancelled' && json['done'] == true;
    return TaskRunChild(
      botId: _asString(json['botId']),
      name: _asString(json['name']),
      state: state,
      done: done,
      total: _asInt(json['total'], 1),
      completed: _asInt(json['completed'], done ? 1 : 0),
      cancelled: _asInt(json['cancelled'], state == 'cancelled' ? 1 : 0),
      following: json['following'] is bool ? json['following'] as bool : null,
    );
  }

  String get progressText {
    final status = switch (state) {
      'running' => '在做',
      'queued' => '排队',
      'verifying' => '验收中',
      'waiting_approval' => '等待批准',
      'waiting_input' => '等待补充',
      'waiting_dependency' => '等待子任务',
      'blocked' => '受阻',
      'paused_budget' => '额度用尽',
      'paused_user' => '已暂停',
      'cancelled' => '已取消',
      'completed' => '已交',
      _ => done ? '已交' : state,
    };
    if (total <= 1) return status;
    return [if (following) status, '已完成 $completed/$total', if (cancelled > 0) '已取消 $cancelled'].join(' · ');
  }
}

class TaskRunChildren {
  const TaskRunChildren({
    required this.total,
    required this.done,
    required this.running,
    required this.waiting,
    this.cancelled = 0,
    this.legacy = false,
    this.participants = const [],
    this.participantsTruncated = 0,
    this.participantTotal = 0,
  });

  final int total;
  final int done;
  final int running;
  final int waiting;
  final int cancelled;
  final bool legacy;
  final List<TaskRunChild> participants;
  final int participantsTruncated;
  final int participantTotal;

  String get truncatedHint => participantsTruncated > 0 ? '另有 $participantsTruncated 人参与' : '';

  factory TaskRunChildren.fromJson(Map<String, dynamic> json) {
    final raw = json['participants'];
    final participants = (raw is List ? raw : const [])
        .whereType<Map>()
        .map((e) => TaskRunChild.fromJson(e.cast<String, dynamic>()))
        .toList(growable: false);
    final truncated = _asInt(json['participantsTruncated']);
    return TaskRunChildren(
      total: _asInt(json['total']),
      done: _asInt(json['done']),
      running: _asInt(json['running']),
      waiting: _asInt(json['waiting']),
      cancelled: _asInt(json['cancelled']),
      legacy: json['cancelled'] is! int,
      participants: participants,
      participantsTruncated: truncated,
      participantTotal: _asInt(json['participantTotal'], participants.length + truncated),
    );
  }

  bool get isEmpty => total == 0;

  // 旧服务的 done 包含取消，缺少明细时不能推断交付数。
  String get progressText => [
    legacy ? '子任务已结束 $done/$total' : '子任务已完成 $done/$total',
    if (cancelled > 0) '已取消 $cancelled',
  ].join(' · ');
}

enum TaskRunChildrenOrder { newer, same, unverified }

/// 每项为 `[子任务 ID, storeVersion, state]`，覆盖名单截断之外的分工。
class TaskRunChildrenVersion {
  TaskRunChildrenVersion._(this._byId);
  final Map<String, ({int version, String state})> _byId;

  static TaskRunChildrenVersion? parse(Object? raw, TaskRunChildren? summary) {
    if (raw is! List || raw.length != (summary?.total ?? 0)) return null;
    final byId = <String, ({int version, String state})>{};
    var completed = 0;
    var cancelled = 0;
    for (final row in raw) {
      if (row case [String id, int version, String state]) {
        if (id.trim().isEmpty || version < 0 || state.trim().isEmpty || byId.containsKey(id)) return null;
        if (state == 'completed') completed++;
        if (state == 'cancelled') cancelled++;
        byId[id] = (version: version, state: state);
      } else {
        return null;
      }
    }
    if (summary != null &&
        (summary.done != completed ||
            summary.cancelled != cancelled ||
            summary.running < 0 ||
            summary.waiting < 0 ||
            completed + cancelled + summary.running + summary.waiting != raw.length)) {
      return null;
    }
    return TaskRunChildrenVersion._(byId);
  }

  /// 缺项、分量倒退或同版状态冲突时不可替换；相同版本仅认可明确的终态推进。
  TaskRunChildrenOrder compareToPrevious(TaskRunChildrenVersion previous) {
    var changed = _byId.length > previous._byId.length;
    for (final entry in previous._byId.entries) {
      final next = _byId[entry.key];
      final old = entry.value;
      if (next == null || next.version < old.version) return TaskRunChildrenOrder.unverified;
      if (next.version > old.version) {
        changed = true;
      } else if (next.state != old.state) {
        if (_terminal(old.state) || !_terminal(next.state)) return TaskRunChildrenOrder.unverified;
        changed = true;
      }
    }
    return changed ? TaskRunChildrenOrder.newer : TaskRunChildrenOrder.same;
  }

  static bool _terminal(String state) => state == 'completed' || state == 'cancelled';
}
