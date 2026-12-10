// 记忆页手动编辑：改 → 保存 / 取消；以及「手改过的记忆不被静默覆盖」。
//
// 回归点：用户手写记忆后，服务端说 stale（又有新消息），以前 _bootstrap
// 会静默重新整理把用户刚写的内容整篇覆盖 —— 等于白改。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/room_panel.dart';
import 'package:shared_preferences/shared_preferences.dart';

Room _room() => Room(
  id: 'r-mem',
  name: '记忆测试群',
  kind: 'group',
  botIds: const ['b1'],
  botNames: const ['小一'],
  leadBotId: 'b1',
  leadName: '小一',
);

class _State extends AppState {
  _State(this.initial);

  final MemorySummary initial;
  int refreshCalls = 0;
  final List<bool> refreshIncrementalFlags = [];
  final List<String> saved = [];
  String? savedBotId;
  Completer<MemorySummary?>? refreshReply;
  Completer<MemorySummary?>? saveReply;
  final botMemories = <String, MemorySummary>{};

  @override
  Future<void> bootLocalServer({bool manual = false}) async {}

  @override
  Future<void> connectLocal({String? url}) async {}

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<MemorySummary?> loadMemory(String roomId, {String? botId}) async =>
      botMemories[botId] ?? initial;

  @override
  Future<MemorySummary?> refreshMemory(
    String roomId, {
    String? botId,
    bool incremental = false,
  }) async {
    refreshCalls += 1;
    refreshIncrementalFlags.add(incremental);
    final pending = refreshReply;
    if (pending != null) return pending.future;
    return MemorySummary(summary: '模型重新整理的版本', stale: false);
  }

  @override
  Future<MemorySummary?> saveMemory(
    String roomId,
    String summary, {
    String? botId,
  }) async {
    saved.add(summary);
    savedBotId = botId;
    final pending = saveReply;
    if (pending != null) return pending.future;
    return MemorySummary(
      summary: summary,
      at: DateTime.now().millisecondsSinceEpoch,
      manual: summary.trim().isNotEmpty,
    );
  }
}

