import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import '../ime_guard.dart';
import 'settings_form_actions.dart';
import 'settings_style.dart';

/// 设置里的「群聊轮次」区块。
///
/// 为什么要给用户这个开关：bot 之间靠 `@同事` 互相派活，谁也没规定什么时候停。
/// 遇到解不了的活，它们会一直"你说一句我说一句" —— 既费钱又刷屏。
/// 这几个数就是闸门，交给用户按群的性质调。
///
/// 服务端读的是 store 里这份（不是环境变量），改完立刻生效，不用重启。
class GroupLimitsSection extends StatefulWidget {
  const GroupLimitsSection({super.key, this.onDirty});
  final ValueChanged<bool>? onDirty;

  @override
  State<GroupLimitsSection> createState() => _GroupLimitsSectionState();
}

class _GroupLimitsSectionState extends State<GroupLimitsSection> {
  final _lead = TextEditingController();
  final _member = TextEditingController();
  final _runs = TextEditingController();
  final _steps = TextEditingController();

  /// 单轮最长几分钟（存的是毫秒，界面给人看分钟）
  final _turnMin = TextEditingController();
  bool _dirty = false;
  bool _saving = false;
  bool _policySaving = false;
  Object? _api;

  // 和服务端 GROUP_LIMITS_BOUNDS、GROUP_LIMITS_DEFAULT 对齐。UI 单轮时长按分钟填写。
  late final _limits = {
    _turnMin: (key: 'turnMaxMs', initial: 10, max: 60),
    _lead: (key: 'leadTurns', initial: 15, max: 50),
    _member: (key: 'memberTurns', initial: 15, max: 50),
    _runs: (key: 'maxRuns', initial: 40, max: 50),
    _steps: (key: 'maxSteps', initial: 30, max: 120),
  };
  final _original = <TextEditingController, String>{};

  @override
  void dispose() {
    _lead.dispose();
    _member.dispose();
    _runs.dispose();
    _steps.dispose();
    _turnMin.dispose();
    super.dispose();
  }

  void _fill(Map<String, int> values) {
    if (_dirty) return;
    _limits.forEach((controller, limit) {
      final value = values[limit.key];
      final n = value == null
          ? limit.initial
          : controller == _turnMin
          ? (value / 60000).round()
          : value;
      _original[controller] = '$n';
      if (controller.text != '$n') controller.text = '$n';
    });
  }

  void _setDirty(bool dirty) {
    final changed = _dirty != dirty;
    setState(() => _dirty = dirty);
    if (changed) widget.onDirty?.call(dirty);
  }

  void _changed(String _) =>
      _setDirty(_limits.keys.any((c) => c.text != _original[c]));

  int? _value(TextEditingController c) {
    final n = int.tryParse(c.text.trim(), radix: 10);
    return n != null && n >= 1 && n <= _limits[c]!.max ? n : null;
  }

  bool get _valid => _limits.keys.every((c) => _value(c) != null);

  Future<void> _savePolicy(Map<String, dynamic> patch) async {
    if (_policySaving) return;
    setState(() => _policySaving = true);
    final ok = await AppScope.read(context).savePolicy(patch);
    if (!mounted) return;
    setState(() => _policySaving = false);
    settingsSaveFeedback(
      context,
      ok,
      'limits.savedRunning',
      failure: 'common.error',
    );
  }

