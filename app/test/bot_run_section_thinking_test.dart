// 右侧边栏「运行参数」里改思考等级：必须点了就停住，不能抽搐。
//
// 用户原话：「右侧边栏点击修改模型思考等级时抽搐一下」。
// 两个原因：改等级走 `_patch` 会把 `_saving` 置 true → 滑条变灰；
// 而 `value` 还是服务端回显前的旧值 → 滑条先弹回旧档。
// 连点时立即显示最后选择，前一笔保存和刷新结束后再写下一笔。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/bot_model_selection.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/bot_run_section.dart';
import 'package:pi_bot/widgets/thinking_slider.dart';

/// 保存挂在一个闸门上，测「HTTP 还没回来」的那几帧。
class _SlowState extends AppState {
  _SlowState() {
    bots = [Bot(id: 'b1', name: '运维工程师', thinking: 'low', role: 'main')];
  }

  final Completer<void> gate = Completer<void>();
  final List<Map<String, dynamic>> patches = [];

  @override
  Future<Bot?> updateBotConfirmed(
    String botId,
    Map<String, dynamic> patch,
  ) async {
    patches.add(Map.of(patch));
    await gate.future;
    final thinking = patch['thinking'] as String?;
    if (thinking == null) return null;
    // 模拟服务端已保存：本地花名册换成新档位（真实实现走 applyBotUpdate + refresh）
    bots = [
      for (final b in bots)
        if (b.id == botId)
          Bot(
            id: b.id,
            name: b.name,
            role: b.role,
            model: b.model,
            thinking: thinking,
          )
        else
          b,
    ];
    notifyListeners();
    return botById(botId);
  }
}

Future<void> _pump(
  WidgetTester tester,
  AppState state, {
  String botId = 'b1',
}) async {
  tester.view.physicalSize = const Size(900, 1200);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: AnimatedBuilder(
                animation: state,
                builder: (context, _) =>
                    BotRunSection(bot: state.botById(botId)!),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
}

ThinkingSlider _slider(WidgetTester tester) =>
    tester.widget<ThinkingSlider>(find.byType(ThinkingSlider));

// 用真实 AppState.updateBot 和 refresh，分别控制 PATCH 回执与 GET 快照。
class _DelayedApi extends Api {
  _DelayedApi() : super('https://fixture.invalid', null);

  final writes = <(String, String)>[];
  final replies = <Completer<Map<String, dynamic>>>[];
  final reads = <Completer<Map<String, dynamic>>>[];
  final levels = {'b1': 'low', 'b2': 'off'};

  Map<String, dynamic> bot(String id) => {
    'id': id,
    'name': id,
    'thinking': levels[id],
  };

  @override
  Future<Map<String, dynamic>> patch(String path, Map<String, dynamic> body) {
    writes.add((
      path.split('/').last,
      (body['thinking'] ?? body['model']) as String,
    ));
    replies.add(Completer());
    return replies.last.future;
  }

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) {
    if (path != '/api/state') throw StateError('意外请求');
    reads.add(Completer());
    return reads.last.future;
  }

  void confirm(int index) {
    final (id, value) = writes[index];
    levels[id] = value;
    replies[index].complete({'bot': bot(id)});
  }

  void refresh() => reads.last.complete({
    'bots': levels.keys.map(bot).toList(),
    'pendingConfirmationIds': [],
  });
}

Future<void> _choose(WidgetTester tester, String value) async {
  final rect = tester.getRect(find.byType(ThinkingSlider));
  final levels = _slider(tester).levels;
  final t = levels.indexOf(value) / (levels.length - 1);
  await tester.tapAt(
    Offset(rect.left + 15 + t * (rect.width - 30), rect.top + 17),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 150));
  expect(_slider(tester).value, value);
  expect(_slider(tester).enabled, isTrue);
}

