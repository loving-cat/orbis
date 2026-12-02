import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow, NSMenuDelegate {
  /// Dock 角标通道：Dart 侧只发 (count, urgent)，这里决定怎么显示。
  ///
  /// 为什么不做本地计数：未读数是服务端的单一真源（见 server/src/unread.js），
  /// 原生侧只是"显示层"，重算一遍必然两边对不上。
  private var badgeChannel: FlutterMethodChannel?

  /// 菜单栏（系统托盘）通道。
  private var trayChannel: FlutterMethodChannel?
  private var statusItem: NSStatusItem?
  private var trayMenu: NSMenu?
  private var openLabel = "Open Orbis"
  private var quitLabel = "Quit Orbis"

  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)

    RegisterGeneratedPlugins(registry: flutterViewController)

    let channel = FlutterMethodChannel(
      name: "orbis/taskbar_badge",
      binaryMessenger: flutterViewController.engine.binaryMessenger)
    channel.setMethodCallHandler { [weak self] call, result in
      guard call.method == "setBadge" else {
        result(FlutterMethodNotImplemented)
        return
      }
      let args = call.arguments as? [String: Any] ?? [:]
      let count = (args["count"] as? NSNumber)?.intValue ?? 0
      let urgent = (args["urgent"] as? NSNumber)?.boolValue ?? false
      self?.applyBadge(count: count, urgent: urgent)
      result(nil)
    }
    self.badgeChannel = channel

    let tray = FlutterMethodChannel(
      name: "orbis/system_tray",
      binaryMessenger: flutterViewController.engine.binaryMessenger)
    tray.setMethodCallHandler { [weak self] call, result in
      self?.handleTrayCall(call, result: result)
    }
    self.trayChannel = tray
    (NSApp.delegate as? AppDelegate)?.trayChannel = tray

    super.awakeFromNib()
  }

  // MARK: - 托盘通道

  private func handleTrayCall(_ call: FlutterMethodCall, result: @escaping FlutterResult) {
    let args = call.arguments as? [String: Any] ?? [:]
    switch call.method {
    case "init":
      let ok = installStatusItem(
        tooltip: args["tooltip"] as? String ?? "Orbis",
        open: args["openLabel"] as? String ?? openLabel,
        quit: args["quitLabel"] as? String ?? quitLabel)
      result(ok)
    case "updateLabels":
      let tooltip = args["tooltip"] as? String ?? "Orbis"
      let nextOpen = args["openLabel"] as? String ?? openLabel
      let nextQuit = args["quitLabel"] as? String ?? quitLabel
      // AppKit 状态一律在主线程改（与 applyBadge 同一套约定）
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.openLabel = nextOpen
        self.quitLabel = nextQuit
        self.statusItem?.button?.toolTip = tooltip
        self.rebuildMenu()
      }
      result(nil)
    case "showHint":
      // macOS 的通知中心需要用户授权，气泡提示反而会弹授权窗 —— 静默 no-op。
      result(nil)
    case "showWindow":
      DispatchQueue.main.async { [weak self] in
        self?.showMainWindow()
      }
      result(nil)
    case "quit":
      // ★ 先回话再异步退出：在 MethodChannel 回调里同步 terminate 会把
      //   Flutter 引擎连同它的调用栈一起拆掉（崩溃或卡死）。
      result(true)
      DispatchQueue.main.async { [weak self] in
        self?.teardownTray()
        (NSApp.delegate as? AppDelegate)?.confirmQuit()
      }
    default:
      result(FlutterMethodNotImplemented)
    }
  }

  /// 装菜单栏图标。返回 false 表示没装上（Dart 侧就不会把关窗改成"藏起来"）。
  private func installStatusItem(tooltip: String, open: String, quit: String) -> Bool {
    let install = { [weak self] () -> Bool in
      guard let self else { return false }
      self.openLabel = open
      self.quitLabel = quit
      if self.statusItem == nil {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        // 图标用应用自己的图标缩到 18x18（菜单栏标准高度），零额外资源文件。
        if let button = item.button {
          if let icon = NSApp.applicationIconImage?.copy() as? NSImage {
            icon.size = NSSize(width: 18, height: 18)
            button.image = icon
          } else {
            button.title = "O"
          }
          button.toolTip = tooltip
          button.target = self
          button.action = #selector(self.statusItemClicked(_:))
          button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
        self.statusItem = item
        (NSApp.delegate as? AppDelegate)?.setStatusItem(item)
      } else {
        self.statusItem?.button?.toolTip = tooltip
      }
      self.rebuildMenu()
      return self.statusItem != nil
    }

    if Thread.isMainThread {
      return install()
    }
    var ok = false
    DispatchQueue.main.sync { ok = install() }
    return ok
  }

  private func rebuildMenu() {
    let menu = NSMenu()
    menu.delegate = self
    let openItem = NSMenuItem(title: openLabel, action: #selector(menuOpen), keyEquivalent: "")
    openItem.target = self
    menu.addItem(openItem)
    menu.addItem(NSMenuItem.separator())
    let quitItem = NSMenuItem(title: quitLabel, action: #selector(menuQuit), keyEquivalent: "")
    quitItem.target = self
    menu.addItem(quitItem)
    trayMenu = menu
  }

  @objc private func menuOpen() {
    showMainWindow()
    trayChannel?.invokeMethod("onShowRequested", arguments: nil)
  }

  @objc private func menuQuit() {
    // ★ 走 NSApp.terminate：它会进入 AppDelegate.applicationShouldTerminate →
    //   发 onQuitRequested + .terminateLater + 4 秒兜底计时器。
    //   自己 invokeMethod 的话，Dart 侧卡住时菜单栏「退出」就永远没反应了。
    NSApp.terminate(nil)
  }

  /// 左键 = 直接唤起窗口；右键 / Ctrl+左键 = 弹菜单。
  @objc private func statusItemClicked(_ sender: Any?) {
    guard let item = statusItem, let button = item.button else { return }
    let event = NSApp.currentEvent
    let rightClick = event?.type == .rightMouseUp
    let ctrlClick = event?.modifierFlags.contains(.control) == true
    if rightClick || ctrlClick {
      // NSStatusItem 只有"有 menu 时自动弹"这一条原生路径：
      // 临时挂上菜单、模拟一次点击，menuDidClose 里再摘掉 ——
      // 这样左键还能保持"直接唤起窗口"的语义。
      rebuildMenu()
      item.menu = trayMenu
      button.performClick(nil)
      return
    }
    menuOpen()
  }

  func menuDidClose(_ menu: NSMenu) {
    // 摘掉临时挂上去的菜单（见 statusItemClicked 的说明）。
    if statusItem?.menu === menu {
      statusItem?.menu = nil
    }
  }

  private func teardownTray() {
    if let item = statusItem {
      NSStatusBar.system.removeStatusItem(item)
    }
    statusItem = nil
    (NSApp.delegate as? AppDelegate)?.setStatusItem(nil)
  }

  private func showMainWindow() {
    if isMiniaturized { deminiaturize(nil) }
    makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  /// 切主线程更新 Dock 角标；紧急且不在前台时请求一次用户注意（跳一下）。
  private func applyBadge(count: Int, urgent: Bool) {
    DispatchQueue.main.async {
      if count > 0 {
        NSApp.dockTile.badgeLabel = count > 99 ? "99+" : "\(count)"
      } else {
        NSApp.dockTile.badgeLabel = nil
      }
      NSApp.dockTile.display()
      if urgent && count > 0 && !NSApp.isActive {
        NSApp.requestUserAttention(.informationalRequest)
      }
    }
  }
}
