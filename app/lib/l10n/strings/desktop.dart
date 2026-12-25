// 桌面相关的两个"放宽"开关（设置在「系统」标签页里，和授权面板同页）。

import 'area.dart';

const areaDesktop = StringArea(
  zh: {
    'desk.title': '本机权限',
    'desk.subtitle': '允许本机批准或信任合成输入会放宽限制。每次更改都会记入审计。',
    'desk.space.subtitle': '允许本机批准会放宽限制。每次更改都会记入审计。',
    'desk.space.allowLocalHint': '关闭后，要你批准的事只能在手机上批准。允许本机批准时，可执行命令的 Bot 也有可能自行批准操作。',
    'desk.allowLocal': '允许在这台电脑上批准',
    'desk.allowLocalHint': '关闭后，操作鼠标、执行命令和推送代码只能在手机上批准。允许本机批准时，可执行命令的 Bot 也有可能自行批准操作。',
    'desk.trustPhantom': '信任合成输入',
    'desk.trustPhantomHint': '忽略远程控制或串流软件产生的静止鼠标事件。你实际移动鼠标时，Bot 仍会暂停操作。',
    'desk.awayAfter': '离开后才允许操作鼠标',
    'desk.awayAfterHint': '开启后，本机空闲 {minutes} 分钟，Bot 才能操作当前桌面。独立桌面不受影响。',
    'desk.awaySecondsHint': '开启后，本机空闲 {seconds} 秒，Bot 才能操作当前桌面。独立桌面不受影响。',
    'desk.diagnose': '输入环境',
    'desk.synthetic': '检测到有程序在持续合成输入（光标不动）',
    'desk.clean': '正常',
    'desk.saved': '已保存',
    'desk.minutes': '分钟',
  },
  en: {
    'desk.title': 'Desktop access',
    'desk.subtitle': 'Local approvals and trusted synthetic input relax restrictions. Each change is audited.',
    'desk.space.subtitle': 'Local approvals relax restrictions. Each change is audited.',
    'desk.space.allowLocalHint':
        'Turn off to require phone approval for anything that needs it. When enabled, a bot with command access could approve its own actions.',
    'desk.allowLocal': 'Allow approving on this computer',
    'desk.allowLocalHint': 'Turn off to require phone approval for mouse control, commands and pushes. When enabled, a bot with command access could approve its own actions.',
    'desk.trustPhantom': 'Trust synthetic input',
    'desk.trustPhantomHint': 'Ignore stationary pointer events from remote control and streaming apps. Bots still pause when you move the mouse.',
    'desk.awayAfter': 'Wait until I’m away',
    'desk.awayAfterHint': 'When enabled, bots wait for {minutes} minutes of inactivity before using this desktop. Isolated desktops are unaffected.',
    'desk.awaySecondsHint': 'When enabled, bots wait for {seconds} seconds of inactivity before using this desktop. Isolated desktops are unaffected.',
    'desk.diagnose': 'Input environment',
    'desk.synthetic': 'Some program is continuously synthesising input (cursor never moves)',
    'desk.clean': 'Normal',
    'desk.saved': 'Saved',
    'desk.minutes': 'min',
  },
);
