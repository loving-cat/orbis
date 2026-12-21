import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../theme.dart';
import 'pairing_qr.dart';
import 'settings_style.dart';

/// 配对时效与刷新操作。旧服务端没有矩阵时，直接接在手动配对码旁边。
class PairingRefresh extends StatelessWidget {
  const PairingRefresh({
    super.key,
    this.qr,
    this.seconds,
    required this.onRefresh,
    required this.refreshing,
  });

  final PairingQr? qr;
  final int? seconds;
  final VoidCallback? onRefresh;
  final bool refreshing;
  double get width => qr?.width ?? 0;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final image = qr;
    final active = (seconds ?? 0) > 0;
    final style = SettingsStyle.text(PB.fsSm, color: SettingsStyle.secondary);
    final refresh = refreshing ? null : onRefresh;
    final icon = refreshing
        ? SizedBox.square(
            dimension: 15,
            child: CircularProgressIndicator(
              strokeWidth: 1.6,
              semanticsLabel: s.t('settings.connect.codeRefreshing'),
            ),
          )
        : const Icon(LucideIcons.refreshCw, size: 15);
    final action = TextButton.icon(
      style: TextButton.styleFrom(
        foregroundColor: PB.colors(context).accentBright,
      ),
      icon: icon,
      label: Text(
        s.t(
          refreshing
              ? 'settings.connect.codeRefreshing'
              : image == null
              ? 'settings.connect.newCode'
              : 'settings.connect.newQr',
        ),
        textAlign: TextAlign.center,
      ),
      onPressed: refresh,
    );
    final countdown = Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      alignment: WrapAlignment.center,
      children: [
        Text(
          s.tf('settings.connect.codeRefreshIn', {'n': seconds ?? 0}),
          style: style,
        ),
        if (onRefresh != null || refreshing)
          IconButton(
            tooltip: s.t('settings.connect.refreshPairing'),
            style: IconButton.styleFrom(
              minimumSize: const Size.square(36),
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              foregroundColor: PB.textSecondary,
            ),
            icon: icon,
            onPressed: refresh,
          ),
      ],
    );
    if (image == null) {
      if (active) return countdown;
      return Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(
            s.t(
              seconds == null
                  ? 'settings.connect.noCode'
                  : 'settings.connect.codeExpired',
            ),
            style: style,
          ),
          if (onRefresh != null || refreshing) action,
        ],
      );
    }
    return SizedBox(
      width: width,
      child: Column(
        children: [
          SizedBox.square(
            key: const ValueKey('pairing-qr-slot'),
            dimension: width,
            child: active
                ? image
                : Container(
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(color: PB.borderSecondary),
                      color: SettingsStyle.field,
                    ),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          LucideIcons.qrCode,
                          size: 32,
                          color: PB.textTertiary,
                        ),
                        const SizedBox(height: 8),
                        Flexible(child: action),
                      ],
                    ),
                  ),
          ),
          const SizedBox(height: 4),
          ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 36),
            child: active ? countdown : null,
          ),
        ],
      ),
    );
  }
}
