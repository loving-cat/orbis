// 系统通知和任务来源。不同设备使用当前 App 的语言。
import 'area.dart';

const areaExtensionEvents = StringArea(
  zh: {
    'extensionEvent.attention': '有 {count} 条动作等你批准或核对',
    'extensionEvent.failed': '有 {count} 条动作执行失败',
    'extensionEvent.expired': '有 {count} 条动作已过期，未发出',
    'extensionEvent.error': '扩展运行异常，请查看详情',
    'extensionEvent.source': '来自扩展：{name}',
    'extensionEvent.pending': '待处理',
  },
  en: {
    'extensionEvent.attention': 'Actions awaiting your approval or review: {count}',
    'extensionEvent.failed': 'Failed actions: {count}',
    'extensionEvent.expired': 'Expired actions that were not sent: {count}',
    'extensionEvent.error': 'The extension has an error. Open its details to check.',
    'extensionEvent.source': 'From extension: {name}',
    'extensionEvent.pending': 'Review',
  },
);
