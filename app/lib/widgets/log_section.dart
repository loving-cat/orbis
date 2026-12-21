import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_log.dart';
import '../l10n/l10n.dart';
import '../theme.dart';
import 'diagnostics_sheet.dart';
import 'settings_panel.dart';
import 'settings_style.dart';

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
      child: SettingsProperty(
        label: strings.t('settings.server.toolsLabel'),
        description: strings.t('settings.server.logHint'),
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
        child: SelectableText(
          appLogDir,
          style: PB.mono(SettingsStyle.text(13)),
        ),
      ),
    );
  }
}
