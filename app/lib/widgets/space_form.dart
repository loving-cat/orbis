/// 新建空间和改名的对话框。提交失败时留着填好的内容，写出原因。
library;

import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../ime_guard.dart';
import '../l10n/l10n.dart';
import '../pick_folder.dart';
import '../scope.dart';
import '../space_actions.dart';
import '../spaces_controller.dart';
import '../theme.dart';
import 'model_picker_field.dart';
import 'settings_style.dart';

/// 建好了返回新空间，取消返回 null。点到外面不关，免得填的内容白丢。
Future<SpaceInfo?> showSpaceCreateDialog(BuildContext context) => showDialog<SpaceInfo>(
  context: context,
  barrierDismissible: false,
  builder: (context) => Theme(data: SettingsStyle.theme(context), child: const _CreateDialog()),
);

Future<void> showSpaceRenameDialog(BuildContext context, SpaceInfo space) => showDialog<void>(
  context: context,
  builder: (context) => Theme(data: SettingsStyle.theme(context), child: _RenameDialog(space)),
);

class _CreateDialog extends StatefulWidget {
  const _CreateDialog();

  @override
  State<_CreateDialog> createState() => _CreateDialogState();
}

class _CreateDialogState extends State<_CreateDialog> with SpaceActions {
  final _name = TextEditingController(), _model = TextEditingController(), _folder = TextEditingController();
  final _operation = OperationKey();
  bool _commands = false;

  @override
  void initState() {
    super.initState();
    // 现在的默认模型在模型组里就先填上。不在的话空间用不了，得另挑
    final state = AppScope.read(context), slug = state.serverInfo?.model;
    if (state.modelGroups.any((group) => group.enabled && group.models.any((model) => group.slugFor(model.id) == slug))) {
      _model.text = slug!;
    }
  }

  @override
  void dispose() {
    _name.dispose();
    _model.dispose();
    _folder.dispose();
    super.dispose();
  }

  bool get _ready => _name.text.trim().isNotEmpty && _model.text.trim().isNotEmpty;

  Future<void> _submit() async {
    if (!_ready) return;
    await run(() async {
      final input = SpaceInput(
        name: _name.text.trim(), defaultModel: _model.text.trim(), workspace: _folder.text.trim(), commands: _commands,
      );
      final space = await AppScope.read(context).spaces.create(_operation.of(jsonEncode(input.toJson())), input);
      if (mounted) Navigator.pop(context, space);
    });
  }

  Future<void> _pick() => run(() async {
    final path = await pickFolder();
    if (path != null && mounted) _folder.text = path;
  });

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return _FormFrame(
      title: s.t('spaces.create'),
      action: s.t(busy ? 'common.saving' : 'spaces.create'),
      failure: failure,
      busy: busy,
      onSubmit: _ready ? _submit : null,
      children: [
        _NameField(controller: _name, enabled: !busy, onChanged: () => setState(() {}), onSubmit: _submit),
        const SizedBox(height: 14),
        ModelPickerField(
          controller: _model, label: s.t('spaces.model'), enabled: !busy, onPicked: (_) => setState(() {}),
        ),
        const SizedBox(height: 14),
        TextField(
          controller: _folder,
          enabled: !busy,
          style: PB.mono(SettingsStyle.text(13)),
          decoration: InputDecoration(
            labelText: s.t('spaces.workspace.optional'),
            helperText: s.t('spaces.workspace.hint'),
            helperMaxLines: 3,
            suffixIcon: IconButton(
              tooltip: s.t('spaces.workspace.pick'), onPressed: _pick, icon: const Icon(LucideIcons.folderOpen, size: 17),
            ),
          ),
        ),
        const SizedBox(height: 6),
        SettingsToggleRow(
          title: s.t('spaces.commands'),
          subtitle: s.t('spaces.commands.hint'),
          value: _commands,
          onChanged: busy ? null : (on) => setState(() => _commands = on),
        ),
      ],
    );
  }
}

class _RenameDialog extends StatefulWidget {
  const _RenameDialog(this.space);
  final SpaceInfo space;

  @override
  State<_RenameDialog> createState() => _RenameDialogState();
}

class _RenameDialogState extends State<_RenameDialog> with SpaceActions {
  late final _name = TextEditingController(text: widget.space.name);

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  bool get _changed => _name.text.trim().isNotEmpty && _name.text.trim() != widget.space.name;

  Future<void> _submit() async {
    if (!_changed) return;
    await run(() async {
      await AppScope.read(context).spaces.rename(widget.space.id, _name.text.trim());
      if (mounted) Navigator.pop(context);
    });
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return _FormFrame(
      title: s.tf('spaces.rename.title', {'name': widget.space.name}),
      action: s.t(busy ? 'common.saving' : 'common.save'),
      failure: failure,
      busy: busy,
      onSubmit: _changed ? _submit : null,
      children: [_NameField(controller: _name, enabled: !busy, onChanged: () => setState(() {}), onSubmit: _submit)],
    );
  }
}

class _NameField extends StatelessWidget {
  const _NameField({required this.controller, required this.enabled, required this.onChanged, required this.onSubmit});
  final TextEditingController controller;
  final bool enabled;
  final VoidCallback onChanged;
  final Future<void> Function() onSubmit;

  @override
  Widget build(BuildContext context) => TextField(
    controller: controller,
    enabled: enabled,
    autofocus: true,
    onChanged: (_) => onChanged(),
    onSubmitted: submitUnlessComposing(controller, onSubmit),
    decoration: InputDecoration(
      labelText: L10n.s(context).t('spaces.name'), hintText: L10n.s(context).t('spaces.name.hint'),
    ),
  );
}

class _FormFrame extends StatelessWidget {
  const _FormFrame({
    required this.title, required this.action, required this.failure, required this.busy,
    required this.onSubmit, required this.children,
  });
  final String title, action, failure;
  final bool busy;
  final Future<void> Function()? onSubmit;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => AlertDialog(
    backgroundColor: SettingsStyle.background,
    title: Text(title, style: Theme.of(context).textTheme.titleLarge),
    scrollable: true,
    content: SizedBox(
      width: 480,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          const SizedBox(height: 6),
          ...children,
          if (failure.isNotEmpty) ...[
            const SizedBox(height: 12),
            Text(failure, style: SettingsStyle.text(12.5, color: PB.danger)),
          ],
        ],
      ),
    ),
    actions: [
      TextButton(onPressed: busy ? null : () => Navigator.pop(context), child: Text(L10n.s(context).t('common.cancel'))),
      FilledButton(onPressed: busy ? null : onSubmit, child: Text(action)),
    ],
  );
}
