import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import 'package:flutter/services.dart';

import '../desktop_shortcuts.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../ime_guard.dart';
import 'settings_style.dart';
import 'settings_panel.dart';
import 'settings_form_actions.dart';

/// 设置里的「我是谁」。
///
/// 为什么要有：bot 需要知道**在跟谁说话**。不设这个的话，它只能从人设里猜，
/// 或者干脆不称呼你 —— 而在群里它还得知道"哪条消息是那个真人发的"。
/// 设了之后服务端会把它拼进每个 bot 的系统提示（下一轮生效），
/// 你不用再往每个人的人设里写"用户叫 XX"。
class UserNameSection extends StatefulWidget {
  const UserNameSection({super.key, this.onDirty});
  final ValueChanged<bool>? onDirty;

  @override
  State<UserNameSection> createState() => _UserNameSectionState();
}

class _UserNameSectionState extends State<UserNameSection> {
  final _c = TextEditingController();
  bool _dirty = false;
  bool _saving = false;
  String _original = '';
  Object? _api;

  void _setDirty(bool dirty) {
    if (_dirty == dirty) return;
    setState(() => _dirty = dirty);
    widget.onDirty?.call(dirty);
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (!_dirty || _saving || isImeComposing(_c)) return;
    if (!isCurrentSettingsServer(context, _api)) return;
    setState(() => _saving = true);
    final ok = await AppScope.read(context).saveUserName(_c.text.trim());
    if (!mounted) return;
    setState(() => _saving = false);
    if (ok) _setDirty(false);
    settingsSaveFeedback(context, ok, 'user.saved');
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final state = AppScope.of(context);
    if (!_dirty) {
      _api = state.api;
      _original = state.userName;
      if (_c.text != _original) _c.text = _original;
    }
    return CallbackShortcuts(
      bindings: {
        if (_dirty && !_saving) withModifier(LogicalKeyboardKey.keyS): _save,
      },
      child: SettingsPanel(
        child: SettingsProperty(
          label: strings.t('settings.server.user'),
          description: strings.t('settings.server.userHint'),
          actions: [
            if (_dirty) ...[
              SettingsAction(
                icon: LucideIcons.undo2,
                label: strings.t('settings.resetDraft'),
                onPressed: _saving ? null : () => _setDirty(false),
              ),
              SettingsAction(
                icon: LucideIcons.check,
                primary: true,
                label: strings.t(_saving ? 'common.saving' : 'common.save'),
                onPressed: _saving ? null : _save,
              ),
            ],
          ],
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 340),
            child: TextField(
              controller: _c,
              readOnly: _saving,
              onChanged: (value) => _setDirty(value != _original),
              onSubmitted: submitUnlessComposing(_c, _save),
              style: SettingsStyle.text(13.5),
              decoration: InputDecoration(
                hintText: strings.t('user.hint'),
                isDense: true,
              ),
            ),
          ),
        ),
      ),
    );
  }
}
