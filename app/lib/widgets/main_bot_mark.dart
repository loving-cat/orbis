import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../l10n/l10n.dart';
import '../models.dart';

/// 主助手的 Orbis 星环。旧数据的 π 和新数据的 ◉ 只在展示时转换，
/// 存储和提及解析继续使用原符号，普通成员仍可自定义同样的文字。
bool usesOrbisMark(String? symbol) => switch (symbol?.trim()) {
  null || '' || 'π' || '◉' => true,
  _ => false,
};

String botSymbolText(Bot bot) =>
    bot.isMain && usesOrbisMark(bot.emoji) ? '' : bot.emoji ?? '';

/// 大头像右下角使用完整星环，小头像只给角色围上一次轨道，保留表情和视线。
class MainBotMark extends StatelessWidget {
  const MainBotMark.badge({super.key, this.size = 15}) : orbit = false;
  const MainBotMark.orbit({super.key}) : size = 0, orbit = true;

  final double size;
  final bool orbit;

  static Widget? badgeFor(String? symbol, double size) {
    if (size < 40) return null;
    if (usesOrbisMark(symbol)) {
      return MainBotMark.badge(size: (size * .33).clamp(14.0, 20.0));
    }
    return Text(symbol!, style: TextStyle(fontSize: size * .27, height: 1));
  }

  @override
  Widget build(BuildContext context) {
    final light = Theme.of(context).brightness == Brightness.light;
    return IgnorePointer(
      child: Semantics(
        image: true,
        label: 'Orbis · ${L10n.s(context).t('bots.manager')}',
        child: CustomPaint(
          key: ValueKey(orbit ? 'main-bot-orbit' : 'main-bot-badge'),
          size: Size.square(size),
          painter: _OrbitPainter(orbit: orbit, light: light),
        ),
      ),
    );
  }
}

class _OrbitPainter extends CustomPainter {
  const _OrbitPainter({required this.orbit, required this.light});

  final bool orbit;
  final bool light;

  static const _space = Color(0xff100e21);
  static const _pink = Color(0xffff407f);
  static const _lime = Color(0xffcaff00);

  @override
  void paint(Canvas canvas, Size size) {
    final side = size.shortestSide;
    if (side <= 0) return;
    final center = size.center(Offset.zero);
    canvas.save();
    canvas.translate(center.dx, center.dy);
    canvas.scale(side);
    final brush = Paint()..color = _space;
    if (orbit) {
      // 绕过眼睛。只画前半圈与两端回折，角色本身即是行星。
      canvas.translate(0, .075);
      canvas.rotate(-.39);
      final arc = Path()
        ..moveTo(-.34, -.09)
        ..cubicTo(-.64, -.06, -.55, .19, 0, .19)
        ..cubicTo(.55, .19, .64, -.06, .34, -.09);
      brush
        ..style = PaintingStyle.stroke
        ..strokeCap = StrokeCap.round
        ..strokeWidth = .135
        ..color = light ? Colors.white : _space;
      canvas.drawPath(arc, brush);
      brush
        ..strokeWidth = .073
        ..color = light ? _space : _lime;
      canvas.drawPath(arc, brush);
    } else {
      // 深空底让两种主题下的小号标识都保留对比度。
      canvas.drawCircle(Offset.zero, .5, brush);
      canvas.rotate(-.46);
      final disc = Rect.fromCenter(
        center: Offset.zero,
        width: .89,
        height: .205,
      );
      // 先画远端，再让不透明的星体遮住它。中心挖空处也必须是深空底色。
      canvas.drawOval(disc, brush..color = _lime);
      canvas.drawCircle(Offset.zero, .331, brush..color = _space);
      canvas.drawCircle(Offset.zero, .311, brush..color = _pink);
      canvas.drawCircle(Offset.zero, .193, brush..color = _space);
      // 近端是一道实心斜带，直边过圆心，外缘与两端自然相接。
      canvas.drawArc(disc, 0, math.pi, true, brush..color = _lime);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_OrbitPainter oldDelegate) =>
      oldDelegate.orbit != orbit || oldDelegate.light != light;
}
