import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../model_group_capacity.dart';
import '../models.dart';
import '../theme.dart';

/// 模型卡片只展示和回传输入；草稿身份、添加移除与保存由调用方处理。
class ModelCardsEditor extends StatelessWidget {
  const ModelCardsEditor({
    super.key,
    required this.rows,
    required this.onChanged,
    required this.onAdd,
    required this.onRemove,
    this.focusedRowId,
    this.enabled = true,
    this.thinkingFormats = const [],
    this.thinkingLevels = const [],
    this.thinkingUpstreamValues = const [],
  });

  final List<ModelCardDraft> rows;
  final void Function(int rowId, ModelCardDraft Function(ModelCardDraft) update)
  onChanged;
  final VoidCallback onAdd;
  final void Function(int rowId) onRemove;
  final int? focusedRowId;
  final bool enabled;

  /// 上游思考格式的可选项（由服务端下发，见 /api/model-thinking/options）。
  /// 空列表时不给选，但仍保留模型已存的格式。
  final List<String> thinkingFormats;

  /// 七个思考档位（由服务端下发）
  final List<String> thinkingLevels;

  /// 档位可映射到的上游值白名单（由服务端下发）
  final List<String> thinkingUpstreamValues;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final index = rows.indexWhere((row) => row.rowId == focusedRowId);
    if (rows.isEmpty) {
      return TextButton.icon(
        onPressed: enabled ? onAdd : null,
        icon: const Icon(LucideIcons.plus, size: 16),
        label: Text(strings.t('model.addModel')),
      );
    }
    final row = rows[index < 0 ? 0 : index];
    return Column(
      key: ValueKey('model-card-${row.rowId}'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                row.id.trim().isEmpty
                    ? strings.tf('model.cardNumber', {
                        'n': index < 0 ? 1 : index + 1,
                      })
                    : row.id,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: Theme.of(context).textTheme.titleLarge,
              ),
            ),
            TextButton.icon(
              key: ValueKey('remove-model-${row.rowId}'),
              onPressed: enabled ? () => onRemove(row.rowId) : null,
              icon: const Icon(LucideIcons.minus, size: 16),
              style: TextButton.styleFrom(foregroundColor: PB.danger),
              label: Text(strings.t('common.remove')),
            ),
          ],
        ),
        Text(
          strings.t('model.cardsHint'),
          style: TextStyle(color: PB.textTertiary, fontSize: PB.fsSm),
        ),
        const SizedBox(height: 20),
        LayoutBuilder(
          builder: (context, box) {
            final scale = MediaQuery.textScalerOf(context).scale(13) / 13;
            final width = box.maxWidth >= 400 * scale
                ? (box.maxWidth - 14) / 2
                : box.maxWidth;
            final fields = [
              _field(
                'model-id-${row.rowId}',
                strings.t('model.id'),
                row.id,
                (value) => onChanged(
                  row.rowId,
                  (current) => current.copyWith(id: value),
                ),
                autofocus:
                    row.rowId == focusedRowId &&
                    MediaQuery.sizeOf(context).width >= 680,
              ),
              _field(
                'model-name-${row.rowId}',
                strings.t('model.nameOptional'),
                row.name,
                (value) => onChanged(
                  row.rowId,
                  (current) => current.copyWith(name: value),
                ),
                hint: strings.t('model.nameHint'),
              ),
              _field(
                'model-context-${row.rowId}',
                strings.t('model.contextTokensLabel'),
                row.capacity.contextWindow,
                (value) => onChanged(
                  row.rowId,
                  (current) => current.copyWith(
                    capacity: current.capacity.copyWith(contextWindow: value),
                  ),
                ),
                numeric: true,
                hint: strings.t(
                  row.retainedCapacity.contextWindow.isEmpty
                      ? 'model.serverDefault'
                      : 'model.keepValue',
                ),
              ),
              _field(
                'model-output-${row.rowId}',
                strings.t('model.outputTokensLabel'),
                row.capacity.maxTokens,
                (value) => onChanged(
                  row.rowId,
                  (current) => current.copyWith(
                    capacity: current.capacity.copyWith(maxTokens: value),
                  ),
                ),
                numeric: true,
                hint: strings.t(
                  row.retainedCapacity.maxTokens.isEmpty
                      ? 'model.serverDefault'
                      : 'model.keepValue',
                ),
              ),
            ];
            return Wrap(
              runSpacing: 18,
              spacing: 14,
              children: [
                for (final field in fields)
                  SizedBox(width: width, child: field),
              ],
            );
          },
        ),
        const SizedBox(height: 8),
        Text(
          strings.t('model.capacityHint'),
          style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
        ),
        Divider(height: 32, color: PB.borderTertiary),
        _thinking(context, row),
      ],
    );
  }

  /// 思考强度：开不开启 + 上游格式 + 七个档位映射。
  ///
  /// 这里是**唯一**能决定"这个模型到底思不思考"的地方 —— 填错格式不会报错，
  /// 只会静默不思考，所以每项都要给出"留空 = 用默认"以外的明确含义。
  Widget _thinking(BuildContext context, ModelCardDraft row) {
    final strings = L10n.s(context);
    // ★ 必须用 touched 而不是"是否为空"：用户主动关掉思考时
    //   reasoning=false、format/levels 都为空，旧逻辑会把它当成"没动过"
    //   又回退到已存的开状态，于是开关点了没反应、关了又弹回来。
    final current = row.thinking.touched ? row.thinking : row.retainedThinking;
    final isOn = current.reasoning == true;
    final levels = thinkingLevels.isEmpty ? kThinkingLevels : thinkingLevels;
    // 上游值只能从白名单里选：手打一个上游不认识的词不会报错，
    // 只会让这一档静默失效（比如给 off 填 on）。
    final upstream = thinkingUpstreamValues.isEmpty
        ? kThinkingUpstreamValues
        : thinkingUpstreamValues;
    void change(ModelThinkingInput Function(ModelThinkingInput) update) =>
        onChanged(
          row.rowId,
          (draft) => draft.copyWith(
            thinking: update(
              draft.thinking.touched ? draft.thinking : draft.retainedThinking,
            ),
          ),
        );

    final mapped = levels
        .where((level) => (current.levels[level] ?? '').isNotEmpty)
        .length;
    final hint = TextStyle(
      fontSize: PB.fsSm,
      color: PB.textTertiary,
      height: 1.5,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        SwitchListTile(
          key: ValueKey('model-reasoning-toggle-${row.rowId}'),
          contentPadding: EdgeInsets.zero,
          value: isOn,
          title: Text(
            strings.t(isOn ? 'model.thinkingOn' : 'model.thinkingOff'),
            style: Theme.of(context).textTheme.titleSmall,
          ),
          subtitle: Text(
            strings.t(isOn ? 'model.thinkingOnHint' : 'model.thinkingOffHint'),
            style: hint,
          ),
          onChanged: !enabled
              ? null
              : (active) => change(
                  (input) => input.copyWith(
                    reasoning: active,
                    // 关闭时 toJson 只提交 reasoning:false，编辑期间保留尚未保存的映射。
                    levels: !active || input.levels.isNotEmpty
                        ? input.levels
                        : defaultThinkingLevelMap(
                            levels: levels,
                            upstreamValues: upstream,
                          ),
                  ),
                ),
        ),
        if (isOn) ...[
          const SizedBox(height: 16),
          DropdownButtonFormField<String>(
            key: ValueKey('model-thinking-format-${row.rowId}'),
            initialValue: current.format,
            decoration: InputDecoration(
              labelText: strings.t('model.upstreamFormat'),
            ),
            isExpanded: true,
            style: Theme.of(context).textTheme.bodyMedium,
            items: [
              DropdownMenuItem(
                value: '',
                child: Text(
                  strings.t('model.formatDefault'),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              // 已存的值即使不在当前选项里也要能显示，否则旧配置会静默丢失。
              for (final format in {
                ...thinkingFormats,
                if (current.format.isNotEmpty) current.format,
              })
                DropdownMenuItem(
                  value: format,
                  child: Text(format, overflow: TextOverflow.ellipsis),
                ),
            ],
            onChanged: !enabled
                ? null
                : (value) =>
                      change((input) => input.copyWith(format: value ?? '')),
          ),
          const SizedBox(height: 18),
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                strings.t('model.levelMapping'),
                style: Theme.of(context).textTheme.titleSmall,
              ),
              TextButton.icon(
                key: ValueKey('model-thinking-reset-${row.rowId}'),
                onPressed: !enabled
                    ? null
                    : () => change(
                        (input) => input.copyWith(
                          levels: defaultThinkingLevelMap(
                            levels: levels,
                            upstreamValues: upstream,
                          ),
                        ),
                      ),
                icon: const Icon(LucideIcons.rotateCcw, size: 14),
                label: Text(strings.t('model.resetSameName')),
              ),
            ],
          ),
          Text(
            mapped == 0
                ? strings.t('model.noLevelMapped')
                : strings.tf('model.levelsMapped', {'n': mapped}),
            style: hint,
          ),
          const SizedBox(height: 10),
          // ★ 档位不再摆七个下拉框：开启时已经按同名映射全开好了，
          // 直接在摘要上选择要调整的档位，不改变其它档位或模型。
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final level in levels)
                _LevelChip(
                  key: ValueKey('model-thinking-chip-${row.rowId}-$level'),
                  rowId: row.rowId,
                  level: level,
                  value: current.levels[level] ?? '',
                  upstream: upstream,
                  enabled: enabled,
                  onChanged: (value) => change(
                    (input) =>
                        input.copyWith(levels: {...input.levels, level: value}),
                  ),
                ),
            ],
          ),
        ],
      ],
    );
  }

  Widget _field(
    String key,
    String label,
    String value,
    ValueChanged<String> change, {
    bool numeric = false,
    bool autofocus = false,
    String? hint,
  }) => TextFormField(
    key: ValueKey(key),
    initialValue: value,
    enabled: enabled,
    autofocus: autofocus,
    style: const TextStyle(fontSize: PB.fsBase),
    keyboardType: numeric ? TextInputType.number : TextInputType.text,
    decoration: InputDecoration(
      isDense: true,
      floatingLabelBehavior: FloatingLabelBehavior.always,
      labelText: label,
      hintText: hint,
    ),
    onChanged: change,
  );
}

