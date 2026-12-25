/// 「这个空间暂时进不去」的说明页：写清原因，给出修好它和回个人空间的办法。
library;

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../platform.dart';
import '../scope.dart';
import '../space_actions.dart';
import '../space_labels.dart';
import '../spaces_models.dart';
import '../theme.dart';
import '../widgets/gate_page.dart';

/// 不能悄悄换成个人空间：用户会以为自己还在原来那个空间里说话。
class SpaceUnavailableScreen extends StatefulWidget {
  const SpaceUnavailableScreen({super.key, this.phone});

  /// 测试用：按手机还是电脑处理。
  final bool? phone;

  @override
  State<SpaceUnavailableScreen> createState() => _SpaceUnavailableScreenState();
}

class _SpaceUnavailableScreenState extends State<SpaceUnavailableScreen> with SpaceActions {
  @override
  void initState() {
    super.initState();
    if (!(widget.phone ?? isMobilePlatform)) return;
    // 手机上聊天页压在上面，不收掉就看不到这一页。电脑上可能正开着设置，留着
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) Navigator.of(context).popUntil((route) => route.isFirst);
    });
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context), s = L10n.s(context);
    final trouble = state.spaceTrouble;
    if (trouble == null) return const SizedBox.shrink();
    final space = state.spaces.find(state.currentSpaceId);
    final fixes = spaceFixes(state, state.currentSpaceId, trouble), reason = space?.reason ?? '';
    final backup = space == null || trouble != SpaceTrouble.problem ? '' : spaceBackupText(space, s);
    final onHost = !state.spaces.canManage && !trouble.settling &&
        trouble != SpaceTrouble.missing && trouble != SpaceTrouble.unsupported;
    final muted = TextStyle(fontSize: 13, color: PB.textSecondary, height: 1.6);

    return GatePage(
      icon: trouble.settling ? LucideIcons.hourglass : LucideIcons.triangleAlert,
      title: s.tf('spaces.gate.title', {'space': space == null ? s.t('spaces.this') : spaceTitle(space, s)}),
      children: [
        Text(spaceTroubleText(trouble, s), style: muted),
        if (onHost) Text(s.t('spaces.gate.onHost'), style: muted),
        if (reason.isNotEmpty) ...[
          const SizedBox(height: 10),
          SelectableText(reason, style: TextStyle(fontSize: 12, color: PB.textTertiary, height: 1.5)),
        ],
        if (backup.isNotEmpty) ...[const SizedBox(height: 10), Text(backup, style: muted)],
        const SizedBox(height: 16),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            for (final (index, fix) in fixes.indexed)
              (index == 0 ? FilledButton.icon : OutlinedButton.icon)(
                icon: Icon(fix.icon, size: 16),
                label: Text(s.t(fix.labelKey)),
                onPressed: busy ? null : () => run(fix.run),
              ),
            OutlinedButton.icon(
              icon: const Icon(LucideIcons.house, size: 16),
              label: Text(s.t('spaces.gate.home')),
              onPressed: busy ? null : () => run(() => state.switchSpace(personalSpaceId)),
            ),
            if (fixes.isEmpty && !trouble.settling)
              TextButton.icon(
                icon: const Icon(LucideIcons.refreshCw, size: 16),
                label: Text(s.t('spaces.gate.check')),
                onPressed: busy ? null : () => run(state.recheckSpace),
              ),
          ],
        ),
        if (failure.isNotEmpty) ...[
          const SizedBox(height: 12),
          SelectableText(failure, style: TextStyle(fontSize: 12, color: PB.danger, height: 1.5)),
        ],
      ],
    );
  }
}
