/// 有手机请求连接时，在电脑上弹窗让人点允许或拒绝。
library;

import 'dart:async';

import 'package:flutter/material.dart';

import '../app_state.dart';
import '../platform.dart';
import 'pair_request_dialog.dart';

/// 只在宿主端弹：手机端也收得到这条事件（同一条 WS），但它没有"允许"的权力，
/// 弹出来只会让用户以为可以在手机上批准。
class PairRequestPrompt {
  PairRequestPrompt(this._state, this._navigatorContext) {
    _state.addListener(_check);
  }

  final AppState _state;

  /// ★ 必须用 Navigator 的 context，不能用根 State 的 context：
  ///   根 widget 的 build 返回的就是 MaterialApp，它的 context 在 MaterialApp **之上**，
  ///   `showDialog(context: context)` 找不到 Navigator，直接抛异常 ——
  ///   表现就是"电脑端完全没有弹窗"，而服务端日志里一切正常。
  final BuildContext? Function() _navigatorContext;

  /// 已经弹过窗的请求 id —— 同一个请求不重复弹（状态会反复 notify）。
  final Set<String> _prompted = {};
  bool _open = false;
  bool _disposed = false;

  void dispose() {
    _disposed = true;
    _state.removeListener(_check);
  }

  Future<void> _check() async {
    if (_disposed || !isHostPlatform || _open) return;
    final next = _state.pairRequests
        .where((r) => !_prompted.contains(r.id))
        .toList();
    if (next.isEmpty) return;
    final request = next.first;
    final dialogContext = _navigatorContext();
    if (dialogContext == null) return; // 界面还没挂上（启动瞬间），下一个 notify 再来
    _prompted.add(request.id);
    _open = true;
    final epoch = _state.connectionEpoch;
    bool? allow;
    try {
      allow = await showDialog<bool>(
        context: dialogContext,
        barrierDismissible: false,
        builder: (_) => PairRequestDialog(
          request: request,
          verificationCode: _state.serverTlsCode6,
        ),
      );
    } finally {
      _open = false;
    }
    if (_disposed) return;
    if (allow != null) {
      await _state.answerPairRequest(request.id, approve: allow);
    } else if (epoch != _state.connectionEpoch) {
      _prompted.remove(request.id); // 换空间时弹窗被一起收掉了，请求还在就再问一次
    }
    // 队列里还有别的请求（比如两台手机同时点）：接着弹下一个
    if (!_disposed) unawaited(_check());
  }
}
