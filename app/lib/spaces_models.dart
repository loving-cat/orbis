/// 空间清单的数据：回包逐项核对，坏掉的条目丢掉，不认识的状态不当成能用。
library;

import 'dart:math';

const personalSpaceId = 'personal';
final _newSpaceId = RegExp(r'^s[0-9a-f]{10}$');

/// 主机给新空间分配的编号。写进地址、本机偏好和通知之前都要过这一关。
bool validSpaceId(Object? id) => id is String && _newSpaceId.hasMatch(id);

enum SpaceState {
  running, starting, stopping, stopped, failed, problem, unknown;

  static SpaceState parse(Object? raw) => values.firstWhere((state) => state.name == raw, orElse: () => unknown);

  /// 正在变，过一会儿自己会有结果。
  bool get settling => this == starting || this == stopping;
}

class SpaceInfo {
  const SpaceInfo({
    required this.id, required this.name, required this.state, this.unread = 0, this.pending = 0,
    this.reason = '', this.workspace = '', this.defaultModel = '', this.commands = false, this.backupAt,
  });

  final String id, name;
  final SpaceState state;

  /// 未读消息数、等用户批准或确认的数量。
  final int unread, pending;

  /// 下面几项只有运行 Orbis 的这台电脑看得到。
  final String reason, workspace, defaultModel;
  final bool commands;
  final int? backupAt;

  bool get isPersonal => id == personalSpaceId;
  bool get running => state == SpaceState.running;

  /// 按清单看进不进得去。认不出的状态不拦，进去以后以主机的回答为准。
  SpaceTrouble? get trouble => SpaceTrouble.values.where((trouble) => trouble.name == state.name).firstOrNull;

  static SpaceInfo? tryParse(Object? raw) {
    if (raw is! Map) return null;
    final id = raw['id'], name = raw['name'];
    if (id is! String || (id != personalSpaceId && !validSpaceId(id)) || name is! String || name.trim().isEmpty) return null;
    int count(String key) => switch (raw[key]) { final int n when n > 0 => n, _ => 0 };
    String text(String key) => switch (raw[key]) { final String value => value, _ => '' };
    return SpaceInfo(
      id: id, name: name.trim(), state: SpaceState.parse(raw['state']), unread: count('unread'), pending: count('pending'),
      reason: text('reason'), workspace: text('workspace'), defaultModel: text('defaultModel'),
      commands: raw['commands'] == true, backupAt: switch (raw['backupAt']) { final int at when at > 0 => at, _ => null },
    );
  }

  /// 推送只带公开的几项，本机才有的设置沿用上一次读到的。
  SpaceInfo withDetailsOf(SpaceInfo? known) => known == null ? this : SpaceInfo(
    id: id, name: name, state: state, unread: unread, pending: pending,
    reason: known.state == state ? known.reason : '', workspace: known.workspace,
    defaultModel: known.defaultModel, commands: known.commands, backupAt: known.state == state ? known.backupAt : null,
  );
}

/// 整份清单。不是一份完整清单就返回 null，调用方保留原来的。
List<SpaceInfo>? parseSpaces(Object? raw) {
  if (raw is! List) return null;
  final rows = <String, SpaceInfo>{};
  for (final entry in raw) {
    final space = SpaceInfo.tryParse(entry);
    if (space != null) rows.putIfAbsent(space.id, () => space);
  }
  return rows.containsKey(personalSpaceId) ? List.unmodifiable(rows.values) : null;
}

/// 登记表本身读不出来：所有新空间都停着。
class SpacesProblem {
  const SpacesProblem({required this.code, required this.text, required this.canRestore});
  final String code, text;
  final bool canRestore;

  static SpacesProblem? tryParse(Object? raw) => raw is! Map ? null : SpacesProblem(
    code: '${raw['code'] ?? ''}', text: '${raw['text'] ?? ''}', canRestore: raw['canRestore'] == true,
  );
}

/// 连不上的是这个空间，不是整台主机。
enum SpaceTrouble {
  stopped, starting, stopping, failed, problem,
  /// 主机上没有这个空间
  missing,
  /// 登记表坏了
  registry,
  /// 正在换进程，回到一半断了
  unavailable,
  /// 主机的版本还没有空间
  unsupported;

  bool get settling => this == starting || this == stopping || this == unavailable;

  /// 从一次失败里认出是不是空间的事。[status] 是 HTTP 状态码。
  static SpaceTrouble? of({String? code, int? status}) => switch (code) {
    'SPACE_STOPPED' => stopped,
    'SPACE_STARTING' => starting,
    'SPACE_STOPPING' => stopping,
    'SPACE_FAILED' => failed,
    'SPACE_PROBLEM' => problem,
    'SPACE_NOT_FOUND' => missing,
    'SPACE_REGISTRY' => registry,
    'SPACE_UNAVAILABLE' => unavailable,
    // 老版本不认识带空间的地址，只回一个没有编号的 404
    _ => code == null && status == 404 ? unsupported : null,
  };
}

/// 一张表单对应的操作号：同样的内容重发用同一个，点两次或断线重试只做一次。
class OperationKey {
  OperationKey([Random? random]) : _random = random ?? Random.secure();
  final Random _random;
  String _id = '', _content = '';

  String of(String content) {
    if (_id.isEmpty || content != _content) {
      _id = 'op_${[for (var i = 0; i < 16; i++) _random.nextInt(256).toRadixString(16).padLeft(2, '0')].join()}';
      _content = content;
    }
    return _id;
  }
}
