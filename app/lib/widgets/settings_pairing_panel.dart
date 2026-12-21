import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'toast.dart';

final _codePattern = RegExp(r'^[0-9]{6}$');
final _invalidChars = RegExp(r'[\s\\\x00-\x1f]');

// 手机不能使用桌面的回环地址。配对接口只返回 HTTP(S) 服务地址，
// 过滤凭据、查询参数和片段，避免复制到手机或显示在界面上。
String? _address(Object? value) {
  if (value is! String) return null;
  final text = value.trim();
  if (_invalidChars.hasMatch(text)) return null;
  final uri = Uri.tryParse(text);
  if (uri == null ||
      !(uri.isScheme('http') || uri.isScheme('https')) ||
      uri.host.isEmpty ||
      uri.host == 'localhost' ||
      uri.host == '::1' ||
      uri.host.startsWith('127.') ||
      uri.host.contains('%') ||
      uri.port <= 0 ||
      uri.port > 65535 ||
      uri.userInfo.isNotEmpty ||
      uri.hasQuery ||
      uri.hasFragment) {
    return null;
  }
  return uri.path == '/' ? uri.origin : uri.toString();
}

/// 设置连接页的宿主配对面板，展示局域网地址和有效期内的六位码。
class SettingsPairingPanel extends StatelessWidget {
  const SettingsPairingPanel({
    super.key,
    required this.pairing,
    required this.base,
  });

  final Map<String, dynamic> pairing;
  final String base;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final colors = PB.colors(context);
    final networks = <String, String>{};
    final rows = pairing['addresses'];
    if (rows is List) {
      for (final row in rows.whereType<Map>()) {
        final url = _address(row['url']);
        if (url == null) continue;
        final name = row['name'];
        networks.putIfAbsent(url, () => name is String ? name.trim() : '');
      }
    }
    // 服务端已经按网卡优先顺序排列，首选地址可能也会出现在列表中。
    final primary =
        _address(pairing['url']) ?? networks.keys.firstOrNull ?? _address(base);
    final name = networks.remove(primary) ?? '';
    final code = pairing['code'];
    final expires = pairing['expiresAt'];
    final valid =
        code is String &&
        _codePattern.hasMatch(code) &&
        expires is int &&
        expires > 0;
    final codeBlock = valid
        ? _CodeBlock(key: ValueKey(expires), code: code, expires: expires)
        : _Hint(s.t('settings.connect.noCode'));

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SettingsPanel(
          padding: EdgeInsets.zero,
          child: Ink(
            padding: const EdgeInsets.all(18),
            decoration: BoxDecoration(
              gradient: LinearGradient(
                begin: Alignment.topRight,
                end: Alignment.bottomLeft,
                colors: [
                  colors.accent.withValues(alpha: .105),
                  Colors.transparent,
                ],
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SettingsHeading(
                  icon: LucideIcons.smartphone,
                  color: colors.accentBright,
                  title: s.t('settings.connect.pair'),
                ),
                const SizedBox(height: 24),
                if (primary == null)
                  codeBlock
                else
                  LayoutBuilder(
                    builder: (context, constraints) {
                      final address = _AddressRow(
                        label: [
                          s.t('pair.serverUrl'),
                          if (name.isNotEmpty) name,
                        ].join('  ·  '),
                        url: primary,
                        primary: true,
                      );
                      if (constraints.maxWidth < 600) {
                        return Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            address,
                            Divider(height: 32, color: PB.borderTertiary),
                            codeBlock,
                          ],
                        );
                      }
                      return Row(
                        children: [
                          Expanded(flex: 6, child: address),
                          Container(
                            margin: const EdgeInsets.symmetric(horizontal: 28),
                            color: PB.borderSecondary,
                            height: 66,
                            width: 1,
                          ),
                          Expanded(flex: 5, child: codeBlock),
                        ],
                      );
                    },
                  ),
              ],
            ),
          ),
        ),
        if (networks.isNotEmpty) ...[
          const SizedBox(height: 16),
          SettingsPanel(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SettingsHeading(
                  icon: LucideIcons.network,
                  title: s.t('settings.connect.otherAddresses'),
                ),
                const SizedBox(height: 16),
                for (final entry in networks.entries) ...[
                  if (entry.key != networks.keys.first)
                    Divider(height: 24, color: PB.borderTertiary),
                  _AddressRow(label: entry.value, url: entry.key),
                ],
              ],
            ),
          ),
        ],
      ],
    );
  }
}

