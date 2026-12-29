import 'package:flutter/material.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../theme.dart';

/// 「开新会话」：先选记忆留着还是一起忘掉。服务端还不能选时，说明会一起忘掉。
Future<void> startNewSession(BuildContext context, AppState state, Room room) async {
  final canKeep = state.canKeepMemory;
  var keep = canKeep;
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) {
      final s = L10n.s(ctx);
      return AlertDialog(
        title: Text(s.t('chat.newSession')),
        content: SingleChildScrollView(
          child: StatefulBuilder(
            builder: (_, setState) => Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(s.t('chat.newSessionBody')),
                const SizedBox(height: 12),
                if (!canKeep)
                  Text(s.t('chat.newSession.forgetHint'))
                else
                  RadioGroup<bool>(
                    groupValue: keep,
                    onChanged: (value) => setState(() => keep = value ?? keep),
                    child: Column(
                      children: [
                        for (final (value, name) in const [(true, 'keep'), (false, 'forget')])
                          RadioListTile<bool>(
                            key: ValueKey('new-session-$name'),
                            value: value,
                            contentPadding: EdgeInsets.zero,
                            title: Text(s.t('chat.newSession.$name')),
                            subtitle: Text(
                              s.t('chat.newSession.${name}Hint'),
                              style: TextStyle(fontSize: PB.fsXs, color: PB.textSecondary),
                            ),
                          ),
                      ],
                    ),
                  ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: Text(s.t('common.cancel'))),
          FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(s.t('chat.newSession'))),
        ],
      );
    },
  );
  if (ok == true) await state.resetSession(room.id, keepMemory: keep);
}
