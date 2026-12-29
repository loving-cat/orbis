import 'package:flutter/material.dart';
import 'package:lucide_icons_flutter/lucide_icons.dart';

import '../model_display.dart';
import '../models.dart';
import '../scope.dart';
import '../l10n/l10n.dart';
import '../theme.dart';
import '../window_chrome.dart';
import 'toast.dart';
import 'blob_avatar.dart';
import 'main_bot_mark.dart';
import 'chat_mode_switch.dart';
import 'bot_run_section.dart';
import 'memory_tab.dart';
import 'bot_appearance_section.dart';
import 'room_library.dart';
import 'room_task_panel.dart';
import 'task_run_sheet.dart';

/// 点聊天顶部的胶囊 → 从右边滑出来的面板。
///
/// 放什么进去的原则：**只放"这一屏聊天里看不到、但你会想问"的东西** ——
/// 这个会话是谁、里面有谁、上下文用得怎么样。
/// 不堆功能入口（那些归「…」菜单），面板一挤就没人看了。
///
/// 群聊多一个「成员」页：那是唯一能**把某个 bot 移出群**的地方，
/// 所以要给它一个显眼的位置。
/// 窄屏（手机）用：面板作为一整页滑进来。
/// 宽屏不要用这个 —— 那边它是**布局里的一栏**（见 HomeShell），
/// 不该有遮罩、也不该盖住聊天，应与其他区域同级，而不是有遮罩的二级菜单。
Future<void> showRoomPanel(BuildContext context, Room room) async {
  await Navigator.of(context).push(
    PageRouteBuilder(
      opaque: false,
      barrierColor: Colors.black.withValues(alpha: 0.35),
      pageBuilder: (ctx, _, __) => WindowChromeRegion(
        leading: false,
        trailing: true,
        child: RoomPanel(room: room, width: 380),
      ),
      transitionsBuilder: (ctx, anim, _, child) => SlideTransition(
        position: Tween(
          begin: const Offset(1, 0),
          end: Offset.zero,
        ).animate(CurvedAnimation(parent: anim, curve: Curves.easeOutCubic)),
        child: child,
      ),
    ),
  );
}

/// 面板本体（宽屏直接当布局的一栏用，窄屏包在路由里）。
class RoomPanel extends StatefulWidget {
  const RoomPanel({super.key, required this.room, this.width});

  final Room room;

  /// 给宽（null = 撑满可用宽度，宽屏当一栏时用）
  final double? width;

  @override
  State<RoomPanel> createState() => _RoomPanelState();
}

class _RoomPanelState extends State<RoomPanel> {
  /// 当前在右栏里查看的任务（null = 显示任务列表）。
  ///
  /// ★ 原来点任务开的是模态弹窗：showDialog 的屏障会吃掉所有手势，
  ///   于是「看任务详情时主对话滚不动」—— 用户明确反馈了这个。
  ///   改成右栏内嵌：详情占右栏，主对话始终可滚。
  String? _openTaskId;
  /// 0 = 详情，1 = 资料库，2 = 成员（只有群才有），3 = 记忆。
  ///
  /// ★ 真正的值存在 AppState 里并落盘 —— 用户点开「资料库」、切个会话
  ///   回来时不该跳回「详情」。
  ///
  /// ★ 注意：**面板不会随会话切换重新挂载**。
  ///   宽屏下它挂在 TweenAnimationBuilder(key: ValueKey(PaneKind.roomPanel))
  ///   下面，切换会话只走 didUpdateWidget，State 是复用的 ——
  ///   原来这里的注释写反了。所以凡是「记在 State 里、又跟会话有关」的东西，
  ///   都必须在 didUpdateWidget 里清掉（见下面 _openTaskId）。
  int get _tab => AppScope.read(context).panelTab;

