/// 扩展设置在本机保留草稿。把勾选、配置和任务限额作为同一次 PATCH 交给宿主。
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../extensions_controller.dart';
import '../l10n/l10n.dart';
import '../pick_folder.dart';
import '../scope.dart';
import '../theme.dart';
import 'extension_access.dart';
import 'settings_style.dart';

class ExtensionSettings extends StatefulWidget {
  const ExtensionSettings({super.key, required this.item, required this.controller, required this.onDirty});
  final ExtensionInfo item;
  final ExtensionsController controller;
  final ValueChanged<bool> onDirty;
  @override
  State<ExtensionSettings> createState() => ExtensionSettingsState();
}

class ExtensionSettingsState extends State<ExtensionSettings> with AutomaticKeepAliveClientMixin {
  @override
  bool get wantKeepAlive => true;
  final _form = GlobalKey<FormState>();
  final _fields = <String, TextEditingController>{};
  final _changed = <String, dynamic>{};
  final _editing = <String>{};
  late final _limit = TextEditingController(text: '${info.maxOpen}');
  late final _bots = info.botIds.toSet(), _rooms = info.rooms.toSet();
  ExtensionInfo get info => widget.item;
  bool get _tasks => info.permissions.contains('tasks');

  // 刷新和事件可能在编辑期间带来新分配。跟随服务端更新未编辑的字段，避免保存时把旧名单覆盖回去。
  @override
  void didUpdateWidget(ExtensionSettings oldWidget) {
    super.didUpdateWidget(oldWidget);
    final old = oldWidget.item;
    if (identical(old, info)) return;
    if (setEquals(_bots, old.botIds.toSet()))
      _bots
        ..clear()
        ..addAll(info.botIds);
    if (setEquals(_rooms, old.rooms.toSet()))
      _rooms
        ..clear()
        ..addAll(info.rooms);
    if (_limit.text == old.maxOpen.toString() && info.maxOpen != old.maxOpen) {
      _limit.text = info.maxOpen.toString();
    }
    for (final field in _fields.entries) {
      final key = field.key;
      if (_changed.containsKey(key) || _editing.contains(key) || info.settingSpecs[key]?['secret'] == true) continue;
      if (old.settings[key] != info.settings[key]) field.value.text = info.settings[key]?.toString() ?? '';
    }
  }

  @override
  void dispose() {
    for (final field in _fields.values) {
      field.dispose();
    }
    _limit.dispose();
    super.dispose();
  }

  TextEditingController _field(String key) => _fields.putIfAbsent(
    key,
    () => TextEditingController(
      text: info.settingSpecs[key]?['secret'] == true ? '' : (info.settings[key]?.toString() ?? ''),
    ),
  );

  void _mark() {
    widget.onDirty(
      _changed.isNotEmpty ||
          !setEquals(_bots, info.botIds.toSet()) ||
          (_tasks && (!setEquals(_rooms, info.rooms.toSet()) || _limit.text != '${info.maxOpen}')),
    );
  }

  void _set(String key, Object? value) {
    if (info.settings[key] == value && !(value == null && info.secretKeys.contains(key))) {
      _changed.remove(key);
    } else {
      _changed[key] = value;
    }
    _mark();
  }

  // 对话框打开后名单也可能变化。临提交时从 AppState 重新筛选。
  Map<String, dynamic>? patch() {
    if (!(_form.currentState?.validate() ?? false)) return null;
    final app = AppScope.read(context);
    final bots = _bots.intersection(app.bots.map((b) => b.id).toSet());
    final rooms = _rooms.intersection(app.rooms.map((r) => r.id).toSet());
    final limit = int.tryParse(_limit.text);
    return {
      if (!setEquals(bots, info.botIds.toSet())) 'botIds': bots.toList(),
      if (_tasks && !setEquals(rooms, info.rooms.toSet())) 'rooms': rooms.toList(),
      if (_tasks && limit != info.maxOpen) 'maxOpen': limit,
      if (_changed.isNotEmpty) 'settings': Map<String, dynamic>.of(_changed),
    };
  }

