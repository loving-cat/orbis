/// 经验编辑与「转为技能」共用对话框（看板折叠条与设置页经验中心复用）。
///
/// ## 设计边界
///
/// - 编辑经验走 `PATCH /api/lessons/:id`，不改动 `app_state.dart`；
/// - 转为技能走既有 `state.addSkill(...)`（`POST /api/skills`），可选同时归档原经验；
/// - 无证据的候选在「保存并采纳」时只保存文本修改、不绕过服务端 fail-closed 强切 `active`。
library;

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../theme.dart';
import 'toast.dart';

/// 更新经验文案（可选同时切换状态）。成功返回 `null`，失败返回人话错误。
Future<String?> updateLessonContent(
  AppState state,
  LibraryLesson lesson, {
  required String cue,
  required String body,
  String? status,
}) async {
  final api = state.api;
  if (api == null) return '未连接服务端';
  try {
    await api.patch('/api/lessons/${Uri.encodeComponent(lesson.id)}', {
      'cue': cue.trim(),
      'lesson': body.trim(),
      if (status != null) 'status': status,
    });
    await state.loadLessons();
    return null;
  } catch (err) {
    await state.loadLessons();
    return lessonError(err);
  }
}

/// 编辑经验对话框。`adoptOnSave` 为 `true` 且该条有证据时保存后直接切为 `active`。
Future<bool> showLessonEditDialog(
  BuildContext context,
  AppState state,
  LibraryLesson lesson, {
  bool adoptOnSave = false,
}) async {
  final saved = await showDialog<bool>(
    context: context,
    builder: (_) => _LessonEditDialog(
      state: state,
      lesson: lesson,
      adoptOnSave: adoptOnSave,
    ),
  );
  return saved == true;
}

class _LessonEditDialog extends StatefulWidget {
  const _LessonEditDialog({
    required this.state,
    required this.lesson,
    required this.adoptOnSave,
  });

  final AppState state;
  final LibraryLesson lesson;
  final bool adoptOnSave;

  @override
  State<_LessonEditDialog> createState() => _LessonEditDialogState();
}

class _LessonEditDialogState extends State<_LessonEditDialog> {
  late final TextEditingController _cueCtrl = TextEditingController(text: widget.lesson.cue);
  late final TextEditingController _bodyCtrl = TextEditingController(text: widget.lesson.lesson);
  bool _saving = false;

  bool get _hasEvidence => widget.lesson.evidence.any((e) => e.quote.trim().isNotEmpty);
  bool get _willEnable => widget.adoptOnSave && !widget.lesson.isActive && _hasEvidence;

  @override
  void dispose() {
    _cueCtrl.dispose();
    _bodyCtrl.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    setState(() => _saving = true);
    final s = L10n.s(context);
    final err = await updateLessonContent(
      widget.state,
      widget.lesson,
      cue: _cueCtrl.text,
      body: _bodyCtrl.text,
      status: _willEnable ? 'active' : null,
    );
    if (!mounted) return;
    if (err != null) {
      setState(() => _saving = false);
      toast(context, isGoneError(err) ? s.t('lesson.gone') : err);
      return;
    }
    Navigator.pop(context, true);
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final canSubmit = !_saving && _cueCtrl.text.trim().isNotEmpty && _bodyCtrl.text.trim().isNotEmpty;
    return AlertDialog(
      backgroundColor: PB.bgElevated,
      title: Row(
        children: [
          Icon(LucideIcons.pencil, size: 16, color: PB.colors(context).accentBright),
          const SizedBox(width: 8),
          Text(s.t('lesson.editTitle'), style: const TextStyle(fontSize: PB.fsLg)),
        ],
      ),
      content: SizedBox(
        width: 440,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            TextField(
              key: const ValueKey('lesson-edit-cue'),
              controller: _cueCtrl,
              maxLines: 2,
              minLines: 1,
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(labelText: s.t('lesson.cueLabel')),
            ),
            const SizedBox(height: 12),
            TextField(
              key: const ValueKey('lesson-edit-body'),
              controller: _bodyCtrl,
              maxLines: 5,
              minLines: 2,
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(labelText: s.t('lesson.bodyLabel')),
            ),
            if (widget.adoptOnSave && !widget.lesson.isActive && !_hasEvidence) ...[
              const SizedBox(height: 8),
              Text('这条没有证据原话，保存后仍留在待确认', style: TextStyle(fontSize: PB.fsXs, color: PB.warn)),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: _saving ? null : () => Navigator.pop(context, false),
          child: Text(s.t('common.cancel')),
        ),
        FilledButton(
          key: const ValueKey('lesson-edit-submit'),
          onPressed: canSubmit ? _submit : null,
          child: Text(_willEnable ? s.t('lesson.saveAndEnable') : s.t('common.save')),
        ),
      ],
    );
  }
}

