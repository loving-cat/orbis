import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/model_setup_gate.dart';

class _SetupState extends AppState {
  Map<String, dynamic>? lastProbe;
  Map<String, dynamic>? lastSavedGroup;
  final List<Map<String, dynamic>> botUpdates = [];
  String? savedUserName;
  bool dismissed = false;
  Map<String, dynamic> probeResponse = const {};

  @override
  Bot? get mainBot => Bot(id: 'bot_main', name: '助手', role: 'main');

  @override
  Future<Map<String, dynamic>> testModelGroup(Map<String, dynamic> body) async {
    lastProbe = body;
    return probeResponse;
  }

  @override
  Future<String?> saveModelGroup(Map<String, dynamic> patch) async {
    lastSavedGroup = patch;
    modelGroups = [
      ModelGroup(
        id: 'mg_new',
        name: '${patch['name']}',
        baseUrl: '${patch['baseUrl']}',
        api: '${patch['api']}',
        models: [
          for (final m in (patch['models'] as List))
            ModelSpec.fromJson((m as Map).cast<String, dynamic>()),
        ],
      ),
    ];
    modelGroupsLoaded = true;
    // 模拟真实 _Root：保存成功立刻 notify，触发 needsModelSetup 变 false 卸载 ModelSetupGate
    notifyListeners();
    return null;
  }

  @override
  Future<void> updateBot(String id, Map<String, dynamic> patch) async {
    botUpdates.add({'id': id, ...patch});
  }

  @override
  Future<bool> saveUserName(String name) async {
    savedUserName = name;
    userName = name;
    return true;
  }

  @override
  void dismissModelSetup() {
    dismissed = true;
    super.dismissModelSetup();
  }
}

void main() {
  testWidgets('预设切换、OpenCode Go 子协议切换与真鉴权拉模型', (tester) async {
    final state = _SetupState()
      ..modelGroupsLoaded = true
      ..probeResponse = {
        'ok': true,
        'ms': 42,
        'count': 2,
        'keyVerified': true,
        'suggestedBaseUrl': 'https://opencode.ai/inference/go/anthropic',
        'models': ['text-embedding-3-small', 'qwen4-max'],
      };
    addTearDown(state.dispose);

    await tester.pumpWidget(
      AppScope(
        state: state,
        child: const MaterialApp(home: ModelSetupGate()),
      ),
    );
    expect(find.text('第 1/2 步 · 接入模型'), findsOneWidget);
    expect(find.textContaining('https://amr-link.open-design.ai/v1'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('preset-opencode-go')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('preset-variant-anthropic')));
    await tester.pumpAndSettle();
    expect(find.textContaining('https://opencode.ai/inference/go/anthropic'), findsOneWidget);

    await tester.enterText(find.byKey(const ValueKey('model-setup-key')), 'oc_sk_demo');
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('model-setup-verify')));
    await tester.pumpAndSettle();

    expect(state.lastProbe?['verifyKey'], isTrue);
    expect(state.lastProbe?['api'], 'anthropic-messages');
    expect(state.lastProbe?['preferredModels'], isA<List>());
    expect(find.textContaining('已自动补全地址为 https://opencode.ai/inference/go/anthropic'), findsOneWidget);
    expect(find.byKey(const ValueKey('model-setup-option-qwen4-max')), findsOneWidget);
    expect(
      tester.widget<ChoiceChip>(find.byKey(const ValueKey('model-setup-option-qwen4-max'))).selected,
      isTrue,
    );
  });

  testWidgets('保存后即便页面立即被卸载，仍会绑定默认模型与用户称呼', (tester) async {
    final state = _SetupState()
      ..modelGroupsLoaded = true
      ..probeResponse = {
        'ok': true,
        'ms': 10,
        'count': 1,
        'keyVerified': true,
        'models': ['deepseek-v4.1-flash'],
      };
    addTearDown(state.dispose);

    await tester.pumpWidget(
      AppScope(
        state: state,
        child: MaterialApp(
          home: Builder(
            builder: (context) {
              final app = AppScope.of(context);
              return app.needsModelSetup
                  ? const ModelSetupGate()
                  : const Scaffold(body: Text('HOME'));
            },
          ),
        ),
      ),
    );

    await tester.tap(find.byKey(const ValueKey('preset-opencode-go')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('model-setup-key')), 'oc_sk_demo');
    await tester.enterText(find.byKey(const ValueKey('model-setup-username')), 'Alex');
    final verifyBtn = find.byKey(const ValueKey('model-setup-verify'));
    await tester.ensureVisible(verifyBtn);
    await tester.tap(verifyBtn);
    await tester.pumpAndSettle();
    expect(state.lastProbe?['verifyKey'], isTrue);

    final saveBtn = find.byKey(const ValueKey('model-setup-save'));
    await tester.ensureVisible(saveBtn);
    await tester.tap(saveBtn);
    await tester.pumpAndSettle();

    expect(find.text('HOME'), findsOneWidget);
    expect(state.lastSavedGroup?['baseUrl'], 'https://opencode.ai/inference/go/openai/v1');
    expect(state.botUpdates, [
      {'id': 'bot_main', 'model': 'mg_new/deepseek-v4.1-flash'},
    ]);
    expect(state.savedUserName, 'Alex');
  });

  testWidgets('稍后再说触发 dismissModelSetup', (tester) async {
    final state = _SetupState()..modelGroupsLoaded = true;
    addTearDown(state.dispose);

    await tester.pumpWidget(
      AppScope(
        state: state,
        child: const MaterialApp(home: ModelSetupGate()),
      ),
    );
    final later = find.byKey(const ValueKey('model-setup-later'));
    await tester.ensureVisible(later);
    await tester.tap(later);
    await tester.pump();
    expect(state.dismissed, isTrue);
  });
}
