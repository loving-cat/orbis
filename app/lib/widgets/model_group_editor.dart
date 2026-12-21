import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../desktop_shortcuts.dart';
import '../ime_guard.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../model_group_capacity.dart';
import '../scope.dart';
import '../theme.dart';
import 'model_capacity_fields.dart';
import 'model_editor_directory.dart';
import 'model_editor_fields.dart';
import 'model_preset_strip.dart';
import 'settings_panel.dart';
import 'settings_style.dart';
import 'toast.dart';

/// 设置里的「模型组」区块。
///
/// OpenAI 兼容接口到处都是（中转站、自建、云厂商），用户不该为了加一个自己的模型
/// 去改 pi 的 models.json —— 那是全局的，格式还得现学。
/// 这里填 baseUrl + key + 一组 modelId 就行，**加完立刻能在模型选择器里选到**
/// （服务端用 registerProvider 热注册，不用重启）。
class ModelGroupsSection extends StatefulWidget {
  const ModelGroupsSection({super.key});

  @override
  State<ModelGroupsSection> createState() => _ModelGroupsSectionState();
}

class _ModelGroupsSectionState extends State<ModelGroupsSection> {
  final _search = TextEditingController();
  final _searchKey = GlobalKey();

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final strings = L10n.s(context);
    final q = _search.text.trim().toLowerCase();
    final visible = <ModelGroup, List<ModelSpec>>{};
    bool matches(String value) => value.toLowerCase().contains(q);
    for (final group in state.modelGroups) {
      if (q.isEmpty ||
          matches(group.name) ||
          matches(group.baseUrl) ||
          matches(group.id)) {
        visible[group] = group.models;
      } else {
        final models = group.models
            .where((model) => matches(model.id) || matches(model.name))
            .toList();
        if (models.isNotEmpty) visible[group] = models;
      }
    }

