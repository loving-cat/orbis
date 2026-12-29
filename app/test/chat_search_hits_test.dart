import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/screens/home_shell.dart';
import 'package:pi_bot/screens/rooms_screen.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/chat_search_hits.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/history_api.dart';

/// 会翻页、也会搜的假服务端
class _SearchApi extends HistoryApi {
  _SearchApi(super.rooms);

  final searched = <String>[];
  bool knowsSearch = true;

  /// 不为空就不管要几条，都给这么多
  int? gives;
  final gates = <String, Completer<void>>{};

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    if (path != '/api/search') return super.get(path, query: query);
    final word = query!['q']!;
    searched.add(word);
    await gates[word]?.future;
    if (!knowsSearch) throw ApiException('not found', status: 404);
    if (down) throw ApiException('连不上');
    final hits = [
      for (final list in rooms.values)
        for (final m in list.reversed)
          if ('${m['text']}'.contains(word))
            {'roomId': m['roomId'], 'id': m['id'], 'at': m['createdAt'], 'authorType': 'user', 'authorName': '我', 'text': m['text']},
    ];
    final limit = gives ?? int.parse(query['limit']!);
    return {'hits': hits.take(limit).toList(), 'more': hits.length > limit};
  }
}

Future<void> _settle(WidgetTester tester, [int frames = 30]) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 16));
  }
}

