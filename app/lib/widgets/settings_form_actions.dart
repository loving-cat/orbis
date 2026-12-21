import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../desktop_shortcuts.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'settings_style.dart';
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

/// 同一行保持标签、说明和输入控件的逻辑顺序，切换排版时保留焦点和选区。
class SettingsFormRow extends StatelessWidget {
  const SettingsFormRow({
    super.key,
    required this.title,
    required this.control,
    this.subtitle,
    this.controlWidth = 384,
    this.compactControl = false,
  });
  final String title;
  final String? subtitle;
  final Widget control;
  final double controlWidth;
  final bool compactControl;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final scale = MediaQuery.textScalerOf(context).scale(13) / 13;
      // 最小桌面窗口减去侧栏和页边距仍有约 488px，保持桌面排版。
      final stacked = box.maxWidth < 456 * scale;
      final maxWidth = compactControl ? controlWidth * scale : controlWidth;
      final width = stacked
          ? compactControl
                ? maxWidth.clamp(0.0, box.maxWidth)
                : box.maxWidth
          : maxWidth.clamp(0.0, box.maxWidth * .55);
      final gap = stacked ? 9.0 : 24.0;
      final subtitleText = subtitle;
      return Padding(
        padding: EdgeInsets.symmetric(vertical: subtitleText == null ? 12 : 14),
        child: Flex(
          direction: stacked ? Axis.vertical : Axis.horizontal,
          mainAxisSize: MainAxisSize.min,
          spacing: gap,
          crossAxisAlignment: stacked
              ? CrossAxisAlignment.start
              : CrossAxisAlignment.center,
          children: [
            SizedBox(
              width: stacked ? box.maxWidth : box.maxWidth - width - gap,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: SettingsStyle.text(14, weight: FontWeight.w500),
                  ),
                  if (subtitleText != null && subtitleText.isNotEmpty) ...[
                    const SizedBox(height: 4),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 650),
                      child: Text(
                        subtitleText,
                        style: SettingsStyle.text(
                          12.5,
                          color: SettingsStyle.secondary,
                          height: 1.5,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
            SizedBox(
              width: width,
              child: Align(
                alignment: stacked
                    ? Alignment.centerLeft
                    : Alignment.centerRight,
                child: control,
              ),
            ),
          ],
        ),
      );
    },
  );
}

/// 快速决策接入方式与文件操作权限共用一套分段控件。
class SettingsChoiceRow extends StatelessWidget {
  const SettingsChoiceRow({
    super.key,
    required this.title,
    required this.subtitle,
    required this.options,
    required this.selected,
    required this.onChanged,
  });

  final String title;
  final String subtitle;
  final Map<String, String> options;
  final String selected;
  final ValueChanged<Set<String>>? onChanged;

  @override
  Widget build(BuildContext context) => SettingsFormRow(
    title: title,
    subtitle: subtitle,
    control: LayoutBuilder(
      builder: (context, box) {
        final scale = MediaQuery.textScalerOf(context).scale(13) / 13;
        final vertical =
            box.maxWidth < (options.length == 2 ? 235 : 265) * scale;
        final dense = !vertical && box.maxWidth < 310 * scale;
        return SegmentedButton<String>(
          direction: vertical ? Axis.vertical : Axis.horizontal,
          showSelectedIcon: !dense,
          selectedIcon: const Icon(LucideIcons.check, size: 14),
          style: SegmentedButton.styleFrom(
            selectedBackgroundColor: SettingsStyle.selected,
            selectedForegroundColor: dense
                ? PB.colors(context).accentBright
                : PB.textPrimary,
            foregroundColor: PB.textSecondary,
            side: BorderSide(color: PB.borderSecondary),
            shape: const RoundedRectangleBorder(
              borderRadius: SettingsStyle.radius,
            ),
            textStyle: SettingsStyle.text(13),
            minimumSize: const Size(0, 34),
            visualDensity: VisualDensity.standard,
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
          ),
          segments: [
            for (final entry in options.entries)
              ButtonSegment(value: entry.key, label: Text(entry.value)),
          ],
          selected: {selected},
          onSelectionChanged: onChanged,
        );
      },
    ),
  );
}

/// 固定地址、模型名等不可编辑的配置项仍支持选中复制。
class SettingsReadOnlyField extends StatelessWidget {
  const SettingsReadOnlyField({
    super.key,
    required this.label,
    required this.value,
  });
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => SettingsFormRow(
    title: label,
    control: SelectableText(
      value,
      style: PB.mono(SettingsStyle.text(13, color: PB.textSecondary)),
    ),
  );
}
