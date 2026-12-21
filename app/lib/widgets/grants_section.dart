import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../grant_view.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'grant_audit_table.dart';
import 'settings_panel.dart';
import 'settings_style.dart';
import 'toast.dart';

/// 授权面板（设置在「系统」标签页里）。
///
/// 规格 §11：「用户始终可以接管、取消、收回授权」。
///
/// 服务端从 P0-1 起就在逐条记授权（谁、什么动作、多大范围、多久有效），
/// 但界面里一个字都没有 —— 用户看不到“谁能动什么”，也就收不回：
/// 他连该收哪一条都不知道。
///
/// 这里刻意**只做只读 + 收回**，不做新建授权：
/// 新建授权是规格 §6.1 的授权根，必须来自用户在某次具体交互里的明确同意，
/// 不该是这个面板上“勾一勾”就长出来的东西。
class GrantsSection extends StatefulWidget {
  const GrantsSection({super.key});

  @override
  State<GrantsSection> createState() => _GrantsSectionState();
}

class _GrantsSectionState extends State<GrantsSection> {
  Object? _session;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.of(context);
    final session = state.grantSession;
    if (_session == session) return;
    _session = session;
    _busy.clear();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && session == AppScope.read(context).grantSession)
        state.loadGrants();
    });
  }

  final _busy = <String>{};

  Future<void> _revoke(GrantView g, String botName) async {
    if (_busy.contains(g.id)) return;
    final state = AppScope.read(context);
    final session = state.grantSession;
    if (_session != session || !state.grants.contains(g)) return;
    final s = L10n.s(context);
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        scrollable: true,
        title: Text(s.t('settings.grants.revokeTitle')),
        content: Text(
          s.tf('settings.grants.revokeBody', {
            'bot': botName,
            'actions': grantActions(g, s),
          }),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(s.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(backgroundColor: PB.danger),
            child: Text(s.t('settings.grants.revoke')),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    if (session != AppScope.read(context).grantSession) {
      toast(context, s.t('conn.serverSwitched'), kind: ToastKind.error);
      return;
    }
    setState(() => _busy.add(g.id));
    final err = await state.revokeGrant(g.id);
    if (!mounted || session != AppScope.read(context).grantSession) return;
    setState(() => _busy.remove(g.id));
    if (err != null)
      toast(
        context,
        s.tf('settings.grants.revokeFailed', {'error': err}),
        kind: ToastKind.error,
      );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final names = {for (final bot in state.bots) bot.id: bot.name};
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SettingsHeading(
            icon: LucideIcons.keyRound,
            title: s.t('settings.nav.grants'),
            subtitle: s.t('settings.grants.hint'),
            actions: [
              if (!SettingsStyle.inWorkspace(context))
                SettingsAction(
                  icon: LucideIcons.refreshCw,
                  label: s.t('common.refresh'),
                  onPressed: state.loadGrants,
                ),
            ],
          ),
          const SizedBox(height: 20),
          if (!state.grantsLoaded || state.grants.isEmpty)
            _message(
              s.t(
                state.grantsLoaded
                    ? 'settings.grants.empty'
                    : 'settings.grants.loading',
              ),
            )
          else
            GrantListTable(
              grants: state.grants,
              names: names,
              busy: _busy,
              generation: state.grantGeneration,
              policyRevision: state.grantPolicyRevision,
              revoke: _revoke,
            ),
        ],
      ),
    );
  }
}

Widget _message(String text) => Padding(
  padding: const EdgeInsets.symmetric(vertical: 22),
  child: Center(
    child: Text(
      text,
      textAlign: TextAlign.center,
      style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
    ),
  ),
);

/// 授权记录按结果、时间和对象独立筛选。
class GrantAuditSection extends StatefulWidget {
  const GrantAuditSection({super.key});

  @override
  State<GrantAuditSection> createState() => _GrantAuditSectionState();
}

