// 左上角的空间入口：没建过新空间时和以前一样；建过以后写当前空间，点开切换（SPEC-2.2-SPACES 第 5 节）。
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/widgets/space_switcher.dart';
import 'package:pi_bot/widgets/toast.dart';

import 'support/space_host.dart';

void main() {
  late SpaceHost server;
  late SpaceApp state;
  late int managed;
  setUp(() => (server = SpaceHost(), managed = 0));

  Future<void> show(WidgetTester tester, Future<void> Function() body, {String? space, AppLanguage language = AppLanguage.zh}) => server.online(() async {
    state = await SpaceApp.open(server, space: space);
    state.hello();
    final locale = LocaleController(initial: language);
    await tester.pumpWidget(AppScope(
      state: state,
      child: L10n(
        controller: locale,
        child: MaterialApp(home: Scaffold(body: Row(children: [Flexible(child: SpaceSwitcher(onManage: () => managed++)), const Text('旁边')]))),
      ),
    ));
    await tester.pumpAndSettle();
    await body();
    await tester.pumpWidget(const SizedBox());
    await tester.pump(kToastErrorDuration * 2);
    state.dispose();
    locale.dispose();
  });

  Future<void> open(WidgetTester tester) async {
    await tester.tap(find.byType(SpaceSwitcher));
    await tester.pumpAndSettle();
  }

  final dot = find.byKey(const ValueKey('spaces.dot'));

  testWidgets('一个新空间都没建过：还是写用户的名字，点了没有反应', (tester) async {
    server.spaces = [row('personal', '个人', pending: 3)];
    await show(tester, () async {
      expect(find.text('小林'), findsOneWidget);
      expect((find.byType(InkWell).evaluate().length, dot.evaluate().length), (0, 0));
      await open(tester);
      expect(find.text('空间'), findsNothing);
    });
  });

  testWidgets('写当前空间；点开每行有名称、状态、未读和待批准，点一行就切过去', (tester) async {
    server.spaces = [row('personal', '个人'), row(ops, '运营', unread: 3, pending: 2), row(dev, '开发', state: 'stopped')];
    await show(tester, () async {
      expect(find.text('个人空间'), findsOneWidget);
      expect(find.text('小林'), findsNothing);
      await open(tester);
      expect(find.text('运行中'), findsOneWidget);
      expect(find.text('运行中 · 3 条未读 · 2 条待批准'), findsOneWidget);
      expect(find.text('已停用'), findsOneWidget);
      await tester.tap(find.text('运营'));
      await tester.pumpAndSettle();
      expect((state.currentSpaceId, find.text('运营空间').evaluate().length), (ops, 1));
    });
  });

  testWidgets('红点只看别的空间；当前空间自己的待批准不亮', (tester) async {
    server.spaces = [row('personal', '个人', pending: 1), row(ops, '运营')];
    await show(tester, () async {
      expect(dot, findsNothing);
      state.applyServerEvent({'t': 'spaces.changed', 'spaces': [row('personal', '个人', pending: 1), row(ops, '运营', pending: 2)]});
      await tester.pump();
      await tester.pump();
      expect(dot, findsOneWidget);
      expect(find.bySemanticsLabel(RegExp('别的空间有 2 条待批准')), findsOneWidget);
      await tester.pump(const Duration(seconds: 4));
    });
  });

  testWidgets('手机上点停着的留在原处说原因，也没有管理入口', (tester) async {
    server
      ..canManage = false
      ..spaces = [row('personal', '个人'), row(ops, '运营'), row(dev, '开发', state: 'stopped')];
    await show(tester, () async {
      server.refuse('/s/$dev/api/state', 503, 'SPACE_STOPPED');
      await open(tester);
      expect(find.text('管理空间'), findsNothing);
      await tester.tap(find.text('开发'));
      await tester.pump(const Duration(milliseconds: 300));
      expect((find.text('这个空间已停用').evaluate().length, state.currentSpaceId, managed), (1, 'personal', 0));
    });
  });

  testWidgets('电脑上点停着的直接去修它的地方；正在启动的等一下就好，不用去', (tester) async {
    server.spaces = [row('personal', '个人'), row(ops, '运营', state: 'starting'), row(dev, '开发', state: 'failed')];
    server.refuse('/s/$ops/api/state', 503, 'SPACE_STARTING');
    await show(tester, () async {
      await open(tester);
      await tester.tap(find.text('运营'));
      await tester.pump(const Duration(milliseconds: 300));
      expect((find.text('这个空间正在启动，请稍后再试').evaluate().length, managed), (1, 0));
      await open(tester);
      await tester.tap(find.text('开发'));
      await tester.pump(const Duration(milliseconds: 300));
      expect(managed, 1);
      await open(tester);
      await tester.tap(find.text('管理空间'));
      expect(managed, 2);
    });
  });

  testWidgets('登记表坏了，清单里只剩个人空间，也看得到出了什么事', (tester) async {
    server
      ..canManage = false
      ..spaces = [row('personal', '个人')]
      ..problem = {'code': 'damaged', 'text': '登记表损坏', 'canRestore': true};
    await show(tester, () async {
      await open(tester);
      await tester.tap(find.text('空间登记表用不了，新空间都停着'));
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.textContaining('个人空间不受影响'), findsOneWidget);
      // 电脑上恢复好了，这句说明跟着消失
      server
        ..problem = null
        ..spaces = [row('personal', '个人'), row(ops, '运营')];
      state.applyServerEvent({'t': 'spaces.changed', 'spaces': server.spaces});
      await tester.pump(const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect((state.spaces.problem, state.spaces.hasMore), (null, true));
    });
  });

  testWidgets('切不过去时留在原处并说原因', (tester) async {
    await show(tester, () async {
      server.refuse('/s/$ops/api/state', 503, 'SPACE_FAILED');
      await open(tester);
      await tester.tap(find.text('运营'));
      await tester.pump(const Duration(milliseconds: 300));
      expect(find.text('这个空间没有启动成功'), findsOneWidget);
      expect((state.currentSpaceId, find.text('个人空间').evaluate().length), ('personal', 1));
    });
  });

  testWidgets('正在切的时候转圈，点回当前空间就取消', (tester) async {
    final gate = Completer<void>();
    server.on['/s/$ops/api/state'] = () => gate.future.then((_) => snapshot('运营'));
    await show(tester, () async {
      Future<void> pick(String name) async {
        await tester.tap(find.byType(SpaceSwitcher));
        await tester.pump(const Duration(milliseconds: 300));
        await tester.tap(find.text(name));
        await tester.pump(const Duration(milliseconds: 300));
      }

      final spinner = find.byType(CircularProgressIndicator);
      await pick('运营');
      expect(spinner, findsOneWidget);
      await pick('个人');
      expect(spinner, findsNothing);
      gate.complete();
      await tester.pumpAndSettle();
      expect(state.currentSpaceId, 'personal');
    });
  });

  testWidgets('清单读不到也能回个人空间', (tester) async {
    server.refuse('/api/spaces', 500);
    await show(tester, space: ops, () async {
      expect(find.text('空间'), findsOneWidget);
      await open(tester);
      await tester.tap(find.text('个人'));
      await tester.pumpAndSettle();
      expect(state.currentSpaceId, 'personal');
    });
  });

  testWidgets('名字很长时省略，不把旁边的按钮挤出去；英文界面用英文说法', (tester) async {
    server.spaces = [row('personal', '个人'), row(ops, '一个名字写得特别特别特别长的运营部门空间', pending: 1)];
    await tester.binding.setSurfaceSize(const Size(220, 300));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await show(tester, space: ops, language: AppLanguage.en, () async {
      expect(tester.takeException(), isNull);
      expect(tester.getRect(find.text('旁边')).right, lessThanOrEqualTo(220));
      await open(tester);
      expect(find.text('Personal'), findsOneWidget);
      expect(find.text('Running · 1 waiting for approval'), findsOneWidget);
    });
  });
}
