import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart' show kDebugMode;
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:screen_retriever/screen_retriever.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:window_manager/window_manager.dart';

import 'app_log.dart';
import 'desktop_tray.dart';
import 'ws_presence.dart';
import 'app_state.dart';
import 'avatar_appearance.dart';
import 'models.dart';
import 'frame_log.dart';
import 'widgets/mobile_alert_popup.dart';
import 'widgets/avatar_life.dart';
import 'notify.dart';
import 'scope.dart';
import 'screens/migration_gate.dart';
import 'screens/pair_screen.dart';
import 'platform.dart';
import 'widgets/desktop_window_frame.dart';
import 'widgets/window_escape_guard.dart';
import 'widgets/window_resize_overlay.dart';
import 'window_chrome.dart';
import 'screens/home_shell.dart';
import 'screens/host_connect_screen.dart';
import 'theme.dart';
import 'update_info.dart';
import 'widgets/pair_request_dialog.dart';
import 'widgets/update_prompt.dart';
import 'l10n/l10n.dart';
import 'widgets/model_setup_gate.dart';
import 'widgets/permission_setup_gate.dart';
import 'window_state.dart';

/// 开发用：`--dart-define=ORBIS_URL=http://127.0.0.1:8787 --dart-define=ORBIS_TOKEN=test-token`
/// 再配合 `--dart-define=ORBIS_OPEN=main` 直接进某个群（截图 / 调 UI 用）。
///
/// ★ 2.0 起只有 `ORBIS_*` 这一套名字（旧名已删）。
const _devUrlOrbis = String.fromEnvironment('ORBIS_URL');
const _devTokenOrbis = String.fromEnvironment('ORBIS_TOKEN');
const _devOpenOrbis = String.fromEnvironment('ORBIS_OPEN');

const _devUrl = _devUrlOrbis;
const _devToken = _devTokenOrbis;
const _devOpen = _devOpenOrbis;

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // 界面层的错误也要留档，和服务端的 server.log 对应
  installAppErrorLogging();

  // 帧耗时采样（只有带了 ORBIS_FRAME_LOG 环境变量才工作，平时零开销）
  FrameLog.start();

  // 桌面窗口控制由应用绘制，窗口动作仍交给操作系统。
  if (DesktopWindowFrame.isSupported) {
    await windowManager.ensureInitialized();

    // 上次的窗口位置/大小（外接屏拔掉、分辨率变了会自动夹回可见区域）
    final prefs = await SharedPreferences.getInstance();
    final saved = decodeWindowBounds(prefs.getString(_kWindowBounds));
    Rect? target;
    if (saved != null) {
      try {
        final display = await screenRetriever.getPrimaryDisplay();
        final pos = display.visiblePosition;
        final size = display.visibleSize ?? display.size;
        target = clampWindowRect(
          saved.rect,
          Rect.fromLTWH(pos?.dx ?? 0, pos?.dy ?? 0, size.width, size.height),
        );
      } catch (_) {
        target = saved.rect;
      }
    }

    // ★ 不要用 waitUntilReadyToShow(options, callback)。
    //
    //   它在 macOS 上是**空实现**（插件源码里方法体就一句注释 nothing），
    //   传进去的回调根本不会执行，setAsFrameless / setBounds / show 从来没跑过。
    //   更麻烦的是：窗口刚 show 出来时引擎还没接管，此时设的尺寸会被
    //   按内容布局覆盖，窗口缩成 90~200px（每次都不一样），几乎看不见。
    //   所以要先把窗口显示出来，再在首帧之后强制设一次尺寸（见下面的回调）。
    await windowManager.setAsFrameless();
    await windowManager.setHasShadow(true);
    // 窗口底色跟随明暗（切换时会在 _onColorModeChanged 里再更新）
    await windowManager.setBackgroundColor(PB.bgApp);
    await windowManager.show();
    if (saved?.maximized == true) await windowManager.maximize();
    await windowManager.focus();

    // ★ 尺寸只需在**首帧之后**设一次，别反复设。
    //
    //   为什么必须在首帧之后：刚 show 出来那一瞬间引擎还没接管窗口，
    //   此时设的尺寸会被它按内容布局覆盖掉 —— 实测会缩成一百多像素。
    //   `flutter run` 下看不到这个问题（它在引擎就绪后才显示窗口），
    //   只有直接 `open` 正式包才会暴露。
    //
    //   为什么不能反复设：试过循环监测、不对就重设 setBounds，
    //   结果更糟 —— 窗口 frame 确实是 1181x756，但渲染表面被压到 130x130，
    //   整个界面完整地缩小成一团（截图确认过内容本身没问题）。
    //   反复改窗口尺寸会让引擎的渲染缓冲区跟不上窗口本身。
    //
    //   结论：设一次，然后交给引擎自己 layout。
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      try {
        await windowManager.setMinimumSize(kWindowMinSize);
        if (target != null) {
          await windowManager.setBounds(target);
        } else {
          await windowManager.setSize(const Size(1180, 760));
          await windowManager.center();
        }
      } catch (_) {
        // 窗口已经关掉之类的情况，忽略
      }
    });

    // 记住窗口：拖动/缩放结束后（400ms 空闲）写一次，最大化状态单独记
    final saver = _WindowSaver(prefs);
    windowManager.addListener(saver);
  }

  runApp(const OrbisApp());
}

