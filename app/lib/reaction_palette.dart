// 表态（reaction）的唯一真源：快捷表情、情绪分类、事件载体。
//
// ## 为什么单独一个文件
//
// 服务端 `server/src/reactions.js` 是同一套表；Phase 2 的头像微表情也要按
// `ReactionMood` 做反应，所以分类只能有**一份**，界面/头像/统计都从这里读。
//
// ## actorId 是稳定 ID
//
//   · 用户：`'user'`
//   · Bot：`'bot:<botId>'`
//
// 展示名一律按 id 现查（`state.botById(id)?.name`），Bot 改名后 tooltip
// 和上下文会立刻同步 —— 绝不把名字存进表态。

import 'package:flutter/foundation.dart';

/// 表态的情绪档位（与服务端 reactions.js 的 MOOD_TABLE 一致）。
enum ReactionMood { positive, playful, skeptical, negative, neutral }

/// 悬停快捷行里的 8 个高频表情（顺序固定，与服务端 QUICK_REACTION_EMOJIS 一致）。
const List<String> quickReactionEmojis = [
  '👍',
  '👎',
  '🐶',
  '🙄',
  '😂',
  '🔥',
  '❤️',
  '🤔',
];

/// 展开面板里的常用工作群表情（含快捷行那 8 个去重后的全集）。
const List<String> extendedReactionEmojis = [
  '👍',
  '👎',
  '🐶',
  '🙄',
  '😂',
  '🔥',
  '❤️',
  '🤔',
  '🎉',
  '👏',
  '👀',
  '😎',
  '✅',
  '🙏',
  '💡',
  '🤝',
  '😅',
  '😢',
  '🙌',
  '💯',
  '🤣',
  '🤨',
  '😬',
  '✨',
];

const Map<String, ReactionMood> _moodByEmoji = {
  '👍': ReactionMood.positive,
  '🔥': ReactionMood.positive,
  '❤️': ReactionMood.positive,
  '🎉': ReactionMood.positive,
  '👏': ReactionMood.positive,
  '✅': ReactionMood.positive,
  '🙌': ReactionMood.positive,
  '💯': ReactionMood.positive,
  '🐶': ReactionMood.playful,
  '😂': ReactionMood.playful,
  '🤣': ReactionMood.playful,
  '👀': ReactionMood.playful,
  '😎': ReactionMood.playful,
  '🤝': ReactionMood.playful,
  '🫶': ReactionMood.playful,
  '✨': ReactionMood.playful,
  '🙄': ReactionMood.skeptical,
  '🤔': ReactionMood.skeptical,
  '😅': ReactionMood.skeptical,
  '😬': ReactionMood.skeptical,
  '🤨': ReactionMood.skeptical,
  '👎': ReactionMood.negative,
  '😢': ReactionMood.negative,
  '😭': ReactionMood.negative,
  '💢': ReactionMood.negative,
  '😤': ReactionMood.negative,
};

/// 表情 → 情绪；未收录的合法表情是 [ReactionMood.neutral]。
ReactionMood reactionMoodOf(String emoji) =>
    _moodByEmoji[emoji.trim()] ?? ReactionMood.neutral;

/// 一条表态事件的统一信号源（`AppState.lastReactionEvent`）。
///
/// Phase 2 的头像据此做微表情；现在只用于测试与后续联动。
@immutable
class ReactionEvent {
  const ReactionEvent({
    required this.roomId,
    required this.msgId,
    required this.actorId,
    required this.emoji,
    required this.added,
    required this.at,
    this.targetAuthorId,
  });

  final String roomId;
  final String msgId;

  /// `'user'` 或 `'bot:<botId>'`（稳定 ID，不是显示名）。
  final String actorId;
  final String emoji;
  final bool added;
  final DateTime at;

  /// 被表态那条消息的 authorId：用户消息为 null，Bot 消息为对应 botId。
  ///
  /// 任意头像都能 O(1) 判断「这条表态是不是给自己的」：
  /// `event.targetAuthorId == seed || event.botId == seed`。
  final String? targetAuthorId;

  ReactionMood get mood => reactionMoodOf(emoji);

  bool get byUser => actorId == 'user';

  /// `'bot:<id>'` → `<id>`；用户返回 null。
  String? get botId =>
      actorId.startsWith('bot:') ? actorId.substring(4) : null;
}
