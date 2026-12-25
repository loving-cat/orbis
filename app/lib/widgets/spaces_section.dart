/// 设置里的「空间」页：新建、改名、启停、恢复和「允许运行命令」。只在运行 Orbis 的电脑上有。
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../model_display.dart';
import '../scope.dart';
import '../space_actions.dart';
import '../space_labels.dart';
import '../spaces_models.dart';
import '../theme.dart';
import 'settings_devices.dart' show confirmSettingsAction;
import 'settings_panel.dart';
import 'settings_style.dart';
import 'space_form.dart';
import 'toast.dart';

class SpacesSection extends StatefulWidget {
  const SpacesSection({super.key});

  @override
  State<SpacesSection> createState() => _SpacesSectionState();
}

class _SpacesSectionState extends State<SpacesSection> with SpaceActions {
  @override
  void initState() {
    super.initState();
    // 停着的原因、备份时间不在推送里，打开这页时重新读一次
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(AppScope.read(context).spaces.refresh());
    });
  }

  Future<void> _create() async {
    final space = await showSpaceCreateDialog(context);
    if (space == null || !mounted) return;
    toast(context, L10n.s(context).tf('spaces.created', {'name': space.name}), kind: ToastKind.success);
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context), s = L10n.s(context);
    final spaces = state.spaces, problem = spaces.problem;
    final rows = spaces.items.where((space) => !space.isPersonal);
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SettingsHeading(
            icon: LucideIcons.layers,
            title: s.t('spaces.title'),
            subtitle: s.t('spaces.intro'),
            actions: [
              // 登记表坏着时建不了，先恢复
              if (problem == null)
                SettingsAction(icon: LucideIcons.plus, label: s.t('spaces.create'), primary: true, onPressed: _create),
            ],
          ),
          if (problem != null) ...[
            const Divider(height: 33),
            _Note(spaceTroubleText(SpaceTrouble.registry, s), color: PB.warn),
            _Note(problem.text),
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              children: [
                for (final fix in spaceFixes(state, state.currentSpaceId, SpaceTrouble.registry))
                  SettingsAction(
                    icon: fix.icon, label: s.t(fix.labelKey), primary: true, onPressed: busy ? null : () => run(fix.run),
                  ),
              ],
            ),
            _Note(failure, color: PB.danger),
          ],
          for (final space in rows) ...[
            const Divider(height: 33),
            _SpaceTile(key: ValueKey(space.id), space: space),
          ],
        ],
      ),
    );
  }
}

class _SpaceTile extends StatefulWidget {
  const _SpaceTile({super.key, required this.space});
  final SpaceInfo space;

  @override
  State<_SpaceTile> createState() => _SpaceTileState();
}

class _SpaceTileState extends State<_SpaceTile> with SpaceActions {
  Future<void> _stop(AppState state, AppStrings s) async {
    final space = widget.space;
    final ok = await confirmSettingsAction(
      context,
      title: s.tf('spaces.stop.title', {'name': space.name}),
      body: [s.t('spaces.stop.body'), if (space.id == state.currentSpaceId) s.t('spaces.stop.here')].join('\n\n'),
      action: s.t('spaces.stop'),
    );
    if (ok && mounted) await run(() => state.spaces.stop(space.id));
  }

  Future<void> _setCommands(AppState state, AppStrings s, bool on) async {
    final space = widget.space;
    // 没在运行就不用重启，下次启动按新的来
    final ok = !space.running ||
        await confirmSettingsAction(
          context,
          title: s.tf('spaces.commands.title', {'name': space.name}),
          body: s.t('spaces.commands.body'),
          action: s.t('spaces.commands.restart'),
        );
    if (ok && mounted) await run(() => state.spaces.setCommands(space.id, on));
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context), s = L10n.s(context), space = widget.space;
    final here = space.id == state.currentSpaceId, still = space.state;
    SettingsAction button(IconData icon, String key, Future<void> Function() action, {bool primary = false}) =>
        SettingsAction(icon: icon, label: s.t(key), primary: primary, onPressed: busy ? null : () => unawaited(action()));

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SettingsHeading(
          icon: LucideIcons.layers,
          title: space.name,
          subtitle: [spaceSummary(space, s), if (here) s.t('spaces.here')].join(' · '),
          secondary: true,
          actions: [
            for (final (index, fix) in spaceFixes(state, space.id, space.trouble).indexed)
              button(fix.icon, fix.labelKey, () => run(fix.run), primary: index == 0),
            if (space.running && !here)
              button(LucideIcons.arrowRight, 'spaces.enter', () => run(() => state.switchSpace(space.id))),
            button(LucideIcons.pencil, 'spaces.rename', () => showSpaceRenameDialog(context, space)),
            if (still != SpaceState.stopped && still != SpaceState.stopping)
              button(LucideIcons.power, 'spaces.stop', () => _stop(state, s)),
          ],
        ),
        _Note(space.reason),
        _Note(spaceBackupText(space, s)),
        _Note(failure, color: PB.danger),
        const SizedBox(height: 6),
        SettingsProperty(
          label: s.t('spaces.workspace'),
          vertical: 8,
          child: SelectableText(space.workspace, style: PB.mono(SettingsStyle.text(13))),
        ),
        SettingsProperty(
          label: s.t('spaces.model'),
          vertical: 8,
          child: Text(
            compactModelDisplay(space.defaultModel, state.modelGroups).combined, style: SettingsStyle.text(13.5),
          ),
        ),
        SettingsToggleRow(
          title: s.t('spaces.commands'),
          subtitle: s.t('spaces.commands.hint'),
          value: space.commands,
          onChanged: busy || still.settling ? null : (on) => unawaited(_setCommands(state, s, on)),
        ),
      ],
    );
  }
}

/// 一行说明，没有内容就不占地方。
class _Note extends StatelessWidget {
  const _Note(this.text, {this.color});
  final String text;
  final Color? color;

  @override
  Widget build(BuildContext context) => text.isEmpty ? const SizedBox.shrink() : Padding(
    padding: const EdgeInsets.only(top: 8),
    child: SelectableText(text, style: SettingsStyle.text(12.5, color: color ?? SettingsStyle.secondary, height: 1.6)),
  );
}
