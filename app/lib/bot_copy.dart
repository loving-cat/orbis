/// 从其他空间复制 Bot：读那边有哪些，把改好的内容交给现在这个空间新建。不切换空间。
library;

import 'app_state.dart';
import 'models.dart';

/// 另一个空间里的 Bot。
Future<List<Bot>> botsInSpace(AppState state, String space) async {
  final data = await state.spaceApi(space)?.get('/api/bots');
  return [
    for (final raw in data?['bots'] as List? ?? const [])
      if (raw is Map<String, dynamic>) Bot.fromJson(raw),
  ];
}

/// 新建一份，返回新 Bot。同样的 [opId] 重发只建一个；中途换了空间或主机返回 null，失败照原样抛给界面。
Future<Bot?> copyBotHere(AppState state, String opId, Map<String, dynamic> content) async {
  final client = state.api, place = (state.serverUrl, state.currentSpaceId);
  if (client == null) return null;
  final data = await client.post('/api/bots/copy', {'opId': opId, ...content});
  if (place != (state.serverUrl, state.currentSpaceId)) return null;
  final bot = Bot.fromJson((data['bot'] as Map).cast<String, dynamic>());
  state.applyBotUpdate(bot);
  return bot;
}
