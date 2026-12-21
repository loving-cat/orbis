import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../grant_view.dart';
import '../l10n/l10n.dart';
import '../theme.dart';

String grantActionLabel(AppStrings s, String action) =>
    grantActionLabels.containsKey(action)
    ? s.t('settings.audit.action.$action')
    : action;

String grantActions(GrantView g, AppStrings s) => g.actions.isEmpty
    ? '—'
    : g.actions
          .map((a) => grantActionLabel(s, a))
          .join(s.t('misc.listSeparator'));

String _reason(AppStrings s, GrantAuditEntry entry) {
  // 不认识的码原样显示，便于用户排查旧版本的授权判定。
  final key = auditDenyReasonKey(entry.code);
  return [
    if (entry.code.isNotEmpty) key.isEmpty ? entry.code : s.t(key),
    if (entry.detail.isNotEmpty) entry.detail,
  ].join(' · ');
}

String _risk(AppStrings s, String risk) => switch (risk) {
  'low' || 'medium' || 'high' || 'critical' => s.t('settings.audit.$risk'),
  '' => '—',
  _ => risk,
};

/// 判定记录表。宽屏按列展示，窄屏合并次要字段，两种布局共用滚动区域。
class GrantAuditTable extends StatelessWidget {
  const GrantAuditTable({
    super.key,
    required this.rows,
    required this.toolbar,
    required this.footer,
    required this.botName,
    required this.roomName,
  });
  final List<GrantAuditEntry> rows;
  final Widget toolbar;
  final Widget footer;
  final String Function(String) botName;
  final String Function(String) roomName;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return LayoutBuilder(
      builder: (context, box) {
        final scale =
            MediaQuery.textScalerOf(context).scale(PB.fsBase) / PB.fsBase;
        final compact = box.maxWidth < 460 * scale;
        final full = box.maxWidth >= 710 * scale;

        Widget result(GrantAuditEntry row) {
          final tint = row.allowed ? PB.success : PB.danger;
          return Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                row.allowed ? LucideIcons.check : LucideIcons.ban,
                size: 14,
                color: tint,
              ),
              const SizedBox(width: 6),
              Flexible(
                child: Text(
                  s.t(
                    row.allowed
                        ? 'settings.audit.allowed'
                        : 'settings.audit.denied',
                  ),
                  style: TextStyle(
                    fontSize: PB.fsSm,
                    fontWeight: FontWeight.w500,
                    color: row.allowed ? PB.textSecondary : PB.danger,
                  ),
                ),
              ),
            ],
          );
        }

        Widget text(
          String value, {
          Color? color,
          bool main = false,
          bool time = false,
        }) => Text(
          value.isEmpty ? '—' : value,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            color: color ?? (main ? PB.textPrimary : PB.textTertiary),
            fontWeight: main ? FontWeight.w500 : FontWeight.w400,
            fontSize: main ? PB.fsBase : PB.fsSm,
            height: 1.45,
            fontFeatures: time ? const [FontFeature.tabularFigures()] : null,
          ),
        );

        // 表头与每行共享列宽。中等宽度把目标移到操作下方，避免横向滚动。
        Widget columns(GrantAuditEntry? row) {
          final header = row == null;
          Widget label(String key) =>
              text(s.t('settings.audit.$key'), color: PB.textTertiary);
          final target = row?.targets.join(' · ') ?? '';
          final why = row != null && !row.allowed ? _reason(s, row) : '';
          final action = header
              ? label('operation')
              : text(grantActionLabel(s, row.action), main: true);
          final time = header
              ? label('time')
              : text(auditTimeLabel(row.at), time: true);
          final bot = header
              ? label('actor')
              : text(botName(row.botId), color: PB.textSecondary);
          final risk = header
              ? label('risk')
              : text(
                  compact
                      ? '${s.t('settings.audit.risk')} ${_risk(s, row.risk)}'
                      : _risk(s, row.risk),
                  color: switch (row.risk) {
                    'critical' || 'high' => PB.warn,
                    _ => PB.textTertiary,
                  },
                );
          final outcome = header ? label('result') : result(row);
          const arrow = Icon(LucideIcons.chevronRight, size: 14);
          Widget preview(String value) => text(value, color: PB.textSecondary);
          Widget denial() => text(why, color: PB.danger);

          if (compact) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              spacing: 5,
              children: [
                Row(
                  children: [
                    Expanded(child: action),
                    outcome,
                    const SizedBox(width: 8),
                    arrow,
                  ],
                ),
                if (target.isNotEmpty) preview(target),
                if (why.isNotEmpty) denial(),
                Wrap(spacing: 12, runSpacing: 4, children: [time, bot, risk]),
              ],
            );
          }
          final stacked = !full && !header;
          final operation = stacked
              ? Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 2,
                  children: [
                    action,
                    if (target.isNotEmpty) preview(target),
                    if (why.isNotEmpty) denial(),
                  ],
                )
              : action;
          final object = header
              ? label('target')
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 2,
                  children: [
                    if (target.isNotEmpty || why.isEmpty) preview(target),
                    if (why.isNotEmpty) denial(),
                  ],
                );
          return Row(
            spacing: full ? 14 : 8,
            children: [
              SizedBox(width: (full ? 106 : 91) * scale, child: time),
              Expanded(flex: 22, child: bot),
              if (full) ...[
                Expanded(flex: 21, child: operation),
                Expanded(flex: 52, child: object),
              ] else
                Expanded(flex: 48, child: operation),
              SizedBox(width: (full ? 86 : 78) * scale, child: outcome),
              SizedBox(width: 56 * scale, child: risk),
              SizedBox(width: 14, child: header ? null : arrow),
            ],
          );
        }

        final heading = Semantics(
          header: true,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
            decoration: BoxDecoration(
              color: Color.alphaBlend(
                PB.borderTertiary,
                Theme.of(context).scaffoldBackgroundColor,
              ),
              border: Border(bottom: BorderSide(color: PB.borderTertiary)),
            ),
            child: columns(null),
          ),
        );
        Widget buildRow(int i) {
          final row = rows[i];
          return Semantics(
            button: true,
            child: Material(
              color: Colors.transparent,
              child: InkWell(
                onTap: () => _showDetails(context, row),
                hoverColor: PB.borderTertiary,
                child: Container(
                  alignment: Alignment.centerLeft,
                  padding: EdgeInsets.symmetric(
                    horizontal: compact ? 0 : 10,
                    vertical: 11,
                  ),
                  constraints: const BoxConstraints(minHeight: 44),
                  decoration: BoxDecoration(
                    border: Border(
                      bottom: BorderSide(color: PB.borderTertiary),
                    ),
                  ),
                  child: IconTheme(
                    data: IconThemeData(color: PB.textQuaternary),
                    child: columns(row),
                  ),
                ),
              ),
            ),
          );
        }

        if (box.hasBoundedHeight) {
          return CustomScrollView(
            key: const PageStorageKey('audit-scroll'),
            primary: false,
            slivers: [
              SliverToBoxAdapter(child: toolbar),
              if (!compact && rows.isNotEmpty)
                PinnedHeaderSliver(child: heading),
              SliverList.builder(
                itemCount: rows.length,
                itemBuilder: (_, i) => buildRow(i),
              ),
              SliverToBoxAdapter(child: footer),
              const SliverToBoxAdapter(child: SizedBox(height: 36)),
            ],
          );
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            toolbar,
            if (!compact && rows.isNotEmpty) heading,
            for (var i = 0; i < rows.length; i++) buildRow(i),
            footer,
          ],
        );
      },
    );
  }

  void _showDetails(BuildContext context, GrantAuditEntry row) {
    final s = L10n.s(context);
    final when = row.at > 0
        ? DateTime.fromMillisecondsSinceEpoch(row.at)
              .toString()
              .split('.')
              .first
        : '';
    final items = [
      ('time', when),
      ('actor', botName(row.botId)),
      ('room', roomName(row.roomId)),
      ('operation', grantActionLabel(s, row.action)),
      ('target', row.targets.join('\n')),
      (
        'result',
        s.t(row.allowed ? 'settings.audit.allowed' : 'settings.audit.denied'),
      ),
      ('risk', _risk(s, row.risk)),
      if (!row.allowed) ('reason', _reason(s, row)),
    ];
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        insetPadding: const EdgeInsets.all(18),
        title: Text(
          s.t('settings.audit.details'),
          style: Theme.of(ctx).textTheme.titleLarge,
        ),
        scrollable: true,
        content: SizedBox(
          width: 460,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (final (label, value) in items)
                if (value.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 7),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        SizedBox(
                          width: 74,
                          child: Text(
                            s.t('settings.audit.$label'),
                            style: TextStyle(
                              fontSize: PB.fsSm,
                              color: PB.textTertiary,
                              height: 1.5,
                            ),
                          ),
                        ),
                        Expanded(
                          child: SelectableText(
                            value,
                            style: TextStyle(
                              fontSize: PB.fsBase,
                              color: PB.textPrimary,
                              height: 1.5,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: Text(s.t('common.close')),
          ),
        ],
      ),
    );
  }
}

