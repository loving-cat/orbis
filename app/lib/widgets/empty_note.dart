import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../theme.dart';

/// 列表里什么都没有时，中间那块图标加两行字。
class EmptyNote extends StatelessWidget {
  const EmptyNote({super.key, required this.title, required this.hint});

  final String title;
  final String hint;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 110),
    child: Column(
      children: [
        Container(
          width: 64,
          height: 64,
          decoration: BoxDecoration(
            color: PB.bgBubble,
            borderRadius: BorderRadius.circular(20),
            border: Border.all(color: PB.borderTertiary),
          ),
          child: Icon(LucideIcons.sparkles, size: 26, color: PB.textQuaternary),
        ),
        const SizedBox(height: 18),
        Text(
          title,
          style: TextStyle(color: PB.textSecondary, fontSize: PB.fsSm, fontWeight: FontWeight.w500),
        ),
        const SizedBox(height: 6),
        Text(hint, style: TextStyle(color: PB.textQuaternary, fontSize: PB.fsXs)),
      ],
    ),
  );
}
