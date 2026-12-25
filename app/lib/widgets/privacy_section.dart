import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'privacy_demo.dart';
import 'private_login.dart';
import 'settings_panel.dart';
import 'settings_style.dart';

/// 只修改服务端明确支持的请求脱敏设置，演示使用独立的本地状态。
class PrivacySection extends StatelessWidget {
  const PrivacySection({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    return _PrivacyControls(key: ObjectKey(state.api ?? state));
  }
}

class _PrivacyControls extends StatefulWidget {
  const _PrivacyControls({super.key});

  @override
  State<_PrivacyControls> createState() => _PrivacySectionState();
}

class _PrivacySectionState extends State<_PrivacyControls> {
  bool _loading = true;
  bool _saving = false;
  bool _failed = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) return;
      await AppScope.read(context).loadDesktopSettings();
      if (mounted) setState(() => _loading = false);
    });
  }

  Future<void> _save(String field, bool value) async {
    if (_saving || _loading) return;
    final state = AppScope.read(context);
    if (ObjectKey(state.api ?? state) != widget.key) return;
    setState(() {
      _saving = true;
      _failed = false;
    });
    final error = await state.setDesktopSettings({field: value});
    if (!mounted) return;
    setState(() {
      _saving = false;
      _failed = error != null || state.desktopSettings[field] != value;
    });
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context), settings = state.desktopSettings;
    final supported = settings['privacyMasking'] is bool;
    final masking = settings['privacyMasking'] == true;
    final login = settings['privateLoginAvailable'] == true;
    // 登录态在全机共用的浏览器里，新空间不做网站登录
    final signIn = !state.inNewSpace;
    final enabled = supported && !_loading && !_saving;
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SettingsHeading(
            icon: LucideIcons.shieldCheck,
            title: s.t('privacy.title'),
            subtitle: s.t(login ? 'privacy.subtitle' : 'privacy.legacySubtitle'),
          ),
          const SizedBox(height: 14),
          const Divider(),
          SettingsToggleRow(
            key: const ValueKey('privacy.masking'),
            title: s.t('privacy.masking'),
            subtitle: s.t('privacy.maskingHint'),
            value: masking,
            onChanged: enabled ? (v) => _save('privacyMasking', v) : null,
          ),
          const Divider(),
          SettingsToggleRow(
            key: const ValueKey('privacy.personal'),
            title: s.t('privacy.personal'),
            subtitle: s.t('privacy.personalHint'),
            value: supported && settings['privacyPersonal'] != false,
            onChanged: enabled && masking
                ? (v) => _save('privacyPersonal', v)
                : null,
          ),
          const Divider(),
          if (signIn) ...[PrivateLoginEntry(enabled: enabled), const Divider()],
          if (_saving || _loading) const LinearProgressIndicator(minHeight: 2),
          if (!_loading && (!supported || _failed))
            Padding(
              padding: const EdgeInsets.only(top: 12),
              child: Semantics(
                liveRegion: true,
                child: Text(
                  s.t(supported ? 'privacy.failed' : 'privacy.unsupported'),
                  key: ValueKey(
                    supported ? 'privacy.failed' : 'privacy.unsupported',
                  ),
                  style: SettingsStyle.text(
                    13,
                    color: supported ? PB.danger : PB.warn,
                  ),
                ),
              ),
            ),
          const SizedBox(height: 28),
          PrivacyDemo(loginAvailable: login && signIn),
          const SizedBox(height: 14),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: Icon(
                  LucideIcons.info,
                  size: 15,
                  color: SettingsStyle.secondary,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  s.t(signIn ? 'privacy.notice' : 'privacy.space.notice'),
                  style: SettingsStyle.text(
                    12.5,
                    color: SettingsStyle.secondary,
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
