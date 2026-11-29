import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'health.dart';
import 'locate.dart';
import 'options.dart';
import 'port_picker.dart';
import 'server_log.dart';
import 'supervisor.dart';

/// 本机服务端启动编排。
///
/// 按顺序执行，每一步失败都返回可读的原因：
///   1. `/health` 有应答 → 直接复用（已有服务端时不再启动新进程）；
///   2. 定位服务端入口：用户设置 → `ORBIS_SERVER` → exe 同级 → 上层目录；
///   3. 定位 node：用户设置 → `ORBIS_NODE` → exe 同级 → Program Files → PATH，
///      并校验版本（SDK 要求 >=22.19.0）；
///   4. `node_modules` 缺失时执行 `npm install`（并发/重试共享同一个 Future）；
///   5. 启动进程（stdout/stderr 由操作系统重定向到日志文件），轮询 `/health`。
/// 状态目录名的两条来源：新版品牌名与旧版。
///
/// 与服务端 `server/src/config.js` 的 `HOME_DIR_NAME` / `LEGACY_HOME_DIR_NAME`
/// 必须逐字一致 —— 它们决定 App 日志目录和服务端数据目录是不是同一个父目录。
const stateDirNameNew = 'orbis';
const stateDirNameLegacy = 'pi-bot';

/// 选一个状态目录名：**2.0 起固定用新名**。
///
/// ★ 为什么不再"旧目录存在就沿用"：
///   服务端 2.0 已经删掉了旧数据目录的回退（见 `config.js` 的 `resolveHomeDir`），
///   数据统一在 `<数据根>/orbis/data`，由 `orbis migrate` 复制过来。
///   App 侧如果还留在旧目录，就会出现"App 的日志/pid 在旧目录、
///   服务端的数据在新目录"的分叉 —— 排查时最费事的那种。
///
///   旧目录里的 pid 仍然有用：**安装器**升级时会读
///   `%LOCALAPPDATA%\pi-bot\server.pid` 停掉 1.7 还在跑的 node.exe（见 orbis.iss）， // legacy-guard-ok: 讲安装器为什么要读旧目录
///   那跟 App 自己的状态目录是两件事。
///
/// @param base 父目录（如 `~/Library/Application Support`）
/// @param exists 保留参数（老调用点传了也不报错；2.0 不再用它做判断）
String resolveStateDirName(String base, {bool Function(String path)? exists}) {
  return stateDirNameNew;
}

class LocalServerLauncher {
  LocalServerLauncher({
    Directory? stateDir,
    ServerLaunchOptions options = const ServerLaunchOptions(),
  }) : this._(stateDir ?? defaultStateDir(), options);

  LocalServerLauncher._(this.stateDir, ServerLaunchOptions options)
    : _options = options,
      supervisor = ServerSupervisor(stateDir),
      log = ServerLog(
        File('${stateDir.path}${Platform.pathSeparator}server.log'),
      );

  /// 每个平台放本组件自己的小文件（日志 / pid / 启动脚本）的位置。
  ///
  /// Windows 是 `%LOCALAPPDATA%\<品牌>`，macOS 是
  /// `~/Library/Application Support/<品牌>` —— 不能用临时目录（重启就没了）。
  ///
  /// ★ 品牌名 v1.7 起从 `pi-bot` 换成 `orbis`（服务端同样改了，见 —— legacy-guard-ok: 讲品牌历史
  ///   `server/src/config.js` 的 `resolveHomeDir`）。老用户的日志和 pid
  ///   都在 `Orbis` 下，服务端也还在读 `Orbis/data` —— 两边必须用
  ///   **同一个**判定，否则会出现「App 日志在新目录、服务端数据在旧目录」的分叉。
  static Directory defaultStateDir() {
    final sep = Platform.pathSeparator;
    String base;
    if (Platform.isWindows) {
      base = Platform.environment['LOCALAPPDATA'] ?? Directory.systemTemp.path;
    } else if (Platform.isMacOS) {
      final home = Platform.environment['HOME'] ?? '~';
      base = '$home/Library/Application Support';
    } else {
      base =
          Platform.environment['XDG_STATE_HOME'] ??
          '${Platform.environment['HOME'] ?? '~'}/.local/state';
    }
    final dir = Directory('$base$sep${resolveStateDirName(base)}');
    try {
      dir.createSync(recursive: true);
    } catch (_) {}
    return dir;
  }

  final Directory stateDir;
  final ServerSupervisor supervisor;
  final ServerLog log;

