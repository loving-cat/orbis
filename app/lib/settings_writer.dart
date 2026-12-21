/// 设置请求只接收当前主机的应答，写入确认后直接更新相应字段。
part of 'app_state.dart';

typedef _SettingsJson = Map<String, dynamic>;

extension _SettingsWriter on AppState {
  bool _settingsCurrent(Api client) => !_disposed && identical(api, client);

  // GET、PATCH 和推送均为完整快照。旧版本没有隐私字段，不能合并上次的值。
  _SettingsJson? _desktopSnapshot(Object? raw, {bool? transport}) {
    if (raw is! Map) return null;
    final settings = <String, dynamic>{};
    for (final key in ['trustPhantomInput', 'allowLocalApproval']) {
      if (raw[key] is bool) settings[key] = raw[key];
    }
    final away = raw['awayAfterMs'];
    if (away is num && away.isFinite && away >= 0) {
      settings['awayAfterMs'] = away;
    }
    if (raw['privacyMasking'] is bool &&
        (!raw.containsKey('privacyPersonal') || raw['privacyPersonal'] is bool)) {
      settings['privacyMasking'] = raw['privacyMasking'];
      if (raw['privateLoginAvailable'] == true) {
        settings['privateLoginAvailable'] = true;
        // 该能力只由当前连接的 GET 判定，不能由另一台设备的 WS 快照授予。
        settings['privateLoginTransportAllowed'] =
            transport ?? (desktopSettings['privateLoginTransportAllowed'] == true);
      }
      if (raw.containsKey('privacyPersonal')) {
        settings['privacyPersonal'] = raw['privacyPersonal'];
      }
    }
    return settings;
  }

  void _applyDesktopPush(Object? raw) {
    if (_disposed) return;
    final settings = _desktopSnapshot(raw);
    if (settings == null || settings.isEmpty) return;
    _desktopChange++;
    _desktopRead++;
    desktopSettings = settings;
    _notify();
  }

  Future<void> _readDesktopSettings() async {
    final client = api;
    if (client == null || _disposed) return;
    final read = ++_desktopRead;
    bool current() => read == _desktopRead && _settingsCurrent(client);
    try {
      final response = await client.get('/api/desktop-settings');
      if (!current()) return;
      final settings = _desktopSnapshot(
        response['settings'],
        transport: response['privateLoginTransportAllowed'] == true,
      );
      if (settings == null ||
          response['ok'] == false ||
          response['error'] != null) {
        throw const FormatException();
      }
      final environment = response['environment'];
      desktopEnvironment = environment is _SettingsJson ? environment : null;
      desktopSettings = settings;
    } catch (_) {
      if (!current()) return;
      lastError = '桌面设置读取失败，请刷新后重试';
    }
    _notify();
  }

  Future<String?> _writeDesktopSettings(_SettingsJson patch) async {
    final client = api;
    if (client == null || _disposed) return '未连接服务端';
    const failed = '设置未确认，请刷新后重试';
    _desktopRead++;
    final change = ++_desktopChange;
    try {
      final response = await client.patch('/api/desktop-settings', patch);
      if (!_settingsCurrent(client)) return '服务端已切换';
      final settings = _desktopSnapshot(response['settings']);
      if (settings == null ||
          response['ok'] == false ||
          response['error'] != null ||
          patch.isEmpty ||
          !patch.keys.every(settings.containsKey)) {
        return failed;
      }
      for (final key in ['privacyMasking', 'privacyPersonal']) {
        if (patch.containsKey(key) && settings[key] != patch[key]) return failed;
      }
      // 服务端先推送再回 HTTP。相同推送可以确认这次保存，但不能覆盖更新的决定。
      if (change != _desktopChange) {
        return patch.keys.every((key) => desktopSettings[key] == settings[key])
            ? null
            : failed;
      }
      _desktopRead++;
      desktopSettings = settings;
      _notify();
      return null;
    } catch (_) {
      return _settingsCurrent(client) ? failed : '服务端已切换';
    }
  }

  void _resetGrantSession() {
    _grantSession = Object();
    _grantListSeq++;
    _grantAuditSeq++;
    grants = const [];
    grantsLoaded = false;
    grantGeneration = grantPolicyRevision = null;
    grantAudit = const [];
    grantAuditLoaded = grantAuditLoading = false;
    grantAuditFilter = const GrantAuditFilter();
    grantAuditSummary = null;
    grantAuditNextOffset = null;
    grantAuditTotal = 0;
  }

