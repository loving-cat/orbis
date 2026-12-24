/// 共享的权限说明、确认窗口和安装流程。在重新确认时始终复用本次服务端返回的指纹。
library;

import 'dart:isolate';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../api.dart';
import '../extensions_controller.dart';
import '../l10n/l10n.dart';
import '../theme.dart';
import 'settings_style.dart';

String extensionError(BuildContext context, Object e) =>
    e is ApiException ? e.message : L10n.s(context).t('extensions.failed');

bool powerful(ExtensionInfo item) => item.permissions.any((p) => p == 'files' || p == 'processes');

class ExtensionStatus extends StatelessWidget {
  const ExtensionStatus(this.info, {super.key});
  final ExtensionInfo info;
  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final color = switch (info.state) {
      'error' => PB.danger,
      'running' => PB.success,
      'attention' => PB.warn,
      'starting' => PB.link,
      _ => SettingsStyle.secondary,
    };
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(shape: BoxShape.circle, color: color),
        ),
        const SizedBox(width: 6),
        Flexible(
          child: Text(s.t('extensions.${info.state}'), style: SettingsStyle.text(12, color: color)),
        ),
      ],
    );
  }
}

String extensionReason(AppStrings s, ExtensionInfo item) => switch (item.state) {
  'error' => item.reason.isNotEmpty ? item.reason : s.t('extensions.damaged'),
  'attention' => item.attention,
  _ => '',
};

String permissionLabel(AppStrings s, String key) => switch (key) {
  'files' || 'tasks' || 'processes' || 'workspace' => s.t('extensions.$key'),
  _ => key,
};

String extensionLabel(String key, Map spec) =>
    spec['title'] is String && (spec['title'] as String).trim().isNotEmpty ? spec['title'] as String : key;

// 确认窗口独立于设置页的树，服务端切换时要及时撤下旧内容，不能让旧按钮请求新服务。
Future<T?> extensionDialog<T>(BuildContext context, ExtensionsController controller, WidgetBuilder builder) {
  final epoch = controller.epoch;
  return showDialog<T>(
    context: context,
    builder: (ctx) => ListenableBuilder(
      listenable: controller,
      builder: (ctx, _) {
        if (controller.epoch == epoch && controller.supported) return builder(ctx);
        final route = ModalRoute.of(ctx);
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (ctx.mounted && route?.isActive == true) Navigator.of(ctx).removeRoute(route!);
        });
        return const SizedBox.shrink();
      },
    ),
  );
}

Future<bool> confirmExtension(
  BuildContext context,
  ExtensionsController controller, {
  required String title,
  required Widget content,
  required String confirm,
  bool danger = false,
}) async {
  final s = L10n.s(context);
  return await extensionDialog<bool>(
        context,
        controller,
        (ctx) => AlertDialog(
          scrollable: true,
          title: Text(title),
          content: SizedBox(width: 415, child: content),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(s.t('common.cancel'))),
            FilledButton(
              key: const ValueKey('ext.confirm'),
              style: danger
                  ? FilledButton.styleFrom(backgroundColor: PB.danger, foregroundColor: Colors.white)
                  : null,
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(confirm),
            ),
          ],
        ),
      ) ??
      false;
}

/// file_picker 8 的 Windows 目录选择是同步 COM 调用，等用户时不能占用 UI isolate。
/// 只传已注册的选择器方法，其他平台仍由主 isolate 调用平台通道。
Future<String?> pickExtensionFolder() {
  final pick = FilePicker.platform.getDirectoryPath;
  if (!kIsWeb && defaultTargetPlatform == TargetPlatform.windows) {
    return Isolate.run(pick);
  }
  return pick();
}

Future<String?> pickExtensionSource(bool zip) async {
  if (!zip) return pickExtensionFolder();
  final picked = await FilePicker.platform.pickFiles(type: FileType.custom, allowedExtensions: ['zip']);
  return picked?.files.firstOrNull?.path;
}

Future<ExtensionInfo?> installExtension(
  BuildContext context,
  ExtensionsController controller, {
  ExtensionInfo? current,
  bool? zip,
}) async {
  final epoch = controller.epoch;
  final path = zip == null ? current?.sourcePath : await pickExtensionSource(zip);
  if (path == null || path.isEmpty) return null;
  String? confirm;
  var id = current?.id;
  while (context.mounted && controller.epoch == epoch && controller.canManage) {
    try {
      return await controller.install(path, expect: id, confirm: confirm);
    } on ExtensionConfirmation catch (e) {
      if (!context.mounted || controller.epoch != epoch) return null;
      final manifest = e.manifest;
      final candidate = manifest['id'];
      if (candidate is! String || !validExtensionId(candidate) || (id != null && id != candidate)) {
        throw const FormatException();
      }
      id = candidate;
      final before = controller.find(id) ?? current;
      if (before == null || confirm == e.fingerprint) throw const FormatException();
      final updated = ExtensionInfo.fromJson({'id': id, 'manifest': manifest});
      final s = L10n.s(context);
      final ok = await confirmExtension(
        context,
        controller,
        title: s.tf('extensions.confirmUpdate', {'name': before.name}),
        content: _ChangedAccess(before, updated),
        confirm: s.t('extensions.applyUpdate'),
        danger: powerful(updated),
      );
      if (!ok) return null;
      confirm = e.fingerprint;
    }
  }
  return null;
}

