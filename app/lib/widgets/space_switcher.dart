/// 左上角的空间入口：写着现在在哪个空间，点开换到别的空间。
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../error_text.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../space_labels.dart';
import '../spaces_models.dart';
import '../theme.dart';
import 'anchored_menu.dart';
import 'toast.dart';

/// 一个新空间都没建过时和以前一样，只写用户自己的名字。
class SpaceSwitcher extends StatefulWidget {
  const SpaceSwitcher({super.key});

  @override
  State<SpaceSwitcher> createState() => _SpaceSwitcherState();
}

class _SpaceSwitcherState extends State<SpaceSwitcher> {
  final _anchor = GlobalKey();

  Future<void> _go(AppState state, SpaceInfo space) async {
    final s = L10n.s(context);
    // 停着的进去也只会看到说明页，先在这里说清楚
    if (space.id != state.currentSpaceId && space.trouble != null) {
      return toast(context, spaceTroubleText(space.trouble!, s));
    }
    try {
      await state.switchSpace(space.id);
    } catch (error) {
      if (mounted) toast(context, describeError(error, s), kind: ToastKind.error);
    }
  }

  void _open(AppState state) {
    final s = L10n.s(context), listed = state.spaces.items;
    // 清单还没读到也得能回去
    final rows = listed.isNotEmpty ? listed : const [SpaceInfo(id: personalSpaceId, name: '', state: SpaceState.running)];
    unawaited(showAnchoredMenu(
      context: context, anchorKey: _anchor, title: s.t('spaces.title'), width: 280,
      items: [
        for (final space in rows)
          AnchoredMenuItem(
            icon: space.id == state.currentSpaceId ? LucideIcons.check : LucideIcons.layers,
            title: spaceName(space, s), subtitle: spaceSummary(space, s),
            highlight: space.id == state.currentSpaceId, onTap: () => unawaited(_go(state, space)),
          ),
      ],
    ));
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context), s = L10n.s(context);
    final spaces = state.spaces, here = spaces.find(state.currentSpaceId);
    final entry = spaces.hasMore || state.inNewSpace;
    final label = Text(
      entry
          ? (here == null ? s.t('spaces.title') : spaceTitle(here, s))
          : (state.userName.isNotEmpty ? state.userName : (state.serverUrl ?? 'Orbis')),
      style: const TextStyle(fontSize: PB.fsLg, fontWeight: FontWeight.w500),
      overflow: TextOverflow.ellipsis,
    );
    if (!entry) return label;
    final waiting = spaces.pendingElsewhere;
    return InkWell(
      key: _anchor,
      borderRadius: BorderRadius.circular(PB.rLg),
      onTap: () => _open(state),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 5),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(child: label),
            const SizedBox(width: 4),
            if (state.switchingSpace != null)
              const SizedBox.square(dimension: 12, child: CircularProgressIndicator(strokeWidth: 1.6))
            else
              Icon(LucideIcons.chevronsUpDown, size: 13, color: PB.textTertiary),
            if (waiting > 0)
              Semantics(
                label: s.tf('spaces.elsewhere', {'n': waiting}),
                child: Container(
                  key: const ValueKey('spaces.dot'),
                  width: 7, height: 7, margin: const EdgeInsets.only(left: 5),
                  decoration: BoxDecoration(color: PB.danger, shape: BoxShape.circle),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
