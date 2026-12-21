import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../connections_models.dart';
import '../l10n/l10n.dart';
import '../theme.dart';
import 'settings_style.dart';

/// 验证状态的文案 key；未知状态按「尚未验证」处理。
String _statusKey(String state) => switch (state) {
  'checking' => 'conn.status.checking',
  'ready' => 'conn.status.ready',
  'auth_required' => 'conn.status.authRequired',
  'error' => 'conn.status.error',
  'stale' => 'conn.status.stale',
  _ => 'conn.status.unverified',
};

/// 验证时间标签：无记录时给出提示，有记录时按「月/日 时:分」显示。
String _checkedAtLabel(AppStrings strings, int? value) {
  if (value == null || value <= 0) return strings.t('conn.neverChecked');
  final dt = DateTime.fromMillisecondsSinceEpoch(value);
  String two(int n) => n.toString().padLeft(2, '0');
  return strings.tf('conn.checkedAt', {
    'time': '${dt.month}/${dt.day} ${two(dt.hour)}:${two(dt.minute)}',
  });
}

/// 常用操作直接在列表里完成。整行仍可打开工具明细和 Bot 分配。
class ConnectionsCard extends StatelessWidget {
  const ConnectionsCard({
    super.key,
    required this.item,
    required this.busy,
    required this.onTap,
    required this.onVerify,
    required this.onEnabled,
    required this.onEdit,
  });

  final AppConnection item;
  final bool busy;
  final VoidCallback onTap;
  final VoidCallback onVerify;
  final ValueChanged<bool> onEnabled;
  final VoidCallback onEdit;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final server = item.server;
    final state = item.verification.displayState;
    final status = state == 'ready' && item.verification.toolCount == 0
        ? strings.t('conn.status.readyNoTools')
        : strings.t(_statusKey(state));
    final detail = SettingsStyle.text(PB.fsSm, color: SettingsStyle.secondary);
    final description = server.description.isNotEmpty
        ? server.description
        : strings.t(server.isHttp ? 'conn.remoteService' : 'conn.localService');
    final identity = Row(
      children: [
        Icon(
          server.isHttp ? LucideIcons.globe : LucideIcons.terminal,
          size: 17,
          color: PB.textTertiary,
        ),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Wrap(
                spacing: 8,
                runSpacing: 3,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Tooltip(
                    message: server.name,
                    child: Text(
                      server.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: PB.fsLg,
                        height: 1.4,
                        fontWeight: FontWeight.w600,
                        color: PB.textPrimary,
                      ),
                    ),
                  ),
                  // 「已下线的预设」保留用户原有的配置和凭据，不再背书。
                  if (server.isPreset) _RetiredPresetBadge(),
                ],
              ),
              const SizedBox(height: 3),
              Tooltip(
                message: description,
                child: Text(
                  description,
                  style: detail.copyWith(height: 1.4),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        ),
      ],
    );
    final toggle = Semantics(
      label: strings.t('conn.allowBots'),
      child: Tooltip(
        message: strings.t('conn.allowBots'),
        excludeFromSemantics: true,
        child: SettingsToggle(
          value: server.enabled,
          onChanged: busy ? null : onEnabled,
        ),
      ),
    );
    final tint = busy
        ? PB.textTertiary
        : switch (state) {
            'ready' => PB.success,
            'error' || 'auth_required' => PB.danger,
            'stale' => PB.warn,
            _ => PB.textTertiary,
          };
    final verification = Tooltip(
      message: _checkedAtLabel(strings, item.verification.checkedAt),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 6,
            height: 6,
            decoration: BoxDecoration(shape: BoxShape.circle, color: tint),
          ),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              busy ? strings.t('conn.processing') : status,
              style: detail.copyWith(color: tint, height: 1.4),
            ),
          ),
        ],
      ),
    );
    final assignments = Text(
      item.assignedBotIds.length == 1
          ? strings.t('conn.oneAssigned')
          : strings.tf('conn.assignedCount', {'n': item.assignedBotIds.length}),
      style: detail.copyWith(color: PB.textSecondary),
    );
    Widget actions({bool compact = false}) => Wrap(
      alignment: WrapAlignment.end,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        if (compact)
          IconButton(
            tooltip: strings.t('conn.verify'),
            icon: const Icon(LucideIcons.plugZap, size: 16),
            onPressed: busy ? null : onVerify,
          )
        else
          TextButton.icon(
            icon: const Icon(LucideIcons.plugZap, size: 15),
            onPressed: busy ? null : onVerify,
            label: Text(strings.t('conn.verify')),
          ),
        IconButton(
          tooltip: strings.t('conn.editConfig'),
          icon: const Icon(LucideIcons.pencil, size: 16),
          onPressed: busy ? null : onEdit,
        ),
        IconButton(
          tooltip: strings.t('conn.assignTitle'),
          icon: const Icon(LucideIcons.users, size: 16),
          onPressed: busy ? null : onTap,
        ),
      ],
    );
    return Material(
      type: MaterialType.transparency,
      child: InkWell(
        onTap: onTap,
        child: Container(
          constraints: const BoxConstraints(minHeight: 62),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            border: Border(top: BorderSide(color: PB.borderTertiary)),
          ),
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: LayoutBuilder(
            builder: (context, box) {
              final scale =
                  MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
              if (box.maxWidth >= 460 * scale) {
                final compact = box.maxWidth < 680 * scale;
                return Row(
                  spacing: compact ? 8 : 12,
                  children: [
                    Expanded(child: identity),
                    SizedBox(
                      width: (compact ? 108 : 140) * scale,
                      child: verification,
                    ),
                    SizedBox(
                      width: (compact ? 58 : 80) * scale,
                      child: assignments,
                    ),
                    toggle,
                    if (compact)
                      actions(compact: true)
                    else
                      SizedBox(width: 176 * scale, child: actions()),
                  ],
                );
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    spacing: 8,
                    children: [
                      Expanded(child: identity),
                      toggle,
                    ],
                  ),
                  const SizedBox(height: 6),
                  Wrap(
                    spacing: 12,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    alignment: WrapAlignment.spaceBetween,
                    children: [
                      Wrap(
                        spacing: 14,
                        runSpacing: 4,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [verification, assignments],
                      ),
                      actions(),
                    ],
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}

/// 「已下线的预设」小标记。
///
/// 早期版本内置过 r2mcp / pyghidra-mcp，现在因为许可证原因（LGPL/GPL）
/// 全部下线。已经登记进用户库的旧条目**不自动删**（用户可能填过自己的
/// env / 凭据），只是标一个"不再内置"的提示，由用户决定留还是删。
class _RetiredPresetBadge extends StatelessWidget {
  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: PB.textTertiary.withValues(alpha: 0.08),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(
        L10n.s(context).t('conn.presetRetired'),
        style: TextStyle(
          fontSize: PB.fsSm,
          color: PB.textTertiary,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }
}
