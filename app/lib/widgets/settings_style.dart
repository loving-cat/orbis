import 'package:flutter/material.dart';

import '../theme.dart';

/// 设置工作区的表面、文字和控件规格。只在设置页和相应编辑器内使用。
class SettingsStyle extends InheritedWidget {
  const SettingsStyle({
    super.key,
    required this.primary,
    this.refresh,
    required super.child,
  });

  final bool primary;
  final Widget? refresh;

  static bool inWorkspace(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<SettingsStyle>() != null;

  static SettingsStyle? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<SettingsStyle>();

  @override
  bool updateShouldNotify(SettingsStyle oldWidget) =>
      oldWidget.primary != primary || oldWidget.refresh != refresh;

  static Color get background =>
      isLightMode ? Colors.white : const Color(0xff111215);
  static Color get rail =>
      isLightMode ? const Color(0xfff6f7f9) : const Color(0xff191a1e);
  static Color get field =>
      isLightMode ? Colors.white : const Color(0xff1b1c20);
  static Color get selected =>
      isLightMode ? const Color(0xffe6e8ed) : const Color(0xff2a2b31);
  static Color get secondary =>
      isLightMode ? const Color(0xff636873) : const Color(0xffa5a8b2);
  static const radius = BorderRadius.all(Radius.circular(7));

  static TextStyle text(
    double size, {
    Color? color,
    FontWeight weight = FontWeight.w400,
    double height = 1.45,
  }) => TextStyle(
    fontSize: size,
    color: color ?? PB.textPrimary,
    fontWeight: weight,
    height: height,
    fontFamily: PB.fontFamily,
    fontFamilyFallback: PB.fontFallback,
  );

  static ThemeData theme(BuildContext context) {
    final base = Theme.of(context);
    final colors = PB.colors(context);
    final touch = MediaQuery.sizeOf(context).width < kTwoPaneMinWidth;
    OutlineInputBorder border(Color c) => OutlineInputBorder(
      borderRadius: radius,
      borderSide: BorderSide(color: c),
    );
    const shape = RoundedRectangleBorder(borderRadius: radius);
    final buttonLabel = text(13, weight: FontWeight.w500);
    final size = Size(32, touch ? 40 : 34);
    return base.copyWith(
      canvasColor: background,
      scaffoldBackgroundColor: background,
      dividerTheme: DividerThemeData(
        color: PB.borderTertiary,
        thickness: 1,
        space: 1,
      ),
      iconTheme: base.iconTheme.copyWith(size: 16, color: PB.textSecondary),
      textTheme: base.textTheme.copyWith(
        headlineSmall: text(
          24,
          weight: FontWeight.w600,
          height: 1.28,
        ).copyWith(letterSpacing: -.52),
        titleLarge: text(18, weight: FontWeight.w600),
        titleMedium: text(15, weight: FontWeight.w600),
        titleSmall: text(13.5, weight: FontWeight.w600),
        bodyMedium: text(13.5),
        bodySmall: text(12.5, color: secondary),
      ),
      iconButtonTheme: IconButtonThemeData(
        style: IconButton.styleFrom(
          shape: shape,
          foregroundColor: PB.textSecondary,
          minimumSize: Size.square(touch ? 40 : 32),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          visualDensity: VisualDensity.standard,
          padding: const EdgeInsets.all(7),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          foregroundColor: PB.textSecondary,
          shape: shape,
          textStyle: buttonLabel,
          minimumSize: size,
          visualDensity: VisualDensity.standard,
          tapTargetSize: touch
              ? MaterialTapTargetSize.padded
              : MaterialTapTargetSize.shrinkWrap,
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: PB.textPrimary,
          backgroundColor: field,
          side: BorderSide(color: PB.borderSecondary),
          shape: shape,
          textStyle: buttonLabel,
          minimumSize: size,
          visualDensity: VisualDensity.standard,
          tapTargetSize: touch
              ? MaterialTapTargetSize.padded
              : MaterialTapTargetSize.shrinkWrap,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: colors.accent,
          foregroundColor: colors.onAccent,
          shape: shape,
          textStyle: buttonLabel,
          minimumSize: size,
          visualDensity: VisualDensity.standard,
          tapTargetSize: touch
              ? MaterialTapTargetSize.padded
              : MaterialTapTargetSize.shrinkWrap,
          padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 7),
        ),
      ),
      inputDecorationTheme: base.inputDecorationTheme.copyWith(
        filled: true,
        fillColor: field,
        isDense: true,
        visualDensity: VisualDensity.standard,
        border: border(PB.borderSecondary),
        enabledBorder: border(PB.borderSecondary),
        focusedBorder: border(colors.accentBright),
        contentPadding: EdgeInsets.symmetric(
          horizontal: 12,
          vertical: touch ? 12 : 9,
        ),
        hintStyle: text(13, color: secondary),
        labelStyle: text(13, color: PB.textTertiary),
        prefixIconColor: secondary,
        suffixIconColor: secondary,
        prefixIconConstraints: BoxConstraints(
          minWidth: touch ? 40 : 36,
          minHeight: touch ? 40 : 34,
        ),
        suffixIconConstraints: BoxConstraints(
          minWidth: touch ? 40 : 36,
          minHeight: touch ? 40 : 34,
        ),
      ),
      switchTheme: SwitchThemeData(
        thumbColor: const WidgetStatePropertyAll(Colors.white),
        trackOutlineWidth: const WidgetStatePropertyAll(0),
        trackColor: WidgetStateProperty.resolveWith((states) {
          if (states.contains(WidgetState.disabled)) return PB.bgActive;
          if (states.contains(WidgetState.selected)) return colors.accent;
          return isLightMode
              ? const Color(0xffa0a5ae)
              : const Color(0xff4b4d56);
        }),
      ),
    );
  }
}

