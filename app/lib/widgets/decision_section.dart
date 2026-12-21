import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../decision_mode.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import '../ime_guard.dart';
import 'settings_form_actions.dart';
import 'settings_style.dart';
import 'toast.dart';

/// 设置里的「快速决策」区块。
///
/// ## 两种接入方式
///
///   TypeSafe 官方 —— 地址和模型名都是固定的，用户只需要填 key。
///   自定义       —— 任何兼容 /v1/systemone 的服务，地址和模型名都得自己填。
///
/// 为什么分两种而不是让用户全填：
///   绝大多数人用官方，让他填地址和模型名纯属负担，
///   而且填错（比如把 /v1 也贴进去）只会得到一堆 404。
///
/// ## 自定义模式下测一下的作用
///
/// 用户不知道自己的服务支持哪些模型名。填完地址和 key 点一下，
/// 我们从 /v1/models 拉回来列给他选 —— 手打模型名太容易错了。
class DecisionSection extends StatefulWidget {
  const DecisionSection({super.key, this.onDirty});
  final ValueChanged<bool>? onDirty;

  @override
  State<DecisionSection> createState() => _DecisionSectionState();
}

class _DecisionSectionState extends State<DecisionSection> {
  final _url = TextEditingController();
  final _model = TextEditingController();
  final _key = TextEditingController();
  bool _dirty = false;
  bool _saving = false;
  bool _probing = false;

