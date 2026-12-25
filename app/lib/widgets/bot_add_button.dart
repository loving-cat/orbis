/// 成员页右上角的「+」：新建一个 Bot。
library;

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';

class BotAddButton extends StatelessWidget {
  const BotAddButton({super.key});

  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: L10n.s(context).t('bots.newBot'),
    onPressed: () => _createBot(context),
    icon: const Icon(LucideIcons.plus, size: 20),
  );

  Future<void> _createBot(BuildContext context) async {
    final nameController = TextEditingController();
    final personaController = TextEditingController();
    final emojiController = TextEditingController(text: '🤖');
    final state = AppScope.read(context);

    final created = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(L10n.s(ctx).t('bots.newBot')),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: emojiController,
                decoration: InputDecoration(
                  labelText: L10n.s(ctx).t('bots.emojiLabel'),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: nameController,
                autofocus: true,
                decoration: InputDecoration(
                  labelText: L10n.s(ctx).t('bots.nameLabel'),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: personaController,
                maxLines: 4,
                decoration: InputDecoration(
                  labelText: L10n.s(ctx).t('bots.personaLabel'),
                  alignLabelWithHint: true,
                ),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(L10n.s(ctx).t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(L10n.s(ctx).t('bots.create')),
          ),
        ],
      ),
    );

    if (created != true || nameController.text.trim().isEmpty) return;
    await state.createBot(
      name: nameController.text.trim(),
      persona: personaController.text.trim(),
      emoji: emojiController.text.trim(),
    );
  }
}
