import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../grant_view.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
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
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      AppScope.of(context).loadGrants();
    });
  }

  Future<void> _revoke(GrantView g, String botName) async {
    final s = L10n.s(context);
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(s.t('settings.grants.revokeTitle')),
        content: Text(
          s.tf('settings.grants.revokeBody', {
            'bot': botName,
            'actions': g.actionSummary,
          }),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(s.t('common.cancel')),
          ),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(
              s.t('settings.grants.revoke'),
              style: TextStyle(color: PB.danger),
            ),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    final err = await AppScope.read(context).revokeGrant(g.id);
    if (!mounted) return;
    if (err != null) {
      toast(
        context,
        s.tf('settings.grants.revokeFailed', {'error': err}),
        kind: ToastKind.error,
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final list = state.grants;
    final current = state.grantPolicyRevision;
    final now = DateTime.now().millisecondsSinceEpoch;

    String botName(String id) {
      for (final b in state.bots) {
        if (b.id == id) return b.name;
      }
      return id;
    }

    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.keyRound,
            title: s.t('settings.grants.title'),
            subtitle: s.t('settings.grants.hint'),
            actions: [
              SettingsAction(
                icon: LucideIcons.refreshCw,
                label: s.t('common.refresh'),
                onPressed: state.loadGrants,
              ),
            ],
          ),
          const SizedBox(height: 12),
          if (!state.grantsLoaded)
            _placeholder(s.t('settings.grants.loading'))
          else if (list.isEmpty)
            _placeholder(s.t('settings.grants.empty'))
          else
            for (final g in list) ...[
              Container(
                width: double.infinity,
                margin: const EdgeInsets.only(bottom: 8),
                padding: const EdgeInsets.fromLTRB(14, 12, 10, 12),
                decoration: BoxDecoration(
                  color: PB.bgBubble,
                  borderRadius: BorderRadius.circular(PB.r2xl),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            botName(g.botId),
                            style: TextStyle(
                              fontSize: PB.fsSm,
                              fontWeight: FontWeight.w600,
                              color: PB.textPrimary,
                            ),
                          ),
                        ),
                        TextButton(
                          onPressed: () => _revoke(g, botName(g.botId)),
                          style: TextButton.styleFrom(
                            foregroundColor: PB.danger,
                            minimumSize: const Size(0, 30),
                            padding: const EdgeInsets.symmetric(horizontal: 10),
                          ),
                          child: Text(
                            s.t('settings.grants.revoke'),
                            style: const TextStyle(fontSize: PB.fsXs),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${g.actionSummary} · ${g.scopeSummary} · ${g.limitSummary}',
                      style: TextStyle(
                        fontSize: PB.fsXs,
                        height: 1.5,
                        color: PB.textSecondary,
                      ),
                    ),
                    if (g.staleForPolicy(current)) ...[
                      const SizedBox(height: 6),
                      _badge(
                        s.t('settings.grants.stale'),
                        color: PB.warn,
                      ),
                    ] else if (g.expiredAt(now)) ...[
                      const SizedBox(height: 6),
                      _badge(s.t('settings.grants.expired'), color: PB.warn),
                    ],
                  ],
                ),
              ),
            ],
        ],
      ),
    );
  }

  Widget _placeholder(String text) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 14),
    child: Center(
      child: Text(
        text,
        textAlign: TextAlign.center,
        style: TextStyle(fontSize: PB.fsXs, color: PB.textQuaternary),
      ),
    ),
  );

  Widget _badge(String text, {required Color color}) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
    decoration: BoxDecoration(
      color: color.withValues(alpha: 0.12),
      borderRadius: BorderRadius.circular(999),
    ),
    child: Text(
      text,
      style: TextStyle(fontSize: PB.fsXxs, color: color),
    ),
  );
}

