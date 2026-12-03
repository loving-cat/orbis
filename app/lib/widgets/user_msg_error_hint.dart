import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../models.dart';
import '../theme.dart';
import 'diagnostics_sheet.dart';

/// 用户气泡下方的失败提示。
///
/// 为什么需要：用户发出去的那条消息如果没被处理（会话忙、模型起不来、请求被吞），
/// 以前只有服务端日志里有一行，气泡仍是正常颜色 —— 用户以为"它收到了，只是在想"。
/// 这条提示只挂在**用户消息**下面：bot 的错误气泡本来就有自己的红字。
class UserMsgErrorHint extends StatelessWidget {
  const UserMsgErrorHint({super.key, required this.msg});

  final Msg msg;

  @override
  Widget build(BuildContext context) {
    final detail = (msg.error ?? '').trim();
    if (msg.status != 'error' && detail.isEmpty) return const SizedBox.shrink();
    final s = L10n.s(context);
    final label = detail.isEmpty ? s.t('diag.open') : detail;
    return Padding(
      padding: const EdgeInsets.only(top: 6, right: 4),
      child: InkWell(
        onTap: () => showDiagnosticsSheet(context),
        borderRadius: BorderRadius.circular(PB.r2xl),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(LucideIcons.circleAlert, size: 13, color: PB.danger),
            const SizedBox(width: 5),
            Flexible(
              child: Text(
                label.length > 120 ? '${label.substring(0, 118)}…' : label,
                style: TextStyle(
                  fontSize: PB.fsXxs,
                  height: 1.35,
                  color: PB.danger,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
