#include "flutter_window.h"

#include <dwmapi.h>

#include <optional>
#include <string>

#include "flutter/generated_plugin_registrant.h"
#include "taskbar_badge.h"

FlutterWindow::FlutterWindow(const flutter::DartProject& project)
    : project_(project) {}

FlutterWindow::~FlutterWindow() {}

bool FlutterWindow::OnCreate() {
  if (!Win32Window::OnCreate()) {
    return false;
  }

  // 深色标题栏（否则会跟着系统强调色走，很容易是一块刺眼的亮色）
  HWND handle = GetHandle();

  // ★ 无边框：Windows 在 CreateWindow 时会把 WS_CAPTION 补回来（实测：
  //   传进去 0x020f0000，拿回来 0x06cf0000），所以只能在创建之后强制去掉。
  //   配合 MessageHandler 里的 WM_NCCALCSIZE 返回 0，标题栏和边框彻底消失。
  LONG style = GetWindowLong(handle, GWL_STYLE);
  style &= ~(WS_CAPTION | WS_BORDER | WS_DLGFRAME);
  SetWindowLong(handle, GWL_STYLE, style);
  SetWindowPos(handle, nullptr, 0, 0, 0, 0,
               SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE |
                   SWP_FRAMECHANGED);
  BOOL dark_mode = TRUE;
  DwmSetWindowAttribute(handle, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */,
                        &dark_mode, sizeof(dark_mode));
  const COLORREF caption = RGB(0x0E, 0x0E, 0x0E);
  DwmSetWindowAttribute(handle, 35 /* DWMWA_CAPTION_COLOR */, &caption,
                        sizeof(caption));
  const COLORREF border = RGB(0x24, 0x24, 0x24);
  DwmSetWindowAttribute(handle, 34 /* DWMWA_BORDER_COLOR */, &border,
                        sizeof(border));

  RECT frame = GetClientArea();

  // The size here must match the window dimensions to avoid unnecessary surface
  // creation / destruction in the startup path.
  flutter_controller_ = std::make_unique<flutter::FlutterViewController>(
      frame.right - frame.left, frame.bottom - frame.top, project_);
  // Ensure that basic setup of the controller was successful.
  if (!flutter_controller_->engine() || !flutter_controller_->view()) {
    return false;
  }
  RegisterPlugins(flutter_controller_->engine());

  // 任务栏角标通道：Dart 侧 TaskbarBadge.update() 只发 (count, urgent)。
  taskbar_channel_ =
      std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
          flutter_controller_->engine()->messenger(), "orbis/taskbar_badge",
          &flutter::StandardMethodCodec::GetInstance());
  taskbar_channel_->SetMethodCallHandler(
      [this](const flutter::MethodCall<flutter::EncodableValue>& call,
             std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>>
                 result) {
        if (call.method_name() != "setBadge") {
          result->NotImplemented();
          return;
        }
        int count = 0;
        bool urgent = false;
        if (const auto* args =
                std::get_if<flutter::EncodableMap>(call.arguments())) {
          auto count_it = args->find(flutter::EncodableValue("count"));
          if (count_it != args->end()) {
            if (const auto* v = std::get_if<int32_t>(&count_it->second)) {
              count = *v;
            } else if (const auto* v64 =
                           std::get_if<int64_t>(&count_it->second)) {
              count = static_cast<int>(*v64);
            }
          }
          auto urgent_it = args->find(flutter::EncodableValue("urgent"));
          if (urgent_it != args->end()) {
            if (const auto* v = std::get_if<bool>(&urgent_it->second)) {
              urgent = *v;
            }
          }
        }
        taskbar_badge_.SetBadge(GetHandle(), count, urgent);
        result->Success();
      });
  // 系统托盘通道：Dart 侧 DesktopTray 只发几个动词 + 三段文案。
  //
  // 文案（tooltip / 打开 / 退出）由 Dart 传十六进制 UTF-8 以外的普通字符串，
  // 走 StandardMethodCodec 的 EncodableValue(std::string)（UTF-8）→ 这里转 UTF-16。
  tray_channel_ = std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
      flutter_controller_->engine()->messenger(), "orbis/system_tray",
      &flutter::StandardMethodCodec::GetInstance());
  tray_channel_->SetMethodCallHandler(
      [this](const flutter::MethodCall<flutter::EncodableValue>& call,
             std::unique_ptr<flutter::MethodResult<flutter::EncodableValue>>
                 result) {
        const auto* args = std::get_if<flutter::EncodableMap>(call.arguments());
        auto arg_string = [args](const char* key) -> std::string {
          if (!args) return std::string();
          auto it = args->find(flutter::EncodableValue(key));
          if (it == args->end()) return std::string();
          if (const auto* v = std::get_if<std::string>(&it->second)) return *v;
          return std::string();
        };
        auto to_wide = [](const std::string& text) {
          if (text.empty()) return std::wstring();
          const int size = MultiByteToWideChar(CP_UTF8, 0, text.data(),
                                              static_cast<int>(text.size()), nullptr, 0);
          if (size <= 0) return std::wstring();
          std::wstring out(static_cast<size_t>(size), L'\0');
          MultiByteToWideChar(CP_UTF8, 0, text.data(),
                              static_cast<int>(text.size()), out.data(), size);
          return out;
        };

        if (call.method_name() == "init") {
          const bool ok = system_tray_.Install(GetHandle(), to_wide(arg_string("tooltip")),
                                               to_wide(arg_string("openLabel")),
                                               to_wide(arg_string("quitLabel")));
          result->Success(flutter::EncodableValue(ok));
          return;
        }
        if (call.method_name() == "updateLabels") {
          system_tray_.UpdateLabels(to_wide(arg_string("tooltip")),
                                    to_wide(arg_string("openLabel")),
                                    to_wide(arg_string("quitLabel")));
          result->Success();
          return;
        }
        if (call.method_name() == "showHint") {
          system_tray_.ShowHint(to_wide(arg_string("title")),
                                to_wide(arg_string("body")));
          result->Success();
          return;
        }
        if (call.method_name() == "showWindow") {
          RestoreAndFocusWindow(GetHandle());
          result->Success();
          return;
        }
        if (call.method_name() == "quit") {
          // ★ 先摘图标、先回话，再**异步**销毁窗口。
          //   在回调里同步 DestroyWindow 会连带销毁 flutter_controller_，
          //   而它的调用栈还在我们下面 —— 典型的 use-after-free。
          system_tray_.Remove();
          result->Success(flutter::EncodableValue(true));
          PostMessageW(GetHandle(), kQuitMessage, 0, 0);
          return;
        }
        result->NotImplemented();
      });

  SetChildContent(flutter_controller_->view()->GetNativeWindow());

  flutter_controller_->engine()->SetNextFrameCallback([&]() {
    this->Show();
  });

  // Flutter can complete the first frame before the "show window" callback is
  // registered. The following call ensures a frame is pending to ensure the
  // window is shown. It is a no-op if the first frame hasn't completed yet.
  flutter_controller_->ForceRedraw();

  return true;
}

