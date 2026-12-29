import 'dart:async';

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../memory_requests.dart';
import '../models.dart';
import '../scope.dart';
import '../text_utils.dart';
import '../theme.dart';
import 'md_text.dart';
import 'toast.dart';

enum _Part { notes, auto }

/// 会话右侧「记忆」页：你写的一段、自动整理的一段，各改各的。
/// 服务端还不分段时只显示一整份。
class MemoryTab extends StatefulWidget {
  const MemoryTab({super.key, required this.room});

  final Room room;

  @override
  State<MemoryTab> createState() => _MemoryTabState();
}

class _MemoryTabState extends State<MemoryTab> {
  MemorySummary? _data;
  bool _loading = true;
  bool _generating = false;

  /// 正在改哪一段；改着的时候不让后台刷新覆盖
  _Part? _editing;
  bool _saving = false;
  final TextEditingController _editor = TextEditingController();

  /// 编辑框焦点：外框的高亮由它驱动（唯一一层边框，内层 TextField 无边框）
  final FocusNode _editorFocus = FocusNode();

  /// 与服务端 MAX_MEMORY_SUMMARY_CHARS（server/src/memory-policy.js）保持一致
  static const int _maxLength = 4000;

  int _revision = 0;
  Object? _owner;
  Object? _connection;

  bool _current(int revision) {
    if (!mounted || revision != _revision) return false;
    final state = AppScope.read(context);
    return identical(_owner, state) && identical(_connection, state.api);
  }

  @override
  void initState() {
    super.initState();
    _editorFocus.addListener(_onEditorFocus);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.of(context);
    if (identical(_owner, state) && identical(_connection, state.api)) return;
    _owner = state;
    _connection = state.api;
    _reset();
  }