class GrantListTable extends StatelessWidget {
  const GrantListTable({
    super.key,
    required this.grants,
    required this.names,
    required this.busy,
    required this.generation,
    required this.policyRevision,
    required this.revoke,
  });
  final List<GrantView> grants;
  final Map<String, String> names;
  final Set<String> busy;
  final String? generation;
  final String? policyRevision;
  final void Function(GrantView, String) revoke;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final now = DateTime.now().millisecondsSinceEpoch;
    return LayoutBuilder(
      builder: (context, box) {
        final wide =
            box.maxWidth >=
            620 * MediaQuery.textScalerOf(context).scale(13) / 13;
        final muted = TextStyle(
          fontSize: PB.fsSm,
          color: PB.textTertiary,
          height: 1.5,
        );
        Widget line(GrantView? g) {
          final botName = g == null
              ? s.t('settings.audit.actor')
              : names[g.botId] ?? g.botId;
          final warning = g == null
              ? null
              : g.staleForPolicy(policyRevision)
              ? 'settings.grants.stale'
              : g.staleForGeneration(generation)
              ? 'settings.grants.instanceStale'
              : g.expiredAt(now)
              ? 'settings.grants.expired'
              : null;
          final bot = Text(
            botName,
            style: g == null ? muted : Theme.of(context).textTheme.titleSmall,
          );
          final scope = g == null
              ? Text(s.t('settings.grants.access'), style: muted)
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 3,
                  children: [
                    Text(
                      grantActions(g, s),
                      style: TextStyle(
                        fontSize: PB.fsBase,
                        height: 1.5,
                        color: PB.textPrimary,
                      ),
                    ),
                    Text(
                      g.resourceRefs.isEmpty
                          ? s.t('settings.grants.allScope')
                          : g.resourceRefs.join(' · '),
                      style: muted,
                    ),
                    if (warning != null)
                      Text(s.t(warning), style: muted.copyWith(color: PB.warn)),
                  ],
                );
          final uses = Text(
            g == null
                ? s.t('settings.grants.limits')
                : g.maxUses == null
                ? s.t('settings.grants.unlimited')
                : s.tf('settings.grants.usage', {
                    'used': g.usedUses,
                    'max': g.maxUses,
                  }),
            style: muted,
          );
          final button = g == null
              ? const SizedBox.shrink()
              : TextButton(
                  onPressed: busy.contains(g.id)
                      ? null
                      : () => revoke(g, botName),
                  style: TextButton.styleFrom(
                    foregroundColor: PB.danger,
                    minimumSize: const Size(0, 32),
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                  ),
                  child: Text(s.t('settings.grants.revoke')),
                );
          return Container(
            padding: EdgeInsets.symmetric(
              horizontal: wide ? 10 : 0,
              vertical: g == null ? 8 : 14,
            ),
            decoration: BoxDecoration(
              color: g == null ? PB.borderTertiary : null,
              border: Border(bottom: BorderSide(color: PB.borderTertiary)),
            ),
            child: wide
                ? Row(
                    spacing: 16,
                    children: [
                      Expanded(flex: 2, child: bot),
                      Expanded(flex: 5, child: scope),
                      Expanded(flex: 2, child: uses),
                      SizedBox(width: 80, child: button),
                    ],
                  )
                : Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 5,
                    children: [
                      Row(
                        children: [
                          Expanded(child: bot),
                          button,
                        ],
                      ),
                      scope,
                      uses,
                    ],
                  ),
          );
        }

        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [if (wide) line(null), for (final row in grants) line(row)],
        );
      },
    );
  }
}
