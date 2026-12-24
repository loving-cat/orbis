/// 扩展详情使用一套保存操作。服务端切换和条目切换后，旧操作不能覆盖新页面。
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../extensions_controller.dart';
import '../l10n/l10n.dart';
import '../theme.dart';
import 'extension_access.dart';
import 'extension_action_card.dart';
import 'extension_settings.dart';
import 'settings_panel.dart';
import 'settings_style.dart';

class ExtensionDetail extends StatefulWidget {
  const ExtensionDetail({
    super.key,
    required this.item,
    required this.controller,
    required this.canManage,
    required this.removed,
    required this.setup,
    required this.showHistory,
    required this.blocked,
    required this.onRemove,
    this.onDirty,
    this.close,
  });
  final ExtensionInfo item;
  final ExtensionsController controller;
  final bool canManage, removed, setup, showHistory, blocked;
  final VoidCallback? close;
  final VoidCallback onRemove;
  final ValueChanged<bool>? onDirty;
  @override
  State<ExtensionDetail> createState() => ExtensionDetailState();
}

class ExtensionDetailState extends State<ExtensionDetail> {
  ExtensionsController get c => widget.controller;
  ExtensionInfo get item => widget.item;
  final _scroll = ScrollController();
  GlobalKey<ExtensionSettingsState> _form = GlobalKey();
  late int _revision;
  late bool _review = widget.showHistory || widget.removed;
  bool _dirty = false, _loading = false, _more = false, _busy = false, _saved = false;
  String? _error, _historyError;
  int _historyRead = 0;
  List<ExtensionAction> _history = [];
  bool get busy => _busy;
  bool get dirty => _dirty;
  bool get _manager => widget.canManage && !widget.removed;
  bool get _disabled => busy || widget.blocked;

