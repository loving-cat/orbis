// 角标/数字胶囊的单一真源（纯逻辑，无 IO）。
//
// 三个消费者共用这一份计算：
//   · 会话列表的数字胶囊（RoomsScreen）
//   · 桌面任务栏 / Dock 角标（TaskbarBadge）
//   · 手机前台提醒（只关心 urgent）
//
// 分开算一定会对不上 —— 真机上出现过「列表显示 3 条，任务栏写着 5」。
import 'models.dart';

/// 一次角标汇总：未读消息 + 待审批 + 待用户拍板的任务。
class BadgeSummary {
  const BadgeSummary({
    this.unreadMessages = 0,
    this.pendingApprovals = 0,
    this.pendingAttentionTasks = 0,
  });

  final int unreadMessages;
  final int pendingApprovals;
  final int pendingAttentionTasks;

  /// 需要用户拍板的一类（审批 + 任务板 needs_you）。
  int get urgentCount => pendingApprovals + pendingAttentionTasks;

  int get total => unreadMessages + urgentCount;

  bool get hasUrgent => urgentCount > 0;

  @override
  bool operator ==(Object other) =>
      other is BadgeSummary &&
      other.unreadMessages == unreadMessages &&
      other.pendingApprovals == pendingApprovals &&
      other.pendingAttentionTasks == pendingAttentionTasks;

  @override
  int get hashCode =>
      Object.hash(unreadMessages, pendingApprovals, pendingAttentionTasks);

  @override
  String toString() =>
      'BadgeSummary(unread: $unreadMessages, approvals: $pendingApprovals, '
      'tasks: $pendingAttentionTasks)';
}

/// 角标数字文案：0 不显示，超过 99 一律 `99+`。
String formatBadgeCount(int count) {
  if (count <= 0) return '';
  if (count > 99) return '99+';
  return '$count';
}

/// 汇总所有**未隐藏**房间的未读 + 外部传入的审批/任务数。
BadgeSummary computeBadgeSummary({
  required Iterable<Room> rooms,
  int pendingApprovals = 0,
  int pendingAttentionTasks = 0,
}) {
  var unread = 0;
  for (final room in rooms) {
    if (room.hidden) continue;
    unread += room.effectiveUnreadCount;
  }
  return BadgeSummary(
    unreadMessages: unread,
    pendingApprovals: pendingApprovals < 0 ? 0 : pendingApprovals,
    pendingAttentionTasks: pendingAttentionTasks < 0
        ? 0
        : pendingAttentionTasks,
  );
}

/// 本地兜底：从已加载消息里数还没结论的审批卡（连老服务端、缺权威清单时用）。
int countPendingApprovalsFromMessages(Iterable<Iterable<Msg>> messageLists) {
  var count = 0;
  for (final list in messageLists) {
    for (final msg in list) {
      if (!msg.isApproval) continue;
      final decision = msg.meta?['decision'];
      if (decision == null || decision == 'pending') count += 1;
    }
  }
  return count;
}

/// 从 `/api/confirmations` 原始列表里筛出「未结论且未过期」的确认 id。
Set<String> collectPendingConfirmationIds(List<dynamic> rawList, int nowMs) {
  return rawList
      .whereType<Map>()
      .where((c) {
        if (c['decision'] != null || c['expired'] == true) return false;
        final expiresAt = c['expiresAt'];
        return expiresAt is! num || nowMs < expiresAt.toInt();
      })
      .map((c) => '${c['id'] ?? ''}')
      .where((id) => id.isNotEmpty)
      .toSet();
}
