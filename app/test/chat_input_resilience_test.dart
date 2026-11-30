// Phase 2.7：输入框防卡顿与防冻（粘贴探测预算 / IME 误触发 / 剪贴板快路径 /
// 焦点恢复 / 局部重绘）。

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/app_state.dart';
import 'package:pi_bot/clipboard_image.dart';
import 'package:pi_bot/l10n/l10n.dart';
import 'package:pi_bot/models.dart';
import 'package:pi_bot/paste_paths.dart';
import 'package:pi_bot/scope.dart';
import 'package:pi_bot/screens/chat_screen.dart';
import 'package:pi_bot/widgets/avatar_character_painter.dart';
import 'package:pi_bot/widgets/avatar_life.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/md_text.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _roomId = 'r-input';

Room _room() => Room(
  id: _roomId,
  name: '输入测试群',
  kind: 'dm',
  botIds: const ['b1'],
  leadBotId: 'b1',
);

Msg _msg(int i) => Msg(
  id: 'm$i',
  roomId: _roomId,
  authorType: i.isEven ? 'user' : 'bot',
  authorId: i.isEven ? null : 'b1',
  authorName: i.isEven ? '我' : '助手',
  text: '第 $i 条消息',
  status: 'done',
  createdAt: i + 1,
);

class _InputState extends AppState {
  @override
  Future<void> loadMessages(String roomId, {bool force = false}) async {}

  @override
  Future<void> loadSummaries({bool force = false}) async {}
}

Future<_InputState> _mount(
  WidgetTester tester, {
  bool isActive = true,
  int messages = 3,
}) async {
  tester.view.physicalSize = const Size(1100, 800);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  final state = _InputState()
    ..rooms = [_room()]
    ..bots = [Bot(id: 'b1', name: '助手', role: 'main')]
    ..messages[_roomId] = [for (var i = 0; i < messages; i++) _msg(i)];
  addTearDown(state.dispose);
  await tester.pumpWidget(
    AppScope(
      state: state,
      child: L10n(
        controller: LocaleController(),
        child: MaterialApp(
          home: Scaffold(
            body: ChatScreen(room: state.rooms.first, isActive: isActive),
          ),
        ),
      ),
    ),
  );
  for (var i = 0; i < 12; i++) {
    await tester.pump(const Duration(milliseconds: 16));
  }
  return state;
}

