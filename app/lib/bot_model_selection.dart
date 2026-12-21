import 'app_state.dart';
import 'model_selection_save.dart';
import 'models.dart';

final _selections = ModelSelectionSaves();

/// 将模型写入队列绑定到原服务端和 Bot，成功响应只回写仍相同的连接。
ModelSelectionSave botModelSelection(AppState state, Bot bot) {
  final api = state.api;
  final id = bot.id;
  return _selections.forBot(
    scope: api ?? state,
    botId: id,
    initialValue: bot.model ?? '',
    save: (value) async {
      if (api == null) throw StateError('未连接服务端');
      final before = state.botById(id);
      final response = await api.patch('/api/bots/${Uri.encodeComponent(id)}', {
        'model': value,
      });
      final raw = response['bot'];
      if (raw is! Map) throw StateError('模型保存响应无效');
      final updated = Bot.fromJson(raw.cast<String, dynamic>());
      final confirmed = (updated.model ?? '').trim();
      if (updated.id != id || confirmed.isEmpty != value.isEmpty) {
        throw StateError('模型保存响应不一致');
      }
      if (identical(state.api, api) && identical(state.botById(id), before)) {
        state.applyBotUpdate(updated);
      }
      return confirmed;
    },
  );
}

final _thinkingSelections = ModelSelectionSaves();

/// 每个 Bot 的思考档位独立排队。等待 updateBot 内的刷新完成，旧快照不能晚于下一笔写入。
ModelSelectionSave botThinkingSelection(AppState state, Bot bot) {
  final api = state.api;
  final id = bot.id;
  return _thinkingSelections.forBot(
    scope: api ?? state,
    botId: id,
    initialValue: bot.thinking ?? '',
    save: (level) async {
      // 这笔可能在面板关闭或换服后才出队，不能把旧选择发给新服务。
      if (!identical(state.api, api)) throw StateError('服务端已切换');
      final saved = await state.updateBotConfirmed(id, {'thinking': level});
      if (!identical(state.api, api) || saved?.thinking != level) {
        throw StateError('思考等级保存未确认');
      }
      return level;
    },
  );
}
