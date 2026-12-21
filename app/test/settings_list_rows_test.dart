import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/connections_controller.dart';
import 'package:pi_bot/connections_models.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/connections_section.dart';
import 'package:pi_bot/widgets/lessons_section.dart';
import 'package:pi_bot/widgets/settings_style.dart';
import 'package:pi_bot/widgets/sites_section.dart';
import 'package:pi_bot/widgets/skills_library.dart';

class _Connections extends ConnectionsController {
  _Connections() : super(apiProvider: () => null);

  @override
  Future<void> load() async {
    loaded = true;
    snapshot = ConnectionsSnapshot(
      connections: [
        for (final name in ['Docs', 'Analytics'])
          AppConnection(
            server: McpServer(
              id: name,
              name: name,
              description: '测试服务',
              type: 'http',
            ),
            assignedBotIds: ['alpha'],
          ),
      ],
    );
    notifyListeners();
  }
}

void main() {
  Finder row(String name) => find.byKey(ValueKey(name));
  Future<void> show(WidgetTester tester, AppState state, Widget child) async {
    await tester.binding.setSurfaceSize(const Size(1100, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    addTearDown(state.dispose);
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          theme: PB.theme(),
          home: Scaffold(body: SingleChildScrollView(child: child)),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('MCP 名称、状态和快捷操作横向排列，搜索时可见连接数', (tester) async {
    final controller = _Connections();
    addTearDown(controller.dispose);
    await show(tester, AppState(), ConnectionsSection(controller: controller));
    expect(tester.getSize(row('Docs')).height, lessThanOrEqualTo(68));
    expect(
      tester.getCenter(find.text('尚未验证').first).dy,
      closeTo(tester.getCenter(find.byType(Switch).first).dy, 1),
    );
    expect(
      tester.getCenter(find.text('验证').first).dy,
      closeTo(tester.getCenter(find.byType(Switch).first).dy, 1),
    );
    expect(
      tester.getCenter(find.byType(TextField)).dy,
      closeTo(tester.getCenter(find.text('2 个已配置')).dy, 1),
    );
    await tester.enterText(find.byType(TextField), 'docs');
    await tester.pump();
    expect(row('Analytics'), findsNothing);
    expect(find.text('1 个已配置'), findsOneWidget);
  });

  testWidgets('技能标签独占一列，快捷操作和开关不因有无标签而移位', (tester) async {
    final state = AppState()
      ..skillsLoaded = true
      ..skills = [
        LibrarySkill(
          id: 'a',
          title: '会议笔记',
          summary: '整理决策及行动项',
          tags: ['写作', '团队'],
        ),
        LibrarySkill(id: 'b', title: '归档', summary: '整理文档'),
      ];
    await show(tester, state, const SkillsLibrarySection());
    expect(tester.getSize(row('a')).height, lessThanOrEqualTo(68));
    expect(
      tester.getSize(row('b')).height,
      closeTo(tester.getSize(row('a')).height, 1),
    );
    expect(
      tester.getCenter(find.text('写作')).dy,
      closeTo(tester.getCenter(find.byType(Switch).first).dy, 2),
    );
    expect(
      tester.getCenter(find.byType(Switch).first).dx,
      tester.getCenter(find.byType(Switch).last).dx,
    );
  });

  testWidgets('网站的状态、账号网址和操作在同一行，对齐不同长度的项目', (tester) async {
    final state = AppState()
      ..sitesLoaded = true
      ..sites = [
        SiteSystem(
          id: 'one',
          name: '周报',
          baseUrl: 'https://docs.example.org',
          account: 'Demo',
          connected: true,
        ),
        SiteSystem(
          id: 'two',
          name: '数据分析',
          baseUrl: 'https://analytics.example.org',
          account: 'Analyst',
          lastError: 'offline',
        ),
      ];
    await show(tester, state, const SitesSection());
    expect(tester.getSize(row('one')).height, lessThanOrEqualTo(68));
    expect(
      tester.getCenter(find.text('已连接')).dx,
      greaterThan(tester.getRect(find.textContaining('docs.example')).right),
    );
    expect(
      tester.getCenter(find.text('测试连接').first).dy,
      closeTo(tester.getCenter(find.text('已连接')).dy, 1),
    );
    expect(
      tester.getCenter(find.text('测试连接').first).dx,
      tester.getCenter(find.text('测试连接').last).dx,
    );
  });

  testWidgets('经验搜索按情境、做法、证据检索，结合筛选并显示全部证据', (tester) async {
    final state = AppState()
      ..lessonsLoaded = true
      ..lessons = [
        LibraryLesson(
          id: 'a',
          cue: '遇到延期',
          lesson: '同步负责人',
          evidence: [
            LessonEvidence(quote: '工时不足'),
            LessonEvidence(quote: '依赖未就绪'),
          ],
        ),
        LibraryLesson(id: 'b', cue: '安排会议', lesson: '整理议题'),
        LibraryLesson(id: 'c', cue: '已归档方案', lesson: '依赖未就绪', status: 'active'),
      ];
    await show(tester, state, const LessonsSection());
    final search = find.byType(TextField);
    expect(search, findsOneWidget);
    expect(
      tester.getCenter(search).dy,
      closeTo(tester.getCenter(find.text('待确认 2')).dy, 1),
    );
    for (final query in ['延期', '负责人', '依赖']) {
      await tester.enterText(search, query);
      await tester.pumpAndSettle();
      expect(row('a'), findsOneWidget);
      expect(row('b'), findsNothing);
      expect(row('c'), findsNothing);
      expect(find.textContaining('依赖未就绪'), findsOneWidget);
    }
    await tester.tap(find.text('已启用 1'));
    await tester.pumpAndSettle();
    expect(row('c'), findsOneWidget);
    await tester.enterText(search, 'no match');
    await tester.pump();
    expect(row('c'), findsNothing);
    await tester.tap(find.byTooltip('清空搜索'));
    await tester.pumpAndSettle();
    expect(row('c'), findsOneWidget);
    expect(row('a'), findsNothing);
  });

  testWidgets('工作区复用固定刷新按钮，独立使用的 MCP 区保留刷新入口', (tester) async {
    final controller = _Connections();
    addTearDown(controller.dispose);
    final state = AppState();
    await show(tester, state, ConnectionsSection(controller: controller));
    expect(find.byTooltip('刷新应用连接'), findsOneWidget);
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          theme: PB.theme(),
          home: Scaffold(
            body: SettingsStyle(
              primary: true,
              child: ConnectionsSection(controller: controller),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byTooltip('刷新应用连接'), findsNothing);
    expect(find.text('Docs'), findsOneWidget);
  });

  testWidgets('大字号窄屏仍可阅读完整证据并操作经验条目', (tester) async {
    tester.platformDispatcher.textScaleFactorTestValue = 1.6;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    final quote = '交付负责人需在会议后确认所有事项的截止日期和跟进人。' * 3;
    final state = AppState()
      ..lessonsLoaded = true
      ..lessons = [
        LibraryLesson(
          id: 'sample',
          cue: '整理会议纪要',
          lesson: '按责任人汇总',
          evidence: [LessonEvidence(quote: quote)],
        ),
      ];
    await show(
      tester,
      state,
      const SizedBox(width: 320, child: LessonsSection()),
    );
    expect(find.textContaining(quote), findsOneWidget);
    final edit = find.text('编辑');
    await tester.ensureVisible(edit);
    await tester.pumpAndSettle();
    expect(edit.hitTestable(), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('760 桌面窗口内的 488 宽度仍以紧凑行展示，保留搜索和操作', (tester) async {
    final api = _Connections();
    addTearDown(api.dispose);
    final state = AppState()
      ..lessonsLoaded = true
      ..skillsLoaded = true
      ..sitesLoaded = true
      ..skills = [
        LibrarySkill(id: 'skill', title: '日报', summary: '汇总进展', tags: ['运营']),
      ]
      ..sites = [
        SiteSystem(id: 'site', name: '团队文档', baseUrl: 'https://example.org'),
      ]
      ..lessons = [LibraryLesson(id: 'lesson', cue: '归档时', lesson: '保存清单')];
    await show(
      tester,
      state,
      Builder(
        builder: (context) => Theme(
          data: SettingsStyle.theme(context),
          child: SettingsStyle(
            primary: true,
            child: SizedBox(
              width: 488,
              child: Column(
                children: [
                  ConnectionsSection(controller: api),
                  const SitesSection(),
                  const SkillsLibrarySection(),
                  const LessonsSection(),
                ],
              ),
            ),
          ),
        ),
      ),
    );
    for (final item in ['Docs', 'site', 'skill', 'lesson']) {
      expect(
        tester.getSize(row(item)).height,
        lessThanOrEqualTo(68),
        reason: item,
      );
    }
    expect(
      tester.getCenter(find.text('待确认 1')).dy,
      closeTo(tester.getCenter(find.byType(TextField).last).dy, 1),
    );
  });
}
