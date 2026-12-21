import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import '../update_info.dart';
import 'update_prompt.dart';

/// 左侧栏顶部的常驻更新提示条。
///
/// 没有新版本时占 0 像素；查到新版本后即使启动弹窗点过「以后再说」，
/// 仍然保留一个不打扰但一眼可见的前台入口。
class UpdateBanner extends StatefulWidget {
  const UpdateBanner({super.key, this.fetch});

  /// 测试注入点：替换真实下载器。
  final Future<List<int>> Function(
    String url,
    void Function(double progress), {
    Future<void>? cancelSignal,
  })? fetch;

  @override
  State<UpdateBanner> createState() => _UpdateBannerState();
}

class _UpdateBannerState extends State<UpdateBanner> {
  bool _opening = false;

  Future<void> _open(UpdateInfo info) async {
    if (_opening) return;
    final state = AppScope.read(context);
    setState(() => _opening = true);
    try {
      await runUpdatePromptFlow(
        context,
        info,
        onSkip: (version) => state.skipUpdateVersion(version),
        fetch: widget.fetch,
      );
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final info = state.updateInfo;
    if (info == null || !hasAvailableUpdate(info)) return const SizedBox.shrink();
    final s = L10n.s(context);
    final colors = PB.colors(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 4, 4, 4),
      child: Material(
        color: colors.accent.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(PB.rXl),
        child: InkWell(
          key: const ValueKey('rooms-update-banner'),
          borderRadius: BorderRadius.circular(PB.rXl),
          onTap: () => _open(info),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(PB.rXl),
              border: Border.all(color: colors.accent.withValues(alpha: 0.35)),
            ),
            child: Row(
              children: [
                Icon(LucideIcons.download, size: 14, color: colors.accentBright),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    s.tf('update.bannerTitle', {'version': info.latest}),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: PB.fsSm,
                      fontWeight: FontWeight.w500,
                      color: PB.textPrimary,
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                  decoration: BoxDecoration(
                    color: colors.accent.withValues(alpha: 0.22),
                    borderRadius: BorderRadius.circular(PB.rFull),
                  ),
                  child: Text(
                    s.t('update.bannerAction'),
                    style: TextStyle(
                      fontSize: PB.fsXxs,
                      fontWeight: FontWeight.w600,
                      color: colors.accentBright,
                      height: 1.2,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