  Future<void> _loadCurrentGrants() async {
    final client = api;
    if (client == null || _disposed) return;
    final seq = ++_grantListSeq;
    bool current() => seq == _grantListSeq && _settingsCurrent(client);
    try {
      final response = await client.get('/api/grants');
      if (!current()) return;
      final revision = response['policyRevision'] as String?;
      final generation = response['generation'] as String?;
      grants = grantsFromResponse(response);
      grantPolicyRevision = revision;
      grantGeneration = generation;
      grantsLoaded = true;
    } catch (_) {
      if (!current()) return;
      lastError = '授权列表加载失败';
    }
    _notify();
  }

  Future<String?> _revokeCurrentGrant(String id) async {
    final client = api;
    if (client == null || _disposed) return '未连接服务端';
    final session = grantSession;
    bool current() => session == grantSession && _settingsCurrent(client);
    try {
      await client.post('/api/grants/${Uri.encodeComponent(id)}/revoke', const {});
      if (!current()) return '服务端已切换';
      await loadGrants();
      return current() ? null : '服务端已切换';
    } catch (_) {
      return current() ? '请刷新授权列表后重试' : '服务端已切换';
    }
  }

  Future<void> _loadSettingList(
    String path,
    String failure,
    void Function(_SettingsJson) apply,
  ) async {
    final client = api;
    if (client == null || _disposed) return;
    try {
      final response = await client.get(path);
      if (!_settingsCurrent(client)) return;
      apply(response);
    } catch (_) {
      if (!_settingsCurrent(client)) return;
      lastError = failure;
    }
    _notify();
  }

  /// PATCH 结果就是服务端规范化后的值。再依赖一次 GET 会让短暂掉线
  /// 看似已保存，实际却在表单清掉草稿后回填旧值。
  Future<T?> _saveSetting<T extends Object>(
    String field,
    Future<_SettingsJson> Function(Api) send,
    T? Function(_SettingsJson, bool) apply,
  ) async {
    final client = api;
    if (client == null || _disposed) return null;
    // 先占序号，既拦截保存前的 GET，也能识别期间收到的新推送。
    final write = ++_settingSequence;
    _settingVersions[field] = write;
    _settingWrites[field] = write;
    bool current() => _settingVersions[field] == write;
    try {
      final response = await send(client);
      if (!_settingsCurrent(client)) return null;
      final payload = response[field];
      if (response['ok'] == false ||
          response['error'] != null ||
          payload is! _SettingsJson ||
          payload.isEmpty)
        return null;
      final latest = current();
      final confirmed = apply(payload, latest);
      if (latest && confirmed != null) {
        _settingVersions[field] = ++_settingSequence;
        _notify();
      }
      return confirmed;
    } catch (_) {
      if (_settingsCurrent(client) && current()) {
        // 不将可能含地址和凭据的网络异常写进状态。
        lastError = '无法保存设置，请检查连接后重试';
        _notify();
      }
      return null;
    } finally {
      if (_settingWrites[field] == write) _settingWrites.remove(field);
    }
  }

  Future<bool> _saveUserName(String name) async {
    final result = await _saveSetting(
      'user',
      (client) => client.patch('/api/user', {'name': name}),
      (saved, current) {
        final value = saved['name'];
        if (value is! String || value.length > 40) return null;
        if (!current) return userName == value.trim();
        userName = value.trim();
        return true;
      },
    );
    return result == true;
  }

  Future<bool> _savePolicy(_SettingsJson patch) async {
    // 改策略必须走 patchPolicy 的一次性 nonce。
    final result = await _saveSetting(
      'policy',
      (client) => client.patchPolicy(patch),
      (saved, current) {
        final clean = <String, dynamic>{};
        for (final key in [
          'dangerous',
          'requireProof',
          'denyCommands',
          'allowCommands',
        ]) {
          if (!saved.containsKey(key)) continue;
          final value = saved[key];
          final valid = switch (key) {
            'dangerous' => const ['allow', 'ask', 'deny'].contains(value),
            'requireProof' => value is bool,
            _ => value is List && value.every((e) => e is String),
          };
          if (!valid) return null;
          clean[key] = value;
        }
        if (patch.isEmpty || !patch.keys.every(clean.containsKey)) return null;
        if (!current) {
          return patch.keys.every((k) => jsonEncode(policy[k]) == jsonEncode(clean[k]));
        }
        policy = {...policy, ...clean};
        return true;
      },
    );
    return result == true;
  }

