import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../desktop_shortcuts.dart';
import '../connections_controller.dart';
import '../platform.dart';
import '../native.dart';
import '../notify.dart';
import '../scope.dart';
import '../theme.dart';
import '../l10n/l10n.dart';
import '../widgets/settings_appearance.dart';
import '../widgets/settings_form_actions.dart';
import '../widgets/settings_layout.dart';
import '../widgets/settings_navigation.dart';
import '../widgets/settings_devices.dart';
import '../widgets/settings_pairing_panel.dart';
import '../widgets/settings_panel.dart';
import '../widgets/settings_style.dart';
import '../widgets/toast.dart';
import '../widgets/decision_section.dart';
import '../widgets/group_limits_section.dart';
import '../widgets/user_name_section.dart';
import '../widgets/model_group_editor.dart';
import '../widgets/privacy_section.dart';
import '../widgets/server_config_section.dart';
import '../widgets/log_section.dart';
import '../widgets/mcp_section.dart';
import '../widgets/extensions_section.dart';
import '../widgets/lessons_section.dart';
import '../widgets/desktop_approval_section.dart';
import '../widgets/grants_section.dart';
import '../widgets/skills_library.dart';
import '../widgets/sites_section.dart';
import '../app_state.dart';
import '../widgets/mobile_connect_section.dart';
import '../widgets/update_prompt.dart';

/// 设置页。
///
/// 宿主端提供手机配对码，手机端管理当前连接。
class SettingsScreen extends StatefulWidget {
  const SettingsScreen({super.key, this.extensionId});
  final String? extensionId;

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  late SettingsPage _page = widget.extensionId == null ? SettingsPage.connect : SettingsPage.extensions;
  final _last = <SettingsGroup, SettingsPage>{};
  final _shortcutFocus = FocusNode();
  bool _dirty = false;
  final _pending = <SettingsPage>{};
  late final _connections = ConnectionsController(
    apiProvider: () => mounted ? AppScope.read(context).api : null,
  );

  @override
  void dispose() {
    _shortcutFocus.dispose();
    _connections.dispose();
    super.dispose();
  }

