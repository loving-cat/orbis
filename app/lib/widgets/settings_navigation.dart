import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../desktop_shortcuts.dart';
import '../l10n/l10n.dart';
import '../motion.dart';
import '../platform.dart';
import '../theme.dart';
import '../scope.dart';
import 'settings_style.dart';

/// 一处声明分区与可直接访问的页面，侧栏、子导航和搜索使用同一份入口。
enum SettingsGroup {
  connect(LucideIcons.smartphone, 'settings.tab.connect'),
  server(LucideIcons.server, 'settings.tab.server'),
  skills(LucideIcons.sparkles, 'settings.tab.skills'),
  apps(LucideIcons.plug, 'settings.tab.sites'),
  system(LucideIcons.shieldCheck, 'settings.tab.system'),
  advanced(LucideIcons.slidersHorizontal, 'settings.tab.advanced');

  const SettingsGroup(this.icon, this.labelKey);
  final IconData icon;
  final String labelKey;

  List<SettingsPage> get pages =>
      SettingsPage.values.where((p) => p.group == this).toList();
}

enum SettingsPage {
  connect(
    SettingsGroup.connect,
    'settings.connect.title',
    '扫码 配对 二维码 QR code wifi 手机 换机 连接 pair',
  ),
  devices(
    SettingsGroup.connect,
    'settings.devices',
    '设备 撤销 移除 配对 devices revoke',
  ),
  overview(SettingsGroup.server, 'settings.overview', '名字 称呼 日志 诊断 name log diagnostics'),
  spaces(SettingsGroup.server, 'spaces.title', '空间 新建 隔离 分开 停用 启用 恢复 运行命令 spaces commands'),
  models(
    SettingsGroup.server,
    'model.groupTitle',
    '模型 密钥 api key model provider 模型组 上下文 思考 令牌 tokens 连通性',
  ),
  limits(
    SettingsGroup.server,
    'limits.title',
    '群聊 轮次 预算 部门 证据 文件 命令 rules turns budget limits',
  ),
  decision(SettingsGroup.server, 'decision.title', '决策 typesafe decision'),
  info(
    SettingsGroup.server,
    'settings.info',
    '版本 更新 地址 工作目录 工具 设备名 version updates workspace',
  ),
  skills(SettingsGroup.skills, 'settings.library', '导入 新建 技能 import skills'),
  lessons(SettingsGroup.skills, 'lesson.title', '经验 候选 复盘 review lessons'),
  extensions(SettingsGroup.apps, 'extensions.title', '扩展 安装 素材库 批准 plugins extensions install ZIP'),
  mcp(SettingsGroup.apps, 'settings.mcp', 'MCP 连接配置 导入 外部工具 integrations'),
  sites(SettingsGroup.apps, 'settings.sites', '网站 账号 登录 团队 site web team'),
  approvals(
    SettingsGroup.system,
    'settings.approvals',
    '批准 鼠标 合成输入 桌面 desktop approval',
  ),
  grants(SettingsGroup.system, 'settings.grants.title', '授权 收回 权限 grants permission'),
  audit(SettingsGroup.system, 'settings.audit', '审计 放行 拒绝 audit denied'),
  privacy(
    SettingsGroup.system,
    'privacy.title',
    '隐私 脱敏 隐藏 邮箱 密码 手机号 令牌 网站登录 安全登录 masking redact personal privacy email website sign-in login',
  ),
  advanced(
    SettingsGroup.advanced,
    'settings.languages',
    '语言 主题 明暗 浅色 深色 外观 断开 重新配对 切换服务端 theme dark light language disconnect',
  );

  const SettingsPage(this.group, this.titleKey, this.keywords);
  final SettingsGroup group;
  final String titleKey;
  final String keywords;

  bool visible(BuildContext context) => switch (this) {
    extensions => AppScope.maybeOf(context)?.extensions.supported ?? false,
    // 新建、改名、启停只在运行 Orbis 的电脑上
    spaces => AppScope.maybeOf(context)?.spaces.canManage ?? false,
    _ => true,
  };

  bool matches(String query, AppStrings s) {
    final parts = [
      s.t(titleKey),
      s.t(menu),
      s.t(group.labelKey),
      keywords,
      if (this == overview && isHostPlatform) '端口 目录 启动配置 port server node',
      if (this == advanced && isMobilePlatform) '通知 电池 notifications battery',
    ].join(' ').toLowerCase();
    return query.split(' ').every(parts.contains);
  }
}

