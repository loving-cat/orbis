import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/grant_view.dart';
import 'package:pi_bot/widgets/settings_panel.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/settings_screen.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/decision_section.dart';
import 'package:pi_bot/widgets/settings_navigation.dart';
import 'package:pi_bot/widgets/desktop_approval_section.dart';
import 'package:pi_bot/widgets/grants_section.dart';
import 'package:pi_bot/widgets/group_limits_section.dart';
import 'package:pi_bot/widgets/lessons_section.dart';
import 'package:pi_bot/widgets/mcp_section.dart';
import 'package:pi_bot/widgets/model_group_editor.dart';
import 'package:pi_bot/widgets/sites_section.dart';
import 'package:pi_bot/widgets/skills_library.dart';
import 'package:pi_bot/widgets/user_name_section.dart';

class _State extends AppState {
  final List<String> removed = [];
  @override
  Future<bool> revokeDevice(String id) async {
    removed.add(id);
    return true;
  }

  Completer<void>? waiting;
  int requests = 0;
  @override
  Future<void> refresh() async {
    requests++;
    await waiting?.future;
  }

  int audits = 0;
  @override
  Future<void> loadGrantAudit({
    GrantAuditFilter? filter,
    bool append = false,
  }) async {
    audits++;
    grantAuditFilter = filter ?? grantAuditFilter;
  }

  int skillLoads = 0, lessonLoads = 0;
  @override
  Future<void> loadSkills() async {
    skillLoads++;
  }

  @override
  Future<void> loadLessons() async {
    lessonLoads++;
  }
}

/// 「空间」页只在运行 Orbis 的电脑上有，在 spaces_section_test 里单独查。
final _pages = SettingsPage.values.where((page) => page != SettingsPage.spaces);