  @override
  void didUpdateWidget(MemoryTab oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.room.id != widget.room.id) _reset();
  }

  @override
  void dispose() {
    _editorFocus.dispose();
    _editor.dispose();
    super.dispose();
  }

  /// 群里共用一份，用负责人的身份去取。
  String? get _botId => widget.room.leadBotId ?? widget.room.botIds.firstOrNull;

  MemorySummary? get _memory {
    final roomId = widget.room.id;
    final key = _botId == null ? roomId : '$roomId:$_botId';
    return AppScope.read(context).memorySummaries[key] ?? _data;
  }

  void _reset() {
    final revision = ++_revision;
    _data = null;
    _loading = true;
    _editing = null;
    _saving = _generating = false;
    _editor.clear();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_current(revision)) _bootstrap();
    });
  }

  Future<void> _bootstrap() async {
    final revision = ++_revision;
    final m = await AppScope.read(context).loadMemory(widget.room.id, botId: _botId);
    if (!_current(revision)) return;
    setState(() {
      _data = m;
      _loading = false;
    });
    if (m != null && m.stale && !m.locked) await _refresh(automatic: true);
  }

  Future<void> _refresh({bool automatic = false}) async {
    if (_generating || _editing != null) return;
    final revision = ++_revision;
    if (!automatic || _memory?.isEmpty == true) setState(() => _generating = true);
    final m = await AppScope.read(context).refreshMemory(widget.room.id, botId: _botId, incremental: automatic);
    if (!_current(revision)) return;
    setState(() {
      if (m != null) _data = m;
      _generating = false;
    });
  }

  void _onEditorFocus() {
    if (mounted) setState(() {});
  }

  void _startEdit(_Part part) {
    final m = _memory;
    _editor.text = (part == _Part.notes ? m?.notes : m?.savedSummary ?? m?.summary) ?? '';
    _editor.selection = TextSelection.collapsed(offset: _editor.text.length);
    setState(() {
      _revision++;
      _generating = false;
      _editing = part;
    });
    // 进编辑态直接把光标放进去：多一次点击是纯浪费
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _editing != null) _editorFocus.requestFocus();
    });
  }

  void _cancelEdit() {
    if (_saving) return;
    _editorFocus.unfocus();
    setState(() => _editing = null);
  }

  Future<void> _save() async {
    if (_saving) return;
    final s = L10n.s(context);
    final revision = ++_revision;
    setState(() => _saving = true);
    try {
      final m = await AppScope.read(context).saveMemory(
        widget.room.id,
        _editor.text.trim(),
        botId: _botId,
        notes: _editing == _Part.notes,
      );
      if (!mounted || !_current(revision)) return;
      setState(() {
        _saving = false;
        if (m == null) return;
        _data = m;
        _editing = null;
      });
      if (m == null) return;
      toast(context, s.t('room.memorySaved'), kind: ToastKind.success);
      // 保存时正在整理的那次作废了，补上
      if (m.stale && !m.locked) await _refresh(automatic: true);
    } catch (err) {
      if (!mounted || !_current(revision)) return;
      setState(() => _saving = false);
      // 失败保留编辑器内容：用户写的东西不能因为一次网络抖动就没了
      toast(context, s.tf('room.memorySaveFailed', {'err': '$err'}), kind: ToastKind.error);
    }
  }

  String _ago(AppStrings s, int? ms) {
    if (ms == null || ms <= 0) return '';
    final diff = DateTime.now().difference(DateTime.fromMillisecondsSinceEpoch(ms));
    if (diff.inMinutes < 1) return s.t('room.justNow');
    if (diff.inHours < 1) return s.tf('room.minutesAgo', {'n': diff.inMinutes});
    if (diff.inDays < 1) return s.tf('room.hoursAgo', {'n': diff.inHours});
    return s.tf('room.daysAgo', {'n': diff.inDays});
  }

  Future<void> _showFull(String title, String text) => showDialog<void>(
    context: context,
    builder: (ctx) => Dialog(
      backgroundColor: PB.bgPane,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(PB.r3xl),
        side: BorderSide(color: PB.borderSecondary),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 640, maxHeight: 560),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 14, 10, 10),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      title,
                      style: TextStyle(fontSize: PB.fsSm, fontWeight: FontWeight.w600, color: PB.textPrimary),
                    ),
                  ),
                  IconButton(
                    tooltip: L10n.s(ctx).t('common.close'),
                    onPressed: () => Navigator.of(ctx).pop(),
                    icon: const Icon(LucideIcons.x, size: 18),
                  ),
                ],
              ),
            ),
            Container(height: 1, color: PB.borderTertiary),
            Flexible(
              child: SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(18, 14, 18, 18),
                child: MdText(text, style: TextStyle(fontSize: PB.fsSm, height: 1.7, color: PB.textPrimary)),
              ),
            ),
          ],
        ),
      ),
    ),
  );

  /// 编辑态：多行输入 + 字数 + 取消/保存。
  Widget _buildEditor(AppStrings s) {
    final length = _editor.text.trim().length;
    final tooLong = length > _maxLength;
    final focused = _editorFocus.hasFocus;
    final m = _memory;
    return Container(
      key: const ValueKey('memory-editor'),
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
      decoration: BoxDecoration(
        color: PB.bgActive,
        borderRadius: BorderRadius.circular(PB.rXl),
        border: Border.all(
          color: tooLong ? PB.danger : focused ? PB.colors(context).accentBright : PB.borderSecondary,
          width: tooLong || focused ? 1.4 : 1,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (_editing == _Part.auto && m?.savedSummary != null)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(m!.summary, style: TextStyle(fontSize: PB.fsXs, color: PB.textSecondary)),
            ),
          SizedBox(
            height: 220,
            child: TextField(
              key: const ValueKey('memory-editor-field'),
              controller: _editor,
              focusNode: _editorFocus,
              maxLines: null,
              expands: true,
              textAlignVertical: TextAlignVertical.top,
              keyboardType: TextInputType.multiline,
              enabled: !_saving,
              style: TextStyle(fontSize: PB.fsSm, height: 1.6, color: PB.textPrimary),
              decoration: InputDecoration(
                hintText: s.t('room.memoryEditorHint'),
                hintStyle: TextStyle(fontSize: PB.fsSm, color: PB.textQuaternary),
                // 全局主题会补 filled + 四态边框：这里逐个显式清掉
                filled: false,
                border: InputBorder.none,
                enabledBorder: InputBorder.none,
                focusedBorder: InputBorder.none,
                disabledBorder: InputBorder.none,
                isDense: true,
                contentPadding: EdgeInsets.zero,
              ),
              onChanged: (_) => setState(() {}),
            ),
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              Text(
                '$length / $_maxLength',
                key: const ValueKey('memory-editor-count'),
                style: TextStyle(fontSize: PB.fsXxs, color: tooLong ? PB.danger : PB.textQuaternary),
              ),
              const Spacer(),
              TextButton(
                key: const ValueKey('memory-cancel'),
                onPressed: _saving ? null : _cancelEdit,
                child: Text(s.t('common.cancel'), style: const TextStyle(fontSize: PB.fsXs)),
              ),
              const SizedBox(width: 4),
              FilledButton(
                key: const ValueKey('memory-save'),
                onPressed: _saving || tooLong ? null : _save,
                style: FilledButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
                  minimumSize: Size.zero,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                child: _saving
                    ? const SizedBox(width: 12, height: 12, child: CircularProgressIndicator(strokeWidth: 1.6))
                    : Text(s.t('common.save'), style: const TextStyle(fontSize: PB.fsXs)),
              ),
            ],
          ),
          if (length == 0)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                s.t(_editing == _Part.notes ? 'room.memoryClearHint' : 'room.memoryClearAutoHint'),
                style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
              ),
            ),
        ],
      ),
    );
  }

  /// 一段：标题和按钮，下面是内容；还空着就说清楚这里放什么。
  List<Widget> _section(
    AppStrings s,
    _Part part, {
    required String title,
    required String text,
    required String full,
    required String empty,
    List<Widget> actions = const [],
    Widget? footer,
  }) {
    final blank = text.trim().isEmpty;
    // 卡片上只看个大概：去掉 markdown 记号，换行留着
    final lines = [for (final line in text.split('\n')) if (line.trim().isNotEmpty) stripMarkdown(line)];
    return [
      SizedBox(
        height: 40,
        child: Row(
          children: [
            Expanded(
              child: Text(
                title,
                style: TextStyle(fontSize: PB.fsSm, fontWeight: FontWeight.w600, color: PB.textPrimary),
              ),
            ),
            if (_editing == null)
              IconButton(
                key: ValueKey(part == _Part.notes ? 'memory-notes-edit' : 'memory-edit'),
                tooltip: s.t('room.memoryEdit'),
                onPressed: () => _startEdit(part),
                icon: const Icon(LucideIcons.pencilLine, size: 16),
              ),
            ...actions,
          ],
        ),
      ),
      if (_editing == part)
        _buildEditor(s)
      else
        GestureDetector(
          key: ValueKey('memory-card-${part.name}'),
          onTap: blank ? (_editing == null && part == _Part.notes ? () => _startEdit(part) : null) : () => _showFull(title, full),
          child: Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: PB.bgActive,
              borderRadius: BorderRadius.circular(PB.rXl),
              border: Border.all(color: PB.borderTertiary),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  blank ? empty : lines.join('\n'),
                  maxLines: 10,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: PB.fsXs, height: 1.7, color: blank ? PB.textQuaternary : PB.textPrimary),
                ),
                if (footer != null) Padding(padding: const EdgeInsets.only(top: 12), child: footer),
              ],
            ),
          ),
        ),
    ];
  }

  Widget _autoFooter(AppStrings s, MemorySummary? m) {
    final accent = PB.colors(context).accentBright;
    if (m == null || m.isEmpty) {
      return OutlinedButton(
        key: const ValueKey('memory-generate'),
        onPressed: _generating ? null : _refresh,
        style: OutlinedButton.styleFrom(
          foregroundColor: PB.textSecondary,
          backgroundColor: PB.bgElevated,
          visualDensity: VisualDensity.compact,
        ),
        child: Text(
          s.t(_generating ? 'room.generating' : 'room.generateMemory'),
          style: const TextStyle(fontSize: PB.fsXs),
        ),
      );
    }
    return Row(
      children: [
        Expanded(
          child: Text(
            m.stale ? s.t('room.memoryStale') : s.tf('room.updatedAt', {'when': _ago(s, m.at)}),
            style: TextStyle(fontSize: PB.fsXxs, color: m.stale ? accent : PB.textQuaternary),
          ),
        ),
        Text(s.t('room.viewFull'), style: TextStyle(fontSize: PB.fsXxs, color: accent)),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    AppScope.of(context);
    final m = _memory;
    final notes = m?.notes;
    final summary = m?.summary ?? '';
    final previous = m?.savedSummary;
    return Padding(
      padding: const EdgeInsets.fromLTRB(18, 8, 18, 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_loading && m == null)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 16),
              child: Text(s.t('room.readingMemory'), style: TextStyle(fontSize: PB.fsXs, color: PB.textQuaternary)),
            )
          else ...[
            if (notes != null) ...[
              ..._section(
                s, _Part.notes,
                title: s.t('room.memoryNotes'), text: notes, full: notes, empty: s.t('room.memoryNotesEmpty'),
              ),
              const SizedBox(height: 14),
            ],
            ..._section(
              s, _Part.auto,
              title: s.t(notes == null ? 'room.tab.memory' : 'room.memoryAuto'),
              text: summary,
              full: previous == null ? summary : '$summary\n\n**${s.t('room.previousMemory')}**\n\n$previous',
              empty: s.t('room.memoryEmptyHint'),
              footer: _autoFooter(s, m),
              actions: [
                if (_generating)
                  const SizedBox(width: 15, height: 15, child: CircularProgressIndicator(strokeWidth: 1.6))
                else if (_editing == null)
                  IconButton(
                    tooltip: s.t('room.regenerate'),
                    onPressed: _refresh,
                    icon: const Icon(LucideIcons.refreshCw, size: 16),
                  ),
              ],
            ),
            if (_editing == null && (m?.error ?? '').isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(m!.error!, style: TextStyle(fontSize: PB.fsXxs, color: PB.danger)),
              ),
          ],
        ],
      ),
    );
  }
}