  /// 整个面板共用的滚动控制器。
  ///
  /// ★ 必须显式给它：Scrollbar 要常显拇指（thumbVisibility）就得有一个
  ///   controller；顺带也让「切会话/切页签回顶部」有地方可调。
  final ScrollController _panelScroll = ScrollController();

  @override
  void dispose() {
    _panelScroll.dispose();
    super.dispose();
  }

  /// 换会话 / 换页签时回到顶部：新内容不该停在上一屏的滚动位置。
  void _jumpTop() {
    if (!_panelScroll.hasClients || _panelScroll.offset <= 0) return;
    _panelScroll.jumpTo(0);
  }

  @override
  void didUpdateWidget(RoomPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    // ★ 切换会话时把「当前在看的任务」清掉。
    //
    //   State 是复用的（见 _tab 上方的说明），不清的话：在 A 会话点开某个
    //   任务详情，切到 B 会话，右栏还在显示 A 的那个任务 —— 用户会以为
    //   那是 B 的任务。
    if (oldWidget.room.id != widget.room.id) {
      _openTaskId = null;
      _jumpTop();
    }
  }

  void _selectTab(int i) {
    // 面板重挂载后要立刻用新 tab 渲染，所以这里同时 setState + 落盘
    setState(() {});
    _jumpTop();
    AppScope.read(context).savePanelTab(i);
  }

  @override
  Widget build(BuildContext context) {
    // 面板也要跟着 state 刷新（移出成员之后名单要立刻变）
    final state = AppScope.of(context);
    final room = state.rooms.firstWhere(
      (r) => r.id == widget.room.id,
      orElse: () => widget.room,
    );
    final isGroup = room.isGroup;
    final ctxInfo = state.contextFor(room.id);
    // 越界兜底：tab 数是按会话变的（只有群才有「成员」），
    // 在群里停在「成员」、切到私聊时要夹回合法范围，否则 switch 会落到 default。
    final tabCount = isGroup ? 4 : 3;
    final tab = _tab.clamp(0, tabCount - 1);

    return Align(
      alignment: Alignment.centerRight,
      child: Material(
        // Overlay/路由里没有 Material 祖先的话，Flutter 会给文字画黄色双下划线
        type: MaterialType.transparency,
        child: Container(
          width: widget.width,
          height: double.infinity,
          decoration: BoxDecoration(
            color: PB.bgPane,
            border: Border(left: BorderSide(color: PB.borderSecondary)),
          ),
          child: _openTaskId == null
              // ★ 整块面板统一滚动：窗口矮的时候，头像区 + 任务区不会再把
              //   四个页签挤没，记忆摘要也能一路滚到最后一张卡；顺带常显滑动条。
              ? Scrollbar(
                  controller: _panelScroll,
                  thumbVisibility: true,
                  interactive: true,
                  child: SingleChildScrollView(
                    key: const ValueKey('room-panel-scroll'),
                    controller: _panelScroll,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        _header(context, room),
                        RoomTaskPanel(
                          roomId: room.id,
                          onOpen: (task) => setState(() => _openTaskId = task.id),
                          onOpenHistory: () => showTaskRunHistorySheet(
                            context, AppScope.read(context), room.id,
                          ),
                        ),
                        _tabs(context, isGroup, tab),
                        Container(height: 1, color: PB.borderTertiary),
                        switch (tab) {
                          0 => _detail(context, room, ctxInfo),
                          // ★ 这两个子组件按会话加 key。
                          //   它们都在 State 里缓存了「这是哪个 bot」并只在 initState
                          //   读一次，切会话时 State 复用就会继续显示上一个会话的内容。
                          //   加 key 让它们跟着会话重建。
                          //
                          //   不给整个 RoomPanel 加 ValueKey(room.id)：会和 S1 的
                          //   GlobalKey 打架，也会让 header 的头像等无谓重建。
                          1 => RoomLibrary(key: ValueKey(room.id), room: room),
                          2 when isGroup => _members(context, room),
                          _ => MemoryTab(key: ValueKey(room.id), room: room),
                        },
                      ],
                    ),
                  ),
                )
              // 看单个任务：顶部返回条固定，详情自己带可见滚动条。
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    _header(context, room),
                    Padding(
                      padding: const EdgeInsets.fromLTRB(10, 8, 10, 0),
                      child: Row(
                        children: [
                          InkWell(
                            onTap: () => setState(() => _openTaskId = null),
                            borderRadius: BorderRadius.circular(4),
                            child: Padding(
                              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(LucideIcons.chevronLeft, size: 14, color: PB.textTertiary),
                                  const SizedBox(width: 2),
                                  Text('任务列表',
                                      style: TextStyle(fontSize: PB.fsXxs, color: PB.textTertiary)),
                                ],
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    Expanded(
                      child: TaskRunDetailInline(
                        state: AppScope.read(context),
                        taskRunId: _openTaskId!,
                      ),
                    ),
                  ],
                ),
        ),
      ),
    );
  }

