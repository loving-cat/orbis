#include "system_tray.h"

#include <cwchar>

#include "resource.h"

namespace {

// 把 |text| 复制进定长 wchar 数组并保证以 NUL 结尾（超长直接截断）。
// NOTIFYICONDATAW 的 szTip / szInfo / szInfoTitle 都是定长数组，
// 用 wcscpy_s 之外的方式拷贝时最容易忘掉结尾 —— 那会让 Shell 读到相邻字段里去。
template <size_t N>
void CopyTruncated(wchar_t (&dest)[N], const std::wstring& text) {
  // 编译期断言而不是 `if (N == 0)`：后者在 MSVC 上会报 C4127（条件常量），
  // 而本工程开了 /WX —— 一个无害的判断直接把构建变成失败。
  static_assert(N > 0, "destination must have room for the terminator");
  const size_t count = text.size() < (N - 1) ? text.size() : (N - 1);
  if (count > 0) std::wmemcpy(dest, text.data(), count);
  dest[count] = L'\0';
}

}  // namespace

SystemTrayController::~SystemTrayController() { Remove(); }

bool SystemTrayController::Install(HWND hwnd, const std::wstring& tooltip,
                                   const std::wstring& open_label,
                                   const std::wstring& quit_label) {
  if (!hwnd) return false;
  tooltip_ = tooltip;
  open_label_ = open_label;
  quit_label_ = quit_label;

  if (!installed_) {
    // 小图标尺寸跟随 DPI（SM_CXSMICON 而不是硬编码 16）。
    const int cx = GetSystemMetrics(SM_CXSMICON);
    const int cy = GetSystemMetrics(SM_CYSMICON);
    HICON icon = static_cast<HICON>(LoadImageW(
        GetModuleHandleW(nullptr), MAKEINTRESOURCEW(IDI_APP_ICON), IMAGE_ICON,
        cx > 0 ? cx : 16, cy > 0 ? cy : 16, LR_DEFAULTCOLOR));
    bool owned = icon != nullptr;
    if (!icon) {
      // 没有 .ico 或 LoadImage 失败：退回资源里的共享图标（**不能**销毁）。
      icon = LoadIconW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(IDI_APP_ICON));
      owned = false;
    }
    if (!icon) return false;

    nid_ = {};
    nid_.cbSize = sizeof(NOTIFYICONDATAW);
    nid_.hWnd = hwnd;
    nid_.uID = 1;
    nid_.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    nid_.uCallbackMessage = kCallbackMessage;
    nid_.hIcon = icon;
    CopyTruncated(nid_.szTip, tooltip);

    if (!Shell_NotifyIconW(NIM_ADD, &nid_)) {
      if (owned && icon) DestroyIcon(icon);
      nid_.hIcon = nullptr;
      return false;
    }
    installed_ = true;
    owns_icon_ = owned;
    return true;
  }

  // 已经装过：只更新文案与提示（不带 NIF_INFO，避免重复弹气泡）。
  nid_.uFlags = NIF_TIP;
  CopyTruncated(nid_.szTip, tooltip);
  Shell_NotifyIconW(NIM_MODIFY, &nid_);
  return true;
}

void SystemTrayController::UpdateLabels(const std::wstring& tooltip,
                                        const std::wstring& open_label,
                                        const std::wstring& quit_label) {
  open_label_ = open_label;
  quit_label_ = quit_label;
  if (!installed_) return;
  tooltip_ = tooltip;
  nid_.uFlags = NIF_TIP;
  CopyTruncated(nid_.szTip, tooltip);
  Shell_NotifyIconW(NIM_MODIFY, &nid_);
}

void SystemTrayController::ShowHint(const std::wstring& title,
                                    const std::wstring& body) {
  if (!installed_ || !nid_.hWnd) return;
  nid_.uFlags = NIF_INFO;
  // 静音：这是"告诉你去哪找"，不是警报，别把人吓一跳。
  nid_.dwInfoFlags = NIIF_INFO | NIIF_NOSOUND;
  CopyTruncated(nid_.szInfoTitle, title);
  CopyTruncated(nid_.szInfo, body);
  Shell_NotifyIconW(NIM_MODIFY, &nid_);
  // 清掉 NIF_INFO，避免后续的 MODIFY 反复重弹同一个气泡。
  nid_.dwInfoFlags = 0;
  nid_.szInfo[0] = L'\0';
  nid_.szInfoTitle[0] = L'\0';
}

void SystemTrayController::OnTaskbarCreated(HWND hwnd) {
  if (!installed_) return;
  // 资源管理器重启后旧图标已经不在通知区里了：直接重挂一次。
  if (hwnd) nid_.hWnd = hwnd;
  // ★ 必须重置**完整**标志位再 NIM_ADD。
  //   UpdateLabels 会把 uFlags 改成 NIF_TIP、ShowHint 会改成 NIF_INFO ——
  //   如果带着那个残留去重挂，Shell 只认到"要 tip"或"要气泡"，
  //   重挂出来的图标既没有图像、也收不到点击（用户看到的是"无图无响应"）。
  nid_.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
  nid_.uCallbackMessage = kCallbackMessage;
  CopyTruncated(nid_.szTip, tooltip_);
  if (!Shell_NotifyIconW(NIM_ADD, &nid_)) {
    // 重挂失败也别丢 installed_：状态是对的，只是这次没成功。
    return;
  }
}

void SystemTrayController::Remove() {
  if (!installed_) {
    if (owns_icon_ && nid_.hIcon) DestroyIcon(nid_.hIcon);
    nid_.hIcon = nullptr;
    owns_icon_ = false;
    return;
  }
  Shell_NotifyIconW(NIM_DELETE, &nid_);
  installed_ = false;
  if (owns_icon_ && nid_.hIcon) DestroyIcon(nid_.hIcon);
  nid_.hIcon = nullptr;
  owns_icon_ = false;
}

void SystemTrayController::HandleCallback(
    HWND hwnd, LPARAM lparam, const std::function<void()>& on_open,
    const std::function<void()>& on_quit) {
  switch (LOWORD(lparam)) {
    case WM_LBUTTONUP:
    case WM_LBUTTONDBLCLK:
      if (on_open) on_open();
      return;
    case WM_RBUTTONUP:
    case WM_CONTEXTMENU:
      break;
    default:
      return;
  }

  HMENU menu = CreatePopupMenu();
  if (!menu) return;
  AppendMenuW(menu, MF_STRING, 1, open_label_.empty() ? L"Open" : open_label_.c_str());
  // 打开是"最常用的那个"，按默认项加粗（用户按回车/双击即触发）。
  SetMenuDefaultItem(menu, 1, FALSE);
  AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
  AppendMenuW(menu, MF_STRING, 2, quit_label_.empty() ? L"Quit" : quit_label_.c_str());

  // ★ KB Q135788：菜单必须先在**前台窗口**上弹出，否则点别处它不会消失
  //   （Windows 只会把点击发给别的窗口，菜单自己收不到 → 粘在屏幕上）。
  SetForegroundWindow(hwnd);
  POINT cursor{};
  GetCursorPos(&cursor);
  const UINT cmd = TrackPopupMenuEx(
      menu, TPM_RIGHTBUTTON | TPM_NONOTIFY | TPM_RETURNCMD | TPM_LEFTALIGN,
      cursor.x, cursor.y, hwnd, nullptr);
  PostMessageW(hwnd, WM_NULL, 0, 0);
  DestroyMenu(menu);

  if (cmd == 1) {
    if (on_open) on_open();
  } else if (cmd == 2) {
    if (on_quit) on_quit();
  }
}
