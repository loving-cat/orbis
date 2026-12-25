// 从其他空间复制 Bot：挑一个，看过、改好，交给现在这个空间新建（SPEC-2.2-SPACES 第 6 节，S10）。
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/avatar_appearance.dart';
import 'package:pi_bot/bot_copy.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/bots_screen.dart';
import 'package:pi_bot/widgets/thinking_slider.dart';
import 'package:pi_bot/widgets/toast.dart';

import 'support/space_host.dart';

/// 运营那边的一个 Bot，带着不该跟过来的东西。
const editor = {
  'id': 'b_editor', 'name': '编辑', 'role': 'member', 'tagline': '写稿子的', 'emoji': '✍️',
  'avatarShape': 3, 'avatarColor': '#12AB34', 'persona': '写短句，不写空话。', 'model': 'g/fast', 'thinking': 'low',
  'skills': [{'id': 'sk_1', 'title': '标题', 'howto': '短一点'}, {'id': 'sk_2', 'title': '校对', 'howto': '念一遍'}],
  'mcpServers': ['fs'], 'maxTokens': 9, 'createdBy': 'system',
};
const assistant = {'id': 'chief', 'name': '运营助手', 'role': 'main', 'tagline': '服务端的说法', 'emoji': '◉', 'persona': '分头安排。', 'thinking': 'medium'};

/// 点了「复制」以后应当交上去的全部内容。
const sentEditor = {
  'name': '编辑', 'tagline': '写稿子的', 'emoji': '✍️', 'avatarShape': 3, 'avatarColor': '#12AB34',
  'persona': '写短句，不写空话。', 'model': 'g/fast', 'thinking': 'low',
  'skills': [{'title': '标题', 'howto': '短一点'}, {'title': '校对', 'howto': '念一遍'}],
};