  Widget _header(BuildContext context, Room room) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final lead = room.leadName;
    final bot = _primaryBot(room);
    final effectiveSlug = !room.isGroup && bot != null
        ? ((bot.model ?? '').trim().isNotEmpty
              ? bot.model!
              : (state.serverInfo?.model ?? ''))
        : '';
    final modelInfo = !room.isGroup && effectiveSlug.isNotEmpty
        ? compactModelDisplay(effectiveSlug, state.modelGroups)
        : null;
    return ChromeSafeHeader(
      child: AvatarHoverScope(
        child: Stack(
          children: [
            const Positioned.fill(child: WindowDragArea()),
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 18, 10, 14),
              child: Column(
                children: [
                  Align(
                    alignment: Alignment.centerRight,
                    child: IconButton(
                      tooltip: s.t('common.close'),
                      onPressed: () {
                        final st = AppScope.read(context);
                        if (st.panelOpen) {
                          st.closePanel();
                        } else {
                          Navigator.of(context).maybePop();
                        }
                      },
                      icon: const Icon(LucideIcons.x, size: 18),
                    ),
                  ),
                  if (room.isGroup)
                    GroupBlobAvatar(
                      seeds: room.botIds,
                      size: 64,
                      animate: false,
                    )
                  else
                    BlobAvatar(
                      seed: room.botIds.isNotEmpty
                          ? room.botIds.first
                          : room.id,
                      color: PB.colorFor(
                        room.botIds.isNotEmpty ? room.botIds.first : room.id,
                      ),
                      size: 64,
                      animate: false,
                    ),
                  const SizedBox(height: 12),
                  Text(
                    room.isGroup ? room.name : (lead ?? room.name),
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: PB.fsLg,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  if (modelInfo != null && !modelInfo.isEmpty) ...[
                    const SizedBox(height: 6),
                    _HeaderModelBadge(
                      info: modelInfo,
                      onTap: () => _selectTab(0),
                    ),
                  ],
                  if (!room.isGroup && bot != null) ...[
                    const SizedBox(height: 12),
                    BotAppearanceSection(key: ValueKey(bot.id), bot: bot),
                  ],
                  if (room.topic.isNotEmpty) ...[
                    const SizedBox(height: 6),
                    Text(
                      room.topic,
                      textAlign: TextAlign.center,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: PB.fsXs,
                        color: PB.textQuaternary,
                        height: 1.5,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _tabs(BuildContext context, bool isGroup, int active) {
    final s = L10n.s(context);
    final tabs = <String>[
      s.t('room.tab.detail'),
      s.t('room.tab.library'),
      if (isGroup) s.t('room.tab.members'),
      s.t('room.tab.memory'),
    ];
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 18),
      child: Row(
        children: [
          for (var i = 0; i < tabs.length; i++)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: InkWell(
                borderRadius: BorderRadius.circular(PB.rFull),
                onTap: () => _selectTab(i),
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 6,
                  ),
                  decoration: BoxDecoration(
                    color: active == i ? PB.bgActive : Colors.transparent,
                    borderRadius: BorderRadius.circular(PB.rFull),
                  ),
                  child: Text(
                    tabs[i],
                    style: TextStyle(
                      fontSize: PB.fsXs,
                      color: active == i ? PB.textPrimary : PB.textTertiary,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  /// 群聊模式切换：open（全员群聊）/ lead（负责人统筹）。
  ///
  /// 点一下立刻 PATCH 到服务端 —— 这是「怎么接话」的行为开关，
  /// 不该藏在设置页里让人找。
  Widget _chatModeRow(BuildContext context, Room room) {
    final s = L10n.s(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 72,
            child: Text(
              s.t('room.chatMode.title'),
              style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
            ),
          ),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Align(
                  alignment: Alignment.centerLeft,
                  child: ChatModeSwitch(
                    mode: room.chatMode,
                    onChanged: (mode) =>
                        AppScope.read(context).updateRoom(room.id, {'chatMode': mode}),
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  room.isOpenChat
                      ? s.t('room.chatMode.openHint')
                      : s.t('room.chatMode.leadHint'),
                  style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _detail(BuildContext context, Room room, ContextInfo? ctx) {
    final s = L10n.s(context);
    String k(int n) => n >= 1000 ? '${(n / 1000).round()}k' : '$n';
    // 外层已经是统一滚动容器：这里只负责内容，别再套一层滚动。
    return Padding(
      padding: const EdgeInsets.fromLTRB(18, 16, 18, 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (room.isGroup) ...[
            _row(s.t('room.field.kind'), s.t('room.kind.group')),
            _row(
              s.t('room.field.members'),
              s.tf('room.members', {'n': room.botIds.length}),
            ),
            _row(s.t('room.field.lead'), room.leadName ?? '—'),
            const SizedBox(height: 6),
            _chatModeRow(context, room),
          ] else
            _row(s.t('room.field.kind'), s.t('room.kind.dm')),
          if (room.lastMessageAt > 0)
            _row(s.t('room.field.lastMessage'), _timeText(room.lastMessageAt)),
          _row(s.t('room.field.messageCount'), '${room.messageCount}'),
          if (ctx != null && ctx.known)
            _row(
              s.t('room.field.context'),
              '${k(ctx.tokens ?? 0)} / ${k(ctx.contextWindow ?? 0)}'
              '（${(ctx.percent ?? 0).round()}%）'
              '${ctx.compacting ? ' · ${s.t('room.compacting')}' : ''}',
            ),
          // ★ 运行参数只在**私聊**里给。
          //
          //   模型 / 思考等级 / 上下文预算都是 **bot 自己的属性**，不是房间的
          //   （Room 上根本没有这些字段）。群聊里有 6 个人，这里只显示负责人
          //   一个人的参数，语义就错了两处：
          //     · 用户以为在调"这个群的模型"，实际改的是负责人这个人在
          //       **所有会话**（包括它自己的私聊）的配置；
          //     · 另外 5 个人的参数完全看不到，也不知道在哪调。
          //
          //   群里要调成员参数，去「成员」页 —— 那里按人列，一行一个人才对。
          if (!room.isGroup) ...[
            if (_primaryBot(room) case final bot?) BotRunSection(bot: bot),
          ],
        ],
      ),
    );
  }

  /// 这个会话里“说了算”的那个 bot：私聊是唯一成员，群聊是负责人
  Bot? _primaryBot(Room room) {
    final state = AppScope.of(context);
    final id = room.isGroup
        ? (room.leadBotId ?? room.botIds.firstOrNull)
        : room.botIds.firstOrNull;
    return id == null ? null : state.botById(id);
  }

  String _timeText(int ms) {
    final d = DateTime.fromMillisecondsSinceEpoch(ms);
    String two(int n) => n.toString().padLeft(2, '0');
    return '${d.month}/${d.day} ${two(d.hour)}:${two(d.minute)}';
  }

  Widget _row(String label, String value) => Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SizedBox(
          width: 72,
          child: Text(
            label,
            style: TextStyle(fontSize: PB.fsXs, color: PB.textTertiary),
          ),
        ),
        Expanded(
          child: Text(
            value,
            style: TextStyle(
              fontSize: PB.fsXs,
              color: PB.textSecondary,
              height: 1.5,
            ),
          ),
        ),
      ],
    ),
  );

  Widget _members(BuildContext context, Room room) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    // 花名册里还没进来的
    final outsiders = state.bots
        .where((b) => !room.botIds.contains(b.id))
        .toList();
    // 外层统一滚动：名单直接铺开，别再嵌套一个 ListView。
    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
        // 说明模型为什么不在这个页面调：它属于人，不属于群。
        // 不写这一句，用户会去详情页找"群的模型"—— 那里现在没有了。
        if (room.isGroup)
          Padding(
            padding: const EdgeInsets.fromLTRB(6, 2, 6, 10),
            child: Text(
              s.t('room.membersModelHint'),
              style: TextStyle(
                fontSize: PB.fsXxs,
                color: PB.textQuaternary,
                height: 1.5,
              ),
            ),
          ),
        for (final id in room.botIds)
          _MemberRow(
            bot: state.botById(id),
            isLead: id == room.leadBotId,
            // 移出群：留一个人在里面（空群没有意义），而且服务端会顺手改掉老大
            canRemove: room.botIds.length > 1,
            onRemove: () => _confirmRemove(context, room, state.botById(id)),
          ),
        if (room.isGroup)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: _AddMemberButton(
              // 还剩几个能加 —— 按钮上直说，省得点开才发现花名册里没人了
              remaining: outsiders.length,
              onTap: outsiders.isEmpty
                  ? null
                  : () => _addMembers(context, room, outsiders),
            ),
          ),
        ],
      ),
    );
  }

  /// 打开"加谁进来"：花名册里还没进来的，多选 + 一个添加入口。
  ///
  /// 为什么是对话框不是底部弹层：桌面上底部弹层是从屏幕最底下窜出来的，
  /// 离用户点的那一下太远（这个项目里已经因为这件事把所有弹层换掉过一轮）。
  Future<void> _addMembers(
    BuildContext context,
    Room room,
    List<Bot> candidates,
  ) async {
    final s = L10n.s(context);
    final state = AppScope.read(context);
    final picked = <String>{};
    final q = TextEditingController();
    var query = '';

    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setLocal) {
          final shown = query.isEmpty
              ? candidates
              : candidates
                    .where(
                      (b) =>
                          b.name.toLowerCase().contains(query) ||
                          b.tagline.toLowerCase().contains(query),
                    )
                    .toList();
          return AlertDialog(
            backgroundColor: PB.bgElevated,
            title: Text(
              s.tf('room.addWho', {'room': room.name}),
              style: const TextStyle(fontSize: PB.fsLg),
            ),
            content: SizedBox(
              width: 380,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (candidates.length > 6) ...[
                    TextField(
                      controller: q,
                      autofocus: true,
                      onChanged: (v) =>
                          setLocal(() => query = v.trim().toLowerCase()),
                      decoration: InputDecoration(
                        isDense: true,
                        hintText: s.t('room.searchMembers'),
                      ),
                    ),
                    const SizedBox(height: 8),
                  ],
                  Flexible(
                    child: shown.isEmpty
                        ? Padding(
                            padding: const EdgeInsets.symmetric(vertical: 18),
                            child: Text(
                              s.t('room.noMatch'),
                              style: TextStyle(
                                fontSize: PB.fsSm,
                                color: PB.textTertiary,
                              ),
                            ),
                          )
                        : ListView(
                            shrinkWrap: true,
                            children: [
                              for (final b in shown)
                                CheckboxListTile(
                                  dense: true,
                                  contentPadding: EdgeInsets.zero,
                                  value: picked.contains(b.id),
                                  onChanged: (v) => setLocal(
                                    () => v == true
                                        ? picked.add(b.id)
                                        : picked.remove(b.id),
                                  ),
                                  secondary: BlobAvatar(
                                    seed: b.id,
                                    color: PB.colorFor(b.id),
                                    emoji: b.emoji,
                                    size: 30,
                                    animate: false,
                                  ),
                                  title: Text(
                                    b.name,
                                    style: const TextStyle(fontSize: PB.fsSm),
                                  ),
                                  subtitle: b.tagline.trim().isEmpty
                                      ? null
                                      : Text(
                                          b.tagline.trim(),
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(
                                            fontSize: PB.fsXs,
                                            color: PB.textTertiary,
                                          ),
                                        ),
                                ),
                            ],
                          ),
                  ),
                ],
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx, false),
                child: Text(s.t('common.cancel')),
              ),
              FilledButton(
                onPressed: picked.isEmpty
                    ? null
                    : () => Navigator.pop(ctx, true),
                child: Text(
                  picked.isEmpty
                      ? s.t('common.add')
                      : s.tf('room.addN', {'n': picked.length}),
                ),
              ),
            ],
          );
        },
      ),
    );

    q.dispose();
    if (ok != true || picked.isEmpty) return;
    await state.addBotsToRoom(room.id, picked.toList());
    if (!context.mounted) return;
    toast(context, s.tf('room.added', {'room': room.name}));
  }

