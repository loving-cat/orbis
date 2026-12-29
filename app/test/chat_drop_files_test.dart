// 拖进窗口的文件只归眼前这个会话：
//   · 切走后还留着的会话看不见，不能也收一份；
//   · 上面盖着别的页面或弹窗时，底下的会话不收，也不提示松手；
//   · 没发出去之前，离开会话再回来还在；发送失败也一样，文字和文件都放回来。
import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/screens/home_shell.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _State extends AppState {
  final uploaded = <String>[];
  final sent = <String>[];

  /// 给了就等它放行才算传完、才算有发送结果。
  Completer<void>? slow, sending;

  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> loadSummaries({bool force = false}) async {}

  @override
  Future<Attachment?> uploadFile(List<int> bytes, String name) async {
    uploaded.add(name);
    await slow?.future;
    return Attachment(id: 'f${uploaded.length}', name: name, size: bytes.length);
  }

  @override
  Future<void> sendMessage(
    String roomId,
    String text, {
    String mode = 'steer',
    List<Attachment> attachments = const [],
    bool flushMerge = true,
    String duplexMode = 'auto',
  }) async {
    sent.addAll([for (final file in attachments) '$roomId ${file.name}']);
    await sending?.future;
  }
}

final _waiting = find.byKey(const ValueKey('composer-pending'));
final _hint = find.textContaining('松手就加进来');

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 25; i++) {
    await tester.pump(const Duration(milliseconds: 16));
  }
}

Future<_State> _open(WidgetTester tester, {Size size = const Size(1600, 900)}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  final state = _State()
    ..rooms = [
      Room(id: 'r1', name: '助手私聊', kind: 'dm', botIds: const [], lastMessageAt: 2),
      Room(id: 'r2', name: '装修组', kind: 'dm', botIds: const [], lastMessageAt: 1),
      for (final i in [3, 4, 5]) Room(id: 'r$i', name: '会话$i', kind: 'dm', botIds: const [], lastMessageAt: 0),
    ]
    ..bots = [Bot(id: 'b1', name: '助手', role: 'main')];
  addTearDown(state.dispose);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(home: HomeShell(initialRoomId: size.width > 760 ? 'r2' : null)),
      ),
    ),
  );
  await _settle(tester);
  await _show(tester, '助手私聊');
  return state;
}

Future<void> _show(WidgetTester tester, String room) async {
  await tester.tap(find.text(room).last);
  await _settle(tester);
}

/// 系统发来的拖拽事件。
Future<void> _event(WidgetTester tester, String method, List<Object> args) =>
    tester.binding.defaultBinaryMessenger.handlePlatformMessage(
      'desktop_drop',
      const StandardMethodCodec().encodeMethodCall(MethodCall(method, args)),
      (_) {},
    );

/// 把一个文件拖到 [at] 上松手，再等它传完。
Future<void> _drop(WidgetTester tester, Offset at) async {
  final dir = Directory.systemTemp.createTempSync('orbis-drop-');
  addTearDown(() => dir.deleteSync(recursive: true));
  final file = File('${dir.path}/说明.txt')..writeAsStringSync('内容');
  await tester.runAsync(() async {
    await _event(tester, 'entered', [at.dx, at.dy]);
    await _event(tester, 'updated', [at.dx, at.dy]);
    await _event(tester, 'performOperation', [file.path]);
    await Future<void>.delayed(const Duration(milliseconds: 300));
  });
  await _settle(tester);
}

/// 手机上退出会话。
Future<void> _leave(WidgetTester tester) async {
  tester.state<NavigatorState>(find.byType(Navigator).first).pop();
  await tester.pump();
  await tester.pump(const Duration(seconds: 1));
  expect(find.byType(ChatScreen), findsNothing);
}

