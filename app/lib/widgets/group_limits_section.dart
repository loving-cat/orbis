import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'toast.dart';

/// 设置里的「群聊轮次」区块。
///
/// 为什么要给用户这个开关：bot 之间靠 `@同事` 互相派活，谁也没规定什么时候停。
/// 遇到解不了的活，它们会一直"你说一句我说一句" —— 既费钱又刷屏。
/// 这几个数就是闸门，交给用户按群的性质调。
///
/// 服务端读的是 store 里这份（不是环境变量），改完立刻生效，不用重启。
class GroupLimitsSection extends StatefulWidget {
  const GroupLimitsSection({super.key});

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

  @override
  void dispose() {
    _lead.dispose();
    _member.dispose();
    _runs.dispose();
    _steps.dispose();
    _turnMin.dispose();
    super.dispose();
  }

  void _fill(Map<String, int> l) {
    if (_dirty) return; // 用户正在改，别被刷新冲掉
    // 兜底值必须和服务端 GROUP_LIMITS_DEFAULT 一致，
    // 否则拿不到数据时会显示一个用户从没设置过的数字。
    _lead.text = '${l['leadTurns'] ?? 15}';
    _member.text = '${l['memberTurns'] ?? 15}';
    _runs.text = '${l['maxRuns'] ?? 20}';
    _steps.text = '${l['maxSteps'] ?? 30}';
    final ms = l['turnMaxMs'] ?? 600000;
    _turnMin.text = '${(ms / 60000).round()}';
  }

  Future<void> _savePolicy(Map<String, dynamic> patch) async {
    await AppScope.read(context).savePolicy(patch);
    if (!mounted) return;
    toast(
      context,
      L10n.s(context).t('limits.savedRunning'),
      kind: ToastKind.success,
    );
  }

  Future<void> _save() async {
    setState(() => _saving = true);
    await AppScope.read(context).saveGroupLimits({
      'leadTurns': int.tryParse(_lead.text.trim()) ?? 0,
      'memberTurns': int.tryParse(_member.text.trim()) ?? 0,
      'maxRuns': int.tryParse(_runs.text.trim()) ?? 0,
      'maxSteps': int.tryParse(_steps.text.trim()) ?? 0,
      // 界面填分钟，服务端收毫秒
      'turnMaxMs': (int.tryParse(_turnMin.text.trim()) ?? 10) * 60000,
    });
    if (!mounted) return;
    setState(() {
      _saving = false;
      _dirty = false;
    });
    toast(context, L10n.s(context).t('limits.saved'));
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final state = AppScope.of(context);
    _fill(state.groupLimits);
    final policy = state.policy;

    final hintStyle = TextStyle(
      fontSize: PB.fsSm,
      color: PB.textTertiary,
      height: 1.5,
    );

    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.usersRound,
            title: strings.t('limits.title'),
            subtitle: strings.t('limits.intro'),
            actions: [
              if (_dirty)
                SettingsAction(
                  icon: LucideIcons.check,
                  primary: true,
                  label: strings.t(_saving ? 'common.saving' : 'common.save'),
                  onPressed: _saving ? null : _save,
                ),
            ],
          ),
          const SizedBox(height: 20),
          _groupTitle(strings.t('limits.groupPerBot')),
          const SizedBox(height: 10),
          _numbers([
            ('limits.turnMinutes', _turnMin, '10'),
            ('limits.leadTurns', _lead, '15'),
            ('limits.memberTurns', _member, '15'),
          ]),
          const SizedBox(height: 18),
          _groupTitle(strings.t('limits.groupPerTask')),
          const SizedBox(height: 10),
          _numbers([
            ('limits.runsPerMessage', _runs, '20'),
            ('limits.stepsPerRun', _steps, '30'),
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
                onSelectionChanged: (v) => _savePolicy({'dangerous': v.first}),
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
            onChanged: (v) => _savePolicy({'requireProof': v}),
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
  Widget _numbers(List<(String, TextEditingController, String)> fields) {
    final strings = L10n.s(context);
    final scale = MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
    final tiles = [
      for (final (key, controller, hint) in fields)
        (
          label: Text(
            strings.t(key),
            style: TextStyle(fontSize: PB.fsSm, color: PB.textSecondary),
          ),
          input: _num(controller, hint),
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

  Widget _num(TextEditingController c, String hint) => TextField(
    key: _inputKeys.putIfAbsent(c, GlobalKey.new),
    controller: c,
    keyboardType: TextInputType.number,
    onChanged: (_) {
      if (!_dirty) setState(() => _dirty = true);
    },
    style: const TextStyle(fontSize: PB.fsBase),
    decoration: InputDecoration(
      hintText: hint,
      isDense: true,
      contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
    ),
  );
}
