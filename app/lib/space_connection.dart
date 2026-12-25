/// 当前在哪个空间：切换、记住选择、连不上时的原因，以及别的空间的提醒点开去哪儿。
///
/// 只做接线。清单和管理动作在 SpacesController，换机在 server_connection.dart。
part of 'app_state.dart';

const _kSpace = 'current_space';

extension SpaceConnection on AppState {
  String get currentSpaceId => _spaceId ?? personalSpaceId;

  /// 全机只有一份的东西归个人空间：网站登录、鼠标键盘、首次授权页，新空间里都不出现。
  bool get inNewSpace => _spaceId != null;

  /// 正在切过去的那个空间，还没确认它能用。
  String? get switchingSpace => _switching?.$1 == _switchRequest ? _switching?.$2 : null;

  /// 当前空间的接口地址。个人空间就是主机地址本身。
  String? get _apiBase => _spaceBase(_spaceId);
  String? _spaceBase(String? space) => space == null || serverUrl == null ? serverUrl : '$serverUrl/s/$space';

  /// 某个空间的接口，用来看一眼别处，不切过去。
  Api? spaceApi(String id) {
    final base = _spaceBase(id == personalSpaceId ? null : id);
    return base == null ? null : Api(base, token);
  }

  /// 清单跟着主机走：令牌轮换、切换空间都还是同一台。
  void _bindSpaces(Api? client) {
    final host = serverUrl;
    spaces.current = currentSpaceId;
    spaces.bind(
      client == null || host == null ? null : Api(host, client.token),
      identity: client == null ? null : localMode ? normalizeDataDir(serverDataDir) : (host, client.token),
    );
  }

  void _onSpacesChanged() {
    if (!_disposed) scheduleMicrotask(_notify);
  }

  /// 切到另一个空间。先确认那边能用再切，不行就留在原处并把原因抛给界面。
  ///
  /// 连点几次只认最后一次，点当前空间等于取消。只换界面，两边后台的活都不受影响。
  Future<void> switchSpace(String id) async {
    final next = id == personalSpaceId ? null : id;
    if (_disposed || (next != null && !validSpaceId(next))) return;
    final request = ++_switchRequest;
    final host = serverUrl;
    if (host == null || next == _spaceId) return _notify();
    _switching = (request, id);
    _notify();
    // 本机令牌轮换会换一个 Api 对象，主机没变就还算数
    bool current() => !_disposed && request == _switchRequest && serverUrl == host;
    try {
      final data = await _verifyRemote(Api(_spaceBase(next)!, token), serverFingerprint);
      if (!current()) return;
      final left = _spaceId, room = _openRoomId, noOnboarding = onboardingSkipped, noModel = modelSetupSkipped;
      disconnect(keepConfig: true);
      _clearServerData();
      // 「稍后再说」是对这台电脑说的，来回切不用再问一遍
      onboardingSkipped = noOnboarding;
      modelSetupSkipped = noModel;
      onSpaceSwitched?.call();
      if (room == null) _spaceRooms.remove(left); else _spaceRooms[left] = room;
      _spaceId = next;
      final client = Api(_apiBase!, token);
      api = client;
      taskRuns.bindApi(client, identity: _serviceIdentity);
      _pendingRoomId = _spaceRooms[next];
      unawaited(_rememberSpace());
      await _loadState(verified: data);
      if (_settingsCurrent(client)) connect();
    } catch (_) {
      if (current()) rethrow;
    } finally {
      if (_switching?.$1 == request) {
        _switching = null;
        _notify();
      }
    }
  }

  /// 换了数据目录，原来的空间不在那边。
  void _leaveSpace() {
    _spaceId = spaceTrouble = null;
    unawaited(_rememberSpace());
  }

