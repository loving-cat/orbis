import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../l10n/l10n.dart';
import '../models.dart';
import '../motion.dart';
import '../scope.dart';
import '../theme.dart';
import '../window_chrome.dart';
import 'app_logo.dart';
import 'settings_navigation.dart';
import 'settings_style.dart';

/// 分区和页签固定在滚动内容之外，调整窗口时保留同一棵表单。
class SettingsLayout extends StatelessWidget {
  const SettingsLayout({
    super.key,
    required this.page,
    required this.selectGroup,
    required this.select,
    required this.sections,
    required this.refresh,
    required this.openSearch,
  });
  final SettingsPage page;
  final ValueChanged<SettingsGroup> selectGroup;
  final ValueChanged<SettingsPage> select;
  final List<Widget> sections;
  final VoidCallback? refresh;
  final VoidCallback openSearch;

  @override
  Widget build(BuildContext context) {
    final reduce = MediaQuery.disableAnimationsOf(context);
    return Theme(
      data: SettingsStyle.theme(context),
      child: Scaffold(
        backgroundColor: SettingsStyle.background,
        body: SafeArea(
          child: LayoutBuilder(
            builder: (context, box) {
              final desktop = box.maxWidth >= kTwoPaneMinWidth;
              final pad = desktop
                  ? (box.maxWidth * .05).clamp(28.0, 72.0)
                  : 18.0;
              final gap = desktop ? 12.0 : 8.0;
              final bounded = page == SettingsPage.audit;
              final section = SettingsStyle(
                primary: true,
                child: sections.first,
              );
              // 主体始终处在同一棵 Flex 下。跨断点移动窗口时不卸载输入框。
              return Flex(
                direction: desktop ? Axis.horizontal : Axis.vertical,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _Navigation(
                    viewport: box.biggest,
                    desktop: desktop,
                    page: page,
                    select: select,
                    selectGroup: selectGroup,
                    openSearch: openSearch,
                    refresh: refresh,
                  ),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        SizedBox(
                          height: desktop ? windowChromeHeaderHeight : 0,
                          child: const WindowDragArea(),
                        ),
                        if (!desktop && page.group.pages.length > 1)
                          Padding(
                            padding: const EdgeInsets.symmetric(horizontal: 8),
                            child: SettingsSubnav(
                              viewportWidth: box.maxWidth,
                              page: page,
                              select: select,
                            ),
                          ),
                        Expanded(
                          child: Center(
                            child: ConstrainedBox(
                              constraints: BoxConstraints(
                                maxWidth: 1024 + pad * 2,
                              ),
                              child: AnimatedSwitcher(
                                duration: reduce ? Duration.zero : Motion.fast,
                                switchInCurve: Motion.inC,
                                child: bounded
                                    ? Padding(
                                        key: PageStorageKey(
                                          'settings.content.${page.name}',
                                        ),
                                        padding: EdgeInsets.fromLTRB(
                                          pad,
                                          18,
                                          pad,
                                          0,
                                        ),
                                        child: section,
                                      )
                                    : ListView(
                                        key: PageStorageKey(
                                          'settings.content.${page.name}',
                                        ),
                                        primary: false,
                                        padding: EdgeInsets.fromLTRB(
                                          pad,
                                          18,
                                          pad,
                                          44,
                                        ),
                                        children: [
                                          section,
                                          for (final child in sections.skip(
                                            1,
                                          )) ...[
                                            Divider(height: gap * 2 + 1),
                                            SettingsStyle(
                                              primary: false,
                                              child: child,
                                            ),
                                          ],
                                        ],
                                      ),
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}

// 桌面直接列出叶子页面。窄屏共用同一组页面，保留按分区切换与记忆。
const _groups = <String, List<SettingsPage>>{
  'settings.general': [
    SettingsPage.connect,
    SettingsPage.devices,
    SettingsPage.advanced,
  ],
  'settings.nav.services': [
    SettingsPage.overview,
    SettingsPage.models,
    SettingsPage.limits,
    SettingsPage.decision,
    SettingsPage.info,
  ],
  'settings.nav.tools': [
    SettingsPage.skills,
    SettingsPage.lessons,
    SettingsPage.mcp,
    SettingsPage.sites,
  ],
  'settings.nav.access': [
    SettingsPage.approvals,
    SettingsPage.grants,
    SettingsPage.audit,
  ],
};

class _Navigation extends StatelessWidget {
  const _Navigation({
    required this.viewport,
    required this.desktop,
    required this.page,
    required this.select,
    required this.selectGroup,
    required this.openSearch,
    required this.refresh,
  });
  final Size viewport;
  final bool desktop;
  final SettingsPage page;
  final ValueChanged<SettingsPage> select;
  final ValueChanged<SettingsGroup> selectGroup;
  final VoidCallback openSearch;
  final VoidCallback? refresh;
  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final insets = windowChromeHeaderInsets(context);
    final border = BorderSide(color: PB.borderTertiary);
    return Container(
      width: desktop ? (viewport.width >= 1040 ? 228 : 196) : null,
      decoration: BoxDecoration(
        color: SettingsStyle.rail,
        border: desktop ? Border(right: border) : Border(bottom: border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: desktop ? MainAxisSize.max : MainAxisSize.min,
        children: [
          // ★ 拖动区只包含标题和留白；按钮必须是兄弟节点，不能让双击冒泡成窗口缩放。
          SizedBox(
            height: desktop ? insets.top + 14 : insets.top,
            child: const WindowDragArea(),
          ),
          Padding(
            padding: EdgeInsets.fromLTRB(
              desktop ? 10 : 5,
              0,
              desktop ? 12 : insets.right + 5,
              desktop ? 8 : 0,
            ),
            child: SizedBox(
              height: desktop ? 44 : 46,
              child: Row(
                children: [
                  IconButton(
                    tooltip: MaterialLocalizations.of(context)
                        .backButtonTooltip,
                    onPressed: () => Navigator.maybePop(context),
                    icon: const Icon(LucideIcons.arrowLeft, size: 18),
                  ),
                  Expanded(
                    child: WindowDragArea(
                      child: Container(
                        alignment: Alignment.centerLeft,
                        padding: const EdgeInsets.only(left: 6),
                        child: Text(
                          s.t('settings.title'),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: Theme.of(context).textTheme.titleLarge,
                        ),
                      ),
                    ),
                  ),
                  if (!desktop)
                    SettingsSearchButton(wide: false, onOpen: openSearch),
                  IconButton(
                    tooltip: s.t('common.refresh'),
                    onPressed: refresh,
                    icon: refresh == null
                        ? const SizedBox.square(
                            dimension: 15,
                            child: CircularProgressIndicator(strokeWidth: 1.8),
                          )
                        : const Icon(LucideIcons.refreshCw, size: 16),
                  ),
                ],
              ),
            ),
          ),
          if (desktop) ...[
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14),
              child: SettingsSearchButton(wide: true, onOpen: openSearch),
            ),
            const SizedBox(height: 6),
            Expanded(
              child: SingleChildScrollView(
                primary: false,
                padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (final group in _groups.entries) ...[
                      Padding(
                        padding: const EdgeInsets.fromLTRB(11, 16, 0, 5),
                        child: Text(
                          s.t(group.key),
                          style: SettingsStyle.text(
                            11.5,
                            color: SettingsStyle.secondary,
                            weight: FontWeight.w500,
                          ),
                        ),
                      ),
                      for (final target in group.value)
                        _Entry(
                          key: ValueKey('settings.page.${target.name}'),
                          viewport: viewport,
                          wide: true,
                          label: s.t(target.menu),
                          icon: target.icon,
                          active: page == target,
                          onTap: () => select(target),
                        ),
                    ],
                  ],
                ),
              ),
            ),
            const _ConnectionStatus(),
          ] else
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              primary: false,
              padding: const EdgeInsets.fromLTRB(8, 0, 8, 7),
              child: Row(
                children: [
                  for (final group in SettingsGroup.values)
                    _Entry(
                      key: ValueKey(group.labelKey),
                      viewport: viewport,
                      wide: false,
                      label: s.t(group.labelKey),
                      icon: group.icon,
                      active: page.group == group,
                      onTap: () => selectGroup(group),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _Entry extends StatefulWidget {
  const _Entry({
    super.key,
    required this.viewport,
    required this.wide,
    required this.label,
    required this.icon,
    required this.active,
    required this.onTap,
  });

  final Size viewport;
  final bool wide;
  final String label;
  final IconData icon;
  final bool active;
  final VoidCallback onTap;

  @override
  State<_Entry> createState() => _EntryState();
}

class _EntryState extends State<_Entry> {
  @override
  void initState() {
    super.initState();
    if (widget.active) _reveal();
  }

  @override
  void didUpdateWidget(_Entry oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active &&
        (!oldWidget.active || widget.viewport != oldWidget.viewport)) {
      _reveal();
    }
  }

  void _reveal() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.active) return;
      final view = Scrollable.of(context);
      final box = context.findRenderObject() as RenderBox;
      final parent = view.context.findRenderObject() as RenderBox;
      final bounds = box.localToGlobal(Offset.zero, ancestor: parent);
      if (widget.wide &&
          bounds.dy >= 0 &&
          bounds.dy + box.size.height <= parent.size.height)
        return;
      Scrollable.ensureVisible(
        context,
        alignment: .5,
        duration: MediaQuery.disableAnimationsOf(context)
            ? Duration.zero
            : Motion.fast,
      );
    });
  }

  @override
  Widget build(BuildContext context) {
    final selected = widget.active;
    final accent = PB.colors(context).accentBright;
    return Semantics(
      button: true,
      selected: selected,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 1),
        child: Material(
          color: selected ? SettingsStyle.selected : Colors.transparent,
          borderRadius: SettingsStyle.radius,
          child: InkWell(
            onTap: widget.onTap,
            borderRadius: SettingsStyle.radius,
            hoverColor: PB.borderTertiary,
            child: Padding(
              padding: EdgeInsets.symmetric(
                horizontal: 11,
                vertical: widget.wide ? 6.5 : 9,
              ),
              child: Row(
                mainAxisSize: widget.wide ? MainAxisSize.max : MainAxisSize.min,
                children: [
                  Icon(
                    widget.icon,
                    size: 16,
                    color: selected ? accent : SettingsStyle.secondary,
                  ),
                  SizedBox(width: widget.wide ? 11 : 7),
                  Flexible(
                    child: Text(
                      widget.label,
                      style: SettingsStyle.text(
                        widget.wide ? 13.5 : 13,
                        color: selected ? PB.textPrimary : PB.textSecondary,
                        weight: selected ? FontWeight.w600 : FontWeight.w400,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _ConnectionStatus extends StatelessWidget {
  const _ConnectionStatus();

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final s = L10n.s(context);
    final (color, label) = switch (state.link) {
      LinkState.online => (PB.success, 'settings.online'),
      LinkState.connecting => (PB.warn, 'rooms.connecting'),
      LinkState.offline => (PB.textQuaternary, 'settings.offline'),
    };
    final version = state.serverInfo?.version ?? '';
    return Container(
      margin: const EdgeInsets.symmetric(horizontal: 17),
      padding: const EdgeInsets.symmetric(vertical: 13),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: PB.borderTertiary)),
      ),
      child: Row(
        children: [
          const AppLogo(size: 30, radius: 8, glow: false),
          const SizedBox(width: 11),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('Orbis', style: Theme.of(context).textTheme.titleSmall),
                const SizedBox(height: 2),
                Row(
                  children: [
                    Container(
                      width: 6,
                      height: 6,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: color,
                      ),
                    ),
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        [
                          s.t(label),
                          if (version.isNotEmpty) version,
                        ].join('  ·  '),
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: PB.fsXs,
                          color: PB.textTertiary,
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
