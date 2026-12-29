import 'dart:async';

import 'package:flutter/material.dart';

import '../l10n/l10n.dart';
import '../models.dart';
import '../scope.dart';
import '../text_utils.dart';
import '../theme.dart';

/// 侧栏搜索的「聊天内容」：在全部聊天记录里找，新的在前，点一下打开会话并跳到那条。
class ChatSearchHits extends StatefulWidget {
  const ChatSearchHits({super.key, required this.query, required this.nothing, required this.onOpen});

  final String query;

  /// 聊天内容里也没找到时显示的
  final Widget nothing;
  final void Function(Room room, String messageId) onOpen;

  @override
  State<ChatSearchHits> createState() => _ChatSearchHitsState();
}

class _ChatSearchHitsState extends State<ChatSearchHits> {
  /// 一次多列这么多；服务端最多给 1000 条
  static const _step = 50, _most = 1000;

  Timer? _wait;

  /// 上一次搜到的；换了词也先留着，新的到了再换，不闪。null = 还没搜完第一次
  List<Map<String, dynamic>>? _hits;
  bool _more = false;

  @override
  void initState() {
    super.initState();
    _schedule();
  }

  @override
  void didUpdateWidget(ChatSearchHits oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.query != widget.query) _schedule();
  }

  @override
  void dispose() {
    _wait?.cancel();
    super.dispose();
  }

  /// 停下来不打字了再搜
  void _schedule() {
    _wait?.cancel();
    _wait = Timer(const Duration(milliseconds: 300), _search);
  }

  /// 每次都从最新的要起：消息的先后和时间有时对不上，只要「更早的」会漏
  Future<void> _search([int limit = _step]) async {
    final query = widget.query;
    var hits = const <Map<String, dynamic>>[];
    var more = false;
    try {
      final res = await AppScope.read(context).api?.get('/api/search', query: {'q': query, 'limit': '$limit'});
      hits = ((res?['hits'] as List?) ?? const []).whereType<Map<String, dynamic>>().toList();
      more = res?['more'] == true;
    } catch (_) {
      // 断线，或者旧版服务端不会搜内容：会话名照样能搜，已经列出来的留着
      if (limit > _step) return;
    }
    if (!mounted || query != widget.query) return;
    setState(() {
      _hits = hits;
      _more = more;
    });
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final hits = _hits;
    if (hits == null) return const SizedBox.shrink();
    final rooms = {for (final room in state.rooms) room.id: room};
    final rows = [
      for (final hit in hits)
        if (rooms[hit['roomId']] case final room?)
          _row(
            room,
            hit,
            hit['authorType'] == 'user'
                ? s.t('rooms.me')
                : state.botById(hit['authorId'] as String?)?.name ?? (hit['authorName'] as String? ?? ''),
          ),
    ];
    if (rows.isEmpty) return widget.nothing;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(10, 14, 10, 4),
          child: Text(s.t('rooms.searchHits'), style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary)),
        ),
        ...rows,
        if (_more)
          TextButton(
            onPressed: hits.length < _most ? () => _search(hits.length + _step) : null,
            style: TextButton.styleFrom(foregroundColor: PB.textTertiary),
            child: Text(s.tf('rooms.searchMore', {'n': '${hits.length}'}), style: const TextStyle(fontSize: PB.fsXs)),
          ),
      ],
    );
  }

  Widget _row(Room room, Map<String, dynamic> hit, String who) => InkWell(
    borderRadius: BorderRadius.circular(PB.rLg),
    onTap: () => widget.onOpen(room, hit['id'] as String),
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  room.name,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: PB.fsSm, fontWeight: FontWeight.w600, color: PB.textPrimary),
                ),
              ),
              const SizedBox(width: 8),
              Text(
                formatTime((hit['at'] as num?)?.toInt() ?? 0),
                style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
              ),
            ],
          ),
          const SizedBox(height: 3),
          Text.rich(
            TextSpan(
              children: [
                TextSpan(text: '$who：'),
                ..._marked(stripMarkdown(hit['text'] as String? ?? '')),
              ],
            ),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: PB.fsSm, height: 1.35, color: PB.textTertiary),
          ),
        ],
      ),
    ),
  );

  /// 把搜的词标出来
  Iterable<TextSpan> _marked(String text) sync* {
    final words = widget.query.split(RegExp(r'\s+')).where((w) => w.isNotEmpty).map(RegExp.escape);
    var from = 0;
    if (words.isNotEmpty) {
      for (final hit in RegExp(words.join('|'), caseSensitive: false).allMatches(text)) {
        yield TextSpan(text: text.substring(from, hit.start));
        yield TextSpan(
          text: hit.group(0),
          style: TextStyle(color: PB.textPrimary, fontWeight: FontWeight.w600),
        );
        from = hit.end;
      }
    }
    yield TextSpan(text: text.substring(from));
  }
}
