/// 花名册快照、推送与单次保存回执分开处理，既防止旧读取回滚，也避免误报保存失败。
part of 'app_state.dart';

extension _BotRoster on AppState {
  /// 仅以本次 PATCH 的回执确认，刷新或其它设备的改动不改变这笔结果。
  Future<Bot?> _patchBot(String botId, Map<String, dynamic> patch) async {
    final client = api;
    if (_disposed) return null;
    if (client == null) {
      lastError = '服务未连接，无法保存';
      _notify();
      return null;
    }
    final before = botById(botId);
    try {
      final response = await client.patch('/api/bots/$botId', patch);
      if (!_settingsCurrent(client)) return null;
      final saved = response['bot'];
      if (saved is! Map<String, dynamic> ||
          saved['id'] != botId ||
          response['ok'] == false ||
          response['error'] != null) {
        throw const FormatException('服务端未返回已保存的 Bot');
      }
      final bot = Bot.fromJson(saved);
      lastError = null;
      if (identical(before, botById(botId))) applyBotUpdate(bot);
      await refresh();
      return _settingsCurrent(client) ? bot : null;
    } catch (err) {
      if (!_settingsCurrent(client)) return null;
      lastError = '$err';
      _notify();
      return null;
    }
  }

  void _applyRoster(Map<String, dynamic> data, int read) {
    bots = (data['bots'] as List? ?? const [])
        .whereType<Map<String, dynamic>>()
        .map(Bot.fromJson)
        .toList();
    _settingVersions['bots'] = read;
  }

  void _removeBot(String id) {
    bots = bots.where((b) => b.id != id).toList();
    _settingVersions['bots'] = ++_settingSequence;
  }

  void _upsertBot(Bot bot) {
    _settingVersions['bots'] = ++_settingSequence;
    final index = bots.indexWhere((item) => item.id == bot.id);
    bots = index < 0 ? [...bots, bot] : ([...bots]..[index] = bot);
  }
}