const _kWindowBounds = 'window_bounds';

/// 把窗口位置/大小写进 prefs（防抖 400ms，拖动过程中不写盘）
class _WindowSaver with WindowListener {
  _WindowSaver(this.prefs);

  final SharedPreferences prefs;
  Timer? _timer;

  void _schedule() {
    _timer?.cancel();
    _timer = Timer(const Duration(milliseconds: 400), _save);
  }

  Future<void> _save() async {
    try {
      if (await windowManager.isFullScreen()) return;
      final bounds = await windowManager.getBounds();
      // ★ 不存明显不合理的尺寸。
      //
      //   启动期引擎可能把窗口压到 130x133 这种大小，这时如果顺手存下来，
      //   下次启动就会读到一个坏值，越用越小、再也回不到正常尺寸。
      //   宁可保留上一次的好值，也不要存一个用户不可能想要的尺寸。
      if (bounds.width < kWindowMinSize.width ||
          bounds.height < kWindowMinSize.height) {
        return;
      }
      final maxed = await windowManager.isMaximized();
      await prefs.setString(
        _kWindowBounds,
        encodeWindowBounds(WindowBounds(rect: bounds, maximized: maxed)),
      );
    } catch (_) {}
  }

  @override
  void onWindowResize() => _schedule();
  @override
  void onWindowMove() => _schedule();
  @override
  void onWindowMaximize() => _schedule();
  @override
  void onWindowUnmaximize() => _schedule();
  @override
  void onWindowEnterFullScreen() => _timer?.cancel();
  @override
  void onWindowLeaveFullScreen() => _schedule();
  @override
  void onWindowClose() {
    _timer?.cancel();
    _save();
  }
}

class OrbisApp extends StatefulWidget {
  const OrbisApp({super.key});

  @override
  State<OrbisApp> createState() => _OrbisAppState();
}

