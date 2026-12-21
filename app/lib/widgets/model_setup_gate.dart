import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../model_presets.dart';
import '../models.dart';
import '../scope.dart';
import '../theme.dart';
import 'default_model_picker.dart';
import 'model_group_editor.dart';
import 'model_preset_strip.dart';

final RegExp _trimSlashRe = RegExp(r'/+$');

/// 没有任何模型组时的一站式首次配 Key 引导页。
///
/// 同页完成：选服务商预设 → 填 Key 并真鉴权拉模型 → 自动预选默认模型 → 保存。
/// 保存后不依赖 `mounted` 绑定默认模型，避免 `needsModelSetup` 变 false 卸载本页导致竞态。
class ModelSetupGate extends StatefulWidget {
  const ModelSetupGate({super.key});

  @override
  State<ModelSetupGate> createState() => _ModelSetupGateState();
}

class _ModelSetupGateState extends State<ModelSetupGate> {
  ModelPreset _preset = kModelPresets.first;
  ModelPresetVariant? _variant;
  late final _baseUrl = TextEditingController(text: _preset.baseUrl);
  final _key = TextEditingController();
  final _manualModel = TextEditingController();
  final _search = TextEditingController();
  final _userName = TextEditingController();
  bool _userNameSeeded = false;
  bool _obscureKey = true;
  bool _showEndpointEditor = false;
  bool _verifying = false;
  bool _saving = false;
  String? _saveError;
  String? _suggestedNote;
  Map<String, dynamic>? _probe;
  List<String> _discovered = const [];
  String? _selectedModel;
  String _searchQuery = '';
  late String _api = _preset.api;

  List<String> get _activePreferred => _variant?.preferredModels ?? _preset.preferredModels;
  List<String> get _activeFallback => _variant?.fallbackModels ?? _preset.fallbackModels;

