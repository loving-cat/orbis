import 'dart:async';

import 'package:flutter/widgets.dart';

/// 手机端 / 桌面端的「可见性」口径（与服务端 `ws-presence.js` 配对）。
///
/// ## 为什么不能复用 `foreground`
///
/// `foreground` 是**通知语义**：桌面端失焦（inactive）就该算"不在前台"，
/// 因为这时候要弹系统通知。但同一个口径拿来决定「要不要继续收流式增量」就错了 ——
/// 用户在另一个窗口里打字，桌面端的对话还在屏幕上看得到，掐掉 delta 等于让他看静止画面。
///
/// 所以这里单独一份**可见性**口径：
///   · 手机：`resumed` 才算可见（paused / hidden / detached 一律不可见）；
///   · 桌面：窗口显示且未最小化、没藏进托盘就可见 —— **失焦（inactive）仍算可见**。
bool mobileVisibleFor(AppLifecycleState state) => state == AppLifecycleState.resumed;

/// 桌面端的可见性：隐藏到托盘 / 最小化 / 系统把窗口藏起来都算不可见。
bool desktopVisibleFor({
  required AppLifecycleState lifecycle,
  required bool minimized,
  required bool hiddenInTray,
}) {
  if (hiddenInTray || minimized) return false;
  if (lifecycle == AppLifecycleState.hidden) return false;
  if (lifecycle == AppLifecycleState.paused) return false;
  if (lifecycle == AppLifecycleState.detached) return false;
  return true;
}

/// 按平台选口径（手机上窗口概念不存在，直接看 lifecycle）。
bool visibleForPlatform({
  required bool mobile,
  required AppLifecycleState lifecycle,
  bool minimized = false,
  bool hiddenInTray = false,
}) => mobile
    ? mobileVisibleFor(lifecycle)
    : desktopVisibleFor(lifecycle: lifecycle, minimized: minimized, hiddenInTray: hiddenInTray);

/// 服务端到底认不认 `presence` 这条命令。
///
/// ★ 为什么必须问一句再发：≤2.1.3 的老服务端没有这条命令，收到就是
/// `unknown command: presence` —— 用户那边弹一个错误框，而我们只是想省流。
/// 新版服务端在 hello 里声明 `capabilities: { presence: true }`；
/// 没有这个字段（老服务端）就当**不支持**，一个字节都别发。
bool serverSupportsPresence(Map<String, dynamic> hello) =>
    (hello['capabilities'] as Map?)?['presence'] == true;

/// 把「我在前台吗 / 正在看哪个房间」上报给服务端。
///
/// 服务端据此决定流式增量（`msg.delta` / `msg.steps`）对不对这台设备发：
/// 后台 = 一条都不发，前台看别的房间 = 只发那一个房间。
///
/// 三条纪律：
///   1. **去抖 250ms**：手机切前后台、连续切房间时不要发一串 presence；
///      内容没变就一个字节都不发（心跳式上报只会白烧电量）。
///   2. **hello 后强制补发一次**：重连之后服务端那边的 presence 是空的，
///      不补发就会退回"老客户端"行为（全量推流），省流白做。
///   3. **切到可见 / 切进某房间时可以要求补拉**：后台期间服务端没给 delta，
///      界面上的 `streaming` 消息可能已经和服务端不一致了 —— 由 `onActivate`
///      回调让 AppState 决定要不要 `loadMessages(force: true)`（它才知道本地状态）。
class PresenceReporter {
  PresenceReporter({
    required this.send,
    this.onActivate,
    this.debounce = const Duration(milliseconds: 250),
    // ★ 重连要接着上一次的状态：新实例默认 visible=true / roomId=null 的话，
    //   后台重连后 hello 补发会把"后台"错报成"前台"，整场后台又白烧流量。
    //   初始化这两个字段**不触发** onActivate（重连不是"刚变可见"）。
    bool initialVisible = true,
    String? initialRoomId,
    // ★ hello 之前该不该发：真连上之前我们并不知道对端是老服务端还是新的。
    //   默认 true 保持既有单测零破坏；AppState 里显式传 false ——
    //   「收到 hello 之后再决定」，绝不先偷发一帧。
    bool initialSupported = true,
  })  : _supported = initialSupported,
        _visible = initialVisible,
        _roomId = initialRoomId;

  /// 真正发一帧的命令通道（通常是 `channel.sink.add(jsonEncode(payload))`）。
  final void Function(Map<String, dynamic> payload) send;

  /// 「刚刚变得可见」或「刚切到某个房间」时回调，参数是当前房间（可能为 null）。
  final void Function(String? roomId)? onActivate;

  /// 去抖窗口。
  final Duration debounce;

  /// 对端是否支持 presence（见 [serverSupportsPresence]）。
  bool _supported;
  bool _visible;
  String? _roomId;
  Map<String, dynamic>? _lastSent;
  Timer? _timer;

  bool get visible => _visible;
  String? get roomId => _roomId;

  /// 当前应该上报的载荷（`roomId` 只在可见时才报，后台一律 null）。
  Map<String, dynamic> payload() => <String, dynamic>{
        't': 'presence',
        'visible': _visible,
        'roomId': _visible ? _roomId : null,
      };

  void setVisible(bool value) {
    if (value == _visible) return;
    _visible = value;
    if (value && _supported) onActivate?.call(_roomId);
    _emit();
  }

  void setRoom(String? id) {
    if (id == _roomId) return;
    _roomId = id;
    if (_supported && _visible && id != null) onActivate?.call(id);
    _emit();
  }

  /// 连接建立 / 重连（hello）：服务端手里的 presence 是空的，强制补发一次。
  ///
  /// 传入 hello 就顺带判定对端能力：老服务端不认这条命令，发了只是弹窗。
  void onHello([Map<String, dynamic>? hello]) {
    if (hello != null) _supported = serverSupportsPresence(hello);
    if (!_supported) {
      _timer?.cancel();
      _timer = null;
      _lastSent = null;
      return;
    }
    _lastSent = null;
    _flush();
  }

  void dispose() {
    _timer?.cancel();
    _timer = null;
  }

  void _emit() {
    if (!_supported) return;
    _timer?.cancel();
    if (debounce <= Duration.zero) {
      _flush();
      return;
    }
    _timer = Timer(debounce, _flush);
  }

  void _flush() {
    _timer?.cancel();
    _timer = null;
    if (!_supported) return;
    final next = payload();
    final last = _lastSent;
    if (last != null && last['visible'] == next['visible'] && last['roomId'] == next['roomId']) {
      return; // 内容没变：一个字节都不发
    }
    _lastSent = next;
    send(next);
  }
}
