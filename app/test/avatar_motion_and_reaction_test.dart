// Phase 2：环境微动作（纯函数）+ 活动唤醒 + 表态微表情联动 + 0 Ticker 红线。
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/reaction_palette.dart';
import 'package:pi_bot/widgets/avatar_character_painter.dart';
import 'package:pi_bot/widgets/avatar_life.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';

ReactionEvent _event({
  String roomId = 'r1',
  String? targetAuthorId = 'b1',
  String emoji = '👍',
  bool added = true,
}) {
  return ReactionEvent(
    roomId: roomId,
    msgId: 'm1',
    actorId: 'user',
    emoji: emoji,
    added: added,
    targetAuthorId: targetAuthorId,
    at: DateTime(2026),
  );
}

AvatarCharacterPainter? _painterIn(WidgetTester tester, Finder root) {
  final paints = tester.widgetList<CustomPaint>(
    find.descendant(of: root, matching: find.byType(CustomPaint)),
  );
  for (final paint in paints) {
    final painter = paint.painter;
    if (painter is AvatarCharacterPainter) return painter;
  }
  return null;
}

/// 采样若干帧，只要出现「0 个瞬时回调」就认为已经停表。
Future<bool> _settlesToZero(WidgetTester tester, {int samples = 60}) async {
  for (var i = 0; i < samples; i++) {
    await tester.pump(const Duration(milliseconds: 500));
    if (tester.binding.transientCallbackCount == 0) return true;
  }
  return false;
}

