/// 请求 outbox：保存完整不可变请求信封与所属服务，支持原操作重传。
library;

import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

// 设置在 WS hello 后异步加载。未确认关闭前，明确的口令值不写入本机偏好。
// 这里只决定恢复策略，不改发送文本或签发授权，登录指令仍由服务端解析。
const _label =
    r'(?:密码|密碼|口令|パスワード|비밀번호|пароль|كلمة المرور|'
    r'(?:password|passwd|pwd|passphrase|passwort|contraseña|senha|mot de passe)\b)';
const _quoted = r'''["'“‘`「『]''';
const _value = '(?:$_quoted' r'''\s*)?'''
    r'''(?!\[(?:PASSWORD|API_KEY|PRIVATE_KEY|TOKEN)_[a-f0-9]{8}_\d+\](?:["'”’`」』\s,;，；。]|$))'''
    r'''[^\s"'“‘`「『，,；;。]''';
final _assigned = RegExp(_label + r'''["']?\s*(?:[:=：]|是|为|為|\bis\b)\s*''' + _value, caseSensitive: false);
final _spoken = RegExp(
  _label + r'(?:\s+|[,，]\s*)(?!(?:reset|recovery|manager|field|input|page|form)(?=\s|$|[.。]))' + _value,
  caseSensitive: false,
);
final _login = RegExp(r'登[录陸陆入]|ログイン|로그인|\b(?:log|sign)[ -]*in(?:to)?\b|https?://', caseSensitive: false);
final _adjacent = RegExp(r'''(?:用|输入|輸入)(?:密码|密碼|口令)[\w"'“‘`「『]''');
final _urlCredential = RegExp(r'\b[a-z][a-z0-9+.-]{0,15}://[^/\s:@]*:[^/\s@]+@', caseSensitive: false);

// 已知提供方格式不依赖上下文；私钥从头部起就停止持久化，避免逐字输入时落盘。
final _credential = RegExp(
  r'\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk_(?:live_|test_)?|gsk_|xai-)[A-Za-z0-9_-]{20,}|'
  r'nvapi-[A-Za-z0-9_-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|'
  r'gh[pousr]_[A-Za-z0-9]{20,}|(?:github_pat_|glpat-|hf_|npm_)[A-Za-z0-9_-]{16,}|'
  r'xox[abprs]-[A-Za-z0-9-]{10,}|eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,})|'
  r'-----BEGIN (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|PGP|ED25519) )?PRIVATE KEY(?: BLOCK)?-----',
);
final _bearer = RegExp(r'\bBearer[ \t]+[a-z0-9_~+/=-][a-z0-9_.~+/=-]{6,}[a-z0-9_~+/=-]', caseSensitive: false);
const _keyLabel = r'(?:api[-_ ]?key|private[-_ ]?key|secret(?:[-_ ]?(?:access[-_ ]?)?key)?|'
    r'access[-_ ]?key(?:[-_ ]?id)?|authorization|\b[\w-]{0,80}token)\b|[密秘]钥|私钥|令牌';
final _keyAssignment = RegExp(
  '(?:$_keyLabel)' r'''["']?\s*(?:[:=：]|是|为|為|\bis\b)\s*''' '$_value',
  caseSensitive: false,
);
final _usage = RegExp(
  r'(?:max|total|count|budget|input|output|prompt|completion)[_-]token\b|'
  r'token\s*[:=：]\s*\d+(?:\.\d+)?[kmb]?(?=$|[\s,;，；。])',
  caseSensitive: false,
);

bool _hasAssignedCredential(String text) =>
    _keyAssignment.allMatches(text).any((hit) => _usage.matchAsPrefix(text, hit.start) == null);

bool keepCredentialInMemory(String text, Object? masking) =>
    masking != false &&
    (_credential.hasMatch(text) ||
        _bearer.hasMatch(text) ||
        _hasAssignedCredential(text) ||
        _assigned.hasMatch(text) ||
        _adjacent.hasMatch(text) ||
        _urlCredential.hasMatch(text) ||
        (_login.hasMatch(text) && _spoken.hasMatch(text)));

class OutboxPersistException implements Exception {
  OutboxPersistException(this.message);
  final String message;
  @override
  String toString() => message;
}

class RequestOutboxEntry {
  RequestOutboxEntry({
    required this.requestId,
    required this.roomId,
    required this.text,
    required this.mode,
    required this.attachmentIds,
    required this.serverIdentity,
    required this.createdAt,
    this.askId,
    this.memoryOnly = false,
  });

  final String requestId;
  final String roomId;
  final String text;
  final String mode;
  final List<String> attachmentIds;
  final String serverIdentity;
  final int createdAt;

