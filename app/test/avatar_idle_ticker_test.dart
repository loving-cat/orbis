import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/widgets/avatar_life.dart';
import 'package:pi_bot/widgets/blob_avatar.dart';

/// 空闲空转的**不变量**：一个头像只要“静下来够久”，就必须一个 Ticker 都不剩。
///
/// 背景（实测，本地实例 orbis.exe）：可见且不操作时稳定吃 129~143% 单核，
/// 最小化后仍 108% —— 说明有 Ticker 在持续 requestFrame，不是“可见才画”。
/// 用 `transientCallbackCount`（= 当前有几个 Ticker 在逐帧要帧）量出来是：
///   · 6 个 idle 头像 → 0 个 Ticker  ✅ `_sleep()` 会把它停掉
///   · 6 个 busy 头像 → 12 个 Ticker ❌ `_wake()` 里
///       `if (widget.mood.isActiveWork) return;` 直接跳过了挂 settle 计时器，
///       于是 `_wobble.repeat()` 永不停止。
///
/// 现在忙/说话也有静默上限（`AvatarLife.activeWorkSettleAfter`），
/// 这条测试钉住"上限确实生效"。
void main() {
  setUp(() {
    BlobAvatar.animationsEnabled = true;
    AvatarLife.pointer.value = null;
  });
  tearDown(() {
    AvatarLife.pointer.value = null;
    BlobAvatar.animationsEnabled = true;
  });

  /// 建 count 个头像，跑够 settle 时间，返回还在跑的 Ticker 数。
  Future<int> tickersAfter(
    WidgetTester tester,
    AvatarMood mood,
    Duration idle, {
    int count = 6,
  }) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Column(
            children: <Widget>[
              for (var i = 0; i < count; i++)
                BlobAvatar(seed: 'idle-$i', color: Colors.blue, mood: mood),
            ],
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 16));
    final steps = (idle.inMilliseconds / 320).ceil();
    for (var i = 0; i < steps; i++) {
      await tester.pump(const Duration(milliseconds: 320));
    }
    return tester.binding.transientCallbackCount;
  }

  testWidgets('idle 头像静下来（6s）后一个 Ticker 都不留', (tester) async {
    final n = await tickersAfter(tester, AvatarMood.idle, const Duration(seconds: 10));
    expect(n, 0, reason: 'idle 头像超过 settleAfter 后必须停表，否则桌面端一直烧帧');

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();
    expect(tester.binding.transientCallbackCount, 0);
  });

  testWidgets('busy 头像静默超过上限后不再持续要帧（原来永不停）', (tester) async {
    const n = 3;
    // 上限前：还在动（这是设计意图，忙就该有反应）
    final before = await tickersAfter(
      tester,
      AvatarMood.busy,
      const Duration(seconds: 10),
      count: n,
    );
    expect(before, greaterThan(0), reason: '忙的头像刚醒时应该在动');

    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump();

    // 上限后：持续要帧的 wobble 必须停掉，只剩环境视线的那一下。
    // （`isActiveWork` 仍会被 `_ambientAllowed` 放行，所以每 1.4~3s 会有
    //   一次约 180ms 的视线小动画 —— 那是“安静但还在看”，不是 60fps 常驻。）
    final after = await tickersAfter(
      tester,
      AvatarMood.busy,
      AvatarLife.activeWorkSettleAfter + const Duration(seconds: 12),
      count: n,
    );
    expect(
      after,
      lessThanOrEqualTo(n),
      reason: '忙的头像静默 ${AvatarLife.activeWorkSettleAfter.inSeconds}s 后，'
          '$n 个头像最多只能剩下环境视线的零星帧（实测 $before → $after）',
    );
  });
}
