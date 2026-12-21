import 'dart:ui' show PointerDeviceKind;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_bot/widgets/thinking_slider.dart';

const _levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

void main() {
  final slider = find.byType(ThinkingSlider);
  final saved = <String>[];
  setUp(() {
    ThinkingSlider.animationsEnabled = false;
    saved.clear();
  });
  tearDown(() => ThinkingSlider.animationsEnabled = true);

  Future<void> show(
    WidgetTester tester, {
    int n = 7,
    double width = 330,
  }) async {
    var selected = 'off';
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: SizedBox(
              width: width,
              child: StatefulBuilder(
                builder: (context, update) => ThinkingSlider(
                  levels: _levels.take(n).toList(),
                  value: selected,
                  onChanged: (next) {
                    saved.add(next);
                    update(() => selected = next);
                  },
                ),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
  }

  Offset boundary(WidgetTester tester, int lowerIndex) {
    final r = tester.getRect(slider);
    final step =
        (r.width - 30) /
        (tester.widget<ThinkingSlider>(slider).levels.length - 1);
    return Offset(r.left + 15 + (lowerIndex + .5) * step, r.top + 17);
  }

  void expectLevel(WidgetTester tester, int index) {
    final labels = tester
        .widgetList<Text>(
          find.descendant(of: slider, matching: find.byType(Text)),
        )
        .toList();
    final paint = tester.widget<CustomPaint>(
      find.descendant(of: slider, matching: find.byType(CustomPaint)),
    );
    expect(
      (paint.painter as dynamic).t,
      closeTo(index / (labels.length - 1), 1e-7),
    );
    expect(labels[index].style?.fontWeight, FontWeight.w600);
    expect(
      labels.where((l) => l.style?.fontWeight == FontWeight.w600),
      hasLength(1),
    );
  }

  testWidgets('快速来回点击当前值只绘制一个标题，不重用离场动画的键', (tester) async {
    var value = 'medium';
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: StatefulBuilder(
            builder: (context, rebuild) {
              return SizedBox(
                width: 330,
                child: ThinkingLevelField(
                  levels: _levels,
                  value: value,
                  onChanged: (next) => rebuild(() => value = next),
                ),
              );
            },
          ),
        ),
      ),
    );
    final mid = boundary(tester, 3);
    final gesture = await tester.startGesture(mid + const Offset(2, 0));
    await tester.pump(const Duration(milliseconds: 160));
    expect(find.text('高'), findsNWidgets(2), reason: '右上读数和预览要同步');
    expect(value, 'medium');
    await gesture.cancel();
    await tester.pump();
    expect(find.text('中'), findsNWidgets(2));
    expect(value, 'medium');
    for (final dx in [8.0, -8.0, 8.0]) {
      await tester.tapAt(mid + Offset(dx, 0));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 16));
      expect(tester.takeException(), isNull);
      expect(find.text(dx > 0 ? '高' : '中'), findsNWidgets(2));
      expect(find.text(dx > 0 ? '中' : '高'), findsOneWidget);
    }
  });

  for (final device in [PointerDeviceKind.mouse, PointerDeviceKind.touch]) {
    for (final side in [-1.0, 1.0]) {
      testWidgets('$device 分界线 $side 像素停按后，松手保留预览且只提交一次', (tester) async {
        await show(tester);
        final down = boundary(tester, 4) + Offset(side, 0);
        final gesture = await tester.startGesture(down, kind: device);
        await tester.pump(const Duration(milliseconds: 240));
        final target = side < 0 ? 4 : 5;
        expectLevel(tester, target);
        expect(saved, isEmpty);
        await gesture.up();
        await tester.pump();
        expectLevel(tester, target);
        expect(saved, [_levels[target]]);
      });
    }
    testWidgets('$device 明确拖过分界才换档，反向微移不来回跳', (tester) async {
      await show(tester, n: 6);
      final mid = boundary(tester, 3);
      final gesture = await tester.startGesture(
        mid - const Offset(30, 0),
        kind: device,
      );
      await tester.pump(const Duration(milliseconds: 160));
      Future<void> move(double dx, int expected) async {
        await gesture.moveTo(mid + Offset(dx, 0));
        await tester.pump();
        expectLevel(tester, expected);
        expect(saved, isEmpty);
      }

      await move(-5, 3);
      for (final d in [1.0, -1.0, 2.0, -2.0]) {
        await move(d, 3);
      }
      await move(8, 4);
      for (final d in [-1.0, 1.0, -2.0, 2.0]) {
        await move(d, 4);
      }
      await move(-8, 3);
      await gesture.up();
      await tester.pump();
      expectLevel(tester, 3);
      expect(saved, ['medium']);
    });
  }

  for (final delay in [15, 220]) {
    testWidgets('鼠标在按下 $delay 毫秒后轻微跨过分界，仍以按下的一侧为准', (tester) async {
      await show(tester);
      final mid = boundary(tester, 4);
      final gesture = await tester.startGesture(
        mid - const Offset(1, 0),
        kind: PointerDeviceKind.mouse,
      );
      await tester.pump(Duration(milliseconds: delay));
      for (final dx in [2.0, -1.0, 1.0]) {
        await gesture.moveTo(mid + Offset(dx, 0));
        await tester.pump();
        expectLevel(tester, 4);
      }
      await gesture.up();
      await tester.pump();
      expect(saved, ['high']);
    });
  }

  testWidgets('独立点击不继承拖动缓冲，两侧各偏一像素可选中相邻档位', (tester) async {
    await show(tester, width: 381);
    final mid = boundary(tester, 4);
    for (final dx in [-1.0, 1.0, 1.0, -1.0]) {
      await tester.tapAt(mid + Offset(dx, 0), kind: PointerDeviceKind.mouse);
      await tester.pump();
      expectLevel(tester, dx > 0 ? 5 : 4);
    }
    expect(saved, ['high', 'xhigh', 'high']);
  });

  for (final n in [6, 7]) {
    testWidgets('$n 档文字中心与对应刻度重合', (tester) async {
      await show(tester, n: n, width: 380);
      final labels = find.descendant(of: slider, matching: find.byType(Text));
      final box = tester.getRect(slider);
      for (var i = 0; i < n; i++) {
        final label = labels.at(i);
        final x = box.left + 15 + (box.width - 30) * i / (n - 1);
        expect(
          tester.getCenter(label).dx,
          closeTo(x, .5),
          reason: '第 ${i + 1} 个档位',
        );
        await tester.tap(label);
        await tester.pump();
        expectLevel(tester, i);
      }
    });
  }
}