  Future<bool> _saveLimits(_SettingsJson patch) async {
    const bounds = {
      'turnMaxMs': (60000, 3600000),
      'leadTurns': (1, 50),
      'memberTurns': (1, 50),
      'maxRuns': (1, 50),
      'maxSteps': (1, 120),
    };
    final result = await _saveSetting(
      'limits',
      (client) => client.patch('/api/group-limits', patch),
      (saved, current) {
        final clean = <String, int>{};
        for (final entry in bounds.entries) {
          if (!saved.containsKey(entry.key)) continue;
          final value = saved[entry.key];
          final (min, max) = entry.value;
          if (value is! int || value < min || value > max) return null;
          clean[entry.key] = value;
        }
        if (patch.isEmpty || !patch.keys.every(clean.containsKey)) return null;
        if (!current) return patch.keys.every((k) => groupLimits[k] == clean[k]);
        groupLimits = {...groupLimits, ...clean};
        return true;
      },
    );
    return result == true;
  }

  Future<_SettingsJson?> _saveDecision(_SettingsJson patch) => _saveSetting(
    'decision',
    (client) => client.patch('/api/decision', patch),
    (saved, current) {
      if (!current || saved.containsKey('apiKey') || patch.isEmpty) return null;
      final clean = <String, dynamic>{};
      for (final entry in saved.entries) {
        final value = entry.value;
        switch (entry.key) {
          case 'mode':
            if (!const ['custom', 'typesafe'].contains(value)) return null;
          case 'enabled':
          case 'hasApiKey':
            if (value is! bool) return null;
          case 'model':
          case 'baseUrl':
            if (value is! String) return null;
          case 'noulThreshold':
          case 'carefulMinConfidence':
            if (value is! num || !value.isFinite || value < 0 || value > 1)
              return null;
          case 'disabledPoints':
            if (value is! List || !value.every((e) => e is String)) return null;
          default:
            continue;
        }
        clean[entry.key] = value;
      }
      for (final field in patch.keys) {
        if (field == 'apiKey') {
          final key = patch['apiKey'];
          if (key is! String || clean['hasApiKey'] != key.trim().isNotEmpty)
            return null;
        } else if (!clean.containsKey(field)) {
          return null;
        }
      }
      // 切换地址和模式可能让旧密钥失效，必须同步服务端明确返回的状态。
      if ((patch.containsKey('baseUrl') || patch.containsKey('mode')) &&
          !clean.containsKey('hasApiKey'))
        return null;
      decision = {...decision, ...clean};
      return clean;
    },
  );

  Future<String?> _saveModelGroup(_SettingsJson patch) async {
    final id = patch['id'];
    if (id != null && id is! String) return '模型组编号无效';
    final create = id == null || id == '';
    if (api == null) return '未连接服务端';
    final result = await _saveSetting(
      'group',
      (client) => create
          ? client.post('/api/model-groups', patch)
          : client.patch('/api/model-groups/$id', patch),
      (saved, current) {
        final rows = saved['models'];
        if (saved.containsKey('apiKey') ||
            rows is! List ||
            rows.isEmpty ||
            rows.any(
              (row) =>
                  row is! _SettingsJson ||
                  row['id'] is! String ||
                  (row['id'] as String).trim().isEmpty,
            ))
          return null;
        final name = saved['name'];
        if (name is! String || name.trim().isEmpty) return null;
        final group = ModelGroup.fromJson(saved);
        final endpoint = Uri.tryParse(group.baseUrl);
        if (group.id.trim().isEmpty ||
            !create && group.id != id ||
            endpoint == null ||
            !(endpoint.isScheme('http') || endpoint.isScheme('https')) ||
            endpoint.host.isEmpty ||
            !const [
              'openai-completions',
              'openai-responses',
              'anthropic-messages',
            ].contains(group.api))
          return null;
        if (patch['apiKey'] case final String key
            when key.trim().isNotEmpty && !group.hasKey)
          return null;
        if (!current) return null;
        final updated = [...modelGroups];
        final index = updated.indexWhere((entry) => entry.id == group.id);
        if (index < 0) {
          updated.add(group);
        } else {
          updated[index] = group;
        }
        modelGroups = updated;
        modelGroupsLoaded = true;
        return true;
      },
    );
    return result == true ? null : '模型组保存未成功，请检查连接与配置后重试';
  }
}
