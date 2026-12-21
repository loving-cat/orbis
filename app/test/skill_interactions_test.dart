import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/md_text.dart';
import 'package:pi_bot/widgets/skills_library.dart';

class _State extends AppState {
  int scans = 0;
  int writes = 0;
  String? removed;
  List<String>? selected;
  String? savedTitle;
  Completer<String?>? pending;
  String? error;
  bool partial = false;
  int loads = 0;
  @override
  Future<void> loadSkills() async {
    loads++;
  }

  @override
  Future<void> loadLocalCapabilities() async {
    scans++;
    localCapabilities = LocalCapabilities(
      skills: [
        LocalSkillEntry(title: 'Daily', summary: '运营', truncated: true),
        LocalSkillEntry(title: 'Weekly', summary: '运营'),
        LocalSkillEntry(title: 'Monthly', summary: '财务'),
        LocalSkillEntry(title: 'Annual', summary: '运营', imported: true),
      ],
    );
    notifyListeners();
  }

  @override
  Future<({List<String> imported, List<String> skipped})>
  importLocalCapabilities({
    required String kind,
    required List<String> names,
  }) async {
    expect(kind, 'skill');
    selected = names;
    if (partial) return (imported: ['Daily'], skipped: ['Weekly（已存在）']);
    return (imported: names, skipped: <String>[]);
  }

  @override
  Future<String?> updateSkill(
    String id, {
    String? title,
    String? summary,
    String? howto,
    List<String>? tags,
    bool? enabled,
  }) async {
    writes++;
    final result = pending == null ? error : await pending!.future;
    if (result != null) return result;
    final skill = skills.firstWhere((s) => s.id == id);
    if (enabled != null) skill.enabled = enabled;
    if (title != null) {
      savedTitle = title;
      skill.title = title;
    }
    notifyListeners();
    return null;
  }

  @override
  Future<String?> removeSkill(String id) async {
    removed = id;
    return null;
  }
}

