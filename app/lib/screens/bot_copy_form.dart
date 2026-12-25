/// 从其他空间复制 Bot 的第二页：照源填好，看过、改好再新建。失败时留着内容，写出原因。
library;

import 'dart:convert';

import 'package:flutter/material.dart';

import '../avatar_appearance.dart';
import '../bot_copy.dart';
import '../bot_thinking_levels.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../scope.dart';
import '../space_actions.dart';
import '../space_labels.dart';
import '../spaces_models.dart';
import '../theme.dart';
import '../widgets/blob_avatar.dart';
import '../widgets/bot_appearance_controls.dart';
import '../widgets/main_bot_mark.dart';
import '../widgets/model_picker_field.dart';
import '../widgets/thinking_slider.dart';
import '../window_chrome.dart';

/// 复制好了返回新 Bot。
class BotCopyForm extends StatefulWidget {
  const BotCopyForm({super.key, required this.source, required this.from});
  final Bot source;
  final SpaceInfo from;

  @override
  State<BotCopyForm> createState() => _BotCopyFormState();
}

class _BotCopyFormState extends State<BotCopyForm> with SpaceActions {
  Bot get _source => widget.source;
  late final _look = shownAppearance(_source);
  late final _name = TextEditingController(text: _source.name);
  late final _tagline = TextEditingController(text: _source.tagline);
  // 助手的标记只属于助手，复制过来用普通 Bot 的
  late final _symbol = TextEditingController(text: usesOrbisMark(_source.emoji) ? '🤖' : _source.emoji);
  late final _persona = TextEditingController(text: _source.persona);
  late final _model = TextEditingController(text: _source.model);
  late final _skills = {..._source.skills};
  late String _color = _look.color, _thinking = _source.thinking ?? 'medium';
  late int _shape = _look.shape;
  final _operation = OperationKey();
  bool _made = false;

  @override
  void dispose() {
    for (final field in [_name, _tagline, _symbol, _persona, _model]) {
      field.dispose();
    }
    super.dispose();
  }

  /// 换了模型可能没有原来那一档，就用它的第一档。换回来还是原来的。
  String _levelIn(List<String> levels) => levels.isEmpty || levels.contains(_thinking) ? _thinking : levels.first;

  Map<String, dynamic> _content(List<ModelGroup> groups) => {
    'name': _name.text.trim(), 'tagline': _tagline.text.trim(), 'emoji': _symbol.text.trim(),
    'avatarShape': _shape, 'avatarColor': _color, 'persona': _persona.text,
    'model': _model.text.trim(), 'thinking': _levelIn(thinkingLevelsFor(groups, _model.text)),
    'skills': [
      for (final skill in _source.skills)
        if (_skills.contains(skill)) {'title': skill.title, 'howto': skill.howto},
    ],
  };

  Future<void> _submit() => run(() async {
    final state = AppScope.read(context), content = _content(state.modelGroups);
    final bot = await copyBotHere(state, _operation.of(jsonEncode(content)), content);
    if (bot == null || !mounted) return;
    _made = true;
    Navigator.pop(context, bot);
  });

