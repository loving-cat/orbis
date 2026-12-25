/// 空间进不去时电脑上能做什么：启用、重试、用备份恢复。说明页和设置里共用。
library;

import 'package:flutter/widgets.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import 'spaces_controller.dart';

class SpaceFix {
  const SpaceFix(this.labelKey, this.icon, this.run);
  final String labelKey;
  final IconData icon;
  final Future<void> Function() run;
}

/// 第一个是主推的。手机上没有；要自己等的、主机上已经没有的，也没有。
List<SpaceFix> spaceFixes(SpacesController spaces, String id, SpaceTrouble? trouble) {
  if (!spaces.canManage) return const [];
  SpaceFix start(String label) => SpaceFix(label, LucideIcons.play, () => spaces.start(id));
  SpaceFix restore(Future<void> Function() run) => SpaceFix('spaces.restore', LucideIcons.history, run);
  return switch (trouble) {
    SpaceTrouble.stopped => [start('spaces.start')],
    SpaceTrouble.failed => [start('spaces.retry')],
    // 有备份也留着重试：毛病可能出在工作目录上，用不着备份
    SpaceTrouble.problem => [
      if (spaces.find(id)?.backupAt != null) restore(() => spaces.restore(id)),
      start('spaces.retry'),
    ],
    SpaceTrouble.registry when spaces.problem?.canRestore == true => [restore(spaces.restoreRegistry)],
    _ => const [],
  };
}
