#include <flutter/dart_project.h>
#include <flutter/flutter_view_controller.h>
#include <windows.h>

#include "flutter_window.h"
#include "utils.h"

int APIENTRY wWinMain(_In_ HINSTANCE instance, _In_opt_ HINSTANCE prev,
                      _In_ wchar_t *command_line, _In_ int show_command) {
  // Attach to console when present (e.g., 'flutter run') or create a
  // new console when running with a debugger.
  if (!::AttachConsole(ATTACH_PARENT_PROCESS) && ::IsDebuggerPresent()) {
    CreateAndAttachConsole();
  }

  // Initialize COM, so that it is available for use in the library and/or
  // plugins.
  ::CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

  // ---- 单实例保护 ----
  //
  // ★ 为什么按"每用户"命名（Local\）而不是 Global\：Global 需要管理员权限，
  //   且同一台机器上的另一个 Windows 用户应该能开自己的 Orbis。
  // ★ Debug 与 Release 用不同名字：本地 `flutter run`（Debug）和已安装的
  //   正式版可以同时开着，否则一跑就"第二个进程直接退出"，很难调试。
#ifdef _DEBUG
  constexpr const wchar_t* kMutexName = L"Local\\OrbisDesktopSingleInstanceMutex_Debug";
#else
  constexpr const wchar_t* kMutexName = L"Local\\OrbisDesktopSingleInstanceMutex";
#endif
  HANDLE single_instance = ::CreateMutexW(nullptr, TRUE, kMutexName);
  const DWORD mutex_error = ::GetLastError();
  if (single_instance && mutex_error == ERROR_ALREADY_EXISTS) {
    // 已经有一个在跑：把它从托盘/后台拉出来，然后自己安静退出。
    HWND existing = ::FindWindowW(L"FLUTTER_RUNNER_WIN32_WINDOW", L"Orbis");
    if (existing) {
      // 允许目标窗口抢前台（否则 Windows 只会闪任务栏）
      ::AllowSetForegroundWindow(ASFW_ANY);
      ::PostMessageW(existing,
                     ::RegisterWindowMessageW(L"OrbisActivateExistingWindow"), 0, 0);
    }
    ::CloseHandle(single_instance);
    ::CoUninitialize();
    return EXIT_SUCCESS;
  }

  flutter::DartProject project(L"data");

  std::vector<std::string> command_line_arguments =
      GetCommandLineArguments();

  project.set_dart_entrypoint_arguments(std::move(command_line_arguments));

  FlutterWindow window(project);
  Win32Window::Point origin(10, 10);
  Win32Window::Size size(1280, 720);
  if (!window.Create(L"Orbis", origin, size)) {
    if (single_instance) ::CloseHandle(single_instance);
    return EXIT_FAILURE;
  }
  window.SetQuitOnClose(true);

  ::MSG msg;
  while (::GetMessage(&msg, nullptr, 0, 0)) {
    ::TranslateMessage(&msg);
    ::DispatchMessage(&msg);
  }

  if (single_instance) ::CloseHandle(single_instance);
  ::CoUninitialize();
  return EXIT_SUCCESS;
}
