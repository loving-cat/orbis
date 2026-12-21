import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../platform.dart';
import '../native.dart';
import '../notify.dart';
import '../scope.dart';
import '../theme.dart';
import '../l10n/l10n.dart';
import '../widgets/language_card.dart';
import '../widgets/settings_layout.dart';
import '../widgets/settings_pairing_panel.dart';
import '../widgets/settings_panel.dart';
import '../widgets/toast.dart';
import '../widgets/decision_section.dart';
import '../widgets/group_limits_section.dart';
import '../widgets/user_name_section.dart';
import '../widgets/model_group_editor.dart';
import '../widgets/server_config_section.dart';
import '../widgets/log_section.dart';
import '../widgets/mcp_section.dart';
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
  const SettingsScreen({super.key});

  @override
  State<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends State<SettingsScreen> {
  int _tab = 0;

  /// 标签图标与文案 key，顺序与 _SettingsScreenState._tab 一致。
  static const _items = <SettingsDestination>[
    (icon: LucideIcons.smartphone, labelKey: 'settings.tab.connect'),
    (icon: LucideIcons.server, labelKey: 'settings.tab.server'),
    (icon: LucideIcons.sparkles, labelKey: 'settings.tab.skills'),
    (icon: LucideIcons.plug, labelKey: 'settings.tab.sites'),
    (icon: LucideIcons.shieldCheck, labelKey: 'settings.tab.system'),
    (icon: LucideIcons.slidersHorizontal, labelKey: 'settings.tab.advanced'),
  ];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) AppScope.read(context).loadPairingInfo();
    });
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final s = L10n.s(context);
    return SettingsLayout(
      items: _items,
      index: _tab,
      onChanged: (i) => setState(() => _tab = i),
      refresh: () {
        state.loadPairingInfo();
        state.refresh();
      },
      summary: s.t(switch (_tab) {
        0 =>
          isHostPlatform
              ? 'settings.connect.subtitleHost'
              : 'settings.connect.subtitleRemote',
        1 => 'settings.server.summary',
        2 => 'settings.skills.summary',
        3 => 'settings.sites.summary',
        4 => 'settings.system.summary',
        _ =>
          isMobilePlatform
              ? 'settings.advanced.mobileSummary'
              : 'settings.advanced.summary',
      }),
      sections: switch (_tab) {
        0 => _connectTab,
        1 => _serverTab,
        2 => const [SkillsLibrarySection(), LessonsSection()],
        // 网站集成和 MCP 同属应用连接。系统只展示权限和审计。
        3 => const [McpSection(), SitesSection()],
        4 => const [
          DesktopApprovalSection(),
          GrantsSection(),
          GrantAuditSection(),
        ],
        _ => _advancedTab,
      },
    );
  }

  List<Widget> get _connectTab {
    final state = AppScope.read(context);
    final pairing = state.pairing;
    // ★ 手机配对后也可能收到 pairing，仍须显示换机入口，不能展示宿主配对码。
    if (!isHostPlatform) return const [MobileConnectSection()];
    if (pairing != null) {
      return [
        SettingsPairingPanel(pairing: pairing, base: state.serverUrl ?? ''),
      ];
    }
    return [
      SettingsPanel(
        child: SettingsHeading(
          icon: LucideIcons.keyRound,
          title: L10n.s(context).t('settings.connect.title'),
          subtitle: L10n.s(context).t('settings.connect.fixedTokenHint'),
        ),
      ),
    ];
  }

  List<Widget> get _serverTab {
    final s = L10n.s(context);
    final state = AppScope.read(context);
    final info = state.serverInfo;
    return [
      if (isHostPlatform) const ServerConfigSection(),
      const _ServerTools(),
      const ModelGroupsSection(),
      const GroupLimitsSection(),
      const DecisionSection(),
      SettingsPanel(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SettingsHeading(
              icon: LucideIcons.monitorSmartphone,
              title: s.t('settings.server.devices'),
            ),
            const SizedBox(height: 14),
            if (state.devices.isEmpty) _Hint(s.t('settings.server.noDevices')),
            for (final d in state.devices)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(
                  children: [
                    Icon(
                      LucideIcons.smartphone,
                      size: 16,
                      color: PB.textTertiary,
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            '${d['name']}',
                            style: TextStyle(
                              fontSize: PB.fsSm,
                              color: PB.textPrimary,
                            ),
                          ),
                          Text(
                            s.tf('settings.server.lastSeen', {
                              'time': formatTime(switch (d['lastSeenAt']) {
                                num time when time.isFinite => time.toInt(),
                                _ => 0,
                              }),
                            }),
                            style: TextStyle(
                              fontSize: PB.fsSm,
                              color: PB.textQuaternary,
                            ),
                          ),
                        ],
                      ),
                    ),
                    TextButton(
                      // 撤销走设备 id：接口不下发 token（那是设备的凭证）
                      onPressed: () => state.revokeDevice('${d['id']}'),
                      child: Text(
                        s.t('common.remove'),
                        style: TextStyle(color: PB.danger, fontSize: PB.fsXs),
                      ),
                    ),
                  ],
                ),
              ),
          ],
        ),
      ),
      SettingsPanel(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SettingsHeading(
              icon: LucideIcons.server,
              title: s.t('settings.server.info'),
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
            _InfoRow(
              s.t('settings.server.tools'),
              info?.tools.join(', ') ?? '-',
            ),
            _InfoRow(s.t('settings.server.workspace'), info?.workspace ?? '-'),
            // ★ 数据目录要显式给用户看：房间/会话/上传/附件都在这儿。
            //   它不能跟着安装目录跑，否则换个安装位置就变成“数据没了”。
            _InfoRow(s.t('settings.server.dataDir'), info?.dataDir ?? '-'),
            _InfoRow(s.t('settings.server.version'), info?.version ?? '-'),
            _InfoRow(s.t('settings.server.deviceName'), state.deviceName),
          ],
        ),
      ),
    ];
  }

  List<Widget> get _advancedTab {
    final s = L10n.s(context);
    final state = AppScope.read(context);
    return [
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
              _Hint(s.t('settings.notify.hint')),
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
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SettingsHeading(
              icon: LucideIcons.languages,
              title: s.t('settings.language'),
            ),
            const SizedBox(height: 12),
            const LanguageCard(),
          ],
        ),
      ),
      SettingsPanel(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SettingsHeading(
              icon: LucideIcons.slidersHorizontal,
              title: s.t('settings.actions.title'),
            ),
            const SizedBox(height: 12),
            if (isHostPlatform)
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: const Icon(LucideIcons.house, size: 20),
                title: Text(
                  s.t('settings.actions.reconnectLocal'),
                  style: const TextStyle(fontSize: PB.fsBase),
                ),
                subtitle: Text(
                  s.tf('settings.actions.reconnectLocalSubtitle', {
                    'port': state.effectivePort,
                  }),
                  style: TextStyle(fontSize: PB.fsSm, color: PB.textQuaternary),
                ),
                onTap: () => state.connectLocal(),
              ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              leading: Icon(
                isHostPlatform
                    ? LucideIcons.unlink
                    : LucideIcons.arrowLeftRight,
                size: 20,
                color: PB.danger,
              ),
              title: Text(
                isHostPlatform
                    ? s.t('settings.actions.switchServer')
                    : s.t('settings.actions.repair'),
                style: TextStyle(fontSize: PB.fsBase, color: PB.danger),
              ),
              onTap: () async {
                await state.signOut();
                if (mounted) Navigator.pop(context);
              },
            ),
          ],
        ),
      ),
    ];
  }
}

