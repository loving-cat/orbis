/// 扩展管理和批准卡的只读投影。清单、消息 meta、实时事件和详情共用这一份转换。
library;

String _text(Object? raw) => raw is String ? raw : '';
int? _number(Object? raw) => raw is int && raw >= 0 && raw <= 8640000000000000 ? raw : null;
Map<String, dynamic> _map(Object? raw) => raw is Map
    ? {
        for (final e in raw.entries)
          if (e.key is String) e.key as String: e.value,
      }
    : {};
List<String> _strings(Object? raw) => raw is List ? List.unmodifiable(raw.whereType<String>()) : const [];
Map<String, Map<String, dynamic>> _specs(Object? raw) => {
  for (final e in _map(raw).entries)
    if (e.value is Map) e.key: _map(e.value),
};

final _validExtension = RegExp(r'^[a-z][a-z0-9-]{1,23}$');
final _validAction = RegExp(r'^xa_[0-9a-f]{64}$');

bool validExtensionId(String id) => _validExtension.hasMatch(id);
bool validActionId(String id) => _validAction.hasMatch(id);

class ExtensionConfirmation implements Exception {
  const ExtensionConfirmation({required this.manifest, required this.fingerprint});
  final Map<String, dynamic> manifest;
  final String fingerprint;
}

class ExtensionServiceChanged implements Exception {
  const ExtensionServiceChanged();
}

class ExtensionInfo {
  ExtensionInfo.fromJson(Map<String, dynamic> json) {
    final raw = _map(json['manifest']);
    id = _text(json['id']);
    name = _text(raw['name']).isEmpty ? id : _text(raw['name']);
    version = _text(json['version'] ?? raw['version']);
    description = _text(raw['description']);
    permissions = _strings(raw['permissions']);
    tools = _specs(raw['tools']);
    actions = _specs(raw['actions']);
    settingSpecs = _specs(raw['settings']);
    manifest = {
      'name': name,
      'id': id,
      'version': version,
      'description': description,
      'permissions': permissions,
      'publisher': _text(raw['publisher']),
      'tools': tools,
      'actions': actions,
      'settings': settingSpecs,
    };
    enabled = json['enabled'] == true;
    damaged = json['damaged'] == true;
    status = _text(json['status']);
    final error = _text(json['error']);
    reason = error.isNotEmpty ? error : _text(json['reason']);
    final activity = _map(json['activity']);
    final needsAttention = activity['state'] == 'attention';
    attention = needsAttention ? _text(activity['message']) : '';
    state = damaged || error.isNotEmpty || status == 'error'
        ? 'error'
        : !enabled
        ? 'disabled'
        : needsAttention
        ? 'attention'
        : status == 'starting' || status == 'restarting'
        ? 'starting'
        : 'running';
    sourcePath = _text(_map(json['source'])['path']);
    botIds = _strings(json['botIds']);
    rooms = _strings(json['rooms']);
    secretKeys = _strings(json['secretKeys']);
    logs = _strings(json['logs']);
    toolTokens = _number(json['toolTokens']) ?? 0;
    maxOpen = _number(json['maxOpen']) ?? 3;
    // 即便异常响应包含密钥，既不把原文交给输入框，也不把原文带入保存请求。
    settings = {
      for (final e in _map(json['settings']).entries)
        if (settingSpecs.containsKey(e.key) &&
            settingSpecs[e.key]?['secret'] != true &&
            !secretKeys.contains(e.key) &&
            (e.value is String || e.value is bool || e.value is num))
          e.key: e.value,
    };
  }

  late final String id, name, version, description, status, state, reason, attention, sourcePath;
  late final bool enabled, damaged;
  late final int toolTokens, maxOpen;
  late final List<String> botIds, rooms, secretKeys, permissions, logs;
  late final Map<String, dynamic> manifest, settings;
  late final Map<String, Map<String, dynamic>> tools, actions, settingSpecs;
}

class ExtensionAction {
  ExtensionAction.fromJson(Map<String, dynamic> json) {
    id = _text(json['extensionActionId'] ?? json['id']);
    extensionId = _text(json['extensionId']);
    name = _text(json['name']);
    type = _text(json['type']);
    status = _text(json['status']);
    title = _text(json['title']);
    target = _text(json['target']);
    summary = _text(json['summary']);
    message = _text(json['message']);
    final link = Uri.tryParse(_text(json['url']));
    url =
        link != null &&
            (link.scheme == 'https' || link.scheme == 'http') &&
            link.host.isNotEmpty &&
            link.userInfo.isEmpty
        ? link.toString()
        : '';
    preview = _text(json['preview']);
    final room = _text(json['roomId']);
    roomId = room.isEmpty ? null : room;
    createdAt = _number(json['createdAt']);
    runAt = _number(json['runAt']);
    expiresAt = _number(json['expiresAt']);
    stale = json['stale'] == true;
    manual = json['manual'] == true;
    corrupt = json['corrupt'] == true;
    // 事件和卡片以台账投影的 needsUser 为准。清单 / 详情不带该字段。
    needsUser = json['needsUser'] is bool
        ? json['needsUser'] == true
        : status == 'pending' || (status == 'unknown' && (manual || corrupt));
    payload = _map(json['payload']);
    hasDetail = corrupt || json['payload'] is Map || json['preview'] is String;
    final raw = json['files'];
    // 序号就是已批准副本的索引，坏字段保留空占位，不能让后一个文件的下标前移。
    files = raw is List ? [for (final item in raw) _map(item)] : const [];
  }

  late final String id, extensionId, name, status, summary, target, title, message, url, preview, type;
  late final String? roomId;
  late final int? expiresAt, runAt, createdAt;
  late final bool needsUser, manual, stale, corrupt, hasDetail;
  late final Map<String, dynamic> payload;
  late final List<Map<String, dynamic>> files;

  static const statuses = {
    'pending',
    'denied',
    'approved',
    'executing',
    'done',
    'failed',
    'unknown',
    'cancelled',
    'expired',
  };

  bool get valid => validExtensionId(extensionId) && validActionId(id) && statuses.contains(status);
  bool expiredAt(int now) => status == 'pending' && expiresAt != null && expiresAt! <= now;
}

class ExtensionActionPage {
  const ExtensionActionPage({required this.actions, required this.hasMore});
  final List<ExtensionAction> actions;
  final bool hasMore;
}

class ExtensionNotice {
  const ExtensionNotice({
    required this.extensionId,
    required this.name,
    required this.kind,
    required this.count,
    this.roomId,
    this.actionId,
  });

  final String extensionId, name, kind;
  final String? roomId, actionId;
  final int count;
  bool get highPriority => kind == 'attention';
}
