// v2.1 Phase 5 客户端：群聊模式、@所有人、资料库收敛、记忆编辑器边框。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/memory_requests.dart';
import 'package:pi_bot/library_dedup.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/room_panel.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 只记下 PATCH 的假客户端：切模式要打到服务端，不能在本地自己改。
class _PatchApi extends Api {
  _PatchApi() : super('http://127.0.0.1:1', 't');

  final List<({String path, Map<String, dynamic> body})> patches = [];

  @override
  Future<Map<String, dynamic>> patch(String path, Map<String, dynamic> body) async {
    patches.add((path: path, body: body));
    return const {};
  }

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    return const {};
  }
}

class _State extends AppState {
  @override
  Future<void> bootLocalServer({bool manual = false}) async {}

  @override
  Future<void> connectLocal({String? url}) async {}

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<MemorySummary?> loadMemory(String roomId, {String? botId}) async =>
      MemorySummary(summary: '旧记忆', at: 1, error: '上一轮模型报的错', stale: true);

  @override
  Future<MemorySummary?> refreshMemory(
    String roomId, {
    String? botId,
    bool incremental = false,
  }) async =>
      loadMemory(roomId, botId: botId);
}

Room groupRoom({String chatMode = 'open'}) => Room(
  id: 'g-mode',
  name: '研发团队',
  kind: 'group',
  botIds: const ['b1', 'b2'],
  botNames: const ['研发', '设计'],
  leadBotId: 'b1',
  leadName: '研发',
  chatMode: chatMode,
);

Attachment att(String id, {String? relPath, String? name, String? sha}) => Attachment(
  id: id,
  name: name ?? '报告.md',
  relPath: relPath,
  sha256: sha,
  size: 100,
);

