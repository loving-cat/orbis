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
  });

  final String? selectedPresetId;
  final String? selectedVariantId;
  final void Function(ModelPreset preset) onSelectPreset;
  final void Function(ModelPreset preset, ModelPresetVariant variant)?
  onSelectVariant;
  final List<ModelPreset> presets;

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
