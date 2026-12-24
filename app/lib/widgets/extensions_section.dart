/// 响应式扩展中心。宽屏边选边看，窄屏在列表和详情之间逐页返回。
library;

import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../extensions_controller.dart';
import '../l10n/l10n.dart';
import '../platform.dart';
import '../scope.dart';
import '../theme.dart';
import 'extension_access.dart';
import 'extension_detail.dart';
import 'settings_panel.dart';
import 'settings_style.dart';

class ExtensionsSection extends StatefulWidget {
  const ExtensionsSection({super.key, this.initialId, this.controller, this.onDirty});
  final ValueChanged<bool>? onDirty;
  final String? initialId;
  final ExtensionsController? controller;

  @override
  State<ExtensionsSection> createState() => _ExtensionsSectionState();
}

class _ExtensionsSectionState extends State<ExtensionsSection> {
  (ExtensionsController, int)? _arrival;

  @override
  void didUpdateWidget(ExtensionsSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.initialId != oldWidget.initialId) _arrival = null;
  }

  @override
  Widget build(BuildContext context) {
    final value = widget.controller ?? AppScope.of(context).extensions;
    // 通知里的目标只属于到达时的服务，新连接即使有同名扩展也不复用。
    _arrival ??= (value, value.epoch);
    return ListenableBuilder(
      listenable: value,
      builder: (context, _) {
        if (!value.supported) return const SizedBox.shrink();
        return _Workspace(
          key: ValueKey((value, value.epoch)),
          controller: value,
          initialId: _arrival == (value, value.epoch) ? widget.initialId : null,
          onDirty: widget.onDirty,
        );
      },
    );
  }
}

class _Workspace extends StatefulWidget {
  const _Workspace({required super.key, required this.controller, this.initialId, this.onDirty});
  final ValueChanged<bool>? onDirty;
  final ExtensionsController controller;
  final String? initialId;
  @override
  State<_Workspace> createState() => _WorkspaceState();
}

