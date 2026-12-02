import Cocoa
import FlutterMacOS

@main
class AppDelegate: FlutterAppDelegate {
  private var activityToken: NSObjectProtocol?

  /// 托盘通道（由 MainFlutterWindow 在 awakeFromNib 里注册后交过来）。
  ///
  /// 为什么放在 AppDelegate：菜单栏图标归 App 所有，而不是某个窗口 ——
  /// 窗口关掉之后托盘还得在，通道必须挂在更长的生命周期上。
  var trayChannel: FlutterMethodChannel?

  /// 用户是否已经确认退出（托盘菜单 / 键盘逃生口回话之后为 true）。
  private var quitConfirmed = false

  /// 系统正在等我们的 `reply(toApplicationShouldTerminate:)`。
  ///
  /// ★ 返回 `.terminateLater` 之后**必须**回调一次 reply，否则 App 会永远
  ///   卡在"正在退出"的状态（Dock 图标还在、点它没反应）。所以下面挂了
  ///   4 秒兜底计时器：Dart 侧就算挂了，也会自己收尾。
  private var pendingTerminateReply = false
  private var terminateTimer: Timer?

  /// 菜单栏图标（退出/重启时必须拆掉，否则会留下"幽灵图标"直到下次登录）。
  private var statusItem: NSStatusItem?

  override func applicationDidFinishLaunching(_ notification: Notification) {
    activityToken = ProcessInfo.processInfo.beginActivity(
      options: .userInitiatedAllowingIdleSystemSleep,
      reason: "Keep local Orbis WebSocket and UI responsive while window is occluded"
    )
    super.applicationDidFinishLaunching(notification)
  }

  override func applicationWillTerminate(_ notification: Notification) {
    terminateTimer?.invalidate()
    terminateTimer = nil
    removeStatusItem()
    if let token = activityToken {
      ProcessInfo.processInfo.endActivity(token)
      activityToken = nil
    }
    super.applicationWillTerminate(notification)
  }

  /// ★ 关掉最后一个窗口**不退出**：Orbis 是常驻后台助理，
  ///   团队和定时任务不能因为用户点了 × 就全停掉。
  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
    return false
  }

  /// 点 Dock 图标（或从 Finder 再开一次）→ 把主窗口拉回来。
  override func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if let window = mainWindow() {
      restoreMainWindow(window)
    }
    trayChannel?.invokeMethod("onShowRequested", arguments: nil)
    return true
  }

  /// 退出拦截：先问 Dart 一句（它要停托管服务端、保存窗口位置）。
  override func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if quitConfirmed || trayChannel == nil {
      return .terminateNow
    }
    if pendingTerminateReply {
      // 已经问过一次（比如用户在 Dock 上连点）：继续等同一个回复。
      return .terminateLater
    }
    pendingTerminateReply = true
    trayChannel?.invokeMethod("onQuitRequested", arguments: nil)
    // 4 秒兜底：Dart 侧没回话也要退得掉（关机 / 重启时尤其重要）。
    terminateTimer?.invalidate()
    terminateTimer = Timer.scheduledTimer(withTimeInterval: 4.0, repeats: false) { [weak self] _ in
      self?.finishTermination()
    }
    return .terminateLater
  }

  /// 真正退出（由托盘菜单处理完 / Dart 回话 / 兜底计时器调用）。
  func confirmQuit() {
    finishTermination()
  }

  private func finishTermination() {
    terminateTimer?.invalidate()
    terminateTimer = nil
    removeStatusItem()
    quitConfirmed = true
    if pendingTerminateReply {
      pendingTerminateReply = false
      NSApp.reply(toApplicationShouldTerminate: true)
      return
    }
    NSApp.terminate(nil)
  }

  // MARK: - 菜单栏图标

  func setStatusItem(_ item: NSStatusItem?) {
    statusItem = item
  }

  func removeStatusItem() {
    if let item = statusItem {
      NSStatusBar.system.removeStatusItem(item)
    }
    statusItem = nil
  }

  // MARK: - 窗口

  private func mainWindow() -> NSWindow? {
    if let window = NSApp.mainWindow { return window }
    return NSApp.windows.first(where: { $0 is MainFlutterWindow })
  }

  func restoreMainWindow(_ window: NSWindow?) {
    guard let window else { return }
    if window.isMiniaturized { window.deminiaturize(nil) }
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool {
    return true
  }
}
