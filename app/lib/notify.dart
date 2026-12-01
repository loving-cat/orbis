import 'dart:io' show Platform;

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_local_notifications/flutter_local_notifications.dart';

import 'text_utils.dart';

/// 本地通知：机器人干完活时推给你，不用一直盯着 App。
///
/// 不走 FCM（国内不稳），靠常驻前台服务保住 WebSocket，收到消息自己弹通知。
class Notifier {
  static final FlutterLocalNotificationsPlugin _plugin =
      FlutterLocalNotificationsPlugin();
  static bool _ready = false;
  static void Function(String? roomId)? onTap;

  static bool get _supported =>
      !kIsWeb && (Platform.isAndroid || Platform.isIOS);

  static Future<void> init() async {
    if (_ready || !_supported) return;
    try {
      const android = AndroidInitializationSettings('@mipmap/ic_launcher');
      const ios = DarwinInitializationSettings();
      await _plugin.initialize(
        const InitializationSettings(android: android, iOS: ios),
        onDidReceiveNotificationResponse: (response) =>
            onTap?.call(response.payload),
      );

      if (Platform.isAndroid) {
        final android = _plugin
            .resolvePlatformSpecificImplementation<
              AndroidFlutterLocalNotificationsPlugin
            >();
        await android?.requestNotificationsPermission();
      }
      _ready = true;
    } catch (_) {
      // 通知不可用不该影响主流程
    }
  }

  /// 紧急通道：审批 / 需要用户拍板的提醒，Android 走独立高优通道（不被折叠、响铃振动）。
  static const _androidUrgent = AndroidNotificationDetails(
    'orbis_decisions',
    '需要你拍板',
    channelDescription: '审批 / 需要用户拍板的提醒',
    importance: Importance.max,
    priority: Priority.max,
    enableVibration: true,
    playSound: true,
    styleInformation: BigTextStyleInformation(''),
    groupKey: 'orbis',
  );

  static const _iosUrgent = DarwinNotificationDetails(
    presentAlert: true,
    presentSound: true,
    presentBadge: true,
    interruptionLevel: InterruptionLevel.timeSensitive,
  );

  static Future<void> show({
    required String title,
    required String body,
    String? roomId,
    bool urgent = false,
  }) async {
    if (!_ready) await init();
    if (!_ready) return;
    try {
      await _plugin.show(
        roomId.hashCode & 0x7fffffff,
        title,
        // ★ 按字素簇截（走 truncate）：正文里的 emoji 不能被 substring 劈成孤立代理
        truncate(body, 160),
        urgent
            ? const NotificationDetails(
                android: _androidUrgent,
                iOS: _iosUrgent,
              )
            : const NotificationDetails(
                android: AndroidNotificationDetails(
                  'orbis_messages',
                  '机器人消息',
                  channelDescription: '部门/成员干完活时通知你',
                  importance: Importance.high,
                  priority: Priority.high,
                  styleInformation: BigTextStyleInformation(''),
                  groupKey: 'orbis',
                ),
                iOS: DarwinNotificationDetails(),
              ),
        payload: roomId,
      );
    } catch (_) {}
  }
}
