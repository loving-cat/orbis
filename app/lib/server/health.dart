import 'dart:convert';
import 'dart:io' show Platform;
import 'dart:typed_data';

import 'state_problem.dart';

/// 健康响应正文的原始字节上限。
const maxHealthResponseBytes = 64 * 1024;

/// 读取有大小上限的 UTF8 正文；超限立即停止消费并返回 null。
Future<String?> readHealthResponseBody(Stream<List<int>> chunks) async {
  final bytes = BytesBuilder();
  await for (final chunk in chunks) {
    if (chunk.length > maxHealthResponseBytes - bytes.length) return null;
    bytes.add(chunk);
  }
  return utf8.decode(bytes.takeBytes());
}

/// 校验本机服务端健康响应：成功标记与非空的服务名称、版本缺一不可。
bool isOrbisHealthResponse(String body) {
  try {
    final value = jsonDecode(body);
    if (value is! Map<String, dynamic>) return false;
    final name = value['serverName'];
    final version = value['version'];
    return value['ok'] == true &&
        name is String &&
        name.trim().isNotEmpty &&
        version is String &&
        version.trim().isNotEmpty;
  } on FormatException {
    return false;
  }
}

/// 服务端要不要本机请求也带 token（`/health` 的 `auth` 字段）。
///
/// 服务器模式（服务端设了 `ORBIS_TOKEN`，旧名 `ORBIS_TOKEN` 也认）回 `token`；本机部署回 `local`。
/// 旧版服务端没有这个字段，按 `local` 处理。
bool healthRequiresToken(String body) {
  try {
    final value = jsonDecode(body);
    return value is Map<String, dynamic> && value['auth'] == 'token';
  } on FormatException {
    return false;
  }
}

/// `/health` 里的本机身份（只有本机信任模式才会返回）。
///
/// 用途：端口上可能跑着**另一个数据目录**的 Orbis（野实例）。桌面端必须能
/// 分辨「这是我该复用的那个」还是「别人的实例」——否则会连到错的库，
/// 用户看到的是「消息丢了」。公网/服务器模式服务端不会返回这两项。
class HealthIdentity {
  const HealthIdentity({this.dataDir = '', this.pid = 0});

  final String dataDir;
  final int pid;

  static HealthIdentity? fromHealth(String body) {
    try {
      final value = jsonDecode(body);
      if (value is! Map<String, dynamic>) return null;
      final dir = value['dataDir'];
      final pid = value['pid'];
      return HealthIdentity(
        dataDir: dir is String ? dir : '',
        pid: pid is num ? pid.toInt() : 0,
      );
    } on FormatException {
      return null;
    }
  }
}

/// 规范化数据目录，供跨平台比对：统一成 `/`、去末尾斜杠、
/// Windows 不区分大小写（盘符根保留 `C:/`）。
String normalizeDataDir(String path) {
  var p = path.trim().replaceAll('\\', '/');
  while (p.length > 1 && p.endsWith('/')) {
    p = p.substring(0, p.length - 1);
  }
  if (p.length == 2 && p.endsWith(':')) p = '$p/';
  if (Platform.isWindows) p = p.toLowerCase();
  return p;
}

/// 把「可能是相对路径」的数据目录解析成绝对路径。
///
/// 为什么要这一步：服务端读 `ORBIS_HOME` 时是 `path.resolve(...)`，而它的
/// `path.resolve` 是拿**自己的工作目录**当基准的（启动器把 cwd 设成 `server/`）。
/// 所以用户写 `ORBIS_HOME=data` 时，服务端实际用的是 `<server 目录>/data`；
/// App 这边如果只 `trim()` 一下就拿去比对，永远对不上 —— 于是把自己的服务端
/// 当成「别人的野实例」，连抢两个端口后报启动失败。
///
/// 不引 `package:path`（它只是传递依赖，直接 import 会触发
/// `depend_on_referenced_packages`），手写这点归一已经够：斜杠统一、
/// 绝对路径原样、相对路径拼到 [base] 上、再消掉 `.` / `..`。
String resolveDataDirPath(String raw, {String base = ''}) {
  final path = raw.trim().replaceAll('\\', '/');
  if (path.isEmpty) return '';
  if (_isAbsolutePath(path)) return _collapsePath(path);
  final root = base.trim().replaceAll('\\', '/');
  if (root.isEmpty) return _collapsePath(path);
  return _collapsePath(root.endsWith('/') ? '$root$path' : '$root/$path');
}

bool _isAbsolutePath(String p) {
  if (Platform.isWindows) {
    return RegExp(r'^[A-Za-z]:/').hasMatch(p) || p.startsWith('//');
  }
  return p.startsWith('/');
}