class _OrbisAppState extends State<OrbisApp>
    with WidgetsBindingObserver, WindowListener {
  final AppState _state = AppState();
  final GlobalKey<NavigatorState> _navKey = GlobalKey<NavigatorState>();

  /// 语言在启动前就要定下来：默认中文，读到用户偏好再覆盖。
  final LocaleController _locale = LocaleController();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _loadLocale();
    // 明暗偏好要在第一帧之前读回来，否则会先闪一下深色再变浅
    loadColorMode();
    Notifier.init();
    // 点通知 → 直接进那个会话
    Notifier.onTap = (roomId) {
      if (roomId == null) return;
      final ctx = _navKey.currentContext;
      // 还没挂载就先记着，HomeShell 一上来会消费掉
      if (ctx == null) {
        _state.requestRoom(roomId);
      } else {
        requestRoom(ctx, roomId);
      }
    };
    // 手机通过"附近的电脑"找上来时，电脑这边要当场弹窗问一句。
    // 监听放在 bootstrap 之前：请求可能在连上 WS 的第一帧就到了。
    _state.addListener(_maybePromptPairRequest);
    // 系统托盘：关窗进后台、右键退出（只有桌面端有）。
    if (DesktopWindowFrame.isSupported) {
      windowManager.addListener(this);
      _state.addListener(_syncTrayLabels);
      _locale.addListener(_syncTrayLabels);
      unawaited(_initTray());
    }
    _state.bootstrap().then((_) {
      // ★ 自动登录只给 debug 构建：`--dart-define` 打进去的 token 会留在发行包里，
      //   万一有人照着开发文档给正式包传了参数，就等于把凭据写进了安装包。
      if (kDebugMode && _devUrl.isNotEmpty && _devToken.isNotEmpty && !_state.paired) {
        _state.useToken(_devUrl, _devToken, device: 'dev-shell');
      }
      // 启动完成后查一次更新并提示。延后几秒：让界面先画出来，
      // 别让"连服务器 / 拉状态"和检查更新挤在一起。
      Future<void>.delayed(const Duration(seconds: 4), _maybePromptUpdate);
    });
  }

  // ---------------------------------------------------------------- 系统托盘
  //
  // 产品语义：点 × = 藏到托盘继续在后台跑（团队、定时任务不能因为关窗就没了）；
  // 真正退出只有两条路：右键托盘 → 退出、Ctrl/⌘+Shift+Q 逃生口。
  //
  // ★ 只有托盘**真的装上**了才 `setPreventClose(true)`：
  //   装不上还把关窗拦下来，用户点 × 之后什么都不会发生 —— 那是个死窗口。

  /// 可见性三要素：lifecycle + 最小化 + 藏进托盘（口径见 ws_presence.dart）。
  AppLifecycleState _lifecycle = AppLifecycleState.resumed;
  bool _minimized = false;
  bool _hiddenInTray = false;

  /// 把当前可见性推给 AppState（它转给服务端决定发不发流式增量）。
  void _syncVisible() => _state.setVisible(visibleForPlatform(
        mobile: !DesktopWindowFrame.isSupported,
        lifecycle: _lifecycle,
        minimized: _minimized,
        hiddenInTray: _hiddenInTray,
      ));

  /// 托盘是否装上（决定关窗语义）。
  bool _trayActive = false;

  /// 退出流程幂等锁（托盘退出 + 逃生口 + 系统关机可能同时进来）。
  bool _quitting = false;

  /// 上一次下发的托盘文案签名（去重，避免每次 notify 都过通道）。
  String? _trayLabels;

  /// 「已提示过藏到托盘」——只提一次，之后用户已经知道了。
  bool _trayHintShown = false;

  Future<void> _initTray() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      _trayHintShown = prefs.getBool('tray_hide_hint_shown') == true;
      final s = L10n.ofLanguage(_locale.language);
      final ok = await DesktopTray.init(
        tooltip: formatTrayTooltip(
          appName: 'Orbis',
          unreadCount: _state.badgeSummary.total,
          urgent: _state.badgeSummary.hasUrgent,
          isZh: _locale.language == AppLanguage.zh,
        ),
        openLabel: s.t('tray.open'),
        quitLabel: s.t('tray.quit'),
      );
      if (!mounted) return;
      _trayActive = ok;
      if (!ok) return;
      DesktopTray.onShowRequested = _restoreFromTray;
      DesktopTray.onQuitRequested = _quitApplication;
      // 只有装上了托盘才拦截关闭，否则关窗就该退出。
      await windowManager.setPreventClose(true);
      _syncTrayLabels();
    } catch (_) {
      // 托盘起不来不影响主功能：关窗退回"退出应用"。
      _trayActive = false;
    }
  }

  /// 语言/未读数变化 → 更新托盘文案（内部去重）。
  void _syncTrayLabels() {
    if (!_trayActive || _quitting) return;
    final badge = _state.badgeSummary;
    final isZh = _locale.language == AppLanguage.zh;
    final s = L10n.ofLanguage(_locale.language);
    final tooltip = formatTrayTooltip(
      appName: 'Orbis',
      unreadCount: badge.total,
      urgent: badge.hasUrgent,
      isZh: isZh,
    );
    final signature = '$tooltip|${s.t('tray.open')}|${s.t('tray.quit')}';
    if (signature == _trayLabels) return;
    _trayLabels = signature;
    unawaited(DesktopTray.updateLabels(
      tooltip: tooltip,
      openLabel: s.t('tray.open'),
      quitLabel: s.t('tray.quit'),
    ));
  }

  /// 从托盘 / Dock / 第二个实例唤起。
  Future<void> _restoreFromTray() async {
    try {
      if (await windowManager.isMinimized()) await windowManager.restore();
      await windowManager.show();
      await windowManager.focus();
    } catch (_) {}
    _hiddenInTray = false;
    _minimized = false;
    _syncVisible();
    if (mounted) {
      _state.foreground = true;
      _state.onAppResumed();
    }
  }

  @override
  void onWindowFocus() {
    _syncVisible();
    if (!_state.foreground) {
      _state.foreground = true;
      _state.onAppResumed();
    }
  }

  // window_manager 的 WindowListener 没有 onWindowShow/onWindowHide，
  // 最接近的真实信号是 restore / minimize（隐藏窗口时这两个都会被触发到）。
  @override
  void onWindowRestore() {
    _minimized = false;
    _syncVisible();
    if (!_state.foreground) {
      _state.foreground = true;
      _state.onAppResumed();
    }
  }

  @override
  void onWindowMinimize() {
    _minimized = true;
    _syncVisible();
    _state.foreground = false;
  }

  @override
  void onWindowClose() {
    switch (decideWindowCloseAction(trayActive: _trayActive, quitting: _quitting)) {
      case DesktopCloseAction.hideToTray:
        unawaited(_hideToTray());
        break;
      case DesktopCloseAction.quit:
        unawaited(_quitApplication());
        break;
    }
  }

  /// 藏到托盘：先存窗口位置，再隐藏；全屏要先退出（macOS 见注释）。
  Future<void> _hideToTray() async {
    try {
      final bounds = await windowManager.getBounds();
      final prefs = await SharedPreferences.getInstance();
      // ★ 全屏时不记尺寸：全屏的 bounds 是整块屏幕，记下来下次启动就是
      //   "一开就铺满"（和 _WindowSaver._save 同一口径）。
      if (!(await windowManager.isFullScreen()) &&
          bounds.width >= kWindowMinSize.width &&
          bounds.height >= kWindowMinSize.height) {
        await prefs.setString(
          _kWindowBounds,
          encodeWindowBounds(
            WindowBounds(rect: bounds, maximized: await windowManager.isMaximized()),
          ),
        );
      }
      _state.foreground = false;
      // ★ macOS：在全屏 Space 里直接把窗口隐藏，会留下一个黑屏的 Space
      //   （用户切过去就是一片黑）。先退出全屏，等系统把 Space 收走再藏。
      if (await windowManager.isFullScreen()) {
        await windowManager.setFullScreen(false);
        await Future<void>.delayed(const Duration(milliseconds: 350));
      }
      await windowManager.hide();
      _hiddenInTray = true;
      _syncVisible();
      if (!_trayHintShown) {
        _trayHintShown = true;
        await prefs.setBool('tray_hide_hint_shown', true);
        final s = L10n.ofLanguage(_locale.language);
        await DesktopTray.showHint(
          title: s.t('tray.hintTitle'),
          body: s.t('tray.hintBody'),
        );
      }
    } catch (_) {
      // 藏不起来就退回真退出，绝不能留一个看不见也点不到的窗口
      await _quitApplication();
    }
  }

  /// 统一退出：停托管服务端 → 放开关窗拦截 → 让原生侧收尾。
  Future<void> _quitApplication() async {
    if (_quitting) return;
    _quitting = true;
    try {
      try {
        if (await windowManager.isVisible()) {
          final bounds = await windowManager.getBounds();
          final prefs = await SharedPreferences.getInstance();
          // 全屏退出同样不记尺寸（否则下次启动直接铺满屏幕，很突兀）
          if (!(await windowManager.isFullScreen()) &&
              bounds.width >= kWindowMinSize.width &&
              bounds.height >= kWindowMinSize.height) {
            await prefs.setString(
              _kWindowBounds,
              encodeWindowBounds(
                WindowBounds(rect: bounds, maximized: await windowManager.isMaximized()),
              ),
            );
          }
        }
      } catch (_) {}
      // ★ 只停**我们自己起的**服务端：用户手启的那份不能杀（可能是他的正式环境）。
      //   3 秒超时：停机流程不能因为一个卡住的子进程永远挂着。
      try {
        if (isHostPlatform &&
            _state.localMode &&
            _state.serverLauncher.supervisor.readPid() != null) {
          await _state.serverLauncher
              .stop()
              .timeout(const Duration(seconds: 3))
              .catchError((_) {});
        }
      } catch (_) {}
      try {
        await windowManager.setPreventClose(false).catchError((_) {});
      } catch (_) {}
      final handled = await DesktopTray.disposeAndQuit();
      if (!handled) {
        // 原生侧没接住：自己兜底退出（否则窗口没了、进程还在）。
        try {
          await windowManager.destroy();
        } catch (_) {}
        exit(0);
      }
    } catch (_) {
      exit(0);
    }
  }

  /// 已经弹过窗的请求 id —— 同一个请求不重复弹（状态会反复 notify）。
  final Set<String> _promptedPairRequests = {};
  bool _pairDialogOpen = false;

  /// 有手机请求连接 → 弹窗让人点允许/拒绝。
  ///
  /// 只在宿主端弹：手机端也收得到这条事件（同一条 WS），但它没有"允许"的权力，
  /// 弹出来只会让用户以为可以在手机上批准。
  Future<void> _maybePromptPairRequest() async {
    if (!mounted || !isHostPlatform || _pairDialogOpen) return;
    final next = _state.pairRequests
        .where((r) => !_promptedPairRequests.contains(r.id))
        .toList();
    if (next.isEmpty) return;
    final request = next.first;
    // ★ 必须用 Navigator 的 context，不能用 State 的 context：
    //   本 widget 的 build 返回的就是 MaterialApp，State.context 在它**之上**，
    //   `showDialog(context: context)` 找不到 Navigator，直接抛异常 ——
    //   表现就是"电脑端完全没有弹窗"，而服务端日志里一切正常。
    final dialogContext = _navKey.currentContext;
    if (dialogContext == null) {
      // 界面还没挂上（启动瞬间），下一个 notify 再来
      _promptedPairRequests.remove(request.id);
      return;
    }
    _promptedPairRequests.add(request.id);
    _pairDialogOpen = true;
    bool? allow;
    try {
      allow = await showDialog<bool>(
        context: dialogContext,
        barrierDismissible: false,
        builder: (_) => PairRequestDialog(
          request: request,
          verificationCode: _state.serverTlsCode6,
        ),
      );
    } finally {
      _pairDialogOpen = false;
    }
    if (!mounted) return;
    if (allow != null) {
      await _state.answerPairRequest(request.id, approve: allow);
    }
    // 队列里还有别的请求（比如两台手机同时点）：接着弹下一个
    if (mounted) unawaited(_maybePromptPairRequest());
  }

  /// 查到新版本就问用户要不要下载。
  ///
  /// 静默条件（不打扰）：
  ///   · 检查本身失败 / 没有新版本；
  ///   · 用户已经对这个版本点过"以后再说"（出了更新的版本才会再问）。
  Future<void> _maybePromptUpdate() async {
    if (!mounted) return;
    final info = await _state.checkUpdate();
    if (!mounted || info == null) return;
    if (!shouldPromptUpdate(info, _state.skippedUpdateVersion)) return;

    // ★ 必须用 **Navigator 的** context（`_navKey.currentContext`）：
    //   `_OrbisAppState` 自己位于 MaterialApp **之上**，拿它去 showDialog /
    //   Navigator.of 会抛 "Navigator not found" —— 真机表现就是首页弹窗里
    //   点「下载」什么都不会发生（异常被吞进 app_log）。
    //   每次 await 之后重新取一次并校验 mounted：弹窗期间用户可能已经关掉页面。
    var navContext = _navKey.currentContext;
    if (navContext == null || !navContext.mounted) return;
    await runUpdatePromptFlow(
      navContext,
      info,
      onSkip: (version) => _state.skipUpdateVersion(version),
    );
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _lifecycle = state;
    _syncVisible();
    if (state == AppLifecycleState.resumed) {
      _state.onAppResumed();
    } else {
      // 不在前台才弹通知
      _state.foreground = false;
    }
  }

  /// 语言偏好异步读盘；读到就刷新，界面短暂保持中文不会闪。
  Future<void> _loadLocale() async {
    final loaded = await LocaleController.load();
    if (!mounted) return;
    if (loaded.language != _locale.language) {
      await _locale.setLanguage(loaded.language);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _state.removeListener(_maybePromptPairRequest);
    if (DesktopWindowFrame.isSupported) {
      windowManager.removeListener(this);
      _state.removeListener(_syncTrayLabels);
      _locale.removeListener(_syncTrayLabels);
      DesktopTray.onShowRequested = null;
      DesktopTray.onQuitRequested = null;
    }
    _locale.dispose();
    _state.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return L10n(
      controller: _locale,
      child: AppScope(
        state: _state,
        child: OrbisThemedApplication(
          navigatorKey: _navKey,
          onQuit: DesktopWindowFrame.isSupported ? _quitApplication : null,
        ),
      ),
    );
  }
}

