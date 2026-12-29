import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/msg_quote_strip.dart';

import 'support/history_api.dart';

final _room = Room(id: 'r', name: '群', kind: 'group', botIds: const []);

Map<String, dynamic> _bot(int i, String text, [Map<String, dynamic> extra = const {}]) =>
    HistoryApi.msg(i, text: text, extra: {'authorType': 'bot', 'authorId': 'b1', 'authorName': '风控', ...extra});

/// 打开会话，最后一条是 [last]。
Future<AppState> _open(WidgetTester tester, Map<String, dynamic> last) async {
  final state = AppState()
    ..rooms = [_room]
    ..api = HistoryApi({'r': [HistoryApi.msg(0, text: '都介绍一下'), last]});
  addTearDown(state.dispose);
  await tester.pumpWidget(AppScope(state: state, child: MaterialApp(home: ChatScreen(room: _room))));
  await tester.pumpAndSettle();
  return state;
}

/// 最后一条说完以后服务端又补了东西，后面没有新消息，界面也要马上跟上。
void main() {
  setUp(() => BlobAvatar.animationsEnabled = false);
  tearDown(() => BlobAvatar.animationsEnabled = true);

  testWidgets('说完才补上的引用', (tester) async {
    final state = await _open(tester, _bot(1, '我是风控'));
    expect(find.byType(MsgQuoteStrip), findsNothing);
    state.applyServerEvent({'t': 'msg.updated', 'msg': _bot(1, '我是风控', {'meta': {'re': 'm0'}})});
    await tester.pumpAndSettle();
    expect(find.byType(MsgQuoteStrip), findsOneWidget);
  });

  testWidgets('在别的设备上批过的，这边的按钮收起', (tester) async {
    Map<String, dynamic> card([String? decision]) => _bot(1, '想删除文件', {
      'kind': 'approval',
      'meta': {'approvalId': 'a1', 'summary': '想删除文件', 'decision': ?decision},
    });
    final state = await _open(tester, card());
    expect(find.text('批准这一次'), findsOneWidget);
    state.applyServerEvent({'t': 'msg.updated', 'msg': card('approved')});
    await tester.pumpAndSettle();
    expect(find.text('批准这一次'), findsNothing);
  });

  testWidgets('字数没变的改正', (tester) async {
    final state = await _open(tester, _bot(1, '一共 3 个'));
    state.applyServerEvent({'t': 'msg.updated', 'msg': _bot(1, '一共 5 个')});
    await tester.pumpAndSettle();
    expect(find.textContaining('一共 5 个', findRichText: true), findsOneWidget);
  });
}