extension SettingsLink on SettingsPage {
  IconData get icon => switch (this) {
    SettingsPage.connect => LucideIcons.smartphone,
    SettingsPage.devices => LucideIcons.monitorSmartphone,
    SettingsPage.advanced => LucideIcons.slidersHorizontal,
    SettingsPage.overview => LucideIcons.server,
    SettingsPage.spaces => LucideIcons.layers,
    SettingsPage.models => LucideIcons.boxes,
    SettingsPage.limits => LucideIcons.messagesSquare,
    SettingsPage.decision => LucideIcons.zap,
    SettingsPage.info => LucideIcons.activity,
    SettingsPage.skills => LucideIcons.bookOpen,
    SettingsPage.lessons => LucideIcons.lightbulb,
    SettingsPage.extensions => LucideIcons.blocks,
    SettingsPage.mcp => LucideIcons.plug,
    SettingsPage.sites => LucideIcons.globe,
    SettingsPage.approvals => LucideIcons.shieldCheck,
    SettingsPage.grants => LucideIcons.keyRound,
    SettingsPage.audit => LucideIcons.scrollText,
    SettingsPage.privacy => LucideIcons.eyeOff,
  };

  String get menu => switch (this) {
    SettingsPage.overview => 'settings.tab.server',
    SettingsPage.lessons => 'settings.nav.lessons',
    SettingsPage.advanced => 'settings.nav.preferences',
    SettingsPage.grants => 'settings.nav.grants',
    _ => titleKey,
  };
}

class SettingsSubnav extends StatefulWidget {
  const SettingsSubnav({
    super.key,
    required this.page,
    required this.select,
    required this.viewportWidth,
  });
  final double viewportWidth;
  final SettingsPage page;
  final ValueChanged<SettingsPage> select;

  @override
  State<SettingsSubnav> createState() => _SettingsSubnavState();
}

class _SettingsSubnavState extends State<SettingsSubnav> {
  final _active = GlobalKey();

  @override
  void initState() {
    super.initState();
    _reveal();
  }

