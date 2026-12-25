/// 从其他空间复制 Bot 的第一页：按空间列出别处的 Bot，挑一个去看和改。
library;

import 'dart:async';

import 'package:flutter/material.dart';

import '../app_state.dart';
import '../avatar_appearance.dart';
import '../bot_copy.dart';
import '../error_text.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../scope.dart';
import '../space_labels.dart';
import '../spaces_models.dart';
import '../theme.dart';
import '../widgets/blob_avatar.dart';
import '../widgets/toast.dart';
import 'bot_copy_form.dart';

/// 打开复制页，复制好了提示一句。
Future<void> openBotCopy(BuildContext context) async {
  final made = await Navigator.push<Bot>(context, MaterialPageRoute(builder: (_) => const BotCopyScreen()));
  if (made != null && context.mounted) {
    toast(context, L10n.s(context).tf('spaces.copy.done', {'name': made.name}), kind: ToastKind.success);
  }
}

class BotCopyScreen extends StatelessWidget {
  const BotCopyScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context), s = L10n.s(context), here = state.spaces.find(state.currentSpaceId);
    return BotCopyPage(
      title: s.t('spaces.copy'),
      children: [
        Text(
          s.tf('spaces.copy.pick', {'space': here == null ? s.t('spaces.this') : spaceTitle(here, s)}),
          style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
        ),
        for (final space in state.spaces.items)
          if (space.id != state.currentSpaceId) _SpaceBots(key: ValueKey(space.id), space: space),
      ],
    );
  }
}

/// 一个空间和它的 Bot。没开着的只说原因，开起来以后自己去读。
class _SpaceBots extends StatefulWidget {
  const _SpaceBots({super.key, required this.space});
  final SpaceInfo space;

  @override
  State<_SpaceBots> createState() => _SpaceBotsState();
}

class _SpaceBotsState extends State<_SpaceBots> {
  List<Bot>? _bots;
  Object? _error;

  @override
  void initState() {
    super.initState();
    if (widget.space.trouble == null) unawaited(_load());
  }

  @override
  void didUpdateWidget(_SpaceBots old) {
    super.didUpdateWidget(old);
    if (old.space.trouble != null && widget.space.trouble == null) unawaited(_load());
  }

  Future<void> _load() async {
    List<Bot>? bots;
    Object? failed;
    try {
      bots = await botsInSpace(AppScope.read(context), widget.space.id);
    } catch (error) {
      failed = error;
    }
    if (!mounted) return;
    setState(() {
      _bots = bots;
      _error = failed;
    });
  }

  void _retry() {
    setState(() => _error = null);
    unawaited(_load());
  }

  Future<void> _open(Bot bot) async {
    final made = await Navigator.push<Bot>(
      context, MaterialPageRoute(builder: (_) => BotCopyForm(source: bot, from: widget.space)),
    );
    if (made != null && mounted) Navigator.pop(context, made);
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context), trouble = widget.space.trouble, bots = _bots;
    final quiet = TextStyle(fontSize: PB.fsSm, color: PB.textTertiary);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 22, bottom: 6),
          child: Text(spaceTitle(widget.space, s), style: const TextStyle(fontSize: PB.fsBase, fontWeight: FontWeight.w600)),
        ),
        if (trouble != null)
          Text(spaceTroubleText(trouble, s), style: quiet)
        else if (_error != null)
          Row(children: [
            Expanded(child: Text(describeError(_error!, s), style: quiet)),
            TextButton(onPressed: _retry, child: Text(s.t('common.retry'))),
          ])
        else if (bots == null)
          const Align(
            alignment: Alignment.centerLeft,
            child: Padding(
              padding: EdgeInsets.symmetric(vertical: 8),
              child: SizedBox.square(dimension: 14, child: CircularProgressIndicator(strokeWidth: 1.6)),
            ),
          )
        else
          for (final bot in bots) _BotTile(bot: bot, onTap: () => unawaited(_open(bot))),
      ],
    );
  }
}

class _BotTile extends StatelessWidget {
  const _BotTile({required this.bot, required this.onTap});
  final Bot bot;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final look = shownAppearance(bot), about = bot.tagline.isNotEmpty ? bot.tagline : bot.persona.replaceAll('\n', ' ');
    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 4),
      onTap: onTap,
      leading: BlobAvatar(
        seed: bot.id, color: parseAvatarColor(look.color)!, shape: look.shape, useBotAppearance: false,
        size: 38, animate: false, followPointer: false,
      ),
      title: Text(
        bot.isMain ? '${bot.name} · ${L10n.s(context).t('bots.manager')}' : bot.name,
        maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: PB.fsBase, color: PB.textPrimary),
      ),
      subtitle: about.trim().isEmpty ? null : Text(
        about, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
      ),
    );
  }
}
