import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../l10n/l10n.dart';

final _nonBit = RegExp(r'[^01]');

/// 桌面配对二维码。校验服务端矩阵，按屏幕的物理像素绘制，不做图像插值。
class PairingQr extends StatelessWidget {
  const PairingQr._(this._modules, this._bits, this._pitch);

  final int _modules;
  final String _bits;
  final double _pitch;

  // 四周要有四格纯白静区；圆角只画在静区以外。
  static const _quiet = 4;
  static const _padding = 6.0;
  double get _side => (_modules + _quiet * 2) * _pitch;
  double get width => _side + _padding * 2;

  /// 格式异常或可用空间不足时仅显示原有的手动配对信息。
  static PairingQr? from(
    Object? data, {
    required double maxWidth,
    required double pixelRatio,
  }) {
    if (data is! Map) return null;
    final size = data['size'];
    final bits = data['bits'];
    // QR 版本 1 到 40，每增加一个版本，边长增加 4 格。
    if (size is! int ||
        size < 21 ||
        size > 177 ||
        (size - 21) % 4 != 0 ||
        bits is! String ||
        bits.length != size * size ||
        _nonBit.hasMatch(bits)) {
      return null;
    }

    final cells = size + 2 * _quiet;
    final limit = ((maxWidth - 2 * _padding) * pixelRatio / cells).floor();
    if (limit < 3) return null;
    final preferred = (220 * pixelRatio / cells).round();
    final pitch = math.min(limit, math.max(3, preferred));
    return PairingQr._(size, bits, pitch / pixelRatio);
  }

  @override
  Widget build(BuildContext context) {
    return Semantics(
      label: L10n.s(context).t('settings.connect.qr'),
      image: true,
      child: Container(
        padding: const EdgeInsets.all(_padding),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(12),
        ),
        child: RepaintBoundary(
          key: const ValueKey('pairing-qr'),
          child: CustomPaint(
            size: Size.square(_side),
            painter: _QrPainter(_modules, _bits, _pitch),
          ),
        ),
      ),
    );
  }
}

class _QrPainter extends CustomPainter {
  const _QrPainter(this.modules, this.bits, this.pitch);

  final int modules;
  final String bits;
  final double pitch;

  @override
  void paint(Canvas canvas, Size size) {
    final brush = Paint()
      ..isAntiAlias = false
      ..color = Colors.white;
    canvas.drawRect(Offset.zero & size, brush);
    brush.color = Colors.black;
    const quiet = PairingQr._quiet;
    for (var row = 0; row < modules; row++) {
      for (var col = 0; col < modules; col++) {
        if (bits.codeUnitAt(row * modules + col) != 0x31) continue;
        canvas.drawRect(
          Rect.fromLTWH(
            (col + quiet) * pitch,
            (row + quiet) * pitch,
            pitch,
            pitch,
          ),
          brush,
        );
      }
    }
  }

  @override
  bool shouldRepaint(_QrPainter oldDelegate) =>
      oldDelegate.pitch != pitch ||
      oldDelegate.modules != modules ||
      oldDelegate.bits != bits;
}
