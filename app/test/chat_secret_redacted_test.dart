// 明文中转的密钥被服务端原地打码后，气泡上要有一行轻提示。
//
// 不加这行，用户会以为输入框把长密钥截断了（实机反馈「长密钥被压缩」）。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';

final room = Room(id: 'r-redact', name: '验证会话', kind: 'dm', botIds: const ['b1']);

Msg _msg(
  String id, {
  required String authorType,
  required String text,
  Map<String, dynamic>? meta,
}) => Msg(
  id: id,
  roomId: room.id,
  authorType: authorType,
  authorId: authorType == 'bot' ? 'b1' : null,
  authorName: authorType == 'bot' ? '数据工程师' : '我',
  text: text,
  status: 'done',
  meta: meta,
  createdAt: 1700000000000,
);

class _State extends AppState {
  _State() {
    rooms = [room];
    bots = [Bot(id: 'b1', name: '数据工程师', persona: '')];
    messages[room.id] = [
      _msg(
        'm1',
        authorType: 'user',
        text: 'my key is hidden-abc123',
        meta: const {'secretRedacted': true},
      ),
      _msg('m2', authorType: 'user', text: '普通的一句话'),
      _msg(
        'm3',
        authorType: 'bot',
        text: '收到，已经用它跑通了。',
        meta: const {'secretRedacted': true},
      ),
    ];
  }

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}
}

Future<void> pumpChat(WidgetTester tester, AppState state) async {
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(
          home: Scaffold(
            body: SizedBox(width: 900, height: 700, child: ChatScreen(room: room)),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
}

void main() {
  testWidgets('被脱敏的消息显示「密钥已自动脱敏隐藏」，普通消息不显示', (tester) async {
    final state = _State();
    addTearDown(state.dispose);
    await pumpChat(tester, state);

    final hint = L10n.of(tester.element(find.byType(ChatScreen))).t(
      'chat.secretRedacted',
    );
    expect(hint, isNotEmpty);
    // 一条用户消息 + 一条 bot 消息带 secretRedacted
    expect(find.text(hint), findsNWidgets(2));
    // 普通消息不应该挂这条提示
    expect(find.text('普通的一句话'), findsOneWidget);
  });
}
