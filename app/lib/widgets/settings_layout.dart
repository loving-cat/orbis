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

/// 分区和页签固定在滚动内容之外，调整窗口时保留同一棵表单。
class SettingsLayout extends StatelessWidget {
  const SettingsLayout({
    super.key,
    required this.page,
    required this.selectGroup,
    required this.select,
    required this.summary,
    required this.sections,
    required this.refresh,
    required this.openSearch,
  });
  final SettingsPage page;
  final ValueChanged<SettingsGroup> selectGroup;
  final ValueChanged<SettingsPage> select;
  final String summary;
  final List<Widget> sections;
  final VoidCallback? refresh;
  final VoidCallback openSearch;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final reduce = MediaQuery.disableAnimationsOf(context);
    return Scaffold(
      backgroundColor: isLightMode ? const Color(0xFFF5F6F9) : PB.bgApp,
      body: SafeArea(
        child: LayoutBuilder(
          builder: (context, box) {
            final wide = box.maxWidth >= 880;
            final pad = wide ? 36.0 : (box.maxWidth >= 600 ? 24.0 : 14.0);
            final compact = box.maxHeight < 600;
            return Flex(
              direction: wide ? Axis.horizontal : Axis.vertical,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                _Navigation(
                  wide: wide,
                  openSearch: openSearch,
                  index: page.group.index,
                  onChanged: (i) => selectGroup(SettingsGroup.values[i]),
                  refresh: refresh,
                ),
                Expanded(
                  child: Column(
                    children: [
                      SizedBox(
                        height: wide ? windowChromeHeaderHeight : 0,
                        child: const WindowDragArea(),
                      ),
                      Expanded(
                        child: Center(
                          child: ConstrainedBox(
                            constraints: BoxConstraints(
                              maxWidth: 1024 + pad * 2,
                            ),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                Padding(
                                  padding: EdgeInsets.fromLTRB(
                                    pad,
                                    wide ? 6 : 4,
                                    pad,
                                    0,
                                  ),
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.stretch,
                                    children: [
                                      if (wide) ...[
                                        Text(
                                          s.t(page.group.labelKey),
                                          style: Theme.of(context)
                                              .textTheme
                                              .displaySmall,
                                        ),
                                        const SizedBox(height: 6),
                                      ],
                                      if (!compact &&
                                          (wide ||
                                              page.group.pages.length == 1 ||
                                              page == SettingsPage.connect))
                                        Padding(
                                          padding: const EdgeInsets.only(
                                            top: 4,
                                            bottom: 8,
                                          ),
                                          child: Text(
                                            summary,
                                            style: TextStyle(
                                              fontSize: wide
                                                  ? PB.fsBase
                                                  : PB.fsSm,
                                              height: 1.45,
                                              color: PB.textTertiary,
                                            ),
                                          ),
                                        ),
                                      if (page.group.pages.length > 1)
                                        SettingsSubnav(
                                          viewportWidth: box.maxWidth,
                                          page: page,
                                          select: select,
                                        ),
                                    ],
                                  ),
                                ),
                                Expanded(
                                  child: AnimatedSwitcher(
                                    duration: reduce
                                        ? Duration.zero
                                        : Motion.fast,
                                    switchInCurve: Motion.inC,
                                    child: ListView(
                                      key: PageStorageKey(
                                        'settings.content.${page.name}',
                                      ),
                                      primary: false,
                                      padding: EdgeInsets.fromLTRB(
                                        pad,
                                        wide ? 22 : 14,
                                        pad,
                                        44,
                                      ),
                                      children: [
                                        for (final (i, section)
                                            in sections.indexed) ...[
                                          if (i > 0) const SizedBox(height: 16),
                                          section,
                                        ],
                                      ],
                                    ),
                                  ),
                                ),
                              ],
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
    );
  }
}

class _Navigation extends StatelessWidget {
  const _Navigation({
    required this.wide,
    required this.openSearch,
    required this.index,
    required this.onChanged,
    required this.refresh,
  });

  final bool wide;
  final VoidCallback openSearch;
  static const items = SettingsGroup.values;
  final int index;
  final ValueChanged<int> onChanged;
  final VoidCallback? refresh;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final insets = windowChromeHeaderInsets(context);
    final side = BorderSide(color: PB.borderTertiary);
    Widget entry(int i) => _Entry(
      key: ValueKey(items[i].labelKey),
      wide: wide,
      label: s.t(items[i].labelKey),
      icon: items[i].icon,
      active: index == i,
      onTap: () => onChanged(i),
    );
    return Container(
      width: wide
          ? (MediaQuery.sizeOf(context).width >= 1100 ? 232 : 196)
          : null,
      decoration: BoxDecoration(
        color: isLightMode ? PB.bgElevated : const Color(0xFF151518),
        border: wide ? Border(right: side) : Border(bottom: side),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: wide ? MainAxisSize.max : MainAxisSize.min,
        children: [
          // ★ 拖动区只能是标题和留白。刷新、返回和搜索按钮必须是它的兄弟节点，
          // 否则双击按钮会被父节点判定为窗口最大化，单击也会等待双击超时。
          SizedBox(
            height: wide ? windowChromeHeaderHeight : insets.top,
            child: const WindowDragArea(),
          ),
          Padding(
            padding: EdgeInsets.fromLTRB(
              wide ? 16 : 6,
              0,
              wide ? 16 : insets.right + 6,
              wide ? 14 : 0,
            ),
            child: SizedBox(
              height: wide ? 54 : 48,
              child: Row(
                children: [
                  IconButton(
                    tooltip: MaterialLocalizations.of(context)
                        .backButtonTooltip,
                    icon: const Icon(LucideIcons.arrowLeft, size: 19),
                    onPressed: () => Navigator.maybePop(context),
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
                          style: wide
                              ? Theme.of(context).textTheme.headlineSmall
                              : Theme.of(context).textTheme.titleLarge,
                        ),
                      ),
                    ),
                  ),
                  if (!wide)
                    SettingsSearchButton(wide: false, onOpen: openSearch),
                  _Refresh(onTap: refresh),
                ],
              ),
            ),
          ),
          if (wide) ...[
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
              child: SettingsSearchButton(wide: true, onOpen: openSearch),
            ),
            Expanded(
              child: SingleChildScrollView(
                primary: false,
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    for (int i = 0; i < items.length; i++) ...[
                      if (i == 0 || i == 4)
                        Padding(
                          padding: EdgeInsets.fromLTRB(
                            14,
                            i == 0 ? 8 : 26,
                            12,
                            10,
                          ),
                          child: Text(
                            s.t(
                              i == 0
                                  ? 'settings.general'
                                  : 'settings.management',
                            ),
                            style: TextStyle(
                              fontSize: PB.fsXs,
                              color: PB.textQuaternary,
                              fontWeight: FontWeight.w500,
                              letterSpacing: .5,
                            ),
                          ),
                        ),
                      entry(i),
                      const SizedBox(height: 4),
                    ],
                  ],
                ),
              ),
            ),
            const _ConnectionStatus(),
          ] else
            SingleChildScrollView(
              primary: false,
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.fromLTRB(10, 2, 10, 9),
              child: Row(
                children: [for (int i = 0; i < items.length; i++) entry(i)],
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
    required this.wide,
    required this.label,
    required this.icon,
    required this.active,
    required this.onTap,
  });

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
    if (widget.active && !oldWidget.active) _reveal();
  }

  void _reveal() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || widget.wide) return;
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
    final wide = widget.wide;
    final colors = PB.colors(context);
    final foreground = widget.active ? colors.accentBright : PB.textSecondary;
    return Semantics(
      button: true,
      selected: widget.active,
      child: Material(
        color: widget.active ? colors.accentSoft : Colors.transparent,
        borderRadius: BorderRadius.circular(10),
        child: InkWell(
          onTap: widget.onTap,
          borderRadius: BorderRadius.circular(10),
          child: Padding(
            padding: EdgeInsets.symmetric(
              horizontal: wide ? 14 : 11,
              vertical: 12,
            ),
            child: Row(
              mainAxisSize: wide ? MainAxisSize.max : MainAxisSize.min,
              children: [
                Icon(widget.icon, size: wide ? 18 : 15, color: foreground),
                SizedBox(width: wide ? 13 : 7),
                Flexible(
                  child: Text(
                    widget.label,
                    style: TextStyle(
                      fontSize: wide ? PB.fsLg : PB.fsBase,
                      fontWeight: widget.active
                          ? FontWeight.w600
                          : FontWeight.w500,
                      color: foreground,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _Refresh extends StatelessWidget {
  const _Refresh({required this.onTap});
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return IconButton(
      tooltip: L10n.s(context).t('common.refresh'),
      onPressed: onTap,
      icon: onTap == null
          ? const SizedBox.square(
              dimension: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : const Icon(LucideIcons.refreshCw, size: 17),
      style: IconButton.styleFrom(
        backgroundColor: isLightMode ? PB.bgElevated : PB.bgPane,
        side: BorderSide(color: PB.borderSecondary),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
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
      margin: const EdgeInsets.symmetric(horizontal: 20),
      padding: const EdgeInsets.symmetric(vertical: 20),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: PB.borderTertiary)),
      ),
      child: Row(
        children: [
          const AppLogo(size: 36, radius: 10, glow: false),
          const SizedBox(width: 11),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('Orbis', style: Theme.of(context).textTheme.titleMedium),
                const SizedBox(height: 4),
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
