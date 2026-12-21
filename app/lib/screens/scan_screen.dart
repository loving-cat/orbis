import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:permission_handler/permission_handler.dart';

import '../l10n/l10n.dart';
import '../theme.dart';
import 'scan_camera.dart';

/// 扫出来的配对信息。裸码只能填表，不能和先前选择的主机自动组合。
class PairPayload {
  const PairPayload({
    this.url,
    this.code,
    this.fingerprint = '',
    this.direct = false,
  });

  final String? url;
  final String? code;
  final String fingerprint;
  final bool direct;
  bool get isEmpty => code == null;
}

final _digits = RegExp(r'^[0-9]{6}$');
final _sha256 = RegExp(r'^[0-9a-fA-F]{64}$');
final _invalid = RegExp(r'[\s\\\x00-\x1f]');

/// 接受 Orbis v1、旧配对链接及独立六位码。丢弃其它二维码和过期数据。
PairPayload parsePairPayload(String raw) {
  const empty = PairPayload();
  if (raw.length > 2048) return empty;
  final text = raw.trim();
  if (_digits.hasMatch(text)) return PairPayload(code: text);
  try {
    final json = text.startsWith('{') ? jsonDecode(text) : null;
    if (json != null && json is! Map) return empty;
    final data = json as Map?;
    final target = data == null ? text : data['url'];
    if (target is! String || _invalid.hasMatch(target)) return empty;
    final uri = Uri.tryParse(target);
    if (uri == null ||
        !uri.hasAuthority ||
        !(uri.isScheme('http') || uri.isScheme('https')) ||
        uri.host.isEmpty ||
        uri.host == 'localhost' ||
        uri.host.startsWith('127.') ||
        uri.host == '0.0.0.0' ||
        uri.host == '::1' ||
        uri.host.contains('%') ||
        uri.port <= 0 ||
        uri.port > 65535 ||
        uri.userInfo.isNotEmpty) {
      return empty;
    }
    if (data == null) {
      if (!const ['', '/', '/pair'].contains(uri.path)) return empty;
      final link = uri.fragment.startsWith('pair?')
          ? Uri.parse(uri.fragment)
          : uri;
      final codes = link.queryParametersAll['code'];
      if (codes == null || codes.length != 1 || !_digits.hasMatch(codes.single))
        return empty;
      return PairPayload(url: uri.origin, code: codes.single);
    }
    if (uri.hasQuery ||
        uri.hasFragment ||
        (uri.path.isNotEmpty && uri.path != '/'))
      return empty;
    if (data.containsKey('v') && data['v'] != 1) return empty;
    final expires = data['expiresAt'];
    if (data.containsKey('expiresAt') &&
        (expires is! int || expires <= DateTime.now().millisecondsSinceEpoch))
      return empty;
    final pin = data['fingerprint'];
    if (data.containsKey('fingerprint') &&
        (pin is! String || !_sha256.hasMatch(pin) || !uri.isScheme('https')))
      return empty;
    final code = data['code'];
    if (code is! String || !_digits.hasMatch(code)) return empty;
    return PairPayload(
      url: uri.origin,
      code: code,
      fingerprint: (pin as String?)?.toLowerCase() ?? '',
      direct: data['v'] == 1,
    );
  } on FormatException {
    return empty;
  }
}

class ScanScreen extends StatefulWidget {
  const ScanScreen({super.key});

  @override
  State<ScanScreen> createState() => _ScanScreenState();
}

class _ScanScreenState extends State<ScanScreen> {
  final _camera = ScanCamera();
  bool _handled = false;
  bool _invalidCode = false;

  @override
  void initState() {
    super.initState();
    _camera.attach();
  }

  @override
  void dispose() {
    _camera.dispose();
    super.dispose();
  }

  void _finish([PairPayload? payload]) {
    if (_handled || !mounted || ModalRoute.of(context)?.isCurrent != true)
      return;
    _handled = true;
    Navigator.of(context).pop(payload);
  }