  late bool _custom;
  late String _baseUrl;
  late String _baseModel;
  Object? _api;
  String? _keyTarget;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) AppScope.read(context).loadDesktopSettings();
    });
  }

  @override
  void dispose() {
    _url.dispose();
    _model.dispose();
    _key.dispose();
    super.dispose();
  }

  String _value(String key) =>
      _cfg[key] is String ? (_cfg[key] as String).trim() : '';
  Map<String, dynamic> get _cfg => AppScope.read(context).decision;
  bool get _enabled => _cfg['enabled'] == true;
  bool get _hasKey => _cfg['hasApiKey'] == true;
  String get _target => _custom ? _url.text.trim() : kDecisionOfficialBaseUrl;
  bool get _busy => _saving || _probing;

  void _fill() {
    if (_dirty) return;
    _custom = isCustomDecisionMode(_cfg);
    _api = AppScope.read(context).api;
    _baseUrl = _value('baseUrl');
    _baseModel = _value('model');
    if (_url.text != _baseUrl) _url.text = _baseUrl;
    if (_model.text != _baseModel) _model.text = _baseModel;
    if (_key.text.isNotEmpty) _key.clear();
    _keyTarget = null;
  }

  void _setDirty(bool next) {
    final changed = _dirty != next;
    setState(() => _dirty = next);
    if (changed) widget.onDirty?.call(next);
  }

  void _changed(String _) {
    // 一个未提交的 key 只属于输入它时的地址。清空后才能绑定另一目标。
    if (_key.text.trim().isEmpty) {
      _keyTarget = null;
    } else {
      _keyTarget ??= _target;
    }
    _setDirty(
      _keyTarget != null ||
          (_custom &&
              (_target != _baseUrl || _model.text.trim() != _baseModel)),
    );
  }

  String? get _issue {
    if (!identical(_api, AppScope.read(context).api) ||
        _custom != isCustomDecisionMode(_cfg) ||
        (_custom && _value('baseUrl') != _baseUrl))
      return 'settings.decisionChanged';
    if (_keyTarget != null && _keyTarget != _target)
      return 'settings.decisionKeyTarget';
    final uri = Uri.tryParse(_target);
    if (uri == null ||
        !(uri.isScheme('http') || uri.isScheme('https')) ||
        uri.host.isEmpty ||
        uri.userInfo.isNotEmpty ||
        uri.hasQuery ||
        uri.hasFragment ||
        uri.port <= 0 ||
        uri.port > 65535)
      return 'settings.decisionAddress';
    return null;
  }

  Future<void> _switchMode(Set<String> selection) async {
    if (_busy || selection.first == (_custom ? 'custom' : 'typesafe')) return;
    if ((_dirty || _hasKey) &&
        !await confirmDiscardSettingsDraft(context, clearsKey: _hasKey))
      return;
    if (mounted) await _patch({'mode': selection.first});
  }

  Future<void> _patch(Map<String, dynamic> patch) async {
    // 换模式 / 换地址时服务端会清掉旧 key（不把旧服务商的密钥发给新目标）。
    // 这里必须告诉用户，否则他会以为"留空还在用旧 key"。
    if (_busy || _issue == 'settings.decisionChanged') return;
    final hadKey = _hasKey;
    setState(() => _saving = true);
    final result = await AppScope.read(context).saveDecision(patch);
    if (!mounted) return;
    setState(() => _saving = false);
    if (result == null) {
      settingsSaveFeedback(context, false, 'decision.saved');
      return;
    }
    // 即时开关只改 enabled，不能顺手清空表单中的新密钥。
    if (!patch.containsKey('enabled')) _setDirty(false);
    settingsSaveFeedback(
      context,
      !hadKey || result['hasApiKey'] == true,
      'decision.saved',
      failure: 'decision.keyCleared',
    );
  }

  Future<void> _save() async {
    if (!_dirty ||
        _busy ||
        _issue != null ||
        [_url, _model, _key].any(isImeComposing))
      return;
    if (_hasKey && _custom && _target != _baseUrl && _keyTarget == null) {
      final confirmed = await confirmDiscardSettingsDraft(
        context,
        clearsKey: true,
      );
      if (!confirmed || !mounted) return;
    }
    await _patch({
      if (_custom) ...{'baseUrl': _target, 'model': _model.text.trim()},
      if (_key.text.trim().isNotEmpty) 'apiKey': _key.text.trim(),
    });
  }

  Future<void> _probe() async {
    if (_busy || _issue != null || [_url, _model, _key].any(isImeComposing))
      return;
    setState(() => _probing = true);
    final state = AppScope.read(context);
    final target = _target;
    final api = state.api;
    final r = await state.probeDecision(
      baseUrl: _custom ? target : null,
      apiKey: _key.text.trim(),
      mode: _custom ? 'custom' : 'typesafe',
    );
    if (!mounted) return;
    setState(() => _probing = false);
    final s = L10n.s(context);
    final raw = r?['models'];
    if (r?['ok'] != true ||
        raw is! List ||
        target != _target ||
        !identical(api, state.api) ||
        _issue != null) {
      toast(context, s.t('decision.probeFail'), kind: ToastKind.error);
      return;
    }
    final models = raw
        .whereType<String>()
        .map((m) => m.trim())
        .where((m) => m.isNotEmpty && m.length <= 256)
        .toSet()
        .toList();
    if (models.isEmpty) {
      toast(context, s.t('decision.probeOkNoModels'), kind: ToastKind.success);
      return;
    }
    if (!_custom) {
      toast(
        context,
        s.tf('decision.probeOk', {'models': models.join('、')}),
        kind: ToastKind.success,
      );
      return;
    }
    final picked = await _pickModel(models);
    if (picked == null ||
        !mounted ||
        !identical(api, state.api) ||
        target != _target ||
        _issue != null)
      return;
    _model.text = picked;
    _changed(picked);
  }

  Future<String?> _pickModel(List<String> models) {
    final s = L10n.s(context);
    return showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: PB.bgElevated,
        title: Text(
          s.t('decision.pickModel'),
          style: const TextStyle(fontSize: PB.fsLg),
        ),
        content: SizedBox(
          width: 420,
          height: 360,
          child: ListView.builder(
            itemCount: models.length,
            itemBuilder: (c, i) {
              final m = models[i];
              return ListTile(
                dense: true,
                title: Text(m, style: const TextStyle(fontSize: PB.fsSm)),
                onTap: () => Navigator.pop(c, m),
              );
            },
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: Text(s.t('common.cancel')),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final masking =
        AppScope.of(context).desktopSettings['privacyMasking'] == true;
    _fill();
    final issue = _issue;
    return SettingsFormPanel(
      icon: LucideIcons.zap,
      title: s.t('decision.title'),
      subtitle: s.t('decision.intro'),
      color: PB.warn,
      dirty: _dirty,
      saving: _saving,
      onReset: _busy ? null : () => _setDirty(false),
      onSave: _busy || issue != null ? null : _save,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const SizedBox(height: 12),
          SettingsToggleRow(
            title: s.t('decision.enable'),
            subtitle: s.t(
              masking
                  ? 'privacy.decisionPaused'
                  : _enabled
                  ? 'decision.enabledHint'
                  : 'decision.disabledHint',
            ),
            value: _enabled && !masking,
            onChanged: masking || _busy || issue == 'settings.decisionChanged'
                ? null
                : (v) => _patch({'enabled': v}),
          ),
          _divider,
          SettingsChoiceRow(
            title: s.t('decision.mode'),
            subtitle: s.t(
              _custom ? 'decision.modeCustomHint' : 'decision.modeTypesafeHint',
            ),
            selected: _custom ? 'custom' : 'typesafe',
            options: {
              'typesafe': s.t('decision.modeTypesafe'),
              'custom': s.t('decision.modeCustom'),
            },
            onChanged: _busy || issue == 'settings.decisionChanged'
                ? null
                : _switchMode,
          ),
          _divider,
          if (_custom)
            _field(
              label: s.t('decision.url'),
              hint: 'https://your-service/v1',
              controller: _url,
            )
          else ...[
            // 官方模式把固定值显示出来，避免手改地址引发错误。
            SettingsReadOnlyField(
              label: s.t('decision.url'),
              value: kDecisionOfficialBaseUrl,
            ),
            _divider,
            SettingsReadOnlyField(
              label: s.t('decision.model'),
              value: kDecisionOfficialModel,
            ),
          ],
          _divider,
          _field(
            label: s.t('decision.key'),
            hint: _hasKey && (!_custom || _target == _baseUrl)
                ? s.t('decision.keySaved')
                : 'sk-...',
            controller: _key,
            obscure: true,
          ),
          if (_custom) ...[
            _divider,
            _field(
              label: s.t('decision.model'),
              hint: s.t('decision.modelHint'),
              controller: _model,
            ),
          ],
          if (issue != null && (_dirty || _target.isNotEmpty))
            Padding(
              padding: const EdgeInsets.only(bottom: 14),
              child: Text(
                s.t(issue),
                style: SettingsStyle.text(13, color: PB.danger),
              ),
            ),
          _divider,
          SettingsFormRow(
            title: s.t('decision.testTitle'),
            subtitle: s.t(
              _custom ? 'decision.probeNoteCustom' : 'decision.probeNote',
            ),
            control: OutlinedButton.icon(
              onPressed: _busy || issue != null ? null : _probe,
              icon: _probing
                  ? const SizedBox.square(
                      dimension: 13,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(LucideIcons.plugZap, size: 15),
              label: Text(
                s.t(_probing ? 'decision.probing' : 'decision.probe'),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget get _divider => Divider(height: 1, color: PB.borderTertiary);

  Widget _field({
    required String label,
    required String hint,
    required TextEditingController controller,
    bool obscure = false,
  }) => SettingsFormRow(
    title: label,
    control: Semantics(
      label: label,
      child: TextField(
        key: ObjectKey(controller),
        controller: controller,
        obscureText: obscure,
        autocorrect: false,
        enableSuggestions: !obscure,
        readOnly: _busy,
        onChanged: _changed,
        style: SettingsStyle.text(13.5, height: 1.35),
        decoration: InputDecoration(
          hintText: hint,
          isDense: true,
          visualDensity: VisualDensity.standard,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 11,
            vertical: 9,
          ),
        ),
      ),
    ),
  );
}
