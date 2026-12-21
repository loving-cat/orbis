import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/kanban_lessons_strip.dart';
import 'package:pi_bot/widgets/lesson_actions_dialog.dart';
import 'package:pi_bot/widgets/lesson_adoption_banner.dart';
import 'package:pi_bot/widgets/room_task_panel.dart';

class _FakeApi extends Api {
  _FakeApi() : super('http://127.0.0.1:0', 'tok');

  final List<({String path, Map<String, dynamic> body})> patches = [];

  @override
  Future<Map<String, dynamic>> patch(
    String path,
    Map<String, dynamic> body,
  ) async {
    patches.add((path: path, body: Map<String, dynamic>.from(body)));
    return {'ok': true};
  }

  @override
  Future<Map<String, dynamic>> get(
    String path, {
    Map<String, String>? query,
  }) async {
    if (path == '/api/lessons') return {'lessons': <dynamic>[], 'edges': <dynamic>[]};
    return {'ok': true};
  }
}

class _SpyState extends AppState {
  _SpyState({Api? fakeApi}) {
    api = fakeApi;
  }

  final List<(String, String)> statusCalls = [];
  final List<String> rejected = [];
  final List<({String title, String summary, String howto, List<String> tags})> addedSkills = [];

  @override
  Future<String?> setLessonStatus(String id, String status) async {
    statusCalls.add((id, status));
    return null;
  }

  @override
  Future<String?> rejectLesson(String id) async {
    rejected.add(id);
    return null;
  }

  @override
  Future<String?> addSkill({
    required String title,
    String summary = '',
    String howto = '',
    List<String> tags = const [],
  }) async {
    addedSkills.add((title: title, summary: summary, howto: howto, tags: tags));
    return null;
  }
}

LibraryLesson _lesson({
  String id = 'l1',
  String cue = '给部门配班子',
  String body = '按模块拆 owner',
  String dept = '研发组',
  String status = 'candidate',
  List<LessonEvidence>? evidence,
}) => LibraryLesson(
  id: id,
  roomId: 'r1',
  dept: dept,
  cue: cue,
  lesson: body,
  status: status,
  evidence: evidence ?? [LessonEvidence(msgId: 'm1', quote: '每个模块都有专人')],
);

Widget _wrap(AppState state, Widget child) => AppScope(
  state: state,
  child: L10n(
    controller: LocaleController(),
    child: MaterialApp(
      theme: PB.theme(light: false),
      home: Scaffold(body: child),
    ),
  ),
);

