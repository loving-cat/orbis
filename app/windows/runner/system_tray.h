#ifndef RUNNER_SYSTEM_TRAY_H_
#define RUNNER_SYSTEM_TRAY_H_

#include <windows.h>

#include <functional>
#include <string>

// Windows 系统托盘（通知区）图标与右键菜单。
//
// 为什么是原生而不是插件：`tray_manager` 之类的插件要往 pubspec 里加依赖、
// 还要跟着升级 Flutter 模板；而这里只需要 Shell_NotifyIconW 一个 API 家族。
// 零依赖意味着打包出来的 exe 不会因为插件 ABI 变化而炸。
//
// 几个必须踩对的细节（都是这个 API 的固有坑）：
//   · 资源管理器重启后图标会消失 —— 必须监听 `TaskbarCreated` 消息重新 NIM_ADD；
//   · 右键菜单在**别的窗口**上弹出时不会自动消失 —— 必须按 KB Q135788
//     先 SetForegroundWindow，弹完再 PostMessage(WM_NULL)，否则菜单会"粘"在屏幕上；
//   · 图标句柄的生命周期：LoadImageW 造出来的是**我们自己的**，替换/析构时必须
//     DestroyIcon；而 LoadIconW 取到的是共享句柄，**不能**销毁（销毁会让别的
//     窗口的图标一起变空白）。
class SystemTrayController {
 public:
  // 托盘回调消息：Shell_NotifyIconW 的 uCallbackMessage 会把它发到窗口。
  static constexpr UINT kCallbackMessage = WM_APP + 0x42;

  SystemTrayController() = default;
  ~SystemTrayController();

  SystemTrayController(const SystemTrayController&) = delete;
  SystemTrayController& operator=(const SystemTrayController&) = delete;

  // 安装托盘图标。成功返回 true（失败时调用方不必打开「关窗进托盘」，
  // 否则用户点 × 之后会既没窗口也没图标 —— 那是真正的失联）。
  bool Install(HWND hwnd, const std::wstring& tooltip,
               const std::wstring& open_label, const std::wstring& quit_label);

  // 更新 tooltip 与菜单文案（语言切换时调）。
  void UpdateLabels(const std::wstring& tooltip, const std::wstring& open_label,
                    const std::wstring& quit_label);

  // 一次性静音气泡（第一次"藏到托盘"时提示用户去哪找）。
  void ShowHint(const std::wstring& title, const std::wstring& body);

  // 资源管理器重启：图标丢了要补挂回来。
  void OnTaskbarCreated(HWND hwnd);

  // 移除图标（退出、关机、析构都要调，避免"幽灵图标"）。
  void Remove();

  // 处理托盘回调消息。on_open = 唤起主窗口，on_quit = 真正退出。
  void HandleCallback(HWND hwnd, LPARAM lparam, const std::function<void()>& on_open,
                      const std::function<void()>& on_quit);

  bool installed() const { return installed_; }

 private:
  NOTIFYICONDATAW nid_{};
  std::wstring tooltip_;
  std::wstring open_label_;
  std::wstring quit_label_;
  bool installed_ = false;
  // hIcon 是不是我们自己 LoadImageW 造出来的（是则析构要 DestroyIcon）
  bool owns_icon_ = false;
};

#endif  // RUNNER_SYSTEM_TRAY_H_
