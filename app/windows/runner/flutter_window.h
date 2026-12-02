#ifndef RUNNER_FLUTTER_WINDOW_H_
#define RUNNER_FLUTTER_WINDOW_H_

#include <flutter/dart_project.h>
#include <flutter/method_channel.h>
#include <flutter/standard_method_codec.h>
#include <flutter/flutter_view_controller.h>

#include <memory>

#include "system_tray.h"
#include "taskbar_badge.h"
#include "win32_window.h"

// A window that does nothing but host a Flutter view.
class FlutterWindow : public Win32Window {
 public:
  // Creates a new FlutterWindow hosting a Flutter view running |project|.
  explicit FlutterWindow(const flutter::DartProject& project);
  virtual ~FlutterWindow();

 protected:
  // Win32Window:
  bool OnCreate() override;
  void OnDestroy() override;
  LRESULT MessageHandler(HWND window, UINT const message, WPARAM const wparam,
                         LPARAM const lparam) noexcept override;

 private:
  // The project to run.
  flutter::DartProject project_;

  // The Flutter instance hosted by this window.
  std::unique_ptr<flutter::FlutterViewController> flutter_controller_;

  // 任务栏角标通道（orbis/taskbar_badge）与控制器
  std::unique_ptr<flutter::MethodChannel<flutter::EncodableValue>>
      taskbar_channel_;
  TaskbarBadgeController taskbar_badge_;

  // 系统托盘通道（orbis/system_tray）与控制器。
  //
  // ★ 用消息而不是直接 ShowWindow：托盘回调发生在窗口消息循环里，
  //   在这里同步 Show/Destroy 会把消息处理重入进 Flutter 的引擎回调，
  //   实测会让 flutter_controller_ 在自己调用栈里被销毁（UAF）。
  std::unique_ptr<flutter::MethodChannel<flutter::EncodableValue>>
      tray_channel_;
  SystemTrayController system_tray_;

  // 恢复并聚焦主窗口（托盘左键 / 单实例唤起 / Dock 唤起都走它）。
  bool RestoreAndFocusWindow(HWND hwnd);

  // 发一条无参方法给 Dart（onShowRequested / onQuitRequested）。
  void NotifyDart(const char* method);

  // 异步退出：先回 result，再投递这条消息让消息循环去 DestroyWindow。
  // 严禁在 MethodChannel 回调里同步销毁 flutter_controller_。
  static constexpr UINT kQuitMessage = WM_APP + 0x43;
};

#endif  // RUNNER_FLUTTER_WINDOW_H_