Future<void> _pumpPanel(WidgetTester tester, AppState state, {Room? room}) async {
  tester.view.physicalSize = const Size(460, 780);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 460,
              height: 780,
              child: RoomPanel(room: room ?? _room()),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
  await tester.tap(find.text('记忆'));
  await tester.pumpAndSettle();
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('编辑 → 改文字 → 保存：落库、刷新正文、显示「已手动编辑」', (tester) async {
    final state = _State(
      MemorySummary(summary: '旧记忆', at: 1, manual: false),
    );
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);

    expect(find.byKey(const ValueKey('memory-manual-badge')), findsNothing);

    await tester.tap(find.byKey(const ValueKey('memory-edit')));
    await tester.pump();
    expect(find.byKey(const ValueKey('memory-editor')), findsOneWidget);

    await tester.enterText(
      find.byKey(const ValueKey('memory-editor-field')),
      '新记忆：结论先行',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('memory-save')));
    await tester.pumpAndSettle();

    expect(state.saved, ['新记忆：结论先行']);
    expect(state.savedBotId, 'b1', reason: '群聊要带上是哪个 bot 的记忆');
    expect(find.byKey(const ValueKey('memory-editor')), findsNothing);
    expect(find.byKey(const ValueKey('memory-manual-badge')), findsOneWidget);
    expect(find.textContaining('新记忆：结论先行'), findsWidgets);
  });

  testWidgets('编辑保存后才收到已在途的静默应答，正文与手改标记仍来自保存结果', (tester) async {
    final state = _State(MemorySummary(summary: '旧结论', stale: true))
      ..refreshReply = Completer<MemorySummary?>();
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    expect(state.refreshCalls, 1);
    await tester.tap(find.byKey(const ValueKey('memory-edit')));
    await tester.pump();
    await tester.enterText(find.byKey(const ValueKey('memory-editor-field')), '确认后的人工结论');
    await tester.tap(find.byKey(const ValueKey('memory-save')));
    await tester.pumpAndSettle();
    state.refreshReply!.complete(MemorySummary(summary: '迟到的模型应答'));
    await tester.pumpAndSettle();
    expect(find.textContaining('确认后的人工结论'), findsWidgets);
    expect(find.byKey(const ValueKey('memory-manual-badge')), findsOneWidget);
    expect(find.textContaining('迟到的模型应答'), findsNothing);
  });

  testWidgets('已确认的清空结果保持为空；首次未生成的摘要走自动增量', (tester) async {
    final fresh = _State(MemorySummary());
    addTearDown(fresh.dispose);
    await _pumpPanel(tester, fresh);
    expect(fresh.refreshCalls, 0);
    final first = _State(MemorySummary(stale: true));
    addTearDown(first.dispose);
    await tester.pumpWidget(const SizedBox());
    await _pumpPanel(tester, first);
    expect(first.refreshIncrementalFlags, [true]);
  });

  testWidgets('保存期间换成员，迟到的人工结果不覆盖当前成员或手改标记', (tester) async {
    final state = _State(MemorySummary(summary: '甲摘要'))
      ..saveReply = Completer<MemorySummary?>()
      ..bots = [Bot(id: 'b1', name: '测试甲', persona: ''), Bot(id: 'b2', name: '测试乙', persona: '')];
    state.botMemories['b2'] = MemorySummary(summary: '乙独立的摘要');
    addTearDown(state.dispose);
    final room = Room(id: 'r-mem', name: '群组', kind: 'group', botIds: ['b1', 'b2'], leadBotId: 'b1');
    await _pumpPanel(tester, state, room: room);
    await tester.tap(find.byKey(const ValueKey('memory-edit')));
    await tester.pump();
    await tester.enterText(find.byKey(const ValueKey('memory-editor-field')), '甲的定稿');
    await tester.tap(find.byKey(const ValueKey('memory-save')));
    await tester.pump();
    await tester.tap(find.text('测试乙'));
    await tester.pumpAndSettle();
    state.saveReply!.complete(MemorySummary(summary: '甲的定稿', manual: true));
    await tester.pumpAndSettle();
    expect(find.textContaining('乙独立的摘要'), findsWidgets);
    expect(find.byKey(const ValueKey('memory-manual-badge')), findsNothing);
  });

  testWidgets('待合并的决策更新可见，手动编辑仍从完整的已保存记忆开始', (tester) async {
    const original = '验收必须离线。导出待决定。';
    final state = _State(MemorySummary.fromJson({
      'summary': '导出已拒绝', 'savedSummary': original, 'stale': true,
    }))..refreshReply = Completer<MemorySummary?>();
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    expect(find.textContaining('导出已拒绝'), findsWidgets);
    await tester.tap(find.text('查看完整摘要 →'));
    await tester.pumpAndSettle();
    expect(find.textContaining(original, findRichText: true), findsWidgets);
    await tester.tap(find.descendant(of: find.byType(Dialog), matching: find.byTooltip('关闭')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('memory-edit')));
    await tester.pump();
    final field = tester.widget<TextField>(find.byKey(const ValueKey('memory-editor-field')));
    expect(field.controller!.text, original);
    expect(find.textContaining('导出已拒绝'), findsWidgets);
    state.refreshReply!.complete(MemorySummary(summary: '模型更新'));
    await tester.pumpAndSettle();
    expect(field.controller!.text, original);
  });

  testWidgets('编辑后取消：不保存，正文还原', (tester) async {
    final state = _State(MemorySummary(summary: '原始记忆', at: 1));
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);

    await tester.tap(find.byKey(const ValueKey('memory-edit')));
    await tester.pump();
    await tester.enterText(
      find.byKey(const ValueKey('memory-editor-field')),
      '这段不该被保存',
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('memory-cancel')));
    await tester.pumpAndSettle();

    expect(state.saved, isEmpty);
    expect(find.byKey(const ValueKey('memory-editor')), findsNothing);
    expect(find.textContaining('原始记忆'), findsWidgets);
  });

  testWidgets('manual + stale 打开记忆页：不静默重新整理（不覆盖手改内容）', (tester) async {
    final state = _State(
      MemorySummary(summary: '用户手写的记忆', at: 1, stale: true, manual: true),
    );
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    await tester.pumpAndSettle();

    expect(state.refreshCalls, 0, reason: '手改过的记忆不能被静默覆盖');
    expect(find.textContaining('用户手写的记忆'), findsWidgets);
    expect(find.byKey(const ValueKey('memory-manual-badge')), findsOneWidget);
  });

  testWidgets('非 manual 的 stale 记忆仍会自动补齐（原行为不能丢）', (tester) async {
    final state = _State(
      MemorySummary(summary: '模型写的旧记忆', at: 1, stale: true),
    );
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    await tester.pumpAndSettle();

    expect(state.refreshCalls, 1, reason: '模型生成的过期摘要照旧后台补一份');
    expect(state.refreshIncrementalFlags, [true], reason: '打开页自动补齐必须走 incremental=true 增量模式');

    // 用户显式点刷新按钮时才走全量重整（incremental: false）
    await tester.tap(find.byTooltip('重新整理'));
    await tester.pumpAndSettle();
    expect(state.refreshCalls, 2);
    expect(state.refreshIncrementalFlags, [true, false]);
  });
}
