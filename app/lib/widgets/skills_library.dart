import 'dart:convert';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../scope.dart';
import '../theme.dart';
import 'local_capabilities_section.dart';
import 'settings_panel.dart';
import 'skill_inspector.dart';
import 'toast.dart';

/// 技能库面板（设置在「技能」标签页里）。
///
/// 一条技能就是一套做法（SOP）：库是全局的、所有 bot 共享，
/// 主控按任务挑相关的几条注入，而不是把整个库塞进每个 bot 的提示词。
///
/// 支持三种录入方式：
///   · 手填（标题 + 一句话说明 + 做法）
///   · 从本机按需扫描并勾选导入
///   · 导入 `SKILL.md`（带 frontmatter 的 markdown，解析在服务端做，
///     保证导入和手填走同一套规范化）
class SkillsLibrarySection extends StatefulWidget {
  const SkillsLibrarySection({super.key});

  @override
  State<SkillsLibrarySection> createState() => _SkillsLibrarySectionState();
}

class _SkillsLibrarySectionState extends State<SkillsLibrarySection> {
  final _search = TextEditingController();
  final _searchFocus = FocusNode();
  String _query = '';
  bool _loading = true;
  bool? _enabled;
  final _pending = <String>{};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _load();
    });
  }

  Future<void> _load() async {
    final state = AppScope.read(context);
    if (!_loading) setState(() => _loading = true);
    await state.loadSkills();
    if (mounted) setState(() => _loading = false);
  }

  @override
  void dispose() {
    _searchFocus.dispose();
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final all = state.skills;
    final list = all
        .where(
          (skill) =>
              (_enabled == null || _enabled == skill.enabled) &&
              skill.matches(_query),
        )
        .toList();
    final active = all.where((s) => s.enabled).length;
    final strings = L10n.s(context);

    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.sparkles,
            title: strings.t('settings.library'),
            actions: [
              LocalCapabilitiesSection(
                kind: 'skill',
                title: strings.t('skills.title'),
              ),
              Tooltip(
                message: strings.t('skills.importTooltip'),
                child: SettingsAction(
                  icon: LucideIcons.upload,
                  label: strings.t('skills.importFile'),
                  onPressed: () => _importFiles(context, state),
                ),
              ),
              if (!state.skillsLoaded || all.isNotEmpty)
                SettingsAction(
                  icon: LucideIcons.plus,
                  label: strings.t('skills.new'),
                  onPressed: () => _inspect(state, edit: true),
                  primary: true,
                ),
            ],
          ),
          const SizedBox(height: 16),
          if (!state.skillsLoaded && _loading)
            const Center(child: CircularProgressIndicator(strokeWidth: 2))
          else if (!state.skillsLoaded)
            Wrap(
              spacing: 12,
              runSpacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(strings.t('skills.loadFailed')),
                SettingsAction(
                  icon: LucideIcons.refreshCw,
                  label: strings.t('common.retry'),
                  onPressed: _load,
                ),
              ],
            )
          else if (all.isEmpty)
            _EmptyHint(onAdd: () => _inspect(state, edit: true))
          else ...[
            _toolbar(strings, all.length, active),
            const SizedBox(height: 12),
            if (list.isEmpty) _emptyFilter(strings),
            for (final skill in list)
              _SkillRow(
                key: ValueKey(skill.id),
                skill: skill,
                busy: _pending.contains(skill.id),
                onView: () => _inspect(state, skill: skill),
                onEdit: () => _inspect(state, skill: skill, edit: true),
                onToggle: (v) => _toggle(state, skill, v),
                onDelete: () => _confirmDelete(context, state, skill),
              ),
          ],
        ],
      ),
    );
  }

  void _clearSearch({bool clearFilter = false}) {
    _search.clear();
    setState(() {
      if (clearFilter) _enabled = null;
      _query = '';
    });
    _searchFocus.requestFocus();
  }

  Widget _toolbar(AppStrings s, int total, int enabled) {
    final filters = Wrap(
      spacing: 6,
      runSpacing: 6,
      children: [
        for (final (value, label, count) in [
          (null, 'conn.filter.all', total),
          (true, 'conn.enabled', enabled),
          (false, 'conn.disabled', total - enabled),
        ])
          SettingsFilterChip(
            label: '${s.t(label)} $count',
            selected: value == _enabled,
            onTap: () => setState(() => _enabled = value),
          ),
      ],
    );
    return LayoutBuilder(
      builder: (context, box) {
        final wide =
            box.maxWidth >=
            620 * MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
        final field = TextField(
          controller: _search,
          focusNode: _searchFocus,
          style: const TextStyle(fontSize: PB.fsBase),
          onChanged: (v) => setState(() => _query = v),
          decoration: InputDecoration(
            isDense: true,
            prefixIcon: const Icon(LucideIcons.search, size: 17),
            hintText: s.tf('skills.searchHint', {'n': total}),
            suffixIcon: _query.isEmpty
                ? null
                : IconButton(
                    tooltip: s.t('conn.clearSearch'),
                    onPressed: _clearSearch,
                    icon: const Icon(LucideIcons.x, size: 17),
                  ),
          ),
        );
        if (wide)
          return Row(
            spacing: 14,
            children: [
              Expanded(child: field),
              filters,
            ],
          );
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 12,
          children: [field, filters],
        );
      },
    );
  }

  Widget _emptyFilter(AppStrings s) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 18),
        child: Column(
          children: [
            Text(
              _query.trim().isEmpty
                  ? s.t('skills.noFilterResults')
                  : s.tf('skills.noMatch', {'query': _query}),
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
            ),
            TextButton(
              onPressed: () => _clearSearch(clearFilter: true),
              child: Text(s.t('skills.clearFilters')),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _inspect(
    AppState state, {
    LibrarySkill? skill,
    bool edit = false,
  }) async {
    final saved = await showDialog<bool>(
      context: context,
      builder: (_) => SkillInspector(state: state, skill: skill, edit: edit),
    );
    if (saved == true && mounted) {
      toast(
        context,
        L10n.s(context).t('common.saved'),
        kind: ToastKind.success,
      );
    }
  }

  Future<void> _toggle(AppState state, LibrarySkill skill, bool enabled) async {
    if (_pending.contains(skill.id)) return;
    setState(() => _pending.add(skill.id));
    final error = await state.updateSkill(skill.id, enabled: enabled);
    if (!mounted) return;
    setState(() => _pending.remove(skill.id));
    if (error != null) toast(context, error, kind: ToastKind.error);
  }

  Future<void> _confirmDelete(
    BuildContext context,
    AppState state,
    LibrarySkill skill,
  ) async {
    final server = state.api;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: PB.bgElevated,
        title: Text(
          L10n.s(ctx).t('skills.deleteTitle'),
          style: const TextStyle(fontSize: PB.fsLg),
        ),
        content: Text(
          L10n.s(ctx).tf('skills.deleteBody', {'title': skill.title}),
          style: TextStyle(
            fontSize: PB.fsSm,
            color: PB.textSecondary,
            height: 1.6,
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(L10n.s(ctx).t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(backgroundColor: PB.danger),
            child: Text(L10n.s(ctx).t('common.delete')),
          ),
        ],
      ),
    );
    if (ok != true || !context.mounted) return;
    if (!identical(state.api, server)) {
      toast(
        context,
        L10n.s(context).t('conn.serverSwitched'),
        kind: ToastKind.error,
      );
      return;
    }
    final err = await state.removeSkill(skill.id);
    if (err != null && context.mounted)
      toast(context, err, kind: ToastKind.error);
  }

  /// 导入 SKILL.md：读文本 → 交给服务端解析（规则只有一份）
  Future<void> _importFiles(BuildContext context, AppState state) async {
    final server = state.api;
    final picked = await _pickMarkdownFiles();
    if (picked == null || picked.isEmpty) return;
    if (!context.mounted) return;
    if (!identical(server, state.api)) {
      toast(
        context,
        L10n.s(context).t('conn.serverSwitched'),
        kind: ToastKind.error,
      );
      return;
    }

    final res = await state.importSkillFiles(picked);
    if (!context.mounted) return;
    final strings = L10n.s(context);
    final lines = <String>[];
    if (res.imported > 0) {
      lines.add(strings.tf('skills.importedCount', {'n': res.imported}));
    }
    if (res.skipped.isNotEmpty) {
      lines.add(strings.tf('skills.skippedCount', {'n': res.skipped.length}));
      lines.addAll(res.skipped.take(6));
    }
    toast(
      context,
      lines.isEmpty ? strings.t('skills.nothingToImport') : lines.join('\n'),
    );
  }
}

/// 让用户选 markdown 文件并读出内容。
///
/// 之所以在这里落地而不是放 app_state：读文件是界面动作，
/// 状态层只该关心"拿到内容之后怎么存"。
Future<List<({String name, String text})>?> _pickMarkdownFiles() async {
  try {
    final result = await FilePicker.platform.pickFiles(
      allowMultiple: true,
      type: FileType.custom,
      allowedExtensions: const ['md', 'markdown', 'txt'],
      withData: true,
    );
    if (result == null || result.files.isEmpty) return null;
    final out = <({String name, String text})>[];
    for (final f in result.files) {
      final bytes = f.bytes;
      if (bytes == null) continue;
      // 统一按 UTF-8 读；带 BOM 的会在服务端解析时去掉
      out.add((name: f.name, text: utf8.decode(bytes, allowMalformed: true)));
    }
    return out;
  } catch (_) {
    return null;
  }
}

/// 库是空的时给个明确的下一步
class _EmptyHint extends StatelessWidget {
  const _EmptyHint({required this.onAdd});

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
            strings.t('skills.empty'),
            style: TextStyle(fontSize: PB.fsBase, color: PB.textSecondary),
          ),
          const SizedBox(height: 6),
          Text(
            strings.t('skills.emptyBody'),
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: PB.fsXs,
              color: PB.textTertiary,
              height: 1.7,
            ),
          ),
          const SizedBox(height: 14),
          SettingsAction(
            icon: LucideIcons.plus,
            label: strings.t('skills.createFirst'),
            onPressed: onAdd,
            primary: true,
          ),
        ],
      ),
    );
  }
}

