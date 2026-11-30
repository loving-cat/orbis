import 'models.dart';

/// 资料库里的一条「逻辑文件」：一个最新版 + 它包含的所有历史 id。
class LibraryEntry {
  const LibraryEntry({
    required this.latest,
    required this.allIds,
    required this.versionCount,
  });

  /// 最新那一份（列表里显示它）
  final Attachment latest;

  /// 这个逻辑文件在房间里出现过的**所有**附件 id（含重复副本与旧版本）。
  /// 删的时候要一起删 —— 只删一条，剩下 21 份旧副本会立刻冒出来。
  final List<String> allIds;

  /// 一共几份（1 = 没有重复）
  final int versionCount;

  bool get hasVersions => versionCount > 1;
}

/// 逻辑键：同一个键就是用户眼里「同一个文件」。
///
/// 优先用工作目录相对路径（能区分 `a/报告.md` 与 `b/报告.md`），
/// 没有路径的老附件退回按文件名。都取小写，避免大小写抖动重复。
String libraryLogicalKey(Attachment a) {
  // 规范化要与服务端 artifactLogicalKey 对齐：
  // 去空白、反斜杠转正斜杠、去前导 ./、折叠连续 /、转小写。
  var rel = (a.relPath ?? '').trim().replaceAll('\\', '/');
  if (rel.startsWith('./')) rel = rel.substring(2);
  while (rel.contains('//')) {
    rel = rel.replaceAll('//', '/');
  }
  rel = rel.toLowerCase();
  if (rel.isNotEmpty) return rel;
  return a.name.trim().toLowerCase();
}

/// 把资料库里的附件按逻辑文件收敛，每组只保留最新一份。
///
/// `newestFirst` 必须是**新的在前**的顺序（调用方倒序遍历消息得到）。
/// 同一个键第一次出现的那条即最新版；后面的都是旧版或重复副本。
///
/// 真机事故：一个房间里堆了 22 份一模一样的 `verify-foreign-instance-2.0.2.md`
/// —— 每轮收尾都无条件再挂一份。这里先把它收敛成 1 条，
/// 服务端的产物去重（artifact-dedup.js）负责以后不再产生重复。
List<LibraryEntry> deduplicateLibraryAttachments(List<Attachment> newestFirst) {
  final order = <String>[];
  final byKey = <String, List<Attachment>>{};

  /// 有路径的桶里，按「纯文件名」找到**唯一**那个（多目录同名时返回 null，不盲合并）
  String? uniqueBasenameBucket(String name) {
    final base = name.trim().toLowerCase();
    if (base.isEmpty) return null;
    final hits = [
      for (final key in order)
        if (key.contains('/') && key.split('/').last == base) key,
    ];
    return hits.length == 1 ? hits.first : null;
  }

  for (final a in newestFirst) {
    var key = libraryLogicalKey(a);
    if (key.isEmpty) continue;
    // ★ 老附件只有文件名（没有 relPath），新产物带子目录：
    //   没有这一步，同一份文件会裂成「verify-x.md」和「docs/verify-x.md」两条。
    if ((a.relPath ?? '').trim().isEmpty) {
      final uniq = uniqueBasenameBucket(a.name);
      if (uniq != null) key = uniq;
    }
    final bucket = byKey.putIfAbsent(key, () {
      order.add(key);
      return <Attachment>[];
    });
    bucket.add(a);
  }
  return [
    for (final key in order)
      LibraryEntry(
        latest: byKey[key]!.first,
        // 同一份文件可能因为"改了"而被覆盖过：id 全部收进来，删就删干净
        allIds: [for (final a in byKey[key]!) a.id],
        versionCount: byKey[key]!.length,
      ),
  ];
}
