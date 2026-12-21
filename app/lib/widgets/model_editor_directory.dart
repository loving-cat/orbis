import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../model_group_capacity.dart';
import '../theme.dart';
import '../window_chrome.dart';

/// 模型组编辑器的目录和工作区。窄屏在原对话框中选模型，桌面并列显示。
class ModelEditorDirectory extends StatefulWidget {
  const ModelEditorDirectory({
    super.key,
    required this.title,
    required this.rows,
    required this.selected,
    required this.onSelect,
    required this.onAdd,
    required this.onClose,
    required this.onSave,
    required this.saving,
    required this.error,
    required this.child,
  });

  final String title;
  final List<ModelCardDraft> rows;
  final int? selected;
  final ValueChanged<int?> onSelect;
  final VoidCallback onAdd;
  final VoidCallback onClose;
  final VoidCallback onSave;
  final bool saving;
  final String? error;
  final Widget child;

  @override
  State<ModelEditorDirectory> createState() => _ModelEditorDirectoryState();
}

class _ModelEditorDirectoryState extends State<ModelEditorDirectory> {
  bool _choosing = false;
  final _filter = TextEditingController();

  @override
  void dispose() {
    _filter.dispose();
    super.dispose();
  }

  void _select(int? row) {
    FocusScope.of(context).unfocus();
    if (_choosing) setState(() => _choosing = false);
    widget.onSelect(row);
  }

  void _add() {
    if (_choosing) setState(() => _choosing = false);
    _filter.clear();
    widget.onAdd();
  }

