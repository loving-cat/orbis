import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../models.dart';
import '../theme.dart';

/// 确认卡片：不可撤销动作 / 高危动作 / 权限申请。
///
/// 和 ApprovalCard 的区别（这个区别是本卡存在的全部理由）：
///
///   · ApprovalCard 管的是**可撤销**动作（写文件、跑命令）。它在本机
///     桌面上点一下就算数 —— 因为搞坏了能重来。
///   · 这张卡管的是**不可撤销**动作（push、删除、对外发送）与权限申请。
///
/// ## 谁能批（v2.1.2 起的模型）
///
/// PC 桌面端是用户自己的机器，**默认拥有最高控制权，卡片上直接就能点批准**；
/// 已配对的手机端是同一套确认能力的**远程遥控端**（出门在外也能批）。
/// 只有用户在设置里显式打开「仅限手机二次确认」时，桌面端才退化成
/// “只显示去手机上批准”（那时 canvas 里 `canApproveHere === false`）。
///
/// ★ 这个判断由调用方算好传进来（`canApproveHere`）：卡片不该自己猜平台 ——
///   桌面端点了却 403（WEAK_CHANNEL）比一个按不动的按钮更糟。
class ConfirmationCard extends StatefulWidget {
  const ConfirmationCard({
    super.key,
    required this.msg,
    required this.onDecide,
    this.canApproveHere = false,
    this.stillPending = true,
  });

  final Msg msg;

  /// approve=true 批准，false 拒绝
  final void Function(bool approve) onDecide;

  /// 当前这台设备够不够格确认。
  ///
  /// 桌面端默认 true（PC 拥有直接确认权）；用户显式开了「仅限手机确认」、
  /// 或不可撤销动作要求 device 通道且本机被收紧时，调用方传 false。
  final bool canApproveHere;

  /// 服务端权威清单里这条**还在等用户点**吗？
  ///
  /// false = 早就被处理掉了（可能在别的设备上批的，也可能过时被清理），
  /// 这时卡片要退成灰态「已过期」，不能还摆着按钮让人反复点。
  final bool stillPending;

  @override
  State<ConfirmationCard> createState() => _ConfirmationCardState();
}

class _ConfirmationCardState extends State<ConfirmationCard> {
  bool _sent = false;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final meta = widget.msg.meta ?? const {};
    final decision = (meta['decision'] as String?) ?? '';
    final approved = decision == 'approved' || decision == 'consumed';
    final summary = (meta['summary'] as String?) ?? widget.msg.text;
    // ★ 过期：显式 expired / 本地时间过了 expiresAt / 权威清单说它不在了。
    //   三种都要退成灰态 —— 否则用户会对着一个永远点不动的卡片反复点
    //   （服务端会 404/403，看起来就像“点了没反应”）。
    final expiresAt = meta['expiresAt'];
    final expiredByTime = expiresAt is num &&
        DateTime.now().millisecondsSinceEpoch >= expiresAt.toInt();
    final expired = decision == 'expired' ||
        (decision.isEmpty && (expiredByTime || !widget.stillPending));
    final decided = decision.isNotEmpty || expired;
    final irreversible = !expired && meta['irreversible'] == true;

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 520),
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
          decoration: BoxDecoration(
            color: PB.bgElevated,
            borderRadius: BorderRadius.circular(PB.rXl),
            border: Border.all(
              // 过期是「已经没用的事」，用中性灰 —— 不该再像待处理那样标红
              color: expired
                  ? PB.borderSecondary
                  : decided
                      ? (approved
                            ? PB.success.withValues(alpha: 0.25)
                            : PB.danger.withValues(alpha: 0.3))
                      // 不可撤销的动作一律用更重的边框色 ——
                      // 视觉上要先于文字告诉用户"这条不一样"
                      : (irreversible ? PB.danger : PB.warn).withValues(alpha: 0.45),
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  Icon(
                    expired
                        ? LucideIcons.clock
                        : decided
                            ? (approved ? LucideIcons.shieldCheck : LucideIcons.shieldX)
                            // 能在这里批：用“注意”图标（不是手机图标 —— 那会让人
                            // 以为“还是得去手机上”，下面明明有批准按钮）
                            : (widget.canApproveHere
                                  ? LucideIcons.shieldAlert
                                  : LucideIcons.smartphone),
                    size: 15,
                    color: expired
                        ? PB.textQuaternary
                        : decided
                            ? (approved ? PB.success : PB.danger)
                            : (irreversible ? PB.danger : PB.warn),
                  ),
                  const SizedBox(width: 7),
                  Expanded(
                    child: Text(
                      expired
                          ? s.t('confirm.expired')
                          : decided
                              ? (approved ? s.t('confirm.approved') : s.t('confirm.rejected'))
                              : (widget.canApproveHere
                                    // 本机能批：中性文案，不再暗示“必须去手机”
                                    ? (irreversible
                                          ? s.t('confirm.needConfirmIrreversible')
                                          : s.t('confirm.needConfirm'))
                                    : (irreversible
                                          ? s.t('confirm.needPhoneIrreversible')
                                          : s.t('confirm.needPhone'))),
                      style: TextStyle(
                        fontSize: PB.fsXxs,
                        fontWeight: FontWeight.w600,
                        color: expired
                            ? PB.textQuaternary
                            : decided
                                ? (approved ? PB.success : PB.danger)
                                : (irreversible ? PB.danger : PB.warn),
                      ),
                    ),
                  ),
                  if (irreversible)
                    Padding(
                      padding: const EdgeInsets.only(left: 6),
                      child: Text(
                        s.t('confirm.irreversible'),
                        style: TextStyle(fontSize: PB.fsXxs, color: PB.danger),
                      ),
                    ),
                ],
              ),
              const SizedBox(height: 8),
              Text(
                summary,
                maxLines: 5,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontFamily: PB.monoFamily,
                  fontFamilyFallback: PB.monoFallback,
                  fontSize: PB.fsXs,
                  color: expired ? PB.textTertiary : PB.textPrimary,
                  height: 1.5,
                ),
              ),
              if (!decided) ...[
                const SizedBox(height: 10),
                if (widget.canApproveHere)
                  Row(
                    mainAxisAlignment: MainAxisAlignment.end,
                    children: [
                      TextButton(
                        onPressed: _sent
                            ? null
                            : () {
                                setState(() => _sent = true);
                                widget.onDecide(false);
                              },
                        child: Text(s.t('confirm.reject')),
                      ),
                      const SizedBox(width: 6),
                      FilledButton(
                        style: FilledButton.styleFrom(
                          backgroundColor: irreversible ? PB.danger : null,
                        ),
                        onPressed: _sent
                            ? null
                            : () {
                                setState(() => _sent = true);
                                widget.onDecide(true);
                              },
                        child: Text(s.t('confirm.confirmApprove')),
                      ),
                    ],
                  )
                else
                  // ★ 本机不够格批（用户显式开了「仅限手机二次确认」）：
                  //   不画按钮。画一个按不动的按钮会让人以为是 bug；画一个能按的
                  //   则是假的安全感 —— 服务端会 403（WEAK_CHANNEL），
                  //   而用户已经以为自己批过了。
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: Text(
                      s.t('confirm.openOnPhone'),
                      style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
                    ),
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
