import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow {
  /// Dock 角标通道：Dart 侧只发 (count, urgent)，这里决定怎么显示。
  ///
  /// 为什么不做本地计数：未读数是服务端的单一真源（见 server/src/unread.js），
  /// 原生侧只是"显示层"，重算一遍必然两边对不上。
  private var badgeChannel: FlutterMethodChannel?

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

    super.awakeFromNib()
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