/// 保留原生 Switch 的键盘、辅助功能和手势，缩小桌面上轨道的视觉尺寸。
class SettingsToggle extends StatelessWidget {
  const SettingsToggle({
    super.key,
    required this.value,
    required this.onChanged,
  });
  final bool value;
  final ValueChanged<bool>? onChanged;
  @override
  Widget build(BuildContext context) {
    final touch = MediaQuery.sizeOf(context).width < kTwoPaneMinWidth;
    return SizedBox(
      width: touch ? 56 : 44,
      height: touch ? 46 : 36,
      child: FittedBox(
        fit: BoxFit.contain,
        child: Switch(
          value: value,
          onChanged: onChanged,
          materialTapTargetSize: MaterialTapTargetSize.padded,
        ),
      ),
    );
  }
}

/// 开关和标注形成一个语义节点。整行可以点，长说明用有限行宽显示。
class SettingsToggleRow extends StatelessWidget {
  const SettingsToggleRow({
    super.key,
    required this.title,
    required this.subtitle,
    required this.value,
    required this.onChanged,
  });
  final String title;
  final String subtitle;
  final bool value;
  final ValueChanged<bool>? onChanged;

  @override
  Widget build(BuildContext context) {
    final change = onChanged;
    return MergeSemantics(
      child: InkWell(
        borderRadius: SettingsStyle.radius,
        canRequestFocus: false,
        onTap: change == null ? null : () => change(!value),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 15),
          child: Row(
            children: [
              Expanded(
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 650),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          title,
                          style: SettingsStyle.text(
                            14,
                            weight: FontWeight.w500,
                          ),
                        ),
                        if (subtitle.isNotEmpty) ...[
                          const SizedBox(height: 4),
                          Text(
                            subtitle,
                            style: SettingsStyle.text(
                              12.5,
                              color: SettingsStyle.secondary,
                              height: 1.6,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 24),
              SettingsToggle(value: value, onChanged: change),
            ],
          ),
        ),
      ),
    );
  }
}

/// 属性、编辑字段和行内操作共用同一条左对齐线。
class SettingsProperty extends StatelessWidget {
  const SettingsProperty({
    super.key,
    required this.label,
    required this.child,
    this.description,
    this.actions = const [],
    this.vertical = 13,
  });

  final String label;
  final Widget child;
  final String? description;
  final List<Widget> actions;
  final double vertical;

  @override
  Widget build(BuildContext context) => Padding(
    padding: EdgeInsets.symmetric(vertical: vertical),
    child: LayoutBuilder(
      builder: (context, box) {
        final wide =
            box.maxWidth >= 445 &&
            MediaQuery.textScalerOf(context).scale(13) < 18;
        final title = Text(
          label,
          style: SettingsStyle.text(
            13.5,
            weight: FontWeight.w500,
            color: PB.textSecondary,
          ),
        );
        final value = Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            child,
            if (description != null) ...[
              const SizedBox(height: 5),
              Text(
                description!,
                style: SettingsStyle.text(12.5, color: SettingsStyle.secondary),
              ),
            ],
          ],
        );
        final side = Wrap(
          spacing: 8,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: actions,
        );
        final beside = wide && box.maxWidth >= 780 && actions.isNotEmpty;
        final details = Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            value,
            if (!beside && actions.isNotEmpty) ...[
              const SizedBox(height: 10),
              side,
            ],
          ],
        );
        // 单列与双列只改变同一棵树的方向，保留输入焦点和选区。
        return Flex(
          direction: wide ? Axis.horizontal : Axis.vertical,
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          spacing: wide ? 0 : 6,
          children: [
            SizedBox(
              width: wide
                  ? (box.maxWidth * .22).clamp(134.0, 198.0)
                  : box.maxWidth,
              child: title,
            ),
            Flexible(
              flex: wide ? 1 : 0,
              fit: FlexFit.loose,
              child: SizedBox(width: double.infinity, child: details),
            ),
            if (beside) ...[
              const SizedBox(width: 18),
              ConstrainedBox(
                constraints: BoxConstraints(maxWidth: box.maxWidth * .41),
                child: side,
              ),
            ],
          ],
        );
      },
    ),
  );
}
