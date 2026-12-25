/// 空间的动作：进不去时电脑上能做什么，以及动作进行中按钮变灰、失败写出原因。说明页和设置共用。
library;

import 'package:flutter/widgets.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import 'app_state.dart';
import 'error_text.dart';
import 'l10n/l10n.dart';
import 'spaces_controller.dart';

class SpaceFix {
  const SpaceFix(this.labelKey, this.icon, this.run);
  final String labelKey;
  final IconData icon;
  final Future<void> Function() run;
}

/// 第一个是主推的。手机上没有；要自己等的、主机上已经没有的，也没有。
List<SpaceFix> spaceFixes(AppState state, String id, SpaceTrouble? trouble) {
  final spaces = state.spaces;
  if (!spaces.canManage) return const [];
  SpaceFix fix(String label, IconData icon, Future<void> Function() run) => SpaceFix(label, icon, () async {
    await run();
    // 修的可能就是正看着的这个，马上再问一次
    if (state.spaceTrouble != null) await state.recheckSpace();
  });
  SpaceFix start(String label) => fix(label, LucideIcons.play, () => spaces.start(id));
  SpaceFix restore(Future<void> Function() run) => fix('spaces.restore', LucideIcons.history, run);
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

/// 一次只做一个动作：进行中 [busy]，失败的原因留在 [failure] 里给界面写出来。
mixin SpaceActions<T extends StatefulWidget> on State<T> {
  bool busy = false;
  String failure = '';

  Future<void> run(Future<void> Function() action) async {
    if (busy) return;
    final s = L10n.s(context);
    setState(() {
      busy = true;
      failure = '';
    });
    var text = '';
    try {
      await action();
    } catch (error) {
      text = describeError(error, s);
    }
    if (!mounted) return;
    setState(() {
      busy = false;
      failure = text;
    });
  }
}
