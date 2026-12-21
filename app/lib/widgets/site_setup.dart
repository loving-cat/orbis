import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../l10n/l10n.dart';
import '../theme.dart';
import 'settings_panel.dart';

/// 网站接入表单。允许只验证一次，也能在验证通过后直接接入。
Future<bool?> showSiteSetup(BuildContext context, AppState state) {
  final api = state.api;
  return showDialog<bool>(
    context: context,
    barrierDismissible: false,
    builder: (_) =>
        _Setup(state: state, isCurrent: () => identical(api, state.api)),
  );
}

class _Setup extends StatefulWidget {
  const _Setup({required this.state, required this.isCurrent});
  final AppState state;
  final bool Function() isCurrent;

  @override
  State<_Setup> createState() => _SetupState();
}

typedef _Draft = ({
  String baseUrl,
  String account,
  String secret,
  String path,
  String accountKey,
  String secretKey,
});

final _statusCode = RegExp(r'^验证未通过（HTTP ([1-5][0-9]{2})）$');
final _invalidUrl = RegExp(r'[\s\\\x00-\x1f]');
final _invalidPath = RegExp(r'[\s\\?#\x00-\x1f]');

String? _validate(_Draft draft) {
  final uri = Uri.tryParse(draft.baseUrl);
  if (uri == null ||
      !uri.hasAuthority ||
      !(uri.isScheme('http') || uri.isScheme('https')) ||
      uri.host.isEmpty ||
      uri.userInfo.isNotEmpty ||
      uri.hasFragment ||
      uri.hasQuery ||
      uri.port < 1 ||
      uri.port > 65535 ||
      _invalidUrl.hasMatch(draft.baseUrl)) {
    return 'sites.invalidUrl';
  }
  if (draft.account.isEmpty || draft.secret.trim().isEmpty)
    return 'sites.required';
  if (draft.baseUrl.length > 200 ||
      draft.account.length > 200 ||
      draft.secret.length > 200 ||
      draft.path.length > 120 ||
      draft.accountKey.length > 40 ||
      draft.secretKey.length > 40) {
    return 'sites.tooLong';
  }
  if (!draft.path.startsWith('/') ||
      draft.path.startsWith('//') ||
      _invalidPath.hasMatch(draft.path) ||
      draft.accountKey.isEmpty ||
      draft.secretKey.isEmpty ||
      draft.accountKey == draft.secretKey) {
    return 'sites.invalidFields';
  }
  return null;
}

// 接入只使用本次输入的地址和登录字段。响应中的凭据、错误详情等不进入 UI 或保存请求。
Map<String, dynamic>? _validatedAuth(Object? raw, _Draft draft) {
  if (raw is! Map ||
      raw['kind'] != 'json' ||
      raw['loginPath'] != draft.path ||
      raw['accountField'] != draft.accountKey ||
      raw['passwordField'] != draft.secretKey ||
      raw['header'] != 'Authorization' ||
      raw['scheme'] != 'Bearer')
    return null;
  final path = raw['tokenPath'];
  if (path is! String ||
      !const {
        'accessToken',
        'token',
        'access_token',
        'data.token',
        'data.accessToken',
        'result.token',
      }.contains(path))
    return null;
  return {
    'kind': 'json',
    'loginPath': draft.path,
    'accountField': draft.accountKey,
    'passwordField': draft.secretKey,
    'tokenPath': path,
    'header': 'Authorization',
    'scheme': 'Bearer',
  };
}

class _SetupState extends State<_Setup> {
  final _formKey = GlobalKey();
  final _url = TextEditingController();
  final _account = TextEditingController();
  final _secret = TextEditingController();
  final _path = TextEditingController(text: '/api/auth/login');
  final _accountKey = TextEditingController(text: 'account');
  final _secretKey = TextEditingController(text: 'password');

  bool _probing = false;
  bool _saving = false;
  int _revision = 0;
  String? _error;
  String? _httpCode;
  Map<String, dynamic>? _auth;
  bool get _busy => _saving || _probing;

  _Draft get _draft => (
    baseUrl: _url.text.trim(),
    account: _account.text.trim(),
    secret: _secret.text,
    path: _path.text.trim(),
    accountKey: _accountKey.text.trim(),
    secretKey: _secretKey.text.trim(),
  );

  @override
  void dispose() {
    for (final field in [
      _url,
      _account,
      _secret,
      _path,
      _accountKey,
      _secretKey,
    ]) {
      field.dispose();
    }
    super.dispose();
  }

  void _changed(String _) {
    _revision++;
    if (_auth == null && _error == null) return;
    setState(() {
      _error = _auth == null ? null : 'sites.changed';
      _auth = null;
      _httpCode = null;
    });
  }

