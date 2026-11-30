// 表态的展示与选择组件。
//
// · [ReactionPills]：气泡下方那一排「emoji + 人数」胶囊，自己点过的高亮；
//   悬停 tooltip 里的名字**按 actorId 现查**（Bot 改名后立刻同步）。
// · [ReactionPickerRow]：8 个高频表情 + 「+」展开更多；桌面悬停条与移动端
//   长按面板共用同一套，避免两处表情列表走岔。
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../reaction_palette.dart';
import '../theme.dart';

/// 把稳定 actorId 解析成当前显示名（Bot 改名后实时生效）。
String reactionActorName(BuildContext context, String actorId) {
  final strings = L10n.s(context);
  if (actorId == 'user') return strings.t('msg.reactMe');
  final id = actorId.startsWith('bot:') ? actorId.substring(4) : actorId;
  final name = AppScope.maybeOf(context)?.botById(id)?.name.trim() ?? '';
  return name.isEmpty ? id : name;
}

/// 一条消息上的表态胶囊。
class ReactionPills extends StatelessWidget {
  const ReactionPills({
    super.key,
    required this.reactions,
    this.onToggle,
    this.alignEnd = false,
  });

  /// `{ emoji: [actorId] }`。
  final Map<String, List<String>> reactions;

  /// 点已有胶囊 → toggle。
  final void Function(String emoji)? onToggle;

  /// 跟气泡同侧对齐（用户气泡靠右）。
  final bool alignEnd;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final entries = [
      for (final entry in reactions.entries)
        if (entry.value.isNotEmpty) entry,
    ];
    if (entries.isEmpty) return const SizedBox.shrink();
    final row = Wrap(
      spacing: 4,
      runSpacing: 4,
      children: [
        for (final entry in entries)
          _ReactionPill(
            emoji: entry.key,
            count: entry.value.length,
            mine: entry.value.contains('user'),
            tooltip: entry.value
                .map((actorId) => reactionActorName(context, actorId))
                .join(strings.t('msg.reactNamesSep')),
            onTap: onToggle == null ? null : () => onToggle!(entry.key),
          ),
      ],
    );
    return Row(
      mainAxisAlignment: alignEnd
          ? MainAxisAlignment.end
          : MainAxisAlignment.start,
      children: [Flexible(child: row)],
    );
  }
}

class _ReactionPill extends StatelessWidget {
  const _ReactionPill({
    required this.emoji,
    required this.count,
    required this.mine,
    required this.tooltip,
    this.onTap,
  });

  final String emoji;
  final int count;
  final bool mine;
  final String tooltip;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      waitDuration: const Duration(milliseconds: 350),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(PB.rFull),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
          decoration: BoxDecoration(
            color: mine
                ? PB.colors(context).accent.withValues(alpha: 0.16)
                : PB.bgBubble.withValues(alpha: 0.72),
            borderRadius: BorderRadius.circular(PB.rFull),
            border: Border.all(
              color: mine
                  ? PB.colors(context).accent.withValues(alpha: 0.65)
                  : PB.borderTertiary,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(emoji, style: const TextStyle(fontSize: 12, height: 1.2)),
              if (count > 1) ...[
                const SizedBox(width: 3),
                Text(
                  '$count',
                  style: TextStyle(
                    fontSize: PB.fsXxs,
                    fontWeight: FontWeight.w600,
                    color: mine
                        ? PB.colors(context).accent
                        : PB.textTertiary,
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

/// 一行表情选择：8 个高频 + 「+」展开更多。
class ReactionPickerRow extends StatefulWidget {
  const ReactionPickerRow({
    super.key,
    required this.onPick,
    this.expandedByDefault = false,
    this.compact = false,
  });

  final ValueChanged<String> onPick;

  /// 移动端面板里直接铺开（不用再点一次「+」）。
  final bool expandedByDefault;
  final bool compact;

  @override
  State<ReactionPickerRow> createState() => _ReactionPickerRowState();
}

class _ReactionPickerRowState extends State<ReactionPickerRow> {
  late bool _expanded = widget.expandedByDefault;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final size = widget.compact ? 26.0 : 30.0;
    final emojis = _expanded ? extendedReactionEmojis : quickReactionEmojis;
    return Wrap(
      spacing: 2,
      runSpacing: 2,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        for (final emoji in emojis)
          Tooltip(
            message: emoji,
            waitDuration: const Duration(milliseconds: 400),
            child: InkWell(
              onTap: () => widget.onPick(emoji),
              borderRadius: BorderRadius.circular(PB.rFull),
              child: Container(
                width: size,
                height: size,
                alignment: Alignment.center,
                child: Text(
                  emoji,
                  style: TextStyle(fontSize: widget.compact ? 16 : 18),
                ),
              ),
            ),
          ),
        Tooltip(
          message: _expanded
              ? strings.t('msg.reactLess')
              : strings.t('msg.reactMore'),
          waitDuration: const Duration(milliseconds: 400),
          child: InkWell(
            onTap: () => setState(() => _expanded = !_expanded),
            borderRadius: BorderRadius.circular(PB.rFull),
            child: Container(
              width: size,
              height: size,
              alignment: Alignment.center,
              child: Icon(
                _expanded ? LucideIcons.chevronUp : LucideIcons.plus,
                size: 14,
                color: PB.textTertiary,
              ),
            ),
          ),
        ),
      ],
    );
  }
}
