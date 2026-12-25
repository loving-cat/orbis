/// 空间在界面上怎么称呼：名字、状态和连不上的原因，列表、说明页和通知共用。
library;

import 'l10n/app_strings.dart';
import 'spaces_models.dart';

String spaceName(SpaceInfo space, AppStrings s) => space.isPersonal ? s.t('spaces.personal') : space.name;

/// 「运营空间」。本来就叫「某某空间」的不再重复。
String spaceTitle(SpaceInfo space, AppStrings s) {
  final name = spaceName(space, s), word = s.t('spaces.word');
  return name.toLowerCase().endsWith(word.trim().toLowerCase()) ? name : '$name$word';
}

/// 「运行中 · 3 条未读 · 2 条待批准」，没有的不写。
String spaceSummary(SpaceInfo space, AppStrings s) => [
  spaceStateText(space.state, s),
  if (space.unread > 0) s.tf('spaces.unread', {'n': space.unread}),
  if (space.pending > 0) s.tf('spaces.pending', {'n': space.pending}),
].join(' · ');

/// 有备份时说清它是什么时候的、恢复会改掉什么。2026-12-22 14:05，不带秒。
String spaceBackupText(SpaceInfo space, AppStrings s) {
  final at = space.backupAt;
  if (at == null) return '';
  return s.tf('spaces.backup', {'at': '${DateTime.fromMillisecondsSinceEpoch(at)}'.substring(0, 16)});
}

String spaceStateText(SpaceState state, AppStrings s) => s.t('spaces.state.${state.name}');
String spaceTroubleText(SpaceTrouble trouble, AppStrings s) => s.t('spaces.trouble.${trouble.name}');