/// 常用操作始终可见。只有点开技能时才解析完整的 Markdown 正文。
class _SkillRow extends StatelessWidget {
  const _SkillRow({
    super.key,
    required this.skill,
    required this.busy,
    required this.onView,
    required this.onEdit,
    required this.onToggle,
    required this.onDelete,
  });

  final LibrarySkill skill;
  final bool busy;
  final VoidCallback onView;
  final VoidCallback onEdit;
  final ValueChanged<bool> onToggle;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final title = Text(
      skill.title,
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        fontSize: PB.fsLg,
        fontWeight: FontWeight.w600,
        color: skill.enabled ? PB.textPrimary : PB.textTertiary,
      ),
    );
    final toggle = Tooltip(
      message: s.tf(skill.enabled ? 'skills.disable' : 'skills.enable', {
        'title': skill.title,
      }),
      child: Switch(value: skill.enabled, onChanged: busy ? null : onToggle),
    );
    final actions = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        IconButton(
          tooltip: s.t('skills.details'),
          onPressed: busy ? null : onView,
          icon: const Icon(LucideIcons.eye, size: 16),
        ),
        IconButton(
          tooltip: s.t('common.edit'),
          onPressed: busy ? null : onEdit,
          icon: const Icon(LucideIcons.pencil, size: 16),
        ),
        IconButton(
          tooltip: s.t('common.delete'),
          onPressed: busy ? null : onDelete,
          icon: const Icon(LucideIcons.trash2, size: 16),
        ),
      ],
    );
    final description = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        title,
        if (skill.summary.isNotEmpty) ...[
          const SizedBox(height: 3),
          Text(
            skill.summary,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: PB.fsSm,
              color: PB.textTertiary,
              height: 1.6,
            ),
          ),
        ],
      ],
    );
    final tags = Wrap(
      spacing: 5,
      runSpacing: 5,
      children: [
        for (final tag in skill.tags.take(3)) _Tag(text: tag),
        if (skill.tags.length > 3) _Tag(text: '+${skill.tags.length - 3}'),
      ],
    );
    return DecoratedBox(
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: PB.borderTertiary)),
      ),
      child: InkWell(
        onTap: busy ? null : onView,
        borderRadius: BorderRadius.circular(PB.rLg),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 12, horizontal: 4),
          child: LayoutBuilder(
            builder: (context, box) {
              if (box.maxWidth < 440) {
                return Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 6,
                  children: [
                    Row(
                      children: [
                        Expanded(child: description),
                        toggle,
                      ],
                    ),
                    Row(
                      children: [
                        Expanded(child: tags),
                        actions,
                      ],
                    ),
                  ],
                );
              }
              return Row(
                spacing: 14,
                children: [
                  Icon(
                    LucideIcons.bookOpen,
                    size: 19,
                    color: skill.enabled
                        ? PB.colors(context).accentBright
                        : PB.textQuaternary,
                  ),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        description,
                        if (skill.tags.isNotEmpty) ...[
                          const SizedBox(height: 6),
                          tags,
                        ],
                      ],
                    ),
                  ),
                  toggle,
                  actions,
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}

class _Tag extends StatelessWidget {
  const _Tag({required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
      decoration: BoxDecoration(
        color: PB.bgActive,
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(
        text,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
      ),
    );
  }
}