  Future<void> _submit({required bool save}) async {
    if (_busy) return;
    _httpCode = null;
    final draft = _draft;
    final revision = _revision;
    final failure = widget.isCurrent()
        ? _validate(draft)
        : 'conn.serverSwitched';
    FocusScope.of(context).unfocus();
    if (failure != null) {
      setState(() => _error = failure);
      return;
    }
    setState(() => _error = null);
    try {
      if (!save || _auth == null) {
        setState(() {
          _auth = null;
          _probing = true;
        });
        final result = await widget.state.probeSite(
          baseUrl: draft.baseUrl,
          account: draft.account,
          password: draft.secret,
          loginPath: draft.path,
          accountField: draft.accountKey,
          passwordField: draft.secretKey,
        );
        // 验证期间允许用户继续编辑或退出。迟到的响应不能覆盖新配置。
        if (!mounted || ModalRoute.of(context)?.isCurrent != true) return;
        if (!widget.isCurrent()) {
          _error = 'conn.serverSwitched';
          return;
        }
        if (_revision != revision || draft != _draft) {
          _error = 'sites.changed';
          return;
        }
        if (result['ok'] != true) {
          final reason = result['reason'];
          if (reason is String)
            _httpCode = _statusCode.firstMatch(reason)?.group(1);
          _error = 'sites.probeFailed';
          return;
        }
        _auth = _validatedAuth(result['auth'], draft);
        if (_auth == null) {
          _error = 'sites.invalidAuth';
          return;
        }
      }
      if (!save) return;
      setState(() {
        _probing = false;
        _saving = true;
      });
      final error = await widget.state.addSite(
        baseUrl: draft.baseUrl,
        account: draft.account,
        password: draft.secret,
        auth: _auth,
      );
      if (!mounted) return;
      if (error != null) {
        // 保存请求失败不丢失已验证的参数。再次点保存不必重新提交登录请求。
        _error = 'sites.saveFailed';
      } else {
        Navigator.of(context).pop(true);
      }
    } catch (_) {
      _error = _saving ? 'sites.saveFailed' : 'sites.probeFailed';
    } finally {
      if (mounted)
        setState(() {
          _probing = false;
          _saving = false;
        });
    }
  }

  Widget _input(
    TextEditingController controller,
    String label, {
    String? hint,
  }) {
    final secret = controller == _secret;
    return TextField(
      controller: controller,
      enabled: !_saving,
      autofocus: controller == _url,
      obscureText: secret,
      autocorrect: false,
      enableSuggestions: false,
      keyboardType: controller == _url ? TextInputType.url : TextInputType.text,
      textInputAction: controller == _secretKey
          ? TextInputAction.done
          : TextInputAction.next,
      onChanged: _changed,
      decoration: InputDecoration(labelText: label, hintText: hint),
    );
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    final status =
        _error ??
        (_probing
            ? 'sites.probing'
            : _auth != null && !_saving
            ? 'sites.probeOk'
            : null);
    final feedback = _probing
        ? PB.textSecondary
        : _error != null
        ? PB.danger
        : PB.success;
    final footer = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (status != null) ...[
          Row(
            children: [
              if (_probing)
                const SizedBox.square(
                  dimension: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              else
                Icon(
                  _error != null
                      ? LucideIcons.circleAlert
                      : LucideIcons.circleCheck,
                  color: feedback,
                  size: 17,
                ),
              const SizedBox(width: 8),
              Expanded(
                child: Semantics(
                  liveRegion: true,
                  child: Text(
                    _httpCode == null
                        ? strings.t(status)
                        : '${strings.t(status)} · HTTP $_httpCode',
                    style: TextStyle(color: feedback, fontSize: PB.fsSm),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
        ],
        Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          alignment: WrapAlignment.end,
          spacing: 8,
          runSpacing: 6,
          children: [
            TextButton(
              onPressed: _saving ? null : () => Navigator.pop(context, false),
              child: Text(strings.t('common.cancel')),
            ),
            SettingsAction(
              icon: LucideIcons.plugZap,
              label: strings.t('sites.testConnection'),
              onPressed: _busy ? null : () => _submit(save: false),
            ),
            SettingsAction(
              icon: _auth == null ? LucideIcons.plus : LucideIcons.check,
              label: strings.t(
                _saving
                    ? 'common.saving'
                    : _auth == null
                    ? 'sites.verifyAndAdd'
                    : 'common.save',
              ),
              primary: true,
              onPressed: _busy ? null : () => _submit(save: true),
            ),
          ],
        ),
      ],
    );
    return PopScope(
      canPop: !_saving,
      child: Dialog(
        insetPadding: const EdgeInsets.all(12),
        backgroundColor: SettingsPanel.surface,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 570),
          child: Padding(
            padding: const EdgeInsets.all(20),
            child: LayoutBuilder(
              builder: (context, box) {
                // 软键盘占据大半窗口时让按钮也能滚动，移动表单时保留焦点和选区。
                final scale =
                    MediaQuery.textScalerOf(context).scale(PB.fsBase) /
                    PB.fsBase;
                final width = box.maxWidth >= 460 * scale
                    ? (box.maxWidth - 12) / 2
                    : box.maxWidth;
                Widget pair(Widget a, Widget b) => Wrap(
                  spacing: 12,
                  runSpacing: 16,
                  children: [
                    SizedBox(width: width, child: a),
                    SizedBox(width: width, child: b),
                  ],
                );
                final form = Column(
                  key: _formKey,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    SettingsHeading(
                      title: strings.t('sites.addTitle'),
                      icon: LucideIcons.globe,
                      subtitle: strings.t('sites.addBody'),
                      color: PB.link,
                    ),
                    const SizedBox(height: 22),
                    _input(
                      _url,
                      strings.t('sites.url'),
                      hint: 'https://example.org',
                    ),
                    const SizedBox(height: 16),
                    pair(
                      _input(_account, strings.t('sites.account')),
                      _input(_secret, strings.t('sites.password')),
                    ),
                    Divider(height: 34, color: PB.borderTertiary),
                    Text(
                      strings.t('sites.fieldHint'),
                      style: TextStyle(
                        fontSize: PB.fsSm,
                        color: PB.textTertiary,
                      ),
                    ),
                    const SizedBox(height: 14),
                    _input(_path, strings.t('sites.loginPath')),
                    const SizedBox(height: 16),
                    pair(
                      _input(_accountKey, strings.t('sites.accountField')),
                      _input(_secretKey, strings.t('sites.passwordField')),
                    ),
                    const SizedBox(height: 22),
                  ],
                );
                if (box.maxHeight < 320 * scale) {
                  return SingleChildScrollView(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [form, footer],
                    ),
                  );
                }
                return Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Flexible(child: SingleChildScrollView(child: form)),
                    footer,
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}