  /// 用户配置（改了就换路径 / 换数据目录）
  ServerLaunchOptions _options;
  ServerLaunchOptions get options => _options;
  set options(ServerLaunchOptions value) {
    if (_options != value) {
      _entryPath = null;
      _nodePath = null;
      _nodeVersion = null;
      _depsFuture = null;
    }
    _options = value;
  }

  String? _entryPath;
  String? _nodePath;
  String? _nodeVersion;
  String? _lastBaseUrl;
  Process? _serverProcess;
  bool _spawning = false;
  bool _diedDuringStart = false;
  Future<String?>? _depsFuture;

  /// 本机地址（统一用回环地址，换端口只影响端口部分）。
  String _urlFor(int port) => 'http://127.0.0.1:$port';

  /// 期望的数据目录：显式配置优先，其次继承来的 `ORBIS_HOME`，最后服务端默认位置。
  ///
  /// 端口上若有**另一数据目录**的 Orbis（野实例），绝不能复用 ——
  /// 连上去就是「消息丢了」。这里和服务端 /health 的 dataDir 比对。
  ///
  /// ★ 两个必须与服务端对齐的点，不对齐就会出现「App 不认自己刚起的服务端」：
  ///   1. **`ORBIS_HOME` 也算数**。启动器只把 `ORBIS_HOME` 传给子进程（设了才传），
  ///      但子进程会继承本 App 的环境变量 —— 用户在终端里 export 了一个，
  ///      服务端就真去用它了。这边如果不看，就会拿默认目录去比，永远不等。
  ///   2. **相对路径要按服务端的 cwd 解析**。服务端做的是 `path.resolve(home)`，
  ///      基准是自己的工作目录（启动器把 cwd 设成 `server/`）。
  ///      用户写 `ORBIS_HOME=data` 时它实际用的是 `<server>/data`。
  String get expectedDataDir {
    final raw = _options.data.isNotEmpty
        ? _options.data
        : (Platform.environment['ORBIS_HOME'] ?? '');
    if (raw.trim().isEmpty) return defaultLocalDataDir() ?? '';
    // 基准 = 服务端实际的工作目录；还没定位到 entry 时（启动早期）
    // 只能退回当前目录 —— 那种时候也没在比对，不影响。
    final base = serverDir ?? Directory.current.path;
    final resolved = resolveDataDirPath(raw, base: base);
    return resolved.isEmpty ? raw.trim() : resolved;
  }

  /// 一键迁移：用内置 node 跑 `server/src/index.js migrate --from … --to …`。
  ///
  /// ★ 为什么不能指望 `orbis migrate`：Windows 安装包与 macOS `.app` 都没把
  ///   `orbis` 放进 PATH，桌面老用户根本敲不了（P0-1）。
  ///
  /// 待迁移模式下服务端不占目标目录里的任何文件，所以**不需要先停它**。
  ///
  /// @returns `{ok, output, error}`；`output` 是 migrate 的完整 stdout/stderr。
  Future<({bool ok, String output, String error})> runMigration({
    required String from,
    required String to,
    Duration timeout = const Duration(minutes: 10),
  }) async {
    final exeDir = File(Platform.resolvedExecutable).parent.path;
    final entryProblem = _resolveEntry(exeDir);
    if (entryProblem != null) {
      return (ok: false, output: '', error: entryProblem.error ?? '找不到服务端程序');
    }
    final nodeProblem = await _resolveNode(exeDir);
    if (nodeProblem != null) {
      return (ok: false, output: '', error: nodeProblem.error ?? '找不到 node');
    }
    final entry = _entryPath;
    final node = _nodePath;
    if (entry == null || node == null) {
      return (ok: false, output: '', error: '找不到内置 node 或服务端程序');
    }
    try {
      final result = await Process.run(
        node,
        [entry, 'migrate', '--from', from, '--to', to],
        workingDirectory: serverDir,
        stdoutEncoding: utf8,
        stderrEncoding: utf8,
      ).timeout(timeout);
      final output = '${result.stdout}${result.stderr}'.trim();
      final ok = result.exitCode == 0;
      return (
        ok: ok,
        output: output,
        error: ok ? '' : (output.isEmpty ? '迁移失败（退出码 ${result.exitCode}）' : output),
      );
    } catch (err) {
      return (ok: false, output: '', error: '迁移没跑起来：$err');
    }
  }

