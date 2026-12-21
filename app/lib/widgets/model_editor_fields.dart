import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../theme.dart';
import 'settings_panel.dart';

/// 模型连接与容量编辑共用的标签和输入区，必填字段和可选字段保持同一基线。
class ModelEditorField extends StatelessWidget {
  const ModelEditorField(this.label, {super.key, required this.child});

  final String label;
  final Widget child;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Text(
        label,
        style: TextStyle(
          color: PB.textSecondary,
          fontSize: PB.fsSm,
          height: 1.4,
          fontWeight: FontWeight.w500,
        ),
      ),
      const SizedBox(height: 6),
      Semantics(label: label, child: child),
    ],
  );
}

/// 宽屏高 36px，放大字体或多行时允许增高；搜索栏图标与文字居中。
InputDecoration modelInput({
  String? hint,
  Widget? leading,
  Widget? trailing,
  bool dropdown = false,
}) {
  const iconBox = BoxConstraints.tightFor(width: 34, height: 34);
  return InputDecoration(
    hintText: hint,
    hintStyle: TextStyle(
      fontSize: PB.fsBase,
      height: 1.4,
      color: PB.textQuaternary,
    ),
    isDense: true,
    visualDensity: VisualDensity.standard,
    contentPadding: EdgeInsets.symmetric(
      horizontal: 11,
      vertical: dropdown ? 6 : 9,
    ),
    constraints: const BoxConstraints(minHeight: 36),
    prefixIcon: leading,
    prefixIconConstraints: iconBox,
    suffixIcon: trailing,
    suffixIconConstraints: iconBox,
  );
}

/// 同一枚按钮展示当前映射，也能用键盘或触摸直接修改这一档。
class ModelLevelField extends StatelessWidget {
  const ModelLevelField({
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
    final ink = on ? PB.textPrimary : PB.textQuaternary;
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
          color: on ? PB.bgInput : Colors.transparent,
          borderRadius: BorderRadius.circular(7),
          border: Border.all(color: PB.borderSecondary),
        ),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Text(
                label,
                style: TextStyle(fontSize: PB.fsSm, color: ink),
              ),
            ),
            const SizedBox(width: 6),
            Icon(LucideIcons.chevronDown, size: 13, color: ink),
          ],
        ),
      ),
    );
  }
}

class ModelGroupToolbar extends StatelessWidget {
  const ModelGroupToolbar({
    super.key,
    required this.search,
    required this.onAdd,
  });
  final Widget? search;
  final VoidCallback onAdd;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    return LayoutBuilder(
      builder: (context, box) {
        final wide =
            box.maxWidth >=
            590 * MediaQuery.textScalerOf(context).scale(13) / 13;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SettingsHeading(
              icon: LucideIcons.boxes,
              title: strings.t('model.groupTitle'),
              actions: [
                if (wide && search != null) SizedBox(width: 296, child: search),
                SettingsAction(
                  icon: LucideIcons.plus,
                  label: strings.t('common.add'),
                  onPressed: onAdd,
                  primary: true,
                ),
              ],
            ),
            if (!wide && search != null) ...[
              const SizedBox(height: 14),
              search!,
            ],
          ],
        );
      },
    );
  }
}

class ModelApiField extends StatelessWidget {
  const ModelApiField({super.key, required this.value, required this.onChange});
  final String value;
  final ValueChanged<String>? onChange;

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final options = {
      'openai-completions': strings.t('model.openaiCompatible'),
      'openai-responses': 'OpenAI Responses',
      'anthropic-messages': 'Anthropic Messages',
    };
    return ModelEditorField(
      strings.t('model.apiType'),
      child: DropdownButtonFormField<String>(
        key: ValueKey(value),
        initialValue: value,
        dropdownColor: PB.bgElevated,
        isExpanded: true,
        style: Theme.of(context).textTheme.bodyMedium?.copyWith(height: 1.4),
        decoration: modelInput(dropdown: true),
        items: [
          for (final item in options.entries)
            DropdownMenuItem(
              value: item.key,
              child: Tooltip(
                message: item.value,
                child: Text(item.value, overflow: TextOverflow.ellipsis),
              ),
            ),
        ],
        onChanged: onChange == null
            ? null
            : (selected) {
                if (selected != null) onChange!(selected);
              },
      ),
    );
  }
}

class ModelGroupHeader extends StatelessWidget {
  const ModelGroupHeader({
    super.key,
    required this.title,
    required this.url,
    required this.count,
    required this.credential,
    required this.edit,
    this.remove,
  });

  final Widget title;
  final Widget url;
  final Widget count;
  final Widget credential;
  final Widget edit;
  final Widget? remove;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final scale = MediaQuery.textScalerOf(context).scale(13) / 13;
      if (box.maxWidth >= 700 * scale) {
        return Row(
          children: [
            Expanded(flex: 29, child: title),
            const SizedBox(width: 14),
            Expanded(flex: 34, child: url),
            const SizedBox(width: 14),
            Expanded(flex: 13, child: count),
            const SizedBox(width: 14),
            Expanded(flex: 24, child: credential),
            const SizedBox(width: 8),
            edit,
            SizedBox(width: 40, child: remove),
          ],
        );
      }
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(child: title),
              edit,
              if (remove != null) remove!,
            ],
          ),
          Wrap(
            spacing: 16,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [url, count, credential],
          ),
        ],
      );
    },
  );
}
