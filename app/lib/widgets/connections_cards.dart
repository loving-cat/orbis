import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../connections_models.dart';
import '../l10n/l10n.dart';
import '../theme.dart';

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
    final detail = TextStyle(fontSize: PB.fsSm, color: PB.textTertiary);
    final name = Row(
      children: [
        _ServiceIcon(remote: server.isHttp),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Wrap(
                spacing: 6,
                runSpacing: 4,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Text(
                    server.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontWeight: FontWeight.w600,
                      fontSize: PB.fsLg,
                    ),
                  ),
                  // 「已下线的预设」保留用户原有的配置和凭据，不再背书。
                  if (server.isPreset) _RetiredPresetBadge(),
                ],
              ),
              const SizedBox(height: 3),
              Text(
                server.description.isEmpty
                    ? strings.t(
                        server.isHttp
                            ? 'conn.remoteService'
                            : 'conn.localService',
                      )
                    : server.description,
                style: detail,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
              ),
            ],
          ),
        ),
        const SizedBox(width: 8),
        Semantics(
          label: strings.t('conn.allowBots'),
          child: Tooltip(
            message: strings.t('conn.allowBots'),
            child: Switch(
              value: server.enabled,
              onChanged: busy ? null : onEnabled,
            ),
          ),
        ),
      ],
    );
    final metadata = Wrap(
      spacing: 14,
      runSpacing: 5,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Tooltip(
          message: _checkedAtLabel(strings, item.verification.checkedAt),
          child: Text(
            busy ? strings.t('conn.processing') : status,
            style: detail.copyWith(
              color: busy
                  ? PB.textTertiary
                  : switch (state) {
                      'ready' => PB.success,
                      'error' || 'auth_required' => PB.danger,
                      'stale' => PB.warn,
                      _ => PB.textTertiary,
                    },
            ),
          ),
        ),
        Text(
          strings.tf('conn.botCount', {
            'state': strings.t(
              server.enabled ? 'conn.enabled' : 'conn.disabled',
            ),
            'n': item.assignedBotIds.length,
          }),
          style: detail,
        ),
      ],
    );
    final actions = Wrap(
      spacing: 4,
      runSpacing: 4,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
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
    return _CardFrame(
      onTap: onTap,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          name,
          const SizedBox(height: 6),
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 8,
            runSpacing: 6,
            children: [metadata, actions],
          ),
        ],
      ),
    );
  }
}

class _CardFrame extends StatelessWidget {
  const _CardFrame({required this.child, required this.onTap});
  final Widget child;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => Material(
    color: PB.bgBubble,
    shape: RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(PB.rXl),
      side: BorderSide(color: PB.borderTertiary),
    ),
    clipBehavior: Clip.antiAlias,
    child: InkWell(
      onTap: onTap,
      child: Padding(padding: const EdgeInsets.all(16), child: child),
    ),
  );
}

class _ServiceIcon extends StatelessWidget {
  const _ServiceIcon({required this.remote});
  final bool remote;

  @override
  Widget build(BuildContext context) => Container(
    width: 38,
    height: 38,
    decoration: BoxDecoration(
      color: (remote ? PB.colors(context).accent : PB.palette[5]).withValues(
        alpha: .14,
      ),
      borderRadius: BorderRadius.circular(11),
    ),
    child: Icon(
      remote ? LucideIcons.globe : LucideIcons.terminal,
      size: 19,
      color: remote ? PB.colors(context).accentBright : PB.palette[5],
    ),
  );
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
        color: PB.textTertiary.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(
        L10n.s(context).t('conn.presetRetired'),
        style: TextStyle(
          fontSize: PB.fsXxs,
          color: PB.textTertiary,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }
}
