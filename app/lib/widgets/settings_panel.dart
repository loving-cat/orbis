import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../theme.dart';

/// 设置区块的公共表面。让 ListTile 和 InkWell 直接画在面板上。
class SettingsPanel extends StatelessWidget {
  const SettingsPanel({super.key, required this.child, this.padding});

  final Widget child;
  final EdgeInsetsGeometry? padding;

  static Color get surface =>
      isLightMode ? PB.bgElevated : const Color(0xFF19191D);

  @override
  Widget build(BuildContext context) {
    return Material(
      color: surface,
      clipBehavior: Clip.antiAlias,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PB.r3xl),
        side: BorderSide(color: PB.borderTertiary),
      ),
      child: Container(
        width: double.infinity,
        padding: padding ?? const EdgeInsets.all(18),
        child: child,
      ),
    );
  }
}

/// 一行放不下时把操作放到标题下方，按钮之间还可以再次换行。
class SettingsHeading extends StatelessWidget {
  const SettingsHeading({
    super.key,
    required this.icon,
    required this.title,
    this.subtitle,
    this.actions = const [],
    this.color,
  });

  final IconData icon;
  final String title;
  final String? subtitle;
  final List<Widget> actions;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final tint =
        color ??
        (isLightMode ? const Color(0xFF5745B9) : const Color(0xFFAE9BFF));
    final heading = Row(
      crossAxisAlignment: CrossAxisAlignment.center,
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 32,
          height: 32,
          decoration: BoxDecoration(
            color: tint.withValues(alpha: .12),
            borderRadius: BorderRadius.circular(10),
          ),
          child: Icon(icon, size: 17, color: tint),
        ),
        const SizedBox(width: 11),
        Flexible(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Semantics(
                header: true,
                child: Text(
                  title,
                  style: Theme.of(context).textTheme.titleMedium,
                ),
              ),
              if (subtitle != null) ...[
                const SizedBox(height: 3),
                Text(
                  subtitle!,
                  style: TextStyle(
                    fontSize: PB.fsSm,
                    color: PB.textTertiary,
                    height: 1.5,
                  ),
                ),
              ],
            ],
          ),
        ),
      ],
    );
    if (actions.isEmpty) return heading;
    return SizedBox(
      width: double.infinity,
      child: Wrap(
        alignment: WrapAlignment.spaceBetween,
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 12,
        runSpacing: 12,
        children: [
          heading,
          Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            runSpacing: 8,
            spacing: 8,
            children: actions,
          ),
        ],
      ),
    );
  }
}

/// 主操作跟随 Orbis 主题色，次操作用中性色描边。
class SettingsAction extends StatelessWidget {
  const SettingsAction({
    super.key,
    required this.icon,
    required this.label,
    required this.onPressed,
    this.primary = false,
  });

  final IconData icon;
  final String label;
  final VoidCallback? onPressed;
  final bool primary;

  @override
  Widget build(BuildContext context) {
    final colors = PB.colors(context);
    return FilledButton(
      style: FilledButton.styleFrom(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        minimumSize: const Size(36, 34),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        visualDensity: VisualDensity.standard,
        foregroundColor: primary ? colors.onAccent : PB.textPrimary,
        backgroundColor: primary ? colors.accent : PB.bgInput,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
        side: primary ? null : BorderSide(color: PB.borderSecondary),
        textStyle: const TextStyle(
          fontSize: PB.fsSm,
          fontFamily: PB.fontFamily,
          fontFamilyFallback: PB.fontFallback,
          fontWeight: FontWeight.w500,
        ),
      ),
      onPressed: onPressed,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 15),
          const SizedBox(width: 7),
          Flexible(child: Text(label)),
        ],
      ),
    );
  }
}

/// 经验与授权记录共用的筛选项，也能用作下拉菜单的触发器。
class SettingsFilterChip extends StatelessWidget {
  const SettingsFilterChip({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  const SettingsFilterChip.menu({
    super.key,
    required this.label,
    required this.selected,
  }) : onTap = null;

  final String label;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colors = PB.colors(context);
    final foreground = selected ? colors.accentBright : PB.textSecondary;
    final radius = BorderRadius.circular(PB.rLg);
    final chip = Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
      decoration: BoxDecoration(
        color: selected ? colors.accentSoft : Colors.transparent,
        border: Border.all(
          color: selected
              ? colors.accentBright.withValues(alpha: 0.35)
              : PB.borderSecondary,
        ),
        borderRadius: radius,
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Flexible(
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: PB.fsSm, color: foreground),
            ),
          ),
          if (onTap == null) ...[
            const SizedBox(width: 4),
            Icon(LucideIcons.chevronDown, size: 13, color: foreground),
          ],
        ],
      ),
    );
    if (onTap == null) return chip;
    return Semantics(
      selected: selected,
      button: true,
      child: InkWell(borderRadius: radius, onTap: onTap, child: chip),
    );
  }
}
