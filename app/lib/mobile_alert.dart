// 手机端「前台强提醒」的数据载体。
//
// 独立成文件（而不是塞进 models.dart）：它只被 AppState 和提醒卡片共用，
// 不参与任何持久化/协议解析 —— 放到 models 里会让"协议模型"混进纯 UI 状态。
import 'package:flutter/foundation.dart';

@immutable
class MobileAlert {
  const MobileAlert({
    required this.id,
    required this.roomId,
    required this.title,
    required this.body,
    required this.urgent,
    required this.at,
  });

  final String id;
  final String roomId;
  final String title;
  final String body;

  /// 审批 / 需要用户拍板 → true（更醒目的视觉 + 更长的自动收起时间）。
  final bool urgent;
  final DateTime at;

  @override
  bool operator ==(Object other) =>
      other is MobileAlert && other.id == id && other.at == at;

  @override
  int get hashCode => Object.hash(id, at);
}
