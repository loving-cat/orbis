import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../theme.dart';
import 'settings_style.dart';

/// 设置区块的公共表面。让 ListTile 和 InkWell 直接画在面板上。
class SettingsPanel extends StatelessWidget {
  const SettingsPanel({super.key, required this.child, this.padding});

  final Widget child;
  final EdgeInsetsGeometry? padding;

  static Color get surface =>
      isLightMode ? PB.bgElevated : const Color(0xFF19191D);

  @override
  Widget build(BuildContext context) {
    final flat = SettingsStyle.inWorkspace(context);
    return Material(
      type: flat ? MaterialType.transparency : MaterialType.canvas,
      color: flat ? null : surface,
      borderRadius: flat ? null : BorderRadius.circular(10),
      child: Container(
        width: double.infinity,
        padding: padding ?? (flat ? EdgeInsets.zero : const EdgeInsets.all(18)),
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
    this.secondary = false,
  });

  final IconData icon;
  final String title;
  final String? subtitle;
  final List<Widget> actions;
  final Color? color;
  final bool secondary;

  @override
  Widget build(BuildContext context) {
    final workspace = SettingsStyle.maybeOf(context);
    final primary = workspace?.primary == true && !secondary;
    final standalone = workspace == null;
    final refresh = primary ? workspace?.refresh : null;
    final large = MediaQuery.sizeOf(context).width >= kTwoPaneMinWidth;
    final style = SettingsStyle.text(
      primary ? (large ? 24 : 20) : 16,
      weight: FontWeight.w600,
      height: 1.3,
    ).copyWith(letterSpacing: primary ? -.4 : 0);
    final name = Semantics(
      header: true,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (standalone) ...[
            Icon(icon, size: 17, color: color ?? PB.textSecondary),
            const SizedBox(width: 9),
          ],
          Flexible(child: Text(title, style: style)),
        ],
      ),
    );
    return Padding(
      padding: EdgeInsets.only(bottom: primary ? 8 : 0),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (refresh != null && (!large || actions.isEmpty)) ...[
            Row(
              children: [
                Expanded(
                  child: Align(alignment: Alignment.centerLeft, child: name),
                ),
                const SizedBox(width: 8),
                refresh,
              ],
            ),
            if (actions.isNotEmpty) ...[
              const SizedBox(height: 10),
              Wrap(spacing: 8, runSpacing: 8, children: actions),
            ],
          ] else if (actions.isEmpty)
            name
          else
            SizedBox(
              width: double.infinity,
              child: Wrap(
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                spacing: 14,
                runSpacing: 10,
                children: [
                  name,
                  Wrap(
                    crossAxisAlignment: WrapCrossAlignment.center,
                    spacing: 8,
                    runSpacing: 8,
                    children: [...actions, ?refresh],
                  ),
                ],
              ),
            ),
          if (subtitle != null && subtitle!.trim().isNotEmpty) ...[
            const SizedBox(height: 7),
            Text(
              subtitle!,
              style: SettingsStyle.text(
                13,
                color: SettingsStyle.secondary,
                height: 1.55,
              ),
            ),
          ],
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
        padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 7),
        minimumSize: Size(
          34,
          MediaQuery.sizeOf(context).width < kTwoPaneMinWidth ? 40 : 33,
        ),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        visualDensity: VisualDensity.standard,
        foregroundColor: primary ? colors.onAccent : PB.textSecondary,
        backgroundColor: primary ? colors.accent : SettingsStyle.field,
        shape: const RoundedRectangleBorder(borderRadius: SettingsStyle.radius),
        side: primary ? null : BorderSide(color: PB.borderSecondary),
        textStyle: const TextStyle(
          fontSize: PB.fsBase,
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
    final foreground = selected ? PB.textPrimary : PB.textTertiary;
    const radius = SettingsStyle.radius;
    final chip = Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
      decoration: BoxDecoration(
        color: selected ? SettingsStyle.selected : Colors.transparent,
        border: Border.all(
          color: onTap == null ? PB.borderSecondary : Colors.transparent,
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
              style: SettingsStyle.text(
                PB.fsSm,
                weight: selected ? FontWeight.w600 : FontWeight.w500,
                color: foreground,
              ),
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