class _GrantAuditSectionState extends State<GrantAuditSection> {
  /// 见过的动作集合。
  ///
  /// 为什么不直接从当前汇总拿：汇总用的是**当前过滤条件**，一旦按某个动作筛了，
  /// 汇总里就只剩这个动作，下拉框会退化成「只有一个选项」，换别的动作还得先
  /// 清空筛选。这里只增不减，切换筛选时选项不会消失。
  final Set<String> _knownActions = {};
  Object? _session;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.of(context);
    final session = state.grantSession;
    if (_session == session) return;
    _session = session;
    _knownActions.clear();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && session == AppScope.read(context).grantSession)
        state.loadGrantAudit();
    });
  }

  void _apply(GrantAuditFilter next) {
    if (!mounted) return;
    AppScope.read(context).loadGrantAudit(filter: next);
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final rows = state.grantAudit;
    final filter = state.grantAuditFilter;
    final summary = state.grantAuditSummary;

    // 未筛动作时把汇总里的动作名攒起来，供下拉框使用。
    if (filter.action == null && summary != null) {
      _knownActions.addAll(summary.byAction.keys);
    }
    final actionChoices = <String>{
      ..._knownActions,
      if (filter.action != null) filter.action!,
    }.toList()..sort();

    final botNames = {for (final b in state.bots) b.id: b.name};
    final roomNames = {for (final r in state.rooms) r.id: r.name};
    final days = filter.windowMs;
    final periods = [
      (0, s.t('settings.audit.windowAll')),
      (_day, s.t('settings.audit.window24h')),
      (_day * 7, s.t('settings.audit.window7d')),
    ];
    final selectors = Wrap(
      spacing: 8,
      runSpacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        _menu<int>(
          key: const ValueKey('audit-time'),
          icon: LucideIcons.calendar,
          label: periods
              .firstWhere((v) => v.$1 == days, orElse: () => periods.first)
              .$2,
          active: days != null,
          items: periods,
          onPick: (n) => _apply(filter.withWindow(n == 0 ? null : n)),
        ),
        if (botNames.length > 1 || filter.botId != null)
          _menu<String>(
            label:
                botNames[filter.botId] ??
                filter.botId ??
                s.t('settings.audit.botAll'),
            active: filter.botId != null,
            items: [
              ('', s.t('settings.audit.botAll')),
              for (final b in botNames.entries) (b.key, b.value),
            ],
            onPick: (id) => _apply(filter.withBot(id)),
          ),
        if (roomNames.isNotEmpty || filter.roomId != null)
          _menu<String>(
            label:
                roomNames[filter.roomId] ??
                filter.roomId ??
                s.t('settings.audit.roomAll'),
            active: filter.roomId != null,
            items: [
              ('', s.t('settings.audit.roomAll')),
              for (final r in roomNames.entries) (r.key, r.value),
            ],
            onPick: (id) => _apply(filter.withRoom(id)),
          ),
        if (actionChoices.isNotEmpty)
          _menu<String>(
            label: filter.action == null
                ? s.t('settings.audit.actionAll')
                : grantActionLabel(s, filter.action!),
            active: filter.action != null,
            items: [
              ('', s.t('settings.audit.actionAll')),
              for (final name in actionChoices)
                (name, grantActionLabel(s, name)),
            ],
            onPick: (action) => _apply(filter.withAction(action)),
          ),
        if (filter.isFiltered)
          IconButton(
            onPressed: () => _apply(const GrantAuditFilter()),
            tooltip: s.t('common.reset'),
            icon: const Icon(LucideIcons.rotateCcw, size: 15),
            constraints: const BoxConstraints(minWidth: 32, minHeight: 32),
          ),
      ],
    );
    final toolbar = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SettingsHeading(
          icon: LucideIcons.scrollText,
          color: PB.link,
          title: s.t('settings.audit.title'),
          subtitle: s.t('settings.audit.hint'),
          actions: [
            if (state.grantAuditLoading && !SettingsStyle.inWorkspace(context))
              const SizedBox.square(
                dimension: 14,
                child: CircularProgressIndicator(strokeWidth: 1.6),
              ),
            if (!SettingsStyle.inWorkspace(context))
              SettingsAction(
                icon: LucideIcons.refreshCw,
                label: s.t('common.refresh'),
                onPressed: state.grantAuditLoading
                    ? null
                    : () => state.loadGrantAudit(),
              ),
          ],
        ),
        const SizedBox(height: 20),
        Wrap(
          spacing: 18,
          runSpacing: 10,
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Wrap(
              spacing: 14,
              runSpacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                _results(s, filter),
                if (summary != null && summary.total > 0)
                  Text(
                    s.tf('settings.audit.summary', {
                      'total': summary.total,
                      'allow': summary.allow,
                      'deny': summary.deny,
                    }),
                    style: SettingsStyle.text(
                      12,
                      color: SettingsStyle.secondary,
                    ),
                  ),
              ],
            ),
            selectors,
          ],
        ),
        const SizedBox(height: 14),
      ],
    );

    final footer = !state.grantAuditLoaded
        ? _message(s.t('settings.audit.loading'))
        : rows.isEmpty
        ? _message(
            s.t(
              filter.isFiltered
                  ? 'settings.audit.emptyFiltered'
                  : 'settings.audit.empty',
            ),
          )
        : state.grantAuditNextOffset != null
        ? Center(
            child: TextButton(
              onPressed: state.grantAuditLoading
                  ? null
                  : state.loadMoreGrantAudit,
              child: Text(
                s.tf('settings.audit.loadMore', {
                  'shown': rows.length,
                  'total': state.grantAuditTotal,
                }),
              ),
            ),
          )
        : _message(
            s.tf('settings.audit.loadedAll', {'total': state.grantAuditTotal}),
          );
    return SettingsPanel(
      child: GrantAuditTable(
        rows: state.grantAuditLoaded ? rows : const [],
        toolbar: toolbar,
        footer: footer,
        botName: (id) => botNames[id] ?? id,
        roomName: (id) => roomNames[id] ?? id,
      ),
    );
  }

  static const _day = 24 * 60 * 60 * 1000;

  Widget _results(AppStrings s, GrantAuditFilter filter) {
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: isLightMode ? PB.bgInput : SettingsStyle.rail,
        borderRadius: SettingsStyle.radius,
      ),
      child: Wrap(
        children: [
          for (final denied in [false, true])
            Semantics(
              button: true,
              selected: filter.deniedOnly == denied,
              child: Material(
                color: filter.deniedOnly == denied
                    ? (isLightMode ? PB.bgElevated : SettingsStyle.selected)
                    : Colors.transparent,
                borderRadius: BorderRadius.circular(6),
                child: InkWell(
                  borderRadius: BorderRadius.circular(6),
                  onTap: () => _apply(filter.withDeniedOnly(denied)),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      vertical: 6,
                      horizontal: 12,
                    ),
                    child: Text(
                      s.t(
                        denied
                            ? 'settings.audit.deniedOnly'
                            : 'settings.audit.all',
                      ),
                      style: TextStyle(
                        fontSize: PB.fsSm,
                        height: 1.35,
                        fontWeight: FontWeight.w500,
                        color: denied == filter.deniedOnly
                            ? PB.textPrimary
                            : PB.textTertiary,
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  /// 下拉式筛选。
  /// ★ 「全部」用空串当哨兵，**不能用 null**：PopupMenuButton 拿到 null 会走
  ///   onCanceled 而不是 onSelected —— 表现是「点『全部 Bot』毫无反应」，
  ///   而且不报错，只有真的点一次才发现。`withBot('')` 之类的入口已经把空串
  ///   归一成 null 了。
  Widget _menu<T>({
    Key? key,
    IconData? icon,
    required String label,
    required bool active,
    required List<(T, String)> items,
    required ValueChanged<T> onPick,
  }) {
    final tint = active ? PB.colors(context).accentBright : PB.textSecondary;
    final session = _session;
    return PopupMenuButton<T>(
      key: key,
      tooltip: label,
      padding: EdgeInsets.zero,
      position: PopupMenuPosition.under,
      onSelected: (value) {
        if (mounted && session == AppScope.read(context).grantSession)
          onPick(value);
      },
      itemBuilder: (ctx) => [
        for (final (value, text) in items)
          PopupMenuItem(
            value: value,
            child: Text(text, style: const TextStyle(fontSize: PB.fsSm)),
          ),
      ],
      child: Container(
        constraints: const BoxConstraints(maxWidth: 200, minHeight: 34),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          border: Border.all(color: PB.borderSecondary),
          borderRadius: SettingsStyle.radius,
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          spacing: 7,
          children: [
            if (icon != null) Icon(icon, size: 14, color: tint),
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: tint, fontSize: PB.fsSm),
              ),
            ),
            Icon(LucideIcons.chevronDown, size: 13, color: tint),
          ],
        ),
      ),
    );
  }
}
