import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../theme.dart';
import 'settings_style.dart';

/// 设置列表的搜索与筛选栏。横竖排共用输入框，缩窄窗口仍保留光标和输入法状态。
class SettingsListToolbar extends StatelessWidget {
  const SettingsListToolbar({
    super.key,
    required this.controller,
    required this.hint,
    required this.onChanged,
    this.trailing,
    this.fieldKey,
    this.focus,
  });

  final TextEditingController controller;
  final String hint;
  final ValueChanged<String> onChanged;
  final Widget? trailing;
  final Key? fieldKey;
  final FocusNode? focus;

  @override
  Widget build(BuildContext context) {
    final scale = MediaQuery.textScalerOf(context).scale(PB.fsSm) / PB.fsSm;
    final field = TextField(
      key: fieldKey,
      controller: controller,
      focusNode: focus,
      onChanged: onChanged,
      style: SettingsStyle.text(PB.fsBase),
      decoration: InputDecoration(
        isDense: true,
        prefixIcon: const Icon(LucideIcons.search, size: 16),
        hintText: hint,
        suffixIcon: controller.text.isEmpty
            ? null
            : IconButton(
                tooltip: L10n.s(context).t('conn.clearSearch'),
                icon: const Icon(LucideIcons.x, size: 16),
                onPressed: () {
                  controller.clear();
                  onChanged('');
                  focus?.requestFocus();
                },
              ),
      ),
    );
    return LayoutBuilder(
      builder: (context, box) {
        final wide = box.maxWidth >= 460 * scale;
        final width = wide
            ? (box.maxWidth * .48).clamp(205.0, 430.0)
            : box.maxWidth;
        return Flex(
          direction: wide ? Axis.horizontal : Axis.vertical,
          crossAxisAlignment: wide
              ? CrossAxisAlignment.center
              : CrossAxisAlignment.start,
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          mainAxisSize: MainAxisSize.max,
          spacing: 12,
          children: [
            SizedBox(width: width, child: field),
            if (trailing != null)
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxWidth: wide ? box.maxWidth - width - 12 : box.maxWidth,
                ),
                child: trailing,
              ),
          ],
        );
      },
    );
  }
}
