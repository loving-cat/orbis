import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../theme.dart';
import 'blob_avatar.dart';
import 'main_bot_mark.dart';

/// 手机主控入口固定在滚动区之外，不覆盖服务端的隐藏与置顶偏好。
class MobileMainBot extends StatefulWidget {
  const MobileMainBot({
    super.key,
    required this.bot,
    required this.state,
    required this.onOpen,
    required this.room,
    required this.row,
    required this.child,
  });

  final Bot bot;
  final AppState state;
  final ValueChanged<Room> onOpen;
  final Room? room;
  final Widget Function(Room room) row;
  final Widget child;

  static Bot? selected(AppState state) {
    if (kIsWeb ||
        (defaultTargetPlatform != TargetPlatform.android &&
            defaultTargetPlatform != TargetPlatform.iOS)) {
      return null;
    }
    // 主控可能还没有随 hello 到达。AppState.mainBot 的首项回退不用于判定身份。
    return state.bots.where((b) => b.isMain).firstOrNull;
  }

  static bool matches(Room r, Bot bot) =>
      r.kind == 'dm' && r.botIds.length == 1 && r.botIds.single == bot.id;

  @override
  State<MobileMainBot> createState() => _MobileMainBotState();
}

class _MobileMainBotState extends State<MobileMainBot> {
  bool _opening = false;

  Future<void> _open() async {
    if (_opening) return;
    final room = widget.room;
    if (room != null) return widget.onOpen(room);
    // 删除私聊后只保留入口。不能在重建列表、筛选或重连时自动补建私聊和问候。
    final state = widget.state;
    final api = state.api;
    final bot = widget.bot;
    _opening = true;
    try {
      final restored = await state.ensureDm(bot.id);
      if (mounted &&
          restored != null &&
          identical(api, state.api) &&
          widget.bot.id == bot.id &&
          MobileMainBot.matches(restored, bot)) {
        widget.onOpen(restored);
      }
    } finally {
      _opening = false;
    }
  }

  Widget _shortcut() {
    final bot = widget.bot;
    final room = widget.room;
    return ListTile(
      onTap: _open,
      contentPadding: const EdgeInsets.symmetric(horizontal: 10),
      horizontalTitleGap: 12,
      trailing: room == null
          ? null
          : IconButton(
              tooltip: L10n.s(context).t('rooms.unhide'),
              icon: const Icon(LucideIcons.eye, size: 18),
              onPressed: () =>
                  widget.state.updateRoom(room.id, {'hidden': false}),
            ),
      leading: BlobAvatar(
        seed: bot.id,
        color: PB.colorFor(bot.id),
        emoji: usesOrbisMark(bot.emoji) ? null : bot.emoji,
        ring: true,
        animate: false,
        size: 40,
      ),
      title: Text(
        bot.name,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          fontSize: PB.fsBase,
          fontWeight: FontWeight.w600,
          color: PB.textPrimary,
        ),
      ),
      subtitle: Text(
        L10n.s(context).t('bots.manager'),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(fontSize: PB.fsSm, color: PB.textSecondary),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final room = widget.room;
    return Column(
      children: [
        ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 680),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(8, 2, 8, 2),
            child: room == null || room.hidden ? _shortcut() : widget.row(room),
          ),
        ),
        Expanded(child: widget.child),
      ],
    );
  }
}