/// 消掉 `.` / `..` / 重复斜杠，**保住根**（`/` 或 `C:/`）。
String _collapsePath(String p) {
  var rest = p;
  var root = '';
  final drive = RegExp(r'^[A-Za-z]:').firstMatch(rest);
  if (Platform.isWindows && drive != null) {
    root = drive.group(0)!;
    rest = rest.substring(root.length);
  } else if (rest.startsWith('//')) {
    root = '//';
    rest = rest.substring(2);
  } else if (rest.startsWith('/')) {
    root = '/';
    rest = rest.substring(1);
  }
  final out = <String>[];
  for (final seg in rest.split('/')) {
    if (seg.isEmpty || seg == '.') continue;
    if (seg == '..') {
      if (out.isNotEmpty && out.last != '..') {
        out.removeLast();
      } else if (root.isEmpty) {
        out.add('..');
      }
      continue;
    }
    out.add(seg);
  }
  final joined = out.join('/');
  if (root.isEmpty) return joined;
  if (joined.isEmpty) return root.endsWith('/') ? root : root;
  return root.endsWith('/') ? '$root$joined' : '$root/$joined';
}

/// 端口上的 Orbis 是不是**期望的数据目录**。
///
/// 旧版服务端没有 `dataDir` 字段 → 兼容通过（不能因为认不出就拒绝复用，
/// 否则用户从旧版升级后每次启动都要换端口）。
bool healthMatchesDataDir(String body, String expectedDataDir) {
  final expected = expectedDataDir.trim();
  if (expected.isEmpty) return true;
  final identity = HealthIdentity.fromHealth(body);
  if (identity == null) return false;
  final actual = identity.dataDir.trim();
  if (actual.isEmpty) return true;
  return normalizeDataDir(actual) == normalizeDataDir(expected);
}

/// 服务端没显式配数据目录时的默认位置（与 server/src/config.js 的
/// `resolveHomeDir` 逐字对齐）。
///
/// 桌面端用自己的设置判断「端口上是不是我的实例」时要拿它比对。
String? defaultLocalDataDir() {
  final home = Platform.environment['HOME'] ?? Platform.environment['USERPROFILE'];
  if (home == null || home.isEmpty) return null;
  String pick(String base) => '$base/orbis/data';
  return switch (Platform.operatingSystem) {
    'macos' => pick('$home/Library/Application Support'),
    'windows' => () {
        final localAppData = Platform.environment['LOCALAPPDATA'];
        final appData = Platform.environment['APPDATA'] ?? '$home/AppData/Roaming';
        final base = (localAppData != null && localAppData.trim().isNotEmpty)
            ? localAppData.trim()
            : appData;
        return pick(base);
      }(),
    _ => () {
        final xdg = Platform.environment['XDG_DATA_HOME'];
        final base = (xdg != null && xdg.trim().isNotEmpty)
            ? xdg.trim()
            : '$home/.local/share';
        return pick(base);
      }(),
  };
}

/// 服务端停在启动前的原因（`/health`）：1.7 的数据还没迁移，或者数据文件用不了（[problem]）。
///
/// 服务端发现「1.7 旧目录有数据、新目录还没有」时会以**待迁移模式**启动：
/// 它只回 `/health`，不建空库、不生成密钥与证书。这时 App 不该让用户进到
/// 一页空聊天里以为数据丢了，而要把命令摆在他面前。
class MigrationStatus {
  const MigrationStatus({
    required this.needed,
    this.legacyDataDir = '',
    this.targetDataDir = '',
    this.command = '',
    this.problem,
  });

  /// 现在进不去，要先处理数据。
  final bool needed;
  final String legacyDataDir;
  final String targetDataDir;

  /// 服务端给的真实可执行命令（`"node" "server/src/index.js" migrate …`）。
  ///
  /// ★ 桌面安装包没有把 `orbis` 放进 PATH，旧的回退拼接在桌面端**跑不了** ——
  ///   服务端从 `/health` 里把真实命令带下来，App 只负责展示/执行它。
  final String command;

  /// 数据文件用不了时的说明；null = 要做的是迁移。
  final StateProblem? problem;

  static const none = MigrationStatus(needed: false);

  /// 可以直接粘进终端的迁移命令。
  ///
  /// 优先用服务端下发的 `command`；老服务端没有这个字段时回退到旧拼接
  /// （CLI / npm 安装的用户可以用 `orbis migrate`）。
  String get migrateCommand {
    if (command.trim().isNotEmpty) return command;
    final from = legacyDataDir.isEmpty ? '' : '--from "$legacyDataDir" ';
    final to = targetDataDir.isEmpty ? '' : '--to "$targetDataDir"';
    return 'orbis migrate $from$to'.trim();
  }

  static MigrationStatus fromHealth(String body) {
    try {
      final value = jsonDecode(body);
      if (value is! Map<String, dynamic>) return none;
      final problem = StateProblem.fromHealth(value);
      if (problem != null) return MigrationStatus(needed: true, problem: problem);
      final needed = value['needsMigration'] == true;
      if (!needed) return none;
      final legacy = value['legacyDataDir'];
      final target = value['targetDataDir'];
      final command = value['migrateCommand'];
      return MigrationStatus(
        needed: true,
        legacyDataDir: legacy is String ? legacy : '',
        targetDataDir: target is String ? target : '',
        command: command is String ? command : '',
      );
    } on FormatException {
      return none;
    }
  }
}
