import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'toast.dart';

/// 「本机已装」区块：把用户在终端 pi 里已经装好的东西一键导进来。
///
/// 用户明确打开导入面板后再扫描。只读原有配置，导入后两份独立。
class LocalCapabilitiesSection extends StatelessWidget {
  const LocalCapabilitiesSection({
    super.key,
    required this.kind,
    required this.title,
  });

  /// 'skill' 或 'mcp'
  final String kind;
  final String title;

  Future<void> _open(BuildContext context) async {
    final state = AppScope.read(context);
    final message = await showDialog<String>(
      context: context,
      builder: (_) => _LocalImport(state: state, kind: kind, title: title),
    );
    if (message != null && context.mounted)
      toast(context, message, kind: ToastKind.success);
  }

  @override
  Widget build(BuildContext context) => SettingsAction(
    icon: LucideIcons.hardDriveDownload,
    label: L10n.s(context).t('conn.importTitle'),
    onPressed: () => _open(context),
  );
}

typedef _Entry = ({String name, String summary, bool imported, bool truncated});

class _LocalImport extends StatefulWidget {
  const _LocalImport({
    required this.state,
    required this.kind,
    required this.title,
  });

  final AppState state;
  final String kind;
  final String title;
  @override
  State<_LocalImport> createState() => _LocalImportState();
}

class _LocalImportState extends State<_LocalImport> {
  final _search = TextEditingController();
  final _selected = <String>{};
  final _completed = <String>{};
  late final Object? _api;
  bool _loading = true;
  bool _busy = false;
  LocalCapabilities? _snapshot;
  String? _feedback;
  String _query = '';
  bool get _skill => widget.kind == 'skill';
  bool get _switched => !identical(widget.state.api, _api);

