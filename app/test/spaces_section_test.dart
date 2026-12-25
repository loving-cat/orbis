// 设置里的「空间」页：只在运行 Orbis 的电脑上有；新建、改名、启停、恢复和「允许运行命令」（SPEC-2.2-SPACES 第 5 节）。
import 'dart:convert';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/settings_screen.dart';
import 'package:pi_bot/spaces_models.dart';
import 'package:pi_bot/widgets/model_picker_field.dart';
import 'package:pi_bot/widgets/settings_navigation.dart';
import 'package:pi_bot/widgets/settings_style.dart';
import 'package:pi_bot/widgets/spaces_section.dart';
import 'package:pi_bot/widgets/toast.dart';

import 'support/space_host.dart';

class _Folder extends FilePicker {
  @override
  Future<String?> getDirectoryPath({String? dialogTitle, bool lockParentWindow = false, String? initialDirectory}) async =>
      '/work/ops';
}

Map<String, dynamic> local(String id, String name, {String state = 'running', bool commands = false, Map<String, dynamic> more = const {}}) =>
    row(id, name, state: state, more: {'reason': '', 'workspace': '/spaces/$name', 'defaultModel': 'g/fast', 'commands': commands, 'backupAt': null, ...more});

void main() {
  late SpaceHost server;
  late SpaceApp state;
  setUp(() {
    server = SpaceHost()..spaces = [row('personal', '个人'), local(ops, '运营'), local(dev, '开发', state: 'stopped')];
    for (final path in ['/api/state', '/s/$ops/api/state']) {
      server.on[path] = () => {
        ...snapshot('个人'),
        'server': {'hostname': 'pc', 'model': 'g/fast'},
        'modelGroups': [{'id': 'g', 'name': '组', 'enabled': true, 'models': [{'id': 'fast', 'name': 'Fast'}, {'id': 'slow', 'name': 'Slow'}]}],
      };
    }
    FilePicker.platform = _Folder();
  });

  Future<void> show(WidgetTester tester, Future<void> Function() body, {String? space, Size size = const Size(1200, 1600)}) => server.online(() async {
    await tester.binding.setSurfaceSize(size);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    state = await SpaceApp.open(server, space: space);
    state.hello();
    final locale = LocaleController(initial: AppLanguage.zh);
    await tester.pump();
    await tester.pumpWidget(AppScope(state: state, child: L10n(controller: locale, child: const MaterialApp(home: SettingsScreen(initial: SettingsPage.spaces)))));
    await tester.pumpAndSettle();
    await body();
    await tester.pumpWidget(const SizedBox());
    await tester.pump(kToastErrorDuration * 2);
    state.dispose();
    locale.dispose();
  });

  /// 某个空间那一块里的控件。
  Finder inside(String id, Finder target) => find.descendant(of: find.byKey(ValueKey(id)), matching: target);
  Future<void> tap(WidgetTester tester, Finder target) async {
    await tester.ensureVisible(target);
    await tester.tap(target);
    await tester.pumpAndSettle();
  }

  Map<String, dynamic> body(String line) => jsonDecode(server.requests.lastWhere((r) => '${r.method} ${r.url.path}' == line).body) as Map<String, dynamic>;

  testWidgets('每个新空间写清状态、目录、模型和开关；个人空间没有可管的，不列', (tester) async {
    await show(tester, () async {
      expect(find.byType(SpacesSection), findsOneWidget);
      expect(find.byKey(const ValueKey(personalSpaceId)), findsNothing);
      expect(inside(ops, find.text('/spaces/运营')), findsOneWidget);
      expect(inside(ops, find.textContaining('Fast')), findsOneWidget);
      expect(inside(ops, find.textContaining('包括别的空间')), findsOneWidget);
      // 打开时读过一次，点刷新再读一次
      final reads = server.sent.where((path) => path == '/api/spaces').length;
      await tap(tester, find.byTooltip('刷新'));
      expect(server.sent.where((path) => path == '/api/spaces').length, reads + 1);
      expect((inside(ops, find.text('进入')).evaluate().length, inside(ops, find.text('停用')).evaluate().length, inside(ops, find.text('启用')).evaluate().length), (1, 1, 0));
      expect((inside(dev, find.text('进入')).evaluate().length, inside(dev, find.text('停用')).evaluate().length, inside(dev, find.text('启用')).evaluate().length), (0, 0, 1));
    });
  });

  testWidgets('手机、连着别人的电脑、老服务端都没有这一页，直接打开也停在第一页', (tester) async {
    server.canManage = false;
    await show(tester, () async {
      expect(find.byType(SpacesSection), findsNothing);
      expect(find.byKey(const ValueKey('settings.page.spaces')), findsNothing);
      server.canManage = true;
      await state.spaces.refresh();
      await tester.pumpAndSettle();
      await tap(tester, find.byKey(const ValueKey('settings.page.spaces')));
      expect(find.byType(SpacesSection), findsOneWidget);
      // 换成老服务端
      state.hello(spaces: false);
      await tester.pumpAndSettle();
      expect(find.byType(SpacesSection), findsNothing);
      expect(find.byKey(const ValueKey('settings.page.spaces')), findsNothing);
    });
  });

  testWidgets('新建：没填全提交不了；失败留着内容写出原因，重试是同一次，改了内容是新的一次', (tester) async {
    await show(tester, () async {
      await tap(tester, find.text('新建空间'));
      final dialog = find.byType(AlertDialog);
      Finder within(Finder target) => find.descendant(of: dialog, matching: target);
      final create = within(find.widgetWithText(FilledButton, '新建空间'));
      expect(tester.widget<FilledButton>(create).onPressed, isNull);
      expect(tester.widget<ModelPickerField>(within(find.byType(ModelPickerField))).controller.text, 'g/fast', reason: '现在的默认模型先填上');
      await tester.enterText(within(find.widgetWithText(TextField, '名称')), ' 客服 ');
      await tap(tester, within(find.byTooltip('选文件夹')));
      expect(within(find.text('/work/ops')), findsOneWidget);
      await tap(tester, within(find.byType(Switch)));

      server.refuse('/api/spaces', 400, 'SPACE_WORKSPACE', '工作目录不能和「运营」的相同或互相包含。');
      await tap(tester, create);
      expect(within(find.text('工作目录不能和「运营」的相同或互相包含。')), findsOneWidget);
      final first = body('POST /api/spaces');
      expect((first['name'], first['defaultModel'], first['workspace'], first['commands']), ('客服', 'g/fast', '/work/ops', true));
      await tap(tester, create);
      expect(body('POST /api/spaces')['opId'], first['opId']);

      const fresh = 's00000000aa';
      server.on['/api/spaces'] = () => server.requests.last.method == 'GET'
          ? {'spaces': server.spaces, 'canManage': true}
          : {'space': (server.spaces = [...server.spaces, local(fresh, '客服', state: 'starting')]).last};
      await tester.enterText(within(find.widgetWithText(TextField, '工作目录（可以不填）')), '');
      await tap(tester, create);
      expect((body('POST /api/spaces')['opId'] == first['opId'], body('POST /api/spaces').containsKey('workspace')), (false, false));
      expect(dialog, findsNothing);
      expect(find.text('「客服」建好了，正在启动'), findsOneWidget);
      expect(find.byKey(const ValueKey(fresh)), findsOneWidget);
    });
  });

  testWidgets('默认模型不在模型组里就不代填；点到外面不会丢掉填好的内容', (tester) async {
    server.on['/api/state'] = () => {...snapshot('个人'), 'server': {'hostname': 'pc', 'model': 'elsewhere/x'}};
    await show(tester, () async {
      await tap(tester, find.text('新建空间'));
      expect(tester.widget<ModelPickerField>(find.byType(ModelPickerField)).controller.text, '');
      await tester.enterText(find.widgetWithText(TextField, '名称'), '客服');
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
      expect(find.text('客服'), findsOneWidget);
      await tap(tester, find.text('取消'));
      expect(server.lines, isNot(contains('POST /api/spaces')));
    });
  });

  testWidgets('改名：没改不能保存，改了只送名字', (tester) async {
    server.on['/api/spaces/$ops'] = () => {'space': local(ops, '运营二组')};
    await show(tester, () async {
      await tap(tester, inside(ops, find.text('改名')));
      final save = find.widgetWithText(FilledButton, '保存');
      expect(tester.widget<FilledButton>(save).onPressed, isNull);
      await tester.enterText(find.widgetWithText(TextField, '名称'), '运营二组');
      await tester.pump();
      await tap(tester, save);
      expect(body('PATCH /api/spaces/$ops'), {'name': '运营二组'});
      expect(inside(ops, find.text('运营二组')), findsOneWidget);
    });
  });

  testWidgets('停用先问一句；停的是正看着的空间要说明这里会断开', (tester) async {
    server.on['/api/spaces/$ops/stop'] = () => {'space': local(ops, '运营', state: 'stopping')};
    await show(tester, space: ops, () async {
      expect(inside(ops, find.textContaining('你正在这个空间')), findsOneWidget);
      expect(inside(ops, find.text('进入')), findsNothing);
      await tap(tester, inside(ops, find.text('停用')));
      expect(find.textContaining('停用后这里会断开'), findsOneWidget);
      await tap(tester, find.text('取消'));
      expect(server.lines, isNot(contains('POST /api/spaces/$ops/stop')));
      await tap(tester, inside(ops, find.text('停用')));
      await tap(tester, find.descendant(of: find.byType(AlertDialog), matching: find.text('停用')));
      expect(server.lines, contains('POST /api/spaces/$ops/stop'));
      expect(inside(ops, find.text('停用')), findsNothing);
    });
  });

  testWidgets('改「允许运行命令」：在运行的先说要重启，停着的直接改', (tester) async {
    server.on['/api/spaces/$ops'] = () => {'space': local(ops, '运营', state: 'stopping', commands: true)};
    server.on['/api/spaces/$dev'] = () => {'space': local(dev, '开发', state: 'stopped', commands: true)};
    await show(tester, () async {
      Switch at(String id) => tester.widget(inside(id, find.byType(Switch)));
      await tap(tester, inside(ops, find.byType(SettingsToggle)));
      expect(find.textContaining('正在回答的会中断'), findsOneWidget);
      await tap(tester, find.text('取消'));
      expect((at(ops).value, server.lines.contains('PATCH /api/spaces/$ops')), (false, false));
      await tap(tester, inside(ops, find.byType(SettingsToggle)));
      await tap(tester, find.widgetWithText(FilledButton, '重启'));
      expect(body('PATCH /api/spaces/$ops'), {'commands': true});
      expect((at(ops).value, at(ops).onChanged), (true, null), reason: '正在重启时先别再改');

      await tap(tester, inside(dev, find.byType(SettingsToggle)));
      expect((find.byType(AlertDialog).evaluate().length, at(dev).value), (0, true));
    });
  });

  testWidgets('启动失败写出原因，重试不成功把错误留在它自己那一块；数据有备份的能恢复', (tester) async {
    final at = DateTime(2026, 12, 22, 14, 5).millisecondsSinceEpoch;
    server.spaces = [
      row('personal', '个人'),
      local(ops, '运营', state: 'failed', more: {'reason': '进程意外退出（1）'}),
      local(dev, '开发', state: 'problem', more: {'reason': '数据文件损坏', 'backupAt': at}),
    ];
    server.refuse('/api/spaces/$ops/start', 503, 'SPACE_REGISTRY_WRITE');
    server.on['/api/spaces/$dev/restore'] = () => {'space': local(dev, '开发', state: 'starting')};
    await show(tester, () async {
      expect(inside(ops, find.text('进程意外退出（1）')), findsOneWidget);
      await tap(tester, inside(ops, find.text('重试')));
      expect(inside(ops, find.text('空间登记没有保存，请检查磁盘后重试')), findsOneWidget);
      expect(inside(dev, find.textContaining('备份是 2026-12-22 14:05 的')), findsOneWidget);
      await tap(tester, inside(dev, find.text('用备份恢复')));
      expect(server.lines, contains('POST /api/spaces/$dev/restore'));
      expect(inside(dev, find.textContaining('备份是')), findsNothing);
      expect(state.dials.length, 1, reason: '正看着的空间好好的，不用重连');
    });
  });

  testWidgets('登记表坏了：先恢复才能新建', (tester) async {
    server
      ..spaces = [row('personal', '个人')]
      ..problem = {'code': 'damaged', 'text': '空间登记表坏了，读不出内容。', 'canRestore': true};
    server.on['/api/spaces/restore'] = () {
      server
        ..problem = null
        ..spaces = [row('personal', '个人'), local(ops, '运营')];
      return {'spaces': server.spaces, 'canManage': true};
    };
    await show(tester, () async {
      expect((find.text('空间登记表坏了，读不出内容。').evaluate().length, find.text('新建空间').evaluate().length), (1, 0));
      await tap(tester, find.text('用备份恢复'));
      expect((find.text('新建空间').evaluate().length, find.byKey(const ValueKey(ops)).evaluate().length), (1, 1));
    });
  });

  testWidgets('点「进入」就切过去', (tester) async {
    await show(tester, () async {
      await tap(tester, inside(ops, find.text('进入')));
      expect(state.currentSpaceId, ops);
    });
  });

  for (final width in [360.0, 700.0]) {
    testWidgets('窗口窄到 $width 也放得下', (tester) async {
      server.spaces = [row('personal', '个人'), local(ops, '一个名字写得特别特别特别长的运营部门空间', more: {'workspace': '/very/long/${'folder/' * 12}'})];
      await show(tester, size: Size(width, 900), () async {
        expect(tester.takeException(), isNull);
        await tap(tester, find.text('新建空间'));
        expect(tester.takeException(), isNull);
      });
    });
  }
}