void main() {
  setUp(() => BlobAvatar.animationsEnabled = true);
  tearDown(() => BlobAvatar.animationsEnabled = true);

  group('环境微动作曲库（纯函数）', () {
    test('自主速率必须比指针跟随柔和', () {
      expect(AvatarLife.ambientGazeRate, lessThan(AvatarLife.gazeFollowRate));
    });

    test('每种心情都有非空序列，总时长 <= 2.4s 且最后一步回正', () {
      for (final mood in AvatarMood.values) {
        for (var seed = 0; seed < 8; seed++) {
          final steps = planAmbientGesture(
            mood: mood,
            rng: math.Random(seed),
            size: 44,
          );
          expect(steps, isNotEmpty, reason: '$mood 必须产出动作');
          final total = steps.fold<int>(0, (sum, step) => sum + step.holdMs);
          expect(
            total,
            lessThanOrEqualTo(2400),
            reason: '$mood 单组动作不能超过 2.4 秒',
          );
          final last = steps.last;
          expect(last.targetGaze, Offset.zero, reason: '$mood 必须回正视线');
          expect(last.targetRoll, 0, reason: '$mood 必须回正歪头');
          for (final step in steps) {
            expect(step.holdMs, inInclusiveRange(60, 1200));
            expect(step.targetRoll.abs(), lessThanOrEqualTo(0.09));
          }
        }
      }
    });

    test('busy 的三种动作都能轮到（阅读 / 歪头 / 双眨眼）', () {
      var sawBlink = false;
      var sawScan = false;
      for (var seed = 0; seed < 30; seed++) {
        final steps = planAmbientGesture(
          mood: AvatarMood.busy,
          rng: math.Random(seed),
          size: 44,
        );
        if (steps.any((s) => s.triggerDoubleBlink)) sawBlink = true;
        if (steps.any((s) => s.targetGaze.dx.abs() > 5)) sawScan = true;
      }
      expect(sawBlink, isTrue);
      expect(sawScan, isTrue);
    });
  });

  group('活动唤醒', () {
    testWidgets('★ busy 头像持续收到活动就跨越 120s 静默窗口，停喂后照样睡', (tester) async {
      final tick = ValueNotifier<int>(0);
      addTearDown(tick.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: BlobAvatar(
              seed: 'b_busy',
              color: const Color(0xFF1E86FC),
              size: 64,
              mood: AvatarMood.busy,
              activityListenable: tick,
            ),
          ),
        ),
      );
      await tester.pump();

      // 每 40s 喂一次活动，跨过 activeWorkSettleAfter（120s）
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(seconds: 40));
        tick.value++;
        await tester.pump();
      }
      expect(
        tester.binding.transientCallbackCount,
        greaterThan(0),
        reason: '持续活动期间头像必须一直醒着（wobble 在跑）',
      );

      // 停喂 → 120s 静默窗口到点后，呼吸（wobble）必须停：相位冻结
      expect(
        _painterIn(tester, find.byType(BlobAvatar))?.phase,
        isNotNull,
      );
      await tester.pump(const Duration(seconds: 125));
      await tester.pump(const Duration(milliseconds: 100));
      final phaseA = _painterIn(tester, find.byType(BlobAvatar))?.phase;
      await tester.pump(const Duration(milliseconds: 400));
      final phaseB = _painterIn(tester, find.byType(BlobAvatar))?.phase;
      expect(
        phaseB,
        phaseA,
        reason: '真的没动静了就要停，不能常驻呼吸 Ticker',
      );
    });

    testWidgets('静态头像（animate:false）不订阅、0 Ticker', (tester) async {
      final tick = ValueNotifier<int>(0);
      final reaction = ValueNotifier<ReactionEvent?>(null);
      addTearDown(tick.dispose);
      addTearDown(reaction.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: BlobAvatar(
              seed: 'b_static',
              color: const Color(0xFF1E86FC),
              size: 64,
              animate: false,
              activityListenable: tick,
              reactionListenable: reaction,
              reactionRoomId: 'r1',
            ),
          ),
        ),
      );
      await tester.pump();
      tick.value++;
      reaction.value = _event();
      await tester.pump(const Duration(milliseconds: 300));
      expect(tester.binding.transientCallbackCount, 0);
      expect(
        _painterIn(tester, find.byType(BlobAvatar))?.reactionMood,
        isNull,
        reason: '静态头像不做表态微表情',
      );
    });
  });

  group('表态联动', () {
    testWidgets('★ 四个情绪档位命中自己：painter 收到对应 mood 且强度 > 0', (tester) async {
      for (final (emoji, mood) in [
        ('👍', ReactionMood.positive),
        ('🐶', ReactionMood.playful),
        ('🙄', ReactionMood.skeptical),
        ('👎', ReactionMood.negative),
      ]) {
        final events = ValueNotifier<ReactionEvent?>(null);
        await tester.pumpWidget(
          MaterialApp(
            home: Center(
              child: BlobAvatar(
                seed: 'b1',
                color: const Color(0xFF1E86FC),
                size: 96,
                mood: AvatarMood.idle,
                reactionListenable: events,
                reactionRoomId: 'r1',
              ),
            ),
          ),
        );
        await tester.pump();
        events.value = _event(emoji: emoji);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 500));

        final painter = _painterIn(tester, find.byType(BlobAvatar));
        expect(painter?.reactionMood, mood, reason: '$emoji 应该是 $mood');
        expect(
          painter?.reactionIntensity ?? 0,
          greaterThan(0.2),
          reason: '$emoji 播放中强度必须起来',
        );
        events.dispose();
      }
    });

    testWidgets('★ 连续两次表态：后一次的 mood 不会被前一次的完成回调抹掉', (tester) async {
      final events = ValueNotifier<ReactionEvent?>(null);
      addTearDown(events.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: BlobAvatar(
              seed: 'b1',
              color: const Color(0xFF1E86FC),
              size: 96,
              mood: AvatarMood.idle,
              reactionListenable: events,
              reactionRoomId: 'r1',
            ),
          ),
        ),
      );
      await tester.pump();

      events.value = _event(emoji: '👍');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 200));
      // 200ms 后立刻换一个：旧动画的 whenComplete 会在这里被触发
      events.value = _event(emoji: '🐶');
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));

      final painter = _painterIn(tester, find.byType(BlobAvatar));
      expect(
        painter?.reactionMood,
        ReactionMood.playful,
        reason: '后一次表态不能被前一次的回调清掉（代数守卫）',
      );
      expect(painter?.reactionIntensity ?? 0, greaterThan(0.2));
    });
    testWidgets('★ 群头像只让被点的那个成员动，别的房间/取消表态不误触发', (tester) async {
      final events = ValueNotifier<ReactionEvent?>(null);
      addTearDown(events.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: GroupBlobAvatar(
              seeds: const ['b1', 'b2'],
              size: 120,
              animate: true,
              reactionListenable: events,
              reactionRoomId: 'r1',
            ),
          ),
        ),
      );
      await tester.pump();

      events.value = _event();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      final b1 = _painterIn(tester, find.byKey(const ValueKey('b1')));
      final b2 = _painterIn(tester, find.byKey(const ValueKey('b2')));
      expect(b1?.reactionMood, ReactionMood.positive);
      expect(b1?.reactionIntensity ?? 0, greaterThan(0.2));
      expect(b2?.reactionMood, isNull, reason: '没被点的成员不许跟着动');

      // 别的房间
      events.value = null;
      await tester.pump(const Duration(milliseconds: 1600));
      events.value = _event(roomId: 'r2');
      await tester.pump(const Duration(milliseconds: 400));
      expect(
        _painterIn(tester, find.byKey(const ValueKey('b1')))?.reactionMood,
        isNull,
        reason: '别的房间的表态不能误触发',
      );

      // 取消表态（added:false）
      events.value = null;
      await tester.pump(const Duration(milliseconds: 1600));
      events.value = _event(added: false);
      await tester.pump(const Duration(milliseconds: 400));
      expect(
        _painterIn(tester, find.byKey(const ValueKey('b1')))?.reactionMood,
        isNull,
        reason: '取消表态不播',
      );
    });

    testWidgets('★ 微表情播完 + 静默窗口后严格 0 Ticker', (tester) async {
      final events = ValueNotifier<ReactionEvent?>(null);
      addTearDown(events.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: BlobAvatar(
              seed: 'b1',
              color: const Color(0xFF1E86FC),
              size: 96,
              mood: AvatarMood.idle,
              reactionListenable: events,
              reactionRoomId: 'r1',
            ),
          ),
        ),
      );
      await tester.pump();
      events.value = _event();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 700));
      expect(tester.binding.transientCallbackCount, greaterThan(0));

      // 动画 1.4s 结束 + 唤醒窗口（idle 6s）结束后必须归 0
      expect(
        await _settlesToZero(tester),
        isTrue,
        reason: '表态动画播完不能留下常驻 Ticker',
      );
      expect(
        _painterIn(tester, find.byType(BlobAvatar))?.reactionMood,
        isNull,
      );
    });
  });
}
