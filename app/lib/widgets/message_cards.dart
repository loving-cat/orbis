// 聊天气泡里独立渲染的交互卡片。未命中时由普通消息继续处理。
import 'package:flutter/material.dart';

import '../app_state.dart';
import '../extensions_controller.dart';
import '../models.dart';
import '../platform.dart';
import '../scope.dart';
import 'approval_card.dart';
import 'ask_card.dart';
import 'confirmation_card.dart';
import 'context_chip.dart';
import 'extension_action_card.dart';
import 'msg_ref_chip.dart';

Widget? messageCard(BuildContext context, Msg msg, {required Future<void> Function(String) onAnswer}) {
  // 引用行（bot 私信了别的 bot）不画气泡，只渲染一个可点的小浮动条。
  if (msg.isRef) return MsgRefChip(refs: msg.refs, senderBotId: msg.authorId);
  // 上下文压缩：在对话中间留一条小横条 ——
  // 不然用户看到的是"bot 刚才那几轮说的话不见了"，不知道发生了什么。
  if (msg.isCompact) return CompactNotice(msg: msg);
  // 「问你」卡片：卡住时让用户点一下/写一句，不用打字回一长串
  if (msg.isAsk) {
    return AskCard(msg: msg, onAnswer: onAnswer);
  }
  // 「要动手了，批不批」卡片（部门规矩 = 需要批准时）
  if (msg.isApproval) {
    return ApprovalCard(
      msg: msg,
      onDecide: (approve) => AppScope.read(context).decideApproval(msg.approvalId ?? '', approve: approve),
    );
  }
  // 确认卡片（不可撤销动作 / 高危动作 / 权限申请）。
  //
  // ★ 谁能批（v2.1.2 起的模型）：
  //   PC 桌面端是用户自己的机器，**默认拥有直接确认权**，卡片上直接给
  //   「拒绝 / 确认批准」；已配对的手机端是同一套能力的远程遥控端。
  //   只有用户在设置里显式关掉「允许在这台电脑上批准」
  //   （`allowLocalApproval === false`）且这条确认要 device 通道时，
  //   桌面端才退回“只显示去手机上批准”。
  //
  //   这里**不再**用 `isMobilePlatform` 硬拦 —— 那正是桌面端点按钮没反应
  //   （卡片干脆被隐藏掉）的 bug 来源。
  if (msg.isConfirmation) {
    final settings = AppScope.of(context).desktopSettings;
    final allowLocal = settings['allowLocalApproval'] != false;
    final minChannel = (msg.meta?['minChannel'] as String?) ?? '';
    return ConfirmationCard(
      msg: msg,
      canApproveHere: isMobilePlatform || allowLocal || minChannel == 'local',
      // ★ 服务端权威清单说它早就不在待确认里了 → 卡片退成灰态「已过期」，
      //   不再摆一个点了也只会 404/403 的按钮。
      stillPending: AppScope.of(context).isConfirmationStillPending(msg.confirmationId),
      onDecide: (approve) => AppScope.read(context).decideConfirmation(msg.confirmationId ?? '', approve: approve),
    );
  }

  final meta = msg.meta;
  if (msg.authorType == 'system' && meta?['extensionActionId'] is String) {
    final action = ExtensionAction.fromJson(meta!);
    if (action.valid && AppScope.of(context).extensions.supported) {
      return ExtensionActionCard(key: ValueKey(action.id), action: action);
    }
  }
  return null;
}