  /// 在回答哪张询问卡。重发时要带着，否则服务端只能按文字猜。
  final String? askId;
  final bool memoryOnly;

  Map<String, dynamic> toJson() => {
    'requestId': requestId,
    'roomId': roomId,
    'text': text,
    'mode': mode,
    'attachments': attachmentIds,
    'serverIdentity': serverIdentity,
    'createdAt': createdAt,
    if (askId != null) 'askId': askId,
  };

  static RequestOutboxEntry? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final requestId = raw['requestId'];
    final roomId = raw['roomId'];
    final text = raw['text'];
    if (requestId is! String || requestId.isEmpty || roomId is! String || text is! String) return null;
    return RequestOutboxEntry(
      requestId: requestId,
      roomId: roomId,
      text: text,
      mode: raw['mode'] is String ? raw['mode'] as String : 'steer',
      attachmentIds: ((raw['attachments'] as List?) ?? const []).whereType<String>().toList(),
      serverIdentity: raw['serverIdentity'] is String ? raw['serverIdentity'] as String : '',
      createdAt: raw['createdAt'] is int ? raw['createdAt'] as int : 0,
      askId: raw['askId'] is String ? raw['askId'] as String : null,
    );
  }
}

class RequestOutbox {
  static const _storageKey = 'request_outbox';

  final Map<String, RequestOutboxEntry> _entries = <String, RequestOutboxEntry>{};
  Future<void> _tail = Future<void>.value();
  int _seq = 0;
  bool _loaded = false;

  /// 同一时刻只有一个事务：读最新快照 → 候选 → 写盘 → 提交内存。
  Future<T> _exclusive<T>(Future<T> Function() op) {
    final result = _tail.then((_) => op());
    _tail = result.then((_) {}, onError: (_) {});
    return result;
  }

  bool get loaded => _loaded;
  Map<String, dynamic> get snapshot => {
    for (final e in _entries.values)
      if (!e.memoryOnly) e.requestId: e.toJson(),
  };
  List<RequestOutboxEntry> get entries => List.unmodifiable(_entries.values);

  RequestOutboxEntry? entry(String requestId) => _entries[requestId];

  Future<void> load() {
    return _exclusive(() async {
      if (_loaded) return;
      _loaded = true;
      try {
        final prefs = await SharedPreferences.getInstance();
        final raw = prefs.getString(_storageKey);
        if (raw == null || raw.isEmpty) return;
        final parsed = jsonDecode(raw);
        if (parsed is! Map) return;
        for (final value in parsed.values) {
          final entry = RequestOutboxEntry.fromJson(value);
          if (entry != null) _entries[entry.requestId] = entry;
        }
      } catch (_) {}
    });
  }

  String newRequestId() {
    _seq += 1;
    return 'req_${DateTime.now().microsecondsSinceEpoch}_$_seq';
  }

  Future<void> remember({
    required String requestId,
    required String roomId,
    required String text,
    required String mode,
    required List<String> attachmentIds,
    required String serverIdentity,
    String? askId,
    Object? privacyMasking,
  }) {
    return _exclusive(() async {
      final previous = _entries[requestId];
      final candidate = RequestOutboxEntry(
        requestId: requestId,
        roomId: roomId,
        text: text,
        mode: mode,
        attachmentIds: attachmentIds,
        serverIdentity: serverIdentity,
        createdAt: previous?.createdAt ?? DateTime.now().millisecondsSinceEpoch,
        askId: askId,
        memoryOnly: previous?.memoryOnly == true || keepCredentialInMemory(text, privacyMasking),
      );
      // 一旦被标为仅内存，原操作重试、开关切换和其他会话保存都不能让它重新落盘。
      // 已持久化的请求若在重试时改为受保护，先从持久快照移除旧行。
      if (!candidate.memoryOnly || previous?.memoryOnly == false) {
        final next = snapshot..remove(requestId);
        if (!candidate.memoryOnly) next[requestId] = candidate.toJson();
        if (!await _persistSnapshot(next)) {
          throw OutboxPersistException('发送前未能保存请求，未发送');
        }
      }
      _entries[requestId] = candidate;
    });
  }

  Future<void> clear(String? requestId) {
    if (requestId == null || requestId.isEmpty) return Future<void>.value();
    return _exclusive(() async {
      if (_entries.remove(requestId)?.memoryOnly != false) return;
      await _persistSnapshot(snapshot);
    });
  }

  Future<bool> persist() => _exclusive(() => _persistSnapshot(snapshot));

  Future<bool> _persistSnapshot(Map<String, dynamic> value) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      return await prefs.setString(_storageKey, jsonEncode(value));
    } catch (_) {
      return false;
    }
  }
}
