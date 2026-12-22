import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../open_file.dart';
import '../platform.dart';
import '../scope.dart';
import '../server/state_problem.dart';
import '../theme.dart';
import '../widgets/gate_page.dart';

/// 「数据文件用不了」的说明页。
///
/// 服务端这时停在恢复模式：不写任何文件，只说明原因（见 `server/src/state-recovery.js`）。
/// 文件一好它自己接着启动，[AppState] 每隔几秒的检查会把这一页换掉，用户不用再点什么。
class StateRecoveryScreen extends StatefulWidget {
  const StateRecoveryScreen({super.key, this.openDir = openFolder});

  /// 打开数据目录；测试里换成假的，免得真的弹出文件管理器。
  final Future<void> Function(String dir) openDir;

  @override
  State<StateRecoveryScreen> createState() => _StateRecoveryScreenState();
}

class _StateRecoveryScreenState extends State<StateRecoveryScreen> {
  bool _busy = false;
  bool _failed = false;

  /// 按钮下面的一句话：正在做什么，结果怎么样。
  String _note = '';

  void _show(String note, {bool busy = false, bool failed = false}) {
    if (!mounted) return;
    setState(() {
      _note = note;
      _busy = busy;
      _failed = failed;
    });
  }

  Future<void> _restore(AppState state, String dataDir) async {
    final strings = L10n.s(context);
    _show(strings.t('recover.restoring'), busy: true);
    final result = await state.serverLauncher.runCommand(['restore-state', '--data', dataDir]);
    if (!result.ok) {
      _show('${strings.t('recover.failed')}\n${result.error}', failed: true);
      return;
    }
    _show(strings.t('recover.restored'), busy: true);
    await state.recheckMigration();
    // 不是这个 App 拉起的服务端停不掉，但它几秒内自己会发现文件好了，这句话先留着
    _show(strings.t('recover.restored'));
  }

  Future<void> _retry(AppState state) async {
    final strings = L10n.s(context);
    _show(strings.t('recover.checking'), busy: true);
    final ok = await state.recheckMigration();
    _show(ok ? '' : strings.t('recover.still'));
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final strings = L10n.s(context);
    final problem = state.migrationStatus.problem;
    if (problem == null) return const SizedBox.shrink();
    final backupAt = problem.backupAt;
    final canFix = state.localMode && isHostPlatform && problem.dataDir.isNotEmpty;
    final muted = TextStyle(fontSize: 13, color: PB.textSecondary, height: 1.6);

    return GatePage(
      icon: LucideIcons.triangleAlert,
      title: strings.t('recover.title'),
      children: [
        Text(_reason(problem, strings), style: muted),
        if (canFix) ...[
          const SizedBox(height: 16),
          GateField(label: strings.t('recover.dataDir'), value: problem.dataDir),
          const SizedBox(height: 6),
          GateField(
            label: strings.t('recover.backup'),
            // 2026-12-22 14:05，不带秒
            value: backupAt == null ? strings.t('recover.noBackup') : '$backupAt'.substring(0, 16),
          ),
          const SizedBox(height: 16),
          Text(strings.t(backupAt == null ? 'recover.noBackupNote' : 'recover.backupNote'), style: muted),
        ],
        const SizedBox(height: 16),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            if (canFix && backupAt != null)
              // 文件只是被占用、或者是更新的版本写的，内容还是好的：用备份是最后的办法，不当主按钮
              (const {'damaged', 'missing'}.contains(problem.kind) ? FilledButton.icon : OutlinedButton.icon)(
                icon: const Icon(LucideIcons.history, size: 16),
                label: Text(strings.t('recover.restore')),
                onPressed: _busy ? null : () => _restore(state, problem.dataDir),
              ),
            if (canFix)
              OutlinedButton.icon(
                icon: const Icon(LucideIcons.folderOpen, size: 16),
                label: Text(strings.t('recover.openDir')),
                onPressed: () => widget.openDir(problem.dataDir),
              ),
            TextButton.icon(
              icon: const Icon(LucideIcons.refreshCw, size: 16),
              label: Text(strings.t('recover.retry')),
              onPressed: _busy ? null : () => _retry(state),
            ),
          ],
        ),
        if (_note.isNotEmpty) ...[
          const SizedBox(height: 12),
          SelectableText(
            _note,
            style: TextStyle(fontSize: 12, color: _failed ? PB.danger : PB.textTertiary, height: 1.5),
          ),
        ],
      ],
    );
  }
}

String _reason(StateProblem problem, AppStrings strings) => switch (problem.kind) {
  'damaged' => strings.t('recover.damaged'),
  'missing' => strings.t('recover.missing'),
  'newer' => strings.t('recover.newer'),
  'locked' => strings.t('recover.locked'),
  _ => problem.hint,
};
