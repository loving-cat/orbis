import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'site_setup.dart';
import 'toast.dart';

/// 系统接入面板（设置里的「系统接入」标签页）。
///
/// 用户可直接编辑登录路径和字段名。按本次输入验证通过后再保存，
/// 并可为已接入的网站建立团队。
///
/// 之所以必须先验证：不同系统的登录接口/字段名不一样，
/// 直接存进去会出现「保存成功但永远连不上」，用户完全不知道错在哪。
class SitesSection extends StatefulWidget {
  const SitesSection({super.key});

  @override
  State<SitesSection> createState() => _SitesSectionState();
}

class _SitesSectionState extends State<SitesSection> {
  final _checking = <String>{};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) AppScope.read(context).loadSites();
    });
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final state = AppScope.of(context);
    final list = state.sites;

    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.globe,
            color: PB.link,
            title: strings.t('settings.sites'),
            subtitle: list.isEmpty
                ? strings.t('sites.hint')
                : strings.tf('sites.connectedCount', {'n': list.length}),
            actions: [
              if (!state.sitesLoaded || list.isNotEmpty)
                SettingsAction(
                  icon: LucideIcons.plus,
                  label: strings.t('sites.add'),
                  onPressed: () => _addSite(context, state),
                  primary: true,
                ),
            ],
          ),
          const SizedBox(height: 12),
          if (!state.sitesLoaded)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 30),
              child: Center(
                child: SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              ),
            )
          else if (list.isEmpty)
            _EmptySites(onAdd: () => _addSite(context, state))
          else
            ...list.map(
              (site) => _SiteCard(
                key: ValueKey(site.id),
                site: site,
                onTest: _checking.contains(site.id)
                    ? null
                    : () => _testSite(context, state, site),
                onDelete: () => _deleteSite(context, state, site),
                onTeam: () => _makeTeam(context, state, site),
              ),
            ),
        ],
      ),
    );
  }

  /// 提示。★ 默认 info，**不要默认 error**：这个函数原来写死
  /// `ToastKind.error`，于是"连接成功""已添加""已删除"全都顶着红叉弹出来 ——
  /// 用户以为失败了，其实早就成了。成功了就必须画对勾。
  void _toast(
    BuildContext context,
    String text, {
    ToastKind kind = ToastKind.info,
  }) {
    toast(context, text, kind: kind);
  }

  Future<void> _deleteSite(
    BuildContext context,
    AppState state,
    SiteSystem site,
  ) async {
    final strings = L10n.s(context);
    final api = state.api;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: PB.bgElevated,
        scrollable: true,
        title: Text(
          strings.t('sites.removeTitle'),
          style: const TextStyle(fontSize: PB.fsLg),
        ),
        content: Text(
          strings.tf('sites.removeBody', {'name': site.name}),
          style: TextStyle(
            fontSize: PB.fsSm,
            color: PB.textSecondary,
            height: 1.6,
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(strings.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(backgroundColor: PB.danger),
            child: Text(strings.t('common.remove')),
          ),
        ],
      ),
    );
    if (ok != true || !context.mounted) return;
    if (!identical(api, state.api)) {
      _toast(context, strings.t('conn.serverSwitched'), kind: ToastKind.error);
      return;
    }
    final err = await state.removeSite(site.id);
    if (!context.mounted) return;
    _toast(
      context,
      err ?? strings.t('sites.removed'),
      kind: err == null ? ToastKind.success : ToastKind.error,
    );
  }

  Future<void> _testSite(
    BuildContext context,
    AppState state,
    SiteSystem site,
  ) async {
    if (_checking.contains(site.id)) return;
    final strings = L10n.s(context);
    final api = state.api;
    setState(() => _checking.add(site.id));
    try {
      final r = await state.testSite(site.id);
      if (!context.mounted || !identical(state.api, api)) return;
      _toast(
        context,
        r['ok'] == true
            ? strings.tf('sites.connectOk', {'name': site.name})
            : strings.t('sites.probeFailed'),
        kind: r['ok'] == true ? ToastKind.success : ToastKind.error,
      );
      await state.loadSites();
    } finally {
      if (mounted) setState(() => _checking.remove(site.id));
    }
  }

  /// 为一个系统建团队：创建部门并把该系统的查询能力交给它
  Future<void> _makeTeam(
    BuildContext context,
    AppState state,
    SiteSystem site,
  ) async {
    final strings = L10n.s(context);
    // bindSiteTeam 使用网站名加固定后缀，服务端按 40 个 UTF-16 单元截取。
    // 显示实际名称，避免让用户编辑一段不会提交的文字。
    final generated = '${site.name} 团队';
    final name = generated.length > 40 ? generated.substring(0, 40) : generated;
    final api = state.api;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: PB.bgElevated,
        scrollable: true,
        title: Text(
          strings.t('sites.createTeamTitle'),
          style: const TextStyle(fontSize: PB.fsLg),
        ),
        content: SizedBox(
          width: 420,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                strings.tf('sites.createTeamBody', {'name': site.name}),
                style: TextStyle(
                  fontSize: PB.fsXs,
                  color: PB.textTertiary,
                  height: 1.7,
                ),
              ),
              const SizedBox(height: 12),
              Text(
                strings.t('sites.teamNameLabel'),
                style: TextStyle(color: PB.textTertiary, fontSize: PB.fsSm),
              ),
              const SizedBox(height: 4),
              Text(name, style: Theme.of(ctx).textTheme.titleMedium),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(strings.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(strings.t('sites.create')),
          ),
        ],
      ),
    );
    if (ok != true || !context.mounted) return;
    if (!identical(api, state.api)) {
      _toast(context, strings.t('conn.serverSwitched'), kind: ToastKind.error);
      return;
    }

    // 交给主控去建（它会按站点定制人设与技能），比自己硬编码一套更符合「主控统一调度」
    final err = await state.bindSiteTeam(site.id, site.name);
    if (!context.mounted) return;
    if (err != null) {
      _toast(context, err, kind: ToastKind.error);
      return;
    }
    _toast(
      context,
      strings.tf('sites.teamCreated', {'name': site.name}),
      kind: ToastKind.success,
    );
  }

  /// 单独验证和验证后接入共用表单。
  Future<void> _addSite(BuildContext context, AppState state) async {
    final strings = L10n.s(context);
    final saved = await showSiteSetup(context, state);
    if (saved == true && context.mounted) {
      _toast(context, strings.t('sites.added'), kind: ToastKind.success);
    }
  }
}