  Object? _client = Object();

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final next = AppScope.of(context).api;
    if (!_page.visible(context)) {
      _page = SettingsPage.connect;
      _last.remove(SettingsGroup.apps);
      _dirty = false;
    }
    if (identical(next, _client)) return;
    _client = next;
    _pending.clear();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && identical(next, _client)) _refresh(SettingsPage.connect, initial: true);
    });
  }

  Future<bool> _leave() async {
    if (!_dirty) return true;
    final s = L10n.s(context);
    return confirmSettingsAction(
      context,
      title: s.t('model.discardTitle'),
      body: s.t('settings.unsaved'),
      action: s.t('model.discard'),
      cancel: s.t('model.keepEditing'),
    );
  }

  Future<void> _select(SettingsPage next) async {
    if (!next.visible(context) || next == _page || (_dirty && !await _leave()) || !mounted) return;
    _shortcutFocus.requestFocus();
    setState(() {
      _last[next.group] = next;
      _page = next;
      _dirty = false;
    });
  }

  Future<void> _search() async {
    final target = await showDialog<SettingsPage>(
      context: context,
      builder: (_) => const SettingsSearchDialog(),
    );
    if (target != null && mounted) await _select(target);
  }

  Future<void> _refresh(SettingsPage page, {bool initial = false}) async {
    final request = page == SettingsPage.devices ? SettingsPage.connect : page;
    if (_pending.contains(request) || (!initial && page != _page)) return;
    setState(() => _pending.add(request));
    final app = AppScope.read(context);
    final client = app.api;
    try {
      await switch (page) {
        SettingsPage.connect || SettingsPage.devices => app.loadPairingInfo(),
        SettingsPage.skills => app.loadSkills(),
        SettingsPage.lessons => app.loadLessons(),
        SettingsPage.extensions => app.extensions.refresh(),
        SettingsPage.mcp => _connections.load(),
        SettingsPage.sites => app.loadSites(),
        SettingsPage.approvals ||
        SettingsPage.privacy => app.loadDesktopSettings(),
        SettingsPage.grants => app.loadGrants(),
        SettingsPage.audit => app.loadGrantAudit(),
        _ => app.refresh(),
      };
      if (!mounted || initial || page != _page || client != app.api) return;
      final devices = page == SettingsPage.devices;
      if (request == SettingsPage.connect &&
          (client == null || (devices ? app.devicesLoadFailed : app.pairingLoadFailed))) {
        toast(
          context,
          L10n.s(context).t(devices ? 'settings.devices.failed' : 'settings.connect.refreshFailed'),
          kind: ToastKind.error,
        );
      }
    } finally {
      if (mounted && identical(client, _client)) setState(() => _pending.remove(request));
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final active = _page;
    final busy =
        _pending.contains(
          active == SettingsPage.devices ? SettingsPage.connect : active,
        ) ||
        (active == SettingsPage.audit && app.grantAuditLoading);
    void edited(bool value) {
      if (mounted && active == _page && _dirty != value)
        setState(() => _dirty = value);
    }

    return PopScope<void>(
      canPop: !_dirty,
      onPopInvokedWithResult: (didPop, _) async {
        if (!didPop && _dirty && await _leave() && context.mounted)
          Navigator.pop(context);
      },
      child: CallbackShortcuts(
        bindings: {withModifier(LogicalKeyboardKey.keyK): _search},
        child: Focus(
          focusNode: _shortcutFocus,
          autofocus: true,
          child: SettingsLayout(
            page: _page,
            select: _select,
            selectGroup: (group) => _select(_last[group]?.visible(context) == true
                ? _last[group]! : group.pages.firstWhere((p) => p.visible(context))),
            openSearch: _search,
            refresh: switch (active) {
              SettingsPage.advanced => null,
              SettingsPage.connect when !isHostPlatform || app.api == null || app.pairing != null || app.pairingLoadFailed => null,
              _ => IconButton(
                tooltip: L10n.s(context).t('common.refresh'),
                onPressed: busy ? null : () => _refresh(active),
                icon: busy
                    ? const SizedBox.square(
                        dimension: 15,
                        child: CircularProgressIndicator(strokeWidth: 1.8),
                      )
                    : const Icon(LucideIcons.refreshCw, size: 16),
              ),
            },
            sections: switch (_page) {
              SettingsPage.connect => _connectTab(busy),
              SettingsPage.devices => const [SettingsDevices()],
              SettingsPage.overview => [
                if (isHostPlatform) const ServerConfigSection(),
                const LogSection(),
                UserNameSection(onDirty: edited),
              ],
              SettingsPage.models => const [ModelGroupsSection()],
              SettingsPage.limits => [GroupLimitsSection(onDirty: edited)],
              SettingsPage.decision => [DecisionSection(onDirty: edited)],
              SettingsPage.info => [_serverInfo],
              SettingsPage.skills => const [SkillsLibrarySection()],
              SettingsPage.lessons => const [LessonsSection()],
              SettingsPage.extensions => [ExtensionsSection(initialId: widget.extensionId, onDirty: edited)],
              SettingsPage.mcp => [McpSection(controller: _connections)],
              SettingsPage.sites => const [SitesSection()],
              SettingsPage.approvals => const [DesktopApprovalSection()],
              SettingsPage.privacy => const [PrivacySection()],
              SettingsPage.grants => const [GrantsSection()],
              SettingsPage.audit => const [GrantAuditSection()],
              SettingsPage.advanced => _advancedTab,
            },
          ),
        ),
      ),
    );
  }

  List<Widget> _connectTab(bool busy) {
    final state = AppScope.read(context);
    final pairing = state.pairing;
    // ★ 手机配对后也可能收到 pairing，仍须显示换机入口，不能展示宿主配对码。
    if (!isHostPlatform) return const [MobileConnectSection()];
    if (pairing != null || state.pairingLoadFailed || state.api == null) {
      return [
        SettingsPairingPanel(
          pairing: pairing ?? const {},
          base: state.serverUrl ?? '',
          onRefresh: () => _refresh(SettingsPage.connect),
          refreshing: busy,
        ),
      ];
    }
    return [
      SettingsPanel(
        child: SettingsHeading(
          icon: LucideIcons.keyRound,
          title: L10n.s(context).t('settings.connect.title'),
          subtitle: L10n.s(context).t(
            busy
                ? 'settings.connect.codeRefreshing'
                : 'settings.connect.fixedTokenHint',
          ),
        ),
      ),
    ];
  }

  Widget get _serverInfo {
    final s = L10n.s(context);
    final state = AppScope.read(context);
    final info = state.serverInfo;
    return SettingsPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingsHeading(
            icon: LucideIcons.server,
            title: s.t('settings.info'),
            actions: [_UpdateRow(state: state)],
          ),
          const SizedBox(height: 14),
          _InfoRow(
            s.t('settings.server.mode'),
            state.localMode
                ? s.t('settings.server.modeLocal')
                : s.t('settings.server.modeRemote'),
          ),
          _InfoRow(s.t('settings.server.address'), state.serverUrl ?? '-'),
          _InfoRow(s.t('settings.server.hostname'), info?.hostname ?? '-'),
          _InfoRow(s.t('settings.server.model'), info?.model ?? '-'),
          _InfoRow(s.t('settings.server.tools'), info?.tools.join(', ') ?? '-'),
          _InfoRow(s.t('settings.server.workspace'), info?.workspace ?? '-'),
          // ★ 数据目录要显式给用户看：房间/会话/上传/附件都在这儿。
          //   它不能跟着安装目录跑，否则换个安装位置就变成“数据没了”。
          _InfoRow(s.t('settings.server.dataDir'), info?.dataDir ?? '-'),
          _InfoRow(s.t('settings.server.version'), info?.version ?? '-'),
          _InfoRow(s.t('settings.server.deviceName'), state.deviceName),
        ],
      ),
    );
  }

  List<Widget> get _advancedTab {
    final s = L10n.s(context);
    final state = AppScope.read(context);
    return [
      const SettingsAppearance(),
      // 「后台通知」是手机专属（前台服务 + 电池白名单），桌面端不显示
      if (isMobilePlatform)
        SettingsPanel(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SettingsHeading(
                icon: LucideIcons.bellRing,
                title: s.t('settings.notify.title'),
                subtitle: s.t('settings.notify.subtitle'),
              ),
              const SizedBox(height: 14),
              Text(
                s.t('settings.notify.hint'),
                style: Theme.of(context).textTheme.bodySmall
                    ?.copyWith(color: PB.textTertiary),
              ),
              const SizedBox(height: 14),
              SizedBox(
                width: double.infinity,
                child: OutlinedButton.icon(
                  onPressed: () async {
                    await Notifier.init();
                    await Notifier.show(
                      title: s.t('settings.notify.testTitle'),
                      body: s.t('settings.notify.testBody'),
                      roomId: null,
                    );
                  },
                  icon: const Icon(LucideIcons.bellRing, size: 16),
                  label: Text(s.t('settings.notify.testButton')),
                ),
              ),
              const SizedBox(height: 8),
              SizedBox(
                width: double.infinity,
                child: OutlinedButton.icon(
                  onPressed: () => Native.requestIgnoreBatteryOptimizations(),
                  icon: const Icon(LucideIcons.batteryCharging, size: 16),
                  label: Text(s.t('settings.notify.batteryButton')),
                ),
              ),
              const SizedBox(height: 10),
              Text(
                s.t('settings.notify.romHint'),
                style: TextStyle(
                  fontSize: PB.fsXxs,
                  color: PB.textQuaternary,
                  height: 1.5,
                ),
              ),
            ],
          ),
        ),
      SettingsPanel(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              s.t('settings.advanced.session'),
              style: Theme.of(context).textTheme.titleMedium,
            ),
            const SizedBox(height: 4),
            if (isHostPlatform) ...[
              SettingsFormRow(
                title: s.t('settings.actions.reconnectLocal'),
                subtitle: s.tf('settings.actions.reconnectLocalSubtitle', {
                  'port': state.effectivePort,
                }),
                control: SettingsAction(
                  icon: LucideIcons.refreshCw,
                  label: s.t('settings.session.reconnect'),
                  onPressed: () => state.connectLocal(),
                ),
              ),
              const Divider(),
            ],
            SettingsFormRow(
              title: s.t(
                isHostPlatform
                    ? 'settings.actions.switchServer'
                    : 'settings.actions.repair',
              ),
              subtitle: s.t('settings.reconnectBody'),
              control: OutlinedButton.icon(
                icon: const Icon(LucideIcons.unlink, size: 15),
                label: Text(
                  s.t(
                    isHostPlatform
                        ? 'settings.session.switch'
                        : 'settings.session.disconnect',
                  ),
                ),
                style: OutlinedButton.styleFrom(
                  foregroundColor: PB.danger,
                  side: BorderSide(color: PB.danger.withValues(alpha: .4)),
                ),
                onPressed: () async {
                  final confirmed = await confirmSettingsAction(
                    context,
                    title: s.t('settings.reconnectConfirm'),
                    body: s.t('settings.reconnectBody'),
                    action: s.t('common.confirm'),
                  );
                  if (!confirmed || !mounted) return;
                  await state.signOut();
                  if (mounted) Navigator.pop(context);
                },
              ),
            ),
          ],
        ),
      ),
    ];
  }
}

