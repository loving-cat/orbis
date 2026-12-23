import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// 在询问卡上点的、写的，要带上那张卡的编号发出去 —— 服务端靠它只收这一张。
class _OfflineApi extends Api {
  _OfflineApi() : super('https://example.invalid', null);
  final requests = <Map<String, dynamic>>[];

  @override
  Future<Map<String, dynamic>> post(String path, [Map<String, dynamic>? body, String? channel]) async {
    requests.add(body!);
    throw StateError('offline');
  }
}

Msg _card(String id, String text, List<String> labels) => Msg(
  id: id,
  roomId: 'r1',
  authorType: 'bot',
  authorId: 'b1',
  authorName: '甲',
  text: text,
  status: 'done',
  kind: 'ask',
  createdAt: DateTime.now().millisecondsSinceEpoch,
  meta: {
    'options': [
      for (final label in labels) {'label': label},
    ],
    'allowCustom': true,
  },
);

class _CardState extends AppState {
  final sent = <(String, String?)>[];

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> sendMessageTracked(
    String roomId,
    String text, {
    String mode = 'steer',
    List<Attachment> attachments = const [],
    bool flushMerge = true,
    String? requestId,
    String? askId,
    String duplexMode = 'auto',
  }) async => sent.add((text, askId));
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    BlobAvatar.animationsEnabled = false;
  });
  tearDown(() => BlobAvatar.animationsEnabled = true);

  testWidgets('★ 同时有两张没答的卡：点哪张、在哪张上写，就带哪张的编号', (tester) async {
    tester.view.physicalSize = const Size(1000, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final room = Room(id: 'r1', name: '甲', kind: 'dm', botIds: const ['b1']);
    final state = _CardState()
      ..rooms = [room]
      ..link = LinkState.online;
    addTearDown(state.dispose);
    state.messages['r1'] = [
      _card('ask-color', '颜色？', ['深蓝色', '取消']),
      _card('ask-size', '尺寸？', ['大一点', '小一点']),
    ];
    await tester.pumpWidget(AppScope(state: state, child: MaterialApp(home: ChatScreen(room: room))));
    await tester.pump(const Duration(seconds: 2));

    await tester.tap(find.text('取消'));
    await tester.pump();
    expect(state.sent, [('取消', 'ask-color')]);

    final field = find.widgetWithText(TextField, '或者我自己说一句…');
    expect(field, findsOneWidget, reason: '颜色那张已经收起，只剩尺寸这张');
    await tester.enterText(field, '介于两者之间');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pump();
    expect(state.sent.last, ('介于两者之间', 'ask-size'));
    await tester.pumpWidget(const SizedBox.shrink());
  });

  test('★ 没发出去的回答重发时还带着那张卡的编号；普通消息不带这个字段', () async {
    Future<(AppState, _OfflineApi)> start() async {
      final api = _OfflineApi();
      final state = AppState()..api = api;
      addTearDown(state.dispose);
      await state.outbox.load();
      return (state, api);
    }

    final (first, firstApi) = await start();
    await expectLater(first.sendMessageTracked('r1', '取消', requestId: 'req-card', askId: 'ask-color'), throwsStateError);
    await expectLater(first.sendMessageTracked('r1', '普通消息', requestId: 'req-plain'), throwsStateError);
    expect(firstApi.requests.first['askId'], 'ask-color');
    expect(firstApi.requests.last.containsKey('askId'), isFalse);

    // App 重启：从本机记录里读回来再发
    final (second, secondApi) = await start();
    await expectLater(second.retrySend('req-card'), throwsStateError);
    await expectLater(second.retrySend('req-plain'), throwsStateError);
    expect(secondApi.requests, firstApi.requests);
  });
}
