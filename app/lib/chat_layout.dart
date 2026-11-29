import 'dart:math' as math;

import 'theme.dart';

/// 聊天栏宽度超过这个值就进入「宽屏」：内容列按比例扩展、左右均分留白。
const double kChatWideBreakpoint = 920;

/// 宽屏下内容列的最小舒适宽度（比 [kChatContentMax] 小，留给大屏呼吸空间）。
const double kChatWideContentMin = 880;

/// 右侧避让锚点轨的最小留白（滑轨 18px + 余量）。
const double kChatRightRailPad = 24;

/// 一栏聊天区域按宽度算出的统一布局参数。
///
/// 消息列表与输入框共用同一份 —— 否则宽屏下输入框会比正文宽一截，
/// 看起来像「输入框没对齐内容列」。
class ChatLayout {
  const ChatLayout({
    required this.colW,
    required this.contentW,
    required this.sidePad,
    required this.rightPad,
  });

  /// 这一栏可用的总宽度。
  final double colW;

  /// 正文内容列宽。
  final double contentW;

  /// 左侧留白（窄栏 = 最小边距；宽屏 = 居中后的两侧留白）。
  final double sidePad;

  /// 右侧留白（窄栏固定 24 避开锚点轨；宽屏与左侧同宽）。
  final double rightPad;

  /// Bot 气泡最大宽度：内容列的 85%，桌面端封顶 960。
  double get botBubbleMax => math.min(contentW * 0.85, 960.0);

  /// 用户气泡最大宽度：内容列的 72%，封顶 720（右对齐、比 Bot 窄一档）。
  double get userBubbleMax => math.min(contentW * 0.72, 720.0);
}

/// 按聊天栏宽度计算布局参数。
///
/// - `colW <= 920`：内容吃满可用宽度，左 [kChatSidePad]、右 24（避开锚点轨）；
/// - `colW > 920`：内容列 = `colW * 0.78`，限制在 `[kChatWideContentMin, kChatContentMax]`，
///   左右均匀居中，右侧不小于 24。
ChatLayout chatLayoutFor(double colW) {
  final width = math.max(0.0, colW);
  if (width <= kChatWideBreakpoint) {
    const side = kChatSidePad;
    const right = kChatRightRailPad;
    return ChatLayout(
      colW: width,
      contentW: math.max(0.0, width - side - right),
      sidePad: side,
      rightPad: right,
    );
  }
  final content = (width * 0.78).clamp(kChatWideContentMin, kChatContentMax);
  final side = (width - content) / 2;
  final right = math.max(side, kChatRightRailPad);
  // 920~928 这段：sidePad 还不到 24，右侧必须保底 24 —— 此时按公式算出的
  // 内容列会比实际可用宽度多几个像素，收一下避免横向溢出。
  final fitted = math.max(0.0, width - side - right);
  return ChatLayout(
    colW: width,
    contentW: math.min(content, fitted),
    sidePad: side,
    rightPad: right,
  );
}