/// 设置页里的"检查更新"一行。
///
/// 为什么手动入口有必要：启动时那次检查是静默的（失败不报错、点了"以后再说"就不再问），
/// 用户想主动确认一下有没有新版本时，得有个地方点。
class _UpdateRow extends StatefulWidget {
  const _UpdateRow({required this.state});

  final AppState state;

  @override
  State<_UpdateRow> createState() => _UpdateRowState();
}

class _UpdateRowState extends State<_UpdateRow> {
  bool _checking = false;

  Future<void> _check() async {
    if (_checking) return;
    final s = L10n.s(context);
    setState(() => _checking = true);
    final info = await widget.state.checkUpdate(force: true);
    if (!mounted) return;
    setState(() => _checking = false);

    if (info == null) {
      toast(context, s.t('settings.update.failed'));
      return;
    }
    if (!info.ok) {
      // 原样显示服务端给的原因（例如 HTTP 403、超时 8 秒）。
      // 以前统一说「服务端没连上或网络不通」，可实际失败经常是
      // GitHub API 限流 —— 用户看到「网络不通」会去查网络，白折腾。
      toast(
        context,
        info.reason.isEmpty ? s.t('settings.update.failed') : info.reason,
      );
      return;
    }
    if (!info.update) {
      toast(context, s.tf('settings.update.latest', {'version': info.current}));
      return;
    }
    // 有新版本：走与首页启动弹窗**完全相同**的那一套流程
    // （安全校验、取消语义、文案只有一处；这里不再自己拼一份）。
    if (!mounted) return;
    await runUpdatePromptFlow(
      context,
      info,
      onSkip: (version) => widget.state.skipUpdateVersion(version),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return OutlinedButton.icon(
      onPressed: _checking ? null : _check,
      icon: _checking
          ? const SizedBox(
              width: 12,
              height: 12,
              child: CircularProgressIndicator(strokeWidth: 1.6),
            )
          : const Icon(LucideIcons.download, size: 15),
      label: Text(
        _checking
            ? s.t('settings.update.checking')
            : s.t('settings.update.check'),
      ),
    );
  }
}

class _InfoRow extends StatelessWidget {
  const _InfoRow(this.label, this.value);
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) => SettingsProperty(
    label: label,
    child: SelectableText(value, style: PB.mono(SettingsStyle.text(13.5))),
  );
}