  @override
  void initState() {
    super.initState();
    _api = widget.state.api;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _scan();
    });
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _scan() async {
    final state = widget.state;
    final previous = state.localCapabilities;
    if (!_loading)
      setState(() {
        _loading = true;
        _feedback = null;
      });
    await state.loadLocalCapabilities();
    if (!mounted) return;
    setState(() {
      _loading = false;
      // 在线扫描失败时 AppState 会保留上一次的对象，不能据此导入过期的名单。
      final stale =
          _api != null && identical(previous, state.localCapabilities);
      _snapshot = stale || _switched ? null : state.localCapabilities;
      _completed.clear();
      if (_snapshot case final caps?) {
        final entries = _entries(caps, L10n.s(context));
        _selected.retainAll(
          entries.where((e) => !e.imported).map((e) => e.name),
        );
      } else if (_switched) {
        _selected.clear();
      }
    });
  }

  Future<void> _import() async {
    if (_busy || _selected.isEmpty) return;
    final strings = L10n.s(context);
    if (_switched) {
      setState(() => _feedback = strings.t('conn.serverSwitched'));
      return;
    }
    setState(() {
      _busy = true;
      _feedback = null;
    });
    final result = await widget.state.importLocalCapabilities(
      kind: widget.kind,
      names: _selected.toList(),
    );
    if (!mounted) return;
    final label = result.imported.isEmpty
        ? ''
        : strings.tf('skills.localImported', {
            'n': result.imported.length,
            'names': result.imported
                .take(4)
                .join(strings.t('conn.listSeparator')),
          });
    if (result.skipped.isEmpty && label.isNotEmpty) {
      Navigator.pop(
        context,
        result.imported.length <= 4
            ? label
            : strings.tf('skills.importedCount', {'n': result.imported.length}),
      );
      return;
    }
    setState(() {
      _busy = false;
      _completed.addAll(result.imported);
      _selected.removeAll(result.imported);
      _feedback = [
        if (label.isNotEmpty) label,
        if (result.skipped.isNotEmpty)
          strings.tf('skills.localSkipped', {
            'names': result.skipped.join(strings.t('conn.listSeparator')),
          })
        else
          strings.t('skills.nothingToImport'),
      ].join('\n');
    });
  }

  List<_Entry> _entries(LocalCapabilities caps, AppStrings s) {
    final rows = <String, _Entry>{};
    // 接口按名称导入，同一名称只对应一个多选框。
    if (_skill) {
      for (final entry in caps.skills) {
        rows[entry.title] = (
          name: entry.title,
          summary: entry.summary,
          imported: entry.imported || _completed.contains(entry.title),
          truncated: entry.truncated,
        );
      }
    } else {
      for (final entry in caps.mcpServers) {
        rows[entry.name] = (
          name: entry.name,
          summary: [
            entry.isHttp ? 'HTTP' : s.t('skills.localLocal'),
            entry.target,
          ].where((x) => x.isNotEmpty).join(' · '),
          imported: entry.imported || _completed.contains(entry.name),
          truncated: false,
        );
      }
    }
    return rows.values.where((e) => e.name.trim().isNotEmpty).toList();
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final caps = _snapshot;
    final entries = caps == null ? <_Entry>[] : _entries(caps, s);
    final pending = entries.where((e) => !e.imported).length;
    final filtered = entries
        .where(
          (e) =>
              e.name.toLowerCase().contains(_query) ||
              e.summary.toLowerCase().contains(_query),
        )
        .toList();
    final visible = filtered
        .where((e) => !e.imported)
        .map((e) => e.name)
        .toSet();
    final compact = MediaQuery.sizeOf(context).width < 530;
    final padding = compact ? 14.0 : 22.0;
    return PopScope<String>(
      canPop: !_busy,
      child: Dialog(
        insetPadding: EdgeInsets.all(compact ? 8 : 24),
        backgroundColor: SettingsPanel.surface,
        child: SizedBox(
          width: 590,
          height: 610,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Padding(
                padding: EdgeInsets.fromLTRB(padding, 10, 8, 8),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        '${s.t('skills.localInstalled')} · ${widget.title}',
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: Theme.of(context).textTheme.titleMedium,
                      ),
                    ),
                    IconButton(
                      tooltip: s.t('conn.rescan'),
                      onPressed: _busy || _loading || _switched ? null : _scan,
                      icon: const Icon(LucideIcons.refreshCw, size: 16),
                    ),
                    IconButton(
                      tooltip: s.t('common.close'),
                      onPressed: _busy ? null : () => Navigator.pop(context),
                      icon: const Icon(LucideIcons.x, size: 18),
                    ),
                  ],
                ),
              ),
              if (_loading) ...[
                const LinearProgressIndicator(minHeight: 2),
                const Spacer(),
              ] else if (caps == null || _switched)
                Expanded(
                  child: Center(
                    child: Padding(
                      padding: EdgeInsets.all(padding),
                      child: Text(
                        s.t(
                          _switched
                              ? 'conn.serverSwitched'
                              : 'skills.scanFailed',
                        ),
                        textAlign: TextAlign.center,
                      ),
                    ),
                  ),
                )
              else ...[
                Expanded(
                  child: CustomScrollView(
                    slivers: [
                      SliverToBoxAdapter(
                        child: Padding(
                          padding: EdgeInsets.symmetric(horizontal: padding),
                          child: _searchBar(
                            caps,
                            entries.length,
                            pending,
                            visible,
                            s,
                          ),
                        ),
                      ),
                      if (filtered.isEmpty)
                        SliverFillRemaining(
                          hasScrollBody: false,
                          child: Center(
                            child: Text(
                              s.t(
                                entries.isEmpty
                                    ? 'skills.nothingToImport'
                                    : 'skills.noLocalMatch',
                              ),
                            ),
                          ),
                        )
                      else
                        SliverList.builder(
                          itemCount: filtered.length,
                          itemBuilder: (_, i) => _item(filtered[i], s, padding),
                        ),
                    ],
                  ),
                ),
                if (pending > 0 || _feedback != null) ...[
                  Divider(height: 1, color: PB.borderTertiary),
                  Padding(
                    padding: EdgeInsets.all(padding),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (_feedback != null)
                          Text(
                            _feedback!,
                            maxLines: 3,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: PB.fsSm, color: PB.warn),
                          ),
                        if (pending > 0)
                          Align(
                            alignment: Alignment.centerRight,
                            child: SettingsAction(
                              icon: LucideIcons.download,
                              primary: true,
                              label: _busy
                                  ? s.t('skills.localImporting')
                                  : _selected.length == pending
                                  ? s.t('skills.localImportAll')
                                  : s.tf('skills.importSelected', {
                                      'n': _selected.length,
                                    }),
                              onPressed: _busy || _selected.isEmpty
                                  ? null
                                  : _import,
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _searchBar(
    LocalCapabilities caps,
    int count,
    int pending,
    Set<String> visible,
    AppStrings s,
  ) {
    final root = _skill ? caps.skillsRoot : caps.mcpFile;
    final all = visible.isNotEmpty && _selected.containsAll(visible);
    // ★ 头部只插入计数，避免把整个名单传给布局造成长名称溢出。
    final summary = pending == 0
        ? s.tf('skills.localAllImported', {'n': count})
        : s.tf('skills.localSummary', {'total': count, 'pending': pending});
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (root.isNotEmpty) ...[
          Text(
            s.tf(_skill ? 'skills.localScanSkill' : 'skills.localScanMcp', {
              'root': root,
            }),
            style: TextStyle(
              fontSize: PB.fsSm,
              color: PB.textTertiary,
              height: 1.5,
            ),
          ),
          const SizedBox(height: 14),
        ],
        if (count > 0) ...[
          TextField(
            controller: _search,
            onChanged: (value) =>
                setState(() => _query = value.trim().toLowerCase()),
            decoration: InputDecoration(
              prefixIcon: const Icon(LucideIcons.search, size: 16),
              hintText: s.t('common.search'),
              suffixIcon: _query.isEmpty
                  ? null
                  : IconButton(
                      tooltip: s.t('conn.clearSearch'),
                      onPressed: () {
                        _search.clear();
                        setState(() => _query = '');
                      },
                      icon: const Icon(LucideIcons.x, size: 16),
                    ),
            ),
          ),
          const SizedBox(height: 6),
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            spacing: 12,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              if (pending > 0)
                Semantics(
                  checked: all,
                  child: TextButton.icon(
                    onPressed: _busy || visible.isEmpty
                        ? null
                        : () => setState(() {
                            if (all) {
                              _selected.removeAll(visible);
                            } else {
                              _selected.addAll(visible);
                            }
                          }),
                    icon: Icon(
                      all ? LucideIcons.squareCheck : LucideIcons.square,
                      size: 16,
                    ),
                    label: Text(
                      s.t(
                        _query.isEmpty
                            ? 'skills.selectAll'
                            : 'skills.selectMatches',
                      ),
                    ),
                  ),
                ),
              Text(
                summary,
                style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
              ),
            ],
          ),
          Divider(height: 12, color: PB.borderTertiary),
        ],
      ],
    );
  }

  Widget _item(_Entry e, AppStrings s, double padding) {
    final selected = _selected.contains(e.name);
    return CheckboxListTile(
      key: ValueKey(e.name),
      value: selected || e.imported,
      selected: selected,
      selectedTileColor: PB.colors(context).accentSoft,
      controlAffinity: ListTileControlAffinity.leading,
      contentPadding: EdgeInsets.symmetric(horizontal: padding),
      title: Text(
        e.name,
        style: TextStyle(
          fontSize: PB.fsBase,
          fontWeight: FontWeight.w600,
          color: e.imported ? PB.textTertiary : PB.textPrimary,
        ),
      ),
      subtitle: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (e.summary.isNotEmpty)
            Text(
              e.summary,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
            ),
          if (e.truncated)
            Text(
              s.t('skills.localTruncated'),
              style: TextStyle(fontSize: PB.fsXs, color: PB.warn),
            ),
          if (e.imported)
            Text(
              s.t('skills.localImportedBadge'),
              style: TextStyle(fontSize: PB.fsXs, color: PB.success),
            ),
        ],
      ),
      onChanged: e.imported || _busy
          ? null
          : (on) => setState(() {
              if (on == true) {
                _selected.add(e.name);
              } else {
                _selected.remove(e.name);
              }
            }),
    );
  }
}
