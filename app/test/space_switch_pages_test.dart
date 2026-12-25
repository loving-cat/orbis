// 切换空间时界面上的东西：原空间的页面、对话框、浮层一起收掉，配对弹窗换过去接着问，
// 没传完的附件不会传到新空间（SPEC-2.2-SPACES S13、S14）。跑的是真的应用根。
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:desktop_drop/desktop_drop.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/main.dart';
import 'package:pi_bot/notify.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/widgets/anchored_menu.dart';
import 'package:pi_bot/widgets/pair_request_dialog.dart';
import 'package:pi_bot/widgets/toast.dart';
import 'package:shared_preferences/shared_preferences.dart';

const host = 'http://pc.invalid', ops = 's0123456789';
Map<String, dynamic> snapshot(String name) => {
  'server': {'hostname': 'pc'},
  'user': {'name': '我'},
  'bots': [{'id': 'chief', 'name': '$name主控'}],
  'rooms': [{'id': 'dm_chief', 'kind': 'dm', 'name': '$name主控', 'botIds': ['chief']}],
  'pendingConfirmationIds': [],
  'modelGroups': [{'id': 'g', 'name': 'g', 'enabled': true, 'models': []}],
};
const hello = {'t': 'hello', 'rooms': [], 'bots': [], 'summaries': [], 'capabilities': {'spaces': true}};

