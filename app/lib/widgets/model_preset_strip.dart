import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../model_presets.dart';
import '../theme.dart';

/// 可复用的服务商预设选择条（首次引导与设置页新增模型组共用）。
class ModelPresetStrip extends StatelessWidget {
  const ModelPresetStrip({
    super.key,
    required this.selectedPresetId,
    this.selectedVariantId,
    required this.onSelectPreset,
    this.onSelectVariant,
    this.presets = kModelPresets,
    this.grid = false,
  });

  final String? selectedPresetId;
  final String? selectedVariantId;
  final void Function(ModelPreset preset) onSelectPreset;
  final void Function(ModelPreset preset, ModelPresetVariant variant)?
  onSelectVariant;
  final List<ModelPreset> presets;
  final bool grid;

  @override
  Widget build(BuildContext context) {
    final colors = PB.colors(context);
    ModelPreset? active;
    for (final preset in presets) {
      if (preset.id == selectedPresetId) active = preset;
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (grid)
          _grid(context)
        else
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final preset in presets)
                _chip(
                  context,
                  key: ValueKey('preset-${preset.id}'),
                  label: preset.name,
                  selected: preset.id == selectedPresetId,
                  accent: colors.accentBright,
                  onTap: () => onSelectPreset(preset),
                ),
            ],
          ),
        if (active != null && active.variants.isNotEmpty) ...[
          const SizedBox(height: 10),
          Row(
            children: [
              Icon(LucideIcons.gitFork, size: 12, color: PB.textQuaternary),
              const SizedBox(width: 6),
              Expanded(
                child: Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final variant in active.variants)
                      _variantPill(
                        context,
                        key: ValueKey('preset-variant-${variant.id}'),
                        label: variant.label,
                        selected:
                            variant.id ==
                            (selectedVariantId ?? active.defaultVariant?.id),
                        accent: colors.accentBright,
                        onTap: () => onSelectVariant?.call(active!, variant),
                      ),
                  ],
                ),
              ),
            ],
          ),
        ],
      ],
    );
  }

  // 首次引导保留原来的自由换行。编辑器中按可用宽度分 4 / 2 / 1 列，8 项完整对齐。
  Widget _grid(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final scale = MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
      final count = box.maxWidth >= 454 * scale
          ? 4
          : box.maxWidth >= 220 * scale
          ? 2
          : 1;
      final width = (box.maxWidth - 6 * (count - 1)) / count;
      return Wrap(
        spacing: 6,
        runSpacing: 6,
        children: [
          for (final preset in presets)
            SizedBox(width: width, child: _preset(context, preset)),
        ],
      );
    },
  );

  Widget _preset(BuildContext context, ModelPreset p) {
    final active = p.id == selectedPresetId;
    final radius = BorderRadius.circular(7);
    final colors = PB.colors(context);
    return Semantics(
      selected: active,
      button: true,
      child: Material(
        color: active ? colors.accentSoft : Colors.transparent,
        shape: RoundedRectangleBorder(
          side: BorderSide(
            color: active
                ? colors.accentBright.withValues(alpha: .48)
                : PB.borderSecondary,
          ),
          borderRadius: radius,
        ),
        child: InkWell(
          key: ValueKey('preset-${p.id}'),
          onTap: () => onSelectPreset(p),
          borderRadius: radius,
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 7),
            constraints: const BoxConstraints(minHeight: 34),
            alignment: Alignment.center,
            child: Tooltip(
              message: p.name,
              child: Text(
                p.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: PB.fsSm,
                  height: 1.4,
                  color: active ? colors.accentBright : PB.textSecondary,
                  fontWeight: active ? FontWeight.w600 : FontWeight.w500,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _chip(
    BuildContext context, {
    required Key key,
    required String label,
    required bool selected,
    required Color accent,
    required VoidCallback onTap,
  }) {
    return Material(
      color: selected ? accent.withValues(alpha: 0.14) : PB.bgInput,
      borderRadius: BorderRadius.circular(PB.rLg),
      child: InkWell(
        key: key,
        borderRadius: BorderRadius.circular(PB.rLg),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 7),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(PB.rLg),
            border: Border.all(
              color: selected
                  ? accent.withValues(alpha: 0.7)
                  : PB.borderSecondary,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: PB.fsXs,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
              color: selected ? accent : PB.textSecondary,
            ),
          ),
        ),
      ),
    );
  }

  Widget _variantPill(
    BuildContext context, {
    required Key key,
    required String label,
    required bool selected,
    required Color accent,
    required VoidCallback onTap,
  }) {
    return InkWell(
      key: key,
      borderRadius: BorderRadius.circular(PB.rFull),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
        decoration: BoxDecoration(
          color: selected ? accent.withValues(alpha: 0.12) : Colors.transparent,
          borderRadius: BorderRadius.circular(PB.rFull),
          border: Border.all(
            color: selected
                ? accent.withValues(alpha: 0.55)
                : PB.borderTertiary,
          ),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: PB.fsXxs,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            color: selected ? accent : PB.textTertiary,
          ),
        ),
      ),
    );
  }
}
