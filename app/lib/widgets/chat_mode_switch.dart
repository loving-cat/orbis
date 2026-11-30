import 'package:flutter/material.dart';

import '../l10n/l10n.dart';
import '../theme.dart';

/// 群聊模式的两段切换器：`lead`（负责人统筹）↔ `open`（全员群聊）。
///
/// 冷启动时新建群默认 `open`（新群天然该有活人群聊感），
/// 老群一直是 `lead`（缺省值不变），用户随时可以一键切。
class ChatModeSwitch extends StatelessWidget {
  const ChatModeSwitch({
    super.key,
    required this.mode,
    required this.onChanged,
    this.enabled = true,
  });

  /// 'lead' | 'open'
  final String mode;
  final ValueChanged<String> onChanged;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final accent = PB.colors(context).accentBright;
    return Container(
      padding: const EdgeInsets.all(2),
      decoration: BoxDecoration(
        color: PB.bgActive,
        borderRadius: BorderRadius.circular(PB.rFull),
        border: Border.all(color: PB.borderTertiary),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          _Segment(
            key: const ValueKey('chat-mode-open'),
            label: s.t('room.chatMode.open'),
            selected: mode == 'open',
            accent: accent,
            onTap: enabled && mode != 'open' ? () => onChanged('open') : null,
          ),
          _Segment(
            key: const ValueKey('chat-mode-lead'),
            label: s.t('room.chatMode.lead'),
            selected: mode != 'open',
            accent: accent,
            onTap: enabled && mode == 'open' ? () => onChanged('lead') : null,
          ),
        ],
      ),
    );
  }
}

class _Segment extends StatelessWidget {
  const _Segment({
    super.key,
    required this.label,
    required this.selected,
    required this.accent,
    this.onTap,
  });

  final String label;
  final bool selected;
  final Color accent;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(PB.rFull),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        decoration: BoxDecoration(
          color: selected ? PB.bgElevated : Colors.transparent,
          borderRadius: BorderRadius.circular(PB.rFull),
          border: Border.all(
            color: selected ? accent.withValues(alpha: 0.45) : Colors.transparent,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: PB.fsXxs,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            color: selected ? PB.textPrimary : PB.textTertiary,
          ),
        ),
      ),
    );
  }
}