  @override
  void initState() {
    super.initState();
    // 必须在这里取值。等到第一次比较才取，打开页面后的第一条新动作就会被当成没有变化。
    _revision = c.revision;
    _schedule();
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  void _edited(bool value) {
    if (mounted && value != dirty) {
      setState(() {
        _dirty = value;
        _saved = false;
      });
      widget.onDirty?.call(value);
    }
  }

  void _schedule() {
    final key = item.id;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && item.id == key) _loadHistory();
    });
  }

  @override
  void didUpdateWidget(ExtensionDetail oldWidget) {
    super.didUpdateWidget(oldWidget);
    final old = oldWidget;
    final switched = old.item.id != item.id || old.removed != widget.removed;
    final changed =
        !identical(old.item, item) &&
        (!mapEquals(old.item.settings, item.settings) ||
            old.item.maxOpen != item.maxOpen ||
            !listEquals(old.item.botIds, item.botIds) ||
            !listEquals(old.item.rooms, item.rooms) ||
            !listEquals(old.item.secretKeys, item.secretKeys));
    if (!dirty && changed) _form = GlobalKey();
    if (switched || old.canManage != widget.canManage || old.item.version != item.version) {
      _form = GlobalKey();
      if (dirty)
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && !dirty) widget.onDirty?.call(false);
        });
      _dirty = _busy = _saved = false;
      _error = null;
    }
    if (switched || widget.showHistory != old.showHistory) {
      _history = [];
      _historyError = null;
      _review = widget.showHistory || widget.removed;
      _top();
    }
    if (switched || _revision != c.revision || widget.showHistory != old.showHistory || !identical(old.item, item)) {
      _revision = c.revision;
      _schedule();
    }
  }

  void _top() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _scroll.hasClients) _scroll.jumpTo(0);
    });
  }

  void review() {
    if (dirty || _disabled) return;
    setState(() => _review = true);
    _top();
    _loadHistory();
  }

  Future<void> _loadHistory({bool more = false}) async {
    final id = item.id, epoch = c.epoch, read = ++_historyRead;
    final before = more ? _history.lastOrNull?.id : null;
    bool current() => mounted && read == _historyRead && id == item.id && epoch == c.epoch;
    setState(() {
      _historyError = null;
      _loading = true;
    });
    try {
      // 重读时保持已经翻开的条数，接口一次最多 200 条。
      final page = await c.actions(id, before: before, open: _review, limit: more ? 50 : _history.length.clamp(50, 200));
      if (!current()) return;
      setState(() {
        _history = {
          if (more)
            for (final act in _history) act.id: act,
          for (final act in page.actions) act.id: act,
        }.values.toList();
        _more = page.hasMore && page.actions.isNotEmpty;
      });
    } catch (e) {
      if (current()) setState(() => _historyError = extensionError(context, e));
    } finally {
      if (current()) setState(() => _loading = false);
    }
  }

  Future<void> _run(Future<void> Function(bool Function()) operation) async {
    if (_disabled) return;
    final id = item.id, epoch = c.epoch;
    bool current() => mounted && id == item.id && epoch == c.epoch;
    setState(() {
      _busy = true;
      _saved = false;
      _error = null;
    });
    try {
      await operation(current);
    } catch (e) {
      if (current()) setState(() => _error = extensionError(context, e));
    } finally {
      if (current()) setState(() => _busy = false);
    }
  }

  void discard() {
    widget.onDirty?.call(false);
    setState(() {
      _form = GlobalKey();
      _dirty = false;
      _error = null;
    });
  }

  void _save() {
    final patch = _form.currentState?.patch();
    if (patch == null) return;
    if (patch.isEmpty) {
      discard();
      return;
    }
    _run((current) async {
      await c.configure(item.id, patch);
      if (!mounted || !current()) return;
      discard();
      setState(() => _saved = true);
    });
  }

  void _toggle(bool enabled) => _run((current) async {
    final s = L10n.s(context);
    final warn = enabled && powerful(item);
    if (warn || (!enabled && !_manager)) {
      final ok = await confirmExtension(
        context,
        c,
        title: s.tf(warn ? 'extensions.enableTitle' : 'extensions.disableTitle', {'name': item.name}),
        content: Text(s.t(warn ? 'extensions.danger' : 'extensions.disableNote')),
        confirm: s.t(warn ? 'extensions.enable' : 'extensions.disable'),
        danger: warn,
      );
      if (!ok || !current()) return;
    }
    await c.setEnabled(item.id, enabled);
  });

  void _reload([bool? zip]) => _run((current) async {
    final result = await installExtension(context, c, current: item, zip: zip);
    if (result != null && current()) {
      discard();
      _top();
    }
  });

  void _uninstall() => _run((current) async {
    var count = 0;
    // 即使新版清单不再声明动作，旧台账中的记录仍然有效。
    String? before;
    final visited = <String>{};
    do {
      final result = await c.actions(item.id, before: before, limit: 200, open: true);
      if (!current()) return;
      count += result.actions.where((a) => !a.corrupt && (a.status == 'pending' || a.status == 'approved')).length;
      if (!result.hasMore || result.actions.isEmpty) break;
      final last = result.actions.last.id;
      if (!visited.add(last)) throw const FormatException();
      before = last;
    } while (true);
    if (!mounted || !current()) return;
    final s = L10n.s(context);
    final confirm = await confirmExtension(
      context,
      c,
      title: s.tf('extensions.uninstallTitle', {'name': item.name}),
      content: Text(s.tf('extensions.uninstallNote', {'n': count})),
      confirm: s.t('extensions.uninstall'),
      danger: true,
    );
    if (!confirm || !current()) return;
    await c.uninstall(item.id);
    if (current()) widget.onRemove();
  });

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final info = item;
    final enable = info.enabled || (_manager && !info.damaged && !dirty);
    final reason = extensionReason(s, info);
    final reviewOnly = widget.removed || _review;
    final editable = _manager && !info.damaged;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            if (widget.close != null)
              IconButton(
                key: const ValueKey('ext.back'),
                tooltip: s.t('common.back'),
                onPressed: _disabled ? null : widget.close,
                icon: const Icon(LucideIcons.arrowLeft, size: 20),
              ),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    info.name,
                    style: SettingsStyle.text(18, weight: FontWeight.w600),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                  const SizedBox(height: 4),
                  if (!widget.removed)
                    Wrap(
                      crossAxisAlignment: WrapCrossAlignment.center,
                      spacing: 12,
                      children: [
                        ExtensionStatus(info),
                        if (info.version.isNotEmpty)
                          Text('v${info.version}', style: SettingsStyle.text(12, color: SettingsStyle.secondary)),
                      ],
                    ),
                ],
              ),
            ),
            if (_saved)
              Padding(
                padding: const EdgeInsetsDirectional.only(end: 6),
                child: Text(s.t('common.saved'), style: SettingsStyle.text(12, color: PB.success)),
              ),
            if (!reviewOnly && c.pendingFor(info.id) > 0)
              TextButton.icon(
                onPressed: _disabled || dirty ? null : review,
                style: TextButton.styleFrom(padding: const EdgeInsets.symmetric(horizontal: 8)),
                icon: const Icon(LucideIcons.inbox, size: 16),
                label: Text(s.tf('extensions.pending', {'n': c.pendingFor(info.id)})),
              ),
            if (!widget.removed && (info.enabled || editable))
              Tooltip(
                message: s.t(
                  info.enabled
                      ? 'extensions.disable'
                      : dirty
                      ? 'extensions.saveFirst'
                      : 'extensions.enable',
                ),
                child: Switch.adaptive(
                  key: const ValueKey('ext.toggle'),
                  value: info.enabled,
                  onChanged: _disabled || !enable ? null : _toggle,
                ),
              ),
          ],
        ),
        if (_error != null) Text(_error!, style: SettingsStyle.text(13, color: PB.danger)),
        if (busy)
          Text(s.t('extensions.busy'), style: SettingsStyle.text(12, color: SettingsStyle.secondary))
        else
          const SizedBox(height: 2),
        const SizedBox(height: 10),
        Expanded(
          child: ListView(
            controller: _scroll,
            padding: const EdgeInsets.only(right: 4, bottom: 30),
            children: [
              if (widget.removed) Text(s.t('extensions.removed')),
              if (reason.isNotEmpty)
                Text(reason, style: SettingsStyle.text(13, color: info.state == 'error' ? PB.danger : PB.warn)),
              if (!widget.canManage && !widget.removed)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Text(
                    s.t('extensions.manage'),
                    style: SettingsStyle.text(12, color: SettingsStyle.secondary),
                  ),
                ),
              if (widget.setup && !info.enabled && _manager)
                Text(s.t('extensions.newSteps'), style: SettingsStyle.text(13, color: PB.link)),
              if (!reviewOnly) ...[
                if (!info.damaged) ExtensionFacts(info),
                if (editable) const Padding(padding: EdgeInsets.only(top: 20), child: Divider(height: 1)),
                if (editable)
                  AbsorbPointer(
                    absorbing: _disabled,
                    child: ExtensionSettings(key: _form, item: info, controller: c, onDirty: _edited),
                  ),
              ],
              if (reviewOnly || _history.isNotEmpty || _historyError != null || _loading) ...[
                const Divider(height: 32),
                Wrap(
                  alignment: WrapAlignment.spaceBetween,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(s.t('extensions.history'), style: SettingsStyle.text(14, weight: FontWeight.w600)),
                    if (!widget.removed && !dirty && (reviewOnly || c.pendingFor(info.id) > 0))
                      TextButton(
                        onPressed: () {
                          setState(() => _review = !reviewOnly);
                          _loadHistory();
                          _top();
                        },
                        child: Text(s.t(reviewOnly ? 'extensions.showAll' : 'extensions.review')),
                      ),
                  ],
                ),
                if (_historyError != null)
                  TextButton(onPressed: _loadHistory, child: Text('$_historyError · ${s.t('common.retry')}')),
                if (!busy && _loading) const LinearProgressIndicator(minHeight: 2),
                if (!_loading && _history.isEmpty && _historyError == null) Text(s.t('extensions.nonePending')),
                for (final row in _history)
                  Padding(
                    key: ValueKey(row.id),
                    padding: const EdgeInsets.only(top: 8),
                    child: ExtensionActionCard(action: row, controller: c),
                  ),
                if (_more && !_loading)
                  TextButton(onPressed: () => _loadHistory(more: true), child: Text(s.t('extensions.more'))),
              ],
              if (!reviewOnly) ...[
                if (info.logs.isNotEmpty) ...[
                  const Divider(height: 32),
                  Text(s.t('extensions.logs'), style: SettingsStyle.text(14, weight: FontWeight.w600)),
                  const SizedBox(height: 8),
                  SelectableText(
                    info.logs.join('\n'),
                    style: SettingsStyle.text(12, color: SettingsStyle.secondary),
                  ),
                ],
                if (_manager) ...[
                  const Divider(height: 32),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      if (info.sourcePath.isNotEmpty)
                        OutlinedButton.icon(
                          key: const ValueKey('ext.reload'),
                          onPressed: _disabled || dirty ? null : () => _reload(),
                          icon: const Icon(LucideIcons.refreshCw, size: 15),
                          label: Text(s.t('extensions.reload')),
                        ),
                      PopupMenuButton<bool>(
                        enabled: !_disabled && !dirty,
                        onSelected: (zip) => _reload(zip),
                        itemBuilder: (_) => [
                          PopupMenuItem(value: false, child: Text(s.t('extensions.folder'))),
                          PopupMenuItem(value: true, child: Text(s.t('extensions.zip'))),
                        ],
                        child: Padding(padding: const EdgeInsets.all(10), child: Text(s.t('extensions.update'))),
                      ),
                      TextButton(
                        key: const ValueKey('ext.uninstall'),
                        onPressed: _disabled || dirty ? null : _uninstall,
                        child: Text(s.t('extensions.uninstall'), style: TextStyle(color: PB.danger)),
                      ),
                    ],
                  ),
                ],
              ],
            ],
          ),
        ),
        if (dirty && editable) ...[
          Divider(height: 1, color: PB.borderTertiary),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 10),
            child: Wrap(
              alignment: WrapAlignment.end,
              crossAxisAlignment: WrapCrossAlignment.center,
              spacing: 6,
              runSpacing: 4,
              children: [
                Text(s.t('extensions.confirmEdit'), style: SettingsStyle.text(12, color: SettingsStyle.secondary)),
                TextButton(onPressed: _disabled ? null : discard, child: Text(s.t('extensions.reset'))),
                SettingsAction(
                  key: const ValueKey('ext.save'),
                  label: s.t('common.save'),
                  icon: LucideIcons.check,
                  primary: true,
                  onPressed: _disabled ? null : _save,
                ),
              ],
            ),
          ),
        ],
      ],
    );
  }
}
