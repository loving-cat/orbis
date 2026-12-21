import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/model_group_editor.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _EditorState extends AppState {
  Map<String, dynamic>? saved;
  String? deleted;
  @override
  Future<void> deleteModelGroup(String id) async {
    deleted = id;
  }

  Map<String, dynamic>? probed;
  Map<String, dynamic> result = const {};
  Map<String, dynamic> options = const {};

  @override
  Future<Map<String, dynamic>> testModelGroup(
    Map<String, dynamic> patch,
  ) async {
    probed = patch;
    return result;
  }

  @override
  Future<Map<String, dynamic>> loadThinkingOptions() async => options;

  @override
  Future<String?> saveModelGroup(Map<String, dynamic> patch) async {
    saved = patch;
    modelGroups = [
      ModelGroup(
        id: patch['id'] as String? ?? 'group-test',
        name: patch['name'] as String,
        baseUrl: patch['baseUrl'] as String,
        api: patch['api'] as String,
        models: (patch['models'] as List)
            .map((model) => ModelSpec.fromJson(model as Map<String, dynamic>))
            .toList(),
      ),
    ];
    notifyListeners();
    return null;
  }
}

void main() {
  late _EditorState state;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    state = _EditorState();
  });

  tearDown(() => state.dispose());

  ModelGroup mixedGroup() => ModelGroup(
    id: 'group-test',
    name: '测试模型组',
    baseUrl: '',
    models: [
      ModelSpec(id: 'model-a', contextWindow: 12000, maxTokens: 2000),
      ModelSpec(id: 'model-b', contextWindow: 64000, maxTokens: 4000),
    ],
  );

  Future<void> showGroups(WidgetTester tester, {ModelGroup? group}) async {
    if (group != null) state.modelGroups = [group];
    await tester.pumpWidget(
      AppScope(
        state: state,
        child: const MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(child: ModelGroupsSection()),
          ),
        ),
      ),
    );
  }

  Future<void> open(WidgetTester tester, {ModelGroup? group}) async {
    await showGroups(tester, group: group);
    await tester.tap(find.text(group == null ? '添加' : '编辑'));
    await tester.pumpAndSettle();
    await tester.tap(
      find.byKey(ValueKey(group == null ? 'add-model' : 'choose-model-0')),
    );
    await tester.pumpAndSettle();
  }

  Future<void> enter(WidgetTester tester, String key, String value) async {
    final field = find.byKey(ValueKey(key));
    await tester.ensureVisible(field);
    await tester.enterText(field, value);
    await tester.pumpAndSettle();
  }

  Future<void> press(WidgetTester tester, String key) async {
    final button = find.byKey(ValueKey(key));
    await tester.ensureVisible(button);
    await tester.tap(button);
    await tester.pumpAndSettle();
  }

  Future<void> save(WidgetTester tester) async {
    await tester.tap(find.widgetWithText(FilledButton, '保存'));
    await tester.pumpAndSettle();
  }

  testWidgets('设置组列表逐模型显示不同容量，点击模型进入对应卡片', (tester) async {
    await showGroups(tester, group: mixedGroup());
    expect(
      find.text('上下文：12000 tokens · 最大输出：2000 tokens · 思考：不思考'),
      findsOneWidget,
    );
    expect(
      find.text('上下文：64000 tokens · 最大输出：4000 tokens · 思考：不思考'),
      findsOneWidget,
    );
    await press(tester, 'model-summary-group-test-model-b');
    expect(find.text('编辑模型组'), findsOneWidget);
    expect(
      tester
          .widget<TextField>(
            find.descendant(
              of: find.byKey(const ValueKey('model-id-1')),
              matching: find.byType(TextField),
            ),
          )
          .autofocus,
      isTrue,
    );
    expect(find.text('模型名（一行一个）'), findsNothing);
  });

  testWidgets('两个模型分别编辑保存，重新打开仍回显各自容量', (tester) async {
    await open(tester, group: mixedGroup());
    await enter(tester, 'model-context-0', '24000');
    await enter(tester, 'model-output-0', '3000');
    await press(tester, 'choose-model-1');
    expect(find.byKey(const ValueKey('model-context-0')), findsNothing);
    await enter(tester, 'model-context-1', '72000');
    await enter(tester, 'model-output-1', '5000');
    await press(tester, 'choose-model-0');
    expect(find.text('24000'), findsOneWidget);
    expect(find.text('3000'), findsOneWidget);
    await save(tester);
    expect(state.saved?['models'], [
      {
        'id': 'model-a',
        'name': 'model-a',
        'contextWindow': 24000,
        'maxTokens': 3000,
      },
      {
        'id': 'model-b',
        'name': 'model-b',
        'contextWindow': 72000,
        'maxTokens': 5000,
      },
    ]);
    expect(state.saved?.containsKey('apiKey'), isFalse);
    await tester.tap(find.text('编辑'));
    await tester.pumpAndSettle();
    for (final entry in {
      'model-context-0': '24000',
      'model-output-0': '3000',
      'model-context-1': '72000',
      'model-output-1': '5000',
    }.entries) {
      await press(tester, 'choose-model-${entry.key.split('-').last}');
      expect(
        tester
            .widget<TextFormField>(find.byKey(ValueKey(entry.key)))
            .initialValue,
        entry.value,
      );
    }
  });

  testWidgets('新增模型逐卡填写 ID 和容量，可分别添加', (tester) async {
    await open(tester);
    await enter(tester, 'model-id-0', 'model-a');
    await enter(tester, 'model-name-0', '自定义显示名');
    await enter(tester, 'model-context-0', '30000');
    await enter(tester, 'model-output-0', '3000');
    await press(tester, 'add-model');
    await enter(tester, 'model-id-1', 'model-b');
    await enter(tester, 'model-context-1', '70000');
    await enter(tester, 'model-output-1', '6000');
    await save(tester);
    expect(state.saved?['models'], [
      {
        'id': 'model-a',
        'name': '自定义显示名',
        'contextWindow': 30000,
        'maxTokens': 3000,
      },
      {
        'id': 'model-b',
        'name': 'model-b',
        'contextWindow': 70000,
        'maxTokens': 6000,
      },
    ]);
  });

  testWidgets('桌面快捷保存与底部保存按钮提交同一份模型配置', (tester) async {
    await open(tester, group: mixedGroup());
    await enter(tester, 'model-name-0', 'Primary');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyS);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pumpAndSettle();
    expect(state.saved?['models']?.first['name'], 'Primary');
    expect(find.byKey(const ValueKey('model-close')), findsNothing);
  });

  testWidgets('删除首模型后再添加，新卡片不复用旧容量或覆盖剩余模型', (tester) async {
    await open(tester, group: mixedGroup());
    await press(tester, 'choose-model-1');
    await enter(tester, 'model-output-1', '5000');
    await press(tester, 'choose-model-0');
    await press(tester, 'remove-model-0');
    await press(tester, 'add-model');
    await enter(tester, 'model-id-2', 'model-new');
    await save(tester);
    expect(state.saved?['models'], [
      {
        'id': 'model-b',
        'name': 'model-b',
        'contextWindow': 64000,
        'maxTokens': 5000,
      },
      {'id': 'model-new', 'name': 'model-new'},
    ]);
  });

  testWidgets('ID 重命名保持同卡片容量，不窜到另一个模型', (tester) async {
    await open(tester, group: mixedGroup());
    await enter(tester, 'model-id-0', 'model-renamed');
    await save(tester);
    expect(state.saved?['models'], [
      {
        'id': 'model-renamed',
        'name': 'model-renamed',
        'contextWindow': 12000,
        'maxTokens': 2000,
      },
      {
        'id': 'model-b',
        'name': 'model-b',
        'contextWindow': 64000,
        'maxTokens': 4000,
      },
    ]);
  });

  testWidgets('重复模型 ID 拦截，不静默覆盖已有模型', (tester) async {
    await open(tester, group: mixedGroup());
    await enter(tester, 'model-id-0', 'model-b');
    await save(tester);
    expect(state.saved, isNull);
    expect(find.textContaining('模型 ID 重复'), findsOneWidget);
  });

  testWidgets('容量非法值拦截，修正后仍可保存', (tester) async {
    await open(tester, group: mixedGroup());
    await enter(tester, 'model-output-0', '13000');
    await save(tester);
    expect(state.saved, isNull);
    expect(find.textContaining('最大输出不能超过上下文窗口'), findsOneWidget);
    await enter(tester, 'model-output-0', '0');
    await save(tester);
    expect(state.saved, isNull);
    expect(find.textContaining('正整数'), findsOneWidget);
    await enter(tester, 'model-output-0', '3000');
    await save(tester);
    expect(state.saved, isNotNull);
  });

  testWidgets('模型组搜索独立匹配模型、名称和地址，清空恢复全部摘要', (tester) async {
    final group = mixedGroup()..baseUrl = 'https://example.org';
    group.models[1].name = 'Owl';
    await showGroups(tester, group: group);
    for (final query in ['MODEL-B', 'owl']) {
      await enter(tester, 'model-groups-search', query);
      expect(
        find.byKey(const ValueKey('model-summary-group-test-model-b')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('model-summary-group-test-model-a')),
        findsNothing,
      );
    }
    await enter(tester, 'model-groups-search', 'example.org');
    expect(
      find.byKey(const ValueKey('model-summary-group-test-model-a')),
      findsOneWidget,
    );
    await enter(tester, 'model-groups-search', 'missing');
    expect(
      find.byKey(const ValueKey('model-summary-group-test-model-a')),
      findsNothing,
    );
    await press(tester, 'model-groups-clear');
    expect(
      find.byKey(const ValueKey('model-summary-group-test-model-a')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('model-summary-group-test-model-b')),
      findsOneWidget,
    );
  });

  testWidgets('可搜索长模型目录，跳至最后一项，保存校验会定位第一条错误草稿', (tester) async {
    final group = mixedGroup();
    group.models = List.generate(80, (i) => ModelSpec(id: 'row-$i'));
    await open(tester, group: group);
    await enter(tester, 'model-output-0', 'bogus');
    await enter(tester, 'model-directory-search', 'row-79');
    await press(tester, 'choose-model-79');
    expect(find.byKey(const ValueKey('model-context-79')), findsOneWidget);
    await enter(tester, 'model-name-79', 'Seventy nine');
    await save(tester);
    expect(state.saved, isNull);
    expect(find.text('bogus'), findsOneWidget);
    expect(find.textContaining('正整数'), findsOneWidget);
    await enter(tester, 'model-output-0', '1000');
    await save(tester);
    expect((state.saved!['models'] as List).last['name'], 'Seventy nine');
  });

  testWidgets('探测数据去重且异常值降级，初始空行不阻塞保存', (tester) async {
    state.result = {
      'ok': true,
      'count': {},
      'ms': [],
      'models': ['foo', 'foo', 12, {}, '  bar  ', ''],
    };
    state.options = {
      'formats': 5,
      'upstreamValues': ['foo', null],
      'levels': 'bad',
    };
    await showGroups(tester);
    await tester.tap(find.text('添加'));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('choose-model-0')), findsNothing);
    await enter(tester, 'model-group-key', 'new-value');
    await press(tester, 'model-probe');
    expect(state.probed?['apiKey'], 'new-value');
    await press(tester, 'model-autofill');
    expect(find.byKey(const ValueKey('choose-model-2')), findsNothing);
    expect(find.text('foo'), findsWidgets);
    expect(find.text('bar'), findsWidgets);
    await save(tester);
    expect(state.saved?['models'], [
      {'id': 'foo', 'name': 'foo'},
      {'id': 'bar', 'name': 'bar'},
    ]);
  });

  testWidgets('关闭编辑器时可以继续编辑或确认放弃，移动端切换模型不丢输入', (tester) async {
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.binding.setSurfaceSize(const Size(340, 690));
    await showGroups(tester, group: mixedGroup());
    await press(tester, 'model-summary-group-test-model-b');
    await enter(tester, 'model-name-1', 'Owl');
    await press(tester, 'model-directory-open');
    await press(tester, 'choose-model-0');
    await enter(tester, 'model-name-0', 'Robin');
    await press(tester, 'model-directory-open');
    await press(tester, 'choose-model-1');
    expect(find.text('Owl'), findsWidgets);
    await press(tester, 'model-close');
    await press(tester, 'model-continue');
    expect(find.text('Owl'), findsWidgets);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    await press(tester, 'model-discard');
    expect(find.byKey(const ValueKey('model-name-1')), findsNothing);
    expect(state.saved, isNull);
  });

  testWidgets('电脑端 760×520 保留目录与工作区，批量探测直接保存且不覆盖已有模型', (tester) async {
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.binding.setSurfaceSize(const Size(760, 520));
    state.result = {
      'ok': true,
      'models': ['model-b', 'model-c', '\nmodel-c', 'bad\nid'],
    };
    await open(tester, group: mixedGroup());
    final nav = find.byKey(const ValueKey('choose-model-0'));
    final detail = find.byKey(const ValueKey('model-id-0'));
    expect(tester.getRect(nav).right, lessThan(tester.getRect(detail).left));
    await enter(tester, 'model-name-0', 'First');
    await press(tester, 'add-model');
    await press(tester, 'model-connection');
    await press(tester, 'model-probe');
    await press(tester, 'model-autofill');
    expect(tester.takeException(), isNull);
    expect(find.byKey(const ValueKey('choose-model-2')), findsNothing);
    expect(find.byKey(const ValueKey('choose-model-3')), findsOneWidget);
    expect(
      find.widgetWithText(FilledButton, '保存').hitTestable(),
      findsOneWidget,
    );
    await save(tester);
    final models = state.saved!['models'] as List;
    expect(models.map((e) => e['id']), ['model-a', 'model-b', 'model-c']);
    expect(models.first['name'], 'First');
    expect(models.first['contextWindow'], 12000);
    expect(models.last.containsKey('contextWindow'), isFalse);
  });

  testWidgets('仅填显示名的未完成模型不能丢失，保存时回到该模型', (tester) async {
    state.result = {
      'ok': true,
      'models': ['foo'],
    };
    await open(tester);
    await enter(tester, 'model-name-0', 'Keep');
    await press(tester, 'model-connection');
    await press(tester, 'model-probe');
    await press(tester, 'model-autofill');
    await save(tester);
    expect(state.saved, isNull);
    expect(find.text('Keep'), findsOneWidget);
    await enter(tester, 'model-id-0', 'kept');
    await save(tester);
    final models = state.saved!['models'] as List;
    expect(models.map((e) => e['id']), ['kept', 'foo']);
  });

  testWidgets('探测后修改地址不再允许填入上一服务商结果', (tester) async {
    state.result = {
      'ok': true,
      'models': ['foo'],
    };
    await showGroups(tester);
    await tester.tap(find.text('添加'));
    await tester.pumpAndSettle();
    await press(tester, 'model-probe');
    expect(find.byKey(const ValueKey('model-autofill')), findsOneWidget);
    await enter(tester, 'model-group-url', 'https://other.example.org');
    expect(find.byKey(const ValueKey('model-autofill')), findsNothing);
  });

  testWidgets('切换预设、变体和手改地址均先清空明文密钥', (tester) async {
    await showGroups(tester);
    await tester.tap(find.text('添加'));
    await tester.pumpAndSettle();
    await press(tester, 'preset-opendesign');
    for (final next in [
      'preset-opencode-go',
      'preset-variant-anthropic',
      'manual',
    ]) {
      await enter(tester, 'model-group-key', 'test-value');
      if (next == 'manual') {
        await enter(tester, 'model-group-url', 'https://other.example.org');
      } else {
        await press(tester, next);
      }
      final key = tester.widget<TextField>(
        find.byKey(const ValueKey('model-group-key')),
      );
      expect(key.controller!.text, isEmpty);
      expect(find.textContaining('已更换接口地址'), findsOneWidget);
      await press(tester, 'model-probe');
      expect(state.probed!.containsKey('apiKey'), isFalse);
    }
  });

  testWidgets('编辑中切换 Orbis 服务端，不能向新目标探测或保存旧草稿', (tester) async {
    await showGroups(tester, group: mixedGroup());
    await tester.tap(find.text('编辑'));
    await tester.pumpAndSettle();
    await enter(tester, 'model-group-key', 'test-value');
    state.api = Api('https://other.example.org', null);
    await press(tester, 'model-probe');
    expect(state.probed, isNull);
    await save(tester);
    expect(state.saved, isNull);
    expect(find.textContaining('服务端已切换'), findsOneWidget);
  });

  testWidgets('确认删除期间切换服务端不可移除新主机模型组', (tester) async {
    await showGroups(tester, group: mixedGroup());
    await tester.tap(find.byTooltip('删除'));
    await tester.pumpAndSettle();
    state.api = Api('https://other.example.org', null);
    await tester.tap(find.text('删除'));
    await tester.pumpAndSettle();
    expect(state.deleted, isNull);
    expect(find.textContaining('服务端已切换'), findsOneWidget);
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
  });

  testWidgets('切换模型保留搜索，追加新模型时清除过滤并定位', (tester) async {
    await open(tester, group: mixedGroup());
    await enter(tester, 'model-directory-search', 'model-b');
    await press(tester, 'choose-model-1');
    String query() => tester
        .widget<TextField>(find.byKey(const ValueKey('model-directory-search')))
        .controller!
        .text;
    expect(query(), 'model-b');
    expect(find.byKey(const ValueKey('choose-model-0')), findsNothing);
    await press(tester, 'add-model');
    expect(query(), isEmpty);
    expect(find.byKey(const ValueKey('model-id-2')), findsOneWidget);
  });

  for (final size in [const Size(760, 320), const Size(390, 300)]) {
    testWidgets('横屏或键盘压缩至 $size 时可从连接切换到编辑、添加、返回和保存', (tester) async {
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.binding.setSurfaceSize(size);
      await showGroups(tester, group: mixedGroup());
      await tester.tap(find.text('编辑'));
      await tester.pumpAndSettle();
      if (size.width < 640) await press(tester, 'model-directory-open');
      await press(tester, 'choose-model-0');
      await press(tester, 'add-model');
      await enter(tester, 'model-id-2', 'third');
      await press(
        tester,
        size.width < 640 ? 'model-mobile-connection' : 'model-connection',
      );
      expect(find.byKey(const ValueKey('model-group-url')), findsOneWidget);
      expect(tester.takeException(), isNull);
      await save(tester);
      expect((state.saved!['models'] as List).last['id'], 'third');
    });
  }
}
