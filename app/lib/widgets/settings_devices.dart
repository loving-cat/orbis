import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'settings_style.dart';
import 'toast.dart';

/// 退出连接、移除设备、丢弃草稿都需要明确选择，返回或点遮罩保留现状。
Future<bool> confirmSettingsAction(
  BuildContext context, {
  required String title,
  required String body,
  required String action,
  String? cancel,
}) async {
  final ok = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: Text(body),
      scrollable: true,
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(ctx, false),
          child: Text(cancel ?? L10n.s(context).t('common.cancel')),
        ),
        FilledButton(
          style: FilledButton.styleFrom(backgroundColor: PB.danger),
          onPressed: () => Navigator.pop(ctx, true),
          child: Text(action),
        ),
      ],
    ),
  );
  return ok == true;
}

class SettingsDevices extends StatefulWidget {
  const SettingsDevices({super.key});
  @override
  State<SettingsDevices> createState() => _SettingsDevicesState();
}

class _SettingsDevicesState extends State<SettingsDevices> {
  final _removing = <String>{};

  Future<void> _remove(String id, String name) async {
    if (_removing.contains(id)) return;
    final app = AppScope.read(context);
    final client = app.api;
    final s = L10n.s(context);
    final ok = await confirmSettingsAction(
      context,
      title: s.tf('settings.deviceConfirm', {'name': name}),
      body: s.t('settings.deviceEffect'),
      action: s.t('common.remove'),
    );
    if (!mounted || !ok || !identical(client, app.api)) return;
    setState(() => _removing.add(id));
    // 撤销走设备 id，界面永远不接触设备凭据。
    final removed = await app.revokeDevice(id);
    if (!mounted) return;
    setState(() => _removing.remove(id));
    if (!removed)
      toast(context, s.t('settings.revokeFailed'), kind: ToastKind.error);
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final app = AppScope.of(context);
    final rows = app.devices;
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.monitorSmartphone,
            title: s.t('settings.devices'),
            subtitle: s.t('settings.devices.summary'),
          ),
          const SizedBox(height: 14),
          if (app.devicesLoadFailed)
            Text(s.t('settings.devices.failed'), style: TextStyle(color: PB.danger, fontSize: PB.fsSm))
          else if (rows.isEmpty)
            Text(
              s.t('settings.server.noDevices'),
              style: TextStyle(color: PB.textTertiary, fontSize: PB.fsSm),
            ),
          for (final row in rows) ...[
            Divider(height: 1, color: PB.borderTertiary),
            _device(row, s),
          ],
        ],
      ),
    );
  }

  Widget _device(Map<String, dynamic> row, AppStrings s) {
    final id = row['id'];
    final name =
        row['name'] is String && (row['name'] as String).trim().isNotEmpty
        ? row['name'] as String
        : s.t('common.unknown');
    final time = row['lastSeenAt'];
    final valid =
        time is num && time.isFinite && time > 0 && time < 8640000000000000;
    final title = Text(
      name,
      style: SettingsStyle.text(PB.fsLg, weight: FontWeight.w500),
    );
    final lastSeen = valid
        ? Text(
            s.tf('settings.server.lastSeen', {
              'time': formatTime(time.toInt()),
            }),
            style: SettingsStyle.text(PB.fsSm, color: SettingsStyle.secondary),
          )
        : null;
    return ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 60),
      child: LayoutBuilder(
        builder: (context, box) {
          final wide =
              box.maxWidth >=
              460 * MediaQuery.textScalerOf(context).scale(12) / 12;
          return Padding(
            padding: const EdgeInsets.symmetric(vertical: 8),
            child: Row(
              spacing: 12,
              children: [
                Icon(
                  LucideIcons.smartphone,
                  size: 17,
                  color: SettingsStyle.secondary,
                ),
                if (wide) ...[
                  Expanded(flex: 3, child: title),
                  Expanded(flex: 2, child: lastSeen ?? const SizedBox.shrink()),
                ] else
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      spacing: 3,
                      children: [title, ?lastSeen],
                    ),
                  ),
                TextButton(
                  style: TextButton.styleFrom(foregroundColor: PB.danger),
                  onPressed:
                      id is String &&
                          id.trim().isNotEmpty &&
                          !_removing.contains(id)
                      ? () => _remove(id, name)
                      : null,
                  child: _removing.contains(id)
                      ? const SizedBox.square(
                          dimension: 14,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : Text(s.t('common.remove')),
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}
