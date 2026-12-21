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
  final s = L10n.s(context);
  final cueCtrl = TextEditingController(text: lesson.cue);
  final bodyCtrl = TextEditingController(text: lesson.lesson);
  final hasEvidence = lesson.evidence.any((e) => e.quote.trim().isNotEmpty);
  final willEnable = adoptOnSave && !lesson.isActive && hasEvidence;
  var saving = false;

  try {
    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setState) {
          final canSubmit =
              !saving &&
              cueCtrl.text.trim().isNotEmpty &&
              bodyCtrl.text.trim().isNotEmpty;
          return AlertDialog(
            backgroundColor: PB.bgElevated,
            title: Row(
              children: [
                Icon(LucideIcons.pencil, size: 16, color: PB.colors(ctx).accentBright),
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
                    controller: cueCtrl,
                    maxLines: 2,
                    minLines: 1,
                    onChanged: (_) => setState(() {}),
                    decoration: InputDecoration(labelText: s.t('lesson.cueLabel')),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    key: const ValueKey('lesson-edit-body'),
                    controller: bodyCtrl,
                    maxLines: 5,
                    minLines: 2,
                    onChanged: (_) => setState(() {}),
                    decoration: InputDecoration(labelText: s.t('lesson.bodyLabel')),
                  ),
                  if (adoptOnSave && !lesson.isActive && !hasEvidence) ...[
                    const SizedBox(height: 8),
                    Text(
                      '这条没有证据原话，保存后仍留在待确认',
                      style: TextStyle(fontSize: PB.fsXs, color: PB.warn),
                    ),
                  ],
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: saving ? null : () => Navigator.pop(ctx, false),
                child: Text(s.t('common.cancel')),
              ),
              FilledButton(
                key: const ValueKey('lesson-edit-submit'),
                onPressed: canSubmit
                    ? () async {
                        setState(() => saving = true);
                        final err = await updateLessonContent(
                          state,
                          lesson,
                          cue: cueCtrl.text,
                          body: bodyCtrl.text,
                          status: willEnable ? 'active' : null,
                        );
                        if (!ctx.mounted) return;
                        if (err != null) {
                          setState(() => saving = false);
                          toast(ctx, isGoneError(err) ? s.t('lesson.gone') : err);
                          return;
                        }
                        Navigator.pop(ctx, true);
                      }
                    : null,
                child: Text(willEnable ? s.t('lesson.saveAndEnable') : s.t('common.save')),
              ),
            ],
          );
        },
      ),
    );
    return saved == true;
  } finally {
    cueCtrl.dispose();
    bodyCtrl.dispose();
  }
}

/// 一键把已启用经验晋升为全局技能（可选同时归档原经验，默认勾选）。
Future<bool> showPromoteLessonToSkillDialog(
  BuildContext context,
  AppState state,
  LibraryLesson lesson,
) async {
  final s = L10n.s(context);
  final titleCtrl = TextEditingController(text: lesson.cue);
  final summaryCtrl = TextEditingController(
    text: lesson.dept.isEmpty ? lesson.cue : '${lesson.dept} · ${lesson.cue}',
  );
  final howtoCtrl = TextEditingController(text: lesson.lesson);
  var archiveSource = true;
  var saving = false;

  try {
    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setState) {
          final canSubmit =
              !saving &&
              titleCtrl.text.trim().isNotEmpty &&
              howtoCtrl.text.trim().isNotEmpty;
          return AlertDialog(
            backgroundColor: PB.bgElevated,
            title: Row(
              children: [
                Icon(LucideIcons.arrowUpRight, size: 16, color: PB.colors(ctx).accentBright),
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
                    controller: titleCtrl,
                    onChanged: (_) => setState(() {}),
                    decoration: const InputDecoration(labelText: '技能名称'),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    key: const ValueKey('lesson-promote-summary'),
                    controller: summaryCtrl,
                    decoration: const InputDecoration(labelText: '一句话简介'),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    key: const ValueKey('lesson-promote-howto'),
                    controller: howtoCtrl,
                    maxLines: 5,
                    minLines: 2,
                    onChanged: (_) => setState(() {}),
                    decoration: InputDecoration(labelText: s.t('lesson.bodyLabel')),
                  ),
                  const SizedBox(height: 6),
                  CheckboxListTile(
                    key: const ValueKey('lesson-promote-archive'),
                    value: archiveSource,
                    onChanged: saving
                        ? null
                        : (v) => setState(() => archiveSource = v ?? true),
                    contentPadding: EdgeInsets.zero,
                    controlAffinity: ListTileControlAffinity.leading,
                    dense: true,
                    title: Text(
                      s.t('lesson.promoteArchive'),
                      style: TextStyle(fontSize: PB.fsXs, color: PB.textSecondary),
                    ),
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: saving ? null : () => Navigator.pop(ctx, false),
                child: Text(s.t('common.cancel')),
              ),
              FilledButton(
                key: const ValueKey('lesson-promote-submit'),
                onPressed: canSubmit
                    ? () async {
                        setState(() => saving = true);
                        final err = await state.addSkill(
                          title: titleCtrl.text.trim(),
                          summary: summaryCtrl.text.trim(),
                          howto: howtoCtrl.text.trim(),
                          tags: lesson.dept.isEmpty ? const [] : [lesson.dept],
                        );
                        if (err != null) {
                          if (!ctx.mounted) return;
                          setState(() => saving = false);
                          toast(ctx, err);
                          return;
                        }
                        if (archiveSource) {
                          await state.setLessonStatus(lesson.id, 'archived');
                        }
                        if (!ctx.mounted) return;
                        Navigator.pop(ctx, true);
                      }
                    : null,
                child: Text(s.t('lesson.promoteSkill')),
              ),
            ],
          );
        },
      ),
    );
    if (saved == true && context.mounted) toast(context, s.t('lesson.promoteDone'));
    return saved == true;
  } finally {
    titleCtrl.dispose();
    summaryCtrl.dispose();
    howtoCtrl.dispose();
  }
}