  /// 服务端目录（`.../server`）。界面展示手动启动命令时使用真实路径。
  String? get serverDir {
    final entry = _entryPath;
    if (entry == null) return null;
    return File(entry).parent.parent.path;
  }

  String? get nodePath => _nodePath;
  String get logPath => log.path;
  List<String> get logLines => log.lines;
  bool get diedDuringStart => _diedDuringStart;

  /// 每次 App 启动清一次日志（上一轮留到 .prev）
  void resetLogForNewRun() => log.resetForNewRun();

  Future<void> stop() async {
    final baseUrl = _lastBaseUrl;
    final owned = supervisor.readPid() != null;
    if (!owned && baseUrl != null && await serverAlive(baseUrl)) {
      // ★ 同一数据目录、但不是我们起的：不能悄悄杀，如实告诉用户。
      if (await serverAlive(baseUrl, expectedDataDir: expectedDataDir)) {
        throw StateError('服务端由其它进程启动，无法自动停止；请先手动停止再重启');
      }
      // ★ 不同数据目录的野实例：不归我们管，也不该卡住重启 ——
      //   直接返回，随后的 ensureRunning 会自动换端口启动正牌服务端。
      return;
    }
    await supervisor.stop();
    _serverProcess = null;
    // ★ 等旧端口真正释放（最多 3s）：否则重启瞬间新旧进程会互抢端口。
    final port = baseUrl == null ? null : Uri.tryParse(baseUrl)?.port;
    if (port == null) return;
    final deadline = DateTime.now().add(const Duration(seconds: 3));
    while (DateTime.now().isBefore(deadline)) {
      if (!await portOpen(
        '127.0.0.1',
        port,
        timeout: const Duration(milliseconds: 150),
      )) {
        return;
      }
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    log.note('端口 $port 在 3s 内没有释放（可能是另一数据目录的 Orbis 占着）；接下来会自动换端口启动');
  }

  /// 确保本机服务端在运行；失败返回原因，不抛异常。
  ///
  /// [baseUrl] 是**偏好端口**上的地址（由用户的设置决定）。真正的监听端口
  /// 由这里决定：偏好端口被别的程序占着时会自动往后找一个空闲的，
  /// 实际端口通过 [ServerLaunchResult.port] 回传，调用方据此连。
  Future<ServerLaunchResult> ensureRunning({
    required String baseUrl,
    Duration waitFor = const Duration(seconds: 30),
    void Function()? onProgress,
  }) async {
    _lastBaseUrl = baseUrl;
    // ★ 只有「身份合法 + 数据目录一致」才算可复用；野实例当端口被占处理。
    if (await serverAlive(baseUrl, expectedDataDir: expectedDataDir)) {
      return ServerLaunchResult(
        ok: true,
        alreadyRunning: true,
        port: Uri.parse(baseUrl).port,
      );
    }

    if (_spawning) {
      // 另一个启动流程正在拉，等它出结果
      final deadline = DateTime.now().add(waitFor);
      while (DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 300));
        if (await serverAlive(baseUrl, expectedDataDir: expectedDataDir)) {
          return const ServerLaunchResult(ok: true, alreadyRunning: false);
        }
        if (!_spawning) break;
      }
      return const ServerLaunchResult(
        ok: false,
        alreadyRunning: false,
        error: '上一次启动还在进行中',
      );
    }