void main() {
  late Future<ClipboardImage?> Function() originalReader;
  setUp(() {
    BlobAvatar.animationsEnabled = false;
    SharedPreferences.setMockInitialValues({});
    originalReader = clipboardImageReader;
  });
  tearDown(() {
    BlobAvatar.animationsEnabled = true;
    clipboardImageReader = originalReader;
  });

  group('粘贴路径探测（纯逻辑）', () {
    test('UNC 网络路径在 Windows 下拦截，其它平台放行', () {
      expect(isWindowsUncTrap(r'\\nas\share\a.doc', isWindows: true), isTrue);
      expect(isWindowsUncTrap('//nas/share/a.doc', isWindows: true), isTrue);
      expect(isWindowsUncTrap(r'C:\work\a.doc', isWindows: true), isFalse);
      expect(isWindowsUncTrap(r'\\nas\share\a.doc', isWindows: false), isFalse);
    });

    test('IME 上屏：旧文本里有 URL 也不算「本次粘贴了路径」', () {
      const previous = '看下 https://example.com/docs 这个';
      expect(
        pendingPasteCandidate(previous, '$previous测试', composing: false),
        isNull,
        reason: '新增的是中文，不该触发同步文件探测',
      );
      expect(
        pendingPasteCandidate(
          previous,
          '$previous /tmp/a.pdf',
          composing: false,
        )?.trim(),
        '/tmp/a.pdf',
      );
      expect(
        pendingPasteCandidate(previous, '${previous}x', composing: true),
        isNull,
        reason: '组词中一律不探',
      );
      expect(insertedSubstring('abcd', 'abXYcd'), 'XY');
    });

    test('多行大量斜杠：跨行总预算兜底，耗时可控', () {
      final lines = <String>[
        for (var i = 0; i < 200; i++) '/nope/dir$i/file$i.txt 后面还有中文说明',
      ];
      final sw = Stopwatch()..start();
      final result = extractPastedFiles(lines.join('\n'));
      sw.stop();
      expect(result.files, isEmpty);
      expect(
        sw.elapsedMilliseconds,
        lessThan(2000),
        reason: '同步探测次数必须有界（2 秒已经非常宽松）',
      );
    });
  });

  group('输入框交互', () {
    testWidgets('★ 文本剪贴板 Ctrl+V 走快路径：不读剪贴板图片、不堆子进程', (tester) async {
      var imageReads = 0;
      clipboardImageReader = () async {
        imageReads += 1;
        throw StateError('文本粘贴不应调起 PowerShell/osascript');
      };
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.getData') {
            return <String, dynamic>{'text': '粘贴的文字'};
          }
          return null;
        },
      );
      addTearDown(() {
        tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform,
          null,
        );
      });

      await _mount(tester);
      await tester.tap(find.byType(TextField));
      await tester.pump();

      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyV);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pump(const Duration(milliseconds: 50));

      final field = tester.widget<TextField>(find.byType(TextField));
      expect(field.controller!.text, '粘贴的文字');
      expect(imageReads, 0, reason: '有文本时绝不能去读剪贴板图片');
    });

    testWidgets('★ 切房回来焦点在按钮上：自动还给输入框', (tester) async {
      final buttonFocus = FocusNode();
      addTearDown(buttonFocus.dispose);
      tester.view.physicalSize = const Size(1100, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final state = _InputState()
        ..rooms = [_room()]
        ..bots = [Bot(id: 'b1', name: '助手', role: 'main')]
        ..messages[_roomId] = [_msg(1)];
      addTearDown(state.dispose);

      Widget build(bool active) => AppScope(
        state: state,
        child: L10n(
          controller: LocaleController(),
          child: MaterialApp(
            home: Scaffold(
              body: Column(
                children: [
                  TextButton(
                    focusNode: buttonFocus,
                    onPressed: () {},
                    child: const Text('侧栏按钮'),
                  ),
                  Expanded(
                    child: ChatScreen(room: state.rooms.first, isActive: active),
                  ),
                ],
              ),
            ),
          ),
        ),
      );

      await tester.pumpWidget(build(false));
      await tester.pump(const Duration(milliseconds: 100));
      buttonFocus.requestFocus();
      await tester.pump();
      expect(buttonFocus.hasFocus, isTrue);

      await tester.pumpWidget(build(true));
      for (var i = 0; i < 8; i++) {
        await tester.pump(const Duration(milliseconds: 16));
      }

      final field = tester.widget<TextField>(find.byType(TextField));
      expect(field.focusNode!.hasFocus, isTrue, reason: '切回房间要能直接打字');
      expect(buttonFocus.hasFocus, isFalse);
    });

    testWidgets('★ 输入 @ 只重绘浮层，不重建消息列表', (tester) async {
      await _mount(tester, messages: 6);
      var mdRebuilds = 0;
      debugOnRebuildDirtyWidget = (element, _) {
        if (element.widget is MdText) mdRebuilds += 1;
      };
      addTearDown(() => debugOnRebuildDirtyWidget = null);

      await tester.tap(find.byType(TextField));
      await tester.pump();
      await tester.enterText(find.byType(TextField), '@');
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 16));
      }

      expect(mdRebuilds, 0, reason: '敲 @ 不该让整页消息重建（Phase 2.7 的核心）');
    });
    testWidgets('★ 敲字时顶栏头像切 listening，消息列表仍 0 重建', (tester) async {
      await _mount(tester, messages: 4);
      AvatarMood? moodOf() {
        final paints = tester.widgetList<CustomPaint>(
          find.byType(CustomPaint),
        );
        for (final p in paints) {
          final painter = p.painter;
          if (painter is AvatarCharacterPainter) return painter.mood;
        }
        return null;
      }

      expect(moodOf(), isNot(AvatarMood.listening));
      var mdRebuilds = 0;
      debugOnRebuildDirtyWidget = (element, _) {
        if (element.widget is MdText) mdRebuilds += 1;
      };
      addTearDown(() => debugOnRebuildDirtyWidget = null);

      await tester.tap(find.byType(TextField));
      await tester.pump();
      await tester.enterText(find.byType(TextField), '正在打字');
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 16));
      }

      expect(moodOf(), AvatarMood.listening, reason: '头像要实时切 listening');
      expect(mdRebuilds, 0, reason: '头像的局部重绘不能带上消息列表');
    });
  });
}