    final search = TextField(
      key: const ValueKey('model-groups-search'),
      controller: _search,
      onChanged: (_) => setState(() {}),
      style: const TextStyle(fontSize: PB.fsBase, height: 1.4),
      decoration: modelInput(
        hint: strings.t('model.searchGroups'),
        leading: const Icon(LucideIcons.search, size: 16),
        trailing: _search.text.isEmpty
            ? null
            : IconButton(
                key: const ValueKey('model-groups-clear'),
                tooltip: strings.t('common.reset'),
                onPressed: () => setState(_search.clear),
                icon: const Icon(LucideIcons.x, size: 15),
              ),
      ),
    );
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ModelGroupToolbar(
            search: state.modelGroups.isEmpty
                ? null
                : KeyedSubtree(key: _searchKey, child: search),
            onAdd: () => _openEditor(context),
          ),
          const SizedBox(height: 24),
          if (visible.isEmpty)
            Text(
              strings.t(
                state.modelGroups.isEmpty
                    ? 'model.groupEmpty'
                    : 'model.noMatch',
              ),
              style: TextStyle(
                fontSize: PB.fsSm,
                color: PB.textTertiary,
                height: 1.6,
              ),
            ),
          for (final entry in visible.entries) ...[
            if (entry.key != visible.keys.first) const SizedBox(height: 28),
            _row(context, entry.key, entry.value),
          ],
        ],
      ),
    );
  }

  Widget _row(BuildContext context, ModelGroup g, List<ModelSpec> models) {
    final strings = L10n.s(context);
    final detail = TextStyle(fontSize: PB.fsSm, color: PB.textTertiary);
    final status = g.hasKey
        ? strings.tf('model.keyMasked', {'key': g.keyMasked})
        : strings.t('model.noKey');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        ModelGroupHeader(
          title: Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 10,
            runSpacing: 4,
            children: [
              Tooltip(
                message: g.name,
                child: Text(
                  g.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: Theme.of(context).textTheme.titleMedium,
                ),
              ),
              if (g.builtin) _badge(strings.t('model.inUse'), PB.success),
              if (!g.enabled)
                _badge(strings.t('model.groupDisabled'), PB.textTertiary),
            ],
          ),
          url: Tooltip(
            message: g.baseUrl,
            child: Text(
              g.baseUrl,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: detail,
            ),
          ),
          count: Text(
            strings.tf('model.count', {'n': g.models.length}),
            style: detail,
          ),
          credential: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                g.hasKey ? LucideIcons.keyRound : LucideIcons.circleAlert,
                size: 13,
                color: g.hasKey ? PB.textTertiary : PB.warn,
              ),
              const SizedBox(width: 5),
              Flexible(
                child: Tooltip(
                  message: status,
                  child: Text(
                    status,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: g.hasKey ? detail : detail.copyWith(color: PB.warn),
                  ),
                ),
              ),
            ],
          ),
          edit: TextButton.icon(
            onPressed: () => _openEditor(context, group: g),
            icon: const Icon(LucideIcons.pencil, size: 14),
            label: Text(strings.t('common.edit')),
          ),
          // 内置组（从本机配置带出来的）不给删 —— 删了等于把自己踢下线
          remove: g.builtin
              ? null
              : IconButton(
                  tooltip: strings.t('common.delete'),
                  icon: Icon(LucideIcons.trash2, size: 15, color: PB.danger),
                  onPressed: () async {
                    final app = AppScope.read(context);
                    final origin = app.api;
                    final ok = await showDialog<bool>(
                      context: context,
                      builder: (ctx) => AlertDialog(
                        backgroundColor: PB.bgElevated,
                        title: Text(
                          strings.tf('model.deleteTitle', {'name': g.name}),
                          style: const TextStyle(fontSize: PB.fsLg),
                        ),
                        content: Text(
                          strings.t('model.deleteBody'),
                          style: TextStyle(
                            fontSize: PB.fsSm,
                            color: PB.textSecondary,
                          ),
                        ),
                        actions: [
                          TextButton(
                            onPressed: () => Navigator.pop(ctx, false),
                            child: Text(strings.t('common.cancel')),
                          ),
                          FilledButton(
                            style: FilledButton.styleFrom(
                              backgroundColor: PB.danger,
                            ),
                            onPressed: () => Navigator.pop(ctx, true),
                            child: Text(strings.t('common.delete')),
                          ),
                        ],
                      ),
                    );
                    if (ok != true || !context.mounted) return;
                    if (!identical(app.api, origin)) {
                      toast(
                        context,
                        strings.t('conn.serverSwitched'),
                        kind: ToastKind.error,
                      );
                      return;
                    }
                    await app.deleteModelGroup(g.id);
                  },
                ),
        ),
        // 摘要独占整行，窄屏下不与编辑、删除按钮争抢宽度。
        if (models.isNotEmpty) ...[
          const SizedBox(height: 10),
          ModelGroupModelSummary(
            group: g,
            models: models,
            onEdit: (model) =>
                _openEditor(context, group: g, modelId: model.id),
          ),
        ],
      ],
    );
  }

  Widget _badge(String text, Color color) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      Container(
        width: 6,
        height: 6,
        decoration: BoxDecoration(shape: BoxShape.circle, color: color),
      ),
      const SizedBox(width: 6),
      Flexible(
        child: Text(
          text,
          style: TextStyle(color: color, fontSize: PB.fsSm),
        ),
      ),
    ],
  );

  Future<void> _openEditor(
    BuildContext context, {
    ModelGroup? group,
    String? modelId,
  }) => openModelGroupEditor(context, group: group, modelId: modelId);
}

/// 打开模型组编辑弹窗。设置页与首次配置引导共用同一个入口。
Future<void> openModelGroupEditor(
  BuildContext context, {
  ModelGroup? group,
  String? modelId,
}) async {
  await showDialog<void>(
    context: context,
    barrierDismissible: false,
    builder: (ctx) => Theme(
      data: SettingsStyle.theme(ctx),
      child: _Editor(group: group, modelId: modelId),
    ),
  );
}