  @override
  void didUpdateWidget(SettingsSubnav oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.page != widget.page ||
        oldWidget.viewportWidth != widget.viewportWidth)
      _reveal();
  }

  void _reveal() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final ctx = _active.currentContext;
      if (ctx != null)
        Scrollable.ensureVisible(
          ctx,
          alignment: .5,
          duration: MediaQuery.disableAnimationsOf(ctx)
              ? Duration.zero
              : Motion.fast,
        );
    });
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final colors = PB.colors(context);
    return DecoratedBox(
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: PB.borderSecondary)),
      ),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        primary: false,
        child: Row(
          children: [
            for (final page in widget.page.group.pages.where((p) => p.visible(context)))
              Semantics(
                key: ValueKey('settings.page.${page.name}'),
                button: true,
                selected: page == widget.page,
                child: InkWell(
                  onTap: () => widget.select(page),
                  borderRadius: BorderRadius.circular(PB.rLg),
                  child: Container(
                    key: page == widget.page ? _active : null,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 12,
                    ),
                    decoration: BoxDecoration(
                      border: Border(
                        bottom: BorderSide(
                          color: page == widget.page
                              ? colors.accentBright
                              : Colors.transparent,
                          width: 2,
                        ),
                      ),
                    ),
                    child: Text(
                      s.t(page.titleKey),
                      style: TextStyle(
                        color: page == widget.page
                            ? colors.accentBright
                            : PB.textTertiary,
                        fontSize: PB.fsBase,
                        fontWeight: page == widget.page
                            ? FontWeight.w600
                            : FontWeight.w500,
                      ),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class SettingsSearchButton extends StatelessWidget {
  const SettingsSearchButton({
    super.key,
    required this.wide,
    required this.onOpen,
  });
  final bool wide;
  final VoidCallback onOpen;
  @override
  Widget build(BuildContext context) {
    final label = L10n.s(context).t('settings.search');
    const key = ValueKey('settings.search.open');
    if (!wide) {
      return IconButton(
        key: key,
        tooltip: label,
        onPressed: onOpen,
        icon: const Icon(LucideIcons.search, size: 18),
      );
    }
    return Material(
      color: SettingsStyle.field,
      shape: RoundedRectangleBorder(
        borderRadius: SettingsStyle.radius,
        side: BorderSide(color: PB.borderTertiary),
      ),
      child: InkWell(
        key: key,
        onTap: onOpen,
        borderRadius: BorderRadius.circular(10),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 8),
          child: Row(
            children: [
              Icon(LucideIcons.search, size: 15, color: PB.textTertiary),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: PB.fsSm, color: PB.textTertiary),
                ),
              ),
              const SizedBox(width: 4),
              Text(
                isMacLike ? '⌘ K' : 'Ctrl K',
                style: SettingsStyle.text(11, color: SettingsStyle.secondary),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 在设置页中按 Ctrl/⌘ K 或点击搜索，可用上下键选择、回车跳转。
class SettingsSearchDialog extends StatefulWidget {
  const SettingsSearchDialog({super.key});
  @override
  State<SettingsSearchDialog> createState() => _SettingsSearchDialogState();
}

class _SettingsSearchDialogState extends State<SettingsSearchDialog> {
  final _controller = TextEditingController();
  final _scroll = ScrollController();
  late final _focus = FocusNode(onKeyEvent: _onKey);
  int _index = 0;
  final _keys = {for (final p in SettingsPage.values) p: GlobalKey()};

  @override
  void dispose() {
    _focus.dispose();
    _controller.dispose();
    _scroll.dispose();
    super.dispose();
  }

  List<SettingsPage> get _results {
    final query = _controller.text.toLowerCase().trim();
    final s = L10n.s(context);
    return SettingsPage.values.where((p) => p.visible(context) && p.matches(query, s)).toList();
  }

  KeyEventResult _onKey(FocusNode node, KeyEvent event) {
    if (event is KeyUpEvent) return KeyEventResult.ignored;
    final key = event.logicalKey;
    if (key != LogicalKeyboardKey.arrowDown &&
        key != LogicalKeyboardKey.arrowUp)
      return KeyEventResult.ignored;
    final pages = _results;
    if (pages.isEmpty) return KeyEventResult.handled;
    setState(
      () => _index =
          (_index + (key == LogicalKeyboardKey.arrowDown ? 1 : -1)) %
          pages.length,
    );
    final ctx = _keys[pages[_index]]?.currentContext;
    if (ctx != null) Scrollable.ensureVisible(ctx, alignment: .5);
    return KeyEventResult.handled;
  }

  void _filter() {
    setState(() => _index = 0);
    if (_scroll.hasClients) _scroll.jumpTo(0);
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final results = _results;
    return Dialog(
      alignment: Alignment.topCenter,
      insetPadding: EdgeInsets.fromLTRB(
        14,
        MediaQuery.viewInsetsOf(context).bottom > 0
            ? 12
            : MediaQuery.sizeOf(context).height * .14,
        14,
        16,
      ),
      clipBehavior: Clip.antiAlias,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 540, maxHeight: 460),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              key: const ValueKey('settings.search.input'),
              focusNode: _focus,
              autofocus: true,
              controller: _controller,
              textInputAction: TextInputAction.search,
              onChanged: (_) => _filter(),
              onSubmitted: (_) {
                // 输入法可能在同一帧送来最后一个字符与搜索操作。
                final matches = _results;
                if (matches.isNotEmpty) Navigator.pop(context, matches[_index]);
              },
              decoration: InputDecoration(
                prefixIcon: const Icon(LucideIcons.search, size: 18),
                hintText: s.t('settings.search'),
                border: InputBorder.none,
                enabledBorder: InputBorder.none,
                focusedBorder: InputBorder.none,
                fillColor: Colors.transparent,
                contentPadding: const EdgeInsets.symmetric(
                  vertical: 18,
                  horizontal: 16,
                ),
                suffixIcon: IconButton(
                  key: const ValueKey('settings.search.clear'),
                  tooltip: s.t(
                    _controller.text.isEmpty
                        ? 'common.close'
                        : 'conn.clearSearch',
                  ),
                  onPressed: () {
                    if (_controller.text.isEmpty) {
                      Navigator.pop(context);
                      return;
                    }
                    _controller.clear();
                    _filter();
                    _focus.requestFocus();
                  },
                  icon: const Icon(LucideIcons.x, size: 16),
                ),
              ),
            ),
            Divider(height: 1, color: PB.borderSecondary),
            Flexible(
              child: SingleChildScrollView(
                controller: _scroll,
                padding: const EdgeInsets.all(8),
                child: Column(
                  children: [
                    if (results.isEmpty)
                      Padding(
                        padding: const EdgeInsets.all(26),
                        child: Text(s.t('settings.emptySearch')),
                      ),
                    for (final (i, p) in results.indexed)
                      Material(
                        key: _keys[p],
                        color: i == _index
                            ? PB.colors(context).accentSoft
                            : Colors.transparent,
                        borderRadius: BorderRadius.circular(9),
                        child: InkWell(
                          onTap: () => Navigator.pop(context, p),
                          borderRadius: BorderRadius.circular(9),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 12,
                            ),
                            child: Row(
                              children: [
                                Icon(
                                  p.icon,
                                  size: 17,
                                  color: i == _index
                                      ? PB.colors(context).accentBright
                                      : PB.textTertiary,
                                ),
                                const SizedBox(width: 12),
                                Expanded(
                                  child: Text(
                                    s.t(p.menu),
                                    style: Theme.of(context)
                                        .textTheme
                                        .titleSmall,
                                  ),
                                ),
                                const SizedBox(width: 10),
                                Flexible(
                                  fit: FlexFit.tight,
                                  child: Text(
                                    s.t(p.group.labelKey),
                                    textAlign: TextAlign.end,
                                    style: TextStyle(
                                      color: PB.textTertiary,
                                      fontSize: PB.fsSm,
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 10),
                                Icon(
                                  i == _index
                                      ? LucideIcons.cornerDownLeft
                                      : LucideIcons.chevronRight,
                                  size: 15,
                                  color: PB.textTertiary,
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