class _AddressRow extends StatelessWidget {
  const _AddressRow({
    required this.label,
    required this.url,
    this.primary = false,
  });

  final String label;
  final String url;
  final bool primary;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (label.isNotEmpty) ...[
          _Hint(label),
          if (primary) const SizedBox(height: 7),
        ],
        Row(
          children: [
            Expanded(
              child: SelectableText(
                url,
                style: PB.mono(
                  TextStyle(
                    fontSize: primary ? PB.fsXl : PB.fsBase,
                    color: PB.textPrimary,
                    height: 1.45,
                  ),
                ),
              ),
            ),
            const SizedBox(width: 8),
            _CopyButton(value: url),
          ],
        ),
      ],
    );
  }
}

/// 只有配对码部分需要计时。有效期变化后由 key 更换计时器。
class _CodeBlock extends StatefulWidget {
  const _CodeBlock({super.key, required this.code, required this.expires});

  final String code;
  final int expires;

  @override
  State<_CodeBlock> createState() => _CodeBlockState();
}

class _CodeBlockState extends State<_CodeBlock> {
  Timer? _timer;
  late int _remaining;

  int get _timeLeft => widget.expires - DateTime.now().millisecondsSinceEpoch;

  @override
  void initState() {
    super.initState();
    _countDown(_timeLeft);
  }

  void _countDown(int milliseconds) {
    _remaining = (milliseconds / 1000).ceil();
    if (milliseconds <= 0) return;
    // 对齐整秒边界。系统休眠后按真实期限纠正，回拨时钟也不延长有效期。
    final delay = (milliseconds - 1) % 1000 + 1;
    _timer = Timer(Duration(milliseconds: delay), () {
      setState(() => _countDown(math.min(milliseconds - delay, _timeLeft)));
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    if (_remaining <= 0 || _timeLeft <= 0) {
      return _Hint(s.t('settings.connect.expired'));
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: 12,
          runSpacing: 4,
          children: [
            _Hint(s.t('pair.codeLabel')),
            _Hint(s.tf('settings.connect.codeRefreshIn', {'n': _remaining})),
          ],
        ),
        const SizedBox(height: 7),
        Row(
          children: [
            Expanded(
              child: FittedBox(
                fit: BoxFit.scaleDown,
                alignment: Alignment.centerLeft,
                child: Text(
                  widget.code,
                  style: TextStyle(
                    color: PB.colors(context).accentBright,
                    fontSize: 36,
                    letterSpacing: 7,
                    height: 1.15,
                    fontWeight: FontWeight.w600,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ),
            ),
            const SizedBox(width: 8),
            _CopyButton(value: widget.code, expires: widget.expires),
          ],
        ),
      ],
    );
  }
}

class _CopyButton extends StatelessWidget {
  const _CopyButton({required this.value, this.expires});

  final String value;
  final int? expires;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final deadline = expires;
    return IconButton(
      tooltip: s.t(
        deadline == null
            ? 'settings.connect.copyUrl'
            : 'settings.connect.copyCode',
      ),
      icon: const Icon(LucideIcons.copy, size: 16),
      style: IconButton.styleFrom(
        backgroundColor: PB.bgInput,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
        side: BorderSide(color: PB.borderTertiary),
      ),
      onPressed: () async {
        if (deadline != null &&
            deadline <= DateTime.now().millisecondsSinceEpoch) {
          return;
        }
        try {
          await Clipboard.setData(ClipboardData(text: value));
          if (context.mounted) {
            toast(
              context,
              s.t(
                deadline == null
                    ? 'settings.connect.urlCopied'
                    : 'settings.connect.codeCopied',
              ),
            );
          }
        } on PlatformException {
          if (context.mounted) {
            toast(context, s.t('common.error'), kind: ToastKind.error);
          }
        }
      },
    );
  }
}

class _Hint extends StatelessWidget {
  const _Hint(this.text);

  final String text;

  @override
  Widget build(BuildContext context) => Text(
    text,
    style: TextStyle(color: PB.textTertiary, fontSize: PB.fsSm, height: 1.5),
  );
}