bool FlutterWindow::RestoreAndFocusWindow(HWND hwnd) {
  if (!hwnd) return false;
  if (IsIconic(hwnd)) {
    ShowWindow(hwnd, SW_RESTORE);
  } else {
    ShowWindow(hwnd, SW_SHOW);
  }
  SetForegroundWindow(hwnd);
  BringWindowToTop(hwnd);
  // 从托盘恢复时窗口的"任务栏按钮"是新建的：角标要补画一次，
  // 否则未读数会一直不显示（直到下一次 badge 更新）。
  taskbar_badge_.OnTaskbarButtonCreated(hwnd);
  return true;
}

void FlutterWindow::NotifyDart(const char* method) {
  if (!tray_channel_) return;
  tray_channel_->InvokeMethod(method, std::make_unique<flutter::EncodableValue>());
}

void FlutterWindow::OnDestroy() {
  tray_channel_.reset();
  system_tray_.Remove();
  taskbar_channel_.reset();
  taskbar_badge_.SetBadge(GetHandle(), 0, false);
  if (flutter_controller_) {
    flutter_controller_ = nullptr;
  }

  Win32Window::OnDestroy();
}

LRESULT
FlutterWindow::MessageHandler(HWND hwnd, UINT const message,
                              WPARAM const wparam,
                              LPARAM const lparam) noexcept {
  // 资源管理器（重新）创建**任务栏按钮**：只补画角标。
  //
  // ★ 托盘图标不能挂在这条消息上：窗口藏在托盘里时**没有任务栏按钮**，
  //   Explorer 重启只会广播 `TaskbarCreated`（下面那条），这条根本不发 ——
  //   挂在这里就会出现"藏在托盘里的窗口，Explorer 一重启图标就没了"。
  static const UINT kTaskbarButtonCreated =
      RegisterWindowMessageW(L"TaskbarButtonCreated");
  if (message == kTaskbarButtonCreated) {
    taskbar_badge_.OnTaskbarButtonCreated(hwnd);
    return 0;
  }

  // 资源管理器（重新）启动：通知区被清空，托盘图标要重挂。
  static const UINT kTaskbarCreated =
      RegisterWindowMessageW(L"TaskbarCreated");
  if (message == kTaskbarCreated) {
    system_tray_.OnTaskbarCreated(hwnd);
    return 0;
  }

  // ---- 单实例唤起：第二个进程把消息投给我们，这里把窗口拉回来 ----
  static const UINT kOrbisActivateExisting =
      RegisterWindowMessageW(L"OrbisActivateExistingWindow");
  if (message == kOrbisActivateExisting) {
    RestoreAndFocusWindow(hwnd);
    NotifyDart("onShowRequested");
    return 0;
  }

  // ---- 托盘图标回调（左键唤起 / 右键菜单）----
  if (message == SystemTrayController::kCallbackMessage) {
    system_tray_.HandleCallback(
        hwnd, lparam,
        [this, hwnd]() {
          RestoreAndFocusWindow(hwnd);
          NotifyDart("onShowRequested");
        },
        [this]() {
          // 只通知 Dart：它要先停托管服务端、保存窗口位置，再回一条 "quit"。
          // 这里**不能**顺手 PostMessage(kQuitMessage) —— 那会抢在 Dart 清理之前
          // 把窗口销毁掉，服务端进程就变成孤儿了。
          NotifyDart("onQuitRequested");
        });
    return 0;
  }

  // ---- 异步退出：消息循环里销毁，避开 MethodChannel 回调栈（见头文件说明）----
  if (message == kQuitMessage) {
    system_tray_.Remove();
    DestroyWindow(hwnd);
    return 0;
  }

  // ---- 窗口显示/隐藏：恢复时补画角标 ----
  if (message == WM_SHOWWINDOW) {
    if (wparam == TRUE) taskbar_badge_.OnTaskbarButtonCreated(hwnd);
    // 交给 Flutter 与 Win32Window 继续处理
  }

  // ---- 关机 / 重装（Inno Setup Restart Manager 也是这条路径）----
  //   ★ 绝不能拦：拦了用户就没法关机、安装程序也会卡在"请关闭 Orbis"。
  if (message == WM_QUERYENDSESSION) {
    return TRUE;
  }
  if (message == WM_ENDSESSION) {
    if (wparam == TRUE) {
      system_tray_.Remove();
      DestroyWindow(hwnd);
      return 0;
    }
  }

  // ---- 无边框窗口 ----
  // ★ 必须放在 Flutter 的 HandleTopLevelWindowProc 之前：
  //   否则这个消息会被上游吃掉，我们自己的处理永远跑不到。
  // 返回 0 = 客户区覆盖整个窗口 → 标题栏和边框彻底消失（但样式位还在，
  // Windows 自已在 CreateWindow 时会补回 WS_CAPTION，改样式没用）。
  if (message == WM_NCCALCSIZE && wparam == TRUE) {
    auto* params = reinterpret_cast<NCCALCSIZE_PARAMS*>(lparam);
    // 最大化时 Windows 会把窗口撑到工作区之外，补回边距，否则内容被任务栏盖住
    if (IsZoomed(hwnd)) {
      const int frame_x =
          GetSystemMetrics(SM_CXSIZEFRAME) + GetSystemMetrics(SM_CXPADDEDBORDER);
      const int frame_y =
          GetSystemMetrics(SM_CYSIZEFRAME) + GetSystemMetrics(SM_CXPADDEDBORDER);
      params->rgrc[0].left += frame_x;
      params->rgrc[0].right -= frame_x;
      params->rgrc[0].top += frame_y;
      params->rgrc[0].bottom -= frame_y;
    }
    return 0;
  }

  // Give Flutter, including plugins, an opportunity to handle window messages.
  if (flutter_controller_) {
    std::optional<LRESULT> result =
        flutter_controller_->HandleTopLevelWindowProc(hwnd, message, wparam,
                                                      lparam);
    if (result) {
      return *result;
    }
  }

  switch (message) {
    case WM_FONTCHANGE:
      flutter_controller_->engine()->ReloadSystemFonts();
      break;
  }

  return Win32Window::MessageHandler(hwnd, message, wparam, lparam);
}
