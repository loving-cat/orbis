import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_list_toolbar.dart';
import 'settings_style.dart';
import 'lesson_actions_dialog.dart';
import 'settings_panel.dart';
import 'toast.dart';

/// 经验中心的筛选、查阅和采纳操作。
///
/// 经验是**从实际执行里长出来的**：群聊收尾后自动复盘，产出候选；
/// 用户点「启用」之后才会进主控的提示词。
///
/// 为什么要人点一下：复盘是模型写的，它会写歪。一条写歪的经验直接影响
/// 下一个任务，就是把错误做法固化下来。所以界面上要能看清：
///   · 它说的是什么情境（cue）
///   · 下次具体怎么做（lesson）
///   · 凭什么是它说的（evidence 原话）
/// 然后由人决定要不要让它生效。
class LessonsSection extends StatefulWidget {
  const LessonsSection({super.key});

  @override
  State<LessonsSection> createState() => _LessonsSectionState();
}

enum _Filter { candidate, active, all }

class _LessonsSectionState extends State<LessonsSection> {
  _Filter _filter = _Filter.candidate;
  final _search = TextEditingController();
  final _focus = FocusNode();

  @override
  void dispose() {
    _search.dispose();
    _focus.dispose();
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) AppScope.read(context).loadLessons();
    });
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final state = AppScope.of(context);
    final all = state.lessons;
    final candidates = all.where((l) => l.isCandidate).length;
    final active = all.where((l) => l.isActive).length;
    // 「稳定」徽章只挂在 active 上，所以这里不排序：候选列表的先后顺序保持服务端原序
    // （曾经按「推荐启用」排序，但那个条件对候选永远是 false —— 见 models.dart 的注释）。
    final query = _search.text.trim().toLowerCase();
    final filtered = switch (_filter) {
      _Filter.candidate => all.where((l) => l.isCandidate),
      _Filter.active => all.where((l) => l.isActive),
      _Filter.all => all,
    };
    bool matches(String text) => text.toLowerCase().contains(query);
    final list = filtered
        .where(
          (l) =>
              query.isEmpty ||
              matches(l.cue) ||
              matches(l.lesson) ||
              matches(l.dept) ||
              l.evidence.any((e) => matches(e.quote)),
        )
        .toList();

    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.lightbulb,
            title: strings.t('settings.nav.lessons'),
            subtitle: strings.t('lesson.intro'),
          ),
          const SizedBox(height: 16),
          _filters(candidates, active),
          const SizedBox(height: 10),
          if (!state.lessonsLoaded)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 18),
              child: Center(
                child: SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              ),
            )
          else if (list.isEmpty)
            if (query.isNotEmpty)
              Text(
                strings.t('lesson.noMatch'),
                style: Theme.of(context).textTheme.bodySmall,
              )
            else
              _emptyHint(candidates, active)
          else
            for (final lesson in list) _lessonRow(context, state, lesson),
        ],
      ),
    );
  }

  Widget _filters(int candidates, int active) {
    Widget chip(_Filter f, String label) => SettingsFilterChip(
      label: label,
      selected: _filter == f,
      onTap: () => setState(() => _filter = f),
    );

    final strings = L10n.s(context);
    final filters = Wrap(
      runSpacing: 8,
      spacing: 8,
      children: [
        chip(
          _Filter.candidate,
          strings.tf('lesson.candidateCount', {'n': candidates}),
        ),
        chip(_Filter.active, strings.tf('lesson.activeCount', {'n': active})),
        chip(_Filter.all, strings.t('lesson.all')),
      ],
    );
    return SettingsListToolbar(
      controller: _search,
      focus: _focus,
      hint: strings.t('lesson.search'),
      onChanged: (_) => setState(() {}),
      trailing: filters,
    );
  }

  Widget _emptyHint(int candidates, int active) {
    final strings = L10n.s(context);
    final text = switch (_filter) {
      _Filter.candidate =>
        candidates == 0
            ? strings.t('lesson.emptyCandidates')
            : strings.t('lesson.noCandidates'),
      _Filter.active =>
        active == 0
            ? strings.t('lesson.emptyActive')
            : strings.t('lesson.noActive'),
      _Filter.all => strings.t('lesson.emptyAll'),
    };
    return Text(text, style: Theme.of(context).textTheme.bodySmall);
  }

  Future<void> _confirmDelete(AppState state, LibraryLesson lesson) async {
    final strings = L10n.s(context);
    final server = state.api;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: PB.bgElevated,
        title: Text(
          strings.t('lesson.deleteTitle'),
          style: const TextStyle(fontSize: PB.fsLg),
        ),
        content: Text(
          strings.tf('lesson.deleteBody', {'cue': lesson.cue}),
          style: TextStyle(
            fontSize: PB.fsSm,
            color: PB.textSecondary,
            height: 1.6,
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(strings.t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(backgroundColor: PB.danger),
            child: Text(strings.t('lesson.delete')),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    if (!identical(server, state.api))
      return _showError(strings.t('conn.serverSwitched'));
    final err = await state.removeLesson(lesson.id);
    if (err != null && mounted) _showError(err);
  }

  /// 操作失败时的文案：列表可能已经过期（这条被别处删了），
  /// 直接甩“经验不存在”用户看不懂，也以为自己点错了。
  void _showError(String err) {
    if (!mounted) return;
    // 按错误码判断，不靠中文子串：服务端语言可能与界面语言不同。
    toast(context, isGoneError(err) ? L10n.s(context).t('lesson.gone') : err);
  }

  /// 候选卡上“启用后会动到谁”的提示（蒸馏器建议的边还没生效，只做透明化）
  ///
  /// 判定必须和 `server/src/store.js` 的物化条件**一致**：目标已删、已不是 active、
  /// 或大不了 cue 的，启用时会被静默跳过 —— 那这里就不能给一个会真的发生的样子。
  List<String> pendingEdgeNotes(AppState state, LibraryLesson lesson) {
    if (lesson.pendingEdges.isEmpty) return const [];
    final byId = {for (final l in state.lessons) l.id: l};
    final strings = L10n.s(context);
    return lesson.pendingEdges.map((edge) {
      final target = byId[edge.to];
      if (target == null || !target.isActive || target.cue.isEmpty) {
        return strings.t('lesson.pendingGone');
      }
      return strings.tf(
        edge.isSupersedes
            ? 'lesson.pendingSupersedes'
            : 'lesson.pendingContradicts',
        {'cue': target.cue},
      );
    }).toList();
  }

  Widget _lessonRow(
    BuildContext context,
    AppState state,
    LibraryLesson lesson,
  ) {
    final id = lesson.id;
    final vetoed = state.isLessonVetoed(id);
    final decayed = state.isLessonDecayed(id);
    final pendingNotes = pendingEdgeNotes(state, lesson);
    Future<void> run(Future<String?> result) async {
      final error = await result;
      if (error != null && mounted) _showError(error);
    }

    final active = lesson.isActive;
    final accent = switch (lesson.verdict) {
      'hurt' => PB.warn,
      'helped' => PB.success,
      _ => PB.textTertiary,
    };

    final s = L10n.s(context);
    final secondary = SettingsStyle.text(
      PB.fsSm,
      color: SettingsStyle.secondary,
    );
    final verdict = LibraryLesson.verdictLabels.containsKey(lesson.verdict)
        ? lesson.verdict
        : 'confounded';
    final info = Wrap(
      spacing: 12,
      runSpacing: 3,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text(
          s.t('lesson.verdict.$verdict'),
          style: secondary.copyWith(color: accent),
        ),
        if (active)
          Text(
            s.t('lesson.enabled'),
            style: secondary.copyWith(color: PB.success),
          ),
        if (vetoed)
          Text(
            s.t('lesson.rejected'),
            style: secondary.copyWith(color: PB.warn),
          )
        else if (decayed)
          Tooltip(
            message: s.t('lesson.decayedHint'),
            child: Text(
              s.t('lesson.decayed'),
              style: secondary.copyWith(color: PB.warn),
            ),
          )
        else if (lesson.isStable)
          Text(
            s.t('lesson.stable'),
            style: secondary.copyWith(color: PB.success),
          ),
        if (lesson.hasFamily)
          Tooltip(
            message: lesson.validatedFamilies == 0
                ? s.t('lesson.familyUnverified')
                : lesson.familyBreakdown,
            child: Text(lesson.familyLabel, style: secondary),
          ),
        if (lesson.dept.isNotEmpty) Text(lesson.dept, style: secondary),
        if (lesson.hits > 0)
          Text(s.tf('lesson.hits', {'n': lesson.hits}), style: secondary),
      ],
    );
    final body = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 4,
      children: [
        Wrap(
          spacing: 16,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(
              lesson.cue,
              style: SettingsStyle.text(PB.fsLg, weight: FontWeight.w600),
            ),
            info,
          ],
        ),
        Text(
          lesson.lesson,
          style: SettingsStyle.text(PB.fsBase, color: PB.textSecondary),
        ),
        for (final note in pendingNotes)
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 6,
            children: [
              Icon(
                LucideIcons.arrowLeftRight,
                size: 14,
                color: SettingsStyle.secondary,
              ),
              Expanded(child: Text(note, style: secondary)),
            ],
          ),
        for (final quote in lesson.evidence)
          if (quote.quote.isNotEmpty)
            Text(
              '${s.t('lesson.evidence')}  ·  ${quote.quote}',
              style: secondary,
            ),
      ],
    );
    Widget action(String key, VoidCallback callback) => TextButton(
      onPressed: callback,
      child: Text(
        s.t(key),
        style: const TextStyle(
          fontSize: PB.fsSm,
          fontFamilyFallback: PB.fontFallback,
        ),
      ),
    );
    final actions = Wrap(
      alignment: WrapAlignment.end,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        if (vetoed)
          // 用户否决仍在时，裸切回启用也不会被引用。
          action('lesson.unveto', () => run(state.unrejectLesson(id)))
        else if (decayed)
          // 先解除降级，服务端会同步清掉连续失败计数。
          action('lesson.undecay', () => run(state.undecayLesson(id)))
        else ...[
          action(
            'lesson.edit',
            () => showLessonEditDialog(
              context,
              state,
              lesson,
              adoptOnSave: !active,
            ),
          ),
          if (active)
            action(
              'lesson.promoteSkill',
              () => showPromoteLessonToSkillDialog(context, state, lesson),
            ),
          action(
            active ? 'misc.disable' : 'misc.enable',
            () =>
                run(state.setLessonStatus(id, active ? 'candidate' : 'active')),
          ),
          action('lesson.veto', () => run(state.rejectLesson(id))),
        ],
        IconButton(
          icon: const Icon(LucideIcons.trash2, size: 16),
          tooltip: s.t('lesson.delete'),
          onPressed: () => _confirmDelete(state, lesson),
        ),
      ],
    );
    return Container(
      key: ValueKey(id),
      padding: const EdgeInsets.symmetric(vertical: 10),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: PB.borderTertiary)),
      ),
      child: LayoutBuilder(
        builder: (context, box) {
          final scale =
              MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
          if (box.maxWidth < (active ? 580 : 460) * scale) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              spacing: 4,
              children: [body, actions],
            );
          }
          return Row(
            spacing: 16,
            children: [
              Expanded(child: body),
              SizedBox(
                width:
                    (active ? 330 : (box.maxWidth < 620 ? 208 : 245)) * scale,
                child: actions,
              ),
            ],
          );
        },
      ),
    );
  }
}
