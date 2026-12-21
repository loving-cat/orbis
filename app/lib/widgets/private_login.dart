import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../api.dart';
import '../app_state.dart';
import '../l10n/l10n.dart';
import '../models.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'settings_style.dart';

bool _eligible(Bot bot) =>
    bot.enabled && (bot.isMain || bot.role == 'member') && bot.id.isNotEmpty;

String? _unavailable(AppState state) {
  final settings = state.desktopSettings;
  if (settings['privateLoginAvailable'] != true) return 'unsupported';
  if (settings['privacyMasking'] != true) return 'disabled';
  if (state.policy['dangerous'] == 'deny') return 'readOnly';
  if (state.api?.canSendPrivateLogin != true ||
      settings['privateLoginTransportAllowed'] != true) return 'transport';
  if (!state.bots.any(_eligible)) return 'noBots';
  return null;
}

/// 单次网站登录入口独立于聊天和演示，账号密码不会进入设置草稿。
class PrivateLoginEntry extends StatelessWidget {
  const PrivateLoginEntry({super.key, required this.enabled});
  final bool enabled;

  Future<void> _open(BuildContext context, AppState state) async {
    final api = state.api;
    if (!enabled || api == null || _unavailable(state) != null) return;
    final result = await showDialog<(String, String)>(
      context: context,
      barrierDismissible: false,
      barrierColor: Colors.black.withValues(alpha: isLightMode ? .34 : .54),
      builder: (ctx) => Theme(
        data: SettingsStyle.theme(ctx),
        child: _LoginDialog(state: state, api: api),
      ),
    );
    if (result == null ||
        !context.mounted ||
        !identical(api, state.api) ||
        !_hasRoom(state, result.$1, result.$2))
      return;
    final route = ModalRoute.of(context);
    if (route?.isCurrent != true) return;
    if (!route!.isFirst) Navigator.of(context).pop();
    state.requestRoom(result.$1);
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final strings = L10n.s(context);
    final issue = _unavailable(state);
    final action = SettingsAction(
      key: const ValueKey('privateLogin.open'),
      icon: LucideIcons.keyRound,
      label: strings.t('privateLogin.open'),
      onPressed: enabled && issue == null ? () => _open(context, state) : null,
    );
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 15),
      child: LayoutBuilder(
        builder: (ctx, box) {
          final wide = box.maxWidth >= MediaQuery.textScalerOf(ctx).scale(510);
          final text = ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 650),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  strings.t('privateLogin.title'),
                  style: SettingsStyle.text(14, weight: FontWeight.w500),
                ),
                const SizedBox(height: 4),
                Text(
                  strings.t('privateLogin.${issue ?? 'hint'}'),
                  style: SettingsStyle.text(
                    12.5,
                    color: SettingsStyle.secondary,
                    height: 1.6,
                  ),
                ),
              ],
            ),
          );
          if (wide)
            return Row(
              children: [
                Expanded(
                  child: Align(alignment: Alignment.centerLeft, child: text),
                ),
                const SizedBox(width: 24),
                action,
              ],
            );
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [text, const SizedBox(height: 10), action],
          );
        },
      ),
    );
  }
}

bool _hasRoom(AppState state, String roomId, String botId) => state.rooms.any(
  (r) =>
      r.id == roomId &&
      r.kind == 'dm' &&
      r.botIds.length == 1 &&
      r.botIds.single == botId,
);

class _LoginDialog extends StatefulWidget {
  const _LoginDialog({required this.state, required this.api});
  final AppState state;
  final Api api;
  @override
  State<_LoginDialog> createState() => _LoginDialogState();
}

class _LoginDialogState extends State<_LoginDialog> {
  final _url = TextEditingController();
  final _account = TextEditingController();
  final _secret = TextEditingController();
  String? _botId;
  String? _error;
  String? _room;
  bool _sending = false;
  late final _token = widget.api.token;

