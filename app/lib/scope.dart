import 'package:flutter/material.dart';

import 'app_state.dart';
import 'models.dart';
import 'text_utils.dart';

/// 用 InheritedNotifier 把 AppState 发给整棵树，避免引 provider 依赖。
///
/// [active] = false 时整个子树进入「保活但冻结」状态：
///   · 不再监听 AppState（别的房间流式输出/来消息 → 这里 0 rebuild）
///   · `updateShouldNotify` 恒为 false（依赖它的子孙也不会 rebuild）
///   · Ticker / 焦点 / 指针由外层的 TickerMode / ExcludeFocus / IgnorePointer 管
/// 切回 true 时重新挂上监听并通知依赖一次，读到的就是隐藏期间的新消息。
class AppScope extends InheritedNotifier<AppState> {
  const AppScope({
    super.key,
    required AppState state,
    required super.child,
    this.active = true,
  }) : super(notifier: state);

  /// false = 这个子树被保活但隐藏（HomeShell 的房间 LRU 栈）。
  final bool active;

  @override
  bool updateShouldNotify(covariant InheritedNotifier<AppState> oldWidget) {
    if (!active) return false;
    // 从冻结切回活跃：必须广播一次，把隐藏期间累积的消息同步给界面
    if (oldWidget is AppScope && !oldWidget.active) return true;
    return super.updateShouldNotify(oldWidget);
  }

  @override
  InheritedElement createElement() => _AppScopeElement(this);

  static AppState of(BuildContext context) {
    final scope = context.dependOnInheritedWidgetOfExactType<AppScope>();
    assert(scope != null, 'AppScope 未挂载');
    return scope!.notifier!;
  }

  /// 只读取、不订阅（在回调里用）
  static AppState read(BuildContext context) {
    final scope = context.getInheritedWidgetOfExactType<AppScope>();
    return scope!.notifier!;
  }

  /// 拿不到就返回 null（可复用的展示组件用这个：单测里常常不挂 AppScope）。
  static AppState? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<AppScope>()?.notifier;
}

/// `InheritedNotifier` 的元素实现，但**按 [AppScope.active] 决定要不要监听**。
///
/// 框架自带的 `_InheritedNotifierElement` 无条件订阅 notifier，隐藏房间也会
/// 被一条消息 markNeedsBuild 一次 —— 4 个房间同时保活时，就是 4 次无用重建。
class _AppScopeElement extends InheritedElement {
  _AppScopeElement(super.widget) {
    _syncListener();
  }

  AppScope get _scope => widget as AppScope;
  AppState? _listened;
  bool _dirty = false;

  void _syncListener() {
    final next = _scope.active ? _scope.notifier : null;
    if (identical(next, _listened)) return;
    _listened?.removeListener(_handleUpdate);
    _listened = next;
    _listened?.addListener(_handleUpdate);
  }

  @override
  void update(covariant AppScope newWidget) {
    super.update(newWidget);
    _syncListener();
  }

  @override
  Widget build() {
    if (_dirty) notifyClients(widget as InheritedWidget);
    return super.build();
  }

  void _handleUpdate() {
    _dirty = true;
    markNeedsBuild();
  }

  @override
  void notifyClients(InheritedWidget oldWidget) {
    super.notifyClients(oldWidget);
    _dirty = false;
  }

  @override
  void unmount() {
    _listened?.removeListener(_handleUpdate);
    _listened = null;
    super.unmount();
  }
}

/// 从任何地方请求"切到某个会话"（点 @提及 / 点引用气泡 / 点通知都走这里）。
///
/// 具体怎么切由 HomeShell 决定：宽屏切左侧选中项，窄屏 push 一个新页面。
/// 调用方不需要知道现在是哪种布局，也不需要自己 push —— 所以这里只发一个请求。
///
/// ★ 别改回 openRoom：分栏布局的选中项是 HomeShell 的本地状态，
///   openRoom 只是记一个"正在看哪个房间"，切不动界面（点了没反应就是这么来的）。
void requestRoom(BuildContext context, String roomId) {
  if (roomId.isEmpty) return;
  AppScope.read(context).requestRoom(roomId);
}

String formatTime(int millis) {
  if (millis <= 0) return '';
  final dt = DateTime.fromMillisecondsSinceEpoch(millis);
  final now = DateTime.now();
  final hm =
      '${dt.hour.toString().padLeft(2, '0')}:${dt.minute.toString().padLeft(2, '0')}';
  if (dt.year == now.year && dt.month == now.month && dt.day == now.day)
    return hm;
  return '${dt.month}/${dt.day} $hm';
}

String shortText(String text, int max) {
  final flat = text.replaceAll('\n', ' ').trim();
  // ★ 走 truncate：它按字素簇切，emoji 不会被劈成孤立代理
  return truncate(flat, max);
}

/// `provider/model-id` → `model-id`
String shortModel(String? slug) {
  if (slug == null || slug.isEmpty) return '';
  final parts = slug.split('/');
  return parts.last;
}

class StatusDot extends StatelessWidget {
  const StatusDot({super.key, required this.state});

  final LinkState state;

  @override
  Widget build(BuildContext context) {
    final (color, label) = switch (state) {
      LinkState.online => (Colors.greenAccent, '在线'),
      LinkState.connecting => (Colors.amberAccent, '连接中'),
      LinkState.offline => (Colors.redAccent, '离线'),
    };
    return Tooltip(
      message: label,
      child: Container(
        width: 9,
        height: 9,
        decoration: BoxDecoration(
          color: color,
          shape: BoxShape.circle,
          boxShadow: [
            BoxShadow(color: color.withValues(alpha: 0.6), blurRadius: 6),
          ],
        ),
      ),
    );
  }
}
