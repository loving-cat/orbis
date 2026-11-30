// 表态（reaction）：情绪真源、消息模型兼容、乐观更新/回滚、WS 联动、气泡交互。
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/reaction_palette.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/message_actions.dart';
import 'package:pi_bot/widgets/reaction_bar.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _roomId = 'r-react';

Room _room() => Room(
  id: _roomId,
  name: '表态群',
  kind: 'group',
  botIds: const ['b_front'],
  leadBotId: 'b_front',
  lastMessageAt: 1,
);

Bot _bot(String name) => Bot(id: 'b_front', name: name, role: 'lead');

Msg _msg({
  String id = 'm1',
  String text = '先这样，你看行吗',
  Map<String, List<String>> reactions = const {},
}) {
  return Msg(
    id: id,
    roomId: _roomId,
    authorType: 'bot',
    authorId: 'b_front',
    authorName: '前端',
    text: text,
    status: 'done',
    createdAt: 1,
    reactions: reactions,
  );
}

class _ChatState extends AppState {
  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> loadSummaries({bool force = false}) async {}

  void replace(String roomId, List<Msg> list) {
    messages[roomId] = list;
    notifyListeners();
  }
}

class _FailingApi extends Api {
  _FailingApi() : super('http://127.0.0.1:1', 'token');

  @override
  Future<Map<String, dynamic>> toggleReaction(
    String roomId,
    String msgId,
    String emoji, {
    String mode = 'toggle',
  }) async {
    throw ApiException('boom', status: 500);
  }
}

Future<void> _mountChat(WidgetTester tester, AppState state) async {
  tester.view.physicalSize = const Size(1200, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(
          home: Scaffold(
            body: ChatScreen(room: state.rooms.first),
          ),
        ),
      ),
    ),
  );
  for (var i = 0; i < 12; i++) {
    await tester.pump(const Duration(milliseconds: 16));
  }
}