  void _onDetect(BarcodeCapture capture) {
    if (_handled || !_camera.running || !mounted) return;
    for (final barcode in capture.barcodes) {
      final raw = barcode.rawValue;
      if (raw == null) continue;
      final result = parsePairPayload(raw);
      if (!result.isEmpty) return _finish(result);
    }
    if (!_invalidCode) setState(() => _invalidCode = true);
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return Scaffold(
      backgroundColor: Colors.black,
      body: ListenableBuilder(
        listenable: Listenable.merge([_camera, _camera.controller]),
        builder: (context, _) {
          final ready = _camera.running;
          final torch = _camera.controller.value.torchState;
          // ★ Stack 默认会随唯一未定位的顶栏收缩到 56 像素，相机即便启动
          // 成功也看不见。预览铺满屏幕，只对按钮和文字做安全区避让。
          return Stack(
            fit: StackFit.expand,
            children: [
              MobileScanner(
                controller: _camera.controller,
                onDetect: _onDetect,
                placeholderBuilder: (_, _) => const SizedBox.expand(),
                errorBuilder: (_, _, _) => const SizedBox.expand(),
              ),
              if (ready)
                CustomPaint(
                  painter: _ScanOverlayPainter(PB.colors(context).accentBright),
                )
              else
                ColoredBox(color: Colors.black, child: _status(s)),
              SafeArea(
                child: Column(
                  children: [
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 4,
                      ),
                      child: Row(
                        children: [
                          IconButton(
                            tooltip: MaterialLocalizations.of(context)
                                .closeButtonTooltip,
                            onPressed: () => _finish(),
                            icon: const Icon(
                              LucideIcons.x,
                              color: Colors.white,
                              size: 22,
                            ),
                          ),
                          const Spacer(),
                          if (ready && torch != TorchState.unavailable)
                            IconButton(
                              tooltip: s.t('scan.flash'),
                              onPressed: _camera.toggleTorch,
                              icon: Icon(
                                torch == TorchState.on
                                    ? LucideIcons.flashlight
                                    : LucideIcons.flashlightOff,
                                color: torch == TorchState.on
                                    ? PB.colors(context).accentBright
                                    : Colors.white,
                                size: 22,
                              ),
                            ),
                        ],
                      ),
                    ),
                    const Spacer(),
                    if (ready)
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 18),
                        child: Text(
                          s.t(
                            _invalidCode
                                ? 'scan.invalidCode'
                                : 'scan.alignHint',
                          ),
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: PB.fsLg,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                    // ★ 权限被拒、相机占用或原生通道迟迟不返回时，手动入口始终可用。
                    Padding(
                      padding: const EdgeInsets.fromLTRB(12, 6, 12, 12),
                      child: TextButton(
                        onPressed: () => _finish(const PairPayload()),
                        child: Text(
                          s.t('scan.manualInstead'),
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: PB.fsSm,
                            fontFamilyFallback: PB.fontFallback,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          );
        },
      ),
    );
  }

  Widget _status(AppStrings s) {
    final permission = _camera.permission;
    final denied =
        permission != null && !permission.isGranted && !permission.isLimited;
    final settings =
        _camera.error == ScanFailure.permissionDenied ||
        permission?.isPermanentlyDenied == true ||
        permission?.isRestricted == true;
    final failed = denied || _camera.error != null;
    final message = switch (_camera.error) {
      ScanFailure.permissionDenied => s.t('scan.errorPermission'),
      ScanFailure.permissionCheck => s.t('scan.errorPermissionCheck'),
      ScanFailure.scanner => s.t('scan.errorScanner'),
      ScanFailure.camera => s.t('scan.errorCamera'),
      ScanFailure.preview => s.t('scan.errorPreview'),
      null when denied => s.t(
        settings ? 'scan.permPermanentlyDenied' : 'scan.permNeeded',
      ),
      _ => s.t(_camera.slow ? 'scan.cameraSlow' : 'scan.cameraStarting'),
    };
    return SafeArea(
      minimum: const EdgeInsets.only(top: 64, bottom: 72),
      child: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.symmetric(horizontal: 28),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (failed)
                const Icon(
                  LucideIcons.cameraOff,
                  size: 36,
                  color: Colors.white70,
                )
              else
                CircularProgressIndicator(
                  strokeWidth: 2,
                  color: PB.colors(context).accentBright,
                ),
              const SizedBox(height: 18),
              Text(
                message,
                textAlign: TextAlign.center,
                style: const TextStyle(
                  color: Colors.white,
                  fontSize: PB.fsLg,
                  height: 1.6,
                ),
              ),
              if (failed) ...[
                const SizedBox(height: 18),
                FilledButton(
                  onPressed: settings ? _camera.openSettings : _camera.retry,
                  child: Text(
                    s.t(
                      settings
                          ? 'scan.openSettings'
                          : denied
                          ? 'scan.allowCamera'
                          : 'common.retry',
                    ),
                    style: const TextStyle(fontFamilyFallback: PB.fontFallback),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _ScanOverlayPainter extends CustomPainter {
  const _ScanOverlayPainter(this.color);
  final Color color;
  @override
  void paint(Canvas canvas, Size size) {
    final side = size.shortestSide * 0.66;
    final rect = Rect.fromCenter(
      center: size.center(Offset.zero),
      width: side,
      height: side,
    );
    final rrect = RRect.fromRectAndRadius(rect, const Radius.circular(20));

    // 挖洞
    final overlay = Path.combine(
      PathOperation.difference,
      Path()..addRect(Offset.zero & size),
      Path()..addRRect(rrect),
    );
    canvas.drawPath(
      overlay,
      Paint()..color = Colors.black.withValues(alpha: 0.62),
    );

    // 四个角
    const len = 26.0;
    final paint = Paint()
      ..color = color
      ..strokeWidth = 3.2
      ..strokeCap = StrokeCap.round
      ..style = PaintingStyle.stroke;
    for (final (corner, dx, dy) in [
      (rect.topLeft, 1.0, 1.0),
      (rect.topRight, -1.0, 1.0),
      (rect.bottomLeft, 1.0, -1.0),
      (rect.bottomRight, -1.0, -1.0),
    ]) {
      canvas.drawLine(corner, corner + Offset(len * dx, 0), paint);
      canvas.drawLine(corner, corner + Offset(0, len * dy), paint);
    }
  }

  @override
  bool shouldRepaint(covariant _ScanOverlayPainter oldDelegate) =>
      oldDelegate.color != color;
}
