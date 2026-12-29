/// 合并房间消息的 HTTP 快照与请求期间收到的 WebSocket 更新。
library;

import 'dart:convert';

import 'models.dart' show Msg;

typedef _BeforeMessage = ({
  Msg ref,
  String status,
  String text,
  int stepsLen,
  String reactionsKey,
});

String _reactionsKey(Map<String, List<String>> reactions) {
  if (reactions.isEmpty) return '{}';
  final keys = reactions.keys.toList()..sort();
  return jsonEncode({for (final key in keys) key: reactions[key]});
}

class MessageSnapshot {
  /// Msg 及其表态列表都可就地修改，请求发出时按 id 冻结字段值并记住原引用。
  MessageSnapshot.capture(List<Msg>? before)
    : _before = {
        for (final msg in before ?? const <Msg>[])
          msg.id: (
            ref: msg,
            status: msg.status,
            text: msg.text,
            stepsLen: msg.steps.length,
            reactionsKey: _reactionsKey(msg.reactions),
          ),
      };

  final Map<String, _BeforeMessage> _before;

  List<Msg> merge({required List<Msg>? current, required List<Msg> fetched}) {
    final currentById = {
      for (final msg in current ?? const <Msg>[]) msg.id: msg,
    };
    final history = <String, Msg>{};
    for (final remote in fetched) {
      // 派活交付后，服务端将过程标为 internal。它也不能作为本地新消息重新加入。
      if (remote.isInternal) {
        currentById.remove(remote.id);
        continue;
      }
      final local = currentById[remote.id];
      final before = _before[remote.id];
      if (local != null) {
        history[remote.id] = _choose(local, remote, before);
      } else if (before == null) {
        history[remote.id] = remote;
      }
    }

    // 每组新增消息记在随后第一条已合入的兄弟名下。记录累计条数，
    // 即使 GET 里的兄弟顺序变了，新增消息也能按本地顺序取出。
    final additions = <Msg>[];
    final insertThrough = <String, int>{};
    var anchored = 0;
    for (final msg in currentById.values) {
      if (history.containsKey(msg.id)) {
        if (anchored < additions.length) {
          anchored = additions.length;
          insertThrough[msg.id] = anchored;
        }
      } else if (!_before.containsKey(msg.id)) {
        additions.add(msg);
      }
    }

    final merged = <Msg>[];
    var inserted = 0;
    for (final msg in history.values) {
      final end = insertThrough[msg.id] ?? 0;
      while (inserted < end) {
        merged.add(additions[inserted++]);
      }
      merged.add(msg);
    }
    merged.addAll(additions.skip(inserted));
    return merged;
  }

  static Msg _choose(Msg current, Msg fetched, _BeforeMessage? before) {
    if (current.isLive) {
      if (!fetched.isLive) return fetched;
      if (current.text.length != fetched.text.length) {
        return current.text.length > fetched.text.length ? current : fetched;
      }
      return current.steps.length > fetched.steps.length ? current : fetched;
    }
    // 等回话时才收尾的比快照新。早就收尾、服务端却说还在跑的（重连时先标成中断），以服务端为准。
    if (before == null) return fetched.isLive ? current : fetched;
    final changed = !identical(before.ref, current) ||
        before.status != current.status ||
        before.text != current.text ||
        before.reactionsKey != _reactionsKey(current.reactions);
    return changed ? current : fetched;
  }
}