  Future<void> _pick(String kind, Map<String, String> available, Set<String> selected) async {
    final s = L10n.s(context);
    final drafts = selected.intersection(available.keys.toSet());
    var filter = '';
    final epoch = widget.controller.epoch;
    final ok = await extensionDialog<bool>(
      context,
      widget.controller,
      (ctx) => StatefulBuilder(
        builder: (ctx, update) {
          final matches = available.entries.where((e) => e.value.toLowerCase().contains(filter)).toList();
          return AlertDialog(
            title: Text(s.t('extensions.$kind')),
            content: SizedBox(
              width: 380,
              height: 320,
              child: Column(
                children: [
                  TextField(
                    onChanged: (v) => update(() => filter = v.trim().toLowerCase()),
                    decoration: InputDecoration(
                      hintText: s.t('common.search'),
                      prefixIcon: const Icon(LucideIcons.search, size: 17),
                    ),
                  ),
                  const SizedBox(height: 8),
                  Expanded(
                    child: matches.isEmpty
                        ? Center(child: Text(s.t('extensions.noOptions')))
                        : ListView.builder(
                            itemCount: matches.length,
                            itemBuilder: (_, i) {
                              final e = matches[i];
                              return CheckboxListTile(
                                contentPadding: EdgeInsets.zero,
                                title: Text(e.value, maxLines: 2, overflow: TextOverflow.ellipsis),
                                value: drafts.contains(e.key),
                                onChanged: (yes) => update(() {
                                  if (yes == true) {
                                    drafts.add(e.key);
                                  } else {
                                    drafts.remove(e.key);
                                  }
                                }),
                              );
                            },
                          ),
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.pop(ctx), child: Text(s.t('common.cancel'))),
              FilledButton(onPressed: () => Navigator.pop(ctx, true), child: Text(s.t('common.done'))),
            ],
          );
        },
      ),
    );
    if (!mounted || epoch != widget.controller.epoch || ok != true) return;
    setState(() {
      selected
        ..clear()
        ..addAll(drafts);
    });
    _mark();
  }

  Widget _selector(String kind, Map<String, String> available, Set<String> selected) {
    final s = L10n.s(context);
    final names = selected.map((id) => available[id]).whereType<String>().join('、');
    return OutlinedButton(
      key: ValueKey('ext.pick.$kind'),
      onPressed: () => _pick(kind, available, selected),
      style: OutlinedButton.styleFrom(padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 12)),
      child: Row(
        children: [
          Icon(kind == 'rooms' ? LucideIcons.messagesSquare : LucideIcons.bot, size: 17),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              names.isEmpty ? s.t('extensions.$kind') : names,
              textAlign: TextAlign.start,
              style: SettingsStyle.text(13, color: names.isEmpty ? SettingsStyle.secondary : PB.textPrimary),
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          const SizedBox(width: 6),
          const Icon(LucideIcons.chevronDown, size: 15),
        ],
      ),
    );
  }

  Widget _group(String label) => Padding(
    padding: const EdgeInsets.only(top: 20, bottom: 10),
    child: Text(label, style: SettingsStyle.text(14, weight: FontWeight.w600)),
  );

  Widget _assignment(String label, Widget picker) {
    return LayoutBuilder(
      builder: (ctx, box) {
        if (box.maxWidth < 470)
          return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [_group(label), picker]);
        return Padding(
          padding: const EdgeInsets.only(top: 14),
          child: Row(
            children: [
              SizedBox(
                width: 125,
                child: Padding(
                  padding: const EdgeInsets.only(right: 6),
                  child: Text(label, style: SettingsStyle.text(13.5, weight: FontWeight.w600)),
                ),
              ),
              Expanded(child: picker),
            ],
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final s = L10n.s(context);
    final app = AppScope.of(context);
    final bots = {for (final b in app.bots) b.id: b.name};
    final rooms = {for (final r in app.rooms) r.id: r.name.isNotEmpty ? r.name : bots[r.botIds.firstOrNull] ?? r.id};
    return Form(
      key: _form,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (info.tools.isNotEmpty) ...[
            _assignment(s.t('extensions.assignment'), _selector('botIds', bots, _bots)),
          ],
          if (_tasks) ...[
            _assignment(s.t('extensions.roomAccess'), _selector('rooms', rooms, _rooms)),
            _assignment(
              s.t('extensions.maxOpen'),
              TextFormField(
                key: const ValueKey('ext.maxOpen'),
                controller: _limit,
                keyboardType: TextInputType.number,
                onChanged: (_) => _mark(),
                validator: (v) => (int.tryParse(v ?? '') ?? 0) > 0 ? null : s.t('extensions.needPositive'),
              ),
            ),
          ],
          if (info.settingSpecs.isNotEmpty) ...[
            const Padding(padding: EdgeInsets.only(top: 16), child: Divider(height: 1)),
            _group(s.t('extensions.settings')),
            for (final e in info.settingSpecs.entries)
              Padding(padding: const EdgeInsets.only(top: 5, bottom: 11), child: _input(e.key, e.value)),
          ],
        ],
      ),
    );
  }

  Widget _input(String key, Map<String, dynamic> spec) {
    final s = L10n.s(context);
    final type = spec['type'];
    final required = spec['required'] == true;
    final title = extensionLabel(key, spec) + (required ? ' *' : '');
    final value = _changed.containsKey(key) ? _changed[key] : info.settings[key];
    final id = ValueKey('ext.setting.$key');
    final secret = spec['secret'] == true;
    final folder = type == 'folder';
    if (type == 'boolean') {
      return SwitchListTile.adaptive(
        key: id,
        contentPadding: EdgeInsets.zero,
        title: Text(title),
        value: value == true,
        onChanged: (v) => setState(() => _set(key, v)),
      );
    }
    if (type == 'select') {
      final choices = <String, String>{};
      if (spec['options'] is List) {
        for (final option in (spec['options'] as List).whereType<Map>()) {
          final value = option['value'];
          if (value is String) choices[value] = option['label'] is String ? option['label'] as String : value;
        }
      }
      return DropdownButtonFormField<String>(
        key: id,
        isExpanded: true,
        initialValue: choices.containsKey(value) ? value as String : null,
        decoration: InputDecoration(labelText: title),
        items: [
          for (final opt in choices.entries)
            DropdownMenuItem(
              value: opt.key,
              child: Text(opt.value, maxLines: 1, overflow: TextOverflow.ellipsis),
            ),
        ],
        onChanged: (next) => setState(() => _set(key, next)),
        validator: (v) => info.enabled && required && v == null ? s.t('extensions.required') : null,
      );
    }
    if (secret && info.secretKeys.contains(key) && !_editing.contains(key)) {
      final cleared = _changed.containsKey(key);
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(title, style: SettingsStyle.text(13, weight: FontWeight.w500)),
          Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 6,
            children: [
              Text(
                s.t(cleared ? 'extensions.clearing' : 'extensions.stored'),
                style: SettingsStyle.text(13, color: cleared ? PB.warn : PB.success),
              ),
              TextButton(
                onPressed: () => setState(() {
                  _changed.remove(key);
                  _editing.add(key);
                  _mark();
                }),
                child: Text(s.t('extensions.replace')),
              ),
              TextButton(
                onPressed: () => setState(() {
                  if (cleared) {
                    _changed.remove(key);
                    _mark();
                  } else {
                    _set(key, null);
                  }
                }),
                child: Text(s.t(cleared ? 'extensions.keep' : 'extensions.clear')),
              ),
            ],
          ),
        ],
      );
    }
    final controller = _field(key);
    return TextFormField(
      key: id,
      controller: controller,
      obscureText: secret,
      autocorrect: !secret,
      enableSuggestions: !secret,
      keyboardType: type == 'number' ? const TextInputType.numberWithOptions(decimal: true, signed: true) : null,
      decoration: InputDecoration(
        labelText: title,
        hintText: secret ? s.t('extensions.secret') : null,
        suffixIcon: folder
            ? IconButton(
                tooltip: s.t('extensions.browse'),
                icon: const Icon(LucideIcons.folderOpen, size: 17),
                onPressed: () => _folder(key, controller),
              )
            : _editing.contains(key)
            ? IconButton(
                tooltip: s.t('extensions.keep'),
                icon: const Icon(LucideIcons.undo2, size: 17),
                onPressed: () => setState(() {
                  controller.clear();
                  _editing.remove(key);
                  _changed.remove(key);
                  _mark();
                }),
              )
            : null,
      ),
      onChanged: (v) {
        if (secret && v.isEmpty) {
          _changed.remove(key);
          _mark();
          return;
        }
        _set(
          key,
          v.isEmpty
              ? null
              : type == 'number'
              ? num.tryParse(v) ?? v
              : v,
        );
      },
      validator: (v) {
        if (v == null || v.trim().isEmpty) {
          return info.enabled && required && !info.secretKeys.contains(key) ? s.t('extensions.required') : null;
        }
        if (type == 'number' && num.tryParse(v)?.isFinite != true) return s.t('extensions.needNumber');
        return null;
      },
    );
  }

  Future<void> _folder(String key, TextEditingController controller) async {
    final epoch = widget.controller.epoch;
    try {
      final path = await pickFolder();
      if (!mounted || path == null || epoch != widget.controller.epoch) return;
      controller.text = path;
      _set(key, path);
    } catch (e) {
      if (mounted && epoch == widget.controller.epoch)
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(extensionError(context, e))));
    }
  }
}
