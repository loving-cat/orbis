import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/widgets/settings_style.dart';
import 'package:pi_bot/theme.dart';
import 'package:pi_bot/widgets/decision_section.dart';
import 'package:pi_bot/widgets/group_limits_section.dart';
import 'package:pi_bot/widgets/user_name_section.dart';

class _State extends AppState {
  bool fail = false;
  int names = 0;
  int probes = 0;
  Map<String, dynamic>? budget;
  Map<String, dynamic>? policyPatch;
  final decisions = <Map<String, dynamic>>[];
  Map<String, dynamic>? answer;
  void externalUpdate() => notifyListeners();

  @override
  Future<bool> saveUserName(String value) async {
    names++;
    if (fail) return false;
    userName = value;
    notifyListeners();
    return true;
  }

  @override
  Future<bool> saveGroupLimits(Map<String, dynamic> patch) async {
    budget = patch;
    if (fail) return false;
    groupLimits = {...groupLimits, ...patch.cast<String, int>()};
    notifyListeners();
    return true;
  }

  @override
  Future<bool> savePolicy(Map<String, dynamic> patch) async {
    policyPatch = patch;
    if (fail) return false;
    policy = {...policy, ...patch};
    notifyListeners();
    return true;
  }

  @override
  Future<Map<String, dynamic>?> saveDecision(Map<String, dynamic> patch) async {
    decisions.add(patch);
    if (fail) return null;
    decision = {...decision, ...patch}..remove('apiKey');
    notifyListeners();
    return decision;
  }

  @override
  Future<Map<String, dynamic>?> probeDecision({
    String? baseUrl,
    String? apiKey,
    String? mode,
  }) async {
    probes++;
    return answer;
  }
}