/// 主控颜色变化时替换主题；流式通知继续复用应用和导航实例。
class OrbisThemedApplication extends StatefulWidget {
  const OrbisThemedApplication({
    super.key,
    required this.navigatorKey,
    this.onQuit,
  });

  final GlobalKey<NavigatorState> navigatorKey;

  /// 键盘逃生口（Ctrl/⌘+Shift+Q）要走的统一退出流程。
  ///
  /// 必须由外层传下来：托盘接管之后 `windowManager.close()` 只是把窗口藏起来，
  /// 逃生口就失效了。
  final VoidCallback? onQuit;

  @override
  State<OrbisThemedApplication> createState() => _OrbisThemedApplicationState();
}

class _OrbisThemedApplicationState extends State<OrbisThemedApplication> {
  int? _seedValue;
  late ThemeData _theme;
  Widget? _application;

  @override
  void initState() {
    super.initState();
    // 明暗切换时重建主题。
    //
    // 颜色是全局 PB.xxx getter 读的，理论上不重建也能拿到新值；
    // 但 MaterialApp 的 ThemeData 是缓存的，里面还压着一份 colorScheme
    // 和文字样式（输入框、按钮那些组件用的是它）。不重建的话，
    // 聊天区变了色、输入框和按钮却还是旧的。
    pbColorMode.addListener(_onColorModeChanged);
  }

