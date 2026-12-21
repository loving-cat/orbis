import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../ime_guard.dart';
import '../l10n/l10n.dart';
import '../platform.dart';
import '../scope.dart';
import '../theme.dart';
import 'settings_panel.dart';
import 'settings_style.dart';
import 'toast.dart';

/// 设置里的「本机服务端」：查看并修改启动配置。
///
/// 默认全自动（定位 node、定位服务端、数据放在用户目录），
/// 每一项也可以手动指定；保存后自动重启服务端生效。
class ServerConfigSection extends StatelessWidget {
  const ServerConfigSection({super.key});

  @override
  Widget build(BuildContext context) {
    if (!isHostPlatform) return const SizedBox.shrink();
    final strings = L10n.s(context);
    final state = AppScope.of(context);

    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SettingsHeading(
            icon: LucideIcons.server,
            title: strings.t('servercfg.title'),
            subtitle: strings.t('settings.server.startup'),
            actions: [
              SettingsAction(
                onPressed: () => showServerConfigDialog(context),
                icon: LucideIcons.slidersHorizontal,
                label: strings.t('servercfg.edit'),
              ),
            ],
          ),
          Divider(height: 29, color: PB.borderTertiary),
          if (state.localMode && state.serverInfo?.hostname.isNotEmpty == true)
            _Row(
              strings.t('settings.server.hostname'),
              state.serverInfo!.hostname,
            ),
          _Row(strings.t('settings.server.portLabel'), '${state.serverPort}'),
          // ★ 偏好端口被占用时桌面端会自动换端口。正常情况下不重复显示，
          // 排查时仍要能看到与偏好值不同的实际端口。
          if (state.activePort != null && state.activePort != state.serverPort)
            _Row(strings.t('servercfg.actualPort'), '${state.activePort}'),
          _Row(
            strings.t('servercfg.dataDir'),
            state.serverDataDir,
            fallback: strings.t('settings.server.defaultData'),
            note: strings.t('settings.server.folderNote'),
          ),
          _Row(
            strings.t('servercfg.entry'),
            state.serverEntryPath,
            fallback: strings.t('settings.server.defaultEntry'),
          ),
          _Row(
            strings.t('settings.server.runtimeLabel'),
            state.serverNodePath,
            fallback: strings.t('settings.server.defaultNode'),
          ),
        ],
      ),
    );
  }
}

/// 打开本机服务端启动配置，保存后重启服务端并显示实际结果。
Future<void> showServerConfigDialog(BuildContext context) async {
  final state = AppScope.read(context);
  final result = await showDialog<_ServerConfig>(
    context: context,
    builder: (ctx) => Theme(
      data: SettingsStyle.theme(ctx),
      child: _ServerConfigDialog(
        port: state.serverPort,
        dataDir: state.serverDataDir,
        entryPath: state.serverEntryPath,
        nodePath: state.serverNodePath,
      ),
    ),
  );
  if (result == null || !context.mounted) return;
  await state.applyServerSettings(
    dataDir: result.dataDir,
    port: result.port,
    entryPath: result.entryPath,
    nodePath: result.nodePath,
  );
  if (!context.mounted) return;
  final problem = state.serverProblem;
  toast(context, problem ?? L10n.s(context).t('servercfg.savedRestarted'));
}

class _Row extends StatelessWidget {
  const _Row(this.label, this.value, {this.fallback, this.note});
  final String label;
  final String value;
  final String? fallback;
  final String? note;

  @override
  Widget build(BuildContext context) {
    final automatic = value.isEmpty && fallback != null;
    final style = SettingsStyle.text(13.5);
    final text = SelectableText(
      automatic ? fallback! : value,
      style: automatic ? style : PB.mono(style),
    );
    return SettingsProperty(
      vertical: 12,
      label: label,
      description: note,
      child: automatic
          ? Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              spacing: 10,
              runSpacing: 4,
              children: [
                text,
                Text(
                  L10n.s(context).t('settings.server.auto'),
                  style: SettingsStyle.text(12, color: SettingsStyle.secondary),
                ),
              ],
            )
          : text,
    );
  }
}

class _ServerConfig {
  const _ServerConfig({
    required this.port,
    required this.dataDir,
    required this.entryPath,
    required this.nodePath,
  });
  final int port;
  final String dataDir;
  final String entryPath;
  final String nodePath;
}

