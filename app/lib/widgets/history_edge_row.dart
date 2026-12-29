import 'package:flutter/material.dart';

import '../l10n/l10n.dart';
import '../message_history.dart' show HistoryEdge;
import '../theme.dart';

/// 消息列表最上面那一行：上面还有、正在取、没取到、到头了。
/// 几种说法一样高，换来换去下面的消息不会动。
class HistoryEdgeRow extends StatelessWidget {
  const HistoryEdgeRow({required this.edge, required this.onTap}) : super(key: const ValueKey('history-edge'));

  final HistoryEdge edge;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final label = Text(
      L10n.s(context).t(switch (edge) {
        HistoryEdge.loading => 'chat.olderLoading',
        HistoryEdge.failed => 'chat.olderFailed',
        HistoryEdge.start => 'chat.olderNone',
        _ => 'chat.olderMore',
      }),
      style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
    );
    final tappable = edge == HistoryEdge.more || edge == HistoryEdge.failed;
    return SizedBox(
      height: 40,
      child: Center(
        child: tappable
            ? InkWell(
                onTap: onTap,
                borderRadius: BorderRadius.circular(PB.rFull),
                child: Padding(padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6), child: label),
              )
            : label,
      ),
    );
  }
}