  @override
  void dispose() {
    pbColorMode.removeListener(_onColorModeChanged);
    super.dispose();
  }

  void _onColorModeChanged() {
    if (!mounted) return;
    // ★ 窗口本体也要换底色。
    //
    //   界面内容之间是有缝隙的（分栏之间的拖拽条、圆角外沿等），
    //   那些地方透出来的是 **macOS 窗口自己的背景色**，不是 Flutter 画的。
    //   只换 Flutter 主题的话，切到浅色后这些缝里还是黑的 ——
    //   表现就是侧栏和聊天区之间夹着一条深色竖条，怎么切都不掉。
    windowManager.setBackgroundColor(PB.bgApp);
    setState(() {
      _theme = PB.theme(seed: _currentSeed(), light: isLightMode);
      // 丢掉缓存的 MaterialApp 实例，强制重建。
      //
      // 只换 _theme 不够：MaterialApp 会把 ThemeData 通过 InheritedWidget
      // 往下传，而很多子组件（分割线、输入框、按钮）是在
      // Theme.of(context) 里取的。若实例被复用，那层 Inherited 可能
      // 认为"没变"而不通知子树，表现就是切换后个别控件仍是旧色。
      _application = null;
    });
  }

  Color _currentSeed() {
    final mainBot = AppScope.of(context).mainBot;
    return mainBot == null
        ? PB.accent
        : parseAvatarColor(mainBot.avatarColor) ?? PB.colorFor(mainBot.id);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final seed = _currentSeed();
    if (_seedValue != seed.toARGB32()) {
      _seedValue = seed.toARGB32();
      _theme = PB.theme(seed: seed, light: isLightMode);
      _application = null;
    }
  }

