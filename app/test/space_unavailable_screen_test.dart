// 空间暂时进不去时的说明页：原因说得清，电脑上能直接修，手机上说去哪儿修，
// 不会悄悄换成个人空间（SPEC-2.2-SPACES 第 5 节）。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/main.dart' show OrbisThemedApplication;
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/home_shell.dart';
import 'package:pi_bot/screens/host_connect_screen.dart';
import 'package:pi_bot/screens/space_unavailable_screen.dart';
import 'package:pi_bot/spaces_models.dart';
import 'package:pi_bot/widgets/toast.dart';

import 'support/space_host.dart';

void main() {
  late SpaceHost server;
  late SpaceApp state;
  setUp(() => server = SpaceHost());

  /// 打开应用时就停在运营空间。[root] 为 true 时走真的根页面。
  Future<void> show(WidgetTester tester, Future<void> Function() body, {bool phone = false, bool root = false}) => server.online(() async {
    state = await SpaceApp.open(server, space: ops);
    await tester.pump();
    final locale = LocaleController(), nav = GlobalKey<NavigatorState>();
    await tester.pumpWidget(AppScope(
      state: state,
      child: L10n(
        controller: locale,
        child: root ? OrbisThemedApplication(navigatorKey: nav) : MaterialApp(home: SpaceUnavailableScreen(phone: phone)),
      ),
    ));
    await tester.pump();
    await body();
    await tester.pumpWidget(const SizedBox());
    await tester.pump(kToastErrorDuration * 2);
    state.dispose();
    locale.dispose();
  });
  Future<void> press(WidgetTester tester, String label) async {
    await tester.tap(find.text(label));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
  }

  testWidgets('停用了：电脑上点启用，请求发给主机本身，好了自己进去', (tester) async {
    server.refuse('/s/$ops/api/state', 503, 'SPACE_STOPPED');
    server.spaces = [row('personal', '个人'), row(ops, '运营', state: 'stopped')];
    await show(tester, root: true, () async {
      expect(find.byType(SpaceUnavailableScreen), findsOneWidget);
      expect(find.text('运营空间暂时进不去'), findsOneWidget);
      expect(find.textContaining('这个空间已停用'), findsOneWidget);
      expect(find.textContaining('请在运行 Orbis 的电脑上'), findsNothing);
      expect(state.currentSpaceId, ops, reason: '不会悄悄换成个人空间');

      server.on['/api/spaces/$ops/start'] = () {
        server.on['/s/$ops/api/state'] = () => snapshot('运营');
        return {'space': row(ops, '运营', state: 'starting')};
      };
      await press(tester, '启用');
      expect(server.lines, contains('POST /api/spaces/$ops/start'));
      expect((state.spaceTrouble, state.dials.last), (null, '$host/s/$ops'));
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byType(HomeShell), findsOneWidget);
    });
  });

  testWidgets('启动失败写出原因，能重试；重试不成功就把错误写出来', (tester) async {
    server.refuse('/s/$ops/api/state', 503, 'SPACE_FAILED');
    server.spaces = [row('personal', '个人'), row(ops, '运营', state: 'failed', more: {'reason': '端口没有起来'})];
    server.refuse('/api/spaces/$ops/start', 503, 'SPACE_REGISTRY_WRITE');
    await show(tester, () async {
      expect(find.text('端口没有起来'), findsOneWidget);
      await press(tester, '重试');
      expect(find.text('空间登记没有保存，请检查磁盘后重试'), findsOneWidget);
      expect((state.spaceTrouble, state.currentSpaceId), (SpaceTrouble.failed, ops));
    });
  });

  testWidgets('数据要处理：总能重试；有备份才给恢复，写清备份是什么时候的', (tester) async {
    final at = DateTime(2026, 12, 22, 14, 5).millisecondsSinceEpoch;
    server.refuse('/s/$ops/api/state', 503, 'SPACE_PROBLEM');
    server.spaces = [row('personal', '个人'), row(ops, '运营', state: 'problem', more: {'reason': '数据文件损坏'})];
    server.on['/api/spaces/$ops/restore'] = () => {'space': row(ops, '运营')};
    await show(tester, () async {
      expect(find.text('用备份恢复'), findsNothing);
      server.spaces = [row('personal', '个人'), row(ops, '运营', state: 'problem', more: {'reason': '数据文件损坏', 'backupAt': at})];
      server.on['/api/spaces/$ops/start'] = () => {'space': server.spaces.last};
      await press(tester, '重试');
      expect(server.lines, contains('POST /api/spaces/$ops/start'));
      expect(find.textContaining('备份是 2026-12-22 14:05 的'), findsOneWidget);
      await press(tester, '用备份恢复');
      expect(server.lines, contains('POST /api/spaces/$ops/restore'));
    });
  });

  testWidgets('登记表用不了：用备份恢复的是登记表，不是某个空间', (tester) async {
    server.refuse('/s/$ops/api/state', 503, 'SPACE_REGISTRY');
    server.spaces = [row('personal', '个人')];
    server.problem = {'code': 'damaged', 'text': '登记表损坏', 'canRestore': true};
    server.on['/api/spaces/restore'] = () => {'spaces': server.spaces, 'canManage': true};
    await show(tester, () async {
      expect(find.text('这个空间暂时进不去'), findsOneWidget);
      await press(tester, '用备份恢复');
      expect(server.lines, contains('POST /api/spaces/restore'));
    });
  });

  testWidgets('手机上不给修的按钮，说去电脑上处理；压在上面的聊天页收掉', (tester) async {
    server.refuse('/s/$ops/api/state', 503, 'SPACE_STOPPED');
    server
      ..canManage = false
      ..spaces = [row('personal', '个人'), row(ops, '运营', state: 'stopped')];
    await server.online(() async {
      state = await SpaceApp.open(server, space: ops);
      await tester.pump();
      final locale = LocaleController(), blocked = ValueNotifier(false), nav = GlobalKey<NavigatorState>();
      await tester.pumpWidget(AppScope(state: state, child: L10n(controller: locale, child: MaterialApp(
        navigatorKey: nav,
        home: ValueListenableBuilder(valueListenable: blocked, builder: (_, on, _) => on ? const SpaceUnavailableScreen(phone: true) : const Text('列表')),
      ))));
      unawaited(nav.currentState!.push(MaterialPageRoute<void>(builder: (_) => const Scaffold(body: Text('聊天页')))));
      await tester.pumpAndSettle();
      blocked.value = true;
      await tester.pumpAndSettle();
      expect(find.text('聊天页'), findsNothing);
      expect(find.text('请在运行 Orbis 的电脑上处理，好了会自动进去。'), findsOneWidget);
      expect(find.text('启用'), findsNothing);
      await press(tester, '回到个人空间');
      expect((state.currentSpaceId, state.rooms.first.name), ('personal', '个人'));
      await tester.pumpWidget(const SizedBox());
      state.dispose();
      locale.dispose();
      blocked.dispose();
    });
  });

  testWidgets('回个人空间也不成功时留在这一页，写出原因', (tester) async {
    server.refuse('/s/$ops/api/state', 404, 'SPACE_NOT_FOUND');
    server.refuse('/api/state', 500);
    await show(tester, () async {
      expect(find.text('运行 Orbis 的电脑上已经没有这个空间。'), findsOneWidget);
      expect(find.byType(FilledButton), findsNothing);
      await press(tester, '回到个人空间');
      expect(find.text('无法验证目标服务，请检查连接'), findsOneWidget);
      expect(state.currentSpaceId, ops);
    });
  });

  testWidgets('正在启动：手里没有内容才挡住；有内容就留着，好了接着用', (tester) async {
    server.refuse('/s/$ops/api/state', 503, 'SPACE_STARTING');
    server.spaces = [row('personal', '个人'), row(ops, '运营', state: 'starting')];
    await show(tester, root: true, () async {
      expect(find.byType(SpaceUnavailableScreen), findsOneWidget);
      expect(find.byType(HostConnectScreen), findsNothing);
      expect(find.text('重新检查'), findsNothing, reason: '它自己会一直问');
      server.on['/s/$ops/api/state'] = () => snapshot('运营');
      await state.recheckSpace();
      await tester.pump(const Duration(milliseconds: 400));
      expect(find.byType(HomeShell), findsOneWidget);

      server.refuse('/s/$ops/api/state', 503, 'SPACE_STARTING');
      await state.refresh();
      await tester.pump(const Duration(milliseconds: 400));
      expect((state.spaceTrouble, find.byType(HomeShell).evaluate().length), (SpaceTrouble.starting, 1));
    });
  });
}
