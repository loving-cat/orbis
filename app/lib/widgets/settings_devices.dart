import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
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
    final rows = AppScope.of(context).devices;
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.monitorSmartphone,
            title: s.t('settings.server.devices'),
          ),
          const SizedBox(height: 14),
          if (rows.isEmpty)
            Text(
              s.t('settings.server.noDevices'),
              style: TextStyle(color: PB.textTertiary, fontSize: PB.fsSm),
            ),
          for (final (i, row) in rows.indexed) ...[
            if (i != 0) Divider(color: PB.borderTertiary),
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
    return Row(
      children: [
        Icon(LucideIcons.smartphone, size: 18, color: PB.textTertiary),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(name, style: Theme.of(context).textTheme.titleSmall),
              if (valid)
                Text(
                  s.tf('settings.server.lastSeen', {
                    'time': formatTime(time.toInt()),
                  }),
                  style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
                ),
            ],
          ),
        ),
        const SizedBox(width: 8),
        TextButton(
          style: TextButton.styleFrom(foregroundColor: PB.danger),
          onPressed:
              id is String && id.trim().isNotEmpty && !_removing.contains(id)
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
    );
  }
}