  @override
  void didUpdateWidget(covariant OrbisThemedApplication oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.navigatorKey != widget.navigatorKey) _application = null;
  }

  /// 上一次构建时用的语言。变了就把缓存的 MaterialApp 丢掉重建。
  ///
  /// _application 是缓存的（??=），不重建的话切换语言后
  /// 框架文案（返回按钮等）会停在旧语言，而我们自己的文案已经换了 ——
  /// 界面半中半英。
  String? _lastLocaleCode;

  /// 框架文案跟随应用自己的语言设置（不是系统语言）。
  ///
  /// 用户在设置里选了中文，返回按钮的 tooltip 就该是「返回」，
  /// 不能因为系统是英文就跟着变英文 —— 那是两套不同的设置。
  Locale _appLocale(BuildContext context) {
    final controller = L10n.maybeControllerOf(context);
    return controller?.language == AppLanguage.en
        ? const Locale('en')
        : const Locale('zh');
  }

  @override
  Widget build(BuildContext context) {
    // 语言变了必须重建 MaterialApp，否则框架文案停在旧语言
    final locale = _appLocale(context);
    if (_lastLocaleCode != locale.languageCode) {
      _lastLocaleCode = locale.languageCode;
      _application = null;
    }
    return _application ??= _buildApplication(locale);
  }

  Widget _buildApplication(Locale locale) => MaterialApp(
    navigatorKey: widget.navigatorKey,
    title: 'Orbis',
    debugShowCheckedModeBanner: false,
    // ★ 框架内置组件的文案全靠这些 delegate 本地化。
    //
    //   不配的话，Flutter 只认英文：AppBar 自动生成的返回按钮
    //   tooltip 会一直是 "Back"，关闭按钮是 "Close" ——
    //   即使我们自己的界面全是中文。用户看到的就是一个中文 App 里
    //   突然蹦出几个英文单词。
    //
    //   locale 跟着我们自己的语言设置走，不要用系统语言：
    //   用户在设置里选了中文，框架文案也得跟着中文。
    locale: locale,
    supportedLocales: const [Locale('zh'), Locale('en')],
    localizationsDelegates: const [
      GlobalMaterialLocalizations.delegate,
      GlobalWidgetsLocalizations.delegate,
      GlobalCupertinoLocalizations.delegate,
    ],

    // ★ themeMode 必须跟着当前模式走。
    //
    //   原来写死 ThemeMode.dark，于是即使 _theme 已经按浅色算好，
    //   MaterialApp 也只会去取 darkTheme —— 切换看起来"没反应"。
    //   现在两套都指向同一个 _theme（它自己含明暗），选哪套都一样，
    //   但 themeMode 要给出正确的值，组件才会走对应的默认分支配色。
    themeMode: isLightMode ? ThemeMode.light : ThemeMode.dark,
    theme: _theme,
    darkTheme: _theme,
    themeAnimationDuration: Duration.zero,
    // ★ 不要在这里配 scrollBehavior。
    //
    //   chat_scroll_follow 的"跟手"行为（底部继续拖仍跟随、箭头不闪）
    //   是**针对 BouncingScrollPhysics 写并测过**的：它依赖回弹产生的
    //   过冲量来判断用户意图。全局换成 Clamping 会把这些行为全部改掉，
    //   而且没有任何报错 —— 只是手感变得不对。
    //
    //   回弹只在不该出现的地方关：聊天列表外的滚动区见
    //   NoScrollbarBehavior 的说明。
    // 各分栏占满窗口高度，角落窗口按钮独立叠加。
    builder: (context, child) => WindowEscapeGuard(
      // ★ 无边框窗口的逃生口（规格 spec-intent-and-habits-v1.md §2 第 3 条）。
      //   Esc 关最上面一层；Ctrl/⌘+Shift+Q 退应用。
      //   界面坏掉时这是唯一还通的路 —— 所以它挂在最外层，不依赖任何业务状态。
      canPop: widget.navigatorKey.currentState?.canPop() ?? false,
      paneOpen: AppScope.of(context).browser.open,
      onPop: () => widget.navigatorKey.currentState?.maybePop(),
      onClosePane: () => AppScope.of(context).closeBrowserPane(),
      // ★ 托盘接管之后 close() 只会把窗口藏起来 —— 逃生口必须走统一退出流程，
      //   否则界面坏掉时用户按了 ⌘⇧Q 也退不出去（窗口没了、进程还在）。
      onQuit: widget.onQuit,
      child: AvatarLife.watchPointer(
      child: DesktopWindowFrame(
        // ★ 整个内容树跟着明暗模式重建。
        //
        //   只重建 MaterialApp 不够：它下面的页面（侧栏、聊天页、右侧面板）
        //   是由 Navigator 持有、并且用 const 构造的，Flutter 认为
        //   "widget 实例没变"就跳过重建 —— 于是切换后有的栏变了、有的没变，
        //   界面处于半新半旧的错乱状态。
        //
        //   这里用 ValueListenableBuilder 把 pbColorMode 作为 key 的一部分，
        //   模式一变整棵子树换新实例。代价是页面状态（滚动位置等）会重置，
        //   但明暗切换本来就该是一次完整的重绘，重置是符合预期的。
        child: ValueListenableBuilder<PBColorMode>(
          valueListenable: pbColorMode,
          builder: (context, mode, inner) => KeyedSubtree(
            key: ValueKey('theme-${mode.name}'),
            child: inner!,
          ),
          child: Stack(
          fit: StackFit.expand,
          children: [
            // 铺一层不透明底色，别让缝隙透出窗口本体
            //（分栏间的拖拽条、圆角外沿会露缝，透出来的是 macOS 窗口背景）。
            ColoredBox(color: PB.bgApp),
            // 手机端前台强提醒：浮在所有页面之上，不影响路由/桌面布局
            MobileAlertBanner(child: child ?? const SizedBox.shrink()),
            if (WindowResizeOverlay.isSupported)
              const Positioned.fill(
                child: WindowResizeOverlay(
                  reserveTopRight: windowChromeControlsReserve,
                ),
              ),
          ],
          ),
        ),
      ),
      ),
    ),
    home: const _Root(),
  );
}

