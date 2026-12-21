import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../ime_guard.dart';
import '../theme.dart';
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
    return SettingsFormPanel(
      icon: LucideIcons.userRound,
      color: PB.colors(context).accentBright,
      title: strings.t('settings.server.user'),
      dirty: _dirty,
      saving: _saving,
      onReset: () => _setDirty(false),
      onSave: _save,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const SizedBox(height: 14),
          TextField(
            controller: _c,
            readOnly: _saving,
            onChanged: (value) => _setDirty(value != _original),
            onSubmitted: submitUnlessComposing(_c, _save),
            style: const TextStyle(fontSize: PB.fsBase, height: 1.4),
            decoration: InputDecoration(
              hintText: strings.t('user.hint'),
              constraints: const BoxConstraints(minHeight: 40),
              visualDensity: VisualDensity.standard,
              isDense: true,
              contentPadding: const EdgeInsets.symmetric(
                horizontal: 12,
                vertical: 10,
              ),
              enabledBorder: OutlineInputBorder(
                borderRadius: BorderRadius.circular(9),
                borderSide: BorderSide(color: PB.borderSecondary),
              ),
            ),
          ),
          const SizedBox(height: 10),
          Text(
            strings.t('settings.server.userHint'),
            style: TextStyle(
              fontSize: PB.fsSm,
              color: PB.textTertiary,
              height: 1.5,
            ),
          ),
        ],
      ),
    );
  }
}
