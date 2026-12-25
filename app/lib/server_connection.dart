/// 换机只在目标 /api/state 认证和结构验证完成后切换，不提前覆盖旧连接。
part of 'app_state.dart';

// 普通刷新和换机校验共用解析。先完整构造，再替换状态，避免坏字段造成半切换。
class _ServerSnapshot {
  _ServerSnapshot(this.raw, {bool verify = false}) {
    if (verify &&
        (raw['ok'] == false ||
            raw['error'] != null ||
            raw['server'] is! Map<String, dynamic>)) {
      throw const FormatException();
    }
    List<T> rows<T>(String field, T Function(Map<String, dynamic>) parse) {
      final items = raw[field] as List?;
      if (verify && (field == 'rooms' || field == 'bots')) {
        if (items == null) throw const FormatException();
        for (final row in items) {
          if (row is! Map<String, dynamic> ||
              row['id'] is! String ||
              (row['id'] as String).isEmpty) {
            throw const FormatException();
          }
        }
      }
      return (items ?? const [])
          .whereType<Map<String, dynamic>>()
          .map(parse)
          .toList();
    }

    info = ServerInfo.fromJson(
      (raw['server'] as Map?)?.cast<String, dynamic>() ?? const {},
    );
    rooms = rows('rooms', Room.fromJson);
    bots = rows('bots', Bot.fromJson);
    groups = rows('modelGroups', ModelGroup.fromJson);
    tasks = rows('tasks', TaskItem.fromJson);
    userName = ((raw['user'] as Map?)?['name'] as String?)?.trim() ?? '';
    policy =
        (raw['policy'] as Map?)?.cast<String, dynamic>() ??
        AppState._initialPolicy;
    decision = (raw['decision'] as Map?)?.cast<String, dynamic>();
    limits = ((raw['groupLimits'] as Map?) ?? const {}).map(
      (k, v) => MapEntry('$k', (v as num?)?.toInt() ?? 0),
    );
    context = ((raw['context'] as Map?) ?? const {}).map(
      (k, v) => MapEntry(
        '$k',
        ContextInfo.fromJson((v as Map).cast<String, dynamic>()),
      ),
    );
  }
  final Map<String, dynamic> raw;
  late final ServerInfo info;
  late final List<Room> rooms;
  late final List<Bot> bots;
  late final List<ModelGroup> groups;
  late final List<TaskItem> tasks;
  late final String userName;
  late final Map<String, dynamic> policy;
  late final Map<String, dynamic>? decision;
  late final Map<String, int> limits;
  late final Map<String, ContextInfo> context;
}

Future<_ServerSnapshot> _verifyRemote(Api target, String pin) async {
  final uri = Uri.tryParse(target.baseUrl);
  if (uri == null ||
      !uri.hasAuthority ||
      uri.host.isEmpty ||
      uri.userInfo.isNotEmpty ||
      !['http', 'https'].contains(uri.scheme) ||
      uri.hasQuery ||
      uri.hasFragment ||
      uri.port < 1 ||
      uri.port > 65535 ||
      target.token!.isEmpty ||
      (pin.isNotEmpty &&
          (uri.scheme != 'https' || normalizeFingerprint(pin)?.length != 64))) {
    throw ApiException('请检查服务地址、凭据和证书指纹');
  }
  try {
    return await HttpOverrides.runWithHttpOverrides(() async {
      final client = http.Client();
      try {
        final request =
            http.Request('GET', Uri.parse('${target.baseUrl}/api/state'))
              ..followRedirects = false
              ..headers.addAll({
                Api.clientHeader: Api.clientHeaderValue,
                'authorization': 'Bearer ${target.token}',
              });
        final response = await client
            .send(request)
            .timeout(const Duration(seconds: 20));
        final body = await decodeJsonBody(
          await response.stream.toBytes().timeout(const Duration(seconds: 20)),
        );
        if (response.statusCode != 200) {
          throw ApiException(
            response.statusCode == 401 ? '连接凭据无效' : '无法验证目标服务，请检查连接',
            status: response.statusCode,
            code: body['code'] is String ? body['code'] as String : null,
          );
        }
        return _ServerSnapshot(body, verify: true);
      } finally {
        client.close();
      }
    }, FingerprintPin(pin));
  } on ApiException {
    rethrow;
  } catch (_) {
    throw ApiException('无法验证目标服务，请检查连接和证书指纹');
  }
}

extension _ServerConnection on AppState {
  // 同一房间 ID 在不同主机都可能存在，特别是 dm_chief。不能用 ID 判断回执归属。
  Future<void> _commitCurrent(
    Future<Map<String, dynamic>> Function(Api client) send,
    void Function(Map<String, dynamic> response) commit,
  ) async {
    final client = api;
    if (client == null || _disposed) return;
    try {
      final response = await send(client);
      if (!_settingsCurrent(client)) return;
      commit(response);
    } catch (err) {
      if (!_settingsCurrent(client)) return;
      lastError = '$err';
    }
    _notify();
  }

  // 改完再拉一次最新的。中途换了连接就到此为止，那边的数据不归新连接管。
  Future<String?> _commitThen(
    Future<Object?> Function(Api client) send,
    Future<void> Function() reload,
  ) async {
    final client = api;
    if (client == null || _disposed) return null;
    try {
      await send(client);
      if (_settingsCurrent(client)) await reload();
      return null;
    } catch (err) {
      if (_settingsCurrent(client)) {
        lastError = '$err';
        _notify();
      }
      return '$err';
    }
  }