void main() {
  // 桌面窗口和托盘要真的系统窗口，这里只看页面
  final phone = TargetPlatformVariant.only(TargetPlatform.android);
  late List<String> sent;
  late Map<String, FutureOr<Object?> Function()> on;

  /// 打开应用，停在个人空间。结束时先收掉界面，定时器跟着没。
  Future<void> inApp(WidgetTester tester, Future<void> Function(AppState state) body) => http.runWithClient(() async {
    SharedPreferences.setMockInitialValues({'server_url': host, 'server_token': 'token'});
    await tester.binding.setSurfaceSize(const Size(1200, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(const OrbisApp());
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    final state = AppScope.read(tester.element(find.byType(OrbisThemedApplication)));
    expect((state.currentSpaceId, state.rooms.single.name, find.byType(ChatScreen).evaluate().length), ('personal', '个人主控', 1));
    try {
      await body(state);
    } finally {
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 10));
    }
  }, () => MockClient((request) async {
    sent.add('${request.method} ${request.url.path}');
    final answer = on[request.url.path];
    final result = answer == null ? const <String, dynamic>{} : await answer();
    return http.Response.bytes(utf8.encode(jsonEncode(result)), 200);
  }));

  setUp(() {
    sent = [];
    on = {
      '/api/state': () => snapshot('个人'),
      '/s/$ops/api/state': () => snapshot('运营'),
      '/api/onboarding': () => {'firstRun': false},
      '/api/local-nonce': () => {'nonce': 'n'},
      '/s/$ops/api/local-nonce': () => {'nonce': 'n'},
    };
  });

  testWidgets('原空间的页面、对话框、菜单和提示一起收掉，等着回答的对话框按取消算', (tester) => inApp(tester, (state) async {
    NavigatorState nav() => tester.state<NavigatorState>(find.byType(Navigator).first);
    final before = nav();
    final anchor = GlobalKey();
    unawaited(before.push(MaterialPageRoute<void>(builder: (_) => Scaffold(body: Center(child: SizedBox(key: anchor, width: 10, height: 10, child: const Text('旧页面')))))));
    await tester.pumpAndSettle();
    final answer = showDialog<bool>(context: before.context, builder: (_) => const AlertDialog(title: Text('旧对话框')));
    await tester.pump(const Duration(milliseconds: 300));
    unawaited(showAnchoredMenu(context: anchor.currentContext!, anchorKey: anchor, items: [AnchoredMenuItem(icon: Icons.abc, title: '旧菜单', onTap: () {})]));
    toast(anchor.currentContext!, '旧提示');
    await tester.pump(const Duration(milliseconds: 300));
    for (final text in ['旧页面', '旧对话框', '旧菜单', '旧提示']) {
      expect(find.text(text), findsOneWidget);
    }

    await state.switchSpace(ops);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    for (final text in ['旧页面', '旧对话框', '旧菜单', '旧提示']) {
      expect(find.text(text), findsNothing, reason: text);
    }
    expect(await answer, isNull);
    expect((nav() == before, find.byType(ChatScreen).evaluate().length), (false, 1));
    expect(find.textContaining('运营主控'), findsWidgets);
    expect(find.textContaining('个人主控'), findsNothing);
    expect(tester.takeException(), isNull);
  }), variant: phone);

  testWidgets('切不过去时什么都不收', (tester) => inApp(tester, (state) async {
    on['/s/$ops/api/state'] = () => {'error': '不行'};
    final nav = tester.state<NavigatorState>(find.byType(Navigator).first);
    unawaited(showDialog<bool>(context: nav.context, builder: (_) => const AlertDialog(title: Text('还没答完'))));
    await tester.pump(const Duration(milliseconds: 300));
    await expectLater(state.switchSpace(ops), throwsA(anything));
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.text('还没答完'), findsOneWidget);
    expect(identical(tester.state<NavigatorState>(find.byType(Navigator).first), nav), isTrue);
  }), variant: phone);

  testWidgets('手机正在请求连接时切走：弹窗换过去再问一次，点了允许只发一次', (tester) => inApp(tester, (state) async {
    final request = {
      'id': 'a' * 32, 'device': '我的手机', 'platform': 'android', 'ip': '192.168.1.30',
      'createdAt': DateTime.now().millisecondsSinceEpoch, 'expiresAt': DateTime.now().millisecondsSinceEpoch + 60000,
    };
    on['/s/$ops/api/pair/requests'] = () => {'requests': [request]};
    state.applyServerEvent({'t': 'pair.request', 'request': request});
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byType(PairRequestDialog), findsOneWidget);

    await state.switchSpace(ops);
    await tester.pump();
    expect(find.byType(PairRequestDialog), findsNothing);
    state.applyServerEvent(hello);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byType(PairRequestDialog), findsOneWidget);
    await tester.tap(find.text('允许'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(sent.where((line) => line.contains('/api/pair/request/')), ['POST /s/$ops/api/pair/request/${'a' * 32}']);
    expect(find.byType(PairRequestDialog), findsNothing);
  }), variant: phone, skip: !(Platform.isWindows || Platform.isMacOS || Platform.isLinux));

  testWidgets('附件传到一半切走：传完的不挂到新空间，剩下的不再传', (tester) => inApp(tester, (state) async {
    final dir = Directory.systemTemp.createTempSync('space-upload-');
    addTearDown(() => dir.deleteSync(recursive: true));
    final files = [for (final name in ['a.txt', 'b.txt']) File('${dir.path}/$name')..writeAsStringSync(name)];
    final gate = Completer<void>();
    on['/api/uploads'] = () async {
      await gate.future;
      return {'attachment': {'id': 'f', 'name': 'a.txt', 'size': 5}};
    };
    final drop = tester.widget<DropTarget>(find.byType(DropTarget));
    drop.onDragDone!(DropDoneDetails(
      files: [for (final f in files) DropItemFile(f.path)], localPosition: Offset.zero, globalPosition: Offset.zero,
    ));
    // 读文件要好几步，每一步都得让真的时钟和假的时钟各走一次
    Future<void> settle() async {
      for (var i = 0; i < 12; i++) {
        await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 15)));
        await tester.pump();
      }
    }

    await settle();
    expect(sent.where((line) => line.contains('/api/uploads')), ['POST /api/uploads']);
    await state.switchSpace(ops);
    await tester.pump();
    gate.complete();
    await settle();
    expect(sent.where((line) => line.contains('/api/uploads')), ['POST /api/uploads']);
    expect(find.textContaining('a.txt'), findsNothing);
    expect(state.lastError, isNull);
    expect(tester.takeException(), isNull);
  }), variant: phone);

  testWidgets('点系统通知走「先切过去再打开」，没有前缀的是个人空间', (tester) => inApp(tester, (state) async {
    Notifier.onTap!('space:$ops:dm_chief');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect((state.currentSpaceId, find.textContaining('运营主控').evaluate().isNotEmpty), (ops, true));
    Notifier.onTap!('dm_chief');
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(state.currentSpaceId, 'personal');
  }), variant: phone);
}