class _EmptySites extends StatelessWidget {
  const _EmptySites({required this.onAdd});

  final VoidCallback onAdd;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    return SizedBox(
      width: double.infinity,
      child: Column(
        children: [
          const SizedBox(height: 10),
          Text(
            strings.t('sites.empty'),
            style: TextStyle(fontSize: PB.fsBase, color: PB.textSecondary),
          ),
          const SizedBox(height: 14),
          SettingsAction(
            icon: LucideIcons.plus,
            label: strings.t('sites.connectFirst'),
            onPressed: onAdd,
            primary: true,
          ),
        ],
      ),
    );
  }
}

class _SiteCard extends StatelessWidget {
  const _SiteCard({
    super.key,
    required this.site,
    required this.onTest,
    required this.onDelete,
    required this.onTeam,
  });

  final SiteSystem site;
  final VoidCallback? onTest;
  final VoidCallback onDelete;
  final VoidCallback onTeam;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final s = site;
    final details = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: 6,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(
              s.name,
              style: TextStyle(
                fontSize: PB.fsBase,
                fontWeight: FontWeight.w500,
                color: PB.textPrimary,
              ),
            ),
            if (s.teamRoomId.isNotEmpty)
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                decoration: BoxDecoration(
                  color: PB.bgActive,
                  borderRadius: BorderRadius.circular(4),
                ),
                child: Text(
                  strings.t('sites.teamBadge'),
                  style: TextStyle(fontSize: 10, color: PB.textTertiary),
                ),
              ),
          ],
        ),
        const SizedBox(height: 2),
        Text(
          '${s.baseUrl}  ·  ${s.account}',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
        ),
        if (s.lastError.isNotEmpty) ...[
          const SizedBox(height: 2),
          Text(
            strings.t('sites.probeFailed'),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: PB.fsXs, color: PB.danger),
          ),
        ],
      ],
    );
    // 桌面直接显示操作名，窄屏使用带提示的图标；两端都不依赖悬停。
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Material(
        color: PB.bgBubble,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(PB.rXl),
          side: BorderSide(color: PB.borderTertiary),
        ),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 10, 12),
          child: LayoutBuilder(
            builder: (context, constraints) {
              final scale =
                  MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
              final labelled = constraints.maxWidth >= 620 * scale;
              final compact = constraints.maxWidth < 450 * scale;
              final checkIcon = onTest == null
                  ? const SizedBox.square(
                      dimension: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(LucideIcons.plugZap, size: 16);
              const teamIcon = Icon(LucideIcons.users, size: 16);
              Widget action(Widget icon, String key, VoidCallback? onPressed) =>
                  labelled
                  ? TextButton.icon(
                      icon: icon,
                      label: Text(strings.t(key)),
                      onPressed: onPressed,
                    )
                  : IconButton(
                      icon: icon,
                      tooltip: strings.t(key),
                      onPressed: onPressed,
                    );
              final actions = Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  action(checkIcon, 'sites.test', onTest),
                  action(teamIcon, 'sites.createTeam', onTeam),
                  IconButton(
                    icon: const Icon(LucideIcons.trash2, size: 16),
                    tooltip: strings.t('common.remove'),
                    onPressed: onDelete,
                    color: PB.danger,
                  ),
                ],
              );
              return Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 6, right: 10),
                    child: Icon(
                      LucideIcons.circle,
                      size: 8,
                      color: s.connected ? PB.success : PB.textQuaternary,
                    ),
                  ),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        details,
                        if (compact)
                          Align(
                            alignment: Alignment.centerRight,
                            child: actions,
                          ),
                      ],
                    ),
                  ),
                  if (!compact) actions,
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}