  Future<void> _confirmRemove(BuildContext context, Room room, Bot? bot) async {
    if (bot == null) return;
    final s = L10n.s(context);
    final state = AppScope.read(context);
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: PB.bgElevated,
        title: Text(
          s.tf('room.removeTitle', {
            'name': '${botSymbolText(bot)}${bot.name}', 'room': room.name,
          }),
          style: const TextStyle(fontSize: PB.fsLg),
        ),
        content: Text(
          s.t('room.removeBody'),
          style: TextStyle(
            fontSize: PB.fsSm,
            color: PB.textSecondary,
            height: 1.6,
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(s.t('common.cancel')),
          ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: PB.danger),
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(s.t('room.remove')),
          ),
        ],
      ),
    );
    if (ok != true || !context.mounted) return;
    await state.removeBotFromRoom(room.id, bot.id);
    if (!context.mounted) return;
    toast(context, s.tf('room.removed', {'name': bot.name}));
  }
}

class _MemberRow extends StatelessWidget {
  const _MemberRow({
    required this.bot,
    required this.isLead,
    required this.canRemove,
    required this.onRemove,
  });

  final Bot? bot;
  final bool isLead;
  final bool canRemove;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final b = bot;
    if (b == null) return const SizedBox.shrink();
    final state = AppScope.of(context);
    final modelInfo = (b.model ?? '').trim().isNotEmpty
        ? compactModelDisplay(b.model, state.modelGroups)
        : null;
    return AvatarHoverScope(
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                BlobAvatar(
                  seed: b.id,
                  color: PB.colorFor(b.id),
                  size: 30,
                  animate: false,
                  followPointer: false,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        b.name,
                        style: TextStyle(
                          fontSize: PB.fsSm,
                          color: PB.textPrimary,
                        ),
                      ),
                      if (modelInfo != null && !modelInfo.isEmpty)
                        Tooltip(
                          message: modelInfo.fullSlug,
                          child: Text(
                            modelInfo.combined,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: PB.fsXxs,
                              color: PB.textQuaternary,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
                if (isLead)
                  Padding(
                    padding: const EdgeInsets.only(right: 8),
                    child: Text(
                      s.t('room.lead'),
                      style: TextStyle(
                        fontSize: PB.fsXxs,
                        color: PB.textQuaternary,
                      ),
                    ),
                  ),
                if (canRemove)
                  TextButton(
                    onPressed: onRemove,
                    child: Text(
                      s.t('common.remove'),
                      style: TextStyle(
                        fontSize: PB.fsXs,
                        color: PB.danger,
                      ),
                    ),
                  ),
              ],
            ),
            Padding(
              padding: const EdgeInsets.only(left: 40, top: 6, bottom: 10),
              child: BotAppearanceSection(key: ValueKey(b.id), bot: b),
            ),
          ],
        ),
      ),
    );
  }
}

