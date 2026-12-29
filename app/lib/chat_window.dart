/// 聊天列表现在挂着哪一段。
///
/// 第一次打开只挂末尾 30 条，往上翻再一批一批往前扩。更早的消息接进来时，
/// 起点跟着原来那条消息走，不跟下标走，看着的内容不动。
library;

import 'dart:math' as math;

import 'package:flutter/rendering.dart' show RenderProxyBox;
import 'package:flutter/widgets.dart';

import 'chat_layout.dart';
import 'models.dart';
import 'progress_messages.dart';

/// 「还在思考」的纯空占位：活着、没正文、没附件、没报错。
///
/// 不进可见列表：它不画东西，却占着一个位置，并发流式时顺序一变，
/// 整块就会重排、重播入场动画。思考状态由左下角的 ActivityMonitor 显示。
bool isGhostThinkingPlaceholder(Msg m) =>
    m.isLive &&
    m.text.trim().isEmpty &&
    m.attachments.isEmpty &&
    (m.error ?? '').isEmpty;

/// 列表显示顺序：过滤掉纯思考空占位，其余保持原序。
List<Msg> displayOrderMsgs(List<Msg> msgs) =>
    msgs.where((m) => !isGhostThinkingPlaceholder(m)).toList(growable: false);

class ChatWindow {
  static const _tail = 30;

  /// 一次往前挂多少条
  static const batch = 40;

  /// 要画的全部消息，和其中的进展分组（键是组里第一条的下标）
  List<Msg> display = const [];
  Map<int, List<Msg>> progressGroups = const {};

  /// 从 [display] 的第几条开始挂，0 = 全挂
  int start = 0;

  /// 每条量到的高度，没量过的按字数估
  final heights = <String, double>{};

  Map<Key, int> _indexOf = const {};
  int? _signature;
  bool _placed = false;
  double? _width;

  /// 每次 build 调用，内容没变就沿用上一次的。
  /// 返回 true = 前面接进了内容，排版时要把偏移补上。
  bool update(List<Msg> messages) {
    final signature = _signatureOf(messages);
    if (signature == _signature) return false;
    _signature = signature;
    final first = display.elementAtOrNull(start)?.id;
    // 上下文压缩的提示条不进对话：用户读消息时不该被「省下 62k」打断，信息在顶栏胶囊里。
    display = displayOrderMsgs(messages).where((m) => !m.isCompact).toList();
    progressGroups = groupProgressMessages(display);
    _indexOf = {
      for (var i = 0; i < display.length; i++)
        if (!display[i].isProgress)
          ValueKey(display[i].id): i
        else if (progressGroups[i] != null)
          ValueKey('progress-${display[i].id}'): i,
    };
    if (display.isEmpty) {
      _placed = false;
      start = 0;
      return false;
    }
    if (!_placed) {
      _placed = true;
      start = display.length > 40 ? display.length - _tail : 0;
      return false;
    }
    final at = display.indexWhere((m) => m.id == first);
    if (at < 0) {
      // 原来那条不在了（换会话、清空重来）：至少保证末尾 30 条在窗口里
      start = math.min(start, math.max(0, display.length - _tail));
      return false;
    }
    // 本来就翻到顶了，接进来的顺手挂上一批
    final grown = start == 0 && at > 0;
    start = grown ? math.max(0, at - batch) : at;
    return grown;
  }

  /// 往前多挂一批。
  void expand() => start = math.max(0, start - batch);

  /// 从这条开始挂；画不出这条返回 false。
  bool showFrom(String id) {
    final at = display.indexWhere((m) => m.id == id);
    if (at < 0) return false;
    start = at;
    return true;
  }

  /// 下次重新从末尾开始挂。
  void reset() {
    _placed = false;
    _signature = null;
  }

  /// 栏宽变了，量过的高度就不准了。
  void fit(double width) {
    if (_width != null && (_width! - width).abs() > 8) heights.clear();
    _width = width;
  }

