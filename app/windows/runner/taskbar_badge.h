#ifndef RUNNER_TASKBAR_BADGE_H_
#define RUNNER_TASKBAR_BADGE_H_

#include <windows.h>

// Windows 任务栏角标：把未读/待拍板数量画成任务栏按钮上的小圆徽章。
//
// 实现要点（都是踩过的坑）：
//   · 用 ITaskbarList3::SetOverlayIcon，必须等资源管理器发
//     `TaskbarButtonCreated`（或惰性初始化）之后才有效；
//   · 资源管理器重启后要重绘当前角标 —— 所以保存 last_count/last_urgent；
//   · HICON 是我们自己造的，每次替换都要 DestroyIcon，否则句柄泄漏。
class TaskbarBadgeController {
 public:
  TaskbarBadgeController();
  ~TaskbarBadgeController();

  // 设置角标：count <= 0 表示清除。
  void SetBadge(HWND hwnd, int count, bool urgent);

  // 资源管理器（重新）创建任务栏按钮时回调：补画当前角标。
  void OnTaskbarButtonCreated(HWND hwnd);

 private:
  void EnsureTaskbar();
  void ReleaseTaskbar();
  void DestroyCurrentIcon();

  void* taskbar_ = nullptr;   // ITaskbarList3*
  HICON current_ = nullptr;   // 当前角标（我们自己造的，要销毁）
  ULONG_PTR gdiplus_token_ = 0;
  int last_count_ = 0;
  bool last_urgent_ = false;
  bool has_badge_ = false;
};

#endif  // RUNNER_TASKBAR_BADGE_H_