  AppState get _state => widget.state;
  Bot? get _bot =>
      _state.bots.where((b) => _eligible(b) && b.id == _botId).firstOrNull;
  bool get _current =>
      mounted &&
      identical(_state.api, widget.api) &&
      widget.api.token == _token &&
      _unavailable(_state) == null;

  @override
  void dispose() {
    _url.dispose();
    _account.dispose();
    _secret.dispose();
    super.dispose();
  }

  String? _validate() {
    if (_bot == null) return 'botRequired';
    if (!validPrivateLoginUrl(_url.text.trim())) return 'invalidUrl';
    if (!validPrivateLoginValue(_account.text, limit: 320))
      return 'invalidAccount';
    if (!validPrivateLoginValue(_secret.text, limit: 1024))
      return 'invalidPassword';
    return null;
  }

  Future<void> _submit() async {
    if (_sending || !_current || _room != null) return;
    final problem = _validate();
    if (problem != null) {
      setState(() => _error = problem);
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() {
      _error = null;
      _sending = true;
    });
    final data = {
      'botId': _botId!,
      'url': _url.text.trim(),
      'account': _account.text.trim(),
      'password': _secret.text,
    };
    _secret.clear();
    String? room;
    var failure = 'failed';
    try {
      room = await widget.api.requestPrivateLogin(
        data,
        current: () => _current && _bot != null,
      );
    } on PrivateLoginFailure catch (error) {
      failure = error.name;
    } catch (_) {
      // 网络错误可能包含原始请求，不直接显示、转发或记录。
    } finally {
      data.clear();
    }
    if (!_current) return;
    setState(() {
      _sending = false;
      if (room == null || _bot == null) {
        _error = failure;
      } else {
        _url.clear();
        _account.clear();
        _room = room;
      }
    });
  }

  Widget _field(
    String key,
    String label,
    TextEditingController controller, {
    bool secret = false,
    String? hint,
  }) {
    return TextField(
      key: ValueKey('privateLogin.$key'),
      controller: controller,
      enabled: !_sending,
      obscureText: secret,
      autocorrect: false,
      enableSuggestions: false,
      enableIMEPersonalizedLearning: false,
      autofillHints: null,
      smartQuotesType: SmartQuotesType.disabled,
      smartDashesType: SmartDashesType.disabled,
      keyboardType: secret
          ? TextInputType.visiblePassword
          : key == 'url'
          ? TextInputType.url
          : TextInputType.text,
      textInputAction: secret ? TextInputAction.done : TextInputAction.next,
      onSubmitted: secret ? (_) => _submit() : null,
      style: SettingsStyle.text(14),
      decoration: InputDecoration(labelText: label, hintText: hint),
    );
  }

