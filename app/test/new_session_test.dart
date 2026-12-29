// 「开新会话」：记忆留着还是一起忘掉由用户选；服务端还不能选时说明会一起清掉。
// 开完聊天记录还在，不清空。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/api.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/widgets/new_session_dialog.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _Api extends Api {
  _Api() : super('http://new-session.test', '');

  final posted = <(String, Map<String, dynamic>?)>[];
  final read = <String>[];

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    read.add(path);
    return path.endsWith('/memory') ? {'botId': 'b', 'notes': '', 'auto': '忘掉以后的'} : {};
  }

  @override
  Future<Map<String, dynamic>> post(String path, [Map<String, dynamic>? body, String? channel]) async {
    posted.add((path, body));
    return {'ok': true};
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  final room = Room(id: 'r', name: '私聊', kind: 'dm', botIds: const ['b']);
  late _Api api;
  late AppState state;
  setUp(() {
    api = _Api();
    state = AppState()
      ..api = api
      ..rooms = [room];
  });
  tearDown(() => state.dispose());

  Future<void> open(WidgetTester tester, {required bool canKeep}) async {
    state.canKeepMemory = canKeep;
    await tester.pumpWidget(L10n(
      controller: LocaleController(),
      child: MaterialApp(
        home: Scaffold(
          body: Builder(builder: (context) => TextButton(onPressed: () => startNewSession(context, state, room), child: const Text('开'))),
        ),
      ),
    ));
    await tester.tap(find.text('开'));
    await tester.pumpAndSettle();
  }

  final confirm = find.widgetWithText(FilledButton, '开新会话');
  List<Object?> sent() => [for (final (path, body) in api.posted) if (path == '/api/rooms/r/reset') body?['memory']];

  testWidgets('默认留着记忆', (tester) async {
    await open(tester, canKeep: true);
    await tester.tap(confirm);
    await tester.pumpAndSettle();
    expect(sent(), ['keep']);
  });

  testWidgets('选全部忘掉：先看到手写的也会清空', (tester) async {
    await open(tester, canKeep: true);
    expect(find.textContaining('包括你自己写的'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('new-session-forget')));
    await tester.pump();
    await tester.tap(confirm);
    await tester.pumpAndSettle();
    expect(sent(), ['forget']);
  });

  testWidgets('取消就什么都不做', (tester) async {
    await open(tester, canKeep: true);
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(api.posted, isEmpty);
  });

  testWidgets('服务端还不能选：不给选项，说明记忆会一起清空', (tester) async {
    await open(tester, canKeep: false);
    expect(find.byType(RadioListTile<bool>), findsNothing);
    expect(find.textContaining('记忆也清空'), findsOneWidget);
    await tester.tap(confirm);
    await tester.pumpAndSettle();
    expect(sent(), ['forget']);
  });

  test('开完：聊天记录还在，记忆页换成现在的', () async {
    state.messages['r'] = [Msg.fromJson({'id': 'm1', 'roomId': 'r', 'authorType': 'user', 'text': '以前说的', 'status': 'done'})];
    await state.resetSession('r', keepMemory: false);
    await Future<void>.delayed(Duration.zero);
    expect(state.messages['r'], hasLength(1));
    expect(api.read, ['/api/rooms/r/memory']);
    expect(state.memorySummaries['r']?.summary, '忘掉以后的');
  });

  test('能不能选以这次连上的服务端为准', () {
    Map<String, dynamic> hello(Map<String, dynamic>? caps) =>
        {'t': 'hello', 'rooms': <dynamic>[], 'bots': <dynamic>[], 'summaries': <dynamic>[], 'capabilities': caps};
    state.applyServerEvent(hello({'keepMemory': true}));
    expect(state.canKeepMemory, isTrue);
    state.applyServerEvent(hello(null));
    expect(state.canKeepMemory, isFalse);
  });
}
