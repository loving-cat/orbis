import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../scope.dart';
import '../ime_guard.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'toast.dart';

/// 设置里的「我是谁」。
///
/// 为什么要有：bot 需要知道**在跟谁说话**。不设这个的话，它只能从人设里猜，
/// 或者干脆不称呼你 —— 而在群里它还得知道"哪条消息是那个真人发的"。
/// 设了之后服务端会把它拼进每个 bot 的系统提示（下一轮生效），
/// 你不用再往每个人的人设里写"用户叫 XX"。
class UserNameSection extends StatefulWidget {
  const UserNameSection({super.key});

  @override
  State<UserNameSection> createState() => _UserNameSectionState();
}

class _UserNameSectionState extends State<UserNameSection> {
  final _c = TextEditingController();
  bool _dirty = false;

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    await AppScope.read(context).saveUserName(_c.text.trim());
    if (!mounted) return;
    setState(() => _dirty = false);
    toast(context, L10n.s(context).t('user.saved'));
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final state = AppScope.of(context);
    if (!_dirty && _c.text != state.userName) _c.text = state.userName;

    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 34),
            child: SettingsHeading(
              icon: LucideIcons.userRound,
              color: PB.colors(context).accentBright,
              title: strings.t('settings.server.user'),
              actions: [
                if (_dirty)
                  SettingsAction(
                    onPressed: _save,
                    primary: true,
                    icon: LucideIcons.check,
                    label: strings.t('common.save'),
                  ),
              ],
            ),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: _c,
            onChanged: (_) {
              if (!_dirty) setState(() => _dirty = true);
            },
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