  Widget _fields(AppStrings s) {
    final account = _field('account', s.t('privacy.email'), _account);
    final secret = _field(
      'password',
      s.t('privacy.password'),
      _secret,
      secret: true,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          s.tf('privateLogin.note', {
            'server': Uri.parse(widget.api.baseUrl).origin,
          }),
          style: SettingsStyle.text(13, color: SettingsStyle.secondary),
        ),
        const SizedBox(height: 21),
        DropdownButtonFormField<String>(
          key: const ValueKey('privateLogin.bot'),
          isExpanded: true,
          initialValue: _bot?.id,
          decoration: InputDecoration(labelText: s.t('privateLogin.bot')),
          hint: Text(
            s.t('privateLogin.select'),
            style: SettingsStyle.text(13, color: SettingsStyle.secondary),
          ),
          icon: const Icon(LucideIcons.chevronDown, size: 16),
          items: [
            for (final bot in _state.bots.where(_eligible))
              DropdownMenuItem(
                value: bot.id,
                child: Text(
                  bot.name,
                  style: SettingsStyle.text(14),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
          ],
          onChanged: _sending
              ? null
              : (id) => setState(() {
                  if (_botId != null && id != _botId) _secret.clear();
                  _botId = id;
                }),
        ),
        const SizedBox(height: 18),
        _field(
          'url',
          s.t('privateLogin.url'),
          _url,
          hint: 'https://example.com/login',
        ),
        const SizedBox(height: 18),
        LayoutBuilder(
          builder: (ctx, box) {
            final wide =
                box.maxWidth >= MediaQuery.textScalerOf(ctx).scale(420);
            if (wide)
              return Row(
                children: [
                  Expanded(child: account),
                  const SizedBox(width: 14),
                  Expanded(child: secret),
                ],
              );
            return Column(
              children: [account, const SizedBox(height: 18), secret],
            );
          },
        ),
        if (_error != null) ...[
          const SizedBox(height: 12),
          Semantics(
            liveRegion: true,
            child: Text(
              s.t('privateLogin.$_error'),
              key: const ValueKey('privateLogin.error'),
              style: SettingsStyle.text(13, color: PB.danger),
            ),
          ),
        ],
        const SizedBox(height: 16),
        Text(
          s.t('privateLogin.handoff'),
          style: SettingsStyle.text(
            12.5,
            color: SettingsStyle.secondary,
            height: 1.55,
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return ListenableBuilder(
      listenable: _state,
      builder: (ctx, _) {
        if (!_current || (_botId != null && _bot == null)) {
          final route = ModalRoute.of(ctx);
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted && route?.isActive == true) {
              Navigator.of(ctx).removeRoute(route!);
            }
          });
          return const SizedBox.shrink();
        }
        final room = _room;
        final sent = room != null;
        final color = PB.colors(ctx).accentBright;
        return PopScope(
          canPop: !_sending,
          child: Dialog(
            elevation: 0,
            shadowColor: Colors.transparent,
            surfaceTintColor: Colors.transparent,
            backgroundColor: SettingsStyle.background,
            insetPadding: const EdgeInsets.symmetric(
              horizontal: 14,
              vertical: 18,
            ),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(14),
              side: BorderSide(color: PB.borderTertiary),
            ),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 560),
              child: SingleChildScrollView(
                padding: const EdgeInsets.all(22),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        Icon(
                          sent
                              ? LucideIcons.messageSquare
                              : LucideIcons.shieldCheck,
                          color: color,
                          size: 20,
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Text(
                            s.t(
                              sent ? 'privateLogin.sent' : 'privateLogin.title',
                            ),
                            style: SettingsStyle.text(
                              18,
                              weight: FontWeight.w600,
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    if (sent)
                      Text(
                        s.tf('privateLogin.next', {'bot': _bot!.name}),
                        style: SettingsStyle.text(14),
                      )
                    else
                      _fields(s),
                    const SizedBox(height: 20),
                    Wrap(
                      alignment: WrapAlignment.end,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      spacing: 10,
                      runSpacing: 8,
                      children: [
                        TextButton(
                          key: const ValueKey('privateLogin.cancel'),
                          onPressed: _sending
                              ? null
                              : () => Navigator.of(ctx).pop(),
                          child: Text(
                            s.t(sent ? 'common.close' : 'common.cancel'),
                          ),
                        ),
                        if (!sent)
                          SettingsAction(
                            primary: true,
                            key: const ValueKey('privateLogin.submit'),
                            label: s.t(
                              _sending
                                  ? 'privateLogin.sending'
                                  : 'privateLogin.submit',
                            ),
                            icon: _sending
                                ? LucideIcons.clock
                                : LucideIcons.send,
                            onPressed: _sending ? null : _submit,
                          )
                        else if (_hasRoom(_state, room, _botId!))
                          SettingsAction(
                            key: const ValueKey('privateLogin.room'),
                            primary: true,
                            label: s.t('privateLogin.room'),
                            icon: LucideIcons.arrowRight,
                            onPressed: () =>
                                Navigator.of(ctx).pop((room, _botId!)),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}