class _Editor extends StatefulWidget {
  const _Editor({this.group, this.modelId});

  final ModelGroup? group;
  final String? modelId;

  @override
  State<_Editor> createState() => _EditorState();
}

class _EditorState extends State<_Editor> {
  late final _name = TextEditingController(text: widget.group?.name ?? '');
  late final _baseUrl = TextEditingController(
    text: widget.group?.baseUrl ?? '',
  );
  final _key = TextEditingController();
  late List<ModelCardDraft> _modelRows = modelCardDrafts(
    widget.group?.models ?? [],
  );
  int _nextRowId = 0;
  int? _focusedRowId;
  String _api = 'openai-completions';
  String? _presetId;
  String? _variantId;
  String? _error;
  bool _saving = false;
  bool _dirty = false;
  int _revision = 0;
  Object? _origin;
  String? _keyTarget;
  bool _cleared = false;

  bool _current() {
    if (identical(AppScope.read(context).api, _origin)) return true;
    setState(() {
      _error = L10n.s(context).t('conn.serverSwitched');
      _testing = false;
      _saving = false;
      _test = null;
    });
    return false;
  }

  void _updateKeyTarget() {
    if (_key.text.trim().isEmpty) {
      _keyTarget = null;
      return;
    }
    final target = _baseUrl.text.trim();
    if (_keyTarget != null && _keyTarget != target) {
      _key.clear();
      _keyTarget = null;
      _cleared = true;
    } else {
      _keyTarget = target;
      _cleared = false;
    }
  }

  /// 思考强度可选项（服务端下发，Windows 与 Mac 共用同一份）
  List<String> _thinkingFormats = const [];
  List<String> _thinkingLevels = const [];
  List<String> _thinkingUpstreamValues = const [];

  /// 连通性测试的结果（null = 还没测过）
  Map<String, dynamic>? _test;
  bool _testing = false;

  @override
  void initState() {
    super.initState();
    _origin = AppScope.read(context).api;
    _api = widget.group?.api ?? 'openai-completions';
    _nextRowId = _modelRows.length;
    for (final row in _modelRows) {
      if (row.id == widget.modelId) _focusedRowId = row.rowId;
    }
    _loadThinkingOptions();
  }

  Future<void> _loadThinkingOptions() async {
    final options = await AppScope.read(context).loadThinkingOptions();
    if (!mounted || !_current()) return;
    final valid = RegExp(r'^[a-zA-Z0-9_-]{1,64}$');
    List<String> strings(String key) {
      final field = options[key];
      if (field is! List) return const [];
      return field
          .whereType<String>()
          .where(valid.hasMatch)
          .toSet()
          .take(64)
          .toList();
    }

    setState(() {
      _thinkingFormats = strings('formats');
      _thinkingLevels = strings('levels');
      _thinkingUpstreamValues = strings('upstreamValues');
    });
  }

  @override
  void dispose() {
    _name.dispose();
    _baseUrl.dispose();
    _key.dispose();
    super.dispose();
  }

  void _changed({bool connection = false}) {
    _dirty = true;
    _error = null;
    if (connection) {
      _updateKeyTarget();
      // 切换服务商或密钥后不显示旧请求的探测结果。
      _revision++;
      _test = null;
      _testing = false;
    }
  }

