/// 会翻页的假服务端：回话规则和 server/src/http-history.js 一样。
library;

import 'dart:async';
import 'dart:math' as math;

import 'package:pi_bot/api.dart';

class HistoryApi extends Api {
  HistoryApi(this.rooms) : super('http://history.test', '');

  /// 会话 → 全部消息，旧的在前
  final Map<String, List<Map<String, dynamic>>> rooms;

  /// 要过哪些页，一次一条
  final asked = <Map<String, String>>[];

  /// 每次回了几条消息
  final sent = <int>[];

  /// 服务端的钟，每次改动和回话都往前走
  int clock = 1000;

  /// 旧版服务端：不认翻页参数，也不会只发变过的
  bool old = false;
  bool down = false;

  /// 不为空就等它放行再回话
  Completer<void>? gate;

  static Map<String, dynamic> msg(int i, {String room = 'r', String? text, Map<String, dynamic> extra = const {}}) => {
    'id': 'm$i',
    'roomId': room,
    'authorType': 'user',
    'authorName': '我',
    'text': text ?? '第 $i 条',
    'status': 'done',
    'createdAt': i + 1,
    ...extra,
  };

  void add(int i, {String room = 'r'}) => rooms[room]!.add({...msg(i, room: room), 'updatedAt': ++clock});

  void change(int i, Map<String, dynamic> patch, {String room = 'r'}) {
    final list = rooms[room]!, at = list.indexWhere((m) => m['id'] == 'm$i');
    list[at] = {...list[at], 'updatedAt': ++clock, ...patch};
  }

  @override
  Future<Map<String, dynamic>> get(String path, {Map<String, String>? query}) async {
    final roomId = RegExp(r'^/api/rooms/([^/]+)/messages$').firstMatch(path)?.group(1);
    if (roomId == null) return {};
    final q = query ?? const {};
    asked.add(q);
    final wait = gate;
    if (wait != null) await wait.future;
    if (down) throw ApiException('连不上');
    final all = rooms[roomId] ?? const [];
    final limit = int.parse(q['limit'] ?? '100');
    final id = old ? null : q['before'] ?? q['after'] ?? q['around'];
    if (id == null) {
      final from = math.max(0, all.length - limit), page = all.sublist(from);
      final since = old ? null : int.tryParse(q['since'] ?? '');
      final fresh = [
        for (final m in page)
          if (since == null || (m['updatedAt'] as int? ?? 0) >= since || m['status'] == 'streaming') m,
      ];
      sent.add(fresh.length);
      return {
        'messages': fresh,
        if (since != null)
          'page': [
            for (final m in page)
              if ((m['meta'] as Map?)?['internal'] != true) [m['id'], m['updatedAt']],
          ],
        if (!old) 'older': from > 0 ? page.first['id'] : null,
        if (!old) 'at': ++clock,
      };
    }
    final at = all.indexWhere((m) => m['id'] == id);
    if (at < 0) throw ApiException('消息不存在', status: 404, code: 'MESSAGE_NOT_FOUND');
    final around = q['around'] != null;
    final size = around ? (limit / 2).ceil() : limit;
    final from = q['after'] != null ? at + 1 : math.max(0, at - size);
    final to = q['before'] != null ? at : math.min(all.length, at + 1 + size);
    final page = all.sublist(from, to);
    return {
      'messages': page,
      if (q['after'] == null) 'older': from > 0 ? page.first['id'] : null,
      if (q['before'] == null) 'newer': to < all.length ? page.last['id'] : null,
    };
  }
}
