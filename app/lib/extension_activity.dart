// 扩展清单与应用通知之间的接线。业务状态只由 ExtensionsController 判定。
part of 'app_state.dart';

extension ExtensionActivity on AppState {
  // 本机看门狗和本机令牌轮换都会重建 Api。保留同一数据目录下的编辑会话。
  // 远程换服按新的连接处理，即使先前使用过同一地址。
  Object? _extensionIdentity(Api? client) {
    if (client == null) return null;
    if (!localMode) return Object();
    return (client.baseUrl, normalizeDataDir(serverDataDir), localNeedsToken ? client.token : null);
  }

  void _onExtensionsChanged() {
    // 页面首次加载可能发生在 build 期间。
    if (!_disposed) scheduleMicrotask(_notify);
  }

  void _extensionHello(Map<String, dynamic> event) {
    final caps = event['capabilities'];
    extensions.setSupported(caps is Map && caps['extensions'] == true);
    // 断线期间的变化在这里补齐。列表带着等待清单和运行状态，不必为它再拉一整份 /api/state。
    unawaited(extensions.refresh());
  }

  void _onExtensionEvent(Map<String, dynamic> event) {
    if (!extensions.supported) return;
    extensions.applyEvent(event);
    if (event['t'] != 'extension.action') return;
    final room = rooms.where((r) => r.id == event['roomId']).firstOrNull;
    final unread = event['unreadCount'];
    if (room == null || unread is! int || unread < 0) return;
    room.unreadCount = foreground && activeRoomId == room.id ? 0 : unread;
    room.unread = room.unreadCount > 0;
  }

  void _onExtensionNotice(ExtensionNotice notice) {
    if (_disposed || !extensions.supported) return;
    final strings = notificationStrings?.call() ?? AppStrings(AppLanguage.zh);
    final name = notice.name.isEmpty ? notice.extensionId : notice.name;
    final body = strings.tf('extensionEvent.${notice.kind}', {'count': notice.count});
    final room = notice.roomId;
    final route = spaceRoute(_spaceId, extensionNotificationRoute(notice.extensionId, room));
    if (foreground || isHostPlatform) {
      activeMobileAlert.value = MobileAlert(
        id: 'extension:${notice.extensionId}', roomId: route, title: name, body: body,
        urgent: notice.highPriority, at: DateTime.now(),
      );
    } else {
      unawaited(Notifier.show(title: name, body: body, roomId: route, urgent: notice.highPriority));
    }
  }

  String extensionNotificationRoute(String id, String? roomId) =>
      'extension:${_serviceIdentity.hashCode}:$id:${roomId ?? ''}';

  void _openExtensionNotification(String route) {
    final parts = route.split(':');
    if (parts.length != 4 || parts[1] != '${_serviceIdentity.hashCode}' || !extensions.supported) return;
    final id = parts[2];
    if (!validExtensionId(id)) return;
    final room = parts[3];
    if (room.isNotEmpty && rooms.any((r) => r.id == room && !r.hidden)) {
      requestRoom(room);
    } else {
      onOpenExtension?.call(id);
    }
  }

  /// 新服务端的正文包含发给旧版 App 的升级说明。新版列表只显示台账状态与摘要。
  String extensionPreview(Msg message, AppStrings strings) {
    final meta = message.meta;
    if (!extensions.supported || meta == null || message.authorType != 'system' ||
        meta['extensionActionId'] is! String) return message.text;
    final action = ExtensionAction.fromJson(meta);
    if (!action.valid) return message.text;
    final status = action.status == 'unknown' ? (action.needsUser ? 'manual' : 'checking') : action.status;
    final summary = action.summary.isEmpty ? action.title : action.summary;
    return [strings.t('extensionCard.$status'), if (summary.isNotEmpty) summary].join(' · ');
  }
}
