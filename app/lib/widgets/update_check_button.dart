/// 「检查更新」按钮：手动问一次有没有新版本，有就走和首页一样的更新流程。
library;

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import 'toast.dart';
import 'update_prompt.dart';

/// 为什么手动入口有必要：启动时那次检查是静默的（失败不报错、点了"以后再说"就不再问），
/// 用户想主动确认一下有没有新版本时，得有个地方点。
class UpdateCheckButton extends StatefulWidget {
  const UpdateCheckButton({super.key, required this.state});

  final AppState state;

  @override
  State<UpdateCheckButton> createState() => _UpdateCheckButtonState();
}

class _UpdateCheckButtonState extends State<UpdateCheckButton> {
  bool _checking = false;

  Future<void> _check() async {
    if (_checking) return;
    final s = L10n.s(context);
    setState(() => _checking = true);
    final info = await widget.state.checkUpdate(force: true);
    if (!mounted) return;
    setState(() => _checking = false);

    if (info == null) {
      toast(context, s.t('settings.update.failed'));
      return;
    }
    if (!info.ok) {
      // 原样显示服务端给的原因（例如 HTTP 403、超时 8 秒）。
      // 以前统一说「服务端没连上或网络不通」，可实际失败经常是
      // GitHub API 限流 —— 用户看到「网络不通」会去查网络，白折腾。
      toast(
        context,
        info.reason.isEmpty ? s.t('settings.update.failed') : info.reason,
      );
      return;
    }
    if (!info.update) {
      toast(context, s.tf('settings.update.latest', {'version': info.current}));
      return;
    }
    // 有新版本：走与首页启动弹窗**完全相同**的那一套流程
    // （安全校验、取消语义、文案只有一处；这里不再自己拼一份）。
    if (!mounted) return;
    await runUpdatePromptFlow(
      context,
      info,
      onSkip: (version) => widget.state.skipUpdateVersion(version),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return OutlinedButton.icon(
      onPressed: _checking ? null : _check,
      icon: _checking
          ? const SizedBox(
              width: 12,
              height: 12,
              child: CircularProgressIndicator(strokeWidth: 1.6),
            )
          : const Icon(LucideIcons.download, size: 15),
      label: Text(
        _checking
            ? s.t('settings.update.checking')
            : s.t('settings.update.check'),
      ),
    );
  }
}