void main() {
  setUp(() => BlobAvatar.animationsEnabled = false);
  tearDown(() => BlobAvatar.animationsEnabled = true);

  late _SearchApi server;

  Future<void> open(WidgetTester tester) async {
    server = _SearchApi({
      'r': [
        for (var i = 0; i < 1000; i++)
          HistoryApi.msg(i, text: i == 40 ? '**春季报价单**：一共 3200 元' : '第 $i 条'),
      ],
    });
    final state = AppState()
      ..rooms = [Room(id: 'r', name: '老王的群', kind: 'group', botIds: const [])]
      ..api = server
      ..link = LinkState.online;
    addTearDown(state.dispose);
    await tester.pumpWidget(AppScope(state: state, child: const MaterialApp(home: RoomsScreen())));
    await tester.tap(find.byIcon(LucideIcons.search));
    await _settle(tester);
  }

  testWidgets('按聊天内容找到很久以前的一句，点开就到那一条', (tester) async {
    await open(tester);
    await tester.enterText(find.byType(TextField), '报价');
    await _settle(tester);
    expect(find.text('聊天内容'), findsOneWidget);
    final hit = find.textContaining('春季报价单', findRichText: true);
    expect(hit, findsOneWidget);
    expect(find.textContaining('没找到'), findsNothing);

    await tester.tap(hit);
    await _settle(tester, 60);
    expect(find.textContaining('一共 3200 元', findRichText: true).hitTestable(), findsOneWidget);
    expect(find.textContaining('第 41 条', findRichText: true), findsWidgets);
  });

  testWidgets('宽屏：在当前会话里跳，也能换到后台留着的另一个会话再跳', (tester) async {
    SharedPreferences.setMockInitialValues({});
    tester.view.physicalSize = const Size(1600, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    server = _SearchApi({
      for (final room in ['r', 'q'])
        room: [
          for (var i = 0; i < 1000; i++)
            HistoryApi.msg(i, room: room, text: i == 40 ? '$room 的报价单' : '$room 第 $i 条')..['id'] = '$room$i',
        ],
    });
    final state = AppState()
      ..rooms = [
        Room(id: 'r', name: '甲群', kind: 'group', botIds: const []),
        Room(id: 'q', name: '乙群', kind: 'group', botIds: const []),
      ]
      ..api = server
      ..link = LinkState.online;
    addTearDown(state.dispose);
    await tester.pumpWidget(AppScope(state: state, child: const MaterialApp(home: HomeShell(initialRoomId: 'q'))));
    await _settle(tester);
    await tester.tap(find.text('甲群').last);
    await _settle(tester);
    expect(state.activeRoomId, 'r');

    await tester.tap(find.byIcon(LucideIcons.search).first);
    await _settle(tester);
    await tester.enterText(find.byType(TextField).first, '报价');
    await _settle(tester);
    Finder inChat(String text) => find.descendant(
      of: find.byType(ChatScreen),
      matching: find.textContaining(text, findRichText: true),
    );
    Finder hit(String text) => find.descendant(
      of: find.byType(RoomsScreen),
      matching: find.textContaining(text, findRichText: true),
    );
    await tester.tap(hit('r 的报价单'));
    await _settle(tester, 60);
    expect(inChat('r 的报价单').hitTestable(), findsOneWidget);

    await tester.tap(hit('q 的报价单'));
    await _settle(tester, 60);
    expect(state.activeRoomId, 'q');
    expect(inChat('q 的报价单').hitTestable(), findsOneWidget);
  });

  testWidgets('打字停下来才搜，晚到的旧结果不算', (tester) async {
    await open(tester);
    final field = find.byType(TextField);
    for (final text in ['第', '第 9', '第 99']) {
      await tester.enterText(field, text);
      await tester.pump(const Duration(milliseconds: 100));
    }
    await _settle(tester);
    expect(server.searched, ['第 99']);

    server.gates['第 5'] = Completer();
    await tester.enterText(field, '第 5');
    await _settle(tester);
    await tester.enterText(field, '报价');
    await _settle(tester);
    server.gates['第 5']!.complete();
    await _settle(tester);
    expect(find.textContaining('春季报价单', findRichText: true), findsOneWidget);
    expect(find.textContaining('第 5', findRichText: true), findsNothing);
  });

  testWidgets('太多时先列 50 条，点一下继续往前找，直到最早的一条；中途断线，列着的不丢', (tester) async {
    await open(tester);
    await tester.enterText(find.byType(TextField), '第 1');
    await _settle(tester);
    final rows = find.descendant(
      of: find.byType(ChatSearchHits),
      matching: find.textContaining(RegExp('第 1.*条\$'), findRichText: true),
    );
    Future<void> earlier(int listed) async {
      expect(rows, findsNWidgets(listed));
      final more = find.text('只列出最近的 $listed 条，点一下继续往前找'), asked = server.searched.length;
      await tester.ensureVisible(more);
      await tester.pump();
      await tester.tap(more);
      await _settle(tester);
      expect(server.searched.length, asked + 1);
    }

    server.down = true;
    await earlier(50);
    server.down = false;
    await earlier(50);
    await earlier(100);
    expect(rows, findsNWidgets(111));
    expect(find.textContaining('我：第 1 条', findRichText: true), findsOneWidget);
    expect(find.textContaining('继续往前找'), findsNothing);
  });

  testWidgets('列满服务端给的上限就不能再点；都没有时照旧说没找到', (tester) async {
    await open(tester);
    server.gives = 1000;
    server.rooms['r']!.addAll([HistoryApi.msg(1000), HistoryApi.msg(1001)]);
    await tester.enterText(find.byType(TextField), '条');
    await _settle(tester);
    final more = find.widgetWithText(TextButton, '只列出最近的 1000 条，点一下继续往前找');
    expect(tester.widget<TextButton>(more).onPressed, isNull);
    await tester.enterText(find.byType(TextField), '不存在的词');
    await _settle(tester);
    expect(find.text('没找到「不存在的词」'), findsOneWidget);
    expect(find.text('聊天内容'), findsNothing);
  });

  testWidgets('旧版服务端不会搜内容：和以前一样只按会话名', (tester) async {
    await open(tester);
    server.knowsSearch = false;
    await tester.enterText(find.byType(TextField), '老王');
    await _settle(tester);
    expect(find.text('老王的群'), findsOneWidget);
    expect(find.text('聊天内容'), findsNothing);
    await tester.enterText(find.byType(TextField), '报价');
    await _settle(tester);
    expect(find.text('没找到「报价」'), findsOneWidget);
  });
}