class _ServerConfigDialog extends StatefulWidget {
  const _ServerConfigDialog({
    required this.port,
    required this.dataDir,
    required this.entryPath,
    required this.nodePath,
  });

  final int port;
  final String dataDir;
  final String entryPath;
  final String nodePath;

  @override
  State<_ServerConfigDialog> createState() => _ServerConfigDialogState();
}

class _ServerConfigDialogState extends State<_ServerConfigDialog> {
  late final TextEditingController _port = TextEditingController(
    text: '${widget.port}',
  );
  late final TextEditingController _dataDir = TextEditingController(
    text: widget.dataDir,
  );
  late final TextEditingController _entry = TextEditingController(
    text: widget.entryPath,
  );
  late final TextEditingController _node = TextEditingController(
    text: widget.nodePath,
  );
  String? _error;

  @override
  void dispose() {
    _port.dispose();
    _dataDir.dispose();
    _entry.dispose();
    _node.dispose();
    super.dispose();
  }

  void _submit() {
    final port = int.tryParse(_port.text.trim());
    if (port == null || port < 1 || port > 65535) {
      setState(() => _error = L10n.s(context).t('servercfg.portInvalid'));
      return;
    }
    Navigator.of(context).pop(
      _ServerConfig(
        port: port,
        dataDir: _dataDir.text.trim(),
        entryPath: _entry.text.trim(),
        nodePath: _node.text.trim(),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final strings = L10n.s(context);
    return AlertDialog(
      backgroundColor: SettingsStyle.background,
      title: Text(
        strings.t('servercfg.dialogTitle'),
        style: Theme.of(context).textTheme.titleLarge,
      ),
      content: SizedBox(
        width: 520,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                strings.t('servercfg.dialogIntro'),
                style: TextStyle(
                  fontSize: PB.fsSm,
                  color: PB.textQuaternary,
                  height: 1.6,
                ),
              ),
              const SizedBox(height: 14),
              // ★ 端口框回车 = 点保存。
              //
              //   走 submitUnlessComposing：中文输入法组词时按回车是
              //   "选候选词"，不是提交 —— 直接接 onSubmitted 会吃掉半截
              //   端口号然后弹"端口无效"。
              _field(
                _port,
                strings.t('servercfg.port'),
                '8787',
                onSubmitted: submitUnlessComposing(_port, _submit),
              ),
              _field(
                _entry,
                strings.t('servercfg.entryLabel'),
                strings.t('servercfg.autoFind'),
              ),
              _field(
                _node,
                strings.t('servercfg.nodePath'),
                strings.t('servercfg.autoFind'),
              ),
              _field(
                _dataDir,
                strings.t('servercfg.dataDir'),
                strings.t('servercfg.dataDirHint'),
              ),
              if (_error != null) ...[
                const SizedBox(height: 8),
                Text(
                  _error!,
                  style: TextStyle(fontSize: PB.fsBase, color: PB.danger),
                ),
              ],
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(strings.t('common.cancel')),
        ),
        FilledButton(
          onPressed: _submit,
          child: Text(strings.t('servercfg.saveRestart')),
        ),
      ],
    );
  }

  Widget _field(
    TextEditingController c,
    String label,
    String hint, {
    ValueChanged<String>? onSubmitted,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            label,
            style: TextStyle(fontSize: PB.fsBase, color: PB.textTertiary),
          ),
          const SizedBox(height: 6),
          TextField(
            controller: c,
            onSubmitted: onSubmitted,
            textInputAction: onSubmitted == null ? null : TextInputAction.done,
            style: const TextStyle(
              fontFamily: PB.monoFamily,
              fontFamilyFallback: PB.monoFallback,
              fontSize: PB.fsBase,
            ),
            decoration: InputDecoration(
              hintText: hint,
              hintStyle: TextStyle(
                fontSize: PB.fsBase,
                color: PB.textQuaternary,
              ),
              isDense: true,
              filled: true,
              fillColor: SettingsStyle.field,
              border: OutlineInputBorder(
                borderRadius: BorderRadius.circular(PB.rLg),
                borderSide: BorderSide(color: PB.borderTertiary),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