/// 授权判定记录面板（与 GrantsSection 同页）。
///
/// 为什么和「授权列表」分开放：一个回答“现在谁能动什么”，
/// 一个回答“最近谁动过、被拦了没有”。混在一起时，用户想查
/// “这活为什么被拒”要在一长串授权里翻。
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

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      AppScope.read(context).loadGrantAudit();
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

    String botName(String id) {
      for (final b in state.bots) {
        if (b.id == id) return b.name;
      }
      return id;
    }

    String roomName(String id) {
      for (final r in state.rooms) {
        if (r.id == id) return r.name;
      }
      return id;
    }

    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.scrollText,
            color: PB.link,
            title: s.t('settings.audit.title'),
            subtitle: s.t('settings.audit.hint'),
            actions: [
              if (state.grantAuditLoading)
                SizedBox.square(
                  dimension: 14,
                  child: CircularProgressIndicator(
                    strokeWidth: 1.6,
                    color: PB.textQuaternary,
                  ),
                ),
              SettingsAction(
                icon: LucideIcons.refreshCw,
                label: s.t('common.refresh'),
                onPressed: state.grantAuditLoading
                    ? null
                    : () => state.loadGrantAudit(),
              ),
            ],
          ),
          const SizedBox(height: 16),
          // 结果 + 时间窗
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              _chip(s.t('settings.audit.all'), !filter.deniedOnly, () {
                _apply(filter.withDeniedOnly(false));
              }),
              _chip(s.t('settings.audit.deniedOnly'), filter.deniedOnly, () {
                _apply(filter.withDeniedOnly(true));
              }),
              _chip(s.t('settings.audit.window24h'), filter.windowMs == _day, () {
                _apply(filter.withWindow(filter.windowMs == _day ? null : _day));
              }),
              _chip(s.t('settings.audit.window7d'), filter.windowMs == _week, () {
                _apply(filter.withWindow(filter.windowMs == _week ? null : _week));
              }),
            ],
          ),
          // 范围筛选（Bot / 群 / 动作）：没有可选项时不画，免得一排“全部”占地方
          if (state.bots.length > 1 || state.rooms.isNotEmpty || actionChoices.isNotEmpty) ...[
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                if (state.bots.length > 1)
                  _menu<String>(
                    label: filter.botId == null
                        ? s.t('settings.audit.botAll')
                        : botName(filter.botId!),
                    active: filter.botId != null,
                    items: [
                      ('', s.t('settings.audit.botAll')),
                      for (final b in state.bots) (b.id, b.name),
                    ],
                    onPick: (id) => _apply(filter.withBot(id)),
                  ),
                if (state.rooms.isNotEmpty)
                  _menu<String>(
                    label: filter.roomId == null
                        ? s.t('settings.audit.roomAll')
                        : roomName(filter.roomId!),
                    active: filter.roomId != null,
                    items: [
                      ('', s.t('settings.audit.roomAll')),
                      for (final r in state.rooms) (r.id, r.name),
                    ],
                    onPick: (id) => _apply(filter.withRoom(id)),
                  ),
                if (actionChoices.isNotEmpty)
                  _menu<String>(
                    label: filter.action == null
                        ? s.t('settings.audit.actionAll')
                        : (grantActionLabels[filter.action] ?? filter.action!),
                    active: filter.action != null,
                    items: [
                      ('', s.t('settings.audit.actionAll')),
                      for (final a in actionChoices)
                        (a, grantActionLabels[a] ?? a),
                    ],
                    onPick: (a) => _apply(filter.withAction(a)),
                  ),
              ],
            ),
          ],
          if (summary != null && summary.total > 0) ...[
            const SizedBox(height: 10),
            Text(
              s.tf('settings.audit.summary', {
                'total': '${summary.total}',
                'allow': '${summary.allow}',
                'deny': '${summary.deny}',
              }),
              style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
            ),
          ],
          const SizedBox(height: 10),
          if (!state.grantAuditLoaded)
            _line(s.t('settings.audit.loading'))
          else if (rows.isEmpty)
            _line(
              filter.isFiltered
                  ? s.t('settings.audit.emptyFiltered')
                  : s.t('settings.audit.empty'),
            )
          else
            for (final e in rows) _row(s, e),
          if (state.grantAuditLoaded && rows.isNotEmpty) ...[
            const SizedBox(height: 6),
            if (state.grantAuditNextOffset != null)
              Center(
                child: TextButton(
                  onPressed: state.grantAuditLoading
                      ? null
                      : () => state.loadMoreGrantAudit(),
                  child: Text(
                    s.tf('settings.audit.loadMore', {
                      'shown': '${rows.length}',
                      'total': '${state.grantAuditTotal}',
                    }),
                    style: const TextStyle(fontSize: PB.fsXs),
                  ),
                ),
              )
            else
              Center(
                child: Text(
                  s.tf('settings.audit.loadedAll', {
                    'total': '${state.grantAuditTotal}',
                  }),
                  style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
                ),
              ),
          ],
        ],
      ),
    );
  }

  static const int _day = 24 * 60 * 60 * 1000;
  static const int _week = 7 * _day;

  Widget _row(AppStrings s, GrantAuditEntry e) {
    // 被拒的条目要说清「为什么」：光一个红色禁止图标等于让用户去猜。
    // 不认识的码原样显示，比「未知原因」更有用（还能拿去搜）。
    final reasonKey = auditDenyReasonKey(e.code);
    final reason = reasonKey.isEmpty ? e.code : s.t(reasonKey);
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 3),
            child: Icon(
              e.allowed ? LucideIcons.check : LucideIcons.ban,
              size: 13,
              color: e.allowed ? PB.success : PB.danger,
            ),
          ),
          const SizedBox(width: 7),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  e.summary,
                  style: TextStyle(
                    fontSize: PB.fsXs,
                    color: PB.textSecondary,
                  ),
                ),
                if (!e.allowed)
                  Text(
                    reason.isEmpty
                        ? e.detail
                        : (e.detail.isEmpty ? reason : '$reason · ${e.detail}'),
                    style: TextStyle(
                      fontSize: PB.fsXxs,
                      height: 1.4,
                      color: PB.textQuaternary,
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 6),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              if (e.at > 0)
                Text(
                  auditTimeLabel(e.at),
                  style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
                ),
              if (e.risk.isNotEmpty)
                Text(
                  e.risk,
                  style: TextStyle(
                    fontSize: PB.fsXxs,
                    color: e.risk == 'critical' || e.risk == 'high'
                        ? PB.warn
                        : PB.textQuaternary,
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _line(String text) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 12),
    child: Center(
      child: Text(
        text,
        style: TextStyle(fontSize: PB.fsXs, color: PB.textQuaternary),
      ),
    ),
  );

  Widget _chip(String label, bool selected, VoidCallback onTap) =>
      SettingsFilterChip(label: label, selected: selected, onTap: onTap);

  /// 下拉式筛选。用 PopupMenuButton 而不是 DropdownButton：
  /// 前者能复用上面的 chip 外观，也不会在窄窗口里被 Material 的默认内边距挤爆。
  ///
  /// ★ 「全部」用空串当哨兵，**不能用 null**：PopupMenuButton 拿到 null 会走
  ///   onCanceled 而不是 onSelected —— 表现是「点『全部 Bot』毫无反应」，
  ///   而且不报错，只有真的点一次才发现。`withBot('')` 之类的入口已经把空串
  ///   归一成 null 了。
  Widget _menu<T>({
    required String label,
    required bool active,
    required List<(T, String)> items,
    required void Function(T) onPick,
  }) => PopupMenuButton<T>(
    tooltip: '',
    padding: EdgeInsets.zero,
    onSelected: onPick,
    itemBuilder: (ctx) => [
      for (final (value, text) in items)
        PopupMenuItem<T>(value: value, child: Text(text, style: const TextStyle(fontSize: PB.fsXs))),
    ],
    child: SettingsFilterChip.menu(label: label, selected: active),
  );
}
