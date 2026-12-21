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

/// 只作为桌面左侧主助手会话的角标，普通头像与标题不添加额外装饰。
class MainBotMark extends StatelessWidget {
  const MainBotMark.badge({super.key, this.size = 15});
  final double size;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: Semantics(
        image: true,
        label: 'Orbis · ${L10n.s(context).t('bots.manager')}',
        child: CustomPaint(
          key: const ValueKey('main-bot-badge'),
          size: Size.square(size),
          painter: const _OrbitPainter(),
        ),
      ),
    );
  }
}

class _OrbitPainter extends CustomPainter {
  const _OrbitPainter();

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
    // 深空底让两种主题下的小号标识都保留对比度。
    canvas.drawCircle(Offset.zero, .5, brush);
    canvas.rotate(-.46);
    final disc = Rect.fromCenter(center: Offset.zero, width: .89, height: .205);
    // 先画远端，再让不透明的星体遮住它。中心挖空处也必须是深空底色。
    canvas.drawOval(disc, brush..color = _lime);
    canvas.drawCircle(Offset.zero, .331, brush..color = _space);
    canvas.drawCircle(Offset.zero, .311, brush..color = _pink);
    canvas.drawCircle(Offset.zero, .193, brush..color = _space);
    // 近端是一道实心斜带，直边过圆心，外缘与两端自然相接。
    canvas.drawArc(disc, 0, math.pi, true, brush..color = _lime);
    canvas.restore();
  }

  @override
  bool shouldRepaint(_OrbitPainter oldDelegate) => false;
}