  Future<Room?> _openServerRoom(
    String path,
    Map<String, dynamic> params,
  ) async {
    Room? result;
    await _commitCurrent((client) => client.post(path, params), (response) {
      final value = response['room'];
      if (value is! Map<String, dynamic> ||
          value['id'] is! String ||
          (value['id'] as String).isEmpty) {
        throw const FormatException('会话信息无效');
      }
      final room = Room.fromJson(value);
      final idx = rooms.indexWhere((r) => r.id == room.id);
      rooms = idx < 0 ? [...rooms, room] : ([...rooms]..[idx] = room);
      if (path == '/api/rooms') messages.putIfAbsent(room.id, () => []);
      result = room;
    });
    return result;
  }

  Future<void> _switchRemote(
    String url,
    String rawToken, {
    String? device,
    String? fingerprint,
    bool Function()? stillCurrent,
  }) async {
    if (_disposed) return;
    final previous = api;
    final request = ++_switchRequest;
    final endpoint = normalizeBaseUrl(url);
    final key = rawToken.trim();
    final pin = fingerprint?.trim() ?? '';
    final label = device?.trim().isNotEmpty == true
        ? device!.trim()
        : deviceName;
    final target = Api(endpoint, key);
    bool current() =>
        !_disposed &&
        request == _switchRequest &&
        identical(previous, api) &&
        (stillCurrent?.call() ?? true);
    final data = await _verifyRemote(target, pin);
    if (!current()) return;
    final prefs = await SharedPreferences.getInstance();
    // 本地保存串行。取消发生在写盘期间也要回滚前面写入的字段。
    final before = _connectionSave;
    final finished = Completer<void>();
    _connectionSave = finished.future;
    try {
      if (before != null) await before;
      if (!current()) return;
      final updates = {
        AppState._kUrl: endpoint,
        AppState._kToken: key,
        AppState._kFingerprint: pin,
        AppState._kDevice: label,
        // 换了电脑先进它的个人空间
        _kSpace: '',
        // 旧草稿只有房间 ID。替换主机身份之前先把它们归到原主机，避免重启串到新 dm_chief。
        if (_drafts.loaded && prefs.containsKey(RoomDrafts.storageKey))
          RoomDrafts.storageKey: _drafts.encoded,
      };
      final originals = {for (final k in updates.keys) k: prefs.getString(k)};
      try {
        for (final entry in updates.entries) {
          final ok = await prefs.setString(entry.key, entry.value);
          if (!ok || !current()) throw StateError('cancelled');
        }
      } catch (_) {
        for (final entry in originals.entries) {
          final value = entry.value;
          if (value == null) {
            await prefs.remove(entry.key);
          } else {
            await prefs.setString(entry.key, value);
          }
        }
        if (!current()) return;
        throw ApiException('无法保存连接配置');
      }
      disconnect(keepConfig: true);
      _clearServerData();
      _drafts.forgetPrivate();
      serverUrl = endpoint;
      token = key;
      deviceName = label;
      serverFingerprint = pin;
      localMode = false;
      installPinnedFingerprint(pin);
      api = target;
      taskRuns.bindApi(target, identity: _serviceIdentity);
      await _loadState(verified: data);
      if (_settingsCurrent(target)) connect();
    } finally {
      if (identical(_connectionSave, finished.future)) _connectionSave = null;
      finished.complete();
    }
  }

  // 界面可能保活；不能等新服务逐项推送后才移除旧服务的授权、账号与消息。
  void _clearServerData() {
    _connectionEpoch++;
    link = LinkState.offline;
    _attempt = 0;
    _openRoomId = null;
    _pendingRoomId = null;
    _lastRefreshStatus = null;
    _spaceId = null;
    spaceTrouble = null;
    _routeAfterHello = null;
    _lastBadge = null;
    _pendingApprovalIds = null;
    _pendingConfirmationIds = null;
    _countedUnreadMsgIds.clear();
    _attachmentDeletions.bind(null);
    _settingVersions.clear();
    _disposeIdleStreamTicks();
    _summariesLoaded = false;
    _summariesInFlight = null;
    serverInfo = null;
    lastError = null;
    rooms = const [];
    bots = const [];
    messages.clear();
    devices = const [];
    pairRequests = const [];
    pairing = null;
    pairingLoadFailed = false;
    skills = const [];
    skillsLoaded = false;
    lessons = const [];
    lessonEdges = const [];
    lessonsLoaded = false;
    sites = const [];
    sitesLoaded = false;
    mcpServers = const [];
    mcpLoaded = false;
    connectionsRevision++;
    summaries = const [];
    tasks = const [];
    automations = const [];
    localCapabilities = null;
    onboardingLoaded = false;
    onboardingPlan = null;
    onboardingSkipped = false;
    onboardingSavedProjectId = null;
    onboardingSavedGitScope = null;
    modelGroups = const [];
    modelGroupsLoaded = false;
    modelSetupSkipped = false;
    userName = '';
    policy = AppState._initialPolicy;
    decision = AppState._initialDecision;
    groupLimits = const {};
    migrationStatus = MigrationStatus.none;
    typing.clear();
    typingBots.clear();
    talkingBots.clear();
    workingBots.clear();
    retryingBots.clear();
    queued.clear();
    contexts.clear();
    lastReactionEvent.value = null;
    activeMobileAlert.value = null;
    browser.resetForServer();
  }
}
