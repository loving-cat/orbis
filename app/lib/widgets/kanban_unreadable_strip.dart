/// 任务看板顶部的提示：有任务自己的文件读不出来，没有卡片可以写原因（没有时占 0 像素）。
library;

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../theme.dart';

class KanbanUnreadableStrip extends StatelessWidget {
  const KanbanUnreadableStrip({super.key, required this.ids});

  /// 读不出来的根任务 id，文件名就是它加 `.json`。
  final List<String> ids;

  static const _shown = 3;

  @override
  Widget build(BuildContext context) {
    if (ids.isEmpty) return const SizedBox.shrink();
    final s = L10n.s(context);
    final files = ids.take(_shown).map((id) => '$id.json').join(s.t('misc.listSeparator'));
    return Container(
      key: const ValueKey('kanban-unreadable'),
      margin: const EdgeInsets.fromLTRB(10, 2, 10, 6),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: PB.warn.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(PB.rXl),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(LucideIcons.triangleAlert, size: 14, color: PB.warn),
          const SizedBox(width: 7),
          Expanded(
            child: SelectableText(
              s.tf('kanban.unreadable', {'n': ids.length, 'files': ids.length > _shown ? '$files…' : files}),
              style: TextStyle(fontSize: PB.fsXs, color: PB.textPrimary),
            ),
          ),
        ],
      ),
    );
  }
}