void main() {
  testWidgets('RoomTaskPanel 不再渲染 LessonAdoptionBanner', (tester) async {
    final state = _SpyState()
      ..lessons = [_lesson(id: 'c1')]
      ..lessonsLoaded = true;
    addTearDown(state.dispose);

    await tester.pumpWidget(_wrap(state, RoomTaskPanel(roomId: 'r1', onOpen: (_) {})));
    await tester.pumpAndSettle();
    expect(find.byType(LessonAdoptionBanner), findsNothing);
    expect(find.textContaining('可以采纳的经验'), findsNothing);

    state.taskRuns.applyHello({
      'taskRuns': [
        {
          'id': 'tr_1',
          'state': 'running',
          'stateText': '执行中',
          'title': '整理发布清单',
          'roomId': 'r1',
        },
      ],
      'taskRunMeta': {
        'activeCount': 1,
        'activeComplete': true,
        'hasMore': false,
        'sourceComplete': true,
      },
    });
    await tester.pumpAndSettle();
    expect(find.byType(LessonAdoptionBanner), findsNothing);
    expect(find.textContaining('可以采纳的经验'), findsNothing);
    expect(find.text('整理发布清单'), findsOneWidget);
  });

  testWidgets('KanbanLessonsStrip：0 条占 0 像素，有候选默认折叠', (tester) async {
    final state = _SpyState()..lessonsLoaded = true;
    addTearDown(state.dispose);

    await tester.pumpWidget(_wrap(state, KanbanLessonsStrip(state: state)));
    await tester.pumpAndSettle();
    expect(tester.getSize(find.byType(KanbanLessonsStrip)).height, 0);

    state.lessons = [
      _lesson(id: 'l1', cue: '情境一', body: '做法一'),
      _lesson(id: 'l2', cue: '情境二', body: '做法二'),
    ];
    state.applyLessons([
      {
        'id': 'l1',
        'dept': '研发组',
        'cue': '情境一',
        'lesson': '做法一',
        'status': 'candidate',
        'evidence': [
          {'msgId': 'm1', 'quote': '原话一'},
        ],
      },
      {
        'id': 'l2',
        'dept': '测试组',
        'cue': '情境二',
        'lesson': '做法二',
        'status': 'candidate',
        'evidence': [
          {'msgId': 'm2', 'quote': '原话二'},
        ],
      },
    ]);
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('kanban-lessons-toggle')), findsOneWidget);
    expect(find.text('有 2 条待确认经验'), findsOneWidget);
    expect(find.text('展开审阅'), findsOneWidget);
    expect(find.text('一键采纳'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('kanban-lessons-toggle')));
    await tester.pumpAndSettle();

    expect(find.text('收起'), findsOneWidget);
    expect(find.text('研发组'), findsOneWidget);
    expect(find.text('情境一'), findsOneWidget);
    expect(find.text('做法一'), findsOneWidget);
    expect(find.textContaining('原话一'), findsOneWidget);
    expect(find.text('一键采纳'), findsNWidgets(2));
    expect(find.text('编辑'), findsNWidgets(2));
    expect(find.text('全部忽略'), findsOneWidget);

    await tester.tap(find.text('一键采纳').first);
    await tester.pumpAndSettle();
    expect(state.statusCalls, [('l1', 'active')]);

    await tester.tap(find.text('忽略').first);
    await tester.pumpAndSettle();
    expect(state.rejected, ['l1']);

    await tester.tap(find.byKey(const ValueKey('kanban-lessons-ignore-all')));
    await tester.pumpAndSettle();
    expect(state.rejected, ['l1', 'l1', 'l2']);
  });

  testWidgets('KanbanLessonsStrip：无证据候选禁用一键采纳', (tester) async {
    final state = _SpyState()
      ..lessons = [_lesson(id: 'noev', evidence: const [])]
      ..lessonsLoaded = true;
    addTearDown(state.dispose);

    await tester.pumpWidget(_wrap(state, KanbanLessonsStrip(state: state)));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('kanban-lessons-toggle')));
    await tester.pumpAndSettle();

    final btn = tester.widget<FilledButton>(find.widgetWithText(FilledButton, '一键采纳'));
    expect(btn.onPressed, isNull);
    expect(find.textContaining('没有证据原话'), findsOneWidget);
  });

  testWidgets('showLessonEditDialog：有证据保存并采纳；无证据仅保存文本', (tester) async {
    final api = _FakeApi();
    final state = _SpyState(fakeApi: api);
    addTearDown(state.dispose);

    final withEv = _lesson(id: 'l1', cue: '旧情境', body: '旧做法');
    final noEv = _lesson(id: 'l2', cue: '无证情境', body: '无证做法', evidence: const []);

    await tester.pumpWidget(
      _wrap(
        state,
        Builder(
          builder: (context) => Column(
            children: [
              ElevatedButton(
                onPressed: () => showLessonEditDialog(context, state, withEv, adoptOnSave: true),
                child: const Text('open-ev'),
              ),
              ElevatedButton(
                onPressed: () => showLessonEditDialog(context, state, noEv, adoptOnSave: true),
                child: const Text('open-noev'),
              ),
            ],
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('open-ev'));
    await tester.pumpAndSettle();
    expect(find.text('保存并采纳'), findsOneWidget);
    await tester.enterText(find.byKey(const ValueKey('lesson-edit-cue')), '新情境');
    await tester.enterText(find.byKey(const ValueKey('lesson-edit-body')), '新做法');
    await tester.tap(find.byKey(const ValueKey('lesson-edit-submit')));
    await tester.pumpAndSettle();

    expect(api.patches, hasLength(1));
    expect(api.patches.first.path, '/api/lessons/l1');
    expect(api.patches.first.body, {
      'cue': '新情境',
      'lesson': '新做法',
      'status': 'active',
    });

    await tester.tap(find.text('open-noev'));
    await tester.pumpAndSettle();
    expect(find.text('保存'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('lesson-edit-submit')));
    await tester.pumpAndSettle();

    expect(api.patches, hasLength(2));
    expect(api.patches.last.path, '/api/lessons/l2');
    expect(api.patches.last.body.containsKey('status'), isFalse);
  });

  testWidgets('showPromoteLessonToSkillDialog：默认勾选归档，取消勾选则保留原经验', (tester) async {
    final state = _SpyState();
    addTearDown(state.dispose);
    final active = _lesson(id: 'a1', cue: '发版前检查', body: '跑全部门禁再打 tag', status: 'active');

    await tester.pumpWidget(
      _wrap(
        state,
        Builder(
          builder: (context) => ElevatedButton(
            onPressed: () => showPromoteLessonToSkillDialog(context, state, active),
            child: const Text('promote'),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('promote'));
    await tester.pumpAndSettle();
    final cb1 = tester.widget<CheckboxListTile>(find.byKey(const ValueKey('lesson-promote-archive')));
    expect(cb1.value, isTrue);
    await tester.tap(find.byKey(const ValueKey('lesson-promote-submit')));
    await tester.pumpAndSettle();

    expect(state.addedSkills, hasLength(1));
    expect(state.addedSkills.first.title, '发版前检查');
    expect(state.addedSkills.first.howto, '跑全部门禁再打 tag');
    expect(state.addedSkills.first.tags, ['研发组']);
    expect(state.statusCalls, [('a1', 'archived')]);

    await tester.tap(find.text('promote'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('lesson-promote-archive')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('lesson-promote-submit')));
    await tester.pumpAndSettle();

    expect(state.addedSkills, hasLength(2));
    expect(state.statusCalls, hasLength(1));
  });
}
