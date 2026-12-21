import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/decision_mode.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/decision_section.dart';
import 'package:pi_bot/widgets/group_limits_section.dart';
import 'package:pi_bot/widgets/model_group_editor.dart';

class _State extends AppState {
  Map<String, dynamic>? savedLimits;
  Map<String, dynamic>? savedPolicy;

  @override
  Future<bool> saveGroupLimits(Map<String, dynamic> patch) async {
    savedLimits = patch;
    return true;
  }

  @override
  Future<bool> savePolicy(Map<String, dynamic> patch) async {
    savedPolicy = patch;
    return true;
  }
}

void main() {
  late _State state;

  setUp(() => state = _State());
  tearDown(() => state.dispose());

  Future<void> show(
    WidgetTester tester,
    Widget child, {
    double width = 860,
  }) async {
    final locale = LocaleController(initial: AppLanguage.en);
    addTearDown(locale.dispose);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.binding.setSurfaceSize(Size(width, 920));
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: L10n(
          controller: locale,
          child: MaterialApp(
            theme: PB.theme(),
            home: Scaffold(
              body: SingleChildScrollView(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: child,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
  }

  testWidgets('模型摘要在窄屏独占整行，删除入口只属于自定义组', (tester) async {
    state.modelGroups = [
      ModelGroup(
        id: 'default',
        name: 'Main provider',
        baseUrl: 'https://example.com/v1',
        builtin: true,
        hasKey: true,
        keyMasked: 'ab…cd',
      ),
      ModelGroup(
        id: 'custom',
        name: 'Second',
        baseUrl: 'https://example.org/v1',
        models: [ModelSpec(id: 'reasoning')],
      ),
    ];
    await show(tester, const ModelGroupsSection(), width: 320);
    final summary = find.byKey(
      const ValueKey('model-summary-custom-reasoning'),
    );
    expect(tester.getSize(summary).width, greaterThan(230));
    expect(find.text('Built-in'), findsOneWidget);
    expect(find.text('In use'), findsNothing, reason: '内置组不一定正在使用');
    expect(find.textContaining('ab…cd'), findsOneWidget);
    expect(find.text('Edit'), findsNWidgets(2));
    final delete = find.byTooltip('Delete');
    expect(delete, findsOneWidget);
    await tester.tap(delete);
    await tester.pumpAndSettle();
    expect(find.text('Delete “Second”?'), findsOneWidget);
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(find.text('Second'), findsOneWidget);
  });

  testWidgets('群聊参数逐行右对齐，窄屏分行仍能保存正在编辑的分钟数', (tester) async {
    await show(tester, const GroupLimitsSection());
    final fields = find.byType(TextField);
    expect(fields, findsNWidgets(5));
    double top(int i) => tester.getTopLeft(fields.at(i)).dy;
    final s = L10n.ofLanguage(AppLanguage.en);
    final firstLabel = find.text(s.t('limits.turnMinutes'));
    for (var i = 0; i < 5; i++) {
      final rect = tester.getRect(fields.at(i));
      expect(rect.width, inInclusiveRange(74, 130));
      expect(rect.height, inInclusiveRange(32, 38));
      expect(rect.right, closeTo(tester.getRect(fields.first).right, 1));
      if (i > 0) expect(top(i), greaterThan(top(i - 1)));
    }
    expect(
      tester.getRect(firstLabel).right,
      lessThan(tester.getRect(fields.first).left),
    );
    await tester.enterText(fields.first, '23');
    await tester.binding.setSurfaceSize(const Size(320, 920));
    await tester.pumpAndSettle();
    expect(top(1), greaterThan(top(0)));
    expect(tester.getRect(firstLabel).bottom, lessThan(top(0)));
    final field = tester.widget<EditableText>(find.byType(EditableText).first);
    expect(field.focusNode.hasFocus, isTrue, reason: '窗口缩窄后继续编辑原字段');
    expect(tester.takeException(), isNull);
    await tester.ensureVisible(find.text('Save'));
    await tester.tap(find.text('Save'));
    await tester.pump();
    expect(state.savedLimits?['turnMaxMs'], 23 * 60000);
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
  });

  testWidgets('官方服务信息为只读属性行，调整宽度后密钥可继续编辑', (tester) async {
    await show(tester, const DecisionSection());
    double top(String text) => tester.getTopLeft(find.text(text)).dy;
    expect(
      top(kDecisionOfficialModel),
      greaterThan(top(kDecisionOfficialBaseUrl)),
    );
    final s = L10n.ofLanguage(AppLanguage.en);
    final label = find.text(s.t('decision.key'));
    final key = find.byType(TextField);
    expect(tester.getRect(label).right, lessThan(tester.getRect(key).left));
    expect(tester.getSize(key).width, lessThan(440));
    for (final value in [kDecisionOfficialModel, kDecisionOfficialBaseUrl]) {
      expect(
        tester.getRect(find.text(value)).right,
        closeTo(tester.getRect(key).right, 2),
      );
    }
    await tester.enterText(key, 'sample-value');
    await tester.binding.setSurfaceSize(const Size(320, 920));
    await tester.pumpAndSettle();
    expect(
      top(kDecisionOfficialModel),
      greaterThan(top(kDecisionOfficialBaseUrl)),
    );
    final field = tester.widget<TextField>(key);
    expect(field.obscureText, isTrue);
    expect(field.controller!.text, 'sample-value');
    expect(tester.getRect(label).bottom, lessThan(tester.getRect(key).top));
    expect(
      tester
          .widget<EditableText>(
            find.descendant(of: key, matching: find.byType(EditableText)),
          )
          .focusNode
          .hasFocus,
      isTrue,
    );
    expect(find.text('Save'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('自定义服务地址、密钥和模型输入框同宽、同列', (tester) async {
    state.decision = {
      'mode': 'custom',
      'baseUrl': 'https://example.test/v1',
      'model': 'test',
    };
    await show(tester, const DecisionSection());
    final fields = find.byType(TextField);
    final s = L10n.ofLanguage(AppLanguage.en);
    expect(fields, findsNWidgets(3));
    for (final (i, key) in [
      'decision.url',
      'decision.key',
      'decision.model',
    ].indexed) {
      final label = tester.getRect(find.text(s.t(key)));
      final input = tester.getRect(fields.at(i));
      expect(label.right, lessThan(input.left));
      expect(input.center.dy, closeTo(label.center.dy, 1));
      expect(input.width, closeTo(tester.getSize(fields.first).width, 1));
      expect(input.height, inInclusiveRange(32, 38));
    }
  });

  testWidgets('最小桌面窗口的内容宽度下，数字和服务地址仍在标签右侧', (tester) async {
    final s = L10n.ofLanguage(AppLanguage.en);
    for (final (form, key) in [
      (const GroupLimitsSection(), 'limits.turnMinutes'),
      (const DecisionSection(), 'decision.key'),
    ]) {
      await show(tester, form, width: 556);
      final field = tester.getRect(find.byType(TextField).first);
      final label = tester.getRect(find.text(s.t(key)));
      expect(field.left, greaterThan(label.right));
      expect(field.bottom, greaterThan(label.top));
      expect(field.top, lessThan(label.bottom));
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('放大字号后文件权限在小屏纵向排列，选中只读仍写入 deny', (tester) async {
    tester.platformDispatcher.textScaleFactorTestValue = 1.6;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    await show(tester, const GroupLimitsSection(), width: 320);
    final readOnly = find.text('Read-only');
    expect(
      tester.getTopLeft(readOnly).dy,
      greaterThan(tester.getTopLeft(find.text('Ask first')).dy),
    );
    await tester.ensureVisible(readOnly);
    await tester.tap(readOnly);
    await tester.pump();
    expect(state.savedPolicy, {'dangerous': 'deny'});
    await tester.pump(const Duration(seconds: 3));
    await tester.pumpAndSettle();
  });
}
