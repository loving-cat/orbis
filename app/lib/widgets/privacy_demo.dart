import 'dart:async';

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../motion.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'settings_style.dart';

const _stages = [
  ('privacy.input', LucideIcons.userRound),
  ('privacy.local', LucideIcons.shieldCheck),
  ('privacy.request', LucideIcons.bot),
  ('privacy.reply', LucideIcons.messageSquare),
  ('privacy.display', LucideIcons.monitorSmartphone),
];

const _loginStages = [
  ('privateLogin.input', LucideIcons.userRound),
  ('privateLogin.local', LucideIcons.lockKeyhole),
  ('privateLogin.request', LucideIcons.bot),
  ('privateLogin.confirm', LucideIcons.shieldCheck),
  ('privateLogin.send', LucideIcons.globe),
];

/// 离线演示只有固定样例，不接收聊天、凭据或请求接口。
class PrivacyDemo extends StatefulWidget {
  const PrivacyDemo({super.key, this.loginAvailable = false});
  final bool loginAvailable;

  @override
  State<PrivacyDemo> createState() => _PrivacyDemoState();
}

class _PrivacyDemoState extends State<PrivacyDemo> {
  int _step = 0;
  bool _masked = true;
  bool _website = false;
  Timer? _timer;

  bool get _last => _step == _stages.length - 1;
  bool get _playing => _timer != null;

  void _pause() {
    _timer?.cancel();
    _timer = null;
  }

  void _seek(int step) => setState(() {
    _pause();
    _step = step;
  });

  void _togglePlay() {
    if (_playing) return _seek(_step);
    setState(() {
      if (_last) _step = 0;
      _timer = Timer.periodic(const Duration(milliseconds: 2800), (_) {
        setState(() {
          _step++;
          if (_last) _pause();
        });
      });
    });
  }