  Future<void> _close() async {
    if (_saving) return;
    if (_dirty) {
      final s = L10n.s(context);
      final discard = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text(s.t('model.discardTitle')),
          actions: [
            TextButton(
              key: const ValueKey('model-continue'),
              onPressed: () => Navigator.pop(ctx, false),
              child: Text(s.t('model.keepEditing')),
            ),
            FilledButton(
              key: const ValueKey('model-discard'),
              onPressed: () => Navigator.pop(ctx, true),
              style: FilledButton.styleFrom(backgroundColor: PB.danger),
              child: Text(s.t('model.discard')),
            ),
          ],
        ),
      );
      if (discard != true || !mounted) return;
    }
    Navigator.pop(context);
  }

  Future<void> _runTest() async {
    if (_testing || _saving || !_current()) return;
    final revision = _revision;
    setState(() {
      _testing = true;
      _test = null;
    });
    // 有 id 的话把 id 也带上：key 留空时服务端会拿存着的那份补全
    final r = await AppScope.read(context).testModelGroup({
      if (widget.group != null) 'id': widget.group!.id,
      'baseUrl': _baseUrl.text.trim(),
      if (_key.text.trim().isNotEmpty) 'apiKey': _key.text.trim(),
      'api': _api,
      'model': _modelRows
          .map((row) => row.id.trim())
          .firstWhere((l) => l.isNotEmpty, orElse: () => ''),
    });
    if (!mounted || revision != _revision || !_current()) return;
    setState(() {
      _testing = false;
      _test = r;
    });
  }

  void _autoFillModels(List<String> ids) {
    if (!_current()) return;
    final next = mergeDiscoveredModels(
      _modelRows,
      ids,
      nextRowId: () => _nextRowId++,
    );
    setState(() {
      _changed();
      _modelRows = next;
      // 保持在连接配置页，填入后可直接保存，不主动唤起模型键盘。
      _focusedRowId = null;
    });
  }

  Future<void> _save() async {
    if (_saving || !_current()) return;
    final focus = FocusManager.instance.primaryFocus?.context;
    final field = focus?.findAncestorWidgetOfExactType<EditableText>();
    if (field != null && isImeComposing(field.controller)) return;
    final payload = buildModelCardModels(_modelRows);
    if (payload.error != null) {
      final seen = <String>{};
      final invalid = _modelRows
          .where((row) => !row.isPlaceholder)
          .where(
            (row) =>
                !seen.add(row.id.trim()) ||
                buildModelCardModels([row]).error != null,
          )
          .firstOrNull;
      setState(() {
        if (_modelRows.isEmpty)
          _modelRows = [ModelCardDraft(rowId: _nextRowId++)];
        _error = payload.error;
        _focusedRowId = invalid?.rowId ?? _modelRows.firstOrNull?.rowId;
      });
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    final err = await AppScope.read(context).saveModelGroup({
      if (widget.group != null) 'id': widget.group!.id,
      'name': _name.text.trim(),
      'baseUrl': _baseUrl.text.trim(),
      'api': _api,
      // 留空 = 不改原来的 key（App 拿到的是打码后的，不能拿它覆盖真 key）
      if (_key.text.trim().isNotEmpty) 'apiKey': _key.text.trim(),
      'models': payload.models,
    });
    if (!mounted || !_current()) return;
    if (err != null) {
      setState(() {
        _saving = false;
        _error = err;
        _focusedRowId = null;
      });
      return;
    }
    Navigator.pop(context);
  }

  void _add() {
    setState(() {
      final placeholder = _modelRows
          .where((row) => row.isPlaceholder)
          .firstOrNull;
      if (placeholder != null) {
        _focusedRowId = placeholder.rowId;
        return;
      }
      final row = ModelCardDraft(rowId: _nextRowId++);
      _modelRows = [..._modelRows, row];
      _focusedRowId = row.rowId;
      _changed();
    });
  }

  void _remove(int rowId) {
    final index = _modelRows.indexWhere((r) => r.rowId == rowId);
    setState(() {
      _changed(connection: true);
      _modelRows = List.of(_modelRows)..removeAt(index);
      _focusedRowId = _modelRows.isEmpty
          ? null
          : _modelRows[index.clamp(0, _modelRows.length - 1)].rowId;
    });
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    return PopScope<void>(
      canPop: !_saving && !_dirty,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _close();
      },
      child: CallbackShortcuts(
        bindings: {withModifier(LogicalKeyboardKey.keyS): _save},
        child: Focus(
          autofocus: true,
          child: ModelEditorDirectory(
            title: strings.t(
              widget.group == null ? 'model.addGroup' : 'model.editGroup',
            ),
            rows: _modelRows,
            selected: _focusedRowId,
            onSelect: (id) => setState(() => _focusedRowId = id),
            onAdd: _add,
            onSave: _save,
            onClose: _close,
            saving: _saving,
            error: _error,
            child: _focusedRowId == null
                ? _connection(strings)
                : ModelCardsEditor(
                    rows: _modelRows,
                    focusedRowId: _focusedRowId,
                    enabled: !_saving,
                    thinkingFormats: _thinkingFormats,
                    thinkingLevels: _thinkingLevels,
                    thinkingUpstreamValues: _thinkingUpstreamValues,
                    onChanged: (id, update) => setState(() {
                      final index = _modelRows.indexWhere((r) => r.rowId == id);
                      final row = update(_modelRows[index]);
                      _changed(
                        connection:
                            row.id != _modelRows[index].id &&
                            (_testing || _test != null),
                      );
                      _modelRows[index] = row;
                    }),
                    onAdd: _add,
                    onRemove: _remove,
                  ),
          ),
        ),
      ),
    );
  }

  Widget _connection(AppStrings strings) {
    final isNew = widget.group == null;
    final discovered = _discoveredModels;
    final originalKey =
        !isNew &&
        widget.group!.hasKey &&
        _baseUrl.text.trim() == widget.group!.baseUrl.trim();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          strings.t('model.connection'),
          style: Theme.of(context).textTheme.titleLarge,
        ),
        if (isNew) ...[
          const SizedBox(height: 14),
          ModelEditorField(
            strings.t('model.presetsLabel'),
            child: ModelPresetStrip(
              grid: true,
              selectedPresetId: _presetId,
              selectedVariantId: _variantId,
              onSelectPreset: (p) => setState(() {
                final variant = p.defaultVariant;
                _presetId = p.id;
                _variantId = variant?.id;
                _name.text = p.name;
                _baseUrl.text = variant?.baseUrl ?? p.baseUrl;
                _api = variant?.api ?? p.api;
                _changed(connection: true);
              }),
              onSelectVariant: (p, v) => setState(() {
                _presetId = p.id;
                _variantId = v.id;
                _baseUrl.text = v.baseUrl;
                _api = v.api;
                _changed(connection: true);
              }),
            ),
          ),
        ],
        const SizedBox(height: 20),
        LayoutBuilder(
          builder: (context, box) {
            final width = box.maxWidth >= 410
                ? (box.maxWidth - 14) / 2
                : box.maxWidth;
            return Wrap(
              spacing: 14,
              runSpacing: 14,
              children: [
                SizedBox(
                  width: width,
                  child: _field(
                    'model-group-name',
                    strings.t('model.groupName'),
                    _name,
                    strings.t('model.fieldNameHint'),
                  ),
                ),
                SizedBox(
                  width: width,
                  child: ModelApiField(
                    value: _api,
                    onChange: _saving
                        ? null
                        : (api) => setState(() {
                            _api = api;
                            _changed(connection: true);
                          }),
                  ),
                ),
              ],
            );
          },
        ),
        const SizedBox(height: 14),
        _field(
          'model-group-url',
          strings.t('model.baseUrl'),
          _baseUrl,
          'https://api.example.com/v1',
        ),
        const SizedBox(height: 14),
        _field(
          'model-group-key',
          strings.t(originalKey ? 'model.apiKeyUnchanged' : 'model.apiKey'),
          _key,
          originalKey ? widget.group!.keyMasked : 'sk-…',
          obscure: true,
        ),
        if (_cleared) ...[
          const SizedBox(height: 6),
          Text(
            strings.t('model.keyCleared'),
            style: TextStyle(fontSize: PB.fsSm, color: PB.warn),
          ),
        ],
        Divider(height: 32, color: PB.borderTertiary),
        Wrap(
          spacing: 10,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            OutlinedButton.icon(
              key: const ValueKey('model-probe'),
              onPressed: _testing || _saving ? null : _runTest,
              style: OutlinedButton.styleFrom(
                foregroundColor: PB.textPrimary,
                side: BorderSide(color: PB.borderSecondary),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(7),
                ),
              ),
              icon: _testing
                  ? const SizedBox.square(
                      dimension: 14,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(LucideIcons.plugZap, size: 16),
              label: Text(
                strings.t(_testing ? 'model.testing' : 'model.testConnection'),
              ),
            ),
            if (discovered.isNotEmpty) _autoFillRow(discovered),
          ],
        ),
        const SizedBox(height: 10),
        if (_test != null)
          _testResult(_test!)
        else
          Text(
            strings.t('model.testHint'),
            style: TextStyle(color: PB.textTertiary, fontSize: PB.fsSm),
          ),
      ],
    );
  }

  Widget _field(
    String key,
    String label,
    TextEditingController c,
    String hint, {
    bool obscure = false,
  }) => ModelEditorField(
    label,
    child: TextField(
      key: ValueKey(key),
      controller: c,
      enabled: !_saving,
      onChanged: (_) => setState(() => _changed(connection: c != _name)),
      obscureText: obscure,
      enableSuggestions: !obscure,
      autocorrect: false,
      style: const TextStyle(fontSize: PB.fsBase, height: 1.4),
      decoration: modelInput(hint: hint),
    ),
  );

  List<String> get _discoveredModels {
    final raw = _test?['models'];
    if (raw is! List || _test?['ok'] != true) return const [];
    return raw
        .whereType<String>()
        .map((id) => id.trim())
        .where(
          (id) => id.isNotEmpty && !id.contains('\n') && !id.contains('\r'),
        )
        .toSet()
        .toList();
  }

  Widget _autoFillRow(List<String> discovered) {
    final strings = L10n.s(context);
    final existing = {for (final row in _modelRows) row.id.trim()};
    final done =
        !_modelRows.any((r) => r.isPlaceholder) &&
        discovered.every(existing.contains);
    return SettingsAction(
      key: const ValueKey('model-autofill'),
      primary: !done,
      onPressed: done || _saving ? null : () => _autoFillModels(discovered),
      icon: done ? LucideIcons.check : LucideIcons.listPlus,
      label:
          '${strings.t(done ? 'model.autoFillDone' : 'model.autoFill')} · ${strings.tf('model.count', {'n': discovered.length})}',
    );
  }

  /// 测试结果 —— 成功/失败要给**不同的话**，不能让用户去猜该改哪儿
  Widget _testResult(Map<String, dynamic> r) {
    final strings = L10n.s(context);
    final ok = r['ok'] == true;
    final ms = r['ms'];
    final count = r['count'];
    final lines = <String>[
      if (ok)
        [
          strings.t('model.connectionOk'),
          if (ms is num && ms.isFinite && ms >= 0) '${ms}ms',
          if (r['via'] is String)
            strings.tf('model.connectionVia', {'via': '${r['via']}'}),
          if (count is int && count > 0)
            strings.tf('model.foundCount', {'n': r['count']}),
        ].join(' · ')
      else
        r['error'] is String
            ? r['error'] as String
            : strings.t('model.connectionFailed'),
      if (r['note'] is String) '${r['note']}',
    ];
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 2),
          child: Icon(
            ok ? LucideIcons.circleCheck : LucideIcons.circleAlert,
            size: 15,
            color: ok ? PB.success : PB.danger,
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            lines.join('\n'),
            style: TextStyle(
              fontSize: PB.fsSm,
              height: 1.5,
              color: ok ? PB.textSecondary : PB.textPrimary,
            ),
          ),
        ),
      ],
    );
  }
}
