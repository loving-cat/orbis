/// 通知点开去哪儿：`space:<编号>:<会话或扩展>`。没有前缀的是个人空间的会话，老版本留下的通知也是。
library;

import 'spaces_models.dart';

const _prefix = 'space:';
bool isSpaceRoute(String route) => route.startsWith(_prefix);

/// [space] 为 null 是个人空间，写法和没有空间的时候一样。
String spaceRoute(String? space, String target) => space == null ? target : '$_prefix$space:$target';

/// 认不出的编号返回 null，不能猜成别的空间。
({String space, String target})? parseSpaceRoute(String route) {
  if (!isSpaceRoute(route)) return (space: personalSpaceId, target: route);
  final end = route.indexOf(':', _prefix.length);
  if (end < 0) return null;
  final space = route.substring(_prefix.length, end);
  if (space != personalSpaceId && !validSpaceId(space)) return null;
  return (space: space, target: route.substring(end + 1));
}
