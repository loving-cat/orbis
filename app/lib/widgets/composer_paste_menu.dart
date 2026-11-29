import 'package:flutter/material.dart';

/// 输入框右键 / 长按菜单：始终给一个「粘贴」，并统一走支持粘图的回调。
///
/// 为什么不能直接用 Flutter 默认的那一套：
///   · 输入框为空、或剪贴板里是**截图**（没有文本）时，默认菜单会干脆
///     不显示 paste —— 桌面用户右键就粘不了图；
///   · 默认 paste 只把文本塞进输入框，不走应用自己的「有图就发图」逻辑。
///
/// 规则：
///   · 已有 paste 项 → 换成我们的回调（保留它在原来位置）；
///   · 没有 → 插在「复制」后面；没有复制就放首位（空输入框的情况）。
List<ContextMenuButtonItem> composerMenuItemsWithPaste(
  List<ContextMenuButtonItem> base,
  VoidCallback onPaste,
) {
  final items = <ContextMenuButtonItem>[...base];
  final paste = ContextMenuButtonItem(
    type: ContextMenuButtonType.paste,
    onPressed: onPaste,
  );
  final at = items.indexWhere(
    (item) => item.type == ContextMenuButtonType.paste,
  );
  if (at >= 0) {
    items[at] = paste;
    return items;
  }
  final copyAt = items.indexWhere(
    (item) => item.type == ContextMenuButtonType.copy,
  );
  items.insert(copyAt >= 0 ? copyAt + 1 : 0, paste);
  return items;
}