void main() {
  setUp(() {
    BlobAvatar.animationsEnabled = false;
    SharedPreferences.setMockInitialValues({});
  });
  tearDown(() => BlobAvatar.animationsEnabled = true);

  group('情绪真源', () {
    test('快捷 8 个：唯一、都有明确情绪', () {
      expect(quickReactionEmojis.length, 8);
      expect(quickReactionEmojis.toSet().length, 8);
      for (final emoji in quickReactionEmojis) {
        expect(
          reactionMoodOf(emoji),
          isNot(ReactionMood.neutral),
          reason: '$emoji 应该有明确档位',
        );
      }
      expect(reactionMoodOf('👍'), ReactionMood.positive);
      expect(reactionMoodOf('🐶'), ReactionMood.playful);
      expect(reactionMoodOf('🙄'), ReactionMood.skeptical);
      expect(reactionMoodOf('👎'), ReactionMood.negative);
      expect(reactionMoodOf('🦄'), ReactionMood.neutral);
      expect(extendedReactionEmojis.contains('🎉'), isTrue);
      expect(ReactionEvent(
        roomId: _roomId,
        msgId: 'm1',
        actorId: 'bot:b_front',
        emoji: '🔥',
        added: true,
        at: DateTime(2026),
      ).mood, ReactionMood.positive);
    });
  });

  group('模型兼容', () {
    test('老消息没有 reactions → 空表态；新格式正确解析；脏数据丢掉', () {
      final old = Msg.fromJson({
        'id': 'm1',
        'roomId': _roomId,
        'authorType': 'bot',
        'authorName': '前端',
        'text': 'x',
        'status': 'done',
        'createdAt': 1,
      });
      expect(old.reactions, isEmpty);

      final fresh = Msg.fromJson({
        'id': 'm2',
        'roomId': _roomId,
        'authorType': 'user',
        'authorName': '我',
        'text': 'y',
        'status': 'done',
        'createdAt': 2,
        'reactions': {
          '👍': ['user', 'user', 'bot:b_front'],
          '🔥': <String>[],
          '收到': ['user'],
        },
        'meta': {'seed': 1},
      });
      expect(fresh.reactions, {
        '👍': ['user', 'bot:b_front'],
      });
      expect(fresh.meta, {'seed': 1}, reason: '表态不能跑进 meta');
    });
  });

  group('AppState', () {
    test('乐观更新：立刻 +1，api 为空也不再改', () async {
      final state = _ChatState()
        ..rooms = [_room()]
        ..bots = [_bot('前端')]
        ..messages[_roomId] = [_msg()];
      addTearDown(state.dispose);

      final events = <ReactionEvent?>[];
      state.lastReactionEvent.addListener(
        () => events.add(state.lastReactionEvent.value),
      );
      await state.toggleReaction(_roomId, 'm1', '👍');
      expect(state.messages[_roomId]!.first.reactions, {
        '👍': ['user'],
      });
      expect(events.last?.emoji, '👍');
      expect(events.last?.byUser, isTrue);

      await state.toggleReaction(_roomId, 'm1', '👍');
      expect(state.messages[_roomId]!.first.reactions, isEmpty, reason: '再点取消');
    });

    test('失败回滚：服务端拒绝 → 恢复原状态并轻提示', () async {
      final state = _ChatState()
        ..rooms = [_room()]
        ..bots = [_bot('前端')]
        ..messages[_roomId] = [
          _msg(reactions: {
            '🔥': ['bot:b_front'],
          }),
        ];
      state.api = _FailingApi();
      addTearDown(state.dispose);

      await state.toggleReaction(_roomId, 'm1', '👍');
      expect(
        state.messages[_roomId]!.first.reactions,
        {
          '🔥': ['bot:b_front'],
        },
        reason: '失败必须回滚，界面不能停在假状态',
      );
      expect(state.lastError, isNotNull);
    });

    test('WS msg.reactions：原地更新 + lastReactionEvent 发射', () {
      final state = _ChatState()
        ..rooms = [_room()]
        ..bots = [_bot('前端')]
        ..messages[_roomId] = [_msg()];
      addTearDown(state.dispose);

      state.applyServerEvent({
        't': 'msg.reactions',
        'roomId': _roomId,
        'msgId': 'm1',
        'reactions': {
          '🔥': ['user', 'bot:b_front'],
        },
        'actorId': 'bot:b_front',
        'emoji': '🔥',
        'added': true,
      });

      final msg = state.messages[_roomId]!.first;
      expect(msg.reactions, {
        '🔥': ['user', 'bot:b_front'],
      });
      final event = state.lastReactionEvent.value;
      expect(event?.botId, 'b_front');
      expect(event?.mood, ReactionMood.positive);
      expect(event?.added, isTrue);
    });

    test('msg.updated 不带 reactions → 保留本地已有表态', () {
      final state = _ChatState()
        ..rooms = [_room()]
        ..bots = [_bot('前端')]
        ..messages[_roomId] = [
          _msg(reactions: {
            '👍': ['user'],
          }),
        ];
      addTearDown(state.dispose);

      state.applyServerEvent({
        't': 'msg.updated',
        'msg': {
          'id': 'm1',
          'roomId': _roomId,
          'authorType': 'bot',
          'authorId': 'b_front',
          'authorName': '前端',
          'text': '改过的正文',
          'status': 'done',
          'createdAt': 1,
        },
      });

      final msg = state.messages[_roomId]!.first;
      expect(msg.text, '改过的正文');
      expect(msg.reactions, {
        '👍': ['user'],
      }, reason: '正文更新不能把用户点的表情抹掉');
    });
  });

    test('★ 乐观更新后收到同内容 WS 回声：lastReactionEvent 只发一次', () async {
      final state = _ChatState()
        ..rooms = [_room()]
        ..bots = [_bot('前端')]
        ..messages[_roomId] = [_msg()];
      addTearDown(state.dispose);

      final events = <ReactionEvent?>[];
      state.lastReactionEvent.addListener(
        () => events.add(state.lastReactionEvent.value),
      );

      await state.toggleReaction(_roomId, 'm1', '👍');
      expect(events.length, 1, reason: '乐观更新先发一次');

      // 服务端把同一件事回推回来（真实链路必然发生）
      state.applyServerEvent({
        't': 'msg.reactions',
        'roomId': _roomId,
        'msgId': 'm1',
        'reactions': {
          '👍': ['user'],
        },
        'actorId': 'user',
        'emoji': '👍',
        'added': true,
      });
      expect(events.length, 1, reason: '回声不能再发一次（否则 Phase 2 头像双播）');
      expect(state.messages[_roomId]!.first.reactions, {
        '👍': ['user'],
      });
    });
  group('气泡交互', () {
    testWidgets('★ 胶囊显示数量与高亮、点一下 toggle、改名后 tooltip 同步', (tester) async {
      final state = _ChatState()
        ..rooms = [_room()]
        ..bots = [_bot('前端')]
        ..messages[_roomId] = [
          _msg(reactions: {
            '🔥': ['user', 'bot:b_front'],
          }),
        ];
      addTearDown(state.dispose);
      await _mountChat(tester, state);

      expect(find.byType(ReactionPills), findsOneWidget);
      expect(find.text('2'), findsOneWidget, reason: '两个人点了 → 显示 2');
      expect(find.byTooltip('我、前端'), findsOneWidget, reason: 'tooltip 按 ID 现查名字');

      // 改名 → 同一条消息的 tooltip 跟着变
      state.bots = [_bot('小明')];
      state.notifyListeners();
      await tester.pump();
      expect(find.byTooltip('我、小明'), findsOneWidget, reason: 'Bot 改名实时同步');

      // 点胶囊：用户 toggle → 高亮边框（mine=true）
      await tester.tap(find.text('🔥'));
      await tester.pump();
      expect(
        state.messages[_roomId]!.first.reactions['🔥'],
        ['bot:b_front'],
        reason: '自己已经点过 → 再点一下是取消',
      );

      await tester.tap(find.text('🔥'));
      await tester.pump();
      expect(
        state.messages[_roomId]!.first.reactions['🔥'],
        ['bot:b_front', 'user'],
        reason: '再点加回来（toggle）',
      );
    });

    testWidgets('★ 点表态后列表记忆化必须立刻刷新（WS 事件也能看到胶囊）', (tester) async {
      final state = _ChatState()
        ..rooms = [_room()]
        ..bots = [_bot('前端')]
        ..messages[_roomId] = [_msg()];
      addTearDown(state.dispose);
      await _mountChat(tester, state);
      expect(find.byType(ReactionPills), findsNothing);

      // 消息条数/正文都没变，只有 reactions 变了 —— 签名必须包含它
      state.applyServerEvent({
        't': 'msg.reactions',
        'roomId': _roomId,
        'msgId': 'm1',
        'reactions': {
          '👍': ['user'],
        },
        'actorId': 'user',
        'emoji': '👍',
        'added': true,
      });
      await tester.pump();
      expect(find.byType(ReactionPills), findsOneWidget);
      expect(find.byTooltip('我'), findsOneWidget);
    });

    testWidgets('★ 移动端长按面板顶部有快捷表态行，点一下直接表态并关闭', (tester) async {
      String? picked;
      await tester.pumpWidget(
        AppScope(
          state: _ChatState()
            ..rooms = [_room()]
            ..bots = [_bot('前端')],
          child: L10n(
            controller: LocaleController(),
            child: MaterialApp(
              home: Scaffold(
                body: Builder(
                  builder: (context) => TextButton(
                    onPressed: () => showMessageActions(
                      context,
                      _msg(),
                      onReact: (emoji) => picked = emoji,
                    ),
                    child: const Text('open'),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();

      expect(find.byType(ReactionPickerRow), findsOneWidget);
      await tester.tap(find.text('👍'));
      await tester.pumpAndSettle();
      expect(picked, '👍');
      expect(find.byType(ReactionPickerRow), findsNothing, reason: '选完就关面板');
    });
    testWidgets('★ 桌面悬停：点表情按钮才出现快捷行，选完收起浮条', (tester) async {
      final state = _ChatState()
        ..rooms = [_room()]
        ..bots = [_bot('前端')]
        ..messages[_roomId] = [_msg()];
      addTearDown(state.dispose);
      await _mountChat(tester, state);

      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer(location: Offset.zero);
      addTearDown(mouse.removePointer);
      await tester.pump();

      await mouse.moveTo(tester.getCenter(find.text('先这样，你看行吗')));
      await tester.pump(const Duration(milliseconds: 60));
      expect(find.byIcon(LucideIcons.smilePlus), findsOneWidget);

      await tester.tap(find.byIcon(LucideIcons.smilePlus));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 30));
      expect(
        find.text('👍'),
        findsWidgets,
        reason: 'OverlayEntry 必须被标脏重建，快捷行才真的渲染出来',
      );

      await tester.tap(find.text('👍').first);
      await tester.pump();
      expect(
        state.messages[_roomId]!.first.reactions['👍'],
        ['user'],
        reason: '点快捷表情要真的落一条表态',
      );
      expect(
        find.byIcon(LucideIcons.smilePlus),
        findsNothing,
        reason: '选完收起浮条，不留一条悬空 Overlay',
      );
    });
  });
}