void main() {
  const copyPath = '/s/$dev/api/bots/copy';
  late SpaceHost server;
  late SpaceApp state;

  List<Map<String, dynamic>> copies() =>
      [for (final request in server.requests) if (request.url.path == copyPath) jsonDecode(request.body) as Map<String, dynamic>];

  setUp(() {
    server = SpaceHost();
    server.on['/s/$dev/api/state'] = () => {
      ...snapshot('开发'),
      'bots': [{'id': 'chief', 'name': '开发助手', 'role': 'main'}, {'id': 'b_old', 'name': '老同事'}],
      'modelGroups': [{'id': 'g', 'name': '组', 'enabled': true, 'models': [
        {'id': 'fast', 'name': 'Fast', 'reasoning': true}, {'id': 'plain', 'name': 'Plain', 'reasoning': false},
        {'id': 'deep', 'name': 'Deep', 'reasoning': true, 'thinkingLevels': ['high', 'max']},
      ]}],
    };
    server.on['/api/bots'] = () => {'bots': [{'id': 'chief', 'name': '个人助手', 'role': 'main'}, {'id': 'b_mine', 'name': '个人的'}]};
    server.on['/s/$ops/api/bots'] = () => {'bots': [assistant, editor]};
    server.on['/s/$dev/api/bots'] = () => {'bots': [{'id': 'b_old', 'name': '老同事'}]};
    server.on[copyPath] = () => {'bot': {...copies().last, 'id': 'b_new', 'role': 'member'}};
  });

  Future<void> show(WidgetTester tester, Future<void> Function() body, {String? space = dev, Size size = const Size(900, 1800)}) =>
      server.online(() async {
        await tester.binding.setSurfaceSize(size);
        addTearDown(() => tester.binding.setSurfaceSize(null));
        state = await SpaceApp.open(server, space: space);
        state.hello();
        final locale = LocaleController(initial: AppLanguage.zh);
        await tester.pump();
        await tester.pumpWidget(AppScope(state: state, child: L10n(controller: locale, child: const MaterialApp(home: BotsScreen()))));
        await tester.pumpAndSettle();
        // 主机说的能力带着空间，花名册以读到的状态为准
        await state.refresh();
        await tester.pumpAndSettle();
        await body();
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox());
        await tester.pump(kToastErrorDuration * 2);
        state.dispose();
        locale.dispose();
      });

  Future<void> tap(WidgetTester tester, Finder target) async {
    // 刚输入过的框会先把自己滚进来，等它停下再找要点的
    await tester.pumpAndSettle();
    await tester.ensureVisible(target);
    await tester.pumpAndSettle();
    await tester.tap(target);
    await tester.pumpAndSettle();
  }

  Finder field(String label) => find.widgetWithText(TextField, label);
  String valueOf(WidgetTester tester, String label) => tester.widget<TextField>(field(label)).controller!.text;
  Finder submit() => find.widgetWithText(FilledButton, '复制');
  bool canSubmit(WidgetTester tester) => tester.widget<FilledButton>(submit()).onPressed != null;

  Future<void> openCopy(WidgetTester tester) async {
    await tap(tester, find.byTooltip('新建 bot'));
    await tap(tester, find.text('从其他空间复制'));
  }

  Future<void> pick(WidgetTester tester, String name) async {
    await openCopy(tester);
    await tap(tester, find.text(name));
  }

  testWidgets('没建过空间时「+」直接新建，和以前一样；有别的空间才多出复制', (tester) async {
    server.spaces = [row('personal', '个人')];
    await show(tester, space: null, () async {
      await tap(tester, find.byTooltip('新建 bot'));
      expect((find.byType(AlertDialog).evaluate().length, find.text('从其他空间复制').evaluate().length), (1, 0));
    });
    server.spaces = [row('personal', '个人'), row(ops, '运营')];
    await show(tester, space: null, () async {
      await tap(tester, find.byTooltip('新建 bot'));
      expect((find.byType(AlertDialog).evaluate().length, find.text('从其他空间复制').evaluate().length), (0, 1));
      await tap(tester, find.text('新建 bot'));
      expect(find.byType(AlertDialog), findsOneWidget);
    });
  });

  testWidgets('按空间列出别处的 Bot；停着的说清原因，不去问它；现在这个空间不列', (tester) async {
    server.spaces = [row('personal', '个人'), row(ops, '运营', state: 'stopped'), row(dev, '开发')];
    await show(tester, () async {
      await openCopy(tester);
      expect(find.text('个人的'), findsOneWidget);
      expect(find.text('老同事'), findsNothing);
      expect(find.textContaining('这个空间已停用'), findsOneWidget);
      expect(server.sent, isNot(contains('/s/$ops/api/bots')));
      // 那边开起来以后自己就列出来
      server.spaces = [row('personal', '个人'), row(ops, '运营'), row(dev, '开发')];
      await state.spaces.refresh();
      await tester.pumpAndSettle();
      expect(find.text('编辑'), findsOneWidget);
      expect(find.textContaining('这个空间已停用'), findsNothing);
    });
  });

  testWidgets('读不到时写出原因，可以再试', (tester) async {
    server.refuse('/s/$ops/api/bots', 503, 'SPACE_UNAVAILABLE');
    await show(tester, () async {
      await openCopy(tester);
      expect(find.text('这个空间暂时连不上，请稍后再试'), findsOneWidget);
      server.on['/s/$ops/api/bots'] = () => {'bots': [editor]};
      await tap(tester, find.text('重试'));
      expect(find.text('编辑'), findsOneWidget);
    });
  });

  for (final size in const [Size(900, 1800), Size(360, 700)]) {
    testWidgets('照源填好，能改；交上去的只有看得到的内容，界面留在原处（${size.width.toInt()} 宽）', (tester) async {
      await show(tester, size: size, () async {
        await pick(tester, '编辑');
        expect([for (final label in ['名字', '一句话简介', '符号标记', '人设 / 职责']) valueOf(tester, label)], ['编辑', '写稿子的', '✍️', '写短句，不写空话。']);
        await tester.enterText(field('名字'), ' 开发编辑 ');
        await tap(tester, find.text('校对'));
        await tap(tester, submit());
        expect(copies(), [{
          ...sentEditor, 'opId': startsWith('op_'), 'name': '开发编辑', 'skills': [{'title': '标题', 'howto': '短一点'}],
        }]);
        expect((state.currentSpaceId, state.botById('b_new')?.name), (dev, '开发编辑'));
        expect((submit().evaluate().length, find.byType(BotsScreen).evaluate().length), (0, 1));
        expect(find.text('「开发编辑」复制好了'), findsOneWidget);
      });
    });
  }

  testWidgets('没设过形象的，照源那边看到的样子写明', (tester) async {
    server.on['/s/$ops/api/bots'] = () => {'bots': [{'id': 'b_plain', 'name': '没设过'}]};
    await show(tester, () async {
      await pick(tester, '没设过');
      await tap(tester, submit());
      final sent = copies().single;
      expect(sent['avatarShape'], resolveAvatarShape('b_plain', null).index);
      expect(sent['avatarColor'], matches(RegExp(r'^#[0-9A-F]{6}$')));
      expect([sent['skills'], sent['model']], [isEmpty, '']);
    });
  });

  testWidgets('失败留着内容、写出原因；原样重试是同一次，改了内容是新的一次', (tester) async {
    server.refuse(copyPath, 400, 'MODEL_INVALID');
    await show(tester, () async {
      await pick(tester, '编辑');
      await tester.enterText(field('名字'), '开发编辑');
      await tap(tester, submit());
      expect(find.textContaining('所选模型在这里用不了'), findsOneWidget);
      expect(valueOf(tester, '名字'), '开发编辑');
      await tap(tester, submit());
      await tester.enterText(field('一句话简介'), '改稿子的');
      server.on[copyPath] = () => {'bot': {...copies().last, 'id': 'b_new'}};
      await tap(tester, submit());
      final ids = [for (final sent in copies()) sent['opId']];
      expect((ids.length, ids[0] == ids[1], ids[1] == ids[2]), (3, true, false));
      expect(state.botById('b_new')?.tagline, '改稿子的');
    });
  });

  testWidgets('还没回来就换了空间：新 Bot 只属于原来那个空间，不混进眼前这个', (tester) async {
    final gate = Completer<void>();
    server.on[copyPath] = () async {
      await gate.future;
      return {'bot': {...copies().last, 'id': 'b_new'}};
    };
    await show(tester, () async {
      final done = copyBotHere(state, 'op_12345678', {'name': '开发编辑'});
      await state.switchSpace(ops);
      gate.complete();
      expect(await done, isNull);
      expect((state.currentSpaceId, state.botById('b_new')), (ops, null));
      await tester.pumpAndSettle();
    });
  });

  testWidgets('和这里的 Bot 重名、没写名字、写得太长，都先拦下', (tester) async {
    server.on['/s/$ops/api/bots'] = () => {'bots': [{...editor, 'name': '老同事'}]};
    await show(tester, () async {
      await openCopy(tester);
      await tap(tester, find.text('老同事').last);
      expect((find.textContaining('已经有叫这个名字的').evaluate().length, canSubmit(tester)), (1, false));
      await tester.enterText(field('名字'), '新同事');
      await tester.pump();
      expect((find.textContaining('已经有叫这个名字的').evaluate().length, canSubmit(tester)), (0, true));
      await tester.enterText(field('名字'), '  ');
      await tester.pump();
      expect(canSubmit(tester), isFalse);
      await tester.enterText(field('名字'), '新' * 41);
      await tester.pump();
      expect((find.text('最多 40 个字').evaluate().length, canSubmit(tester)), (1, false));
      expect(copies(), isEmpty);
    });
  });

  testWidgets('复制助手：说清得到的是普通成员，不带它的标记和服务端的简介', (tester) async {
    await show(tester, () async {
      await openCopy(tester);
      expect(find.textContaining('服务端的说法'), findsNothing);
      await tap(tester, find.text('运营助手 · 助手'));
      expect(find.textContaining('复制过来是普通成员'), findsOneWidget);
      await tap(tester, submit());
      final sent = copies().single;
      expect((sent['emoji'], sent['tagline'], sent['persona']), ('🤖', '', '分头安排。'));
      expect(sent.keys, unorderedEquals([...sentEditor.keys, 'opId']));
    });
  });

  testWidgets('档位跟着模型走：不会思考的不给选，没有原来那一档就用第一档，换回来还是原来的', (tester) async {
    await show(tester, () async {
      Future<void> choose(String model) async {
        await tap(tester, find.byTooltip('从列表里选'));
        await tap(tester, find.text(model).last);
      }

      String? level() => tester.widgetList<ThinkingLevelField>(find.byType(ThinkingLevelField)).firstOrNull?.value;
      await pick(tester, '编辑');
      expect(level(), 'low');
      await choose('Plain');
      expect((level(), find.textContaining('未开启思考').evaluate().length), (null, 1));
      await choose('Deep');
      expect(level(), 'high');
      await choose('Fast');
      expect(level(), 'low');
      await choose('Deep');
      await tap(tester, submit());
      expect((copies().single['model'], copies().single['thinking']), ('g/deep', 'high'));
    });
  });
}
