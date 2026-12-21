import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../theme.dart';

/// 服务端概览的装饰插画。等距网格和机架共用投影，随主题色与面板尺寸重绘。
class SettingsServerArt extends StatelessWidget {
  const SettingsServerArt({super.key});

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: RepaintBoundary(
        child: CustomPaint(
          painter: _RackPainter(PB.colors(context).accentBright, isLightMode),
        ),
      ),
    );
  }
}

class _RackPainter extends CustomPainter {
  const _RackPainter(this.accent, this.light);
  final Color accent;
  final bool light;

  @override
  bool shouldRepaint(_RackPainter oldDelegate) =>
      accent != oldDelegate.accent || light != oldDelegate.light;

  // (0,0) 在顶板中心，x、y 沿两侧边，z 是向下的厚度。
  Offset _p(double x, double y, [double z = 0]) =>
      Offset(x - y, (x + y) * .45 + z);

  @override
  void paint(Canvas canvas, Size size) {
    final scale = math.min(size.width / 360, size.height / 226);
    canvas.translate(size.width * .57, size.height * .5 - 33 * scale);
    canvas.scale(scale);
    final pen = Paint()..strokeCap = StrokeCap.round;
    final glow = accent.withValues(alpha: light ? .14 : .19);
    final steel = light ? const Color(0xFF838799) : const Color(0xFF9899B9);
    final ground = _p(0, 0, 76);
    canvas.drawCircle(
      ground,
      178,
      Paint()
        ..shader = RadialGradient(colors: [glow, glow.withAlpha(0)])
            .createShader(Rect.fromCircle(center: ground, radius: 178)),
    );
    final field = Rect.fromCenter(center: ground, width: 420, height: 320);
    pen.shader = RadialGradient(
      colors: [steel.withValues(alpha: .42), steel.withAlpha(0)],
    ).createShader(field);
    pen.strokeWidth = .75;
    for (double i = -180; i <= 180; i += 18) {
      canvas.drawLine(_p(i, -180, 76), _p(i, 180, 76), pen);
      canvas.drawLine(_p(-180, i, 76), _p(180, i, 76), pen);
    }
    pen.shader = null;
    pen.strokeWidth = 1.15;
    for (final (x, y, turn) in [
      (90.0, 18.0, 54.0),
      (-108.0, 18.0, 54.0),
      (18.0, 90.0, -36.0),
      (54.0, -72.0, 90.0),
    ]) {
      final points = [_p(0, y, 76), _p(x, y, 76), _p(x, turn, 76)];
      pen.color = accent.withValues(alpha: .48);
      canvas.drawLine(points.first, points[1], pen);
      canvas.drawLine(points[1], points.last, pen);
      canvas.drawCircle(points.last, 6, pen..color = glow);
      canvas.drawCircle(points.last, 2.3, pen..color = accent);
    }
    final outline = light ? const Color(0xFFA0A3BA) : const Color(0xFF595974);
    final topLeft = light ? Colors.white : const Color(0xFF505068);
    final topRight = light ? const Color(0xFFE0E2F5) : const Color(0xFF28283A);
    final front = light ? const Color(0xFFDBDCEE) : const Color(0xFF252534);
    final side = light ? const Color(0xFFB6BAD2) : const Color(0xFF10101B);

    // 圆角机箱的外轮廓。上下边各留一条窄窄的反光带。
    Path plate(double h) => Path()
      ..moveTo(-72, h - 3)
      ..lineTo(-7, h - 32.25)
      ..quadraticBezierTo(0, h - 35.4, 7, h - 32.25)
      ..lineTo(72, h - 3)
      ..quadraticBezierTo(79, h, 72, h + 3)
      ..lineTo(7, h + 32.25)
      ..quadraticBezierTo(0, h + 35.4, -7, h + 32.25)
      ..lineTo(-72, h + 3)
      ..quadraticBezierTo(-79, h, -72, h - 3)
      ..close();

    final paint = Paint();
    final line = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1
      ..color = outline;
    for (final z in [56.0, 28.0, 0.0]) {
      final base = plate(z + 20);
      canvas.drawShadow(
        base,
        Colors.black.withValues(alpha: light ? .28 : .85),
        7,
        false,
      );
      canvas.drawPath(base, paint..color = accent);
      final face = Path()
        ..moveTo(-75.5, z)
        ..lineTo(75.5, z)
        ..lineTo(75.5, z + 17)
        ..quadraticBezierTo(75.5, z + 19, 72, z + 21)
        ..lineTo(7, z + 50.25)
        ..quadraticBezierTo(0, z + 53.4, -7, z + 50.25)
        ..lineTo(-72, z + 21)
        ..quadraticBezierTo(-75.5, z + 19, -75.5, z + 17)
        ..close();
      paint.shader = LinearGradient(
        colors: [
          front,
          Color.lerp(front, steel, .18)!,
          side,
          Color.lerp(side, accent, .16)!,
        ],
        stops: const [0, .475, .53, 1],
      ).createShader(face.getBounds());
      canvas.drawPath(face, paint);
      canvas.drawPath(face, line);
      final lid = plate(z);
      paint.shader = LinearGradient(
        begin: Alignment.topLeft,
        end: Alignment.bottomRight,
        colors: [topLeft, topRight],
      ).createShader(lid.getBounds());
      canvas.drawPath(lid, paint);
      canvas.drawPath(
        lid,
        line..color = Color.lerp(outline, Colors.white, .32)!,
      );
      line.color = outline;
      paint.shader = null;
      for (int i = 0; i < 9; i++) {
        final x = 22 + i * 4.0;
        final y = z + 34 - x * .45;
        canvas.drawLine(
          Offset(x, y + 5),
          Offset(x, y + 12),
          pen
            ..color = steel.withValues(alpha: .65)
            ..strokeWidth = 1.6,
        );
      }
      canvas.drawLine(
        Offset(-63, z + 15),
        Offset(-35, z + 27.6),
        pen
          ..color = side
          ..strokeWidth = 3,
      );
      for (final x in [-22.0, -14.0]) {
        final center = Offset(x, z + 43 + x * .45);
        canvas.drawCircle(center, 5, paint..color = glow);
        canvas.drawCircle(
          center,
          1.9,
          paint..color = x == -14 ? accent : steel,
        );
      }
    }
    canvas.scale(1, .47);
    final rim = Paint()
      ..style = PaintingStyle.stroke
      ..color = accent
      ..strokeWidth = 3.8;
    canvas.drawCircle(Offset.zero, 19, rim);
    canvas.drawLine(
      const Offset(-21, 21),
      const Offset(21, -21),
      pen
        ..color = accent
        ..strokeWidth = 3.8,
    );
  }
}
