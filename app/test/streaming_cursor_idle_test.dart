import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';
import 'package:pi_bot/widgets/streaming_markdown_view.dart';

/// 卡在 `streaming` 的消息不能永远跟光标闪。
///
/// 现场：`r_29ae2f23bf6790c2` 里有一条正文 0 字、`updatedAt` 停了 4 分钟的消息，
/// 状态仍是 `streaming`（服务端那一轮再没回来）。它渲染成
/// `StreamingMarkdownView(streaming: true)`，于是 `_cursorPulse.repeat()`
/// 永不停止 —— 一个 60fps 的 ShaderMask，一直在重绘。
///
/// 现在加了静默上限：5 秒没有新正文就把脉冲停掉（`StreamingMarkdownView.idleStopAfter`），
/// 下次 `didUpdateWidget`（有新文本进来）再自动恢复。
void main() {
  setUp(() {
    BlobAvatar.animationsEnabled = true;
    StreamingMarkdownView.pacingEnabled = true;
  });
  tearDown(() {
    BlobAvatar.animationsEnabled = true;
    StreamingMarkdownView.pacingEnabled = true;
  });

  testWidgets('streaming 但一直没新文本 → 光标脉冲停表', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: StreamingMarkdownView('', streaming: true, forcePacing: true),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 16));

    // 刚挂上时应该是在闪的
    expect(
      tester.binding.transientCallbackCount,
      greaterThan(0),
      reason: '刚开始 streaming 时应该有光标脉冲',
    );

    // 静默超过上限（不给任何新文本）
    final waits = (StreamingMarkdownView.idleStopAfter.inMilliseconds / 500).ceil() + 4;
    for (var i = 0; i < waits; i++) {
      await tester.pump(const Duration(milliseconds: 500));
    }
    expect(
      tester.binding.transientCallbackCount,
      0,
      reason: '${StreamingMarkdownView.idleStopAfter.inSeconds}s 没新文本，光标就该停了',
    );
  });

  testWidgets('有新文本进来时脉冲自动恢复（不能一睡不醒）', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: StreamingMarkdownView('', streaming: true, forcePacing: true),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 16));
    final waits = (StreamingMarkdownView.idleStopAfter.inMilliseconds / 500).ceil() + 4;
    for (var i = 0; i < waits; i++) {
      await tester.pump(const Duration(milliseconds: 500));
    }
    expect(tester.binding.transientCallbackCount, 0, reason: '先确认已经停了');

    // 新文本到达 → didUpdateWidget → _syncState 应当重新 repeat
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: StreamingMarkdownView('新的正文来了', streaming: true, forcePacing: true),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 16));
    expect(
      tester.binding.transientCallbackCount,
      greaterThan(0),
      reason: '恢复出字时光标要回来',
    );
  });
}