void main() {
  late _State state;
  setUp(() {
    state = _State()
      ..skillsLoaded = true
      ..skills = [
        LibrarySkill(
          id: 's1',
          title: '日报',
          summary: '每日汇总',
          howto: '# 第一步',
          tags: ['财务', '日报', '周报', '第四个标签'],
        ),
        LibrarySkill(id: 's2', title: '提醒', howto: '财务', enabled: false),
      ];
  });
  tearDown(() => state.dispose());
  Future<void> show(WidgetTester tester) async {
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          theme: PB.theme(),
          home: const Scaffold(
            body: SingleChildScrollView(child: SkillsLibrarySection()),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('技能列表直接启停，等待中不重复提交，按状态与正文组合筛选', (tester) async {
    state.pending = Completer<String?>();
    await show(tester);
    expect(find.byType(Switch), findsNWidgets(2));
    expect(find.byTooltip('编辑'), findsNWidgets(2));
    await tester.tap(find.byType(Switch).first);
    await tester.pump();
    expect(state.writes, 1);
    expect(tester.widget<Switch>(find.byType(Switch).first).onChanged, isNull);
    state.pending!.complete(null);
    await tester.pumpAndSettle();
    expect(state.skills.first.enabled, isFalse);
    await tester.tap(find.textContaining('已停用').first);
    await tester.enterText(find.byType(TextField), '第一步');
    await tester.pump();
    expect(find.text('日报'), findsWidgets);
    expect(find.text('提醒'), findsNothing);
  });

  testWidgets('查看 Markdown 不撑开列表，原地编辑、预览草稿并用快捷键保存', (tester) async {
    await show(tester);
    final row = find.text('提醒');
    final y = tester.getTopLeft(row).dy;
    await tester.tap(find.text('每日汇总'));
    await tester.pumpAndSettle();
    expect(find.byType(Dialog), findsOneWidget);
    expect(tester.getTopLeft(row).dy, y);
    expect(find.byType(MdText), findsOneWidget);
    expect(find.text('第四个标签'), findsOneWidget);
    await tester.tap(find.text('编辑'));
    await tester.pumpAndSettle();
    final title = find.widgetWithText(TextField, '标题');
    await tester.enterText(title, '工作日报');
    await tester.tap(find.text('预览'));
    await tester.pumpAndSettle();
    expect(find.text('工作日报'), findsOneWidget);
    await tester.tap(find.text('继续编辑'));
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(title).controller!.text, '工作日报');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyS);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(state.savedTitle, '工作日报');
    expect(find.byType(Dialog), findsNothing);
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  });

  testWidgets('编辑草稿关闭前可返回继续修改，保存失败仍保留输入', (tester) async {
    await show(tester);
    await tester.tap(find.byTooltip('编辑').first);
    await tester.pumpAndSettle();
    final title = find.widgetWithText(TextField, '标题');
    await tester.enterText(title, '保留新标题');
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.text('放弃更改'), findsOneWidget);
    await tester.tap(find.text('继续编辑'));
    await tester.pumpAndSettle();
    state.error = '保存失败';
    await tester.tap(find.text('保存'));
    await tester.pumpAndSettle();
    expect(find.text('保存失败'), findsOneWidget);
    expect(tester.widget<TextField>(title).controller!.text, '保留新标题');
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('放弃更改'));
    await tester.pumpAndSettle();
    expect(find.byType(Dialog), findsNothing);
  });

  testWidgets('删除按钮常驻且保留二次确认', (tester) async {
    await show(tester);
    await tester.tap(find.byTooltip('删除').first);
    await tester.pumpAndSettle();
    expect(state.removed, isNull);
    expect(find.text('删掉这条技能？'), findsOneWidget);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(state.removed, isNull);
    await tester.tap(find.byTooltip('删除').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('删除'));
    await tester.pumpAndSettle();
    expect(state.removed, 's1');
  });

  testWidgets('本机导入由用户发起，筛选只全选匹配项，跨搜索保留选择且排除已导入项', (tester) async {
    await show(tester);
    expect(state.scans, 0);
    await tester.tap(find.text('从本机导入'));
    await tester.pumpAndSettle();
    expect(state.scans, 1);
    expect(find.text('正文较长，已截断到上限'), findsOneWidget);
    await tester.tap(find.text('Monthly'));
    await tester.enterText(find.byType(TextField).last, '运营');
    await tester.pumpAndSettle();
    expect(find.text('Monthly'), findsNothing);
    await tester.tap(find.text('全选匹配项'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Daily'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('导入所选 (2)'));
    await tester.pumpAndSettle();
    expect(state.selected, unorderedEquals(['Monthly', 'Weekly']));
    expect(find.textContaining('导入了 2 个'), findsOneWidget);
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  });

  testWidgets('刷新本机列表后仍保留可用的勾选项', (tester) async {
    await show(tester);
    await tester.tap(find.text('从本机导入'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Monthly'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('重新扫描'));
    await tester.pumpAndSettle();
    expect(state.scans, 2);
    expect(find.text('导入所选 (1)'), findsOneWidget);
    await tester.tap(find.text('导入所选 (1)'));
    await tester.pumpAndSettle();
    expect(state.selected, ['Monthly']);
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  });

  testWidgets('本机部分导入后仅重试未成功的选择', (tester) async {
    state.partial = true;
    await show(tester);
    await tester.tap(find.text('从本机导入'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Daily'));
    await tester.tap(find.text('Weekly'));
    await tester.pump();
    await tester.tap(find.text('导入所选 (2)'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Weekly（已存在）'), findsOneWidget);
    state.partial = false;
    await tester.tap(find.text('导入所选 (1)'));
    await tester.pumpAndSettle();
    expect(state.selected, ['Weekly']);
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  });

  testWidgets('技能列表读取失败后可以重试', (tester) async {
    state.skillsLoaded = false;
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          theme: PB.theme(),
          home: const Scaffold(
            body: SingleChildScrollView(child: SkillsLibrarySection()),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(state.loads, 1);
    expect(find.text('重试'), findsOneWidget);
    await tester.tap(find.text('重试'));
    await tester.pump();
    expect(state.loads, 2);
  });

  testWidgets('搜索中的窗口变窄时保留焦点与筛选', (tester) async {
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await show(tester);
    await tester.enterText(find.byType(TextField), '每日');
    await tester.binding.setSurfaceSize(const Size(320, 630));
    await tester.pumpAndSettle();
    expect(
      tester.widget<EditableText>(find.byType(EditableText)).focusNode.hasFocus,
      isTrue,
    );
    expect(find.text('提醒'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('长错误与窄屏键盘不遮挡保存按钮', (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 560);
    addTearDown(tester.view.reset);
    await show(tester);
    await tester.tap(find.byTooltip('编辑').first);
    await tester.pumpAndSettle();
    final title = find.widgetWithText(TextField, '标题');
    await tester.enterText(title, '改名');
    state.error = '远端服务返回了错误。' * 100;
    tester.view.viewInsets = const FakeViewPadding(bottom: 300);
    await tester.pumpAndSettle();
    await tester.tap(find.text('保存'));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(find.text('保存').hitTestable(), findsOneWidget);
  });
}