void main() {
  setUp(() {
    BlobAvatar.animationsEnabled = false;
    SharedPreferences.setMockInitialValues({});
  });
  tearDown(() => BlobAvatar.animationsEnabled = true);

  group('Room 模式', () {
    test('fromJson：缺省 lead，open 才是 open；isOpenChat 只对群成立', () {
      final legacy = Room.fromJson({
        'id': 'r1', 'name': '老群', 'kind': 'group', 'botIds': ['b1'],
      });
      expect(legacy.chatMode, 'lead');
      expect(legacy.isOpenChat, isFalse);

      final open = Room.fromJson({
        'id': 'r2', 'name': '全员群', 'kind': 'group', 'botIds': ['b1'], 'chatMode': 'open',
      });
      expect(open.chatMode, 'open');
      expect(open.isOpenChat, isTrue);

      final dm = Room.fromJson({
        'id': 'r3', 'name': '私聊', 'kind': 'dm', 'botIds': ['b1'], 'chatMode': 'open',
      });
      expect(dm.isOpenChat, isFalse, reason: '私聊没有"全员"这回事');
    });
  });

  group('资料库收敛', () {
    test('22 份同名产物收敛成 1 条，allIds 收齐（删就删干净）', () {
      final list = [
        for (var i = 0; i < 22; i++)
          att('att_$i', relPath: 'out/verify-foreign-instance-2.0.2.md', sha: 'sha_$i'),
      ];
      final entries = deduplicateLibraryAttachments(list);
      expect(entries.length, 1, reason: '真机上就是这么堆出 22 份的');
      expect(entries.first.latest.id, 'att_0', reason: '最新的在前');
      expect(entries.first.allIds.length, 22);
      expect(entries.first.versionCount, 22);
    });

    test('不同目录下的同名文件不算同一个；没有 relPath 的老附件按文件名归并', () {
      final entries = deduplicateLibraryAttachments([
        att('a', relPath: 'a/报告.md'),
        att('b', relPath: 'b/报告.md'),
        att('c', name: '老附件.pdf'),
        att('d', name: '老附件.pdf'),
      ]);
      expect(entries.length, 3, reason: 'a/ 与 b/ 是两份，老附件按名字并成一份');
      expect(
        entries.map((e) => e.allIds.length).reduce((x, y) => x + y),
        4,
      );
    });
  });

    test('老附件无 relPath + 新附件带 docs/ 前缀 → 收敛成 1 条；多目录同名不乱并', () {
      // 早期只存文件名，新产物带子目录：不做这层归并，资料库里会出现两条。
      final merged = deduplicateLibraryAttachments([
        att('new', relPath: 'docs/verify-foreign-instance-2.0.2.md',
            name: 'verify-foreign-instance-2.0.2.md'),
        att('old', name: 'verify-foreign-instance-2.0.2.md'),
      ]);
      expect(merged.length, 1, reason: '同一份文件不该裂成两条');
      expect(merged.first.allIds, ['new', 'old']);

      // 多目录同名（a/报告.md 与 b/报告.md）时，老附件不盲合并
      final ambiguous = deduplicateLibraryAttachments([
        att('a', relPath: 'a/报告.md', name: '报告.md'),
        att('b', relPath: 'b/报告.md', name: '报告.md'),
        att('legacy', name: '报告.md'),
      ]);
      expect(ambiguous.length, 3, reason: '两条路径同名 + 一条无路径老附件 = 3 条，不许瞎并');
    });

    test('relPath 规范化：反斜杠 / ./ 前缀 / 连续斜杠 / 大小写都对齐服务端', () {
      final e = deduplicateLibraryAttachments([
        att('x', relPath: r'.\Docs\A\B.md'),
        att('y', relPath: 'docs/a/b.md'),
      ]);
      expect(e.length, 1);
      expect(e.first.allIds, ['x', 'y']);
    });

  group('房间详情：模式切换', () {
    testWidgets('点「负责人统筹」→ PATCH chatMode=lead', (tester) async {
      tester.view.physicalSize = const Size(460, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final api = _PatchApi();
      final state = _State()
        ..api = api
        ..bots = [Bot(id: 'b1', name: '研发'), Bot(id: 'b2', name: '设计')]
        ..rooms = [groupRoom()];
      addTearDown(state.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: MaterialApp(
              home: Scaffold(
                body: SizedBox(width: 460, height: 800, child: RoomPanel(room: groupRoom())),
              ),
            ),
          ),
        ),
      );
      await tester.pump();

      expect(find.byKey(const ValueKey('chat-mode-open')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('chat-mode-lead')));
      await tester.pumpAndSettle();

      expect(api.patches.length, 1, reason: '切换必须打到服务端');
      expect(api.patches.first.path, '/api/rooms/g-mode');
      expect(api.patches.first.body['chatMode'], 'lead');
    });
  });

  group('资料库选择模式计数', () {
    testWidgets('2 条逻辑文件（其中 1 条 22 份副本）：全选 → 已选 2 → 再点清空', (tester) async {
      tester.view.physicalSize = const Size(460, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final room = groupRoom();
      final state = _State()
        ..api = _PatchApi()
        ..bots = [Bot(id: 'b1', name: '研发'), Bot(id: 'b2', name: '设计')]
        ..rooms = [room];
      addTearDown(state.dispose);
      // 一条 bot 产物带 22 份副本 + 一条用户上传
      state.messages[room.id] = [
        Msg(
          id: 'm-bot',
          roomId: room.id,
          authorType: 'bot',
          authorId: 'b1',
          authorName: '研发',
          text: '产物',
          status: 'done',
          createdAt: 10,
          attachments: [
            for (var i = 0; i < 22; i++)
              att('dup_$i', relPath: 'out/verify-foreign-instance-2.0.2.md',
                  name: 'verify-foreign-instance-2.0.2.md'),
          ],
        ),
        Msg(
          id: 'm-user',
          roomId: room.id,
          authorType: 'user',
          authorName: '我',
          text: '我的文件',
          status: 'done',
          createdAt: 20,
          attachments: [att('u1', name: '我的.xlsx')],
        ),
      ];

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: MaterialApp(
              home: Scaffold(
                body: SizedBox(width: 460, height: 900, child: RoomPanel(room: room)),
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.tap(find.text('资料库'));
      await tester.pumpAndSettle();

      // 22 份副本收敛成 1 条 + 用户那份 = 2 条
      expect(find.textContaining('22 份'), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('library-select')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('library-select-all')));
      await tester.pumpAndSettle();

      final s = L10n.of(tester.element(find.byType(RoomPanel)));
      expect(find.text(s.t('room.unselectAll')), findsOneWidget, reason: '全选后按钮要变成取消全选');
      expect(find.text(s.tf('room.selectedCount', {'n': '2'})), findsOneWidget,
          reason: '计数按逻辑条目算，不是按 23 个 id');

      // 再点一次 = 清空
      await tester.tap(find.byKey(const ValueKey('library-select-all')));
      await tester.pumpAndSettle();
      expect(find.text(s.t('room.selectAll')), findsOneWidget);
      expect(find.text(s.tf('room.selectedCount', {'n': '0'})), findsOneWidget);
    });
  });

  group('输入框 @所有人', () {
    testWidgets('群聊输入 @ 时首位出现「所有人」，点选插入 "@所有人 "', (tester) async {
      tester.view.physicalSize = const Size(900, 700);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final room = groupRoom();
      final state = _State()
        ..bots = [Bot(id: 'b1', name: '研发'), Bot(id: 'b2', name: '设计')]
        ..rooms = [room]
        ..messages[room.id] = [];
      addTearDown(state.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: MaterialApp(
              home: SizedBox(width: 900, height: 700, child: ChatScreen(room: room)),
            ),
          ),
        ),
      );
      await tester.pump();

      await tester.enterText(find.byType(TextField), '@');
      await tester.pump();
      expect(find.byKey(const ValueKey('composer-palette')), findsOneWidget);

      final all = find.descendant(
        of: find.byKey(const ValueKey('composer-palette')),
        matching: find.text('所有人'),
      );
      expect(all, findsOneWidget, reason: '群聊 @ 候选首位要有「所有人」');

      await tester.tap(all);
      await tester.pump();
      final tf = tester.widget<TextField>(find.byType(TextField));
      expect(tf.controller!.text, '@所有人 ');
    });
  });

  group('记忆编辑器边框', () {
    testWidgets('编辑态：TextField 无内层边框、无填充；旧的错误红字不显示', (tester) async {
      tester.view.physicalSize = const Size(460, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);
      final state = _State()
        ..bots = [Bot(id: 'b1', name: '研发')]
        ..rooms = [groupRoom()];
      addTearDown(state.dispose);

      await tester.pumpWidget(
        AppScope(
          state: state,
          child: L10n(
            controller: LocaleController(),
            child: MaterialApp(
              home: Scaffold(
                body: SizedBox(width: 460, height: 800, child: RoomPanel(room: groupRoom())),
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.tap(find.text('记忆'));
      await tester.pumpAndSettle();

      // 进编辑前：AI 生成失败的红字是可见的
      expect(find.textContaining('上一轮模型报的错'), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('memory-edit')));
      await tester.pumpAndSettle();

      final field = tester.widget<TextField>(
        find.byKey(const ValueKey('memory-editor-field')),
      );
      final d = field.decoration!;
      expect(d.filled, isFalse, reason: '全局主题会补 filled，必须显式关掉');
      expect(d.border, InputBorder.none);
      expect(d.enabledBorder, InputBorder.none);
      expect(d.focusedBorder, InputBorder.none, reason: '双层框就是它造成的');
      expect(d.disabledBorder, InputBorder.none);
      // 编辑态不残留旧的 AI 错误
      expect(find.textContaining('上一轮模型报的错'), findsNothing);
    });
  });
}
