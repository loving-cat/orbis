import 'dart:async';

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../app_state.dart';
import '../connections_controller.dart';
import '../connections_filters.dart';
import '../connections_models.dart';
import '../l10n/l10n.dart';
import '../scope.dart';
import '../theme.dart';
import 'connections_cards.dart';
import 'connections_detail.dart';
import 'connections_editor.dart';
import 'connections_import.dart';
import 'settings_panel.dart';

/// 应用目录、已配置连接与管理入口。
class ConnectionsSection extends StatefulWidget {
  const ConnectionsSection({super.key, this.controller});
  final ConnectionsController? controller;

  @override
  State<ConnectionsSection> createState() => _ConnectionsSectionState();
}

class _ConnectionsSectionState extends State<ConnectionsSection> {
  final _search = TextEditingController();
  // 筛选栏已去掉（见 build 里的说明）：只剩「全部」这一种状态。
  // 保留这个字段是为了复用 connectionMatches / catalogMatches 的过滤逻辑，
  // 它们的 filter 参数还能表达"已配置"等语义，将来若要恢复筛选不必重写。
  final ConnectionFilter _filter = ConnectionFilter.all;
  ConnectionsController? _controller;
  AppState? _state;
  int _revision = -1;
  Object? _api;
  bool _refreshScheduled = false;
  ConnectionsSnapshot? _syncedSnapshot;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = AppScope.of(context);
    if (identical(state, _state)) return;
    _state?.removeListener(_onState);
    _state = state;
    _state!.addListener(_onState);
    if (_controller == null) {
      _controller =
          widget.controller ??
          ConnectionsController(apiProvider: () => _state?.api);
      _controller!.addListener(_onConnections);
    }
    _onState();
  }

  void _onConnections() {
    final controller = _controller!;
    if (!controller.loaded ||
        controller.loading ||
        controller.error != null ||
        identical(_syncedSnapshot, controller.snapshot))
      return;
    _syncedSnapshot = controller.snapshot;
    _state?.applyMcpServers(
      controller.snapshot.connections.map((item) => item.server).toList(),
    );
  }

  void _onState() {
    final state = _state!;
    if (_revision == state.connectionsRevision && identical(_api, state.api))
      return;
    _revision = state.connectionsRevision;
    _api = state.api;
    if (_refreshScheduled) return;
    _refreshScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _refreshScheduled = false;
      if (mounted) unawaited(_controller!.load());
    });
  }

  @override
  void dispose() {
    _state?.removeListener(_onState);
    _controller?.removeListener(_onConnections);
    if (widget.controller == null) _controller?.dispose();
    _search.dispose();
    super.dispose();
  }

  Future<void> _edit({AppConnection? item, String type = 'http'}) async {
    final api = _state?.api;
    final switched = L10n.s(context).t('conn.serverSwitched');
    await showConnectionEditor(
      context,
      server: item?.server,
      initialType: type,
      onSave: (patch) => identical(api, _state?.api)
          ? _controller!.save(patch)
          : Future.value(switched),
      onTest: (patch) => identical(api, _state?.api)
          ? _controller!.testDraft(patch)
          : Future.value({'ok': false, 'error': switched}),
    );
  }

  Future<void> _import() async {
    _controller!.importResult = null;
    unawaited(_controller!.scanLocal());
    await showDialog<void>(
      context: context,
      builder: (_) => ConnectionsImport(controller: _controller!),
    );
    if (mounted) await _controller!.load();
  }

  Future<void> _detail(String id) async {
    await showDialog<void>(
      context: context,
      builder: (dialogContext) => AnimatedBuilder(
        animation: _controller!,
        builder: (context, _) {
          final item = _controller!.connection(id);
          if (item == null)
            return AlertDialog(
              title: Text(L10n.s(context).t('conn.deletedTitle')),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(context),
                  child: Text(L10n.s(context).t('common.close')),
                ),
              ],
            );
          final state = AppScope.of(context);
          return ConnectionsDetail(
            connection: item,
            bots: state.bots,
            busy: _controller!.isBusy(id),
            error: _controller!.error,
            policy: '${state.policy['dangerous'] ?? 'ask'}',
            onVerify: () => _controller!.verify(id),
            onEnabled: (value) => _controller!.setEnabled(id, value),
            onAssign: (botIds) => _controller!.assign(id, botIds),
            onEdit: () => _edit(item: item),
            onDelete: () async {
              final confirmed = await showDialog<bool>(
                context: context,
                builder: (ctx) => AlertDialog(
                  title: Text(L10n.s(ctx).t('conn.deleteTitle')),
                  content: Text(
                    L10n.s(ctx)
                        .tf('conn.deleteBody', {'name': item.server.name}),
                  ),
                  actions: [
                    TextButton(
                      onPressed: () => Navigator.pop(ctx, false),
                      child: Text(L10n.s(ctx).t('common.cancel')),
                    ),
                    FilledButton(
                      onPressed: () => Navigator.pop(ctx, true),
                      child: Text(L10n.s(ctx).t('common.delete')),
                    ),
                  ],
                ),
              );
              if (confirmed != true || !mounted) return;
              final error = await _controller!.remove(id);
              if (!dialogContext.mounted) return;
              if (error == null) Navigator.pop(dialogContext);
            },
          );
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final controller = _controller;
    if (controller == null) return const SizedBox.shrink();
    final strings = L10n.s(context);
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        final connections = controller.snapshot.connections
            .where((item) => connectionMatches(item, _search.text, _filter))
            .toList();
        // 搜索只过滤已配置连接。搜索无结果时，仍可直接添加或导入。
        final canImport = controller.snapshot.catalog.any(
          (item) => item.id == 'import_local',
        );
        return SettingsPanel(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SettingsHeading(
                icon: LucideIcons.plug,
                title: strings.t('settings.mcp'),
                subtitle: strings.t('conn.subtitle'),
                actions: [
                  IconButton(
                    tooltip: strings.t('conn.refresh'),
                    onPressed: controller.loading ? null : controller.load,
                    icon: const Icon(LucideIcons.refreshCw, size: 17),
                  ),
                  if (canImport)
                    SettingsAction(
                      icon: LucideIcons.download,
                      label: strings.t('conn.importTitle'),
                      onPressed: controller.isBusy('local-import')
                          ? null
                          : _import,
                    ),
                  // ★ 一个「添加 MCP」就够，不再分远程/本地两张卡。
                  //
                  // 两张卡点进去都是同一个编辑器，唯一的区别是「连接方式」
                  // 默认选哪个。这个选项就在表单第一屏，先打开再选，避免用户
                  // 还没见到表单就必须决定怎么接入。
                  SettingsAction(
                    icon: LucideIcons.plus,
                    label: strings.t('conn.addTitle'),
                    primary: true,
                    onPressed: controller.loaded && !controller.isBusy('new')
                        ? () => _edit()
                        : null,
                  ),
                ],
              ),
              const SizedBox(height: 16),
              TextField(
                key: const ValueKey('connections-search'),
                controller: _search,
                style: const TextStyle(fontSize: PB.fsBase),
                onChanged: (_) => setState(() {}),
                decoration: InputDecoration(
                  hintText: strings.t('conn.searchHint'),
                  prefixIcon: const Icon(LucideIcons.search, size: 17),
                  suffixIcon: _search.text.isEmpty
                      ? null
                      : IconButton(
                          tooltip: strings.t('conn.clearSearch'),
                          onPressed: () => setState(_search.clear),
                          icon: const Icon(LucideIcons.x, size: 17),
                        ),
                  isDense: true,
                ),
              ),
              // ★ 筛选栏去掉了。
              //
              //   它本来是「远程服务 / 本地工具 / 已配置」——前两个是同一个
              //   「连接方式」下拉框的两个取值，第三个又是另一个维度
              //   （配置状态混进类型筛选里）。三个 chip 各说各的，
              //   而连接总数通常个位数，上面已经有搜索框。
              //   留着只是让人多做一次选择。
              if (controller.loading)
                const Padding(
                  padding: EdgeInsets.only(top: 14),
                  child: LinearProgressIndicator(minHeight: 2),
                ),
              if (controller.error != null)
                Padding(
                  padding: const EdgeInsets.only(top: 14),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Expanded(
                        child: Text(
                          controller.error!,
                          style: TextStyle(color: PB.danger, fontSize: PB.fsSm),
                        ),
                      ),
                      TextButton(
                        onPressed: controller.loading ? null : controller.load,
                        child: Text(strings.t('common.retry')),
                      ),
                    ],
                  ),
                ),
              if (connections.isNotEmpty) ...[
                const SizedBox(height: 16),
                Text(
                  strings.tf('conn.configuredCount', {'n': connections.length}),
                  style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
                ),
                const SizedBox(height: 10),
                Column(
                  spacing: 10,
                  children: [
                    for (final item in connections)
                      ConnectionsCard(
                        key: ValueKey(item.id),
                        item: item,
                        busy: controller.isBusy(item.id),
                        onTap: () => _detail(item.id),
                        onVerify: () => controller.verify(item.id),
                        onEdit: () => _edit(item: item),
                        onEnabled: (value) =>
                            controller.setEnabled(item.id, value),
                      ),
                  ],
                ),
              ] else if (controller.loaded && !controller.loading)
                Padding(
                  padding: const EdgeInsets.only(top: 14),
                  child: Text(
                    _search.text.trim().isNotEmpty
                        ? strings.t('conn.noMatch')
                        : strings.t('conn.addMcpHint'),
                    style: TextStyle(
                      color: PB.textTertiary,
                      fontSize: PB.fsBase,
                    ),
                  ),
                ),
            ],
          ),
        );
      },
    );
  }
}