/// 同一枚按钮展示当前映射，也能用键盘或触摸直接修改这一档。
class _LevelChip extends StatelessWidget {
  const _LevelChip({
    super.key,
    required this.rowId,
    required this.level,
    required this.value,
    required this.upstream,
    required this.enabled,
    required this.onChanged,
  });
  final int rowId;
  final String level;
  final String value;
  final List<String> upstream;
  final bool enabled;
  final ValueChanged<String> onChanged;

  @override
  Widget build(BuildContext context) {
    final on = value.isNotEmpty;
    final s = L10n.s(context);
    final colors = PB.colors(context);
    final label = on && value == level ? level : '$level → ${on ? value : '—'}';
    return PopupMenuButton<String>(
      tooltip: '$level → ${on ? value : s.t('model.levelSkip')}',
      enabled: enabled,
      initialValue: value,
      onSelected: onChanged,
      itemBuilder: (context) => [
        for (final candidate in {'', ...upstream, value})
          CheckedPopupMenuItem<String>(
            key: ValueKey('model-thinking-$rowId-$level-$candidate'),
            value: candidate,
            checked: value == candidate,
            child: Text(candidate.isEmpty ? s.t('model.levelSkip') : candidate),
          ),
      ],
      child: Ink(
        decoration: BoxDecoration(
          color: on ? colors.accentSoft : PB.bgInput,
          borderRadius: BorderRadius.circular(PB.rLg),
          border: Border.all(
            color: on
                ? colors.accentBright.withValues(alpha: .25)
                : PB.borderSecondary,
          ),
        ),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Text(
                label,
                style: TextStyle(
                  fontSize: PB.fsSm,
                  color: on ? colors.accentBright : PB.textTertiary,
                ),
              ),
            ),
            const SizedBox(width: 6),
            Icon(
              LucideIcons.chevronDown,
              size: 13,
              color: on ? colors.accentBright : PB.textTertiary,
            ),
          ],
        ),
      ),
    );
  }
}

