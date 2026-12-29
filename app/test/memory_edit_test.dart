// 记忆页：你写的、自动整理的各改各的；改 → 保存 / 取消；改着的时候不被后台刷新覆盖。
// 服务端还不分段时只有一整份，手改过的不会被静默覆盖。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/memory_requests.dart';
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
  /// 存了哪一段、存成什么
  final List<(String, String)> saved = [];
  String? savedBotId;
  Completer<MemorySummary?>? refreshReply;
  Completer<MemorySummary?>? saveReply;

  @override
  Future<void> bootLocalServer({bool manual = false}) async {}

  @override
  Future<void> connectLocal({String? url}) async {}

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<MemorySummary?> loadMemory(String roomId, {String? botId}) async => initial;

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
    return MemorySummary(notes: initial.notes, summary: '模型重新整理的版本');
  }

  @override
  Future<MemorySummary?> saveMemory(
    String roomId,
    String text, {
    String? botId,
    bool notes = false,
  }) async {
    saved.add((notes ? 'notes' : 'auto', text));
    savedBotId = botId;
    final pending = saveReply;
    if (pending != null) return pending.future;
    return MemorySummary(
      notes: notes ? text : initial.notes,
      summary: notes ? initial.summary : text,
      at: DateTime.now().millisecondsSinceEpoch,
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

  Future<void> write(WidgetTester tester, String button, String text) async {
    await tester.tap(find.byKey(ValueKey(button)));
    await tester.pump();
    await tester.enterText(find.byKey(const ValueKey('memory-editor-field')), text);
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('memory-save')));
    await tester.pumpAndSettle();
  }

  testWidgets('两段各改各的：保存哪段就只动哪段', (tester) async {
    final state = _State(MemorySummary(notes: '一律用中文', summary: '周三上线', at: 1));
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    expect(find.text('你写的'), findsOneWidget);
    expect(find.text('自动整理的'), findsOneWidget);
    expect(find.text('一律用中文'), findsOneWidget);
    expect(find.text('周三上线'), findsOneWidget);

    await write(tester, 'memory-notes-edit', '一律用英文');
    expect(state.saved, [('notes', '一律用英文')]);
    expect(state.savedBotId, 'b1', reason: '群聊用负责人的身份去存');
    expect(find.byKey(const ValueKey('memory-editor')), findsNothing);
    expect(find.text('一律用英文'), findsOneWidget);
    expect(find.text('周三上线'), findsOneWidget);

    await write(tester, 'memory-edit', '周五上线');
    expect(state.saved.last, ('auto', '周五上线'));
    expect(find.text('周五上线'), findsOneWidget);
  });

  testWidgets('还没写过：说清楚这里放什么，点一下就能写；改着一段时另一段不能点开改', (tester) async {
    final state = _State(MemorySummary(notes: ''));
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    expect(find.textContaining('只有你能改'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('memory-card-notes')));
    await tester.pump();
    expect(find.byKey(const ValueKey('memory-editor')), findsOneWidget);
    expect(find.byKey(const ValueKey('memory-edit')), findsNothing);
    expect(find.byTooltip('重新整理'), findsNothing);
  });

  testWidgets('服务端还不分段：只有一整份，照样能改', (tester) async {
    final state = _State(MemorySummary(summary: '整份记忆', at: 1));
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    expect(find.byKey(const ValueKey('memory-notes-edit')), findsNothing);
    expect(find.text('你写的'), findsNothing);
    await write(tester, 'memory-edit', '改过的整份');
    expect(state.saved, [('auto', '改过的整份')]);
  });

  testWidgets('存了手写的，自动整理的还落后就接着补', (tester) async {
    final state = _State(MemorySummary(notes: '', summary: '旧的'))
      ..saveReply = (Completer()..complete(MemorySummary(notes: '新写的', summary: '旧的', stale: true)));
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    expect(state.refreshCalls, 0);
    await write(tester, 'memory-notes-edit', '新写的');
    expect(state.refreshIncrementalFlags, [true]);
  });

  testWidgets('群里共用一份，不分成员看', (tester) async {
    final state = _State(MemorySummary(notes: '', summary: '全群的'))
      ..bots = [Bot(id: 'b1', name: '测试甲', persona: ''), Bot(id: 'b2', name: '测试乙', persona: '')];
    addTearDown(state.dispose);
    await _pumpPanel(tester, state, room: Room(id: 'r-mem', name: '群组', kind: 'group', botIds: ['b1', 'b2'], leadBotId: 'b1'));
    expect(find.text('全群的'), findsOneWidget);
    expect(find.text('测试乙'), findsNothing);
  });

  testWidgets('编辑保存后才收到已在途的静默应答，正文仍来自保存结果', (tester) async {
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

  testWidgets('待合并的决策更新可见，手动编辑仍从完整的已保存记忆开始', (tester) async {
    const original = '验收必须离线。导出待决定。';
    final state = _State(MemorySummary.fromJson({
      'notes': '', 'auto': '导出已拒绝', 'savedAuto': original, 'stale': true,
      'summary': '导出已拒绝', 'savedSummary': '旧 App 用的',
    }))..refreshReply = Completer<MemorySummary?>();
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    expect(find.textContaining('导出已拒绝'), findsWidgets);
    await tester.tap(find.text('看全文 →'));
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

  testWidgets('服务端还不分段、整份是用户手改的：打开不静默重新整理', (tester) async {
    final state = _State(
      MemorySummary.fromJson({'summary': '用户手写的记忆', 'at': 1, 'stale': true, 'manual': true}),
    );
    addTearDown(state.dispose);
    await _pumpPanel(tester, state);
    await tester.pumpAndSettle();

    expect(state.refreshCalls, 0, reason: '手改过的记忆不能被静默覆盖');
    expect(find.textContaining('用户手写的记忆'), findsWidgets);
  });

  testWidgets('自动整理的落后了就自动补齐，写过手写的也一样', (tester) async {
    final state = _State(
      MemorySummary.fromJson({'notes': '手写的', 'auto': '模型写的旧记忆', 'manual': true, 'at': 1, 'stale': true}),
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