    _spawning = true;
    try {
      // 进程还在跑但端口还没通（正在初始化 / 装依赖）→ 别重复拉
      if (_serverProcess != null) {
        if (await _waitHealthy(baseUrl, waitFor, onProgress, expectedDataDir: expectedDataDir)) {
          return const ServerLaunchResult(ok: true, alreadyRunning: false);
        }
        _serverProcess = null;
      }

      final exeDir = File(Platform.resolvedExecutable).parent.path;

      final entryProblem = _resolveEntry(exeDir);
      if (entryProblem != null) return entryProblem;

      final nodeProblem = await _resolveNode(exeDir);
      if (nodeProblem != null) return nodeProblem;

      final serverDirectory = serverDir!;
      final depsProblem = await _ensureDependencies(
        serverDirectory,
        onProgress,
      );
      if (depsProblem != null) {
        return ServerLaunchResult(
          ok: false,
          alreadyRunning: false,
          error: depsProblem,
        );
      }

      log.rotateIfHuge();
      _diedDuringStart = false;
      log.markAttemptStart();
      log.note('启动服务端：$_nodePath $_entryPath（node v$_nodeVersion）');
      log.note('日志文件：${log.path}（上一轮的留在 ${log.path}.prev）');
      if (options.data.isNotEmpty) log.note('数据目录（用户指定）：${options.data}');

      // ★ 由桌面端先挑端口，再让服务端监听那一个。
      //
      //   服务端本身保持「端口被占就 exit 1」，不自己顺延 —— 它顺延的话
      //   我们还按偏好端口去连，必然连错。所以决定权在这里。
      //
      //   偏好端口上已经是健康 Orbis 时 choosePort 会返回 reused，
      //   直接复用，不新起进程。
      // 最多试两次：第一次用选出来的端口，若启动瞬间被抢走再换下一个重试一次。
      // 两次合起来覆盖的端口仍落在「偏好端口 + 20」范围内（choosePort 自己保证）。
      late PortChoice choice;
      choice = await choosePort(options.port, expectedDataDir: expectedDataDir);
      if (choice.problem != null) {
        return ServerLaunchResult(
          ok: false,
          alreadyRunning: false,
          error: choice.problem,
        );
      }
      if (choice.reused) {
        // 选端口期间那台服务端起来了（竞态）→ 直接复用
        _lastBaseUrl = _urlFor(choice.port);
        return ServerLaunchResult(
          ok: true,
          alreadyRunning: true,
          port: choice.port,
          notice: choice.notice,
        );
      }
      if (choice.notice != null) log.note(choice.notice!);

      // ★ 加密监听（手机连这条）也自己挑端口。
      //
      //   服务端在 8443 上绑不上时只是打警告、退回明文 http —— 不拦启动，
      //   但手机那条链路就悄悄没加密了。桌面端先探一个空闲口传下去，
      //   用户的手机才能一直走 https。
      //   挑不到（全被占）就传 null，服务端用默认值、按它自己的降级逻辑走。
      final tlsPort = await chooseFreePort(kDefaultTlsPort);
      if (tlsPort == null) {
        log.note('加密端口 $kDefaultTlsPort 附近都不可用 —— 手机将回退到明文连接');
      } else if (tlsPort != kDefaultTlsPort) {
        log.note('加密端口 $kDefaultTlsPort 被占用，改用 $tlsPort');
      }

      var lastTriedPort = choice.port;
      for (var attempt = 1; attempt <= 2; attempt++) {
        final port = choice.port;
        lastTriedPort = port;
        final proc = await supervisor.spawn(
          nodePath: _nodePath!,
          entryPath: _entryPath!,
          serverDir: serverDirectory,
          logPath: log.path,
          extraEnv: options.envForPort(port, tlsPort: tlsPort),
        );
        _serverProcess = proc;
        // 启动器自己的输出很短（就一行 pid），读干净就好
        proc.stdout.listen(
          (b) => log.note(String.fromCharCodes(b).trim()),
          onError: (_) {},
        );
        proc.stderr.listen(
          (b) => log.note(String.fromCharCodes(b).trim()),
          onError: (_) {},
        );
        unawaited(
          proc.exitCode.then((code) {
            if (code != 0) log.note('启动器退出，code=$code（日志：${log.path}）');
            if (identical(_serverProcess, proc)) _serverProcess = null;
          }),
        );
        onProgress?.call();

        final actualUrl = _urlFor(port);
        if (await _waitHealthy(actualUrl, waitFor, onProgress, watchLog: true, expectedDataDir: expectedDataDir)) {
          // ★ 记下**实际**端口的地址：stop() 用它判断「服务端是不是我们起的」。
          //   不更新的话，换端口启动的服务端会被当成「别人起的、无法自动停止」。
          _lastBaseUrl = actualUrl;
          return ServerLaunchResult(
            ok: true,
            alreadyRunning: false,
            port: port,
            notice: choice.notice,
          );
        }

        // 端口上有人在听但 /health 不是 Orbis 的 → 我们在选完之后被抢了端口。
        // （选端口到 listen 之间有空隙，别的程序可能正好挤进来。）
        final stolen = await portOpen('127.0.0.1', port);
        if (!stolen) break;   // 不是被抢，是别的原因失败 → 不重试

        log.note('端口 $port 在启动瞬间被抢走了，换下一个再试一次');
        if (attempt == 2) break;   // 只重试一次

        final next = await choosePort(port, expectedDataDir: expectedDataDir);
        if (next.problem != null || next.reused) {
          // 重试也选不出可用端口：把原因带上
          return ServerLaunchResult(
            ok: false,
            alreadyRunning: false,
            port: port,
            error: next.problem ?? '端口 $port 被抢走后没找到可用端口',
          );
        }
        choice = next;
        if (next.notice != null) log.note(next.notice!);
      }

      final tail = log.lines.isEmpty
          ? ''
          : '\n日志尾部：\n${log.lines.take(12).join('\n')}';
      final why = _diedDuringStart
          ? '服务端启动后马上退出了（原因见下面的日志尾部）。'
          : '服务端没能在 ${waitFor.inSeconds}s 内应答。';
      return ServerLaunchResult(
        ok: false,
        alreadyRunning: false,
        // 如实报告**最后试过**的端口（重试过的话是新的那个），
        // 而不是第一次选出来的 —— 否则用户按提示去查会查错端口。
        port: lastTriedPort,
        error: '$why$tail',
      );
    } catch (err) {
      return ServerLaunchResult(
        ok: false,
        alreadyRunning: false,
        error: '启动服务端失败：$err',
      );
    } finally {
      _spawning = false;
    }
  }

  // ---------------------------------------------------------------- 分步

  /// 用户指定的入口优先；指定但不存在时返回明确的错误。
  ServerLaunchResult? _resolveEntry(String exeDir) {
    final wanted = options.entry;
    if (wanted.isNotEmpty) {
      final file = File(wanted);
      if (!file.existsSync()) {
        return ServerLaunchResult(
          ok: false,
          alreadyRunning: false,
          error:
              '设置里指定的服务端程序不存在：\n  $wanted\n'
              '要么改回自动探测（留空），要么改成实际的 server/src/index.js。',
        );
      }
      _entryPath = file.absolute.path;
      return null;
    }

    _entryPath ??= findServerEntry(exeDir);
    if (_entryPath == null) {
      final tried = serverEntryCandidates(exeDir).take(6).join('\n  ');
      return ServerLaunchResult(
        ok: false,
        alreadyRunning: false,
        error:
            '找不到服务端程序（server/src/index.js）。找过这些位置：\n  $tried\n'
            '发行包应该包含 server 目录（macOS 位于应用的 Contents/Resources）；'
            '也可以在「设置 → 本机服务端」里自己指定。',
      );
    }
    return null;
  }

  Future<ServerLaunchResult?> _resolveNode(String exeDir) async {
    final wanted = options.node;
    if (wanted.isNotEmpty) {
      if (!File(wanted).existsSync()) {
        return ServerLaunchResult(
          ok: false,
          alreadyRunning: false,
          error: '设置里指定的 node 不存在：\n  $wanted',
        );
      }
      if (_nodePath != wanted) {
        _nodePath = wanted;
        _nodeVersion = null;
      }
    } else {
      _nodePath ??= await findNode(exeDir);
    }

    if (_nodePath == null) {
      return const ServerLaunchResult(
        ok: false,
        alreadyRunning: false,
        error:
            '找不到 node —— 服务端要用它跑。\n'
            '· 装一个 Node 22 或更新：https://nodejs.org\n'
            '· 或者把 node 放到应用可执行文件旁边或 macOS 的 Contents/Resources\n'
            '· 或者在「设置 → 本机服务端」里自己指定 node 路径',
      );
    }

    _nodeVersion ??= await nodeVersion(_nodePath!);
    if (_nodeVersion == null) {
      return ServerLaunchResult(
        ok: false,
        alreadyRunning: false,
        error: '找到了 node（${_nodePath!}）但跑不起来，可能是装坏了。重装一个 Node 22.19+ 试试。',
      );
    }
    if (!versionAtLeast(_nodeVersion!, 22, 19)) {
      return ServerLaunchResult(
        ok: false,
        alreadyRunning: false,
        error: 'node 版本太旧（v$_nodeVersion），服务端要 22.19 或更新（SDK 要求 >=22.19.0）。装新的之后这里会自动用上。',
      );
    }
    return null;
  }

  /// 依赖只安装一次：并发或重试的调用共享同一个 Future，
  /// 避免同时启动多个 npm install。
  Future<String?> _ensureDependencies(
    String serverDirectory,
    void Function()? onProgress,
  ) {
    return _depsFuture ??= _installDependencies(serverDirectory, onProgress);
  }

  Future<String?> _installDependencies(
    String serverDirectory,
    void Function()? onProgress,
  ) async {
    final exists = Directory(
      '$serverDirectory${Platform.pathSeparator}node_modules',
    ).existsSync();
    if (exists) return null;

    final npm = npmCommand(_nodePath!);
    if (npm.isEmpty) {
      return '服务端缺依赖（$serverDirectory${Platform.pathSeparator}node_modules 不存在），也没找到 npm。\n'
          '· 装上带 npm 的 Node 22.19+；\n'
          '· 或者在下面这个目录里手动跑一次 npm install：\n  $serverDirectory';
    }

    log.note('第一次启动：正在安装服务端依赖（npm install，可能要一两分钟）…');
    log.note('  ${npm.join(' ')}');
    onProgress?.call();
    try {
      final r = await Process.run(
        npm.first,
        [...npm.skip(1), 'install', '--omit=dev', '--no-audit', '--no-fund'],
        workingDirectory: serverDirectory,
        runInShell: Platform.isWindows && npm.length == 1,
        environment: {
          'PATH':
              '${File(_nodePath!).parent.path}'
              '${Platform.isWindows ? ';' : ':'}${Platform.environment['PATH'] ?? ''}',
        },
      );
      if (r.exitCode != 0) {
        _depsFuture = null; // 失败允许下次重试
        final out = '${r.stderr}${r.stdout}'.trim();
        return '安装服务端依赖失败（npm install 退出码 ${r.exitCode}）。\n'
            '${out.length > 600 ? out.substring(out.length - 600) : out}';
      }
      log.note('依赖装好了。');
      return null;
    } catch (err) {
      _depsFuture = null;
      return '安装服务端依赖失败：$err';
    }
  }

  /// 轮询 `/health`。`watchLog` 为 true 时同时读日志：
  /// 日志里出现进程退出或未捕获异常则立即返回失败，不等超时。
  Future<bool> _waitHealthy(
    String baseUrl,
    Duration waitFor,
    void Function()? onProgress, {
    bool watchLog = false,
    String expectedDataDir = '',
  }) async {
    final deadline = DateTime.now().add(waitFor);
    var ticks = 0;
    while (DateTime.now().isBefore(deadline)) {
      if (await serverAlive(
        baseUrl,
        timeout: const Duration(milliseconds: 800),
        expectedDataDir: expectedDataDir,
      )) {
        return true;
      }
      if (watchLog) {
        log.sync();
        if (log.lines.any(
          (l) => l.contains('服务端进程退出') || l.contains('未捕获异常'),
        )) {
          _diedDuringStart = true;
          return false;
        }
      }
      if (ticks % 2 == 0) onProgress?.call();
      ticks++;
      await Future<void>.delayed(const Duration(milliseconds: 300));
    }
    return false;
  }
}

