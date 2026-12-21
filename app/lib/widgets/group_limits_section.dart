import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import '../ime_guard.dart';
import 'settings_form_actions.dart';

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
  // 字段在宽屏的 Row 与窄屏的 Column 之间移动时保留输入焦点和选区。
  final _inputKeys = <TextEditingController, GlobalKey>{};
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

    final hintStyle = TextStyle(
      fontSize: PB.fsSm,
      color: PB.textTertiary,
      height: 1.5,
    );

    return SettingsFormPanel(
      title: strings.t('limits.title'),
      icon: LucideIcons.usersRound,
      subtitle: strings.t('limits.intro'),
      dirty: _dirty,
      saving: _saving,
      onReset: () => _setDirty(false),
      onSave: _valid ? _save : null,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const SizedBox(height: 20),
          _groupTitle(strings.t('limits.groupPerBot')),
          const SizedBox(height: 10),
          _numbers([
            ('limits.turnMinutes', _turnMin),
            ('limits.leadTurns', _lead),
            ('limits.memberTurns', _member),
          ]),
          const SizedBox(height: 18),
          _groupTitle(strings.t('limits.groupPerTask')),
          const SizedBox(height: 10),
          _numbers([
            ('limits.runsPerMessage', _runs),
            ('limits.stepsPerRun', _steps),
          ]),
          const SizedBox(height: 8),
          Text(strings.t('limits.turnHint'), style: hintStyle),
          Divider(height: 32, color: PB.borderTertiary),
          _groupTitle(strings.t('limits.rulesTitle')),
          const SizedBox(height: 4),
          Text(strings.t('limits.rulesHint'), style: hintStyle),
          const SizedBox(height: 14),
          LayoutBuilder(
            builder: (context, constraints) {
              final scale =
                  MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
              final selector = SegmentedButton<String>(
                direction: constraints.maxWidth < 280 * scale
                    ? Axis.vertical
                    : Axis.horizontal,
                selectedIcon: const Icon(LucideIcons.check, size: 14),
                segments: [
                  for (final action in const ['allow', 'ask', 'deny'])
                    ButtonSegment(
                      value: action,
                      label: Text(
                        strings.t('limits.$action'),
                        style: const TextStyle(
                          fontFamilyFallback: PB.fontFallback,
                        ),
                      ),
                    ),
                ],
                selected: {
                  policy['dangerous'] == 'deny'
                      ? 'deny'
                      : policy['dangerous'] == 'ask'
                      ? 'ask'
                      : 'allow',
                },
                onSelectionChanged: _policySaving
                    ? null
                    : (v) => _savePolicy({'dangerous': v.first}),
              );
              final label = Text(
                strings.t('limits.fileAndCommand'),
                style: TextStyle(fontSize: PB.fsBase, color: PB.textPrimary),
              );
              if (constraints.maxWidth >= 550 * scale) {
                return Row(
                  children: [
                    Expanded(child: label),
                    selector,
                  ],
                );
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [label, const SizedBox(height: 8), selector],
              );
            },
          ),
          const SizedBox(height: 8),
          Text(strings.t('limits.policyHint'), style: hintStyle),
          const SizedBox(height: 6),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            value: policy['requireProof'] == true,
            onChanged: _policySaving
                ? null
                : (v) => _savePolicy({'requireProof': v}),
            title: Text(
              strings.t('limits.requireProof'),
              style: TextStyle(fontSize: PB.fsBase, color: PB.textPrimary),
            ),
            subtitle: Text(
              strings.t('limits.requireProofHint'),
              style: hintStyle,
            ),
          ),
        ],
      ),
    );
  }

  /// 分组标题：把"单个 bot 能跑多久"和"整个任务的兜底上限"分开。
  Widget _groupTitle(String text) => Text(
    text,
    style: TextStyle(
      fontSize: PB.fsBase,
      fontWeight: FontWeight.w600,
      color: PB.textPrimary,
    ),
  );

  /// 宽屏分别对齐各列的标签、输入框和说明。窄屏按参数依次排，保留控制器。
  Widget _numbers(List<(String, TextEditingController)> fields) {
    final strings = L10n.s(context);
    final scale = MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
    final tiles = [
      for (final (key, controller) in fields)
        (
          label: Text(
            strings.t(key),
            style: TextStyle(fontSize: PB.fsSm, color: PB.textSecondary),
          ),
          input: _num(controller),
          desc: Text(
            strings.t('${key}Desc'),
            style: TextStyle(
              fontSize: PB.fsXs,
              color: PB.textTertiary,
              height: 1.5,
            ),
          ),
        ),
    ];
    Widget line(List<Widget> children) => Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 14,
      children: [for (final child in children) Expanded(child: child)],
    );
    return LayoutBuilder(
      builder: (context, constraints) {
        if (constraints.maxWidth >= 190 * fields.length * scale) {
          return Column(
            spacing: 5,
            children: [
              line([for (final tile in tiles) tile.label]),
              line([for (final tile in tiles) tile.input]),
              line([for (final tile in tiles) tile.desc]),
            ],
          );
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 14,
          children: [
            for (final tile in tiles)
              Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 5,
                children: [tile.label, tile.input, tile.desc],
              ),
          ],
        );
      },
    );
  }

  Widget _num(TextEditingController c) => TextField(
    key: _inputKeys.putIfAbsent(c, GlobalKey.new),
    controller: c,
    keyboardType: TextInputType.number,
    readOnly: _saving,
    onChanged: _changed,
    style: const TextStyle(fontSize: PB.fsBase),
    decoration: InputDecoration(
      hintText: '${_limits[c]!.initial}',
      errorText: _value(c) == null
          ? L10n.s(context)
                .tf('settings.numberRange', {'min': 1, 'max': _limits[c]!.max})
          : null,
      errorMaxLines: 3,
      isDense: true,
      contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
    ),
  );
}
