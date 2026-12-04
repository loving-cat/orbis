// 手机端忙碌头像「静默后停帧」+ 系统「减少动态效果」（v2.1.4 提交 8）。
//   cd app && flutter test test/avatar_mobile_profile_test.dart
//
// 为什么要这条：忙/说话的头像原来会一直挂在 `_ambientAllowed == true` 上，
// 手机上一条长回答就能让它 60fps 烧几十分钟。现在：
//   · 手机 + 忙碌 → 过了 AvatarLife.activeWorkSettleAfter（120s）静默窗口就停帧；
//   · 系统「减少动态效果」开着 → 任何平台都完全静止；
//   · 桌面端行为不变（>= 80% 的采样点仍有活动帧）。
// 采样方式与 avatar_idle_ticker_test 一致：看 transientCallbackCount（在跑的 Ticker 数）。
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/widgets/avatar_life.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';

/// 5 个忙碌头像（真机上一屏部门列表就是这个量级）。
const int kAvatarCount = 5;

Future<void> pumpAvatars(
  WidgetTester tester, {
  AvatarMood mood = AvatarMood.busy,
  bool reduceMotion = false,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      home: MediaQuery(
        data: MediaQueryData(disableAnimations: reduceMotion),
        child: Scaffold(
          body: Column(
            children: <Widget>[
              for (var i = 0; i < kAvatarCount; i++)
                BlobAvatar(seed: 'busy-$i', color: Colors.blue, mood: mood),
            ],
          ),
        ),
      ),
    ),
  );
  await tester.pump(const Duration(milliseconds: 16));
}

/// 按 320ms 一格推进 [total] 那么久（沿用既有测试的步长，避免 Ticker 抖动）。
Future<void> advance(WidgetTester tester, Duration total) async {
  final steps = (total.inMilliseconds / 320).ceil();
  for (var i = 0; i < steps; i++) {
    await tester.pump(const Duration(milliseconds: 320));
  }
}

/// 在 [window] 这段时间里按 500ms 采样，返回「有活动 Ticker 的采样点占比」。
Future<double> activeFrameRatio(
  WidgetTester tester, {
  Duration window = const Duration(seconds: 60),
}) async {
  const step = Duration(milliseconds: 500);
  final samples = window.inMilliseconds ~/ step.inMilliseconds;
  var active = 0;
  for (var i = 0; i < samples; i++) {
    await tester.pump(step);
    if (tester.binding.transientCallbackCount > 0) active++;
  }
  return active / samples;
}

void main() {
  setUp(() {
    BlobAvatar.animationsEnabled = true;
    AvatarLife.pointer.value = null;
    AvatarLife.mobileProfile = false;
  });
  tearDown(() {
    AvatarLife.pointer.value = null;
    BlobAvatar.animationsEnabled = true;
    AvatarLife.mobileProfile = false;
  });

  group('纯判定 ambientAllowedFor', () {
    bool allowed({
      bool animationsEnabled = true,
      bool reduceMotion = false,
      bool mobile = true,
      bool activeWork = true,
      bool alive = true,
      bool awake = true,
    }) =>
        AvatarLife.ambientAllowedFor(
          animationsEnabled: animationsEnabled,
          reduceMotion: reduceMotion,
          mobile: mobile,
          activeWork: activeWork,
          alive: alive,
          awake: awake,
        );

    test('减少动态效果：任何平台都不跑', () {
      expect(allowed(reduceMotion: true, mobile: false), isFalse);
      expect(allowed(reduceMotion: true, mobile: true), isFalse);
    });

    test('手机 + 忙碌：必须 awake（静默 120s 后 awake=false 就停）', () {
      expect(allowed(mobile: true, activeWork: true, awake: true), isTrue);
      expect(allowed(mobile: true, activeWork: true, awake: false), isFalse);
    });

    test('桌面 + 忙碌：不要求 awake（行为与旧版一致）', () {
      expect(allowed(mobile: false, activeWork: true, awake: false), isTrue);
    });

    test('忙之外（醒着才动）在两个平台都一样', () {
      expect(allowed(mobile: true, activeWork: false, awake: true), isTrue);
      expect(allowed(mobile: true, activeWork: false, awake: false), isFalse);
      expect(allowed(mobile: false, activeWork: false, awake: false), isFalse);
    });

    test('animationsEnabled=false 一律不跑', () {
      expect(allowed(animationsEnabled: false), isFalse);
    });
  });

  testWidgets('手机：5 个忙碌头像过了 120s 静默窗口后，60s 采样活动占比 <= 5%', (tester) async {
    AvatarLife.mobileProfile = true;
    await pumpAvatars(tester);
    await advance(tester, AvatarLife.activeWorkSettleAfter + const Duration(seconds: 15));

    final ratio = await activeFrameRatio(tester);
    debugPrint('手机（mobileProfile）活动帧占比：${(ratio * 100).toStringAsFixed(1)}%');
    expect(ratio, lessThanOrEqualTo(0.05),
        reason: '手机上一屏忙碌头像在静默后必须停帧，否则一直在烧电池');

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets('系统「减少动态效果」：任意平台都完全静止（0%）', (tester) async {
    AvatarLife.mobileProfile = true;
    await pumpAvatars(tester, reduceMotion: true);
    await advance(tester, const Duration(seconds: 2));
    final ratio = await activeFrameRatio(tester, window: const Duration(seconds: 20));
    debugPrint('reduceMotion 活动帧占比：${(ratio * 100).toStringAsFixed(1)}%');
    expect(ratio, 0, reason: 'disableAnimations 开着就必须一颗头像都不动');
    expect(tester.binding.transientCallbackCount, 0);

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets('桌面：忙碌头像保持原有活力（>= 80% 采样点有活动帧）', (tester) async {
    AvatarLife.mobileProfile = false;
    await pumpAvatars(tester);
    await advance(tester, AvatarLife.activeWorkSettleAfter + const Duration(seconds: 15));
    final ratio = await activeFrameRatio(tester);
    debugPrint('桌面活动帧占比：${(ratio * 100).toStringAsFixed(1)}%');
    expect(ratio, greaterThanOrEqualTo(0.8), reason: '桌面端行为不能被这笔改动带跑');

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });

  testWidgets('手机：静默停帧后情绪切到 speaking，要重新动起来', (tester) async {
    AvatarLife.mobileProfile = true;
    await pumpAvatars(tester);
    await advance(tester, AvatarLife.activeWorkSettleAfter + const Duration(seconds: 15));
    expect(await activeFrameRatio(tester, window: const Duration(seconds: 5)), lessThan(0.05));

    // 情绪变化 = 真实事件，必须唤醒
    await pumpAvatars(tester, mood: AvatarMood.speaking);
    final ratio = await activeFrameRatio(tester, window: const Duration(seconds: 10));
    debugPrint('情绪切换后活动帧占比：${(ratio * 100).toStringAsFixed(1)}%');
    expect(ratio, greaterThan(0.5), reason: '说话时必须重新动起来（不能一直装死）');

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
  });
}