/// 一键把已启用经验晋升为全局技能（可选同时归档原经验，默认勾选）。
Future<bool> showPromoteLessonToSkillDialog(
  BuildContext context,
  AppState state,
  LibraryLesson lesson,
) async {
  final saved = await showDialog<bool>(
    context: context,
    builder: (_) => _PromoteLessonDialog(state: state, lesson: lesson),
  );
  if (saved == true && context.mounted) toast(context, L10n.s(context).t('lesson.promoteDone'));
  return saved == true;
}

class _PromoteLessonDialog extends StatefulWidget {
  const _PromoteLessonDialog({required this.state, required this.lesson});

  final AppState state;
  final LibraryLesson lesson;

  @override
  State<_PromoteLessonDialog> createState() => _PromoteLessonDialogState();
}

class _PromoteLessonDialogState extends State<_PromoteLessonDialog> {
  late final TextEditingController _titleCtrl = TextEditingController(text: widget.lesson.cue);
  late final TextEditingController _summaryCtrl = TextEditingController(
    text: widget.lesson.dept.isEmpty ? widget.lesson.cue : '${widget.lesson.dept} · ${widget.lesson.cue}',
  );
  late final TextEditingController _howtoCtrl = TextEditingController(text: widget.lesson.lesson);
  bool _archiveSource = true;
  bool _saving = false;

  @override
  void dispose() {
    _titleCtrl.dispose();
    _summaryCtrl.dispose();
    _howtoCtrl.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    setState(() => _saving = true);
    final err = await widget.state.addSkill(
      title: _titleCtrl.text.trim(),
      summary: _summaryCtrl.text.trim(),
      howto: _howtoCtrl.text.trim(),
      tags: widget.lesson.dept.isEmpty ? const [] : [widget.lesson.dept],
    );
    if (err != null) {
      if (!mounted) return;
      setState(() => _saving = false);
      toast(context, err);
      return;
    }
    if (_archiveSource) {
      await widget.state.setLessonStatus(widget.lesson.id, 'archived');
    }
    if (!mounted) return;
    Navigator.pop(context, true);
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final canSubmit = !_saving && _titleCtrl.text.trim().isNotEmpty && _howtoCtrl.text.trim().isNotEmpty;
    return AlertDialog(
      backgroundColor: PB.bgElevated,
      title: Row(
        children: [
          Icon(LucideIcons.arrowUpRight, size: 16, color: PB.colors(context).accentBright),
          const SizedBox(width: 8),
          Text(s.t('lesson.promoteTitle'), style: const TextStyle(fontSize: PB.fsLg)),
        ],
      ),
      content: SizedBox(
        width: 440,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            TextField(
              key: const ValueKey('lesson-promote-title'),
              controller: _titleCtrl,
              onChanged: (_) => setState(() {}),
              decoration: const InputDecoration(labelText: '技能名称'),
            ),
            const SizedBox(height: 10),
            TextField(
              key: const ValueKey('lesson-promote-summary'),
              controller: _summaryCtrl,
              decoration: const InputDecoration(labelText: '一句话简介'),
            ),
            const SizedBox(height: 10),
            TextField(
              key: const ValueKey('lesson-promote-howto'),
              controller: _howtoCtrl,
              maxLines: 5,
              minLines: 2,
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(labelText: s.t('lesson.bodyLabel')),
            ),
            const SizedBox(height: 6),
            CheckboxListTile(
              key: const ValueKey('lesson-promote-archive'),
              value: _archiveSource,
              onChanged: _saving ? null : (v) => setState(() => _archiveSource = v ?? true),
              contentPadding: EdgeInsets.zero,
              controlAffinity: ListTileControlAffinity.leading,
              dense: true,
              title: Text(s.t('lesson.promoteArchive'), style: TextStyle(fontSize: PB.fsXs, color: PB.textSecondary)),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: _saving ? null : () => Navigator.pop(context, false),
          child: Text(s.t('common.cancel')),
        ),
        FilledButton(
          key: const ValueKey('lesson-promote-submit'),
          onPressed: canSubmit ? _submit : null,
          child: Text(s.t('lesson.promoteSkill')),
        ),
      ],
    );
  }
}