void main() {
  group('技能条目解析', () {
    test('完整字段', () {
      final s = LibrarySkill.fromJson({
        'id': 'sk_1',
        'title': '线上排查三步',
        'summary': '线上出问题先走这个',
        'howto': '1. 看日志\n2. 看 pid',
        'tags': ['运维', '排查'],
        'enabled': true,
      });
      expect(s.id, 'sk_1');
      expect(s.title, '线上排查三步');
      expect(s.summary, '线上出问题先走这个');
      expect(s.tags, ['运维', '排查']);
      expect(s.enabled, isTrue);
    });

    test('字段缺失时按空处理，不崩', () {
      final s = LibrarySkill.fromJson({});
      expect(s.title, '');
      expect(s.tags, isEmpty);
      expect(s.enabled, isTrue, reason: '没写 enabled 视为启用');
    });

    test('enabled 显式 false 才算停用', () {
      expect(LibrarySkill.fromJson({'enabled': false}).enabled, isFalse);
      expect(LibrarySkill.fromJson({'enabled': true}).enabled, isTrue);
    });
  });

  group('技能搜索', () {
    final skill = LibrarySkill(
      id: 'sk_1',
      title: '线上排查三步',
      summary: '线上出问题先走这个',
      howto: '先看 server.log 再看 pid',
      tags: const ['运维'],
    );

    test('空查询匹配一切', () {
      expect(skill.matches(''), isTrue);
      expect(skill.matches('   '), isTrue);
    });

    test('按标题 / 摘要 / 标签 / 正文都能搜到', () {
      expect(skill.matches('排查'), isTrue, reason: '标题');
      expect(skill.matches('出问题'), isTrue, reason: '摘要');
      expect(skill.matches('运维'), isTrue, reason: '标签');
      expect(skill.matches('server.log'), isTrue, reason: '正文');
    });

    test('大小写不敏感', () {
      expect(skill.matches('SERVER.LOG'), isTrue);
    });

    test('搜不到就是不匹配', () {
      expect(skill.matches('发版'), isFalse);
    });
  });

  Future<_State> render(WidgetTester tester, {double width = 1280}) async {
    final state = _State()
      ..extensions.setSupported(true)
      ..skillsLoaded = true
      ..sitesLoaded = true
      ..lessonsLoaded = true
      ..grantsLoaded = true
      ..grantAuditLoaded = true
      ..userName = 'Alex';
    final locale = LocaleController();
    addTearDown(state.dispose);
    addTearDown(locale.dispose);
    await tester.binding.setSurfaceSize(Size(width, 850));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: L10n(
          controller: locale,
          child: MaterialApp(theme: PB.theme(), home: const SettingsScreen()),
        ),
      ),
    );
    await tester.pump();
    return state;
  }

  Future<void> select(WidgetTester tester, String id) async {
    final node = find.byKey(ValueKey(id));
    await tester.ensureVisible(node);
    await tester.tap(node);
    await tester.pumpAndSettle();
  }

  testWidgets('桌面所有设置可从同一列直接打开，选择后不再重复放置横向页签', (tester) async {
    await render(tester);
    expect(find.byType(SettingsSubnav), findsNothing);
    final positions = <double>{};
    for (final page in _pages) {
      final row = find.byKey(ValueKey('settings.page.${page.name}'));
      expect(row, findsOneWidget, reason: page.name);
      final rect = tester.getRect(row);
      expect(rect.right, lessThan(250));
      expect(rect.height, lessThanOrEqualTo(40));
      positions.add(rect.top);
    }
    expect(positions.length, _pages.length);
    await select(tester, 'settings.page.overview');
    expect(find.byType(UserNameSection), findsOneWidget);
    expect(find.byType(ModelGroupsSection), findsNothing);
    await select(tester, 'settings.page.models');
    expect(find.byType(ModelGroupsSection), findsOneWidget);
    await select(tester, 'settings.page.limits');
    expect(find.byType(GroupLimitsSection), findsOneWidget);
    await select(tester, 'settings.page.decision');
    expect(find.byType(DecisionSection), findsOneWidget);
    await select(tester, 'settings.page.advanced');
    expect(find.text('简体中文'), findsOneWidget);
  });

  testWidgets('窄屏六分区与原顺序一致，返回分区记住上次子页', (tester) async {
    await render(tester, width: 420);
    double previous = 0;
    for (final key in [
      'connect',
      'server',
      'skills',
      'sites',
      'system',
      'advanced',
    ]) {
      final item = find.byKey(ValueKey('settings.tab.$key'));
      expect(item, findsOneWidget);
      final x = tester.getCenter(item).dx;
      expect(x, greaterThan(previous));
      previous = x;
    }
    await select(tester, 'settings.tab.server');
    await select(tester, 'settings.page.decision');
    await select(tester, 'settings.tab.advanced');
    expect(find.text('简体中文'), findsOneWidget);
    await select(tester, 'settings.tab.server');
    expect(find.byType(DecisionSection), findsOneWidget);
  });

  testWidgets('搜索脱敏可直达隐私保护，桌面和窄屏均可进入', (tester) async {
    await render(tester);
    expect(find.byKey(const ValueKey('settings.page.privacy')), findsOneWidget);
    await select(tester, 'settings.search.open');
    await tester.enterText(
      find.byKey(const ValueKey('settings.search.input')),
      '脱敏',
    );
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('privacy.masking')), findsOneWidget);
    await tester.binding.setSurfaceSize(const Size(360, 720));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('settings.page.privacy')).hitTestable(),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('privacy.personal')), findsOneWidget);
  });

  testWidgets('系统包含本机权限、隐私保护、授权和审计，网站与 MCP 在应用连接', (tester) async {
    await render(tester);
    await select(tester, 'settings.page.approvals');
    expect(find.byType(DesktopApprovalSection), findsOneWidget);
    expect(find.byType(SitesSection), findsNothing);
    await select(tester, 'settings.page.grants');
    expect(find.byType(GrantsSection), findsOneWidget);
    await select(tester, 'settings.page.audit');
    expect(find.byType(GrantAuditSection), findsOneWidget);
    await select(tester, 'settings.page.mcp');
    expect(find.byType(McpSection), findsOneWidget);
    expect(find.byType(GrantsSection), findsNothing);
    await select(tester, 'settings.page.sites');
    expect(find.byType(SitesSection), findsOneWidget);
  });

  testWidgets('Ctrl+K 支持跨分区检索，回车直达，刷新只加载当前数据', (tester) async {
    final state = await render(tester);
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    final input = find.byKey(const ValueKey('settings.search.input'));
    expect(input, findsOneWidget);
    await tester.enterText(input, '经验');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();
    expect(find.byType(LessonsSection), findsOneWidget);
    expect(state.skillLoads, 0);
    expect(state.lessonLoads, 1);
    await tester.tap(find.byTooltip('刷新').first);
    await tester.pumpAndSettle();
    expect(state.lessonLoads, 2);
    await select(tester, 'settings.page.skills');
    expect(find.byType(SkillsLibrarySection), findsOneWidget);
    expect(state.skillLoads, 1);
  });

  testWidgets('切换标签和搜索跳转后仍能用 Ctrl+K，方向键与回车定位', (tester) async {
    await render(tester);
    await select(tester, 'settings.page.overview');
    for (final key in ['授权', 'api key']) {
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pumpAndSettle();
      final input = find.byKey(const ValueKey('settings.search.input'));
      expect(input, findsOneWidget);
      await tester.enterText(input, key);
      await tester.pump();
      if (key == '授权') await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pumpAndSettle();
      expect(
        find.byType(key == '授权' ? GrantAuditSection : ModelGroupsSection),
        findsOneWidget,
      );
    }
  });

  testWidgets('缩小桌面窗口后保持当前侧栏项可见', (tester) async {
    await render(tester);
    await select(tester, 'settings.page.audit');
    await tester.binding.setSurfaceSize(const Size(760, 520));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('settings.page.audit')).hitTestable(),
      findsOneWidget,
    );
  });

  testWidgets('切换到窄屏时保留授权记录的分页状态', (tester) async {
    await render(tester);
    await select(tester, 'settings.page.audit');
    final section = find.byType(GrantAuditSection);
    final previous = tester.state(section);
    await tester.binding.setSurfaceSize(const Size(390, 844));
    await tester.pumpAndSettle();
    expect(tester.state(section), same(previous));
  });

  testWidgets('缩窄后保持当前子页入口可见', (tester) async {
    await render(tester);
    await select(tester, 'settings.page.overview');
    await select(tester, 'settings.page.info');
    await tester.binding.setSurfaceSize(const Size(320, 700));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('settings.page.info')).hitTestable(),
      findsOneWidget,
    );
  });

  testWidgets('刷新跟随各页主标题，偏好设置与侧栏没有通用刷新', (tester) async {
    await render(tester);
    for (final page in _pages.where((p) => p != SettingsPage.connect)) {
      await select(tester, 'settings.page.${page.name}');
      final refresh = find.byTooltip('刷新');
      if (page == SettingsPage.advanced) {
        expect(refresh, findsNothing);
        continue;
      }
      expect(refresh, findsOneWidget, reason: page.name);
      expect(
        find.ancestor(of: refresh, matching: find.byType(SettingsHeading)),
        findsOneWidget,
      );
      expect(tester.getCenter(refresh).dx, greaterThan(780), reason: page.name);
    }
  });

  testWidgets('授权记录的刷新保留过滤选择，不刷新全局状态', (tester) async {
    final state = await render(tester);
    await select(tester, 'settings.page.audit');
    await tester.tap(find.text('仅看拒绝'));
    await tester.pumpAndSettle();
    expect(state.audits, 2);
    await tester.tap(find.byTooltip('刷新'));
    await tester.pumpAndSettle();
    expect(state.audits, 3);
    expect(state.grantAuditFilter.deniedOnly, isTrue);
    expect(state.requests, 0);
  });

  testWidgets('不同页面的刷新状态相互独立', (tester) async {
    final state = await render(tester);
    await select(tester, 'settings.page.overview');
    state.waiting = Completer<void>();
    await tester.tap(find.byTooltip('刷新'));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('settings.page.skills')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump();
    await tester.tap(find.byTooltip('刷新'));
    await tester.pump();
    expect(state.skillLoads, 2);
    state.waiting!.complete();
    await tester.pumpAndSettle();
  });

  testWidgets('连续点击刷新只发起一次未完成的请求', (tester) async {
    final state = await render(tester);
    state.waiting = Completer<void>();
    await select(tester, 'settings.page.overview');
    await tester.tap(find.byTooltip('刷新'));
    await tester.pump(const Duration(milliseconds: 80));
    await tester.tap(find.byTooltip('刷新'));
    await tester.pump();
    expect(state.requests, 1);
    state.waiting!.complete();
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('刷新'));
    await tester.pumpAndSettle();
    expect(state.requests, 2);
  });

  testWidgets('移除已连接设备需要确认，取消后不发送请求', (tester) async {
    final state = await render(tester);
    state.devices = [
      {'name': 'Phone', 'id': 'device-12', 'lastSeenAt': 1.5},
    ];
    await select(tester, 'settings.page.devices');
    await tester.tap(find.text('移除'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Phone'), findsWidgets);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(state.removed, isEmpty);
    await tester.tap(find.text('移除'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('移除').last);
    await tester.pumpAndSettle();
    expect(state.removed, ['device-12']);
  });

  testWidgets('未保存修改时切换子页可取消，确认后才丢弃', (tester) async {
    await render(tester);
    await select(tester, 'settings.page.overview');
    final field = find.descendant(
      of: find.byType(UserNameSection),
      matching: find.byType(TextField),
    );
    await tester.enterText(field, 'Nova');
    await tester.pump();
    await select(tester, 'settings.page.models');
    expect(find.text('继续编辑'), findsOneWidget);
    await tester.tap(find.text('继续编辑'));
    await tester.pumpAndSettle();
    expect(find.text('Nova'), findsOneWidget);
    await select(tester, 'settings.page.models');
    await tester.tap(find.text('放弃修改'));
    await tester.pumpAndSettle();
    expect(find.byType(ModelGroupsSection), findsOneWidget);
    await select(tester, 'settings.page.overview');
    expect(find.text('Alex'), findsOneWidget);
  });

  testWidgets('窄屏搜索可用，清空无结果查询，英文关键词可定位模型', (tester) async {
    await render(tester, width: 360);
    await select(tester, 'settings.search.open');
    final input = find.byKey(const ValueKey('settings.search.input'));
    await tester.enterText(input, 'unrecognized-word');
    await tester.pump();
    expect(find.text('没有找到相关设置'), findsOneWidget);
    await select(tester, 'settings.search.clear');
    await tester.enterText(input, 'api key');
    await tester.testTextInput.receiveAction(TextInputAction.search);
    await tester.pumpAndSettle();
    expect(find.byType(ModelGroupsSection), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