void main() {
  group('实际保存队列', () {
    late _DelayedApi api;
    late AppState state;
    setUp(() {
      api = _DelayedApi();
      state = AppState()
        ..api = api
        ..onboardingLoaded = true
        ..bots = [for (final id in api.levels.keys) Bot.fromJson(api.bot(id))];
    });
    tearDown(() => state.dispose());

    test('模型 PATCH 已确认，但不应覆盖等待中的较新 WS 推送', () async {
      final save = botModelSelection(state, state.bots.first);
      final done = save.select('model-a');
      state.applyServerEvent({
        't': 'bot.updated',
        'bot': {...api.bot('b1'), 'model': 'model-b'},
      });
      api.replies.single.complete({
        'bot': {...api.bot('b1'), 'model': 'model-a'},
      });
      await done;
      expect(save.failed, isFalse);
      expect(save.savedValue, 'model-a');
      expect(state.botById('b1')?.model, 'model-b');
    });

    test('早于 Bot 更新或删除的 refresh 不得回滚花名册', () async {
      final stale = state.refresh();
      final old = api.levels.keys.map(api.bot).toList();
      state.applyServerEvent({
        't': 'bot.updated',
        'bot': {...api.bot('b1'), 'thinking': 'high'},
      });
      state.applyServerEvent({'t': 'bot.deleted', 'botId': 'b2'});
      api.reads.single.complete({'bots': old, 'pendingConfirmationIds': []});
      await stale;
      expect(state.botById('b1')?.thinking, 'high');
      expect(state.botById('b2'), isNull);
    });

    testWidgets('PATCH 确认后，刷新期间的新推送不会导致误报保存失败', (tester) async {
      await _pump(tester, state);
      await _choose(tester, 'high');
      api.confirm(0);
      await tester.pump();
      state.applyServerEvent({
        't': 'bot.updated',
        'bot': {...api.bot('b1'), 'thinking': 'medium'},
      });
      api.levels['b1'] = 'medium';
      api.refresh();
      await tester.pump();
      await tester.pump();
      expect(state.botById('b1')?.thinking, 'medium');
      expect(find.textContaining('思考等级没保存成功'), findsNothing);
    });

    testWidgets('慢 PATCH 和慢刷新均不能覆盖最后选择，排队期间只写最新档', (tester) async {
      await _pump(tester, state);
      await _choose(tester, 'medium');
      await _choose(tester, 'high');
      expect(api.writes, [('b1', 'medium')]);
      api.confirm(0);
      await tester.pump();
      expect(state.bots.first.thinking, 'medium');
      expect(_slider(tester).value, 'high');
      await _choose(tester, 'xhigh');
      expect(api.writes, [('b1', 'medium')]);
      api.refresh();
      await tester.pump();
      expect(api.writes, [('b1', 'medium'), ('b1', 'xhigh')]);
      expect(_slider(tester).value, 'xhigh');
      api.confirm(1);
      await tester.pump();
      api.refresh();
      await tester.pump();
      expect(state.bots.first.thinking, 'xhigh');
      expect(_slider(tester).value, 'xhigh');
    });

    testWidgets('点回原值后旧快照不能提前清除预览，最后一笔失败退回已确认值', (tester) async {
      await _pump(tester, state);
      await _choose(tester, 'medium');
      await _choose(tester, 'low');
      state.applyBotUpdate(Bot.fromJson(api.bot('b1')));
      await tester.pump();
      api.confirm(0);
      await tester.pump();
      expect(_slider(tester).value, 'low');
      api.refresh();
      await tester.pump();
      expect(_slider(tester).value, 'low');
      expect(api.writes, [('b1', 'medium'), ('b1', 'low')]);
      api.replies[1].completeError(ApiException('保存失败'));
      await tester.pump();
      await tester.pump();
      expect(_slider(tester).value, 'medium');
      expect(find.textContaining('思考等级没保存成功'), findsOneWidget);
    });

    testWidgets('关闭后仍提交待写选择，切回同一 Bot 恢复进度，另一 Bot 不受阻', (tester) async {
      await _pump(tester, state);
      await _choose(tester, 'medium');
      await _choose(tester, 'high');
      await tester.pumpWidget(const SizedBox.shrink());
      expect(api.writes, [('b1', 'medium')]);
      api.confirm(0);
      await tester.pump();
      api.refresh();
      await tester.pump();
      expect(api.writes.last, ('b1', 'high'));
      await _pump(tester, state, botId: 'b2');
      expect(_slider(tester).value, 'off');
      await _choose(tester, 'minimal');
      expect(api.writes.last, ('b2', 'minimal'));
      await _pump(tester, state);
      expect(_slider(tester).value, 'high');
      for (final index in [1, 2]) {
        api.confirm(index);
        await tester.pump();
        api.refresh();
        await tester.pump();
      }
      expect(state.botById('b1')?.thinking, 'high');
      expect(state.botById('b2')?.thinking, 'minimal');
    });

    testWidgets('切换服务后同 ID Bot 不沿用旧选择，也不接收旧队列待写项', (tester) async {
      await _pump(tester, state);
      await _choose(tester, 'medium');
      await _choose(tester, 'high');
      final other = _DelayedApi();
      state.api = other;
      state.applyBotUpdate(Bot.fromJson(other.bot('b1')));
      await tester.pump();
      expect(_slider(tester).value, 'low');
      await _choose(tester, 'minimal');
      api.confirm(0);
      await tester.pump();
      expect(api.writes, [('b1', 'medium')]);
      expect(other.writes, [('b1', 'minimal')]);
      expect(_slider(tester).value, 'minimal');
      other.confirm(0);
      await tester.pump();
      other.refresh();
      await tester.pump();
      expect(state.bots.first.thinking, 'minimal');
      expect(find.textContaining('思考等级没保存成功'), findsNothing);
    });
  });

  testWidgets('★ 点了就停在新档位：HTTP 未返回前不弹回、不变灰，返回后仍稳定', (tester) async {
    final state = _SlowState();
    addTearDown(state.dispose);
    await _pump(tester, state);
    expect(_slider(tester).value, 'low');
    expect(_slider(tester).enabled, isTrue);

    final rect = tester.getRect(find.byType(ThinkingSlider));
    await tester.tapAt(Offset(rect.right - 2, rect.center.dy));
    await tester.pump(); // 只推进一帧：HTTP 还没回来

    expect(state.patches, [
      {'thinking': 'max'},
    ], reason: '点一下就该发一次保存');
    expect(_slider(tester).value, 'max', reason: '乐观值必须当帧生效，不能等回显');
    expect(_slider(tester).enabled, isTrue, reason: '改思考等级不能把滑条置灰');

    // 中间再推几帧（回显仍未到），不能弹回旧档
    await tester.pump(const Duration(milliseconds: 16));
    expect(_slider(tester).value, 'max');

    // 服务端回来了：还是 max，且乐观值已经交还给权威值（不会来回跳）
    state.gate.complete();
    await tester.pump();
    await tester.pump();
    expect(_slider(tester).value, 'max');
    expect(_slider(tester).enabled, isTrue);
  });

  testWidgets('★ 连续点击 last-write-wins：只认最后一次，中途不回滚', (tester) async {
    final state = _SlowState();
    addTearDown(state.dispose);
    await _pump(tester, state);
    final rect = tester.getRect(find.byType(ThinkingSlider));

    // 先点最左（off），立刻再点最右（max），两次都没返回
    await tester.tapAt(Offset(rect.left + 2, rect.center.dy));
    await tester.pump();
    expect(_slider(tester).value, 'off');
    await tester.tapAt(Offset(rect.right - 2, rect.center.dy));
    await tester.pump();
    expect(_slider(tester).value, 'max');

    state.gate.complete();
    await tester.pump();
    await tester.pump();

    // 最后生效的是 max；前一次请求的「成功回执」不许把滑条拽回 off
    expect(state.patches.map((p) => p['thinking']).toList(), ['off', 'max']);
    expect(_slider(tester).value, 'max');
    expect(state.bots.first.thinking, 'max');
  });

  testWidgets('保存失败时回滚到原档位并提示（不把乐观值留在界面上）', (tester) async {
    final state = _FailingState();
    addTearDown(state.dispose);
    await _pump(tester, state);

    final rect = tester.getRect(find.byType(ThinkingSlider));
    await tester.tapAt(Offset(rect.right - 2, rect.center.dy));
    await tester.pump();
    expect(_slider(tester).value, 'max', reason: '点下去先本地生效');

    // 失败回来：回滚到权威值，并把原因留给提示
    await tester.pump(const Duration(milliseconds: 60));
    await tester.pump();
    expect(state.lastError, isNotNull);
    expect(_slider(tester).value, 'low', reason: '没保存成功必须回到原档位');
  });
}

/// 保存直接失败（服务端拒绝），本地花名册不变。
class _FailingState extends AppState {
  _FailingState() {
    bots = [Bot(id: 'b1', name: '运维工程师', thinking: 'low', role: 'main')];
  }

  @override
  Future<Bot?> updateBotConfirmed(
    String botId,
    Map<String, dynamic> patch,
  ) async {
    // 真实保存总有一两个帧的往返：这里留出同样的窗口，才能验「先乐观、失败再回滚」
    await Future<void>.delayed(const Duration(milliseconds: 50));
    lastError = '保存失败（测试）';
    return null;
  }
}