/// 设置页逐模型展示容量，点击该模型进入对应编辑卡片。
class ModelGroupModelSummary extends StatelessWidget {
  const ModelGroupModelSummary({
    super.key,
    required this.group,
    required this.onEdit,
    this.models,
  });

  final ModelGroup group;
  final List<ModelSpec>? models;
  final ValueChanged<ModelSpec> onEdit;

  String _tokens(AppStrings strings, int value) =>
      value > 0 ? '$value tokens' : strings.t('model.serverDefault');

  /// 摘要里的思考状态：不思考 / 格式 + 已映射档位数
  String _thinking(AppStrings strings, ModelSpec model) {
    if (!model.reasoning) return strings.t('model.noReasoning');
    final format = model.thinkingFormat.isEmpty
        ? strings.t('model.defaultFormatLabel')
        : model.thinkingFormat;
    final mapped = model.thinkingLevelMap.values.where((v) => v != null).length;
    return mapped > 0
        ? strings.tf('model.levelSummary', {'format': format, 'n': mapped})
        : format;
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    return LayoutBuilder(
      builder: (context, box) {
        final line =
            box.maxWidth >=
            610 * MediaQuery.textScalerOf(context).scale(13) / 13;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (final model in models ?? group.models) ...[
              Divider(height: 1, color: PB.borderTertiary),
              TextButton(
                key: ValueKey('model-summary-${group.id}-${model.id}'),
                onPressed: () => onEdit(model),
                style: TextButton.styleFrom(
                  alignment: Alignment.centerLeft,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 10,
                  ),
                ),
                child: Row(
                  children: [
                    Expanded(child: _summary(context, model, strings, line)),
                    const SizedBox(width: 8),
                    Icon(
                      LucideIcons.chevronRight,
                      size: 15,
                      color: PB.textTertiary,
                    ),
                  ],
                ),
              ),
            ],
          ],
        );
      },
    );
  }

  Widget _summary(
    BuildContext context,
    ModelSpec model,
    AppStrings strings,
    bool line,
  ) {
    final title = Text(
      model.name.isEmpty || model.name == model.id
          ? model.id
          : strings.tf('model.nameWithId', {
              'name': model.name,
              'id': model.id,
            }),
      style: Theme.of(context).textTheme.titleSmall,
    );
    final details = Text(
      strings.tf('model.summary', {
        'context': _tokens(strings, model.contextWindow),
        'output': _tokens(strings, model.maxTokens),
        'thinking': _thinking(strings, model),
      }),
      style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary, height: 1.6),
    );
    if (line) {
      return Row(
        spacing: 16,
        children: [
          Expanded(flex: 2, child: title),
          Expanded(flex: 4, child: details),
        ],
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [title, details],
    );
  }
}
