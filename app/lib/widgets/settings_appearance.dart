import 'package:flutter/material.dart';

import '../l10n/l10n.dart';
import '../theme.dart';
import 'language_card.dart';
import 'settings_form_actions.dart';
import 'settings_panel.dart';
import 'settings_style.dart';

/// 用两张小型界面样例选择明暗模式，和主窗口的切换按钮共用偏好。
class SettingsAppearance extends StatelessWidget {
  const SettingsAppearance({super.key});
  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            s.t('settings.nav.preferences'),
            style: Theme.of(context).textTheme.headlineSmall,
          ),
          const SizedBox(height: 24),
          Text(
            s.t('settings.advanced.appearance'),
            style: Theme.of(context).textTheme.titleMedium,
          ),
          const SizedBox(height: 4),
          SettingsFormRow(
            title: s.t('settings.mode.appearance'),
            subtitle: s.t('settings.mode.device'),
            control: ValueListenableBuilder<PBColorMode>(
              valueListenable: pbColorMode,
              builder: (context, mode, _) => Wrap(
                spacing: 12,
                runSpacing: 12,
                children: [
                  for (final choice in [PBColorMode.light, PBColorMode.dark])
                    _ModeChoice(mode: choice, active: mode == choice),
                ],
              ),
            ),
          ),
          const Divider(),
          SettingsFormRow(
            title: s.t('settings.language'),
            subtitle: s.t('settings.languageSubtitle'),
            control: const LanguageCard(inline: true),
          ),
        ],
      ),
    );
  }
}

class _ModeChoice extends StatelessWidget {
  const _ModeChoice({required this.mode, required this.active});
  final PBColorMode mode;
  final bool active;
  @override
  Widget build(BuildContext context) {
    final light = mode == PBColorMode.light;
    final bg = light ? Colors.white : const Color(0xff111215);
    final rail = light ? const Color(0xffebedf2) : const Color(0xff272930);
    final ink = light ? const Color(0xff89909b) : const Color(0xff888c99);
    final accent = PB.colors(context).accentBright;
    return Semantics(
      button: true,
      selected: active,
      child: InkWell(
        key: ValueKey('settings.mode.${mode.name}'),
        borderRadius: SettingsStyle.radius,
        onTap: () => saveColorMode(mode),
        child: SizedBox(
          width: 112,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                height: 68,
                padding: const EdgeInsets.all(3),
                decoration: BoxDecoration(
                  border: Border.all(
                    color: active ? accent : PB.borderSecondary,
                    width: 1.5,
                  ),
                  borderRadius: BorderRadius.circular(10),
                ),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(5),
                  child: Row(
                    children: [
                      Container(
                        width: 29,
                        color: rail,
                        padding: const EdgeInsets.fromLTRB(5, 9, 5, 5),
                        child: Column(
                          children: [
                            for (int i = 0; i < 4; i++)
                              Container(
                                height: 3,
                                margin: const EdgeInsets.only(bottom: 6),
                                color: i == 1
                                    ? accent
                                    : ink.withValues(alpha: .42),
                              ),
                          ],
                        ),
                      ),
                      Expanded(
                        child: Container(
                          color: bg,
                          padding: const EdgeInsets.fromLTRB(8, 9, 8, 6),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Container(width: 22, height: 4, color: ink),
                              const SizedBox(height: 8),
                              for (int i = 0; i < 3; i++)
                                Padding(
                                  padding: const EdgeInsets.only(bottom: 5),
                                  child: Row(
                                    children: [
                                      Container(
                                        width: 29,
                                        height: 3,
                                        color: ink.withValues(alpha: .4),
                                      ),
                                      const Spacer(),
                                      Container(
                                        width: 9,
                                        height: 5,
                                        decoration: BoxDecoration(
                                          color: i == 0 ? accent : rail,
                                          borderRadius: BorderRadius.circular(
                                            5,
                                          ),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 5),
              Text(
                L10n.s(context).t('settings.mode.${mode.name}'),
                style: SettingsStyle.text(
                  13,
                  weight: active ? FontWeight.w600 : FontWeight.w400,
                  color: active ? PB.textPrimary : PB.textTertiary,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
