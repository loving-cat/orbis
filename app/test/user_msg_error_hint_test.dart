// 用户气泡下方的失败提示：消息没被处理时必须看得见。
//
// 现场：私聊里会话忙 / 模型起不来时，requestLifecycle 把用户消息收口了，
// 但气泡还是正常颜色 —— 用户以为「它收到了，只是在想」。这条组件就是那行红字。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/widgets/user_msg_error_hint.dart';

Msg _msg({String status = 'done', String? error}) => Msg(
  id: 'm1',
  roomId: 'r1',
  authorType: 'user',
  authorName: '用户',
  text: '你好',
  status: status,
  error: error,
  createdAt: 1,
);

Future<void> _pump(WidgetTester tester, Widget child) async {
  await tester.pumpWidget(MaterialApp(home: Scaffold(body: Center(child: child))));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('失败的用户消息显示错误文案', (tester) async {
    await _pump(tester, UserMsgErrorHint(msg: _msg(status: 'error', error: '模型起不来：接口认证失败')));
    expect(find.text('模型起不来：接口认证失败'), findsOneWidget);
  });

  testWidgets('status=error 但文案为空时给一句兜底（仍然可点开诊断）', (tester) async {
    await _pump(tester, UserMsgErrorHint(msg: _msg(status: 'error')));
    expect(find.byIcon(Icons.circle_outlined), findsNothing); // 不是默认占位
    expect(find.byType(InkWell), findsOneWidget);
    expect(find.textContaining('诊断'), findsWidgets);
  });

  testWidgets('正常气泡什么都不画', (tester) async {
    await _pump(tester, UserMsgErrorHint(msg: _msg()));
    expect(find.byType(InkWell), findsNothing);
    expect(find.byType(Text), findsNothing);
  });

  testWidgets('error 字段有值但 status 正常时也提示（失败被写在了 error 上）', (tester) async {
    await _pump(tester, UserMsgErrorHint(msg: _msg(error: '会话正在忙，已排队')));
    expect(find.text('会话正在忙，已排队'), findsOneWidget);
  });
}