  @override
  void dispose() {
    _pause();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final login = _website && widget.loginAvailable;
    final stages = login ? _loginStages : _stages;
    void choose(bool site) => setState(() {
      _pause();
      _website = site;
      _step = 0;
    });
    final action = _last
        ? 'replay'
        : _playing
        ? 'pause'
        : 'play';
    final duration = MediaQuery.disableAnimationsOf(context)
        ? Duration.zero
        : Motion.slow;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SettingsHeading(
          secondary: true,
          icon: LucideIcons.play,
          title: s.t('privacy.demo'),
          subtitle: s.t('privacy.demoHint'),
          actions: [
            if (!login)
              Wrap(
                spacing: 2,
                runSpacing: 4,
                children: [
                  for (final flag in [true, false])
                    SettingsFilterChip(
                      key: ValueKey('privacy.demo.${flag ? 'on' : 'off'}'),
                      selected: _masked == flag,
                      label: s.t(flag ? 'privacy.demo.on' : 'privacy.demo.off'),
                      onTap: () => setState(() {
                        _masked = flag;
                        _pause();
                      }),
                    ),
                ],
              ),
            SettingsAction(
              key: ValueKey('privacy.$action'),
              label: s.t('privacy.$action'),
              icon: _last
                  ? LucideIcons.rotateCcw
                  : _playing
                  ? LucideIcons.pause
                  : LucideIcons.play,
              onPressed: _togglePlay,
            ),
          ],
        ),
        if (widget.loginAvailable) ...[
          const SizedBox(height: 10),
          Wrap(
            spacing: 4,
            runSpacing: 4,
            children: [
              SettingsFilterChip(
                key: const ValueKey('privacy.demo.chat'),
                selected: !login,
                label: s.t('privacy.chatDemo'),
                onTap: () => choose(false),
              ),
              SettingsFilterChip(
                key: const ValueKey('privateLogin.demo'),
                selected: login,
                label: s.t('privateLogin.title'),
                onTap: () => choose(true),
              ),
            ],
          ),
        ],
        const SizedBox(height: 14),
        Material(
          color: SettingsStyle.rail,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
            side: BorderSide(color: PB.borderTertiary),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(10, 18, 10, 14),
                child: _Steps(
                  step: _step,
                  onSelect: _seek,
                  duration: duration,
                  stages: stages,
                ),
              ),
              const Divider(),
              AnimatedSize(
                duration: duration,
                curve: Motion.inC,
                alignment: Alignment.topLeft,
                child: _Example(step: _step, masked: _masked, login: login),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _Steps extends StatelessWidget {
  const _Steps({
    required this.step,
    required this.onSelect,
    required this.duration,
    required this.stages,
  });
  final int step;
  final ValueChanged<int> onSelect;
  final Duration duration;
  final List<(String, IconData)> stages;

  Widget _node(BuildContext context, int index, bool showLabels) {
    final colors = PB.colors(context);
    final current = step == index;
    final (key, icon) = stages[index];
    final label = L10n.s(context).t(key);
    void select() => onSelect(index);
    final circle = AnimatedContainer(
      duration: duration,
      curve: Motion.inC,
      width: 36,
      height: 36,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: current ? colors.accent : SettingsStyle.background,
        border: Border.all(
          color: index <= step ? colors.accent : PB.borderSecondary,
        ),
        boxShadow: current
            ? [BoxShadow(color: colors.accentSoft, spreadRadius: 4)]
            : const [],
      ),
      child: Icon(
        icon,
        size: 17,
        color: current
            ? colors.onAccent
            : index < step
            ? colors.accentBright
            : SettingsStyle.secondary,
      ),
    );
    return Semantics(
      button: true,
      selected: current,
      label: label,
      onTap: select,
      excludeSemantics: true,
      child: Tooltip(
        message: label,
        child: InkWell(
          key: ValueKey('privacy.step.$index'),
          borderRadius: SettingsStyle.radius,
          onTap: select,
          child: Column(
            children: [
              SizedBox(height: 46, child: Center(child: circle)),
              if (showLabels) ...[
                const SizedBox(height: 5),
                Text(
                  label,
                  style: SettingsStyle.text(
                    12.5,
                    weight: current ? FontWeight.w600 : FontWeight.w400,
                    color: current ? PB.textPrimary : SettingsStyle.secondary,
                  ),
                  textAlign: TextAlign.center,
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return LayoutBuilder(
      builder: (context, box) {
        final unit = box.maxWidth / stages.length;
        final showLabels =
            unit >=
            MediaQuery.textScalerOf(context)
                .scale(s.language == AppLanguage.zh ? 56 : 92);
        return Stack(
          children: [
            Positioned(
              top: 22,
              left: unit / 2,
              right: unit / 2,
              child: TweenAnimationBuilder<double>(
                duration: duration,
                curve: Motion.move,
                tween: Tween(end: step / (stages.length - 1)),
                builder: (context, position, _) => LinearProgressIndicator(
                  value: position,
                  minHeight: 2,
                  backgroundColor: PB.borderSecondary,
                  color: PB.colors(context).accentBright,
                ),
              ),
            ),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                for (int i = 0; i < stages.length; i++)
                  Expanded(child: _node(context, i, showLabels)),
              ],
            ),
          ],
        );
      },
    );
  }
}

class _Example extends StatelessWidget {
  const _Example({
    required this.step,
    required this.masked,
    required this.login,
  });
  final bool login;
  final int step;
  final bool masked;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final stage = (login ? _loginStages : _stages)[step].$1;
    final hint = s.t('$stage${login || masked || step == 0 ? 'Hint' : 'Raw'}');
    final hideEmail = masked && step > 0 && step < 4;
    final hidePass = masked && step > 0;
    Widget field(String label, String value, bool hidden) {
      return Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 10,
        runSpacing: 4,
        children: [
          Text(
            label,
            style: SettingsStyle.text(13, color: SettingsStyle.secondary),
          ),
          DecoratedBox(
            decoration: BoxDecoration(
              color: hidden
                  ? PB.colors(context).accentSoft
                  : SettingsStyle.selected,
              borderRadius: BorderRadius.circular(5),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              child: Text(
                value,
                style: SettingsStyle.text(
                  13,
                  weight: FontWeight.w500,
                  color: hidden
                      ? PB.colors(context).accentBright
                      : PB.textPrimary,
                ),
              ),
            ),
          ),
        ],
      );
    }

    return Semantics(
      liveRegion: true,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Wrap(
              spacing: 10,
              runSpacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(
                  '0${step + 1} / 05',
                  style: SettingsStyle.text(
                    12,
                    weight: FontWeight.w600,
                    color: PB.colors(context).accentBright,
                  ),
                ),
                Text(
                  s.t(stage),
                  style: SettingsStyle.text(14, weight: FontWeight.w600),
                ),
              ],
            ),
            const SizedBox(height: 6),
            Text(hint, style: SettingsStyle.text(13, color: PB.textSecondary)),
            const SizedBox(height: 14),
            Wrap(
              key: ValueKey(
                login
                    ? 'privateLogin.example'
                    : hideEmail
                    ? 'privacy.sample.masked'
                    : 'privacy.sample.original',
              ),
              spacing: 24,
              runSpacing: 10,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                if (login) ...[
                  field(s.t('privateLogin.site'), 'example.com', false),
                  if (step == 0)
                    field(s.t('privacy.password'), '••••••••', true)
                  else if (step <= 2)
                    field(s.t('privateLogin.ref'), 'login_demo', true)
                  else
                    field(
                      s.t('privateLogin.access'),
                      s.t('privateLogin.once'),
                      true,
                    ),
                ] else ...[
                  Text(
                    s.t(step < 3 ? 'privacy.login' : 'privacy.ticket'),
                    style: SettingsStyle.text(13, weight: FontWeight.w600),
                  ),
                  field(
                    s.t('privacy.email'),
                    hideEmail ? '[EMAIL_1]' : 'rui@example.com',
                    hideEmail,
                  ),
                  field(
                    s.t('privacy.password'),
                    hidePass ? '[PASSWORD_1]' : 'demo-only',
                    hidePass,
                  ),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }
}