/// 桌面按面板实际高度对齐，手机让两个面板各自排版。
class _ServerTools extends StatefulWidget {
  const _ServerTools();

  @override
  State<_ServerTools> createState() => _ServerToolsState();
}

class _ServerToolsState extends State<_ServerTools> {
  // 将称呼输入框从表格移入单列时，连同焦点和编辑选区一起保留。
  final _name = GlobalKey();

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final name = UserNameSection(key: _name);
        if (constraints.maxWidth < 720 ||
            MediaQuery.textScalerOf(context).scale(13) >= 16) {
          return Column(spacing: 16, children: [const LogSection(), name]);
        }
        return Table(
          defaultVerticalAlignment: TableCellVerticalAlignment.intrinsicHeight,
          columnWidths: const {
            0: FlexColumnWidth(54),
            1: FixedColumnWidth(16),
            2: FlexColumnWidth(46),
          },
          children: [
            TableRow(
              children: [const LogSection(), const SizedBox.shrink(), name],
            ),
          ],
        );
      },
    );
  }
}

class _Hint extends StatelessWidget {
  const _Hint(this.text);

  final String text;

  @override
  Widget build(BuildContext context) {
    return Text(
      text,
      textAlign: TextAlign.start,
      style: TextStyle(
        fontSize: PB.fsSm,
        color: PB.textQuaternary,
        height: 1.7,
      ),
    );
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
    return TextButton.icon(
      onPressed: _checking ? null : _check,
      icon: _checking
          ? const SizedBox(
              width: 12,
              height: 12,
              child: CircularProgressIndicator(strokeWidth: 1.6),
            )
          : const Icon(LucideIcons.refreshCw, size: 15),
      label: Text(
        _checking
            ? s.t('settings.update.checking')
            : s.t('settings.update.check'),
      ),
      style: TextButton.styleFrom(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
        minimumSize: Size.zero,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        foregroundColor: PB.colors(context).accentBright,
        textStyle: const TextStyle(fontSize: PB.fsXs),
      ),
    );
  }
}

class _InfoRow extends StatelessWidget {
  const _InfoRow(this.label, this.value);

  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 96,
            child: Text(
              label,
              style: TextStyle(fontSize: PB.fsSm, color: PB.textQuaternary),
            ),
          ),
          Expanded(
            child: SelectableText(
              value,
              style: TextStyle(
                fontSize: PB.fsSm,
                color: PB.textSecondary,
                fontFamily: PB.monoFamily,
                fontFamilyFallback: PB.monoFallback,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
