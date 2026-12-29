// 现有审批与确认的清单查询和旧服务端回退。
part of 'app_state.dart';

extension PendingDecisions on AppState {
  /// 这条审批卡在服务端还有效吗？
  ///
  /// 服务端 `/api/state` 会下发 `pendingApprovalIds` 权威清单；有它时以它为准，
  /// 避免历史消息里那张早已处理/被清理的审批卡永远挂「待批准」。
  /// 老服务端没有这个字段（`_pendingApprovalIds == null`）时保持旧行为。
  bool isApprovalStillPending(String? approvalId) {
    final ids = _pendingApprovalIds;
    if (ids == null) return true;
    if (approvalId == null || approvalId.isEmpty) return true;
    return ids.contains(approvalId);
  }

  /// 这条确认卡现在还需要用户点吗？
  ///
  /// 没从服务端拿到清单前返回 true（保持旧行为：至少不会把该显示的藏掉）。
  bool isConfirmationStillPending(String? confirmationId) {
    final ids = _pendingConfirmationIds;
    if (ids == null) return true;
    final id = confirmationId ?? '';
    if (id.isEmpty) return true;
    return ids.contains(id);
  }

  /// 换成服务端刚给的两份待批清单。老服务端没有的那份保持 null，走各自的兜底。
  void _applyWaiting(Map<String, dynamic> res) {
    final approvals = res['pendingApprovalIds'], confirmations = res['pendingConfirmationIds'];
    if (approvals is List) _pendingApprovalIds = {for (final id in approvals) '$id'};
    if (confirmations is List) {
      _pendingConfirmationIds = {for (final id in confirmations) '$id'};
    } else if (_pendingConfirmationIds == null) {
      unawaited(loadPendingConfirmations());
    }
  }

  /// 单测用：直接指定权威清单（null = 模拟“还没从服务端拿到”）。
  @visibleForTesting
  void setPendingConfirmationIdsForTest(Set<String>? ids) {
    _pendingConfirmationIds = ids == null ? null : {...ids};
  }

  /// 老服务端没有 `pendingConfirmationIds` 时兜底：拉一次确认列表自己算。
  ///
  /// 只保留「还没结论、也没过期」的那些（服务端会把过期的也列出来并标 expired）。
  Future<void> loadPendingConfirmations() async {
    final client = api;
    if (client == null) return;
    try {
      final json = await client.get('/api/confirmations');
      if (!_settingsCurrent(client)) return;
      final list = (json['confirmations'] as List?) ?? const [];
      final now = DateTime.now().millisecondsSinceEpoch;
      _pendingConfirmationIds = collectPendingConfirmationIds(list, now);
      _syncBadge();
      _notify();
    } catch (err) {
      // 拉不到就保持 null（继续用本地扫描），不弹错误打扰用户
      lastError = '$err';
    }
  }

  /// 还没点的审批卡：有权威清单就用它，否则回退到本地消息扫描。
  int _pendingApprovalCount() =>
      _pendingApprovalIds?.length ??
      countPendingApprovalsFromMessages(messages.values);
}
