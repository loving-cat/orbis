import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../theme.dart';
import '../window_chrome.dart';
import 'md_text.dart';
import 'settings_panel.dart';

/// 技能的阅读、编辑和草稿预览共用一个面板，保持列表位置和编辑选区。
class SkillInspector extends StatefulWidget {
  const SkillInspector({
    super.key,
    required this.state,
    required this.skill,
    required this.edit,
  });

  final AppState state;
  final LibrarySkill? skill;
  final bool edit;

  @override
  State<SkillInspector> createState() => _SkillInspectorState();
}

class _SkillInspectorState extends State<SkillInspector> {
  late final Object? _api;
  late final _title = TextEditingController(text: widget.skill?.title);
  late final _summary = TextEditingController(text: widget.skill?.summary);
  late final _howto = TextEditingController(text: widget.skill?.howto);
  late final _tags = TextEditingController(
    text: (widget.skill?.tags ?? []).join(
      L10n.s(context).t('skills.listSeparator'),
    ),
  );
  (String, String, String, String)? _original;
  late bool _editing = widget.edit;
  bool _preview = false;
  bool _confirmDiscard = false;
  bool _busy = false;
  String? _error;
  bool get _reading => !_editing || _preview;
  (String, String, String, String) get _draft =>
      (_title.text, _summary.text, _howto.text, _tags.text);
  bool get _dirty => _draft != _original;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // 改变语言或窗口尺寸不能覆盖已经输入的草稿。
    if (_original != null) return;
    _api = widget.state.api;
    _original = _draft;
  }

  @override
  void dispose() {
    _title.dispose();
    _summary.dispose();
    _howto.dispose();
    _tags.dispose();
    super.dispose();
  }

  List<String> get _tagValues => _tags.text
      .split(RegExp(r'[、,，]'))
      .map((x) => x.trim())
      .where((x) => x.isNotEmpty)
      .toList();

  void _close() {
    if (_busy) return;
    if (_editing && _dirty) {
      setState(() => _confirmDiscard = true);
      return;
    }
    Navigator.pop(context, false);
  }

  Future<void> _save() async {
    if (!_editing || _busy || _confirmDiscard) return;
    final s = L10n.s(context);
    final skill = widget.skill;
    final title = _title.text.trim();
    if (title.isEmpty) {
      setState(() {
        _preview = false;
        _error = s.t('skills.titleRequired');
      });
      return;
    }
    if (!identical(_api, widget.state.api)) {
      setState(() => _error = s.t('conn.serverSwitched'));
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    final error = skill == null
        ? await widget.state.addSkill(
            title: title,
            summary: _summary.text.trim(),
            howto: _howto.text.trim(),
            tags: _tagValues,
          )
        : await widget.state.updateSkill(
            skill.id,
            title: title,
            summary: _summary.text.trim(),
            howto: _howto.text.trim(),
            tags: _tagValues,
          );
    if (!mounted) return;
    if (error == null) {
      Navigator.pop(context, true);
      return;
    }
    setState(() {
      _busy = false;
      _error = error;
    });
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final narrow = MediaQuery.sizeOf(context).width < 620;
    final chrome = windowChromeHeaderInsets(context, customHeader: true);
    return PopScope<bool>(
      canPop: false,
      onPopInvokedWithResult: (popped, _) {
        if (!popped) _close();
      },
      child: Dialog(
        alignment: Alignment.centerRight,
        insetPadding: EdgeInsets.fromLTRB(
          narrow ? 0 : 12,
          chrome.top + (narrow ? 0 : 12),
          narrow ? 0 : 12,
          narrow ? 0 : 12,
        ),
        backgroundColor: SettingsPanel.surface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(narrow ? 0 : PB.r3xl),
        ),
        child: SizedBox(
          width: 570,
          child: CallbackShortcuts(
            bindings: {
              const SingleActivator(LogicalKeyboardKey.keyS, control: true):
                  _save,
              const SingleActivator(LogicalKeyboardKey.keyS, meta: true): _save,
            },
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 14, 12, 14),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          s.t(
                            !_editing
                                ? 'skills.details'
                                : _preview
                                ? 'skills.preview'
                                : widget.skill == null
                                ? 'skills.createTitle'
                                : 'skills.editTitle',
                          ),
                          style: Theme.of(context).textTheme.titleLarge,
                        ),
                      ),
                      if (_editing && !_confirmDiscard)
                        TextButton(
                          onPressed: _busy
                              ? null
                              : () => setState(() => _preview = !_preview),
                          child: Text(
                            s.t(_preview ? 'skills.resume' : 'skills.preview'),
                          ),
                        ),
                      IconButton(
                        tooltip: s.t('common.close'),
                        onPressed: _busy ? null : _close,
                        icon: const Icon(LucideIcons.x, size: 19),
                      ),
                    ],
                  ),
                ),
                Divider(height: 1, color: PB.borderTertiary),
                Expanded(
                  child: SingleChildScrollView(
                    key: ValueKey(_reading),
                    padding: const EdgeInsets.all(20),
                    child: _reading ? _read(s) : _form(s),
                  ),
                ),
                Divider(height: 1, color: PB.borderTertiary),
                Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (_confirmDiscard || _error != null)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 10),
                          child: ConstrainedBox(
                            constraints: const BoxConstraints(maxHeight: 54),
                            child: SingleChildScrollView(
                              primary: false,
                              child: Text(
                                _confirmDiscard
                                    ? s.t('skills.unsaved')
                                    : _error!,
                                style: TextStyle(
                                  color: _confirmDiscard ? PB.warn : PB.danger,
                                  fontSize: PB.fsSm,
                                ),
                              ),
                            ),
                          ),
                        ),
                      Wrap(
                        alignment: WrapAlignment.end,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          if (_confirmDiscard) ...[
                            TextButton(
                              onPressed: () => Navigator.pop(context, false),
                              child: Text(
                                s.t('skills.discard'),
                                style: TextStyle(color: PB.danger),
                              ),
                            ),
                            SettingsAction(
                              label: s.t('skills.resume'),
                              icon: LucideIcons.pencil,
                              primary: true,
                              onPressed: () => setState(() {
                                _confirmDiscard = false;
                                _preview = false;
                              }),
                            ),
                          ] else ...[
                            if (_editing)
                              TextButton(
                                onPressed: _busy ? null : _close,
                                child: Text(s.t('common.cancel')),
                              ),
                            SettingsAction(
                              icon: _editing
                                  ? LucideIcons.check
                                  : LucideIcons.pencil,
                              label: s.t(
                                !_editing
                                    ? 'common.edit'
                                    : _busy
                                    ? 'common.saving'
                                    : 'common.save',
                              ),
                              onPressed: _busy
                                  ? null
                                  : _editing
                                  ? _save
                                  : () => setState(() => _editing = true),
                              primary: true,
                            ),
                          ],
                        ],
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _read(AppStrings s) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      SelectableText(
        _title.text,
        style: Theme.of(context).textTheme.headlineSmall,
      ),
      if (_summary.text.isNotEmpty) ...[
        const SizedBox(height: 8),
        SelectableText(
          _summary.text,
          style: TextStyle(color: PB.textTertiary, fontSize: PB.fsBase),
        ),
      ],
      if (_tagValues.isNotEmpty) ...[
        const SizedBox(height: 12),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            for (final tag in _tagValues)
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                decoration: BoxDecoration(
                  color: PB.bgActive,
                  borderRadius: BorderRadius.circular(6),
                ),
                child: Text(
                  tag,
                  style: TextStyle(color: PB.textSecondary, fontSize: PB.fsSm),
                ),
              ),
          ],
        ),
      ],
      Divider(height: 34, color: PB.borderTertiary),
      // ★ 做法用 markdown 渲染，不是原样贴纯文本。
      //   SKILL.md 里的标题、列表、代码块和表格要和实际阅读效果一致。
      if (_howto.text.isEmpty)
        Text(
          s.t('skills.noHowto'),
          style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
        )
      else
        MdText(
          _howto.text,
          selectable: true,
          style: TextStyle(
            fontSize: PB.fsLg,
            height: 1.7,
            color: PB.textPrimary,
          ),
        ),
    ],
  );

  Widget _form(AppStrings s) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    spacing: 16,
    children: [
      Text(
        s.t('skills.formIntro'),
        style: TextStyle(
          fontSize: PB.fsSm,
          height: 1.5,
          color: PB.textTertiary,
        ),
      ),
      for (final (controller, key) in [
        (_title, 'skills.fieldTitle'),
        (_summary, 'skills.fieldSummary'),
        (_tags, 'skills.fieldTags'),
        (_howto, 'skills.fieldHowto'),
      ])
        TextField(
          controller: controller,
          autofocus: controller == _title,
          readOnly: _busy,
          minLines: controller == _howto ? 9 : 1,
          maxLines: controller == _howto ? null : 1,
          decoration: InputDecoration(
            labelText: s.t(key),
            hintText: s.t('${key}Hint'),
            alignLabelWithHint: true,
          ),
        ),
    ],
  );
}
