import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_log.dart';
import '../l10n/l10n.dart';
import '../theme.dart';
import 'diagnostics_sheet.dart';
import 'settings_panel.dart';

/// 设置里的「日志」：告诉用户日志在哪、一键打开目录。
///
/// 排障最怕"闪退了但没有任何记录"：服务端日志与界面日志都落在同一个目录，
/// 这里把路径露出来，用户能自己找到并贴给我们。
class LogSection extends StatelessWidget {
  const LogSection({super.key});

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SettingsHeading(
            icon: LucideIcons.fileText,
            title: strings.t('log.title'),
            color: PB.link,
            actions: [
              SettingsAction(
                onPressed: () => showDiagnosticsSheet(context),
                icon: LucideIcons.scrollText,
                label: strings.t('diag.open'),
              ),
              SettingsAction(
                onPressed: openLogFolder,
                icon: LucideIcons.folderOpen,
                label: strings.t('log.openFolder'),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Container(
            constraints: const BoxConstraints(minHeight: 40),
            alignment: Alignment.centerLeft,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            decoration: BoxDecoration(
              color: PB.bgInput,
              borderRadius: BorderRadius.circular(9),
            ),
            child: SelectableText(
              appLogDir,
              style: PB.mono(
                TextStyle(fontSize: PB.fsSm, color: PB.textSecondary),
              ),
            ),
          ),
          const SizedBox(height: 10),
          Text(
            strings.t('settings.server.logHint'),
            style: TextStyle(
              fontSize: PB.fsSm,
              color: PB.textTertiary,
              height: 1.5,
            ),
          ),
        ],
      ),
    );
  }
}