/// 「添加成员」：一条虚位以待的按钮 —— 不抢成员行的视觉权重，
/// 但一眼能看出"这里还能加人"（自己加 bot，不用先跟主控说）。
class _AddMemberButton extends StatefulWidget {
  const _AddMemberButton({required this.remaining, this.onTap});

  /// 花名册里还剩几个没进来的（0 → 置灰并说明原因）
  final int remaining;
  final VoidCallback? onTap;

  @override
  State<_AddMemberButton> createState() => _AddMemberButtonState();
}

class _AddMemberButtonState extends State<_AddMemberButton> {
  bool _hover = false;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final enabled = widget.onTap != null;
    final fg = enabled
        ? (_hover ? PB.textPrimary : PB.textSecondary)
        : PB.textQuaternary;
    return MouseRegion(
      cursor: enabled ? SystemMouseCursors.click : SystemMouseCursors.basic,
      onEnter: (_) => setState(() => _hover = true),
      onExit: (_) => setState(() => _hover = false),
      child: GestureDetector(
        onTap: widget.onTap,
        child: Container(
          height: 40,
          decoration: BoxDecoration(
            color: enabled && _hover ? PB.bgHover : Colors.transparent,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: enabled && _hover ? PB.borderSecondary : PB.borderTertiary,
            ),
          ),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(LucideIcons.plus, size: 15, color: fg),
              const SizedBox(width: 7),
              Text(
                enabled ? s.t('room.addMember') : s.t('room.allMembersAdded'),
                style: TextStyle(fontSize: PB.fsSm, color: fg),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _HeaderModelBadge extends StatelessWidget {
  const _HeaderModelBadge({required this.info, required this.onTap});

  final CompactModelInfo info;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final groupColor = info.groupId.isNotEmpty
        ? PB.colorFor(info.groupId)
        : PB.textTertiary;
    final tip = info.groupName.isNotEmpty && info.groupName != info.groupTag
        ? '${info.groupName} / ${info.modelId}'
        : info.fullSlug;

    return Tooltip(
      message: tip,
      child: Material(
        key: const ValueKey('panel-model-badge'),
        color: PB.bgBubble,
        borderRadius: BorderRadius.circular(PB.rFull),
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(PB.rFull),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(PB.rFull),
              border: Border.all(color: PB.borderTertiary),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (info.hasGroup) ...[
                  Container(
                    width: 6,
                    height: 6,
                    decoration: BoxDecoration(
                      color: groupColor,
                      shape: BoxShape.circle,
                    ),
                  ),
                  const SizedBox(width: 5),
                  Text(
                    info.groupTag,
                    style: TextStyle(
                      fontSize: PB.fsXxs,
                      fontWeight: FontWeight.w600,
                      color: groupColor,
                    ),
                  ),
                  const SizedBox(width: 5),
                  Text(
                    '·',
                    style: TextStyle(
                      fontSize: PB.fsXxs,
                      color: PB.textQuaternary,
                    ),
                  ),
                  const SizedBox(width: 5),
                ],
                Flexible(
                  child: Text(
                    info.modelLabel,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: PB.fsXxs,
                      fontWeight: FontWeight.w500,
                      color: PB.textSecondary,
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