  /// 主机会按这个长度截断，超了先拦下，存进去的才和看到的一样。
  String? _tooLong(String text, int max) => text.length > max ? L10n.s(context).tf('spaces.copy.long', {'n': max}) : null;

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context), s = L10n.s(context), name = _name.text.trim();
    final taken = !busy && !_made && state.bots.any((bot) => bot.name == name);
    final problems = (
      name: taken ? s.t('spaces.copy.taken') : _tooLong(name, 40),
      tagline: _tooLong(_tagline.text.trim(), 60),
      symbol: _tooLong(_symbol.text.trim(), 32),
      persona: _tooLong(_persona.text, 4000),
    );
    final ready = name.isNotEmpty && problems == (name: null, tagline: null, symbol: null, persona: null);
    final levels = thinkingLevelsFor(state.modelGroups, _model.text);
    final quiet = TextStyle(fontSize: PB.fsXs, color: PB.textTertiary, height: 1.5);

    Widget field(TextEditingController controller, String label, String? problem, {int lines = 1}) => TextField(
      controller: controller, enabled: !busy, maxLines: lines, onChanged: (_) => setState(() {}),
      decoration: InputDecoration(labelText: s.t(label), errorText: problem, alignLabelWithHint: lines > 1),
    );

    return BotCopyPage(
      title: s.tf('spaces.copy.title', {'name': _source.name}),
      children: [
        Row(children: [
          BlobAvatar(
            seed: _source.id, color: parseAvatarColor(_color)!, shape: _shape, useBotAppearance: false,
            size: 52, animate: false, followPointer: false,
          ),
          const SizedBox(width: 14),
          Expanded(child: Text(s.tf('spaces.copy.note', {'space': spaceTitle(widget.from, s)}), style: quiet)),
        ]),
        if (_source.isMain) ...[
          const SizedBox(height: 10),
          Text(s.t('spaces.copy.assistant'), style: quiet.copyWith(color: PB.warn)),
        ],
        const SizedBox(height: 18),
        IgnorePointer(
          ignoring: busy,
          child: BotAppearanceControls(
            seed: _source.id, color: _color, shape: _shape, savesItself: false, onRetry: () {},
            onColorChanged: (color) => setState(() => _color = color ?? _look.color),
            onShapeChanged: (shape) => setState(() => _shape = shape ?? _look.shape),
          ),
        ),
        const SizedBox(height: 14),
        field(_name, 'bots.nameLabel', problems.name),
        const SizedBox(height: 12),
        field(_tagline, 'spaces.copy.tagline', problems.tagline),
        const SizedBox(height: 12),
        field(_symbol, 'bots.emojiLabel', problems.symbol),
        const SizedBox(height: 12),
        ModelPickerField(controller: _model, enabled: !busy, onPicked: (_) => setState(() {})),
        const SizedBox(height: 14),
        if (levels.isEmpty)
          Text(s.t('bots.thinkingOff'), style: quiet)
        else
          ThinkingLevelField(levels: levels, value: _levelIn(levels), enabled: !busy, onChanged: (level) => setState(() => _thinking = level)),
        const SizedBox(height: 14),
        field(_persona, 'bots.personaLabel', problems.persona, lines: 8),
        if (_source.skills.isNotEmpty) ...[
          const SizedBox(height: 18),
          Text(s.t('spaces.copy.skills'), style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary)),
          for (final skill in _source.skills)
            CheckboxListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              controlAffinity: ListTileControlAffinity.leading,
              title: Text(skill.title),
              subtitle: Text(skill.howto.replaceAll('\n', ' '), maxLines: 1, overflow: TextOverflow.ellipsis),
              value: _skills.contains(skill),
              onChanged: busy ? null : (on) => setState(() => on == true ? _skills.add(skill) : _skills.remove(skill)),
            ),
        ],
        if (failure.isNotEmpty) ...[
          const SizedBox(height: 14),
          Text(failure, style: TextStyle(fontSize: PB.fsSm, color: PB.danger)),
        ],
        const SizedBox(height: 20),
        Row(children: [
          const Spacer(),
          TextButton(onPressed: busy ? null : () => Navigator.pop(context), child: Text(s.t('common.cancel'))),
          const SizedBox(width: 10),
          FilledButton(
            onPressed: ready && !busy && !_made ? _submit : null,
            child: Text(s.t(busy ? 'common.saving' : 'spaces.copy.submit')),
          ),
        ]),
      ],
    );
  }
}

/// 复制的两页共用的外框，和成员页一样宽。
class BotCopyPage extends StatelessWidget {
  const BotCopyPage({super.key, required this.title, required this.children});
  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: PB.bgApp,
    appBar: chromeAppBar(
      context, AppBar(flexibleSpace: const WindowDragArea(), toolbarHeight: 58, title: Text(title)),
    ),
    body: SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 6, 20, 32),
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 640),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
          ),
        ),
      ),
    ),
  );
}