  @override
  void initState() {
    super.initState();
    _variant = _preset.defaultVariant;
    _selectedModel = pickInitialModel(const [], preferred: _activePreferred, fallback: _activeFallback);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_userNameSeeded) {
      _userNameSeeded = true;
      _userName.text = AppScope.read(context).userName;
    }
  }

  @override
  void dispose() {
    _baseUrl.dispose();
    _key.dispose();
    _manualModel.dispose();
    _search.dispose();
    _userName.dispose();
    super.dispose();
  }

  void _applySelection(ModelPreset preset, ModelPresetVariant? variant) {
    setState(() {
      _preset = preset;
      _variant = variant;
      _baseUrl.text = variant?.baseUrl ?? preset.baseUrl;
      _api = variant?.api ?? preset.api;
      if (variant == null) _showEndpointEditor = preset.editableBaseUrl;
      _probe = null;
      _suggestedNote = null;
      _saveError = null;
      _discovered = const [];
      _searchQuery = '';
      _search.clear();
      _manualModel.clear();
      _selectedModel = pickInitialModel(
        const [],
        preferred: variant?.preferredModels ?? preset.preferredModels,
        fallback: variant?.fallbackModels ?? preset.fallbackModels,
      );
    });
  }

  String? get _effectiveModel {
    final manual = _manualModel.text.trim();
    if (manual.isNotEmpty) return manual;
    final picked = _selectedModel?.trim() ?? '';
    return picked.isEmpty ? null : picked;
  }

  bool get _canSave =>
      !_saving &&
      _baseUrl.text.trim().isNotEmpty &&
      (!_preset.requiresKey || _key.text.trim().isNotEmpty) &&
      _effectiveModel != null;

  Future<void> _verify() async {
    final url = _baseUrl.text.trim();
    final key = _key.text.trim();
    if (url.isEmpty) return;
    setState(() { _verifying = true; _probe = null; _suggestedNote = null; _saveError = null; });
    final res = await AppScope.read(context).testModelGroup({
      'baseUrl': url,
      if (key.isNotEmpty) 'apiKey': key,
      'api': _api,
      'verifyKey': _preset.requiresKey && key.isNotEmpty,
      'preferredModels': _activePreferred,
    });
    if (!mounted) return;
    final raw = ((res['models'] as List?) ?? const []).map((e) => '$e').where((e) => e.trim().isNotEmpty).toList();
    final ranked = rankDiscoveredModels(raw, preferred: _activePreferred);
    final suggested = '${res['suggestedBaseUrl'] ?? ''}'.trim();
    setState(() {
      _verifying = false;
      _probe = res;
      if (suggested.isNotEmpty) {
        _baseUrl.text = suggested;
        _suggestedNote = suggested;
      }
      _discovered = ranked;
      _selectedModel = pickInitialModel(ranked, preferred: _activePreferred, fallback: _activeFallback);
    });
  }

  Future<void> _save() async {
    final chosenModel = _effectiveModel;
    final url = _baseUrl.text.trim();
    final key = _key.text.trim();
    if (chosenModel == null || url.isEmpty) return;
    final state = AppScope.read(context);
    final groupName = _preset.name;
    final trimmedName = _userName.text.trim();
    final normalizedUrl = url.replaceAll(_trimSlashRe, '');
    final modelIds = <String>[
      chosenModel,
      for (final id in _discovered)
        if (id != chosenModel && isLikelyChatModel(id)) id,
    ].take(6).toList();
    setState(() { _saving = true; _saveError = null; });

    final err = await state.saveModelGroup({
      'name': groupName,
      'baseUrl': url,
      'api': _api,
      if (key.isNotEmpty) 'apiKey': key,
      'models': [for (final id in modelIds) {'id': id}],
    });
    if (err != null) {
      if (mounted) setState(() { _saving = false; _saveError = err; });
      return;
    }

    // saveModelGroup 会刷新 modelGroups 并可能立即卸载本页：绝不能在此 return！
    ModelGroup? created;
    for (final g in state.modelGroups.reversed) {
      if (g.baseUrl.replaceAll(_trimSlashRe, '') == normalizedUrl && g.name == groupName) {
        created = g;
        break;
      }
    }
    created ??= state.modelGroups.isNotEmpty ? state.modelGroups.last : null;
    final mainBot = state.mainBot;
    if (created != null && mainBot != null) {
      await state.updateBot(mainBot.id, {'model': '${created.id}/$chosenModel'});
    }
    if (trimmedName.isNotEmpty && trimmedName != state.userName) {
      await state.saveUserName(trimmedName);
    }
  }

  Future<void> _openAdvanced() async {
    await openModelGroupEditor(context);
    if (!mounted) return;
    if (AppScope.read(context).modelGroups.any((g) => g.models.isNotEmpty)) {
      await showDefaultModelPicker(context);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final accent = PB.colors(context).accentBright;
    final options = _discovered.isNotEmpty ? _discovered : _activeFallback;
    final q = _searchQuery.trim().toLowerCase();
    final filtered = q.isEmpty ? options : options.where((id) => id.toLowerCase().contains(q)).toList();

    return Scaffold(
      backgroundColor: PB.bgApp,
      body: SizedBox.expand(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 580),
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(28),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  _badge(s.t('onboard.stepBadge1'), accent),
                  const SizedBox(height: 12),
                  _titleRow(s, accent),
                  const SizedBox(height: 18),
                  ModelPresetStrip(
                    selectedPresetId: _preset.id,
                    selectedVariantId: _variant?.id,
                    onSelectPreset: (p) => _applySelection(p, p.defaultVariant),
                    onSelectVariant: _applySelection,
                  ),
                  const SizedBox(height: 14),
                  _endpointCard(s, accent),
                  const SizedBox(height: 12),
                  _modelCard(s, options, filtered),
                  const SizedBox(height: 12),
                  TextField(
                    key: const ValueKey('model-setup-username'),
                    controller: _userName,
                    style: const TextStyle(fontSize: PB.fsSm),
                    decoration: _inputDec(s.t('onboard.userNameLabel'), s.t('onboard.userNameHint')),
                  ),
                  if (_saveError != null) ...[
                    const SizedBox(height: 10),
                    Text(_saveError!, style: TextStyle(fontSize: PB.fsXs, color: PB.danger)),
                  ],
                  const SizedBox(height: 16),
                  SizedBox(
                    width: double.infinity,
                    child: FilledButton.icon(
                      key: const ValueKey('model-setup-save'),
                      onPressed: _canSave ? _save : null,
                      icon: _saving
                          ? const SizedBox(width: 15, height: 15, child: CircularProgressIndicator(strokeWidth: 2))
                          : const Icon(LucideIcons.check, size: 16),
                      label: Text(_saving ? s.t('common.saving') : s.t('onboard.saveAndStart')),
                    ),
                  ),
                  const SizedBox(height: 6),
                  Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      TextButton(
                        key: const ValueKey('model-setup-later'),
                        onPressed: _saving ? null : () => state.dismissModelSetup(),
                        child: Text(s.t('onboard.later')),
                      ),
                      const SizedBox(width: 12),
                      TextButton(
                        key: const ValueKey('model-setup-advanced'),
                        onPressed: _saving ? null : _openAdvanced,
                        child: Text(s.t('onboard.advanced')),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _titleRow(AppStrings s, Color accent) => Row(
    children: [
      Container(
        width: 40,
        height: 40,
        decoration: BoxDecoration(color: accent.withValues(alpha: .14), borderRadius: BorderRadius.circular(PB.rLg)),
        child: Icon(LucideIcons.cpu, size: 20, color: accent),
      ),
      const SizedBox(width: 12),
      Expanded(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(s.t('onboard.title'), style: const TextStyle(fontSize: PB.fsXl, fontWeight: FontWeight.w600)),
            Text(s.t('onboard.subtitle'), style: TextStyle(fontSize: PB.fsXs, color: PB.textSecondary)),
          ],
        ),
      ),
    ],
  );

  Widget _endpointCard(AppStrings s, Color accent) => _card(
    Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (_preset.editableBaseUrl || _showEndpointEditor) ...[
          TextField(
            key: const ValueKey('model-setup-baseurl'),
            controller: _baseUrl,
            onChanged: (_) => setState(() {}),
            style: const TextStyle(fontSize: PB.fsSm),
            decoration: _inputDec('Base URL', 'https://api.example.com/v1'),
          ),
          const SizedBox(height: 10),
          DropdownButtonFormField<String>(
            key: const ValueKey('model-setup-api'),
            initialValue: _api,
            dropdownColor: PB.bgElevated,
            style: TextStyle(fontSize: PB.fsSm, color: PB.textPrimary),
            decoration: _inputDec(s.t('model.apiType'), ''),
            items: const [
              DropdownMenuItem(value: 'openai-completions', child: Text('OpenAI Compatible')),
              DropdownMenuItem(value: 'openai-responses', child: Text('OpenAI Responses')),
              DropdownMenuItem(value: 'anthropic-messages', child: Text('Anthropic Messages')),
            ],
            onChanged: (v) => setState(() => _api = v ?? _api),
          ),
          const SizedBox(height: 10),
        ] else ...[
          Row(
            children: [
              Expanded(
                child: Text(
                  '${_baseUrl.text} · $_api',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: PB.fsXxs, color: PB.textTertiary),
                ),
              ),
              TextButton(
                onPressed: () => setState(() => _showEndpointEditor = true),
                style: TextButton.styleFrom(minimumSize: Size.zero, padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2)),
                child: Text(s.t('common.edit'), style: const TextStyle(fontSize: PB.fsXxs)),
              ),
            ],
          ),
          const SizedBox(height: 8),
        ],
        TextField(
          key: const ValueKey('model-setup-key'),
          controller: _key,
          obscureText: _obscureKey,
          onChanged: (_) => setState(() {}),
          style: const TextStyle(fontSize: PB.fsSm),
          decoration: _inputDec(
            _preset.requiresKey ? s.t('model.apiKey') : s.t('onboard.keyOptional'),
            _preset.keyHint,
          ).copyWith(
            suffixIcon: IconButton(
              onPressed: () => setState(() => _obscureKey = !_obscureKey),
              icon: Icon(_obscureKey ? LucideIcons.eye : LucideIcons.eyeOff, size: 15),
            ),
          ),
        ),
        const SizedBox(height: 10),
        OutlinedButton.icon(
          key: const ValueKey('model-setup-verify'),
          onPressed: _verifying || _baseUrl.text.trim().isEmpty ? null : _verify,
          icon: _verifying
              ? const SizedBox(width: 13, height: 13, child: CircularProgressIndicator(strokeWidth: 2))
              : const Icon(LucideIcons.plugZap, size: 14),
          label: Text(_verifying ? s.t('model.testing') : s.t('onboard.verify')),
        ),
        if (_suggestedNote != null) ...[
          const SizedBox(height: 6),
          Text(s.tf('onboard.baseUrlFixed', {'url': _suggestedNote!}), style: TextStyle(fontSize: PB.fsXxs, color: accent)),
        ],
        if (_probe != null) ...[const SizedBox(height: 8), _probeBanner(_probe!)],
      ],
    ),
  );

  Widget _modelCard(AppStrings s, List<String> options, List<String> filtered) => _card(
    Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(s.t('onboard.pickTitle'), style: TextStyle(fontSize: PB.fsXs, fontWeight: FontWeight.w600, color: PB.textSecondary)),
        if (options.length > 8) ...[
          const SizedBox(height: 8),
          TextField(
            key: const ValueKey('model-setup-search'),
            controller: _search,
            onChanged: (v) => setState(() => _searchQuery = v),
            style: const TextStyle(fontSize: PB.fsXs),
            decoration: _inputDec(s.t('onboard.searchModels'), 'deepseek / claude / gpt'),
          ),
        ],
        if (filtered.isNotEmpty) ...[
          const SizedBox(height: 8),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final id in filtered.take(12))
                ChoiceChip(
                  key: ValueKey('model-setup-option-$id'),
                  label: Text(id, style: const TextStyle(fontSize: PB.fsXxs)),
                  selected: _manualModel.text.trim().isEmpty && _selectedModel == id,
                  onSelected: (_) => setState(() { _manualModel.clear(); _selectedModel = id; }),
                ),
            ],
          ),
        ],
        const SizedBox(height: 8),
        TextField(
          key: const ValueKey('model-setup-manual-model'),
          controller: _manualModel,
          onChanged: (_) => setState(() {}),
          style: const TextStyle(fontSize: PB.fsXs),
          decoration: _inputDec(s.t('onboard.manualModel'), 'deepseek-chat'),
        ),
      ],
    ),
  );

  Widget _badge(String text, Color accent) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
    decoration: BoxDecoration(color: accent.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(PB.rFull)),
    child: Text(text, style: TextStyle(fontSize: PB.fsXxs, fontWeight: FontWeight.w600, color: accent)),
  );

  Widget _card(Widget child) => Container(
    width: double.infinity,
    padding: const EdgeInsets.all(14),
    decoration: BoxDecoration(
      color: PB.bgPane,
      borderRadius: BorderRadius.circular(PB.rLg),
      border: Border.all(color: PB.borderSecondary),
    ),
    child: child,
  );

  InputDecoration _inputDec(String label, String hint) => InputDecoration(
    labelText: label,
    hintText: hint,
    isDense: true,
    filled: true,
    fillColor: PB.bgInput,
    contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
    border: OutlineInputBorder(borderRadius: BorderRadius.circular(PB.rLg), borderSide: BorderSide(color: PB.borderTertiary)),
    enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(PB.rLg), borderSide: BorderSide(color: PB.borderTertiary)),
  );

  Widget _probeBanner(Map<String, dynamic> res) {
    final s = L10n.s(context);
    final ok = res['ok'] == true;
    final verified = res['keyVerified'] == true;
    final color = !ok ? PB.danger : (verified ? PB.success : PB.warn);
    final icon = !ok ? LucideIcons.circleAlert : (verified ? LucideIcons.circleCheck : LucideIcons.info);
    final text = !ok
        ? '${res['error'] ?? s.t('onboard.verifyFailed')}'
        : verified
            ? s.tf('onboard.verifyOk', {'ms': res['ms'] ?? 0, 'n': res['count'] ?? 0})
            : '${res['note'] ?? s.t('onboard.verifyPartial')}';
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(PB.rBase),
        border: Border.all(color: color.withValues(alpha: 0.35)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 14, color: color),
          const SizedBox(width: 8),
          Expanded(child: Text(text, style: TextStyle(fontSize: PB.fsXxs, color: color, height: 1.4))),
        ],
      ),
    );
  }
}