  /// 每台设备各记各的。写不进去只影响下次打开停在哪儿。
  Future<void> _rememberSpace() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final id = _spaceId;
      id == null ? await prefs.remove(_kSpace) : await prefs.setString(_kSpace, id);
    } catch (_) {}
  }

  /// 接口失败时分清是这个空间连不上，还是整台主机连不上。后者照旧重连。
  void _judgeSpace(Object error) => _setTrouble(
    _spaceId != null && error is ApiException ? SpaceTrouble.of(code: error.code, status: error.status) : null,
  );

  /// 长连接被拒时主机会先说原因再关。别的错误帧不归这里管。
  void _onRefused(Object? code) {
    final trouble = _spaceId != null && code is String ? SpaceTrouble.of(code: code) : null;
    if (trouble != null) _setTrouble(trouble);
  }

  /// 老服务端不认识空间的地址，长连接只是接不上，不说原因。用接口问一句。
  Future<void> _askWhyRefused() async {
    final client = api;
    if (client == null || _spaceId == null || spaceTrouble != null) return;
    try {
      await client.get('/health');
    } catch (err) {
      if (!_settingsCurrent(client)) return;
      _judgeSpace(err);
      _notify();
    }
  }

  void _setTrouble(SpaceTrouble? next) {
    if (next == spaceTrouble) return;
    spaceTrouble = next;
    if (next == null || next == SpaceTrouble.unsupported) return;
    // 这时没有长连接，说明页要的名字和原因得自己去读
    spaces.setSupported(true);
    unawaited(spaces.refresh());
  }

  /// 空间没开着就不拨长连接，先问状态，好了再连。
  Future<void> _probeSpace() async {
    final client = api;
    if (client == null) return;
    await Future.wait([refresh(), spaces.refresh()]);
    if (!_settingsCurrent(client)) return;
    spaceTrouble == null ? connect() : _scheduleReconnect();
  }

  /// 该让说明页挡在前面：不会自己好的，或者还在等、眼下又什么内容都没有。
  bool get spaceBlocked => spaceTrouble != null && (!spaceTrouble!.settling || rooms.isEmpty);

  /// 刚启用、恢复过，或者用户点了重新检查：马上再问一次，不等下一轮。
  Future<void> recheckSpace() {
    _attempt = 0;
    return _probeSpace();
  }

  void _spacesHello(Map<String, dynamic> event) {
    final caps = event['capabilities'];
    spaces.setSupported(caps is Map && caps['spaces'] == true);
    unawaited(spaces.refresh());
    // 刚才问的时候还没起来，长连接先通了
    if (spaceTrouble != null) unawaited(refresh());
    final route = _routeAfterHello;
    _routeAfterHello = null;
    if (route != null) requestRoom(route);
  }

  /// 别的空间多了待批准的事。看着的那个空间走它自己的提醒。
  void _onSpaceNotice(SpaceInfo space) {
    if (_disposed) return;
    final s = notificationStrings?.call() ?? const AppStrings(AppLanguage.zh);
    final title = s.tf('spaces.notice.title', {'space': spaceTitle(space, s), 'count': space.pending});
    final body = s.t('spaces.notice.body'), route = spaceRoute(space.id, '');
    if (foreground || isHostPlatform) {
      activeMobileAlert.value = MobileAlert(
        id: route, roomId: route, title: title, body: body, urgent: true, at: DateTime.now(),
      );
    } else {
      unawaited(Notifier.show(title: title, body: body, roomId: route, urgent: true));
    }
  }

  /// 点开通知：不在它那个空间就先切过去，切不过去就留在原处。
  Future<void> openNotification(String route) async {
    final target = parseSpaceRoute(route);
    if (target == null) return;
    if (target.space != currentSpaceId) {
      try {
        await switchSpace(target.space);
      } catch (err) {
        lastError = describeError(err, notificationStrings?.call() ?? const AppStrings(AppLanguage.zh));
        return _notify();
      }
      if (target.space != currentSpaceId) return;
    }
    if (target.target.isEmpty) return;
    // 扩展要等长连接报过能力才知道能不能打开
    if (target.target.startsWith('extension:') && !extensions.supported) {
      _routeAfterHello = target.target;
    } else {
      requestRoom(target.target);
    }
  }
}
