/// 恢复模式：数据目录里有东西，但 `state.json` 用不了（`/health` 的 `stateProblem`）。
///
/// 服务端这时不写任何文件，只说明原因，等用户处理；文件一好它自己接着启动
/// （见 `server/src/state-recovery.js`）。
class StateProblem {
  const StateProblem({
    required this.kind,
    this.dataDir = '',
    this.backupAt,
    this.hint = '',
  });

  /// `damaged` / `missing` / `newer` / `locked`。以后的服务端可能会加新的，认不出就显示 [hint]。
  final String kind;

  /// 数据目录。服务端只告诉本机。
  final String dataDir;

  /// 最近一份正常备份的时间；null = 没有备份。
  final DateTime? backupAt;

  /// 服务端给的一句说明。
  final String hint;

  static StateProblem? fromHealth(Map<String, dynamic> health) {
    final kind = health['stateProblem'];
    if (kind is! String || kind.isEmpty) return null;
    final dataDir = health['dataDir'];
    final backupAt = health['backupAt'];
    final hint = health['hint'];
    return StateProblem(
      kind: kind,
      dataDir: dataDir is String ? dataDir : '',
      backupAt: backupAt is num ? DateTime.fromMillisecondsSinceEpoch(backupAt.toInt()) : null,
      hint: hint is String ? hint : '',
    );
  }
}
