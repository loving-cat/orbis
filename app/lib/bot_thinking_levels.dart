/// Bot 能选哪几档思考，由它用的模型决定。成员页、右侧面板和复制 Bot 共用。
library;

import 'model_group_capacity.dart' show kThinkingLevels;
import 'models.dart';

/// 模型关了思考就一档都没有，界面整块不展示。没声明档位、或者认不出是哪个模型，就给全部七档。
List<String> thinkingLevelsFor(List<ModelGroup> groups, String? slug) {
  final spec = _specOf(groups, slug);
  if (spec == null) return kThinkingLevels;
  if (!spec.reasoning) return const [];
  if (spec.thinkingLevels.isEmpty) return kThinkingLevels;
  // 只留界面认识的那几档，顺序跟着界面走
  return [
    for (final level in kThinkingLevels)
      if (spec.thinkingLevels.contains(level)) level,
  ];
}

/// Bot 选的是哪个模型组里的哪个模型。写法有两种：`组标识/模型标识`，或者只有后半截。
/// 认不出来返回 null，不瞎猜。
ModelSpec? _specOf(List<ModelGroup> groups, String? slug) {
  final raw = (slug ?? '').trim();
  if (raw.isEmpty) return null;
  final full = raw.contains('/');
  final hits = [
    for (final group in groups)
      for (final model in group.models)
        if ((full ? group.slugFor(model.id) : model.id) == raw) model,
  ];
  // 只有后半截时，几个组里都有就不知道是哪个
  return full || hits.length == 1 ? hits.firstOrNull : null;
}