/// `GET /health`：HTTP 成功且响应符合本机服务端身份与就绪规则。
Future<bool> serverAlive(
  String baseUrl, {
  Duration timeout = const Duration(seconds: 2),
  /// 期望的数据目录（空 = 不校验；旧版服务端没有 dataDir 时按兼容通过）。
  String expectedDataDir = '',
}) async {
  final body = await _healthBody(baseUrl, timeout);
  if (body == null || !isOrbisHealthResponse(body)) return false;
  return healthMatchesDataDir(body, expectedDataDir);
}

/// 读一次 `/health` 正文（给待迁移判定用）。
Future<String?> fetchHealthBody(
  String baseUrl, {
  Duration timeout = const Duration(seconds: 2),
}) => _healthBody(baseUrl, timeout);

/// 本机服务端是否开了服务器模式（本机请求也要带 token）。连不上或旧版服务端都算「不要」。
Future<bool> localServerRequiresToken(
  String baseUrl, {
  Duration timeout = const Duration(seconds: 2),
}) async {
  final body = await _healthBody(baseUrl, timeout);
  return body != null &&
      isOrbisHealthResponse(body) &&
      healthRequiresToken(body);
}

/// 读 `/health` 正文（带大小上限和超时）；任何失败都返回 null。
///
/// 公开给 AppState 用：待迁移状态就在这份正文里（见 health.dart 的 MigrationStatus）。
Future<String?> _healthBody(String baseUrl, Duration timeout) async {
  final client = HttpClient()..connectionTimeout = timeout;
  try {
    final req = await client
        .getUrl(Uri.parse('$baseUrl/health'))
        .timeout(timeout);
    final res = await req.close().timeout(timeout);
    if (res.statusCode != 200 || res.contentLength > maxHealthResponseBytes) {
      return null;
    }
    return await readHealthResponseBody(res).timeout(timeout);
  } catch (_) {
    return null;
  } finally {
    client.close(force: true);
  }
}