void main() {
  setUp(() {
    BlobAvatar.animationsEnabled = false;
    SharedPreferences.setMockInitialValues({});
  });
  tearDown(() => BlobAvatar.animationsEnabled = true);

  testWidgets('拖给助手的文件，切到群里不会还挂在输入框上', (tester) async {
    final state = await _open(tester);
    await _drop(tester, tester.getCenter(find.byType(TextField).last));
    expect(state.uploaded, ['说明.txt'], reason: '只传一份');
    expect(_waiting, findsOneWidget);
    await _show(tester, '装修组');
    expect(_waiting, findsNothing);
    await _show(tester, '助手私聊');
    expect(_waiting, findsOneWidget, reason: '还没发出去的留在原来的会话里');
  });

  testWidgets('拖着文件时切会话：落点提示跟着走，不留在原来的会话上', (tester) async {
    await _open(tester);
    final at = tester.getCenter(find.byType(TextField).last);
    await _event(tester, 'entered', [at.dx, at.dy]);
    await _settle(tester);
    expect(_hint, findsOneWidget);
    await _show(tester, '装修组');
    expect(tester.takeException(), isNull);
    expect(_hint, findsOneWidget);
    await _event(tester, 'exited', const []);
    await _settle(tester);
    expect(_hint, findsNothing);
    await _show(tester, '助手私聊');
    expect(_hint, findsNothing);
  });

  testWidgets('弹窗开着时拖文件：不提示松手，松手也不收', (tester) async {
    final state = await _open(tester);
    final at = tester.getCenter(find.byType(TextField).last);
    final navigator = tester.state<NavigatorState>(find.byType(Navigator).first);
    navigator.push(DialogRoute<void>(context: navigator.context, builder: (_) => const AlertDialog(title: Text('弹窗'))));
    await _settle(tester);
    await _event(tester, 'entered', [at.dx, at.dy]);
    await _settle(tester);
    expect(_hint, findsNothing);
    await _drop(tester, at);
    expect(state.uploaded, isEmpty);
    navigator.pop();
    await _settle(tester);
    await _event(tester, 'entered', [at.dx, at.dy]);
    await _settle(tester);
    expect(_hint, findsOneWidget);
    await _event(tester, 'exited', const []);
    await _settle(tester);
  });

  testWidgets('上面盖着别的页面时，底下的会话不收文件；关掉页面照常能拖', (tester) async {
    final state = await _open(tester);
    final at = tester.getCenter(find.byType(TextField).last);
    final navigator = tester.state<NavigatorState>(find.byType(Navigator).first);
    navigator.push(MaterialPageRoute<void>(builder: (_) => const Scaffold(body: Text('设置'))));
    await _settle(tester);
    await _drop(tester, at);
    expect(state.uploaded, isEmpty);
    navigator.pop();
    await _settle(tester);
    expect(_waiting, findsNothing);
    await _drop(tester, at);
    expect(state.uploaded, ['说明.txt']);
    expect(_waiting, findsOneWidget);
  });

  testWidgets('看过好几个别的会话再回来：没发的附件还在，发出去就清掉', (tester) async {
    final state = await _open(tester);
    await _drop(tester, tester.getCenter(find.byType(TextField).last));
    for (final room in ['装修组', '会话3', '会话4', '会话5']) {
      await _show(tester, room);
      expect(_waiting, findsNothing);
    }
    await _show(tester, '助手私聊');
    expect(_waiting, findsOneWidget);
    await tester.tap(find.byTooltip('发送 (Enter)').last);
    await _settle(tester);
    expect(state.sent, ['r1 说明.txt']);
    expect(_waiting, findsNothing);
  });

  testWidgets('没送到的话放回输入框：等结果时又打的字、已经退出会话的，都不丢', (tester) async {
    final state = await _open(tester, size: const Size(390, 844));
    String typed() => tester.widget<TextField>(find.byType(TextField).last).controller!.text;
    Future<void> send(String text) async {
      state.sending = Completer();
      await tester.enterText(find.byType(TextField).last, text);
      await tester.tap(find.byTooltip('发送 (Enter)').last);
      await _settle(tester);
      expect(typed(), '');
    }

    Future<void> fail() async {
      state.sending!.completeError('没送到');
      await _settle(tester);
      expect(tester.takeException(), isNull);
    }

    await send('先说这句');
    await tester.enterText(find.byType(TextField).last, '又打的字');
    await fail();
    expect(typed(), '先说这句\n又打的字');

    await _drop(tester, tester.getCenter(find.byType(TextField).last));
    await send('发完就走');
    expect(_waiting, findsNothing);
    await _leave(tester);
    await fail();
    await _show(tester, '助手私聊');
    expect(typed(), '发完就走');
    expect(_waiting, findsOneWidget);
    await tester.pump(const Duration(seconds: 5)); // 等提示收起
  });

  testWidgets('手机上退出会话再进来：没发的附件还在，传到一半就退出的也在', (tester) async {
    final state = await _open(tester, size: const Size(390, 844));
    final at = tester.getCenter(find.byType(TextField).last);

    await _drop(tester, at);
    expect(_waiting, findsOneWidget);
    await _leave(tester);
    await _show(tester, '助手私聊');
    expect(_waiting, findsOneWidget);

    state.slow = Completer();
    await _drop(tester, at);
    await _leave(tester);
    state.slow!.complete();
    await _settle(tester);
    await _show(tester, '助手私聊');
    expect(state.draftFiles('r1'), hasLength(2));
    expect(state.draftFiles('r2'), isEmpty);
    expect(tester.takeException(), isNull);
  });
}