class _ChangedAccess extends StatelessWidget {
  const _ChangedAccess(this.before, this.after);
  final ExtensionInfo before, after;
  Map<String, String> _access(AppStrings s, ExtensionInfo e) {
    final lines = <String, String>{};
    final publisher = e.manifest['publisher'];
    if (publisher is String && publisher.isNotEmpty)
      lines['publisher'] = '${s.t('extensions.publisher')} · $publisher';
    for (final key in e.permissions) {
      lines['permissions/$key'] = permissionLabel(s, key);
    }
    for (final group in ['tools', 'actions', 'settings']) {
      final specs = group == 'tools'
          ? e.tools
          : group == 'actions'
          ? e.actions
          : e.settingSpecs;
      for (final entry in specs.entries) {
        final item = entry.value;
        final directory = item['type'] == 'folder';
        final secret = item['secret'] == true;
        if (group == 'settings' && !directory && !secret) continue;
        final kind = directory
            ? 'folderAccess'
            : secret
            ? 'credential'
            : group;
        final label = extensionLabel(entry.key, item);
        final effect = switch (item['effect']) {
          'outbound' => 'effectOutbound',
          'write' => 'effectWrite',
          'read' => 'effectRead',
          _ => null,
        };
        lines['$kind/${entry.key}'] = [
          s.t('extensions.$kind'),
          label,
          '(${entry.key})',
          if (directory) s.tf(item['write'] == true ? 'extensions.write' : 'extensions.read', {'name': label}),
          if (item['required'] == true) s.t('extensions.required'),
          if (effect != null) s.t('extensions.$effect'),
          if (item['timeoutSec'] is int) s.tf('extensions.timeout', {'n': item['timeoutSec']}),
        ].join(' · ');
      }
    }
    return lines;
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final old = _access(s, before), next = _access(s, after);
    final added = next.keys.where((k) => !old.containsKey(k));
    final removed = old.keys.where((k) => !next.containsKey(k));
    final changed = next.keys.where((k) => old.containsKey(k) && next[k] != old[k]);
    final groups = {
      'added': added.map((k) => next[k]!),
      'deleted': removed.map((k) => old[k]!),
      'changed': changed.map((k) => '${old[k]} → ${next[k]}'),
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (mapEquals(old, next)) Text(s.t('extensions.reordered')),
        for (final group in groups.entries)
          if (group.value.isNotEmpty) ...[
            Text(s.t('extensions.${group.key}'), style: SettingsStyle.text(13, weight: FontWeight.w600)),
            const SizedBox(height: 5),
            for (final line in group.value) Padding(padding: const EdgeInsets.only(bottom: 6), child: Text(line)),
            const SizedBox(height: 7),
          ],
        if (powerful(after))
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Icon(LucideIcons.triangleAlert, color: PB.warn, size: 17),
              const SizedBox(width: 8),
              Expanded(
                child: Text(s.t('extensions.danger'), style: SettingsStyle.text(13, color: PB.warn)),
              ),
            ],
          ),
      ],
    );
  }
}

class ExtensionFacts extends StatelessWidget {
  const ExtensionFacts(this.info, {super.key});
  final ExtensionInfo info;

  Widget _line(String label, String text, {bool warn = false, String? note}) {
    final name = Text(label, style: SettingsStyle.text(13.5, weight: FontWeight.w600));
    final value = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(text, style: SettingsStyle.text(13, color: warn ? PB.warn : SettingsStyle.secondary, height: 1.6)),
        if (note != null)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Text(note, style: SettingsStyle.text(12, color: SettingsStyle.secondary)),
          ),
      ],
    );
    return Padding(
      padding: const EdgeInsets.only(top: 15),
      child: LayoutBuilder(
        builder: (context, box) => box.maxWidth < 470
            ? Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [name, const SizedBox(height: 4), value],
              )
            : Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(width: 125, child: name),
                  Expanded(child: value),
                ],
              ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    String labels(Map<String, Map<String, dynamic>> entries) =>
        entries.entries.map((e) => extensionLabel(e.key, e.value)).join(' · ');
    final permissions = [
      for (final key in info.permissions) permissionLabel(s, key),
      for (final e in info.settingSpecs.entries)
        if (e.value['type'] == 'folder')
          s.tf(e.value['write'] == true ? 'extensions.write' : 'extensions.read', {
            'name': extensionLabel(e.key, e.value),
          }),
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (info.description.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Text(info.description, style: SettingsStyle.text(13, color: SettingsStyle.secondary)),
          ),
        const Padding(padding: EdgeInsets.only(top: 14), child: Divider(height: 1)),
        if (info.tools.isNotEmpty) _line(s.t('extensions.tools'), labels(info.tools)),
        if (info.actions.isNotEmpty) _line(s.t('extensions.actions'), labels(info.actions)),
        _line(
          s.t('extensions.permissions'),
          [if (permissions.isEmpty) s.t('extensions.sandbox'), ...permissions].join('\n'),
          warn: powerful(info),
          note: s.t('extensions.network'),
        ),
        if (info.toolTokens > 0) _line(s.t('extensions.tokens'), s.tf('extensions.usage', {'n': info.toolTokens})),
      ],
    );
  }
}
