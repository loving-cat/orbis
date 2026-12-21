import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../desktop_shortcuts.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'toast.dart';

/// 表单和快捷键共用相同的保存入口。只有焦点在这个表单内时才响应快捷键。
class SettingsFormPanel extends StatelessWidget {
  const SettingsFormPanel({
    super.key,
    required this.icon,
    required this.title,
    this.subtitle,
    this.color,
    required this.dirty,
    required this.saving,
    required this.onReset,
    required this.onSave,
    required this.child,
  });

  final IconData icon;
  final String title;
  final String? subtitle;
  final Color? color;
  final bool dirty;
  final bool saving;
  final VoidCallback? onReset;
  final VoidCallback? onSave;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final save = dirty && !saving ? onSave : null;
    return CallbackShortcuts(
      bindings: {if (save != null) withModifier(LogicalKeyboardKey.keyS): save},
      child: SettingsPanel(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 34),
              child: SettingsHeading(
                icon: icon,
                title: title,
                subtitle: subtitle,
                color: color,
                actions: [
                  if (dirty) ...[
                    SettingsAction(
                      icon: LucideIcons.undo2,
                      label: s.t('settings.resetDraft'),
                      onPressed: saving ? null : onReset,
                    ),
                    SettingsAction(
                      icon: LucideIcons.check,
                      primary: true,
                      label: s.t(saving ? 'common.saving' : 'common.save'),
                      onPressed: save,
                    ),
                  ],
                ],
              ),
            ),
            child,
          ],
        ),
      ),
    );
  }
}

/// 切换电脑或重新连接后，旧草稿不能写入另一个服务端。
bool isCurrentSettingsServer(BuildContext context, Object? boundApi) {
  if (identical(AppScope.read(context).api, boundApi)) return true;
  toast(
    context,
    L10n.s(context).t('conn.serverSwitched'),
    kind: ToastKind.error,
  );
  return false;
}

void settingsSaveFeedback(
  BuildContext context,
  bool ok,
  String success, {
  String failure = 'settings.writeFailed',
}) {
  toast(
    context,
    L10n.s(context).t(ok ? success : failure),
    kind: ok ? ToastKind.success : ToastKind.error,
  );
}

Future<bool> confirmDiscardSettingsDraft(
  BuildContext context, {
  bool clearsKey = false,
}) async {
  final s = L10n.s(context);
  final discard = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(
        s.t(clearsKey ? 'conn.changeTypeTitle' : 'model.discardTitle'),
      ),
      content: clearsKey ? Text(s.t('conn.changeTypeBody')) : null,
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(ctx, false),
          child: Text(s.t('model.keepEditing')),
        ),
        FilledButton(
          onPressed: () => Navigator.pop(ctx, true),
          child: Text(s.t(clearsKey ? 'conn.change' : 'model.discard')),
        ),
      ],
    ),
  );
  return discard == true;
}

/// 固定地址、模型名等不可编辑的配置项。
class SettingsReadOnlyField extends StatelessWidget {
  const SettingsReadOnlyField({
    super.key,
    required this.label,
    required this.value,
  });
  final String label;
  final String value;
  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          label,
          style: TextStyle(fontSize: PB.fsSm, color: PB.textSecondary),
        ),
        const SizedBox(height: 4),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
          decoration: BoxDecoration(
            color: PB.bgApp,
            borderRadius: BorderRadius.circular(PB.rLg),
            border: Border.all(color: PB.borderTertiary),
          ),
          child: SelectableText(
            value,
            style: PB.mono(
              TextStyle(fontSize: PB.fsSm, color: PB.textSecondary),
            ),
          ),
        ),
      ],
    );
  }
}
