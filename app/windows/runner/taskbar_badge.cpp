#include "taskbar_badge.h"

// ★ NOMINMAX 已由构建选项定义：GDI+ 头会用到 min/max，所以先引入
//   <algorithm> 并显式 using，否则 MSVC 会报 "min is not a member"。
#include <algorithm>
using std::max;
using std::min;

#include <gdiplus.h>
#include <objidl.h>
#include <shellapi.h>
#include <shobjidl.h>

#include <string>

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "ole32.lib")

namespace {

constexpr int kBadgeSize = 32;

// 徽章底色：紧急用醒目的亮红，普通用品牌蓝。两种都**不透明**
// （半透明会让下面的任务栏背景透出来，浅色主题下数字发灰看不清）。
constexpr BYTE kUrgentR = 0xEF;
constexpr BYTE kUrgentG = 0x44;
constexpr BYTE kUrgentB = 0x44;
constexpr BYTE kNormalR = 0x25;
constexpr BYTE kNormalG = 0x63;
constexpr BYTE kNormalB = 0xEB;

std::wstring BadgeLabel(int count) {
  if (count > 99) return L"99+";
  return std::to_wstring(count);
}

}  // namespace

TaskbarBadgeController::TaskbarBadgeController() {
  Gdiplus::GdiplusStartupInput input;
  Gdiplus::GdiplusStartup(&gdiplus_token_, &input, nullptr);
}

TaskbarBadgeController::~TaskbarBadgeController() {
  DestroyCurrentIcon();
  ReleaseTaskbar();
  if (gdiplus_token_ != 0) {
    Gdiplus::GdiplusShutdown(gdiplus_token_);
    gdiplus_token_ = 0;
  }
}

void TaskbarBadgeController::EnsureTaskbar() {
  if (taskbar_ != nullptr) return;
  ITaskbarList3* list = nullptr;
  if (SUCCEEDED(CoCreateInstance(CLSID_TaskbarList, nullptr, CLSCTX_INPROC_SERVER,
                                 IID_PPV_ARGS(&list)))) {
    if (SUCCEEDED(list->HrInit())) {
      taskbar_ = list;
      return;
    }
    list->Release();
  }
}

void TaskbarBadgeController::ReleaseTaskbar() {
  if (taskbar_ == nullptr) return;
  static_cast<ITaskbarList3*>(taskbar_)->Release();
  taskbar_ = nullptr;
}

void TaskbarBadgeController::DestroyCurrentIcon() {
  if (current_ != nullptr) {
    DestroyIcon(current_);
    current_ = nullptr;
  }
}

void TaskbarBadgeController::OnTaskbarButtonCreated(HWND hwnd) {
  // 资源管理器重启后旧接口失效：释放重建，再把当前角标补画上。
  ReleaseTaskbar();
  if (has_badge_ && last_count_ > 0) {
    SetBadge(hwnd, last_count_, last_urgent_);
  }
}

void TaskbarBadgeController::SetBadge(HWND hwnd, int count, bool urgent) {
  if (hwnd == nullptr) return;
  has_badge_ = count > 0;
  last_count_ = count;
  last_urgent_ = urgent;

  EnsureTaskbar();
  if (taskbar_ == nullptr) return;
  auto* list = static_cast<ITaskbarList3*>(taskbar_);

  if (count <= 0) {
    list->SetOverlayIcon(hwnd, nullptr, L"");
    DestroyCurrentIcon();
    return;
  }

  // 1) GDI+ 在 32x32 ARGB 位图上画抗锯齿圆 + 白色粗体数字
  Gdiplus::Bitmap bitmap(kBadgeSize, kBadgeSize, PixelFormat32bppARGB);
  {
    Gdiplus::Graphics graphics(&bitmap);
    graphics.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
    graphics.SetTextRenderingHint(Gdiplus::TextRenderingHintAntiAliasGridFit);
    graphics.Clear(Gdiplus::Color(0, 0, 0, 0));

    const Gdiplus::Color fill(
        255, urgent ? kUrgentR : kNormalR, urgent ? kUrgentG : kNormalG,
        urgent ? kUrgentB : kNormalB);
    Gdiplus::SolidBrush brush(fill);
    graphics.FillEllipse(&brush, 0, 0, kBadgeSize - 1, kBadgeSize - 1);

    const std::wstring label = BadgeLabel(count);
    // 3 字符（99+）自动缩字号，避免溢出圆外
    const Gdiplus::REAL font_px = label.size() >= 3 ? 12.0f : 17.0f;
    Gdiplus::Font font(L"Segoe UI", font_px, Gdiplus::FontStyleBold,
                       Gdiplus::UnitPixel);
    Gdiplus::SolidBrush text_brush(Gdiplus::Color(255, 255, 255, 255));
    Gdiplus::StringFormat format;
    format.SetAlignment(Gdiplus::StringAlignmentCenter);
    format.SetLineAlignment(Gdiplus::StringAlignmentCenter);
    Gdiplus::RectF rect(0, 0, static_cast<Gdiplus::REAL>(kBadgeSize),
                        static_cast<Gdiplus::REAL>(kBadgeSize));
    graphics.DrawString(label.c_str(), static_cast<INT>(label.size()), &font,
                        rect, &format, &text_brush);
  }

  HICON icon = nullptr;
  if (bitmap.GetHICON(&icon) != Gdiplus::Ok || icon == nullptr) return;
  list->SetOverlayIcon(hwnd, icon, urgent ? L"需要你拍板" : L"未读消息");
  // ★ 先设置新图标再销毁旧的：反过来会出现一瞬间没有角标
  DestroyCurrentIcon();
  current_ = icon;
}