  Future<void> _save() async {
    if (!_dirty || _saving || !_valid || _limits.keys.any(isImeComposing))
      return;
    if (!isCurrentSettingsServer(context, _api)) return;
    setState(() => _saving = true);
    final ok = await AppScope.read(context).saveGroupLimits({
      for (final field in _limits.entries)
        if (field.key.text != _original[field.key])
          field.value.key:
              _value(field.key)! * (field.key == _turnMin ? 60000 : 1),
    });
    if (!mounted) return;
    setState(() => _saving = false);
    if (ok) _setDirty(false);
    settingsSaveFeedback(context, ok, 'limits.saved');
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final state = AppScope.of(context);
    if (!_dirty) _api = state.api;
    _fill(state.groupLimits);
    final policy = state.policy;

    return SettingsFormPanel(
      title: strings.t('limits.title'),
      icon: LucideIcons.usersRound,
      subtitle: strings.t('limits.intro'),
      dirty: _dirty,
      saving: _saving,
      onReset: () => _setDirty(false),
      onSave: _valid ? _save : null,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _groupTitle(strings.t('limits.groupPerBot')),
          _number(strings, 'limits.turnMinutes', _turnMin, 'limits.minutes'),
          _divider,
          _number(strings, 'limits.leadTurns', _lead, 'limits.steps'),
          _divider,
          _number(strings, 'limits.memberTurns', _member, 'limits.steps'),
          _groupTitle(strings.t('limits.groupPerTask')),
          _number(strings, 'limits.runsPerMessage', _runs, 'limits.runs'),
          _divider,
          _number(strings, 'limits.stepsPerRun', _steps, 'limits.turns'),
          _groupTitle(strings.t('limits.rulesTitle')),
          SettingsChoiceRow(
            title: strings.t('limits.fileAndCommand'),
            subtitle: strings.t('limits.policyHint'),
            options: {
              for (final action in const ['allow', 'ask', 'deny'])
                action: strings.t('limits.$action'),
            },
            selected: policy['dangerous'] == 'deny'
                ? 'deny'
                : policy['dangerous'] == 'ask'
                ? 'ask'
                : 'allow',
            onChanged: _policySaving
                ? null
                : (v) => _savePolicy({'dangerous': v.first}),
          ),
          _divider,
          SettingsToggleRow(
            title: strings.t('limits.requireProof'),
            subtitle: strings.t('limits.requireProofHint'),
            value: policy['requireProof'] == true,
            onChanged: _policySaving
                ? null
                : (v) => _savePolicy({'requireProof': v}),
          ),
        ],
      ),
    );
  }

  Widget get _divider => Divider(height: 1, color: PB.borderTertiary);

  Widget _groupTitle(String text) => Padding(
    padding: const EdgeInsets.only(top: 20, bottom: 2),
    child: Semantics(
      header: true,
      child: Text(text, style: SettingsStyle.text(15, weight: FontWeight.w600)),
    ),
  );

  Widget _number(
    AppStrings s,
    String key,
    TextEditingController c,
    String unit,
  ) {
    final label = s.t(key);
    final suffix = s.t(unit);
    return SettingsFormRow(
      title: label,
      subtitle: s.t('${key}Desc'),
      controlWidth: 113,
      compactControl: true,
      control: Semantics(
        label: '$label · $suffix',
        child: TextField(
          key: ObjectKey(c),
          controller: c,
          keyboardType: TextInputType.number,
          readOnly: _saving,
          onChanged: _changed,
          textAlign: TextAlign.center,
          style: SettingsStyle.text(
            13.5,
            height: 1.35,
          ).copyWith(fontFeatures: const [FontFeature.tabularFigures()]),
          decoration: InputDecoration(
            hintText: '${_limits[c]!.initial}',
            errorText: _value(c) == null
                ? s.tf('settings.numberRange', {
                    'min': 1,
                    'max': _limits[c]!.max,
                  })
                : null,
            errorMaxLines: 4,
            isDense: true,
            visualDensity: VisualDensity.standard,
            contentPadding: const EdgeInsets.symmetric(
              horizontal: 10,
              vertical: 9,
            ),
            suffixIconConstraints: BoxConstraints(
              minWidth: MediaQuery.textScalerOf(context).scale(43),
              minHeight: 0,
            ),
            suffixIcon: Padding(
              padding: const EdgeInsets.only(right: 12),
              child: Text(
                suffix,
                textAlign: TextAlign.end,
                style: SettingsStyle.text(12, color: SettingsStyle.secondary),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
