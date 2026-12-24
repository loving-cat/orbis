import '../app_state.dart';
import '../l10n/l10n.dart';
import '../markdown_inline.dart';
import '../models.dart';

enum PendingActionKind { extensionAction, confirmation, approval, ask, taskNeedsUser }

class PendingRoomAction {
  const PendingRoomAction({
    required this.room,
    required this.kind,
    required this.summary,
    this.actionId,
    this.irreversible = false,
  });

  final Room room;
  final PendingActionKind kind;
  final String summary;
  final String? actionId;
  final bool irreversible;

  String badgeLabel(AppStrings s) => switch (kind) {
        PendingActionKind.extensionAction => s.t('extensionEvent.pending'),
        PendingActionKind.confirmation => s.t('rooms.badgeConfirm'),
        PendingActionKind.approval => s.t('rooms.badgeApproval'),
        PendingActionKind.ask || PendingActionKind.taskNeedsUser =>
          s.t('rooms.badgeAsk'),
      };
}

/// 检测单个会话是否存在待用户确认 / 审批 / 回复的阻塞项。
PendingRoomAction? detectRoomPendingAction(AppState state, Room room) {
  final pending = state.extensions.waiting.where((row) => row.roomId == room.id).firstOrNull;
  if (pending != null) {
    return PendingRoomAction(room: room, kind: PendingActionKind.extensionAction,
      actionId: pending.id, summary: pending.summary.isEmpty ? pending.name : pending.summary);
  }
  final loaded = state.messages[room.id];
  final msgs = (loaded != null && loaded.isNotEmpty)
      ? loaded
      : [if (room.lastMessage != null) room.lastMessage!];

  // ★ 开场白里的「你现在想做什么」不算「待你处理」。
  //   首开私聊时 bot 会自动自我介绍并弹一张 ask 卡片（服务端 greetDm），
  //   那不是它卡在等你，而是它刚坐下开口。用户还没在这个会话里说过话，
  //   就把这种未回答的 ask 计进待处理，右栏和列表会一直挂着「待回复」。
  final openingOnly = !msgs.any((m) => m.isUser);
  final roomBusy =
      state.typing[room.id] == true ||
      (loaded != null && loaded.any((m) => m.isLive));
  /// 用户最后一次说话的位置 —— 在它**之前**的问句都属于过去的对话。
  final lastUserIdx = msgs.lastIndexWhere((m) => m.isUser);

  for (var i = msgs.length - 1; i >= 0; i--) {
    final m = msgs[i];
    if (m.isConfirmation) {
      final decision = (m.meta?['decision'] as String?) ?? '';
      // 三道兜底（与 isApproval 完全对称），缺一条就会挂出僵尸「待确认」：
      //   ① 已经有结论（批准/拒绝/过期）；
      //   ② 本地就能判出过期（服务端清单可能还没刷新）；
      //   ③ 服务端权威清单里已经没有它（被别处处理掉 / 记录被裁掉）。
      final expiresAt = m.meta?['expiresAt'];
      // ★ 必须 expiresAt > 0 才参与判定：异常/缺省写进来的 0 会被算成
      //   "1970 年就过期了"，于是本该显示待确认的卡片直接被吞掉。
      final expiredLocally = expiresAt is num &&
          expiresAt.toInt() > 0 &&
          DateTime.now().millisecondsSinceEpoch >= expiresAt.toInt();
      if (decision.isEmpty &&
          !expiredLocally &&
          state.isConfirmationStillPending(m.confirmationId)) {
        final raw = (m.meta?['summary'] as String?) ?? m.text;
        return PendingRoomAction(
          room: room,
          kind: PendingActionKind.confirmation,
          summary: markdownPreviewText(raw, maxChars: 72),
          actionId: m.confirmationId,
          irreversible: m.meta?['irreversible'] == true,
        );
      }
    }
    if (m.isApproval) {
      final decision = m.approvalDecision ?? '';
      // ★ 权威清单兜底：这张卡可能早就处理完/被清理，只是本地还留着历史消息。
      //   有服务端清单时以它为准，否则老服务端会永远挂一张「待批准」。
      if (decision.isEmpty && state.isApprovalStillPending(m.approvalId)) {
        final raw = m.approvalSummary ?? m.text;
        return PendingRoomAction(
          room: room,
          kind: PendingActionKind.approval,
          summary: markdownPreviewText(raw, maxChars: 72),
          actionId: m.approvalId,
        );
      }
    }
    if (m.isAsk && !m.askAnswered) {
      // 开场问候（还没聊过）或开场轮次里产生的问句：不弹待处理。
      if (openingOnly || m.meta?['opening'] == true) continue;
      // 用户在这张问句之后又发过言 → 这轮问答早就过去了。
      // 老版本的开场白卡没有 meta.opening，靠这一条才不会变成幽灵。
      if (i < lastUserIdx) continue;
      // 非阻塞卡：服务端 ask_user 默认带 defaultOption，bot 已经按默认值
      // 继续执行了，并没有卡在等用户 —— 不算「待你回复」。
      if (m.meta?['blocking'] != true && m.meta?['defaultOption'] != null) {
        continue;
      }
      return PendingRoomAction(
        room: room,
        kind: PendingActionKind.ask,
        summary: markdownPreviewText(m.text, maxChars: 72),
      );
    }
  }

  for (final task in state.taskRuns.forRoom(room.id)) {
    // ★ 团队任务的「等你回复」只挂在团队群和任务看板。
    //   forRoom 会把「发起会话 or 执行部门」都算进来，于是部门群的活
    //   在发起它的私聊里也会出现一遍 —— 私聊只该显示真正属于它自己的
    //   疑问/审批/直办任务，否则用户点进私聊全是别人的活。
    final dept = task.departmentId;
    if (dept != null &&
        dept.isNotEmpty &&
        dept != room.id &&
        state.rooms.any((r) => r.id == dept && !r.hidden)) {
      continue;
    }
    if (task.phase == 'needs_user' ||
        task.state == 'waiting_approval' ||
        task.state == 'waiting_input') {
      // 审批需要立刻点（工具正卡着等授权）；普通「等你回复」若房间正在流式/思考，
      // 说明汇总或答复还没落地，等回复发出后再亮标签，避免抢跑好几分钟。
      if (task.state != 'waiting_approval' && roomBusy) continue;
      return PendingRoomAction(
        room: room,
        kind: task.state == 'waiting_approval'
            ? PendingActionKind.approval
            : PendingActionKind.taskNeedsUser,
        summary: task.title.isNotEmpty ? task.title : room.name,
      );
    }
  }

  return null;
}

/// 收集可见会话中的所有待处理项。
List<PendingRoomAction> collectPendingRoomActions(AppState state) {
  final out = <PendingRoomAction>[];
  for (final room in state.rooms) {
    if (room.hidden) continue;
    final hit = detectRoomPendingAction(state, room);
    if (hit != null) out.add(hit);
  }
  return out;
}