class _WorkspaceState extends State<_Workspace> {
  ExtensionsController get c => widget.controller;
  final detailKey = GlobalKey<ExtensionDetailState>();
  late final int epoch = c.epoch;
  late String? selected = widget.initialId;
  late bool jumpToHistory = _waiting(selected);
  String? newlyInstalled;
  String? error;
  bool busy = false;
  bool get current => mounted && c.epoch == epoch;
  // 从通知进来，有要处理的先看待处理。扩展异常的通知直接看原因和日志。
  bool _waiting(String? id) => id != null && c.pendingFor(id) > 0;
  bool get manager => isHostPlatform && c.canManage;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (current) {
        widget.onDirty?.call(false);
        if (!c.loading) c.refresh();
      }
    });
  }

  @override
  void didUpdateWidget(_Workspace oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.initialId != oldWidget.initialId && widget.initialId != null) {
      selected = widget.initialId;
      jumpToHistory = _waiting(selected);
    }
  }

  Future<bool> _canLeave() async {
    final detail = detailKey.currentState;
    if (detail?.busy == true || busy) return false;
    if (detail?.dirty != true) return true;
    final s = L10n.s(context);
    return confirmExtension(
      context,
      c,
      title: s.t('extensions.unsaved'),
      content: Text(detail!.widget.item.name),
      confirm: s.t('extensions.discard'),
    );
  }

  Future<void> _select(String? id, {bool review = false}) async {
    if (!await _canLeave() || !current) return;
    widget.onDirty?.call(false);
    setState(() {
      selected = id;
      jumpToHistory = review;
      error = null;
    });
  }

  Future<void> _install(bool zip) async {
    if (!await _canLeave() || !mounted || !current || !manager || busy) return;
    setState(() {
      busy = true;
      error = null;
    });
    try {
      final result = await installExtension(context, c, zip: zip);
      if (!current || result == null) return;
      detailKey.currentState?.discard();
      setState(() {
        selected = result.id;
        jumpToHistory = false;
        newlyInstalled = result.enabled ? null : result.id;
      });
    } catch (e) {
      if (current) setState(() => error = extensionError(context, e));
    } finally {
      if (current) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final items = c.items;
    final names = <String, String>{for (final item in items) item.id: item.name};
    // 卸载时仍有结果不明的动作，不能跟随扩展入口一起消失。
    for (final act in c.waiting) {
      names.putIfAbsent(act.extensionId, () => act.name.isEmpty ? act.extensionId : act.name);
    }
    return LayoutBuilder(
      builder: (context, box) {
        final split = box.maxWidth >= 690;
        final id = names.containsKey(selected) ? selected : (split ? names.keys.firstOrNull : null);
        final item = id == null ? null : c.find(id);
        final detail = id == null
            ? null
            : ExtensionDetail(
                key: detailKey,
                onDirty: (dirty) {
                  if (dirty && selected != id) setState(() => selected = id);
                  widget.onDirty?.call(dirty);
                },
                item:
                    item ??
                    ExtensionInfo.fromJson({
                      'id': id,
                      'manifest': {'name': names[id]},
                    }),
                controller: c,
                removed: item == null,
                canManage: manager,
                showHistory: jumpToHistory,
                setup: newlyInstalled == id,
                blocked: busy,
                close: split ? null : () => _select(null),
                onRemove: () {
                  if (current)
                    setState(() {
                      selected = null;
                      newlyInstalled = null;
                      jumpToHistory = false;
                    });
                },
              );
        final showList = split || id == null;
        final errorText = error ?? (c.error == 'Extension list unavailable' ? s.t('extensions.failed') : c.error);
        final list = names.isEmpty
            ? _Empty(manager: manager)
            : ListView.separated(
                key: const PageStorageKey('extensions.list'),
                padding: EdgeInsets.only(bottom: 24, right: split ? 16 : 0),
                itemCount: names.length,
                separatorBuilder: (_, _) => const SizedBox(height: 3),
                itemBuilder: (context, index) {
                  final entry = names.entries.elementAt(index);
                  final active = id == entry.key;
                  return _Row(
                    name: entry.value,
                    item: c.find(entry.key),
                    count: c.pendingFor(entry.key),
                    selected: active,
                    split: split,
                    onTap: active ? null : () => _select(entry.key),
                    review: () => active ? detailKey.currentState?.review() : _select(entry.key, review: true),
                  );
                },
              );
        return SettingsPanel(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (showList) ...[
                SettingsHeading(
                  icon: LucideIcons.blocks,
                  title: s.t('extensions.title'),
                  subtitle: manager ? s.t('extensions.intro') : s.t('extensions.manage'),
                  actions: manager
                      ? [
                          SettingsAction(
                            label: s.t('extensions.zip'),
                            icon: LucideIcons.fileArchive,
                            onPressed: busy ? null : () => _install(true),
                          ),
                          SettingsAction(
                            label: s.t('extensions.folder'),
                            icon: LucideIcons.folderOpen,
                            primary: true,
                            onPressed: busy ? null : () => _install(false),
                          ),
                        ]
                      : const [],
                ),
                const SizedBox(height: 9),
                if (busy)
                  Text(s.t('extensions.busy'))
                else if (c.loading)
                  const LinearProgressIndicator(minHeight: 2)
                else
                  Divider(height: 1, color: PB.borderTertiary),
                if (errorText != null)
                  Row(
                    children: [
                      Expanded(
                        child: Text(errorText, style: SettingsStyle.text(13, color: PB.danger)),
                      ),
                      TextButton(
                        onPressed: c.loading
                            ? null
                            : () {
                                setState(() => error = null);
                                c.refresh();
                              },
                        child: Text(s.t('common.retry')),
                      ),
                    ],
                  ),
                const SizedBox(height: 16),
              ],
              Expanded(
                child: PopScope(
                  canPop: showList,
                  onPopInvokedWithResult: (popped, _) {
                    if (!popped && !showList && (detailKey.currentState?.dirty != true || widget.onDirty == null))
                      _select(null);
                  },
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (split && detail != null) ...[
                        SizedBox(width: (box.maxWidth * .295).clamp(223, 289), child: list),
                        VerticalDivider(width: 1, color: PB.borderTertiary),
                        const SizedBox(width: 24),
                      ],
                      Expanded(child: detail ?? list),
                    ],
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

class _Empty extends StatelessWidget {
  const _Empty({required this.manager});
  final bool manager;
  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    return Center(
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(LucideIcons.blocks, size: 38, color: PB.textTertiary),
            const SizedBox(height: 16),
            Text(s.t('extensions.empty'), style: SettingsStyle.text(16, weight: FontWeight.w600)),
            if (manager) ...[
              const SizedBox(height: 8),
              Text(
                s.t('extensions.emptyHint'),
                style: SettingsStyle.text(13, color: SettingsStyle.secondary),
                textAlign: TextAlign.center,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _Row extends StatelessWidget {
  const _Row({
    required this.name,
    this.item,
    required this.count,
    required this.selected,
    required this.split,
    this.onTap,
    required this.review,
  });
  final ExtensionInfo? item;
  final String name;
  final int count;
  final bool selected, split;
  final VoidCallback? onTap;
  final VoidCallback review;
  @override
  Widget build(BuildContext context) {
    final ext = item;
    final s = L10n.s(context);
    final reason = ext == null ? '' : extensionReason(s, ext);
    final accent = PB.colors(context).accent;
    return Semantics(
      selected: selected,
      button: true,
      child: Material(
        color: selected ? SettingsStyle.selected : Colors.transparent,
        borderRadius: SettingsStyle.radius,
        child: InkWell(
          onTap: onTap,
          borderRadius: SettingsStyle.radius,
          child: Padding(
            padding: EdgeInsets.symmetric(horizontal: split ? 12 : 4, vertical: 14),
            child: Row(
              children: [
                Icon(
                  ext == null ? LucideIcons.history : LucideIcons.blocks,
                  size: 20,
                  color: selected ? accent : PB.textSecondary,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: SettingsStyle.text(14, weight: FontWeight.w600),
                      ),
                      const SizedBox(height: 4),
                      if (ext != null)
                        ExtensionStatus(ext)
                      else
                        Text(s.t('extensions.archive'), style: SettingsStyle.text(12, color: PB.warn)),
                      if (reason.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(top: 3),
                          child: Text(
                            reason,
                            style: SettingsStyle.text(12, color: SettingsStyle.secondary),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                    ],
                  ),
                ),
                if (count > 0)
                  Tooltip(
                    message: s.t('extensions.review'),
                    child: InkWell(
                      onTap: review,
                      borderRadius: BorderRadius.circular(14),
                      child: Padding(
                        padding: const EdgeInsets.all(6),
                        child: Badge(
                          label: Text('$count'),
                          backgroundColor: accent,
                          textColor: PB.colors(context).onAccent,
                        ),
                      ),
                    ),
                  ),
                if (!split) Icon(LucideIcons.chevronRight, size: 16, color: PB.textTertiary),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
