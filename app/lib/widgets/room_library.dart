import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../api.dart';
import '../app_state.dart';
import '../l10n/l10n.dart';
import '../library_dedup.dart';
import '../models.dart';
import '../scope.dart';
import '../theme.dart';
import 'attachment_view.dart';
import 'toast.dart';

typedef _File = ({Attachment file, bool fromUser});

/// 「资料库」：这个会话里出现过的**所有附件**，按"谁给的"分两组。
///
/// 为什么值得单独一栏：聊到第三天，要找的是"上周那份 PPT 在哪"，
/// 而不是"翻聊天记录一行行找"。附件是这条对话流里最容易丢的东西 ——
/// 消息会被刷走，资料不该。
///
/// 清单问服务端要，包括很久以前的；刚到的从手上的消息里补在前面。
class RoomLibrary extends StatefulWidget {
  const RoomLibrary({super.key, required this.room});

  final Room room;

  @override
  State<RoomLibrary> createState() => _RoomLibraryState();
}

class _RoomLibraryState extends State<RoomLibrary> {
  /// 每组先列这么多，再多要点一下
  static const _step = 100;

  /// 服务端给的全部文件，新的在前
  List<_File> _all = const [];
  (int, bool)? _fetched;
  int _limit = _step;

  /// 正在勾选的附件 id。非空 = 处于「选择模式」。
  ///
  /// 选择模式不是一开始就开着：平时列表就该能直接点开文件。
  /// 只有用户主动点了右上角的选择按钮（或长按某一行）才进入，
  /// 这时每行左边出现勾选框，顶部出现「全选 / 删除 / 取消」。
  final Set<String> _selected = {};
  bool _selecting = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.of(context);
    // 删过文件、断线重连之后都重新取
    final wanted = (state.filesRevision, state.link == LinkState.online);
    if (wanted == _fetched) return;
    _fetched = wanted;
    if (state.api != null) unawaited(_fetch(state.api!, wanted));
  }

  Future<void> _fetch(Api api, (int, bool) wanted) async {
    try {
      final res = await api.get('/api/rooms/${widget.room.id}/files');
      if (!mounted || wanted != _fetched) return;
      setState(() => _all = [
        for (final json in ((res['files'] as List?) ?? const []).whereType<Map<String, dynamic>>())
          (file: Attachment.fromJson(json), fromUser: json['fromUser'] == true),
      ]);
    } catch (_) {
      // 断线，或者旧版服务端没有这个接口：手上消息里的文件照样能看
    }
  }

  /// 谁给的分两组。同一个文件可能被重复挂了二十几份，每组只显示最新那份，
  /// 旧副本收进 allIds，删除时一起清干净。
  ({List<LibraryEntry> user, List<LibraryEntry> bot}) _entries(AppState state) {
    final known = {for (final f in _all) f.file.id};
    final files = [
      for (final m in (state.messages[widget.room.id] ?? const <Msg>[]).reversed)
        for (final a in m.attachments)
          if (!known.contains(a.id)) (file: a, fromUser: m.isUser),
      ..._all,
    ];
    List<LibraryEntry> of(bool user) => deduplicateLibraryAttachments([
      for (final f in files)
        if (f.fromUser == user) f.file,
    ]);
    return (user: of(true), bot: of(false));
  }

  /// 服务端一次最多删 500 个
  Future<int> _delete(AppState state, List<String> ids) async {
    var n = 0;
    for (var i = 0; i < ids.length; i += 500) {
      n += await state.deleteAttachments(ids.sublist(i, math.min(i + 500, ids.length)));
    }
    if (mounted && n > 0) {
      final gone = ids.toSet();
      setState(() => _all = _all.where((f) => !gone.contains(f.file.id)).toList());
    }
    return n;
  }

  void _toggleSelecting() {
    setState(() {
      _selecting = !_selecting;
      if (!_selecting) _selected.clear();
    });
  }

  Future<void> _deleteOne(BuildContext context, LibraryEntry entry) async {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final ok = await _confirm(
      context,
      title: s.t('room.deleteFileTitle'),
      body: s.tf('room.deleteFileBody', {'name': entry.latest.name}),
    );
    if (!ok) return;
    // ★ 连带删掉同一逻辑文件的所有副本：只删一条的话，剩下 21 份旧副本立刻冒出来
    final n = await _delete(state, entry.allIds);
    if (context.mounted) {
      _toast(
        context,
        n > 0 ? s.t('room.deletedOne') : s.t('room.deleteFailed'),
        error: n <= 0,
      );
    }
  }

  Future<void> _deleteSelected(BuildContext context) async {
    if (_selected.isEmpty) return;
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final ids = _selected.toList();
    // 弹窗说「几条文件」要按逻辑条目数：勾了 1 条 22 份副本不该显示 22
    final (:user, :bot) = _entries(state);
    final entries = [...user, ...bot].where((e) => e.allIds.any(_selected.contains)).length;
    final ok = await _confirm(
      context,
      title: s.t('room.deleteFilesTitle'),
      body: s.tf('room.deleteFilesBody', {'n': '$entries'}),
    );
    if (!ok) return;
    final n = await _delete(state, ids);
    if (!context.mounted) return;
    setState(() {
      _selected.clear();
      _selecting = false;
    });
    _toast(
      context,
      n > 0 ? s.tf('room.deletedMany', {'n': '$n'}) : s.t('room.deleteFailed'),
      error: n <= 0,
    );
  }

  /// 删除不可逆，必须问一次。用站内对话框而不是系统弹窗，样式才一致。
  Future<bool> _confirm(
    BuildContext context, {
    required String title,
    required String body,
  }) async {
    final s = L10n.s(context);
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: PB.bgElevated,
        title: Text(title, style: const TextStyle(fontSize: PB.fsLg)),
        content: SizedBox(
          width: 360,
          child: Text(
            body,
            style: TextStyle(
              fontSize: PB.fsSm,
              color: PB.textSecondary,
              height: 1.6,
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(s.t('common.cancel')),
          ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: PB.danger),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(s.t('common.delete')),
          ),
        ],
      ),
    );
    return ok == true;
  }

  /// 删除结果用右上角轻提示，不用浏览器时代那种底部横条。
  ///
  /// SnackBar 会**铺在窗口底部**，横跨整个内容区：它挡住的是消息列表和
  /// 输入框下沿，而删除结果这种"知道了就行"的消息，不该占那么大一块视觉。
  /// 共享的 toast 飘在右上角、不参与布局、不拦鼠标，看完自己就没了。
  void _toast(BuildContext context, String text, {bool error = false}) {
    toast(context, text, kind: error ? ToastKind.error : ToastKind.success);
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final (user: userEntries, bot: botEntries) = _entries(state);

    if (userEntries.isEmpty && botEntries.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Text(
            s.t('room.noFiles'),
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: PB.fsXs,
              color: PB.textQuaternary,
              height: 1.7,
            ),
          ),
        ),
      );
    }

    // 「全选」只选列出来的，看不见的不会被一起删掉
    final allEntries = [...userEntries.take(_limit), ...botEntries.take(_limit)];
    final rest = userEntries.length + botEntries.length - allEntries.length;
    // 外层统一滚动：工具条 + 列表一起铺开（列表不再自己滚）。
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        if (allEntries.length > 1) _toolbar(context, s, allEntries),
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 10, 14, 24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (userEntries.isNotEmpty) ...[
                _groupTitle(s.t('room.fromUser'), userEntries.length),
                for (final e in userEntries.take(_limit)) _item(context, e),
                const SizedBox(height: 16),
              ],
              if (botEntries.isNotEmpty) ...[
                _groupTitle(s.t('room.fromBot'), botEntries.length),
                for (final e in botEntries.take(_limit)) _item(context, e),
              ],
              if (rest > 0)
                TextButton(
                  onPressed: () => setState(() => _limit += _step),
                  style: TextButton.styleFrom(foregroundColor: PB.textTertiary),
                  child: Text(
                    s.tf('room.moreFiles', {'n': '$rest'}),
                    style: const TextStyle(fontSize: PB.fsXs),
                  ),
                ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _toolbar(BuildContext context, AppStrings s, List<LibraryEntry> entries) {
    if (!_selecting) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(14, 8, 8, 0),
        child: Row(
          children: [
            const Spacer(),
            TextButton.icon(
              key: const ValueKey('library-select'),
              onPressed: _toggleSelecting,
              icon: const Icon(LucideIcons.listChecks, size: 14),
              label: Text(
                s.t('room.select'),
                style: const TextStyle(fontSize: PB.fsXs),
              ),
              style: TextButton.styleFrom(
                foregroundColor: PB.textTertiary,
                visualDensity: VisualDensity.compact,
              ),
            ),
          ],
        ),
      );
    }

    // ★ 按**逻辑条目**算，不能按 id 数：一条逻辑文件可能带着 22 份历史副本，
    //   用 id 数去比会永远"没全选"，计数也会显示成 22 而不是 1。
    final allSelected = entries.isNotEmpty &&
        entries.every((e) => e.allIds.every(_selected.contains));
    final selectedEntries =
        entries.where((e) => e.allIds.any(_selected.contains)).length;
    return Padding(
      padding: const EdgeInsets.fromLTRB(8, 6, 8, 0),
      child: Row(
        children: [
          TextButton(
            key: const ValueKey('library-select-all'),
            onPressed: () => setState(() {
              if (allSelected) {
                _selected.clear();
              } else {
                _selected.addAll([for (final e in entries) ...e.allIds]);
              }
            }),
            style: TextButton.styleFrom(
              visualDensity: VisualDensity.compact,
              foregroundColor: PB.textSecondary,
            ),
            child: Text(
              allSelected ? s.t('room.unselectAll') : s.t('room.selectAll'),
              style: const TextStyle(fontSize: PB.fsXs),
            ),
          ),
          Text(
            s.tf('room.selectedCount', {'n': '$selectedEntries'}),
            style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
          ),
          const Spacer(),
          TextButton(
            key: const ValueKey('library-delete'),
            onPressed: _selected.isEmpty ? null : () => _deleteSelected(context),
            style: TextButton.styleFrom(
              visualDensity: VisualDensity.compact,
              foregroundColor: PB.danger,
            ),
            child: Text(
              s.t('common.delete'),
              style: const TextStyle(fontSize: PB.fsXs),
            ),
          ),
          IconButton(
            key: const ValueKey('library-cancel'),
            tooltip: s.t('common.cancel'),
            visualDensity: VisualDensity.compact,
            onPressed: _toggleSelecting,
            icon: Icon(LucideIcons.x, size: 14, color: PB.textTertiary),
          ),
        ],
      ),
    );
  }

  /// 勾选/取消一个**逻辑文件**（连带它的所有历史副本）。
  void _toggleEntry(LibraryEntry entry) {
    setState(() {
      if (entry.allIds.every(_selected.contains)) {
        _selected.removeAll(entry.allIds);
      } else {
        _selected.addAll(entry.allIds);
      }
    });
  }


  Widget _groupTitle(String text, int n) => Padding(
    padding: const EdgeInsets.only(bottom: 8),
    child: Text(
      '$text（$n）',
      style: TextStyle(
        fontSize: PB.fsXxs,
        fontWeight: FontWeight.w600,
        color: PB.textTertiary,
      ),
    ),
  );

  Widget _item(BuildContext context, LibraryEntry entry) {
    final a = entry.latest;
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final url = state.fileUrl(a.id);
    final picked = entry.allIds.any(_selected.contains);

    // 选择模式下点整行 = 勾选，不再打开文件 ——
    // 否则用户想勾选却每次都跳去预览，很容易误操作。
    void onTap() {
      if (_selecting) {
        // 勾的是这个逻辑文件：它的所有历史副本一起算
        _toggleEntry(entry);
        return;
      }
      if (url == null) return;
      if (a.isImage) {
        showImageViewer(context, url, a.name);
      } else {
        openAttachmentByBestRoute(context, a, url);
      }
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: InkWell(
        borderRadius: BorderRadius.circular(PB.rLg),
        onTap: onTap,
        onLongPress: _selecting
            ? null
            : () => setState(() {
                _selecting = true;
                _selected.addAll(entry.allIds);
              }),
        child: Container(
          padding: const EdgeInsets.fromLTRB(10, 8, 6, 8),
          decoration: BoxDecoration(
            color: picked ? PB.colors(context).accentSoft : PB.bgActive,
            borderRadius: BorderRadius.circular(PB.rLg),
            border: Border.all(
              color: picked
                  ? PB.colors(context).accent.withValues(alpha: 0.45)
                  : PB.borderTertiary,
            ),
          ),
          child: Row(
            children: [
              if (_selecting) ...[
                Icon(
                  picked ? LucideIcons.squareCheck : LucideIcons.square,
                  size: 15,
                  color: picked
                      ? PB.colors(context).accentBright
                      : PB.textQuaternary,
                ),
                const SizedBox(width: 8),
              ] else ...[
                Icon(
                  a.isImage ? LucideIcons.image : LucideIcons.fileText,
                  size: 16,
                  color: PB.textTertiary,
                ),
                const SizedBox(width: 9),
              ],
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      a.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: PB.fsXs,
                        color: PB.textPrimary,
                      ),
                    ),
                    if (a.sizeText.isNotEmpty || entry.hasVersions)
                      Text(
                        [
                          if (a.sizeText.isNotEmpty) a.sizeText,
                          // 收敛掉了几份重复副本：让用户知道"删的是这一组"
                          if (entry.hasVersions)
                            s.tf('room.libraryVersions', {'n': '${entry.versionCount}'}),
                        ].join(' · '),
                        style: TextStyle(
                          fontSize: PB.fsXxs,
                          color: PB.textQuaternary,
                        ),
                      ),
                  ],
                ),
              ),
              if (!_selecting && url != null)
                IconButton(
                  tooltip: s.t('room.download'),
                  visualDensity: VisualDensity.compact,
                  onPressed: () =>
                      downloadAttachment(context, file: a, url: url),
                  icon: Icon(
                    LucideIcons.download,
                    size: 15,
                    color: PB.textTertiary,
                  ),
                ),
              if (!_selecting)
                IconButton(
                  key: ValueKey('library-delete-${a.id}'),
                  tooltip: s.t('common.delete'),
                  visualDensity: VisualDensity.compact,
                  onPressed: () => _deleteOne(context, entry),
                  icon: Icon(
                    LucideIcons.trash2,
                    size: 15,
                    color: PB.textQuaternary,
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
