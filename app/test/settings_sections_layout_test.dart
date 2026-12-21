import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/connections_controller.dart';
import 'package:pi_bot/connections_models.dart';
import 'package:pi_bot/grant_view.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/connections_section.dart';
import 'package:pi_bot/widgets/desktop_approval_section.dart';
import 'package:pi_bot/widgets/grants_section.dart';
import 'package:pi_bot/widgets/lessons_section.dart';
import 'package:pi_bot/widgets/sites_section.dart';
import 'package:pi_bot/widgets/skills_library.dart';

/// 英文长文案、窄屏、触屏都必须能使用设置中的管理入口。
Future<void> _pump(
  WidgetTester tester,
  AppState state,
  Widget section, {
  double textScale = 1,
}) async {
  tester.view.physicalSize = const Size(320, 740);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  addTearDown(state.dispose);
  final locale = LocaleController(initial: AppLanguage.en);
  addTearDown(locale.dispose);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: locale,
        child: MaterialApp(
          theme: PB.theme(),
          home: Scaffold(
            body: SingleChildScrollView(
              padding: const EdgeInsets.all(16),
              child: MediaQuery.withClampedTextScaling(
                minScaleFactor: textScale,
                child: section,
              ),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
}

class _Connections extends ConnectionsController {
  _Connections() : super(apiProvider: () => null);

  @override
  Future<void> load() async {
    loaded = true;
    snapshot = ConnectionsSnapshot(
      connections: [
        AppConnection(
          server: McpServer(
            id: 'm1',
            name: 'weekly-report',
            presetId: 'legacy',
          ),
        ),
        AppConnection(
          server: McpServer(id: 'm2', name: 'calendar'),
        ),
      ],
    );
    notifyListeners();
  }
}

void main() {
  testWidgets('技能库可以搜索、查看详情中的长标签并访问本机导入', (tester) async {
    final state = AppState()
      ..skillsLoaded = true
      ..localCapabilities = LocalCapabilities(
        skills: [LocalSkillEntry(title: 'Local skill')],
      )
      ..skills = [
        LibrarySkill(
          id: 'search',
          title: 'Reports',
          tags: ['weekly review', 'retrospective', 'operational metrics'],
        ),
        LibrarySkill(id: 'other', title: 'Shipping'),
      ];
    await _pump(tester, state, const SkillsLibrarySection());
    await tester.enterText(find.byType(TextField), 'weekly');
    await tester.pump();
    expect(find.text('Shipping'), findsNothing);
    expect(find.byTooltip('Edit'), findsOneWidget);
    await tester.tap(find.text('Reports'));
    await tester.pumpAndSettle();
    expect(find.text('Skill details'), findsOneWidget);
    expect(find.text('operational metrics'), findsWidgets);
    await tester.tap(find.byTooltip('Close'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Import from this computer'));
    await tester.pumpAndSettle();
    expect(find.text('Local skill'), findsOneWidget);
  });

  testWidgets('经验筛选在窄屏可切换', (tester) async {
    await _pump(
      tester,
      AppState()..lessonsLoaded = true,
      const LessonsSection(),
    );
    await tester.tap(find.text('Enabled 0'));
    await tester.pumpAndSettle();
    expect(find.textContaining('No enabled lessons yet'), findsOneWidget);
  });

  testWidgets('MCP 旧预设标识不会挤掉名称，搜索可清除', (tester) async {
    final controller = _Connections();
    addTearDown(controller.dispose);
    await _pump(
      tester,
      AppState(),
      ConnectionsSection(controller: controller),
      textScale: 1.5,
    );
    expect(find.text('Retired preset'), findsOneWidget);
    expect(tester.getSize(find.text('weekly-report')).width, greaterThan(0));
    await tester.enterText(find.byType(TextField), 'calend');
    await tester.pump();
    expect(find.text('weekly-report'), findsNothing);
    expect(find.text('calendar'), findsOneWidget);
    await tester.tap(find.byTooltip('Clear search'));
    await tester.pump();
    expect(find.text('weekly-report'), findsOneWidget);
  });

  testWidgets('网站管理无需鼠标悬停，长名称也能打开移除确认', (tester) async {
    final state = AppState()
      ..sitesLoaded = true
      ..sites = [
        SiteSystem(
          id: 's1',
          name: 'International customer relationship management dashboard',
          baseUrl: 'https://example.test',
          teamRoomId: 'r1',
        ),
      ];
    await _pump(tester, state, const SitesSection());
    expect(find.byTooltip('Test connection'), findsOneWidget);
    expect(find.byTooltip('Create team'), findsOneWidget);
    await tester.tap(find.byTooltip('Remove'));
    await tester.pumpAndSettle();
    expect(find.text('Remove this app?'), findsOneWidget);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(state.sites.single.id, 's1');
  });

  testWidgets('窄屏下审批开关和超长动作筛选都可访问', (tester) async {
    const action = 'workspace.custom.tools.read_an_unusually_long_action_name';
    final state = AppState()
      ..grantsLoaded = true
      ..grantAuditLoaded = true
      ..grantAuditFilter = const GrantAuditFilter(action: action);
    await _pump(
      tester,
      state,
      const Column(
        children: [
          DesktopApprovalSection(),
          GrantsSection(),
          GrantAuditSection(),
        ],
      ),
    );
    expect(find.byType(Switch), findsNWidgets(3));
    expect(
      tester
          .widgetList<Switch>(find.byType(Switch))
          .every((toggle) => toggle.onChanged != null),
      isTrue,
    );
    await tester.ensureVisible(find.text(action));
    await tester.tap(find.text(action));
    await tester.pumpAndSettle();
    expect(find.text('All actions'), findsOneWidget);
  });
}