  double extentAt(int index) {
    final msg = display[index];
    if (msg.isLive && msg.text.trim().isEmpty) return 0;
    if (msg.isProgress) {
      return progressGroups[index] == null ? 0 : heights['progress-${msg.id}'] ?? 38;
    }
    final measured = heights[msg.id];
    if (measured != null && measured > 0) return measured;

    final bubbleW = math.max(180.0, chatLayoutFor(_width ?? 0).botBubbleMax);
    final charsPerLine = math.max(18, (bubbleW / 13.5).floor());
    var lines = 0;
    var lineLen = 0;
    for (final unit in msg.text.codeUnits) {
      if (unit == 0x0A) {
        lines += math.max(1, (lineLen / charsPerLine).ceil());
        lineLen = 0;
      } else {
        lineLen++;
      }
    }
    if (msg.text.isNotEmpty) lines += math.max(1, (lineLen / charsPerLine).ceil());

    var h = 28.0 + lines * 21.0;
    if (msg.attachments.isNotEmpty) h += msg.attachments.length * 68.0;
    if (msg.steps.isNotEmpty) h += 36.0;
    if (msg.isConfirmation || msg.isApproval || msg.isAsk) h += 130.0;

    final prev = index > 0 ? display[index - 1] : null;
    final newAuthor =
        prev == null ||
        prev.authorId != msg.authorId ||
        prev.authorType != msg.authorType ||
        (msg.createdAt - prev.createdAt) > 5 * 60 * 1000;
    return newAuthor ? h + 24 : h;
  }

  /// 会影响画面的字段压成一个滚动哈希。每次 build 都要跑，不拼字符串。
  static int _signatureOf(List<Msg> messages) {
    var hash = messages.length;
    void mix(int value) => hash = 0x1fffffff & (hash * 31 + value);
    for (final msg in messages) {
      mix(msg.id.hashCode);
      mix(msg.status.hashCode);
      mix(msg.text.length);
      mix(msg.attachments.length);
      mix(msg.steps.length);
      mix(msg.isCompact ? 1 : 0);
      mix(msg.isProgress ? 1 : 0);
      mix(msg.reactions.length);
      for (final entry in msg.reactions.entries) {
        mix(entry.key.hashCode);
        mix(entry.value.length);
      }
    }
    return hash;
  }
}

/// 把 [ChatWindow] 里挂着的消息交给列表。[top] 是最上面那一行（可以没有），[row] 按 display 的下标画。
///
/// 没排过版的用估算高度算总长，懒加载滑过长短悬殊的消息时滚动条不乱跳。
class ChatRowsDelegate extends SliverChildBuilderDelegate {
  ChatRowsDelegate(this.window, {this.top, required Widget Function(BuildContext context, int index) row})
    : super(
        (context, i) => top != null && i == 0 ? top : row(context, i + window.start - (top == null ? 0 : 1)),
        childCount: window.display.length - window.start + (top == null ? 0 : 1),
        findChildIndexCallback: (key) {
          if (top != null && key == top.key) return 0;
          final index = window._indexOf[key];
          return index == null || index < window.start ? null : index - window.start + (top == null ? 0 : 1);
        },
      );

  final ChatWindow window;
  final Widget? top;

  @override
  double? estimateMaxScrollOffset(
    int firstIndex,
    int lastIndex,
    double leadingScrollOffset,
    double trailingScrollOffset,
  ) {
    var remaining = 0.0;
    for (var i = lastIndex + window.start + (top == null ? 1 : 0); i < window.display.length; i++) {
      remaining += window.extentAt(i);
    }
    final minAllowed = trailingScrollOffset - math.min(0.0, leadingScrollOffset);
    return math.max(minAllowed, trailingScrollOffset + remaining);
  }
}

/// 排版后记下这一条的真实高度，不引起重建。
class HeightRecorder extends SingleChildRenderObjectWidget {
  const HeightRecorder({super.key, required this.id, required this.store, required super.child});

  final String id;
  final Map<String, double> store;

  @override
  RenderObject createRenderObject(BuildContext context) => RenderHeightRecorder(id, store);

  @override
  void updateRenderObject(BuildContext context, covariant RenderHeightRecorder renderObject) {
    renderObject
      ..id = id
      ..store = store;
  }
}

class RenderHeightRecorder extends RenderProxyBox {
  RenderHeightRecorder(this.id, this.store);

  String id;
  Map<String, double> store;

  @override
  void performLayout() {
    super.performLayout();
    store[id] = size.height;
  }
}