class _Root extends StatelessWidget {
  const _Root();

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    if (!state.ready) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    // ★ 服务端只以「待迁移模式」在跑时，进去只会看到一页空聊天。
    //   必须先说清楚：数据在旧目录里、这是迁移命令（见 MigrationGateScreen）。
    if (state.migrationNeeded) return const MigrationGateScreen();
    // 桌面端是宿主：永远不显示手机那套配对界面。
    //
    // ★ "本机服务端" 这条路要有三个状态：
    //   不能只要 localMode 就当已连上（paired 为 true）直接进主界面 ——
    //   服务端还没起时用户看到的是骨架屏 + "离线 · 自动重连中"，永远等不到东西。
    //   起服务端期间 / 一个房间都还没拿到时，
    //   先给"正在启动 / 为什么起不来"那一页（它会自己重试，也会把服务端拉起来）。
    if (isHostPlatform) {
      final stillBooting =
          state.serverStarting ||
          !state.paired ||
          (state.localMode &&
              state.link != LinkState.online &&
              state.rooms.isEmpty);
      if (stillBooting) return const HostConnectScreen();
    }
    if (!state.paired) return const PairScreen();

    // ★ 没有任何模型组时先挡一下。
    //
    //   没有模型时 bot 收到消息只会静默失败 —— 用户看到的是"它不理我"，
    //   而不是"我还没配模型"。与其让人去猜，不如在进主界面前讲清楚并给出入口。
    //   用户可以点"稍后再说"跳过，不强制。
    if (state.needsModelSetup) return const ModelSetupGate();

    // ★ 授权范围（规格 §13.2）放在模型引导**之后**：
    //   没模型的话 bot 根本不会说话，先解决那个；两个都缺时也能一页一页补。
    //   这一步只弹给“还没有任何一条人能点出来的授权”的机器（判据在服务端，
    //   迁移授权不算，见 onboarding.js 的 HUMAN_SOURCES）。
    if (state.needsOnboarding) return const PermissionSetupGate();

    if (_devOpen.isNotEmpty) {
      final match = state.rooms.where(
        (r) => r.id == _devOpen || r.name == _devOpen,
      );
      if (match.isNotEmpty) return HomeShell(initialRoomId: match.first.id);
    }
    return const HomeShell();
  }
}