  @override
  void didUpdateWidget(ModelEditorDirectory oldWidget) {
    super.didUpdateWidget(oldWidget);
    final invalid = widget.error != null && oldWidget.error != widget.error;
    if (invalid || oldWidget.selected != widget.selected) _choosing = false;
    if (invalid || oldWidget.rows != widget.rows) _filter.clear();
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final margin = MediaQuery.sizeOf(context).width < 600 ? 8.0 : 20.0;
    final chrome = windowChromeHeaderInsets(context, customHeader: true).top;
    final top = chrome > margin ? chrome : margin;
    return Dialog(
      insetPadding: EdgeInsets.fromLTRB(margin, top, margin, margin),
      elevation: 8,
      backgroundColor: PB.bgPane,
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PB.r3xl),
        side: BorderSide(color: PB.borderSecondary),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 960, maxHeight: 660),
        child: LayoutBuilder(
          builder: (context, box) {
            final wide = box.maxWidth >= 640;
            final compact = box.maxHeight < 320;
            final picker = _choosing && !wide;
            final directory = _Directory(
              rows: widget.rows,
              selected: widget.selected,
              onSelect: _select,
              onAdd: _add,
              compact: compact,
              filter: _filter,
            );
            final detail = SingleChildScrollView(
              key: ValueKey(widget.selected),
              primary: false,
              padding: EdgeInsets.all(wide ? 24 : 16),
              // 让档位的 Ink 跟随表单滚动，不能画进常驻操作栏。
              child: Material(
                type: MaterialType.transparency,
                child: widget.child,
              ),
            );
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (!compact) ...[
                  ListTile(
                    contentPadding: const EdgeInsets.only(left: 18, right: 8),
                    leading: Icon(
                      LucideIcons.boxes,
                      size: 19,
                      color: PB.colors(context).accentBright,
                    ),
                    title: Text(
                      widget.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                    trailing: IconButton(
                      key: const ValueKey('model-close'),
                      tooltip: s.t('common.close'),
                      onPressed: widget.saving ? null : widget.onClose,
                      icon: const Icon(LucideIcons.x, size: 18),
                    ),
                  ),
                  Divider(height: 1, color: PB.borderTertiary),
                ],
                if (!wide) _mobileBar(s, picker),
                Expanded(
                  child: AbsorbPointer(
                    absorbing: widget.saving,
                    child: wide
                        ? Row(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              SizedBox(
                                width: (box.maxWidth * .28).clamp(192, 248),
                                child: directory,
                              ),
                              VerticalDivider(
                                width: 1,
                                color: PB.borderTertiary,
                              ),
                              Expanded(child: detail),
                            ],
                          )
                        : picker
                        ? directory
                        : detail,
                  ),
                ),
                Divider(height: 1, color: PB.borderTertiary),
                _footer(s, box.maxWidth),
              ],
            );
          },
        ),
      ),
    );
  }

  Widget _mobileBar(AppStrings s, bool picker) {
    final row = widget.rows
        .where((r) => r.rowId == widget.selected)
        .firstOrNull;
    final label = picker
        ? s.t('common.back')
        : row?.id.isNotEmpty == true
        ? row!.id
        : s.t('model.chooseModel');
    return Row(
      children: [
        IconButton(
          key: const ValueKey('model-mobile-connection'),
          tooltip: s.t('model.connection'),
          icon: const Icon(LucideIcons.server, size: 18),
          onPressed: widget.saving ? null : () => _select(null),
        ),
        Expanded(
          child: OutlinedButton.icon(
            key: const ValueKey('model-directory-open'),
            onPressed: widget.saving ? null : _toggleDirectory,
            icon: Icon(
              picker ? LucideIcons.arrowLeft : LucideIcons.chevronDown,
              size: 16,
            ),
            label: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontFamilyFallback: PB.fontFallback),
            ),
          ),
        ),
        if (!picker)
          IconButton(
            key: const ValueKey('add-model'),
            tooltip: s.t('model.addModel'),
            onPressed: widget.saving ? null : _add,
            icon: const Icon(LucideIcons.plus, size: 18),
          ),
      ],
    );
  }

  void _toggleDirectory() {
    FocusScope.of(context).unfocus();
    setState(() => _choosing = !_choosing);
  }

  Widget _footer(AppStrings s, double width) {
    final count = widget.rows.where((r) => r.id.trim().isNotEmpty).length;
    final error = widget.error;
    return Padding(
      padding: EdgeInsets.symmetric(
        horizontal: width < 500 ? 10 : 18,
        vertical: 10,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (error != null)
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 56),
              child: SingleChildScrollView(
                child: Text(
                  error,
                  style: TextStyle(color: PB.danger, fontSize: PB.fsSm),
                ),
              ),
            ),
          Row(
            children: [
              Expanded(
                child: Text(
                  s.tf('model.count', {'n': count}),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.bodySmall,
                ),
              ),
              TextButton(
                onPressed: widget.saving ? null : widget.onClose,
                child: Text(s.t('common.cancel')),
              ),
              const SizedBox(width: 6),
              FilledButton(
                onPressed: widget.saving ? null : widget.onSave,
                child: Text(
                  s.t(widget.saving ? 'common.saving' : 'common.save'),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _Directory extends StatefulWidget {
  const _Directory({
    required this.rows,
    required this.selected,
    required this.onSelect,
    required this.onAdd,
    required this.compact,
    required this.filter,
  });
  final bool compact;
  final TextEditingController filter;
  final List<ModelCardDraft> rows;
  final int? selected;
  final ValueChanged<int?> onSelect;
  final VoidCallback onAdd;

  @override
  State<_Directory> createState() => _DirectoryState();
}

class _DirectoryState extends State<_Directory> {
  TextEditingController get _filter => widget.filter;
  final _list = ScrollController();
  static const _rowHeight = 44.0;

  @override
  void initState() {
    super.initState();
    _reveal();
  }

  @override
  void didUpdateWidget(_Directory oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.selected != widget.selected ||
        oldWidget.rows.length != widget.rows.length) {
      _reveal();
    }
  }

  void _reveal() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_list.hasClients) return;
      final index = _matches.indexWhere(
        (entry) => entry.$2.rowId == widget.selected,
      );
      if (index < 0) return;
      final position = _list.position;
      final offset = index * _rowHeight;
      if (offset < position.pixels ||
          offset + _rowHeight > position.pixels + position.viewportDimension) {
        _list.jumpTo(
          (offset - position.viewportDimension / 2 + _rowHeight / 2).clamp(
            0.0,
            position.maxScrollExtent,
          ),
        );
      }
    });
  }

  @override
  void dispose() {
    _list.dispose();
    super.dispose();
  }

  List<(int, ModelCardDraft)> get _matches {
    final q = _filter.text.trim().toLowerCase();
    return widget.rows.indexed
        .where(
          (item) =>
              item.$2.id.toLowerCase().contains(q) ||
              item.$2.name.toLowerCase().contains(q),
        )
        .toList();
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final rows = _matches;
    final empty = widget.rows.isEmpty ? 'common.empty' : 'model.noMatch';
    final search = TextField(
      key: const ValueKey('model-directory-search'),
      controller: _filter,
      onChanged: (_) => setState(() {}),
      onSubmitted: (_) {
        if (rows.isNotEmpty) widget.onSelect(rows.first.$2.rowId);
      },
      style: const TextStyle(fontSize: PB.fsSm),
      decoration: InputDecoration(
        hintText: s.t('model.searchModels'),
        hintStyle: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
        prefixIcon: widget.compact
            ? null
            : const Icon(LucideIcons.search, size: 15),
        suffixIcon: _filter.text.isEmpty
            ? null
            : IconButton(
                tooltip: s.t('common.reset'),
                onPressed: () {
                  setState(_filter.clear);
                  _reveal();
                },
                icon: const Icon(LucideIcons.x, size: 14),
              ),
        isDense: true,
        contentPadding: const EdgeInsets.symmetric(horizontal: 8, vertical: 10),
      ),
    );
    final add = TextButton.icon(
      key: const ValueKey('add-model'),
      onPressed: widget.onAdd,
      style: TextButton.styleFrom(
        alignment: Alignment.centerLeft,
        foregroundColor: PB.colors(context).accentBright,
      ),
      icon: const Icon(LucideIcons.plus, size: 16),
      label: Text(s.t('model.addModel')),
    );
    final connection = _entry(
      key: const ValueKey('model-connection'),
      label: s.t('model.connection'),
      icon: LucideIcons.server,
    );
    final list = ListView.builder(
      controller: _list,
      itemCount: rows.length,
      itemExtent: _rowHeight,
      itemBuilder: (context, i) {
        final (index, row) = rows[i];
        return _entry(
          key: ValueKey('choose-model-${row.rowId}'),
          label: row.id.isEmpty
              ? s.tf('model.cardNumber', {'n': index + 1})
              : row.id,
          icon: LucideIcons.box,
          row: row,
        );
      },
    );
    return Material(
      color: PB.bgApp,
      child: Padding(
        padding: EdgeInsets.all(widget.compact ? 4 : 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (widget.compact)
              Row(
                children: [
                  IconButton(
                    key: const ValueKey('model-connection'),
                    onPressed: () => widget.onSelect(null),
                    tooltip: s.t('model.connection'),
                    icon: const Icon(LucideIcons.server, size: 16),
                  ),
                  Expanded(child: search),
                  IconButton(
                    key: const ValueKey('add-model'),
                    onPressed: widget.onAdd,
                    tooltip: s.t('model.addModel'),
                    icon: const Icon(LucideIcons.plus, size: 16),
                  ),
                ],
              )
            else ...[
              connection,
              Divider(height: 16, color: PB.borderTertiary),
              add,
              const SizedBox(height: 6),
              search,
              const SizedBox(height: 8),
            ],
            Expanded(
              child: rows.isNotEmpty
                  ? list
                  : Center(
                      child: Text(
                        s.t(empty),
                        style: TextStyle(
                          fontSize: PB.fsSm,
                          color: PB.textTertiary,
                        ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _entry({
    required Key key,
    required String label,
    required IconData icon,
    ModelCardDraft? row,
  }) {
    final selected = widget.selected == row?.rowId;
    final colors = PB.colors(context);
    final fg = selected ? colors.accentBright : PB.textSecondary;
    final name = row?.name.trim() ?? '';
    return Tooltip(
      message: name.isEmpty ? label : '$label · $name',
      child: Semantics(
        selected: selected,
        child: TextButton.icon(
          key: key,
          icon: Icon(icon, size: 16),
          label: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontFamilyFallback: PB.fontFallback),
          ),
          onPressed: () => widget.onSelect(row?.rowId),
          style: TextButton.styleFrom(
            foregroundColor: fg,
            backgroundColor: selected ? colors.accentSoft : Colors.transparent,
            alignment: Alignment.centerLeft,
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          ),
        ),
      ),
    );
  }
}
