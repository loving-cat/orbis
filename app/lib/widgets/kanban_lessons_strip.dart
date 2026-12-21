/// 任务看板顶部的待确认经验折叠审阅条（默认收起为 1 行，0 条时占 0 像素）。
///
/// 以前候选经验会铺在每个 bot 的右侧栏里造成重复打扰；现在统一收口到看板顶部，
/// 不挡四列任务，点开后可一键采纳、编辑后采纳、单条忽略或全部忽略。
library;

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../theme.dart';
import 'lesson_actions_dialog.dart';
import 'toast.dart';

class KanbanLessonsStrip extends StatefulWidget {
  const KanbanLessonsStrip({super.key, required this.state});

  final AppState state;

  @override
  State<KanbanLessonsStrip> createState() => _KanbanLessonsStripState();
}

class _KanbanLessonsStripState extends State<KanbanLessonsStrip> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return ListenableBuilder(
      listenable: widget.state,
      builder: (context, _) {
        final candidates = widget.state.lessons
            .where((l) => l.isCandidate)
            .toList(growable: false);
        if (candidates.isEmpty) return const SizedBox.shrink();

        return Container(
          margin: const EdgeInsets.fromLTRB(10, 2, 10, 6),
          decoration: BoxDecoration(
            color: PB.bgBubble,
            borderRadius: BorderRadius.circular(PB.rXl),
            border: Border.all(color: PB.borderSecondary),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              InkWell(
                key: const ValueKey('kanban-lessons-toggle'),
                borderRadius: BorderRadius.circular(PB.rXl),
                onTap: () => setState(() => _expanded = !_expanded),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                  child: Row(
                    children: [
                      Icon(LucideIcons.sparkles, size: 13, color: PB.accent),
                      const SizedBox(width: 7),
                      Text(
                        s.tf('lesson.kanbanToggle', {'n': candidates.length}),
                        style: TextStyle(
                          fontSize: PB.fsXs,
                          fontWeight: FontWeight.w600,
                          color: PB.textPrimary,
                        ),
                      ),
                      const Spacer(),
                      if (_expanded && candidates.length > 1)
                        TextButton(
                          key: const ValueKey('kanban-lessons-ignore-all'),
                          onPressed: () async {
                            for (final item in candidates) {
                              await widget.state.rejectLesson(item.id);
                            }
                          },
                          style: TextButton.styleFrom(
                            minimumSize: const Size(0, 24),
                            padding: const EdgeInsets.symmetric(horizontal: 8),
                          ),
                          child: Text(
                            s.t('lesson.ignoreAll'),
                            style: TextStyle(fontSize: PB.fsXxs, color: PB.textTertiary),
                          ),
                        ),
                      Text(
                        s.t(_expanded ? 'lesson.kanbanCollapse' : 'lesson.kanbanExpand'),
                        style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
                      ),
                      const SizedBox(width: 4),
                      Icon(
                        _expanded ? LucideIcons.chevronUp : LucideIcons.chevronDown,
                        size: 14,
                        color: PB.textTertiary,
                      ),
                    ],
                  ),
                ),
              ),
              if (_expanded)
                ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 240),
                  child: ListView.separated(
                    shrinkWrap: true,
                    padding: const EdgeInsets.fromLTRB(10, 0, 10, 10),
                    itemCount: candidates.length,
                    separatorBuilder: (_, _) => const SizedBox(height: 6),
                    itemBuilder: (context, index) => _CandidateCard(
                      state: widget.state,
                      lesson: candidates[index],
                    ),
                  ),
                ),
            ],
          ),
        );
      },
    );
  }
}

class _CandidateCard extends StatelessWidget {
  const _CandidateCard({required this.state, required this.lesson});

  final AppState state;
  final LibraryLesson lesson;

  bool get _hasEvidence => lesson.evidence.any((e) => e.quote.trim().isNotEmpty);

  String get _quote {
    for (final e in lesson.evidence) {
      final q = e.quote.trim();
      if (q.isNotEmpty) return q;
    }
    return '';
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return Container(
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 6),
      decoration: BoxDecoration(
        color: PB.bgElevated,
        borderRadius: BorderRadius.circular(PB.rLg),
        border: Border.all(color: PB.borderTertiary),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (lesson.dept.isNotEmpty)
                Container(
                  margin: const EdgeInsets.only(right: 6, top: 1),
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                  decoration: BoxDecoration(
                    color: PB.colors(context).accentSoft,
                    borderRadius: BorderRadius.circular(PB.rFull),
                  ),
                  child: Text(
                    lesson.dept,
                    style: TextStyle(fontSize: PB.fsXxs, color: PB.colors(context).link),
                  ),
                ),
              Expanded(
                child: Text(
                  lesson.cue,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: PB.fsXs,
                    fontWeight: FontWeight.w600,
                    color: PB.textPrimary,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 3),
          Text(
            lesson.lesson,
            maxLines: 3,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: PB.fsXs, color: PB.textSecondary),
          ),
          const SizedBox(height: 3),
          if (_hasEvidence)
            Text(
              '证据：「$_quote」',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: PB.fsXxs, color: PB.textTertiary),
            )
          else
            Text(
              '这条没有证据原话，暂不能采纳',
              style: TextStyle(fontSize: PB.fsXxs, color: PB.warn),
            ),
          const SizedBox(height: 6),
          Row(
            children: [
              FilledButton(
                onPressed: _hasEvidence
                    ? () async {
                        final err = await state.setLessonStatus(lesson.id, 'active');
                        if (context.mounted) toast(context, err ?? '已采纳，下轮起生效');
                      }
                    : null,
                style: FilledButton.styleFrom(
                  minimumSize: const Size(0, 26),
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  textStyle: TextStyle(fontSize: PB.fsXs),
                ),
                child: const Text('一键采纳'),
              ),
              const SizedBox(width: 6),
              TextButton(
                onPressed: () =>
                    showLessonEditDialog(context, state, lesson, adoptOnSave: true),
                style: TextButton.styleFrom(
                  minimumSize: const Size(0, 26),
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                ),
                child: Text(
                  s.t('lesson.edit'),
                  style: TextStyle(fontSize: PB.fsXs, color: PB.textSecondary),
                ),
              ),
              TextButton(
                onPressed: () async {
                  final err = await state.rejectLesson(lesson.id);
                  if (context.mounted) toast(context, err ?? '已忽略');
                },
                style: TextButton.styleFrom(
                  minimumSize: const Size(0, 26),
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                ),
                child: Text(
                  '忽略',
                  style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