void main() {
  late _State state;
  setUp(() => state = _State()..userName = 'Alex');
  tearDown(() => state.dispose());
  Future<void> show(WidgetTester tester, Widget form) async {
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.binding.setSurfaceSize(const Size(920, 1000));
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          theme: PB.theme(),
          home: Scaffold(body: SingleChildScrollView(child: form)),
        ),
      ),
    );
    await tester.pump();
  }

  Future<void> tap(WidgetTester tester, String title) async {
    final text = find.text(title);
    await tester.ensureVisible(text);
    await tester.tap(text);
    await tester.pumpAndSettle();
  }

  Future<void> save(WidgetTester tester) async {
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyS);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
  }

  Future<void> finish(WidgetTester tester) async {
    await tester.pump(const Duration(seconds: 6));
    await tester.pumpAndSettle();
  }

  final fields = find.byType(TextField);
  String value(WidgetTester tester, int i) =>
      tester.widget<TextField>(fields.at(i)).controller!.text;

  testWidgets('称呼回到原值即取消修改，外部刷新时守住草稿，撤销取最新服务端值', (tester) async {
    final events = <bool>[];
    await show(tester, UserNameSection(onDirty: events.add));
    await tester.enterText(fields, 'Nova');
    await tester.pump();
    expect(find.text('撤销修改'), findsOneWidget);
    await tester.enterText(fields, 'Alex');
    await tester.pump();
    expect(find.text('保存'), findsNothing);
    await tester.enterText(fields, 'Nova');
    state.userName = 'Sam';
    state.externalUpdate();
    await tester.pump();
    expect(value(tester, 0), 'Nova');
    await tap(tester, '撤销修改');
    expect(value(tester, 0), 'Sam');
    expect(state.names, 0);
    expect(events, [true, false, true, false]);
  });

  testWidgets('快捷键不提交输入法候选，称呼保存失败时不丢稿或假报成功', (tester) async {
    state.fail = true;
    await show(tester, const UserNameSection());
    await tester.enterText(fields, 'Nova');
    final c = tester.widget<TextField>(fields).controller!;
    c.value = c.value.copyWith(composing: const TextRange(start: 0, end: 2));
    await save(tester);
    expect(state.names, 0);
    c.clearComposing();
    await save(tester);
    expect(state.names, 1);
    expect(find.textContaining('保存未成功'), findsOneWidget);
    expect(find.text('保存'), findsOneWidget);
    expect(value(tester, 0), 'Nova');
    state.fail = false;
    await tap(tester, '保存');
    expect(state.userName, 'Nova');
    expect(find.text('撤销修改'), findsNothing);
    await finish(tester);
  });

  testWidgets('群聊预算五个整数各有上下限，非法值不允许保存，合法分钟数转换为毫秒', (tester) async {
    final events = <bool>[];
    await show(tester, GroupLimitsSection(onDirty: events.add));
    expect(value(tester, 3), '40');
    for (final (i, max) in [60, 50, 50, 50, 120].indexed) {
      for (final invalid in ['', '0', '1.5', '0xF', '${max + 1}']) {
        await tester.enterText(fields.at(i), invalid);
        await tester.pump();
        expect(find.text('填写 1 到 $max 的整数'), findsOneWidget);
        await save(tester);
        expect(state.budget, isNull);
      }
      await tester.enterText(fields.at(i), '$max');
      await tester.pump();
      expect(find.textContaining('的整数'), findsNothing);
    }
    await save(tester);
    expect(state.budget, {
      'turnMaxMs': 3600000,
      'leadTurns': 50,
      'memberTurns': 50,
      'maxRuns': 50,
      'maxSteps': 120,
    });
    expect(find.text('撤销修改'), findsNothing);
    expect(events, [true, false]);
    await finish(tester);
  });

  testWidgets('即时规矩开关不提交预算草稿，预算写入失败可撤销', (tester) async {
    await show(tester, const GroupLimitsSection());
    await tester.enterText(fields.first, '29');
    await tester.pump();
    await tester.tap(find.byType(SettingsToggleRow));
    await tester.pumpAndSettle();
    expect(state.policyPatch, {'requireProof': true});
    expect(value(tester, 0), '29');
    expect(state.budget, isNull);
    state.fail = true;
    await tap(tester, '保存');
    expect(find.textContaining('保存未成功'), findsOneWidget);
    expect(value(tester, 0), '29');
    await tap(tester, '撤销修改');
    expect(value(tester, 0), '10');
    await finish(tester);
  });

  testWidgets('切换服务器后不把原服务器的预算写入新目标', (tester) async {
    await show(tester, const GroupLimitsSection());
    await tester.enterText(fields.first, '18');
    state.api = Api('https://example.invalid', null);
    state.externalUpdate();
    await tester.pump();
    await save(tester);
    expect(state.budget, isNull);
    expect(value(tester, 0), '18');
    await tap(tester, '撤销修改');
    expect(value(tester, 0), '10');
    await finish(tester);
  });

  testWidgets('macOS 使用 Command 保存称呼，切换服务器后保留草稿但不跨服务器写入', (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.macOS;
    try {
      await show(tester, const UserNameSection());
      await tester.enterText(fields, 'June');
      await tester.pump();
      await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyS);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
      await tester.pumpAndSettle();
      expect(state.userName, 'June');
      await tester.enterText(fields, 'May');
      state.api = Api('https://example.invalid', null);
      state.externalUpdate();
      await tester.pump();
      await tap(tester, '保存');
      expect(state.names, 1);
      expect(value(tester, 0), 'May');
      await finish(tester);
    } finally {
      debugDefaultTargetPlatformOverride = null;
    }
  });

  testWidgets('脱敏时提示远程决策暂停，关闭后仍使用原配置', (tester) async {
    state.decision = {'enabled': true};
    state.desktopSettings = {'privacyMasking': true};
    await show(tester, const DecisionSection());
    final notice = find.textContaining('已暂停远程快速决策');
    expect(notice, findsOneWidget);
    expect(
      tester
          .widget<SettingsToggleRow>(find.byType(SettingsToggleRow))
          .onChanged,
      isNull,
    );
    state.desktopSettings = {'privacyMasking': false};
    state.externalUpdate();
    await tester.pump();
    expect(notice, findsNothing);
    final toggle = tester.widget<SettingsToggleRow>(
      find.byType(SettingsToggleRow),
    );
    expect(toggle.value, isTrue);
    expect(toggle.onChanged, isNotNull);
    expect(state.decisions, isEmpty);
  });

  testWidgets('启停不提交密钥，切换接入方式需确认，写入失败后草稿仍在', (tester) async {
    final events = <bool>[];
    await show(tester, DecisionSection(onDirty: events.add));
    await tester.enterText(fields, 'draft');
    await tester.pump();
    await tester.tap(find.byType(SettingsToggleRow));
    await tester.pumpAndSettle();
    expect(state.decisions.single, {'enabled': true});
    expect(find.text('保存'), findsOneWidget);
    expect(value(tester, 0), 'draft');
    await tap(tester, '自定义');
    await tap(tester, '继续编辑');
    expect(state.decisions, hasLength(1));
    state.fail = true;
    await tap(tester, '保存');
    expect(value(tester, 0), 'draft');
    expect(find.textContaining('保存未成功'), findsOneWidget);
    state.fail = false;
    await tap(tester, '自定义');
    await tap(tester, '放弃修改');
    expect(state.decisions.last, {'mode': 'custom'});
    expect(value(tester, 1), isEmpty);
    expect(find.text('撤销修改'), findsNothing);
    expect(events, [true, false]);
    await finish(tester);
  });

  testWidgets('已有密钥时切换服务商先确认，取消后不改设置', (tester) async {
    state.decision = {'mode': 'typesafe', 'hasApiKey': true};
    await show(tester, const DecisionSection());
    await tap(tester, '自定义');
    expect(state.decisions, isEmpty);
    expect(find.textContaining('已保存的凭据'), findsOneWidget);
    await tap(tester, '继续编辑');
    expect(state.decisions, isEmpty);
    expect(fields, findsOneWidget);
  });

  testWidgets('已填写密钥后更换服务地址不可沿用旧密钥保存或探测', (tester) async {
    state.decision = {
      'mode': 'custom',
      'baseUrl': 'https://a.example',
      'model': 'old',
    };
    await show(tester, const DecisionSection());
    await tester.enterText(fields.at(1), 'old-value');
    await tester.enterText(fields.first, 'https://b.example');
    await tester.pump();
    expect(find.textContaining('服务地址已更改'), findsOneWidget);
    await save(tester);
    expect(state.decisions, isEmpty);
    expect(
      tester.widget<OutlinedButton>(find.byType(OutlinedButton)).onPressed,
      isNull,
    );
    await tester.enterText(fields.at(1), '');
    await tester.enterText(fields.at(1), 'new-value');
    await save(tester);
    expect(state.decisions.single['apiKey'], 'new-value');
    expect(value(tester, 1), isEmpty);
    await finish(tester);
  });

  testWidgets('自定义服务被远端替换，草稿不能再保存，撤销后按最新配置重新渲染', (tester) async {
    state.decision = {
      'mode': 'custom',
      'baseUrl': 'https://a.example',
      'model': 'old',
    };
    await show(tester, const DecisionSection());
    await tester.enterText(fields.at(1), 'old-value');
    state.decision = {'mode': 'typesafe'};
    state.externalUpdate();
    await tester.pump();
    expect(find.textContaining('服务配置已更新'), findsOneWidget);
    await save(tester);
    expect(state.decisions, isEmpty);
    await tap(tester, '撤销修改');
    expect(fields, findsOneWidget);
    expect(value(tester, 0), isEmpty);
  });

  testWidgets('探测返回无效模型结构时给出错误，不打开伪选择框', (tester) async {
    state.answer = {
      'ok': true,
      'models': {'model': 1},
    };
    await show(tester, const DecisionSection());
    await tap(tester, L10n.ofLanguage(AppLanguage.zh).t('decision.probe'));
    expect(tester.takeException(), isNull);
    expect(find.text('连不上'), findsOneWidget);
    expect(find.byType(AlertDialog), findsNothing);
    await finish(tester);
  });
}
