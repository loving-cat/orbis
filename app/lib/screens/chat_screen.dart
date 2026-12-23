import 'dart:async';
import 'dart:io';

import '../widgets/chief_summary_card.dart';
import '../widgets/appear_once.dart';
import '../widgets/diagnostics_sheet.dart';

import 'dart:math' as math;

import 'package:desktop_drop/desktop_drop.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:file_picker/file_picker.dart';
import 'package:image_picker/image_picker.dart';
import 'package:url_launcher/url_launcher.dart';

import '../app_state.dart';
import '../attachment_preview_request.dart';
import '../chat_input_action.dart';
import '../chat_layout.dart';
import '../l10n/l10n.dart';
import '../chat_scroll_follow.dart';
import '../chat_link_resolver.dart';
import '../clipboard_image.dart';
import '../models.dart';
import '../paste_paths.dart';
import '../progress_messages.dart';
import '../scope.dart';
import '../task_kanban_model.dart';
import '../desktop_shortcuts.dart';
import '../markdown_inline.dart';
import '../theme.dart';
import '../window_chrome.dart';
import '../widgets/composer_palette.dart';
import '../widgets/composer_paste_menu.dart';
import '../widgets/message_anchor_rail.dart';
import '../widgets/no_scrollbar.dart';
import '../widgets/streaming_markdown_view.dart';
import '../widgets/toast.dart';
import '../widgets/anchored_menu.dart';
import '../widgets/activity_monitor.dart';
import '../widgets/attachment_view.dart';
import '../widgets/attachment_preview_router.dart';
import '../widgets/avatar_life.dart';
import '../widgets/ask_card.dart';
import '../widgets/approval_card.dart';
import '../widgets/confirmation_card.dart';
import '../platform.dart';
import '../widgets/blob_avatar.dart';
import '../widgets/context_chip.dart';
import '../widgets/floating_menu.dart';
import '../widgets/md_text.dart';
import '../widgets/progress_notice.dart';
import '../widgets/reaction_bar.dart';
import '../widgets/msg_quote_strip.dart';
import '../widgets/msg_ref_chip.dart';
import '../widgets/changed_files.dart';
import '../widgets/task_board.dart';
import '../widgets/automation_sheet.dart';
import '../widgets/tool_steps.dart';
import '../widgets/browser_pane.dart';
import '../widgets/room_panel.dart';
import '../widgets/message_actions.dart';
import '../widgets/teach_dialog.dart';
import '../widgets/user_msg_error_hint.dart';

import 'package:lucide_icons_flutter/lucide_icons.dart';

/// 「还在思考」的纯空占位：活着、没正文、没附件、没报错。
///
/// 这类消息**不该进可见列表**：它没有 `ValueKey`、渲染成 `SizedBox.shrink()`，
/// 却仍然占着 display / keyIndex / prev-next 里的一个位置 —— 并发流式时顺序一变，
/// 整块就会重排 + 重播入场动画（用户说的"抽搐"）。
/// 思考状态本身已经有左下角的 ActivityMonitor 胶囊在显示。
bool isGhostThinkingPlaceholder(Msg m) =>
    m.isLive &&
    m.text.trim().isEmpty &&
    m.attachments.isEmpty &&
    (m.error ?? '').isEmpty;

/// 列表显示顺序：过滤掉纯思考空占位（见 [isGhostThinkingPlaceholder]），其余保持原序。
List<Msg> displayOrderMsgs(List<Msg> msgs) =>
    msgs.where((m) => !isGhostThinkingPlaceholder(m)).toList(growable: false);

/// 终止的气泡要不要整条隐藏。
///
/// ★ 只有**彻底没出正文**的空壳才隐藏（那是用户按 Esc 留下的占位）。
///   一旦它已经吐出过正文（服务端会在打断时把正文保住并标 `meta.interrupted`），
///   这条就是用户唯一能看到的产物 —— 绝不能因为 `status: 'aborted'` 就整条抹掉
///   （真机：用户补一句话，Bot 刚写的一大段回复当场消失）。
bool hidesAbortedMessage(Msg m) => m.isAborted && m.text.trim().isEmpty;

class ChatScreen extends StatefulWidget {
  const ChatScreen({
    super.key,
    required this.room,
    this.initialText,
    this.embedded = false,
    this.overlayCovered = false,
    this.isActive = true,
  });

  final Room room;
  final String? initialText;

  /// 宽屏分栏里嵌在右边时，不显示返回键
  final bool embedded;

  /// HomeShell 正在显示模态遮罩（右栏/浏览器浮层），此时不能自动抢回焦点。
  final bool overlayCovered;

  /// 这个房间正在被看吗？
  ///
  /// 宽屏下的房间保活栈会同时挂多个 ChatScreen，隐藏的那几个 active = false：
  /// 不抢焦点、不因为未读计数 setState、不往根 Overlay 上挂任务浮层。
  /// 窄屏单独路由时恒为 true，行为与改前一致。
  final bool isActive;

  @override
  State<ChatScreen> createState() => _ChatScreenState();
}

/// 「@所有人」在候选列表里的合成条目。
///
/// 它不是一个真 bot：id 用固定前缀，服务端 `parseMentions` 认 `@所有人` / `@all`
/// 为「叫上除自己外的全部成员」。名字与说明按当前语言取（英文界面插入 `@all`）。
Bot mentionAllBot(AppStrings s) => Bot(
  id: '__all__',
  name: s.t('chat.mentionAll'),
  emoji: '📣',
  tagline: s.t('chat.mentionAllHint'),
);

/// `@` 后面的查询是不是在找「所有人」
bool _matchesAllAlias(String q) {
  if (q.isEmpty) return true;
  const aliases = ['all', '所有', '全体', '大家', '全员', '所有人'];
  return aliases.any((a) => a.contains(q) || q.contains(a));
}

class _ChatScreenState extends State<ChatScreen> with WidgetsBindingObserver {
  /// 任务按钮的锚点：任务浮层要贴着它弹出。
  final _taskAnchor = GlobalKey();

  /// 上一次已经提示过的错误"指纹"：同样的原因不再重复弹窗。
  String? _lastToastedErrorKey;

  /// 错误指纹：把变化的部分（次数、耗时、数字）抹掉，只留原因。
  ///
  /// 这样「接口不稳定（第 2 次）」和「接口不稳定（第 3 次）」算同一个原因，
  /// 只提示一次；而「接口不稳定」和「key 已失效」是不同的，会各提示一次。
  static String _errorDedupeKey(String message) {
    return message
        .replaceAll(RegExp(r'第\s*\d+\s*次'), '')
        .replaceAll(RegExp(r'\d+(?:\.\d+)?\s*(?:ms|s|秒|毫秒)'), '')
        .replaceAll(RegExp(r'HTTP\s*\d{3}'), 'HTTP')
        .replaceAll(RegExp(r'\s+'), ' ')
        .trim();
  }

  /// 三个点按钮的锚点：更多菜单要贴着它弹出。
  final _moreAnchor = GlobalKey();

  /// ★ 用同帧贴底的控制器：并发多 Bot 流式换行时，气泡长高会在**本帧布局期**
  ///   就把偏移贴到新的底部，不再出现「第 N 帧下顶、第 N+1 帧才上拽」的锯齿
  ///   （真机表现是整块聊天区上下抽搐）。`reverse: false` 与锚点坐标语义不变。
  late final StickyBottomScrollController _scroll =
      StickyBottomScrollController(shouldStickToBottom: _shouldStickToBottom);

  /// 右侧滚动滑块。滚动通知只能从包着 ListView 的那层转给它 ——
  /// 它在 Stack 里是 ListView 的兄弟节点，自己收不到 Scroll 通知。
  final GlobalKey<MessageAnchorRailState> _railKey =
      GlobalKey<MessageAnchorRailState>();

  /// 上一次触发追底时的"内容指纹"（条数 + 末条 id + 末条长度）。
  /// 内容没变就不重复追底，避免流式输出期间每帧都排一轮。
  String? _lastFollowKey;

  /// 已经上屏过的消息 id：同一条消息**只播一次**入场动画。
  ///
  /// 顺序变化 / 列表重建会重新挂载 widget；不记住的话 `AppearOnce` 会再播一遍
  /// 240ms、8px 的位移动画 —— 群聊并发时整屏就是"一块一块地跳"。
  final Set<String> _appearedMsgIds = <String>{};

  /// 让消息只在第一次出现时播入场动画。
  ///
  /// ★ 返回的**永远是 `AppearOnce`**（同一个 widget 类型 + 同一把 key）：
  ///   以前第二次 build 会换成 `KeyedSubtree` —— 类型一变，Flutter 就把整棵子树
  ///   卸载重建：流式 Markdown、选区、浮层全部重新 init，输入/滚动跟着抖。
  ///   现在只是把 `animate` 置 false（内部直接定妆，0 Ticker）。
  Widget _appearOnce(String id, Widget child) {
    final firstTime = _appearedMsgIds.add(id);
    return AppearOnce(key: ValueKey(id), animate: firstTime, child: child);
  }

  final _input = TextEditingController();
  final _focus = FocusNode();
  AppState? _state;
  late final int _connectionEpoch;
  late final ChatScrollFollow _scrollFollow;
  bool get _stick => _scrollFollow.following;

  /// 同帧纠偏的判据：与 `ChatScrollFollow` 的「追底状态机」完全同源 ——
  /// 用户上翻 / 拖滚动条 / 有动画在跑 / 拖拽后待恢复，一律不贴底。
  /// （`_scrollFollow` 在 initState 里创建；布局期它一定已经存在。）
  bool _shouldStickToBottom() {
    if (!mounted) return false;
    return _scrollFollow.stickToBottom;
  }

  /// 往上翻的时候又来了几条新消息 —— 显示在"回到底部"那个按钮上。
  /// 这样用户知道"下面有多少没看"，而不是只看到一个箭头。
  int _unreadWhileUp = 0;
  String? _lastMsgId;

  /// ★ 冷开尾部优先：_windowStart = 当前已挂载的第一条消息下标（0 = 全挂）。
  ///   200 条历史的群首次打开只挂末尾 30 条，滚到顶附近再往前扩 40 条。
  int _windowStart = 0;
  bool _windowReady = false;

  /// ★ 列表记忆化：签名不变就复用上一次的 display / 分组 / key 表。
  ///   避免别的房间流式输出时把本房间几百条消息重新排序一遍。
  int? _listSignatureCache;
  List<Msg> _displayCache = const [];
  Map<int, List<Msg>> _progressGroupsCache = const {};
  Map<Key, int> _keyIndexCache = const {};
  String? _shownError;
  final List<Attachment> _pending = [];
  bool _uploading = false;

  /// 正在把文件拖到窗口上（给一个明确的落点提示）
  bool _draggingOver = false;

  /// 防止“粘贴路径 → 转附件”自己重入（清空文本也会触发监听）
  bool _convertingPaste = false;
  /// 上一次输入框全文（用于算「本次真正新增的子串」）。
  ///
  /// 只记长度不够：历史内容里可能本来就有 `/` 或 URL，中文 IME 上屏 2~8 字时
  /// 长度差 > 1 且全文含 `/` → 会误触发一次同步文件系统探测（打字卡顿的根因之一）。
  String _lastInputText = '';

  /// 输入框 `@成员` / `/` 快捷指令浮层状态。
  ///
  /// ★ 这三个状态每敲一个字符都可能变。以前它们走 `setState`，等于每敲一下
  ///   `@`/`/` 都把整页 ChatScreen（含几百条消息）重建一次 —— 中文输入法下就是
  ///   「打字掉帧」。现在收敛到局部 notifier，只重绘浮层本身。
  String _lastTriggerSig = '';
  String? _escapedTriggerKey;
  final ValueNotifier<int> _paletteIndex = ValueNotifier<int>(0);
  /// 浮层内容的代次：变了才重算候选（触发字符/转义状态变化时 ++）。
  final ValueNotifier<int> _paletteTick = ValueNotifier<int>(0);

  /// 正在引用回复的目标消息
  Msg? _replyingTo;

  /// 已挂载消息行的上下文索引，供引用跳转使用
  final Map<String, BuildContext> _msgContexts = {};
  final Map<String, double> _measuredMsgHeights = {};
  double? _lastMeasureWidth;
  final ValueNotifier<bool> _railDragging = ValueNotifier<bool>(false);
  String? _highlightedMsgId;

  /// 任务浮层已打开时的关闭句柄 —— 再点一次顶栏按钮就关掉它。
  VoidCallback? _closeTaskBoard;

  /// 刚被“点外面”关掉的时刻：用来吞掉同一次点击里反触发的那一下。
  DateTime? _taskBoardClosedAt;
  Timer? _highlightTimer;
  /// 用户正在输入（驱动头像 listening 表情）。局部 notifier，不重建整页。
  final ValueNotifier<bool> _userTypingActive = ValueNotifier<bool>(false);
  Timer? _typingIdleTimer;
  String _lastObservedTypingText = '';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // 首拉一次主控汇总（重连时服务端会重推 summaries.updated，这里只兜首次进页面）
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      AppScope.read(context).loadSummaries(); // read：post-frame 里不该再注册依赖
      // 首次进入：焦点常被侧栏按钮拿走，主动还给输入框（不抢搜索框）
      _keepComposerFocused(reclaimFromNonEditable: true);
    });
    _scrollFollow = ChatScrollFollow(
      _scroll,
      onFollowingChanged: (following) {
        if (!mounted) return;
        setState(() {
          if (following) _unreadWhileUp = 0;
        });
      },
    );
    if (widget.initialText != null) {
      _input.text = widget.initialText!;
      _input.selection = TextSelection.collapsed(offset: _input.text.length);
    }
    _lastInputText = _input.text;
    _lastObservedTypingText = _input.text;
    _input.addListener(_absorbPastedPaths);
    _input.addListener(_onInputTriggerChanged);
    _input.addListener(_onInputTypingChanged);
    // 滚轮/触控板也算用户滚动：滚动通知本身分不出「滚轮」和「被动偏移」，
    // 记一下指针信号，见 _onScrollNotification。
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_state == null) {
      _state = AppScope.read(context);
      _connectionEpoch = _state!.connectionEpoch;
      _state!.openRoom(widget.room.id);
      unawaited(_state!.loadMessages(widget.room.id));
      // 切换会话会销毁当前 ChatScreen；这里先接草稿监听，再恢复上次输入。
      _input.addListener(_saveDraft);
      if (widget.initialText == null) {
        final draft = _state!.draftFor(widget.room.id);
        if (draft.isNotEmpty) {
          _input.text = draft;
          _input.selection = TextSelection.collapsed(offset: draft.length);
          _lastInputText = draft;
        }
      }
      // 新消息计数：只在"往上翻着"的时候累加。
      // 用 state 的 notify（每来一条消息一次），不用 streamTick（那是 80ms 一次的
      // 流式增量，会把计数冲成天文数字）。
      _state!.addListener(_countIfScrolledUp);
      FocusManager.instance.addListener(_onFocusChanged);
    }
  }

  void _saveDraft() {
    if (_state?.connectionEpoch == _connectionEpoch) _state?.setDraft(widget.room.id, _input.text);
  }
  /// 保活栈里的「隐藏 ↔ 显示」切换。
  ///
  /// 隐藏：把挂在根 Overlay 上的任务浮层收掉（不收会留在别的房间上面）、
  /// 停掉打字状态计时器、排掉焦点 —— 隐藏房间不能抢当前房间的输入。
  /// 显示：重新打开房间（清未读 + activeRoomId），消息还没加载就补拉，
  /// 并同步末条 id（否则回来第一条新消息会被算成未读）。
  @override
  void didUpdateWidget(ChatScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.isActive == widget.isActive) return;
    if (!widget.isActive) {
      _closeTaskBoard?.call();
      _closeTaskBoard = null;
      _typingIdleTimer?.cancel();
      _typingIdleTimer = null;
      _userTypingActive.value = false;
      if (_focus.hasFocus) _focus.unfocus();
      return;
    }
    final state = _state;
    if (state != null) {
      state.openRoom(widget.room.id);
      final loaded = state.messages[widget.room.id];
      if (loaded == null) unawaited(state.loadMessages(widget.room.id));
      _lastMsgId = (loaded == null || loaded.isEmpty) ? null : loaded.last.id;
    }
    if (!widget.overlayCovered) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _keepComposerFocused(reclaimFromNonEditable: true);
      });
    }
  }

  void _onInputTypingChanged() {
    final text = _input.text;
    if (text == _lastObservedTypingText) return;
    _lastObservedTypingText = text;
    if (text.trim().isEmpty) {
      _typingIdleTimer?.cancel();
      _typingIdleTimer = null;
      _userTypingActive.value = false;
      return;
    }
    _userTypingActive.value = true;
    _typingIdleTimer?.cancel();
    if (!WidgetsBinding.instance.runtimeType.toString().contains('Test')) {
      _typingIdleTimer = Timer(const Duration(milliseconds: 2500), () {
        _typingIdleTimer = null;
        if (mounted) _userTypingActive.value = false;
      });
    }
  }

  void _countIfScrolledUp() {
    // 隐藏房间（保活栈里不活跃的）只保留已读游标，不做未读计数：
    // 否则它在后台 setState，白白重建一棵看不见的子树。
    final list = _state?.messages[widget.room.id] ?? const [];
    final lastId = list.isEmpty ? null : list.last.id;
    if (lastId == _lastMsgId) return;
    _lastMsgId = lastId;
    if (!widget.isActive) return;
    if (!_stick && mounted) setState(() => _unreadWhileUp++);
  }

  @override
  void dispose() {
    // 切房间/退出时把任务浮层一起收掉：
    //   它挂在根 Overlay 上，不收就会留在新房间上面。
    _closeTaskBoard?.call();
    _closeTaskBoard = null;
    WidgetsBinding.instance.removeObserver(this);
    _highlightTimer?.cancel();
    _highlightTimer = null;
    _typingIdleTimer?.cancel();
    _typingIdleTimer = null;
    _msgContexts.clear();
    _measuredMsgHeights.clear();
    _railDragging.dispose();
    _paletteIndex.dispose();
    _paletteTick.dispose();
    _userTypingActive.dispose();
    _state?.removeListener(_countIfScrolledUp);
    FocusManager.instance.removeListener(_onFocusChanged);
    // ★ 保活栈淘汰旧房间时，不能把**当前活跃房间**的 activeRoomId 清掉
    if (_state?.connectionEpoch == _connectionEpoch && _state?.activeRoomId == widget.room.id) _state?.openRoom(null);
    _scrollFollow.dispose();
    _scroll.dispose();
    _input.removeListener(_absorbPastedPaths);
    _input.removeListener(_onInputTriggerChanged);
    _input.removeListener(_onInputTypingChanged);
    _input.removeListener(_saveDraft);
    _input.dispose();
    _focus.dispose();
    super.dispose();
  }

  /// 焦点一变就排一次"兜底检查"。
  ///
  /// 为什么不能只在 build 里排：焦点丢了**不等于界面要重建** ——
  /// 比如回车提交之后，Flutter 不会因为焦点变化就把整个 ChatScreen 重build，
  /// 于是那时候注册的帧后回调根本不会跑。
  void _onFocusChanged() {
    // 隐藏房间不参与焦点抢夺（否则切组时两边互相 unfocus/requestFocus）
    if (!widget.isActive) return;
    // 延后一帧再判：对话框 / 悬浮菜单通常在同一帧里就把焦点拿走了，
    // 等一帧再看，能少抢很多次
    WidgetsBinding.instance.addPostFrameCallback((_) => _keepComposerFocused());
  }

  /// 点了但没拖动？（拖是选字，不能打断）
  Offset? _tapDown;
  Duration _tapAt = Duration.zero;

  /// 把**文本输入连接**重开一次。
  ///
  /// 解决的问题：发送第一条消息后想输入第二条，输入框没有聚焦、
  /// 点击也无效，直接没法输入。
  ///
  /// 其实**点击是能聚焦的** —— 边框变亮、光标也出来了。所以不是"点不动"，
  /// 是**键盘输入这条路断了**：Dart 侧 `hasFocus` 还是 true，但引擎那边的
  /// 文本输入连接已经废了，键盘事件根本到不了 Dart。
  ///
  /// 为什么"再点一下"救不回来：输入框**已经**聚焦了，没有状态变化，
  /// 引擎不会重新 attach。必须先 unfocus、下一帧再 requestFocus，
  /// 才会有一次真正的 detach/attach。
  void _reattachInput() {
    if (!mounted || !_focus.hasFocus) return;
    _focus.unfocus();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _focus.requestFocus();
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    super.didChangeAppLifecycleState(state);
    if (state != AppLifecycleState.resumed) return;
    // ★ 只在「这个房间正在被看、输入框真的有焦点、且没在 IME 组词」时才重连。
    //   后台保活房间/切窗回来正在打字时，unfocus→requestFocus 会把组词打断。
    final composing = _input.value.composing;
    final inIme = composing.isValid && !composing.isCollapsed;
    if (!mounted || !widget.isActive || widget.overlayCovered || !_focus.hasFocus || inIme) {
      return;
    }
    _reattachInput();
  }

  /// 点了输入框（但没拖）但键盘还是没反应 —— 顺手重连一次。
  ///
  /// 拖不算（拖是选中文字，不能打断）；没聚焦时也不插手，
  /// 让正常的“点一下聚焦”自己走。
  Widget _tapToReattach(Widget child) {
    // ★ 输入框与内容列对齐：宽屏时正文左右留白变大，输入框必须跟着缩，
    //   否则看起来比消息宽一截（窄栏则保持最小边距，右 24 避开锚点轨）。
    return LayoutBuilder(
      builder: (ctx, box) {
        final layout = chatLayoutFor(box.maxWidth);
        final leftPad = widget.room.isGroup
            ? math.max(12.0, layout.sidePad - 42)
            : layout.sidePad;
        return Listener(
          // translucent：自己看得到事件，子控件（输入框、发送键）一样收得到
          behavior: HitTestBehavior.translucent,
          onPointerDown: (e) {
            // ★ 只接鼠标左键（触屏也是 primary）。右键/中键是上下文菜单：
            //   如果在这里记了"一次点击"，松手时下面的 _reattachInput() 会把
            //   TextField 刚弹出的右键菜单当场 unfocus 掉（实机表现＝右键没反应）。
            if (e.buttons != kPrimaryButton) {
              _tapDown = null;
              return;
            }
            // ★ macOS 的 Ctrl+左键等同右键菜单，同样不能当成普通点击。
            if (defaultTargetPlatform == TargetPlatform.macOS &&
                HardwareKeyboard.instance.isControlPressed) {
              _tapDown = null;
              return;
            }
            _tapDown = e.position;
            // ★ 用事件自带的时间戳（而不是 DateTime.now）：测试里 pump 推进的是
            //   假时钟，真实墙钟不会动；用事件时间才能被回归测试覆盖。
            _tapAt = e.timeStamp;
          },
          onPointerUp: (e) {
            final down = _tapDown;
            _tapDown = null;
            if (down == null) return;
            if ((e.position - down).distance > 6) return;
            // ★ 300ms 上限：触屏长按（>=500ms）会弹出粘贴菜单，松手时别把它关掉
            if (e.timeStamp - _tapAt > const Duration(milliseconds: 300)) {
              return;
            }
            // ★ 有选区（双击选词、准备右键复制）时不动焦点。
            if (!_input.selection.isCollapsed) return;
            // ★ 已经聚焦时**绝不** unfocus 再 requestFocus：那会每次点击都把 IME
            //   连接断一次（移光标/改选区都变成卡一下）。只在没焦点时补一下。
            if (!_focus.hasFocus) _focus.requestFocus();
          },
          child: Padding(
            padding: EdgeInsets.only(left: leftPad, right: layout.rightPad),
            child: child,
          ),
        );
      },
    );
  }

  /// 把焦点兜回输入框 —— 但**只在"无主"时**。
  ///
  /// 为什么需要：回车提交之后框架会先把焦点从输入框收走；如果这时没有别的控件
  /// 接管，焦点就落在"空"上，得再点一下输入框才能接着打。
  ///
  /// 三条不抢的规则（避免把别人的焦点抢歪）：
  ///   · 上面压着别的页面（设置页）→ 不抢
  ///   · 当前焦点在一个**具体控件**上（对话框输入框、悬浮菜单的 Focus）→ 不抢
  ///   · 焦点已经在自己身上 → 不用抢
  /// 只有"焦点落在空 scope 上"（也就是没人要）时才拿回来。
  /// [reclaimFromNonEditable]：焦点被**非输入控件**拿走时也抢回来。
  ///
  /// 场景：点左侧房间列表的 InkWell 切房 → 焦点落在按钮上，敲键盘完全没反应。
  /// 只在这种「明确切回房间 / 首次进入」的时机用；常规帧后兜底仍保持保守。
  /// 绝不抢搜索框、弹窗输入框（它们的焦点属于 EditableText）。
  void _keepComposerFocused({bool reclaimFromNonEditable = false}) {
    if (!mounted ||
        widget.overlayCovered ||
        !widget.isActive ||
        _focus.hasFocus) {
      return;
    }
    final route = ModalRoute.of(context);
    if (route != null && !route.isCurrent) return;
    final primary = FocusManager.instance.primaryFocus;
    final primaryContext = primary?.context;
    final onEditable = primaryContext != null &&
        (primaryContext.widget is EditableText ||
            primaryContext.findAncestorWidgetOfExactType<EditableText>() != null);
    // ★ 判"有没有人持有焦点"要看**类型**，不要看 context.widget：
    //   `unfocus()` 之后主焦点会落到祖先的 FocusScopeNode 上（那就是"无主"），
    //   而 FocusScope 这个 widget 在树里不一定就是 FocusScope 类型 ——
    //   按 context.widget 判会误判成"有人持有"，兜底就永远不生效。
    final ownerless = primary == null || primary is FocusScopeNode;
    final reclaim = reclaimFromNonEditable && !onEditable;
    if (!ownerless && !reclaim) return;
    _focus.requestFocus();
  }

  Future<void> _send({bool flushMerge = true}) async {
    final text = _input.text;
    final files = List<Attachment>.from(_pending);
    final reply = _replyingTo;
    if (text.trim().isEmpty && files.isEmpty) return;

    final state = AppScope.read(context);
    var payload = text;
    if (reply != null) {
      final excerpt = markdownPreviewText(reply.text, maxChars: 72);
      final who = reply.isUser
          ? L10n.s(context).t('rooms.me')
          : (state.botById(reply.authorId)?.name ?? reply.authorName);
      if (excerpt.isNotEmpty) {
        payload = text.trim().isEmpty
            ? '> $who：$excerpt'
            : '> $who：$excerpt\n\n${text.trim()}';
      }
    }

    _input.clear();
    _lastInputText = '';
    _lastTriggerSig = '';
    _paletteTick.value++;
    setState(() {
      _pending.clear();
      _replyingTo = null;
    });
    _scrollFollow.resume();
    try {
      await state.sendMessage(
        widget.room.id,
        payload,
        attachments: files,
        // ★ 用户还在连续输入（打完一句立刻接着下一句）→ 让服务端攒一下，
        //   把这几条合成一段给模型，它才能看懂完整意图。
        //   明确按发送/回车 → 立刻投递，一秒都不多等。
        flushMerge: flushMerge,
      );
    } catch (err) {
      if (mounted) {
        toast(context, '$err');
        _input.text = text;
        _lastInputText = text;
        setState(() {
          _pending.addAll(files);
          _replyingTo = reply;
        });
      }
    } finally {
      // ★ 发送后只在「确实没焦点」时补一次，不再对已聚焦/组词中的输入框做
      //   unfocus→requestFocus（那会打断 IME，表现就是发完消息接着打字掉字）。
      if (mounted && widget.isActive && !widget.overlayCovered && !_focus.hasFocus) {
        final composing = _input.value.composing;
        final inIme = composing.isValid && !composing.isCollapsed;
        final routeCurrent = ModalRoute.of(context)?.isCurrent ?? true;
        final primary = FocusManager.instance.primaryFocus;
        final otherEditable = primary?.context?.widget is EditableText;
        if (!inIme && routeCurrent && !otherEditable) _focus.requestFocus();
      }
    }
  }

  Future<void> _pickImages() async {
    final s = L10n.s(context);
    try {
      final picked = await ImagePicker().pickMultiImage(imageQuality: 88);
      if (picked.isEmpty) return;
      await _uploadAll(picked.map((x) => (x.name, x.readAsBytes)).toList());
    } catch (err) {
      _toast(s.tf('chat.pickImageFailed', {'error': err}));
    }
  }

  Future<void> _pickFiles() async {
    final s = L10n.s(context);
    try {
      final result = await FilePicker.platform.pickFiles(
        withData: true,
        allowMultiple: true,
      );
      if (result == null || result.files.isEmpty) return;
      final items = <(String, Future<List<int>> Function())>[];
      for (final f in result.files) {
        if (f.bytes == null) continue;
        final bytes = f.bytes!;
        items.add((f.name, () async => bytes));
      }
      await _uploadAll(items);
    } catch (err) {
      _toast(s.tf('chat.pickFileFailed', {'error': err}));
    }
  }

  /// 粘贴进来的路径 → 收成附件（图片、PDF、Word 都行；一次粘多个也认）。
  ///
  /// 两种形态：整段就是路径（Finder 复制文件后粘贴），或路径混在文字里
  /// （"看下 /Users/x/a.pdf 这个"）。后者只摘出真实存在的文件，其余文字留在输入框。
  /// 解析逻辑在 paste_paths.dart，那边能单独测。
  void _absorbPastedPaths() {
    if (_convertingPaste) return;
    final value = _input.value;
    final text = value.text;
    final previous = _lastInputText;
    _lastInputText = text;
    // 中文/日文输入法组词中，或逐字输入/删除（非整段粘贴）时不触发同步文件系统探测。
    if (value.composing.isValid && !value.composing.isCollapsed) return;
    // ★ 只看**本次新增的子串**（IME 组词/单字/不含分隔符都不探）。
    final inserted = pendingPasteCandidate(
      previous,
      text,
      composing: false,
    );
    if (inserted == null) return;
    final result = extractPastedFiles(text);
    if (!result.hasFiles) return;

    _convertingPaste = true;
    final kept = result.remainingText;
    if (kept.isEmpty) {
      _input.clear();
    } else {
      _input.text = kept;
      _input.selection = TextSelection.collapsed(offset: kept.length);
    }
    _lastInputText = _input.text;
    _convertingPaste = false;

    unawaited(
      _uploadAll([
        for (final f in result.files)
          (f.uri.pathSegments.last, () => f.readAsBytes()),
      ]),
    );
  }

  int get _cursorOffset {
    final sel = _input.selection;
    if (!sel.isValid || sel.extentOffset < 0) return _input.text.length;
    return sel.extentOffset.clamp(0, _input.text.length);
  }

  /// 浮层的「当前状态快照」：触发字符、候选、选中项都在这里一次算清。
  ///
  /// 只在需要时调用（键盘事件、浮层重绘），不再让 build() 每次都算一遍。
  ({
    bool show,
    int count,
    String triggerSig,
    ({int start, int end, String query})? mention,
    String? slash,
    List<ComposerMentionItem> mentions,
    List<ComposerSlashItem> commands,
  }) _paletteData(AppState state, Room room, AppStrings s) {
    final triggerSig = _computeTriggerSignature();
    final mention = _escapedTriggerKey == triggerSig
        ? null
        : detectMentionTrigger(_input.text, _cursorOffset);
    final slash = (_escapedTriggerKey == triggerSig || mention != null)
        ? null
        : detectSlashTrigger(_input.text, _cursorOffset);
    final mentions = mention != null
        ? _mentionCandidates(state, room, mention.query, s)
        : const <ComposerMentionItem>[];
    final commands = slash != null
        ? _slashCommands(context, state, room, s, slash)
        : const <ComposerSlashItem>[];
    return (
      show: mentions.isNotEmpty || commands.isNotEmpty,
      count: mentions.isNotEmpty ? mentions.length : commands.length,
      triggerSig: triggerSig,
      mention: mention,
      slash: slash,
      mentions: mentions,
      commands: commands,
    );
  }

  /// 浮层本体（只在 _paletteTick / 选中项变化时重建）。
  Widget _paletteOverlay(
    BuildContext context,
    AppState state,
    Room room,
    AppStrings s,
  ) {
    final data = _paletteData(state, room, s);
    if (!data.show) return const SizedBox.shrink();
    // ★ 外层（Positioned）保持稳定，只有内容在这里跟着 _paletteTick 变 ——
    //   Stack 的直接子节点类型不抖动，消息列表也不会被连带重建。
    return Align(
      alignment: Alignment.bottomLeft,
      child: ValueListenableBuilder<int>(
        valueListenable: _paletteIndex,
        builder: (context, index, _) => ComposerPalette(
          mentions: data.mentions,
          commands: data.commands,
          selectedIndex: index.clamp(0, math.max(0, data.count - 1)),
          onPickMention: data.mention == null
              ? null
              : (bot) => _applyMentionPick(bot, data.mention!),
          onPickCommand: _runSlashCommand,
        ),
      ),
    );
  }

  String _computeTriggerSignature() {
    final value = _input.value;
    if (value.composing.isValid && !value.composing.isCollapsed) return '';
    final cursor = _cursorOffset;
    final mention = detectMentionTrigger(value.text, cursor);
    if (mention != null) return 'm:${mention.start}:${mention.query}';
    final slash = detectSlashTrigger(value.text, cursor);
    if (slash != null) return 's:$slash';
    return '';
  }

  void _onInputTriggerChanged() {
    final sig = _computeTriggerSignature();
    if (sig == _lastTriggerSig) return;
    _lastTriggerSig = sig;
    if (_escapedTriggerKey != null && _escapedTriggerKey != sig) {
      _escapedTriggerKey = null;
    }
    _paletteIndex.value = 0;
    _paletteTick.value++;
  }

  List<ComposerMentionItem> _mentionCandidates(
    AppState state,
    Room room,
    String query,
    AppStrings s,
  ) {
    final activeIds = state.typingBotIds(room.id).toSet();
    final ordered = <Bot>[];
    final seen = <String>{};
    void addBot(Bot? b) {
      if (b == null || !seen.add(b.id)) return;
      ordered.add(b);
    }

    if (room.isGroup) {
      for (final id in room.botIds) {
        addBot(state.botById(id));
      }
      addBot(state.mainBot);
    }
    if (ordered.isEmpty) {
      final lead =
          state.botById(room.leadBotId) ??
          state.botById(room.botIds.isNotEmpty ? room.botIds.first : null);
      addBot(lead);
      for (final b in state.bots) {
        addBot(b);
      }
    }

    final q = query.trim().toLowerCase();
    return [
      // 群聊（多人）才有 @所有人：空查询放在首位，一眼能看到
      if (room.isGroup && room.botIds.length > 1 && _matchesAllAlias(q))
        ComposerMentionItem(bot: mentionAllBot(s), busy: false, isLead: false),
      for (final b in ordered)
        if (q.isEmpty ||
            b.name.toLowerCase().contains(q) ||
            b.tagline.toLowerCase().contains(q))
          ComposerMentionItem(
            bot: b,
            busy: activeIds.contains(b.id),
            isLead: b.id == room.leadBotId,
          ),
    ];
  }

  List<ComposerSlashItem> _slashCommands(
    BuildContext context,
    AppState state,
    Room room,
    AppStrings s,
    String query,
  ) {
    final q = query.trim().toLowerCase();
    final all = <ComposerSlashItem>[
      ComposerSlashItem(
        command: 'new',
        title: s.t('chat.cmdNew'),
        hint: s.t('chat.cmdNewHint'),
        icon: LucideIcons.refreshCw,
        onRun: () => unawaited(_confirmResetSession(context, state, room)),
      ),
      if (state.mainBot != null || state.bots.isNotEmpty)
        ComposerSlashItem(
          command: 'teach',
          title: s.t('chat.cmdTeach'),
          hint: s.t('chat.cmdTeachHint'),
          icon: LucideIcons.target,
          onRun: () =>
              showTeachDialog(context, state.mainBot ?? state.bots.first),
        ),
      ComposerSlashItem(
        command: 'tasks',
        title: s.t('chat.cmdTasks'),
        hint: s.t('chat.cmdTasksHint'),
        icon: LucideIcons.panelRight,
        onRun: () => _openPanelRoute(context, room),
      ),
      ComposerSlashItem(
        command: 'browser',
        title: s.t('chat.cmdBrowser'),
        hint: s.t('chat.cmdBrowserHint'),
        icon: LucideIcons.globe,
        onRun: () => _openBrowserRoute(context, state),
      ),
      ComposerSlashItem(
        command: 'auto',
        title: s.t('chat.cmdAuto'),
        hint: s.t('chat.cmdAutoHint'),
        icon: LucideIcons.clock,
        onRun: () => showAutomationSheet(context, state, room),
      ),
      ComposerSlashItem(
        command: 'reload',
        title: s.t('chat.cmdReload'),
        hint: s.t('chat.cmdReloadHint'),
        icon: LucideIcons.download,
        onRun: () async {
          await state.loadMessages(room.id, force: true);
          _scrollFollow.resume();
        },
      ),
    ];
    if (q.isEmpty) return all;
    return [
      for (final c in all)
        if (c.command.contains(q) || c.title.toLowerCase().contains(q)) c,
    ];
  }

  void _applyMentionPick(
    Bot bot,
    ({int start, int end, String query}) trigger,
  ) {
    final text = _input.text;
    final inserted = '@${bot.name} ';
    final nextText = text.replaceRange(trigger.start, trigger.end, inserted);
    final cursor = trigger.start + inserted.length;
    _input.value = TextEditingValue(
      text: nextText,
      selection: TextSelection.collapsed(offset: cursor),
    );
    _lastInputText = nextText;
    _lastTriggerSig = '';
    _escapedTriggerKey = null;
    if (isMobilePlatform) HapticFeedback.selectionClick();
    _paletteIndex.value = 0;
    _paletteTick.value++;
    _focus.requestFocus();
  }

  void _runSlashCommand(ComposerSlashItem cmd) {
    _input.clear();
    _lastInputText = '';
    _lastTriggerSig = '';
    _escapedTriggerKey = null;
    _paletteIndex.value = 0;
    _paletteTick.value++;
    cmd.onRun();
  }

  void _insertMention(String name) {
    final clean = name.trim();
    if (clean.isEmpty) return;
    final token = '@$clean ';
    final text = _input.text;
    if (text.contains('@$clean')) {
      _focus.requestFocus();
      return;
    }
    final sep = text.isNotEmpty && !text.endsWith(' ') && !text.endsWith('\n')
        ? ' '
        : '';
    final nextText = '$text$sep$token';
    _input.value = TextEditingValue(
      text: nextText,
      selection: TextSelection.collapsed(offset: nextText.length),
    );
    _lastInputText = nextText;
    if (isMobilePlatform) HapticFeedback.selectionClick();
    _focus.requestFocus();
  }

  void _startReply(Msg msg, Room room) {
    HapticFeedback.lightImpact();
    setState(() => _replyingTo = msg);
    if (room.isGroup && msg.authorType == 'bot') {
      final who = _state?.botById(msg.authorId)?.name ?? msg.authorName;
      if (who.trim().isNotEmpty && !_input.text.contains('@${who.trim()}')) {
        _insertMention(who);
        return;
      }
    }
    _focus.requestFocus();
  }

  Future<void> _jumpToMessage(String targetId, List<Msg> display) async {
    await _ensureWindowContains(targetId, display);
    if (!mounted) return;
    final idx = display.indexWhere((m) => m.id == targetId);
    if (idx < 0) {
      _toast(L10n.s(context).t('chat.quoteNotFound'));
      return;
    }
    _scrollFollow.pause();
    setState(() => _highlightedMsgId = targetId);
    _highlightTimer?.cancel();
    if (!WidgetsBinding.instance.runtimeType.toString().contains('Test')) {
      _highlightTimer = Timer(const Duration(milliseconds: 1200), () {
        _highlightTimer = null;
        if (mounted && _highlightedMsgId == targetId) {
          setState(() => _highlightedMsgId = null);
        }
      });
    }
    final ctx = _msgContexts[targetId];
    if (ctx != null && ctx.mounted) {
      await Scrollable.ensureVisible(
        ctx,
        alignment: 0.35,
        duration: const Duration(milliseconds: 220),
        curve: Curves.easeOutCubic,
      );
      return;
    }
    if (!_scroll.hasClients) return;
    final maxExtent = _scroll.position.maxScrollExtent;
    final mountedCount = display.length - _windowStart;
    final ratio = (idx - _windowStart) / math.max(1, mountedCount - 1);
    _scroll.jumpTo((ratio * maxExtent).clamp(0.0, maxExtent));
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final mountedCtx = _msgContexts[targetId];
      if (mounted && mountedCtx != null && mountedCtx.mounted) {
        unawaited(
          Scrollable.ensureVisible(
            mountedCtx,
            alignment: 0.35,
            duration: const Duration(milliseconds: 180),
            curve: Curves.easeOutCubic,
          ),
        );
      }
    });
  }

  /// 会影响 display / 分组 / key 表的字段，压成一个滚动哈希。
  ///
  /// ★ 不拼字符串：这里每次 build 都要跑一遍，200 条消息时字符串拼接的分配
  ///   成本比排序本身还高。
  int _listSignature(List<Msg> msgs) {
    var hash = msgs.length;
    for (final msg in msgs) {
      hash = 0x1fffffff & (hash * 31 + msg.id.hashCode);
      hash = 0x1fffffff & (hash * 31 + msg.status.hashCode);
      hash = 0x1fffffff & (hash * 31 + msg.text.length);
      hash = 0x1fffffff & (hash * 31 + msg.attachments.length);
      hash = 0x1fffffff & (hash * 31 + msg.steps.length);
      hash = 0x1fffffff & (hash * 31 + (msg.isCompact ? 1 : 0));
      hash = 0x1fffffff & (hash * 31 + (msg.isProgress ? 1 : 0));
      // ★ 表态也要进签名：否则点完表情被列表记忆化挡住，界面不刷新
      hash = 0x1fffffff & (hash * 31 + msg.reactions.length);
      for (final entry in msg.reactions.entries) {
        hash = 0x1fffffff & (hash * 31 + entry.key.hashCode);
        hash = 0x1fffffff & (hash * 31 + entry.value.length);
      }
    }
    return hash;
  }

  /// 滚轮 / 触控板的「被动偏移」在 ScrollUpdateNotification 里没有 dragDetails，
  /// 靠 PointerSignal 打个时间戳区分「用户滚的」和「程序跳的」。
  DateTime? _pointerScrollAt;

  void _onPointerScrollSignal(PointerSignalEvent event) {
    if (event is PointerScrollEvent) _pointerScrollAt = DateTime.now();
  }

  /// 滚到窗口顶附近就往前扩一批历史（每批 40 条），不出现「滚到顶就没了」。
  ///
  /// ★ 只认**用户**滚动：`jumpTo` / 右侧滑轨点一下就扩窗会把滚动条量程改掉，
  ///   现有滚动单测（滑轨极值、补跳期间上翻）会被这种被动扩窗带偏。
  bool _onScrollNotification(ScrollNotification notification) {
    if (notification.depth != 0) return false;
    if (notification is! ScrollUpdateNotification) return false;
    if (_windowStart <= 0) return false;
    final dragged = notification.dragDetails != null;
    final scrolledAt = _pointerScrollAt;
    final wheel =
        scrolledAt != null &&
        DateTime.now().difference(scrolledAt) <
            const Duration(milliseconds: 250);
    if (!dragged && !wheel) return false;
    if (_railDragging.value) return false;
    if (notification.metrics.pixels > 600) return false;
    _expandWindow();
    return false;
  }

  /// 扩窗防重入：滚轮一帧能连发多次通知，没锁会同一帧叠跳好几批。
  bool _expandingWindow = false;

  void _expandWindow() {
    if (_expandingWindow) return;
    if (_windowStart <= 0) return;
    _expandingWindow = true;
    final before = _scroll.hasClients ? _scroll.position.maxScrollExtent : 0.0;
    final next = math.max(0, _windowStart - 40);
    setState(() => _windowStart = next);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _expandingWindow = false;
      if (!mounted || !_scroll.hasClients) return;
      // 上面插进来的内容多高，就把偏移补回来多少 —— 视觉上不跳。
      final delta = _scroll.position.maxScrollExtent - before;
      if (delta > 0) _scroll.jumpTo(_scroll.position.pixels + delta);
    });
  }

  /// 跳到窗口之外的旧消息：先把窗口扩到包含它，再定位。
  Future<void> _ensureWindowContains(String targetId, List<Msg> display) async {
    if (_windowStart <= 0) return;
    final idx = display.indexWhere((m) => m.id == targetId);
    if (idx < 0 || idx >= _windowStart) return;
    setState(() => _windowStart = math.max(0, idx - 8));
    await WidgetsBinding.instance.endOfFrame;
  }

  double _estimateItemExtent(
    List<Msg> display,
    Map<int, List<Msg>> progressGroups,
    int index,
    double colW,
  ) {
    final msg = display[index];
    if (msg.isLive && msg.text.trim().isEmpty) return 0.0;
    if (msg.isProgress) {
      return progressGroups[index] != null
          ? (_measuredMsgHeights['progress-${msg.id}'] ?? 38.0)
          : 0.0;
    }
    final cached = _measuredMsgHeights[msg.id];
    if (cached != null && cached > 0) return cached;

    final bubbleW = math.max(180.0, chatLayoutFor(colW).botBubbleMax);
    final charsPerLine = math.max(18, (bubbleW / 13.5).floor());
    var lines = 0;
    var lineLen = 0;
    for (final unit in msg.text.codeUnits) {
      if (unit == 0x0A) {
        lines += math.max(1, (lineLen / charsPerLine).ceil());
        lineLen = 0;
      } else {
        lineLen++;
      }
    }
    if (msg.text.isNotEmpty) {
      lines += math.max(1, (lineLen / charsPerLine).ceil());
    }

    var h = 28.0 + lines * 21.0;
    if (msg.attachments.isNotEmpty) h += msg.attachments.length * 68.0;
    if (msg.steps.isNotEmpty) h += 36.0;
    if (msg.isConfirmation || msg.isApproval || msg.isAsk) h += 130.0;

    final prev = index > 0 ? display[index - 1] : null;
    final newAuthor =
        prev == null ||
        prev.authorId != msg.authorId ||
        prev.authorType != msg.authorType ||
        (msg.createdAt - prev.createdAt) > 5 * 60 * 1000;
    if (newAuthor) h += 24.0;
    return h;
  }

  void _openPanelRoute(BuildContext context, Room room) {
    final twoPane =
        widget.embedded && MediaQuery.sizeOf(context).width >= kTwoPaneMinWidth;
    if (twoPane) {
      AppScope.read(context).togglePanel();
    } else {
      showRoomPanel(context, room);
    }
  }

  void _openBrowserRoute(BuildContext context, AppState state) {
    final twoPane =
        widget.embedded && MediaQuery.sizeOf(context).width >= kTwoPaneMinWidth;
    if (twoPane) {
      state.openBrowserPane();
      return;
    }
    Navigator.of(
      context,
    ).push(MaterialPageRoute(builder: (ctx) => _FullPageBrowser(state: state)));
  }

  Future<void> _confirmResetSession(
    BuildContext context,
    AppState state,
    Room room,
  ) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(L10n.s(ctx).t('chat.newSession')),
        content: Text(L10n.s(ctx).t('chat.newSessionBody')),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            child: Text(L10n.s(ctx).t('common.cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(L10n.s(ctx).t('chat.newSession')),
          ),
        ],
      ),
    );
    if (ok == true) await state.resetSession(room.id);
  }

  /// 把拖进来的东西展开成 (名字, 读字节) 列表。
  ///
  /// · 普通文件 → 原样
  /// · 文件夹 → **递归展开**，名字带上相对路径（`项目/README.md`），
  ///   这样 bot 能看出目录结构，而不是一堆平铺的文件名。
  ///   跳过 node_modules / .git / __pycache__ 这类噪音目录 ——
  ///   拖个代码仓库进来，要的是源码，不是几万个依赖文件。
  ///   单个文件夹最多收 200 个文件：再多说明拖错东西了（比如整个主目录），
  ///   全部上传只会把服务端和上下文都撑爆。
  static const _skipDirs = {
    'node_modules',
    '.git',
    '__pycache__',
    '.venv',
    'venv',
    'dist',
    'build',
    '.dart_tool',
    '.idea',
    '.vscode',
    'target',
  };
  static const _maxFolderFiles = 200;

  List<(String, Future<List<int>> Function())> _expandDroppedPaths(
    List<String> paths,
  ) {
    final out = <(String, Future<List<int>> Function())>[];
    for (final p in paths) {
      final dir = Directory(p);
      if (dir.existsSync()) {
        _collectDir(dir, p, '', out);
        continue;
      }
      final f = File(p);
      if (f.existsSync()) {
        out.add((f.uri.pathSegments.last, () => f.readAsBytes()));
      }
    }
    return out;
  }

  void _collectDir(
    Directory dir,
    String root,
    String rel,
    List<(String, Future<List<int>> Function())> out,
  ) {
    if (out.length >= _maxFolderFiles) return;
    final List<FileSystemEntity> children;
    try {
      children = dir.listSync(followLinks: false);
    } catch (_) {
      return; // 没权限读的目录直接跳过
    }
    // 先文件后子目录，顺序稳定
    final files = <File>[];
    final dirs = <Directory>[];
    for (final c in children) {
      if (c is File)
        files.add(c);
      else if (c is Directory)
        dirs.add(c);
    }
    for (final f in files) {
      if (out.length >= _maxFolderFiles) return;
      final name = rel.isEmpty
          ? f.uri.pathSegments.last
          : '$rel/${f.uri.pathSegments.last}';
      out.add((name, () => f.readAsBytes()));
    }
    for (final d in dirs) {
      if (out.length >= _maxFolderFiles) return;
      final base = d.uri.pathSegments.where((s) => s.isNotEmpty).last;
      if (_skipDirs.contains(base)) continue;
      _collectDir(d, root, rel.isEmpty ? base : '$rel/$base', out);
    }
  }

  Future<void> _uploadAll(
    List<(String, Future<List<int>> Function())> items,
  ) async {
    final state = AppScope.read(context);
    setState(() => _uploading = true);
    try {
      for (final (name, read) in items) {
        final bytes = await read();
        final att = await state.uploadFile(bytes, name);
        if (att != null && mounted) setState(() => _pending.add(att));
      }
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  void _toast(String message) {
    if (!mounted) return;
    toast(context, message);
  }

  /// 「更多」菜单：停止 / 开新会话 / 定时任务 / 重新拉取。
  ///
  /// 用锚定浮层而不是 PopupMenuButton：后者的落点不受控制，
  /// 会盖住触发它的按钮，也和其它浮层不统一。
  Future<void> _showMoreMenu(
    BuildContext context,
    AppState state,
    Room room,
    bool busy,
    AppStrings s,
  ) async {
    await showAnchoredMenu(
      context: context,
      anchorKey: _moreAnchor,
      items: [
        if (busy)
          AnchoredMenuItem(
            icon: LucideIcons.square,
            title: s.t('chat.stopTurn'),
            onTap: () => state.abort(room.id),
          ),
        AnchoredMenuItem(
          icon: LucideIcons.refreshCw,
          title: s.t('chat.resetMenu'),
          onTap: () async {
            final ok = await showDialog<bool>(
              context: context,
              builder: (ctx) => AlertDialog(
                title: Text(L10n.s(ctx).t('chat.newSession')),
                content: Text(L10n.s(ctx).t('chat.newSessionBody')),
                actions: [
                  TextButton(
                    onPressed: () => Navigator.pop(ctx, false),
                    child: Text(L10n.s(ctx).t('common.cancel')),
                  ),
                  FilledButton(
                    onPressed: () => Navigator.pop(ctx, true),
                    child: Text(L10n.s(ctx).t('chat.newSession')),
                  ),
                ],
              ),
            );
            if (ok == true) await state.resetSession(room.id);
          },
        ),
        // ★ 唯一能主动打开浏览器栏的入口。
        //
        //   原来只能点聊天里的链接把栏带出来 —— 栏有地址栏、能前进后退，
        //   却没有任何入口打开它，想搜个网址都做不到。
        //
        //   宽屏走右栏；窄屏右栏根本不存在（HomeShell 直接返回会话列表），
        //   所以改成整页打开 —— 否则状态变了但屏幕上什么都看不到。
        //
        //   ★ 判断条件必须和上面「切右侧面板」那一处一致（embedded && 宽屏）。
        //     只看宽度不够：从助手列表 Navigator.push 出来的私聊页盖在 HomeShell
        //     上面，这时改 AppState 只会让下层的右栏打开 —— 用户眼前什么都看不到，
        //     还以为点了没反应。
        AnchoredMenuItem(
          icon: LucideIcons.globe,
          title: s.t('chat.openBrowser'),
          onTap: () {
            final twoPane =
                widget.embedded &&
                MediaQuery.sizeOf(context).width >= kTwoPaneMinWidth;
            if (twoPane) {
              state.openBrowserPane();
              return;
            }
            Navigator.of(context).push(
              MaterialPageRoute(
                builder: (ctx) => _FullPageBrowser(state: state),
              ),
            );
          },
        ),
        AnchoredMenuItem(
          icon: LucideIcons.clock,
          title: s.t('chat.automations'),
          onTap: () => showAutomationSheet(context, state, room),
        ),
        AnchoredMenuItem(
          icon: LucideIcons.download,
          title: s.t('chat.reloadMessages'),
          onTap: () async {
            await state.loadMessages(room.id, force: true);
            _scrollFollow.resume();
          },
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final room = state.rooms.firstWhere(
      (r) => r.id == widget.room.id,
      orElse: () => widget.room,
    );
    final msgs = state.messages[room.id] ?? const <Msg>[];
    // ★ 并发时"还在思考"的占位（streaming 且一个字都没有）统一挪到列表最底部，
    //   否则先开始、后完成的 bot 的占位会被后完成 bot 的长内容顶上去。
    // 上下文压缩的提示条不再进对话：压缩是后台行为，用户读消息时不该被
    // 「省下 62k」这种运营数字打断。信息挪到顶栏上下文胶囊的 Tooltip 里。
    // ★ 列表记忆化：无关通知（别的房间来消息、侧栏宽度变化…）不该重新
    //   排序 + 分组 + 建 key 表。签名只认「会影响这三样结果」的字段，
    //   命中就复用上一次的列表对象。
    final signature = _listSignature(msgs);
    if (signature != _listSignatureCache) {
      _listSignatureCache = signature;
      _displayCache = displayOrderMsgs(msgs)
          .where((m) => !m.isCompact)
          .toList();
      _progressGroupsCache = groupProgressMessages(_displayCache);
      _keyIndexCache = <Key, int>{
        for (var i = 0; i < _displayCache.length; i++)
          if (!_displayCache[i].isProgress)
            ValueKey(_displayCache[i].id): i
          else if (_progressGroupsCache[i] != null)
            ValueKey('progress-${_displayCache[i].id}'): i,
      };
    }
    final display = _displayCache;
    final progressGroups = _progressGroupsCache;
    // ★ 冷开尾部优先：首次打开长房间只挂末尾 30 条，滚到顶附近再往前扩。
    if (display.isEmpty) {
      // 清空/新建会话：窗口状态必须归零 —— 否则 _windowStart 还停在旧列表的
      // 下标上，新来的 1~2 条消息会被算成 childCount 0，整片聊天区白屏。
      _windowStart = 0;
      _windowReady = false;
    } else {
      if (!_windowReady) {
        _windowReady = true;
        if (display.length > 40) _windowStart = display.length - 30;
      }
      // 列表变短（换会话 / 清空重建）时，至少保证末尾 30 条在窗口里
      final floor = math.max(0, display.length - 30);
      if (_windowStart > floor) _windowStart = floor;
    }
    final windowStart = display.isEmpty
        ? 0
        : math.min(_windowStart, display.length);

    final busy = state.typing[room.id] == true;
    final streamingTextActive =
        (state.talkingBots[room.id]?.isNotEmpty ?? false) ||
        msgs.any((m) => m.isLive && m.text.trim().isNotEmpty);
    // 头像心情：typing 由局部 notifier 驱动（下面的 ValueListenableBuilder），
    // 这样敲字时头像实时切 listening，而消息列表 0 重建。
    AvatarMood moodForTyping(bool typing) => streamingTextActive
        ? AvatarMood.speaking
        : (busy
              ? AvatarMood.busy
              : (typing ? AvatarMood.listening : AvatarMood.idle));

    final lead =
        state.botById(room.leadBotId) ??
        state.botById(room.botIds.isNotEmpty ? room.botIds.first : null);
    final effectiveMentions = <String>[
      ...{
        ...room.botNames,
        for (final id in room.botIds)
          if (state.botById(id) != null) state.botById(id)!.name,
      },
    ];
    KeyEventResult handlePaletteKey(KeyEvent event) {
      // 键事件才现算（每次按键一次，成本可忽略）；不依赖 build 时的快照。
      final data = _paletteData(state, room, s);
      if (!data.show) return KeyEventResult.ignored;
      final count = data.count;
      if (count == 0) return KeyEventResult.ignored;
      final key = event.logicalKey;
      if (key == LogicalKeyboardKey.arrowDown) {
        _paletteIndex.value = (_paletteIndex.value + 1) % count;
        return KeyEventResult.handled;
      }
      if (key == LogicalKeyboardKey.arrowUp) {
        _paletteIndex.value = (_paletteIndex.value - 1 + count) % count;
        return KeyEventResult.handled;
      }
      if (key == LogicalKeyboardKey.escape) {
        _escapedTriggerKey = data.triggerSig;
        _paletteTick.value++;
        return KeyEventResult.handled;
      }
      if (key == LogicalKeyboardKey.enter ||
          key == LogicalKeyboardKey.numpadEnter ||
          key == LogicalKeyboardKey.tab) {
        final safe = _paletteIndex.value.clamp(0, count - 1);
        if (data.mentions.isNotEmpty && data.mention != null) {
          _applyMentionPick(data.mentions[safe].bot, data.mention!);
        } else if (data.commands.isNotEmpty) {
          _runSlashCommand(data.commands[safe]);
        }
        return KeyEventResult.handled;
      }
      return KeyEventResult.ignored;
    }

    // ★ 浮层只在 _paletteTick 变化时重算/重绘：敲字不再重建整页消息列表。
    final Widget paletteOverlay = Positioned(
      left: 16,
      right: 28,
      bottom: 8,
      child: ValueListenableBuilder<int>(
        valueListenable: _paletteTick,
        builder: (context, _, __) => _paletteOverlay(context, state, room, s),
      ),
    );
    if (state.lastError != null && state.lastError != _shownError) {
      _shownError = state.lastError;
      final message = _shownError!;
      // ★ 同一原因只提示一次。
      //
      //   key 不稳时接口会连着失败好几次，每次都弹一遍 toast，
      //   用户看到的就是"弹窗刷屏"。第一次已经说清楚了，
      //   后面同样的内容再弹只是噪音 —— 重试进度在气泡里能看到。
      //   只有换了原因（比如从"接口抖动"变成"key 失效"）才再提示一次。
      final key = _errorDedupeKey(message);
      final shouldToast = key != _lastToastedErrorKey;
      _lastToastedErrorKey = key;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        if (shouldToast) toast(context, message);
        AppScope.read(context).clearError();
      });
    }

    // ★ 追底请求必须去重：build 里每次重建都会走到这儿，
    //   而流式输出时消息每几十毫秒更新一次 —— 等于每帧都排一轮追底。
    //   chat_scroll_follow 的每一轮是"最多 10 帧 jumpTo"，
    //   于是 pixels 每帧都在变，右侧滑块跟着反复重算 = 抽搐。
    //   这里按消息条数+末条长度做键，内容真的变了才请求。
    if (_stick && display.isNotEmpty) {
      // ★ 不能只盯 msgs.last：并发时它可能是个纯思考占位（而且现在会被过滤掉），
      //   也不是真正在吐字的那条。用「display 末尾 + 所有在流式的总字数」做键，
      //   任何一路长高都会触发一次追底。
      final tail = display.last;
      final liveChars = msgs.fold<int>(
        0,
        (sum, m) => sum + (m.isLive ? m.text.length : 0),
      );
      final key = '${display.length}:${tail.id}:$liveChars';
      if (key != _lastFollowKey) {
        _lastFollowKey = key;
        _scrollFollow.request();
      }
    }

    // 焦点兜底（见 _keepComposerFocused）—— 放在帧后，别在 build 里抢焦点
    WidgetsBinding.instance.addPostFrameCallback((_) => _keepComposerFocused());

    // 消息列的左右留白：**在聊天栏内部**居中，而不是拿窗口宽度算。
    //
    // ★ 这里改成看"这一栏有多宽"：右侧开着面板/浏览器栏时窗口很宽，
    //   但聊天栏可能只有几百像素 —— 按窗口算会算出巨大的留白，
    //   把内容挤成一条窄缝（用户看到的就是"中间像手机一样，不拉伸"）。
    //   真实宽度由下面的 LayoutBuilder 拿到（见 _chatColumnWidth）。

    return Scaffold(
      backgroundColor: PB.bgPane,
      // ★ 顶部是**浮在上面的小胶囊**，不是一整条 AppBar：
      //   透明背景 + 居中的圆角胶囊（头像 + 会话名），左右各留出返回 / 更多。
      //   整条工具栏是透明的，所以看上去就是"顶上浮了一个小椭圆"。
      appBar: chromeAppBar(
        context,
        AppBar(
          flexibleSpace: const WindowDragArea(),
          backgroundColor: Colors.transparent,
          elevation: 0,
          scrolledUnderElevation: 0,
          toolbarHeight: 54,
          automaticallyImplyLeading: !widget.embedded,
          titleSpacing: 0,
          centerTitle: true,
          // 居中显示头像和会话名，仅在工作或压缩时显示状态。
          // 点胶囊 → 右侧面板（这个会话是谁 / 里面有谁 / 上下文用得怎么样）。
          // 宽屏它是布局里的一栏（和左边同级，没遮罩）；窄屏才走整页滑入。
          // 鼠标移上去会**浮起来**、右边冒出一个 `>` —— 告诉用户"这里能点开"。
          title: Listener(
            behavior: HitTestBehavior.opaque,
            child: AvatarHoverScope(
              child: _HoverLift(
                onTap: () {
                  // ★ 只有「嵌在 HomeShell 里」时才能切双栏面板。
                  //
                  //   togglePanel() 只是改 AppState.panelOpen，
                  //   真正的右侧栏由 HomeShell 根据那个标志渲染。
                  //   而 Navigator.push 出来的独立 ChatScreen（比如
                  //   「让助手建团队」跳过去的私聊）盖在 HomeShell 上面，
                  //   改标志位没有可见效果 —— 用户点了觉得「点不动」。
                  //
                  //   这种独立页改用弹出的面板。
                  final twoPane =
                      widget.embedded &&
                      MediaQuery.sizeOf(context).width >= kTwoPaneMinWidth;
                  if (twoPane) {
                    AppScope.read(context).togglePanel();
                  } else {
                    showRoomPanel(context, room);
                  }
                },
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(6, 5, 2, 5),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      ValueListenableBuilder<bool>(
                        valueListenable: _userTypingActive,
                        builder: (context, typing, _) => room.isGroup
                            ? GroupBlobAvatar(
                                seeds: room.botIds,
                                size: 22,
                                // idle 6 秒后自己 _sleep（0 Ticker）；表态/活动才醒 1.4s~6s
                                animate: true,
                                mood: moodForTyping(typing),
                                activityListenable: state.roomActivityTickFor(
                                  room.id,
                                ),
                                reactionListenable: state.lastReactionEvent,
                                reactionRoomId: room.id,
                              )
                            : BlobAvatar(
                                seed: room.botIds.isNotEmpty
                                    ? room.botIds.first
                                    : room.id,
                                color: PB.colorFor(
                                  room.botIds.isNotEmpty
                                      ? room.botIds.first
                                      : room.id,
                                ),
                                emoji: lead?.emoji,
                                size: 22,
                                animate: true,
                                mood: moodForTyping(typing),
                                activityListenable: state.roomActivityTickFor(
                                  room.id,
                                ),
                                reactionListenable: state.lastReactionEvent,
                                reactionRoomId: room.id,
                              ),
                      ),
                      const SizedBox(width: 8),
                      Text(
                        room.isGroup ? room.name : (lead?.name ?? room.name),
                        style: const TextStyle(
                          fontFamilyFallback: PB.fontFallback,
                          fontSize: PB.fsSm,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      // 全员群聊：一个轻巧小标签，让用户一眼知道"这条谁都会看到"
                      if (room.isOpenChat) ...[
                        const SizedBox(width: 6),
                        Container(
                          key: const ValueKey('room-open-chat-badge'),
                          padding: const EdgeInsets.symmetric(
                            horizontal: 5,
                            vertical: 1,
                          ),
                          decoration: BoxDecoration(
                            color: PB.bgElevated,
                            borderRadius: BorderRadius.circular(PB.rFull),
                            border: Border.all(color: PB.borderTertiary),
                          ),
                          child: Text(
                            L10n.s(context).t('room.openChatBadge'),
                            style: TextStyle(
                              fontSize: 10,
                              color: PB.textTertiary,
                            ),
                          ),
                        ),
                      ],
                      // 状态只在"正在干活"时露出来 —— 平时不占地方。
                      //
                      // ★ 压缩状态不在这里画：右边的 ContextChip 已经会显示
                      //   「↻ 压缩中」，两处一起出现就是「压缩中 压缩中」。
                      //   压缩本来就是上下文的事，归给上下文那个小圆环汇报。
                      if (busy) ...[
                        const SizedBox(width: 8),
                        SizedBox(
                          width: 11,
                          height: 11,
                          child: CircularProgressIndicator(
                            strokeWidth: 1.8,
                            color: PB.colors(context).accentBright,
                          ),
                        ),
                      ],
                      // 上下文占用：平时也就是一个小圆环
                      const SizedBox(width: 6),
                      ContextChip(roomId: room.id),
                    ],
                  ),
                ),
              ),
            ),
          ),
          actions: [
            // 任务板：角标数的是 **TaskRun 的未完成根任务**，和浮层/看板同一个口径。
            // 订阅 taskRuns，任务状态一变（完成/取消/新建）它自己就重绘。
            ListenableBuilder(
              listenable: state.taskRuns,
              builder: (ctx, _) {
                final cards = buildKanbanCards(
                  state.taskRuns.forRoom(room.id),
                  nameOf: (id) => state.botById(id)?.name ?? '',
                );
                final pending = cards
                    .where((c) => c.column != KanbanColumn.done)
                    .length;
                return KeyedSubtree(
                  key: _taskAnchor,
                  child: IconButton(
                    padding: EdgeInsets.zero,
                    alignment: Alignment.center,
                    visualDensity: VisualDensity.compact,
                    constraints: const BoxConstraints(
                      minWidth: 40,
                      minHeight: 40,
                    ),
                    tooltip: pending > 0
                        ? s.tf('chat.tasksWithCount', {'n': pending})
                        : s.t('chat.tasks'),
                    onPressed: () {
                      // 第一次点开、开着的时候再点就关（和常规弹层一致）。
                      final close = _closeTaskBoard;
                      if (close != null) {
                        close();
                        return;
                      }
                      // 浮层的遮罩在 pointer-down 就已经把它关了，紧接着 pointer-up
                      // 会反向触发这颗按钮的 onPressed —— 不拦就会“关一下立刻又开”。
                      final closedAt = _taskBoardClosedAt;
                      if (closedAt != null &&
                          DateTime.now().difference(closedAt).inMilliseconds <
                              500) {
                        return;
                      }
                      showTaskBoard(
                        ctx,
                        state,
                        room,
                        anchorKey: _taskAnchor,
                        onHandle: (c) => _closeTaskBoard = c,
                        onClosed: () {
                          _closeTaskBoard = null;
                          _taskBoardClosedAt = DateTime.now();
                        },
                      );
                    },
                    icon: Badge(
                      isLabelVisible: pending > 0,
                      label: Text('$pending'),
                      backgroundColor: PB.colors(context).accent,
                      child: Icon(
                        LucideIcons.checkCircle2,
                        size: 18,
                        color: pending > 0
                            ? PB.colors(context).accentBright
                            : PB.textTertiary,
                      ),
                    ),
                  ),
                );
              },
            ),
            // ★ 用锚定浮层，不用 PopupMenuButton。
            //
            //   原生 PopupMenuButton 的定位不受我们控制：它会从图标下方
            //   直接铺开，实测会盖住触发它的那颗三个点按钮，也和「新建」
            //   浮层的视觉语言不一致。这里统一走 showAnchoredMenu，
            //   落点由 menuPlacement 算（会避开按钮本身）。
            KeyedSubtree(
              key: _moreAnchor,
              child: IconButton(
                padding: EdgeInsets.zero,
                visualDensity: VisualDensity.compact,
                constraints: const BoxConstraints(minWidth: 36, minHeight: 36),
                tooltip: s.t('chat.more'),
                onPressed: () => _showMoreMenu(context, state, room, busy, s),
                icon: const Icon(LucideIcons.ellipsis, size: 18),
              ),
            ),
            const SizedBox(width: 6),
          ],
        ),
      ),
      // ★ 把附件（图片 / PDF / Word…）直接拖进聊天框。
      //   只在桌面端有效（desktop_drop 在移动端不注册），移动端就是普通 Scaffold。
      //   反馈用提示条 —— 不做布满全屏的高亮层（容易把 body 的嵌套改坏）。
      body: DropTarget(
        onDragEntered: (_) => setState(() => _draggingOver = true),
        onDragExited: (_) => setState(() => _draggingOver = false),
        onDragDone: (detail) async {
          setState(() => _draggingOver = false);
          final paths = detail.files
              .map((f) => f.path.trim())
              .where((p) => p.isNotEmpty)
              .toList();
          if (paths.isEmpty) return;
          // ★ 文件夹也能拖：展开成（带相对路径的）文件列表再上传。
          //   名字里带 `文件夹/子目录/文件名`，bot 能看出目录结构。
          final items = _expandDroppedPaths(paths);
          if (items.isEmpty) {
            _toast(s.t('chat.dropEmptyFolder'));
            return;
          }
          if (items.length >= _maxFolderFiles) {
            _toast(s.tf('chat.dropTooMany', {'n': _maxFolderFiles}));
          }
          await _uploadAll(items);
        },
        child: Stack(
          children: [
            Column(
              children: [
                Expanded(
                  child: msgs.isEmpty
                      ? Stack(
                          children: [
                            ValueListenableBuilder<bool>(
                              valueListenable: _userTypingActive,
                              builder: (context, typing, _) => _EmptyHint(
                                room: room,
                                lead: lead,
                                mood: moodForTyping(typing),
                                onTapMember: _insertMention,
                              ),
                            ),
                            paletteOverlay,
                          ],
                        )
                      : Stack(
                          children: [
                            // ★ 消息列表整块**不许抢焦点**。
                            //
                            //   列表里每条消息的 MdText 默认 selectable: true，底层是
                            //   SelectableText.rich —— 它会自己建 FocusNode。而流式输出时
                            //   消息每 80ms 重建一次，这些节点就在焦点竞争里把焦点从输入框
                            //   拽走：用户打字打一半断掉，得重新点一下输入框。
                            //
                            //   现在不再套 ExcludeFocus —— 那会把 SelectionArea 的
                            //   键盘快捷键一起挡掉（⌘C 复制整段就靠它）。
                            RepaintBoundary(
                              child: NotificationListener<Notification>(
                                onNotification: (n) {
                                  // 先给追底逻辑，再转给右侧滑块。
                                  // 滑块在 Stack 里是兄弟节点，自己收不到滚动通知，
                                  // 必须在这里转发，否则它的「滚动结束校准」永不执行。
                                  _scrollFollow.handleNotification(n);
                                  _railKey.currentState?.handleNotification(n);
                                  return false;
                                },
                                // ★ 用 **聊天栏自己的宽度** 算留白和气泡上限。
                                //   窗口 2000px 但这一栏只有 500px 时，
                                //   必须按 500 算 —— 否则气泡被撑出栏外、留白也大得离谱。
                                child: LayoutBuilder(
                                  builder: (ctx, box) {
                                    final colW = box.maxWidth;
                                    if (_lastMeasureWidth != null &&
                                        (_lastMeasureWidth! - colW).abs() > 8) {
                                      _measuredMsgHeights.clear();
                                    }
                                    _lastMeasureWidth = colW;
                                    // 统一布局：窄栏吃满、宽屏按比例扩展并居中；
                                    // 右侧留白不小于 24 —— 否则滑轨（18px）会压在正文上。
                                    final layout = chatLayoutFor(colW);
                                    final rightPad = layout.rightPad;
                                    final leftPadForGroup = room.isGroup
                                        ? math.max(12.0, layout.sidePad - 42)
                                        : layout.sidePad;
                                    // ★ 只在这里关掉系统滚动条，并在拖拽右侧滑块期间锁死物理越界。
                                    return ScrollConfiguration(
                                      behavior: NoScrollbarBehavior(
                                        clampOverscroll: _railDragging,
                                      ),
                                      child: NotificationListener<ScrollNotification>(
                                        onNotification: _onScrollNotification,
                                        child: Listener(
                                          onPointerSignal:
                                              _onPointerScrollSignal,
                                          child: ListView.custom(
                                            controller: _scroll,
                                            padding: EdgeInsets.fromLTRB(
                                              leftPadForGroup,
                                              20,
                                              rightPad,
                                              46,
                                            ),
                                            childrenDelegate: _ChatSliverChildDelegate(
                                              childCount:
                                                  display.length - windowStart,
                                              findChildIndexCallback: (key) {
                                                final index =
                                                    _keyIndexCache[key];
                                                if (index == null ||
                                                    index < windowStart) {
                                                  return null;
                                                }
                                                return index - windowStart;
                                              },
                                              extentOfIndex: (i) =>
                                                  _estimateItemExtent(
                                                    display,
                                                    progressGroups,
                                                    i + windowStart,
                                                    colW,
                                                  ),
                                              (ctx, i) {
                                                // 列表只挂尾部窗口；全局下标 = 窗口起点 + 行号
                                                final index = i + windowStart;
                                                final msg = display[index];

                                                // ★ 思考期整条不渲染。
                                                if (msg.isLive &&
                                                    msg.text.trim().isEmpty) {
                                                  return const SizedBox.shrink();
                                                }

                                                if (msg.isProgress) {
                                                  final run =
                                                      progressGroups[index];
                                                  if (run == null) {
                                                    return const SizedBox.shrink();
                                                  }
                                                  return _appearOnce(
                                                    'progress-${msg.id}',
                                                    _HeightRecorder(
                                                      id: 'progress-${msg.id}',
                                                      store:
                                                          _measuredMsgHeights,
                                                      child: ProgressNotice(
                                                        messages: run,
                                                      ),
                                                    ),
                                                  );
                                                }

                                                final prev = index > 0
                                                    ? display[index - 1]
                                                    : null;
                                                final newAuthor =
                                                    prev == null ||
                                                    prev.authorId !=
                                                        msg.authorId ||
                                                    prev.authorType !=
                                                        msg.authorType ||
                                                    (msg.createdAt -
                                                            prev.createdAt) >
                                                        5 * 60 * 1000;
                                                // 同一个人连着发好几条时，头像挂在**最后一条**上
                                                final next =
                                                    index + 1 < display.length
                                                    ? display[index + 1]
                                                    : null;
                                                final endOfRun =
                                                    next == null ||
                                                    next.authorId !=
                                                        msg.authorId ||
                                                    next.authorType !=
                                                        msg.authorType ||
                                                    (next.createdAt -
                                                            msg.createdAt) >
                                                        5 * 60 * 1000;
                                                final authorBot =
                                                    msg.authorType == 'bot' &&
                                                        msg.authorId != null
                                                    ? state.botById(
                                                        msg.authorId,
                                                      )
                                                    : null;
                                                final onReplyMsg =
                                                    msg.text.trim().isNotEmpty
                                                    ? () =>
                                                          _startReply(msg, room)
                                                    : null;
                                                final onMentionMsg =
                                                    (room.isGroup &&
                                                        !msg.isUser &&
                                                        authorBot != null)
                                                    ? () => _insertMention(
                                                        authorBot.name,
                                                      )
                                                    : null;
                                                final relayed = isRelayedAuthor(
                                                  author: authorBot,
                                                  room: room,
                                                );
                                                final relayedBot = relayed
                                                    ? authorBot
                                                    : null;
                                                final relayedRoom =
                                                    relayedBot == null
                                                    ? null
                                                    : state.rooms
                                                          .where(
                                                            (r) =>
                                                                !r.isGroup &&
                                                                r.botIds
                                                                    .contains(
                                                                      relayedBot
                                                                          .id,
                                                                    ),
                                                          )
                                                          .firstOrNull;
                                                // 不居中：整行铺满，bot 贴左、我贴右
                                                return _appearOnce(
                                                  msg.id,
                                                  _HeightRecorder(
                                                    id: msg.id,
                                                    store: _measuredMsgHeights,
                                                    child: _MsgAnchor(
                                                      msgId: msg.id,
                                                      registry: _msgContexts,
                                                      child: Column(
                                                        crossAxisAlignment:
                                                            CrossAxisAlignment
                                                                .stretch,
                                                        children: [
                                                          if (relayedBot !=
                                                              null)
                                                            _RelayedFrom(
                                                              bot: relayedBot,
                                                              // 点开那个 bot 的私聊（只读）
                                                              onTap:
                                                                  relayedRoom ==
                                                                      null
                                                                  ? null
                                                                  : () => showChatPeek(
                                                                      context,
                                                                      refs: [
                                                                        MsgRef(
                                                                          botId:
                                                                              relayedBot.id,
                                                                          roomId:
                                                                              relayedRoom.id,
                                                                        ),
                                                                      ],
                                                                    ),
                                                            ),
                                                          _MessageRow(
                                                            msg: msg,
                                                            // 气泡上限按**这一栏**的宽度算，不按窗口
                                                            columnWidth: colW,
                                                            showAuthor:
                                                                newAuthor,
                                                            showAvatar:
                                                                endOfRun,
                                                            // ★ 只有真 Bot 发言才挂 Bot（系统回执不能冒充本人）
                                                            bot: authorBot,
                                                            isGroup:
                                                                room.isGroup,
                                                            mentions:
                                                                effectiveMentions,
                                                            mentionOf: (name) {
                                                              final b = state
                                                                  .botByName(
                                                                    name,
                                                                  );
                                                              return b == null
                                                                  ? null
                                                                  : MentionInfo(
                                                                      seed:
                                                                          b.id,
                                                                      subtitle:
                                                                          b.tagline,
                                                                      emoji: b
                                                                          .emoji,
                                                                    );
                                                            },
                                                            isLead:
                                                                room.isGroup &&
                                                                authorBot != null &&
                                                                msg.authorId == room.leadBotId,
                                                            highlighted:
                                                                _highlightedMsgId ==
                                                                msg.id,
                                                            onQuoteTap: (id) =>
                                                                unawaited(
                                                                  _jumpToMessage(
                                                                    id,
                                                                    display,
                                                                  ),
                                                                ),
                                                            onReply: onReplyMsg,
                                                            onMention:
                                                                onMentionMsg,
                                                            onLongPress: () =>
                                                                showMessageActions(
                                                                  context,
                                                                  msg,
                                                                  onReply:
                                                                      onReplyMsg,
                                                                  onMention:
                                                                      onMentionMsg,
                                                                  onReact: (emoji) =>
                                                                      AppScope.read(
                                                                        context,
                                                                      ).toggleReaction(
                                                                        msg.roomId,
                                                                        msg.id,
                                                                        emoji,
                                                                      ),
                                                                  mentionLabel:
                                                                      authorBot !=
                                                                          null
                                                                      ? '@${authorBot.name}'
                                                                      : null,
                                                                ),
                                                          ),
                                                        ],
                                                      ),
                                                    ),
                                                  ),
                                                );
                                              },
                                            ),
                                          ),
                                        ),
                                      ),
                                    );
                                  },
                                ),
                              ),
                            ),
                            // ★ 谁在干活：悬浮在消息区底部的胶囊。
                            //
                            //   原来它作为 Column 的一行**独占一条高度**，
                            //   在消息和输入框之间形成一条横带（用户看到的
                            //   「胶囊后面总有一整个长条背景」就是那条高度）。
                            //   现在用 Positioned 叠在消息区内部，
                            //   不占任何布局高度，胶囊本身才是唯一可见元素。
                            //   ★ 不能整块 IgnorePointer：那会让胶囊里的 Tooltip
                            //     收不到悬停事件（任务描述就永远看不到）。
                            //     改成"让胶囊自己接收鼠标、四周透明区透传"
                            //     —— 见 ActivityMonitor 里的实现：
                            //     外层 IgnorePointer 只包住**除胶囊之外**的部分，
                            //     胶囊本身是真实可命中的。
                            Positioned(
                              left: 0,
                              right: 0,
                              bottom: 0,
                              child: ActivityMonitor(
                                roomId: room.id,
                                // 只用确定信号：有任务在等确认 / 回复已经开吐
                                needsUser: state.taskRuns
                                    .forRoom(room.id)
                                    .any((t) => t.phase == 'needs_user'),
                                streaming: msgs.any(
                                  (m) =>
                                      m.isStreaming && m.text.trim().isNotEmpty,
                                ),
                              ),
                            ),
                            // ★ 主控总汇总浮窗：右上角（right:28 避开 18px 导航轨）。
                            //   静止态没有任何 AnimationController —— 动效红线要求空闲 0 Ticker。
                            Positioned(
                              top: 12,
                              right: 28,
                              child: ConstrainedBox(
                                constraints: const BoxConstraints(
                                  maxWidth: 300,
                                ),
                                child: ChiefSummaryCard(roomId: room.id),
                              ),
                            ),
                            // 右侧导航轨：滑块 + 用户消息锚点二合一。
                            //
                            // 系统滚动条在这里无法稳定工作：位置按
                            // pixels / maxScrollExtent 算，而流式输出与懒渲染
                            // 都会让总高度突变 → 滑块反复跳。
                            // 这里改用增量 + 静止后校准（见组件内注释）。
                            Positioned(
                              right: 0,
                              top: 0,
                              bottom: 0,
                              child: MessageAnchorRail(
                                key: _railKey,
                                controller: _scroll,
                                dragActiveNotifier: _railDragging,
                                onDragStart: () =>
                                    _scrollFollow.setExternalDragging(true),
                                onDragEnd: (atBottom) {
                                  _scrollFollow.setExternalDragging(false);
                                  if (atBottom) _scrollFollow.resume();
                                },
                              ),
                            ),
                            // ★ 「回到底部」：叠在**消息区**右下角。
                            //
                            //   为什么不放 composer：之前放在 composer 里单独一行，
                            //   那一行带着 composer 的不透明底色，在消息区和输入框之间
                            //   切出一条横带，把消息截掉一截 —— 和 ActivityMonitor
                            //   当初犯的是同一个错。
                            //
                            //   为什么放这里就不会被吃掉点击：它在消息区 Stack **内部**，
                            //   命中范围由 Stack 保证；之前那次被吃是因为放在了
                            //   composer 自己的 Stack 外面、超出了父级的 hit-test 范围。
                            //
                            //   right 取 28 是为了避开右侧 18px 的导航轨；
                            //   bottom 12 贴着消息区底部，不压最后一条正文。
                            //   用 Positioned 意味着出现/消失**不改变任何高度**。
                            if (!_stick)
                              Positioned(
                                right: 28,
                                bottom: 12,
                                child: _RoundButton(
                                  icon: LucideIcons.arrowDown,
                                  color: PB.bgActive,
                                  iconColor: PB.textSecondary,
                                  tooltip: _unreadWhileUp > 0
                                      ? L10n.s(context).tf('chat.jumpUnread', {
                                          'n': _unreadWhileUp,
                                        })
                                      : L10n.s(context).t('chat.jumpLatest'),
                                  onTap: () =>
                                      _scrollFollow.resume(animate: true),
                                ),
                              ),
                            paletteOverlay,
                            // 顶部渐变：消息滚上去时柔和淡出，而不是被标题栏硬切
                            Positioned(
                              left: 0,
                              right: 0,
                              top: 0,
                              height: 22,
                              child: IgnorePointer(
                                child: DecoratedBox(
                                  decoration: BoxDecoration(
                                    gradient: LinearGradient(
                                      begin: Alignment.topCenter,
                                      end: Alignment.bottomCenter,
                                      colors: [
                                        PB.bgPane,
                                        PB.bgPane.withValues(alpha: 0),
                                      ],
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                ),
                _tapToReattach(
                  _Composer(
                    controller: _input,
                    focus: _focus,
                    busy: busy,
                    pending: _pending,
                    uploading: _uploading,
                    replyingTo: _replyingTo,
                    onCancelReply: () => setState(() => _replyingTo = null),
                    onInterceptKey: handlePaletteKey,
                    onPickImages: _pickImages,
                    onPickFiles: _pickFiles,
                    onTeach: () => showTeachDialog(
                      context,
                      state.mainBot ?? state.bots.first,
                    ),
                    onRemovePending: (att) => setState(
                      () => _pending.removeWhere((a) => a.id == att.id),
                    ),
                    onPasteImage: (name, bytes) =>
                        _uploadAll([(name, () async => bytes)]),
                    onSend: _send,
                    onStop: () => state.abort(room.id),
                  ),
                ),
              ],
            ),
            // 拖拽落点提示：整块遮罩 + 一句话，松手就上传（图片 / PDF / Word / Excel 都收）
            if (_draggingOver)
              Positioned.fill(
                child: IgnorePointer(
                  child: Container(
                    color: PB.bgApp.withValues(alpha: 0.75),
                    alignment: Alignment.center,
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 22,
                        vertical: 16,
                      ),
                      decoration: BoxDecoration(
                        color: PB.bgBubble,
                        borderRadius: BorderRadius.circular(PB.r2xl),
                        border: Border.all(
                          color: PB
                              .colors(context)
                              .accent
                              .withValues(alpha: 0.5),
                        ),
                      ),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            LucideIcons.paperclip,
                            size: 22,
                            color: PB.colors(context).accentBright,
                          ),
                          SizedBox(height: 8),
                          Text(
                            s.t('chat.dropHint'),
                            style: TextStyle(
                              fontSize: PB.fsSm,
                              color: PB.textSecondary,
                            ),
                          ),
                        ],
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

/// 整页打开的浏览器（窄屏 / 非 embedded 时用）。
///
/// ★ 为什么单独抽一个组件、而不是内联在菜单回调里：
///   关闭时必须把 browser.open 复位。原来只给 BrowserPane 传了 onClose，
///   那**只挂在工具栏的 ✕ 按钮上** —— 系统返回键、Esc、侧滑返回走的是
///   Navigator.pop，根本不会进 onClose。结果是：整页关掉了，但
///   browser.open 还是 true；用户随后把窗口拉宽，右栏自己冒出来
///   （显示一个他以为已经关掉的浏览器）。
///
///   PopScope 能覆盖所有退出路径，所以用它在真正出栈前统一复位。
class _FullPageBrowser extends StatefulWidget {
  const _FullPageBrowser({required this.state});

  final AppState state;

  @override
  State<_FullPageBrowser> createState() => _FullPageBrowserState();
}

class _FullPageBrowserState extends State<_FullPageBrowser> {
  void _close() {
    // 必须过 AppState：栏是 HomeShell 布局里的一列，
    // 只有 AppState.notifyListeners 能让它重新布局。
    // 直接 browser.close() 只会改状态，布局层收不到通知。
    widget.state.closeBrowserPane();
    if (mounted) Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      // canPop: false → 拦截**系统返回键/手势**，改由我们自己先复位再 pop。
      //
      // ★ 分工：Esc 由下面的 CallbackShortcuts 负责；PopScope 只管
      //   系统返回（macOS 的 ⌘[ / 触控板滑动、Windows 的 Alt+←）。
      //   两者最后都走同一个 _close()，行为和 ✕ 按钮一致。
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (didPop) return;
        _close();
      },
      child: CallbackShortcuts(
        bindings: {
          // Esc 关闭整页浏览器（焦点在页面本体或普通控件时走这里）
          const SingleActivator(LogicalKeyboardKey.escape): _close,
        },
        child: Focus(
          // 页面一打开就拿到焦点，否则快捷键收不到按键
          autofocus: true,
          // ★ 真正兜住"光标在地址栏里按 Esc"的是这一层。
          //
          //   按键先到最内层焦点（TextField），再沿焦点链往上冒泡。
          //   这里返回 handled 就把事件吃掉，CallbackShortcuts 不会再响应 ——
          //   所以两条机制不会重复触发关闭（实测：三种焦点位置各只触发一次）。
          //
          //   之所以不依赖 CallbackShortcuts 单独完成：它在焦点链**外部**，
          //   TextField 这类控件若把 Esc 就地消费，事件就冒不到它那里。
          onKeyEvent: (node, event) {
            if (event is KeyDownEvent &&
                event.logicalKey == LogicalKeyboardKey.escape) {
              _close();
              return KeyEventResult.handled;
            }
            return KeyEventResult.ignored;
          },
          child: Scaffold(
            backgroundColor: PB.bgPane,
            body: SafeArea(
              child: BrowserPane(state: widget.state.browser, onClose: _close),
            ),
          ),
        ),
      ),
    );
  }
}

class _EmptyHint extends StatelessWidget {
  const _EmptyHint({
    required this.room,
    required this.lead,
    this.mood = AvatarMood.idle,
    this.onTapMember,
  });

  final Room room;
  final Bot? lead;
  final AvatarMood mood;
  final void Function(String name)? onTapMember;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final isGroup = room.isGroup;
    final members = <(String seed, String name)>[
      if (room.botIds.isNotEmpty)
        for (var i = 0; i < room.botIds.length; i++)
          (
            room.botIds[i],
            state.botById(room.botIds[i])?.name ??
                (i < room.botNames.length ? room.botNames[i] : room.botIds[i]),
          )
      else
        for (final name in room.botNames) (name, name),
    ];
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(36),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            if (isGroup)
              GroupBlobAvatar(
                seeds: room.botIds,
                size: 64,
                animate: true,
                mood: mood,
                activityListenable: state.roomActivityTickFor(room.id),
                reactionListenable: state.lastReactionEvent,
                reactionRoomId: room.id,
              )
            else
              BlobAvatar(
                seed: room.botIds.isNotEmpty ? room.botIds.first : room.id,
                color: PB.colorFor(
                  room.botIds.isNotEmpty ? room.botIds.first : room.id,
                ),
                emoji: lead?.emoji,
                size: 64,
                animate: true,
                mood: mood,
                activityListenable: state.roomActivityTickFor(room.id),
                reactionListenable: state.lastReactionEvent,
                reactionRoomId: room.id,
                // 空会话里这个大头像是"孤零零挂着"的，戳一下挤一下不会抢谁的点击
                interactive: true,
              ),
            const SizedBox(height: 20),
            Text(
              isGroup ? room.name : (lead?.name ?? room.name),
              style: const TextStyle(
                fontSize: PB.fsLg,
                fontWeight: FontWeight.w500,
              ),
            ),
            const SizedBox(height: 8),
            Text(
              room.topic.isNotEmpty
                  ? room.topic
                  : (isGroup
                        ? s.t('chat.emptyGroupHint')
                        : s.t('chat.emptyDmHint')),
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: PB.fsSm,
                color: PB.textQuaternary,
                height: 1.6,
              ),
            ),
            if (isGroup && members.isNotEmpty) ...[
              const SizedBox(height: 16),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                alignment: WrapAlignment.center,
                children: [
                  for (final (seed, memberName) in members)
                    Material(
                      color: PB.bgBubble,
                      borderRadius: BorderRadius.circular(PB.rFull),
                      child: InkWell(
                        borderRadius: BorderRadius.circular(PB.rFull),
                        onTap: onTapMember == null
                            ? null
                            : () => onTapMember!(memberName),
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 10,
                            vertical: 5,
                          ),
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(PB.rFull),
                            border: Border.all(color: PB.borderTertiary),
                          ),
                          child: AvatarHoverScope(
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                BlobAvatar(
                                  seed: seed,
                                  color: PB.colorFor(seed),
                                  size: 14,
                                  animate: false,
                                ),
                                const SizedBox(width: 6),
                                Text(
                                  memberName,
                                  style: TextStyle(
                                    fontSize: PB.fsXs,
                                    color: PB.textTertiary,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _Composer extends StatefulWidget {
  const _Composer({
    required this.controller,
    required this.focus,
    required this.busy,
    required this.pending,
    required this.uploading,
    this.replyingTo,
    this.onCancelReply,
    this.onInterceptKey,
    required this.onPickImages,
    required this.onPickFiles,
    required this.onTeach,
    this.onPasteImage,
    required this.onRemovePending,
    required this.onSend,
    required this.onStop,
  });

  final TextEditingController controller;
  final FocusNode focus;
  final bool busy;
  final List<Attachment> pending;
  final bool uploading;
  final Msg? replyingTo;
  final VoidCallback? onCancelReply;
  final KeyEventResult Function(KeyEvent event)? onInterceptKey;
  final VoidCallback onPickImages;
  final VoidCallback onPickFiles;

  /// 「教它做一项任务」——把用户口述的做法存成 bot 的技能
  final VoidCallback onTeach;

  /// Ctrl+V 粘进来一张图（截图）：直接当附件发出去
  final Future<void> Function(String name, List<int> bytes)? onPasteImage;
  final void Function(Attachment) onRemovePending;
  final VoidCallback onSend;
  final VoidCallback onStop;

  @override
  State<_Composer> createState() => _ComposerState();
}

class _ComposerState extends State<_Composer> {
  /// 一体式胶囊里那两颗按钮（停止 / 发送）的直径。
  ///
  /// 32 是和单行文字（13px × 1.4 ≈ 18px）配出来的：再大就把胶囊撑高，
  /// 再小点不中。「回到底部」是独立浮动的，仍用 40。
  static const double _composerButtonSize = 32;

  bool _hasText = false;

  /// 输入框里是否有换行（决定胶囊内按钮是居中还是贴底）。
  bool _multiLine = false;

  /// 悬浮菜单锚在 "+" 按钮上
  final GlobalKey _plusKey = GlobalKey();

  void _openMenu() {
    final s = L10n.s(context);
    showFloatingMenu(
      context: context,
      anchorKey: _plusKey,
      entries: [
        FloatingMenuEntry(
          icon: LucideIcons.image,
          label: s.t('chat.addAttachment'),
          hint: s.t('chat.multiSelect'),
          onTap: widget.onPickImages,
        ),
        FloatingMenuEntry(
          icon: LucideIcons.paperclip,
          label: s.t('chat.uploadFile'),
          hint: s.t('chat.uploadFileHint'),
          onTap: widget.onPickFiles,
        ),
        FloatingMenuEntry(
          icon: LucideIcons.target,
          label: s.t('chat.teachTask'),
          iconColor: PB.danger,
          onTap: widget.onTeach,
        ),
      ],
    );
  }

  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_onTextChanged);
    _hasText = widget.controller.text.trim().isNotEmpty;
    _multiLine = widget.controller.text.contains('\n');
  }

  /// 粘贴重入守卫：连按 Ctrl+V 时只跑一次（避免堆多个 PowerShell/osascript 子进程）。
  bool _pasting = false;

  /// Ctrl+V：文本优先（< 1ms），没有文本才去读剪贴板图片。
  ///
  /// ★ 以前先 readClipboardImage()：它要起 PowerShell / osascript，Windows 上
  ///   典型 80~300ms，连按几次就叠出好几个子进程 —— 用户看到的是「粘贴卡一下」。
  Future<void> _paste() async {
    if (_pasting) return;
    _pasting = true;
    try {
      final data = await Clipboard.getData(Clipboard.kTextPlain);
      final text = data?.text;
      if (text != null && text.isNotEmpty) {
        final value = widget.controller.value;
        final sel = value.selection;
        final start = sel.isValid ? sel.start : value.text.length;
        final end = sel.isValid ? sel.end : value.text.length;
        widget.controller.value = TextEditingValue(
          text: value.text.replaceRange(start, end, text),
          selection: TextSelection.collapsed(offset: start + text.length),
        );
        return;
      }
      final img = await readClipboardImage();
      if (img == null) return;
      try {
        await widget.onPasteImage?.call(img.name, img.bytes);
      } finally {
        img.dispose();
      }
    } finally {
      _pasting = false;
    }
  }

  void _onTextChanged() {
    final hasText = widget.controller.text.trim().isNotEmpty;
    // 换行数变了也要重建：胶囊里 ➕/按钮的对齐方式按行数切换
    // （单行居中、多行贴底），不重建的话对齐不会跟着变。
    final multiLine = widget.controller.text.contains('\n');
    if (hasText != _hasText || multiLine != _multiLine) {
      setState(() {
        _hasText = hasText;
        _multiLine = multiLine;
      });
    }
  }

  /// 输入法是不是**正在组词**（候选框还挂着没确认）。
  ///
  /// 为什么必须看这个：中文用户打英文单词时，候选框里的字母还没落进输入框，
  /// 这时候按回车是「选这个候选词」而不是「发送」。若把回车当成发送，
  /// 消息会带着半截内容飞出去，输入框还会被清空 —— 用户看起来就是
  /// “输入法吃字了”。日文/韩文的候选框同理。
  ///
  /// `composing` 为空（`TextRange.empty`）才说明没在组词。
  bool _isComposing() {
    final composing = widget.controller.value.composing;
    return composing.isValid && !composing.isCollapsed;
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onTextChanged);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final controller = widget.controller;
    final busy = widget.busy;
    final onSend = widget.onSend;
    final onStop = widget.onStop;
    final pending = widget.pending;
    final hasText = _hasText || pending.isNotEmpty;

    return SafeArea(
      top: false,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (widget.replyingTo != null)
            _ComposerReplyBar(
              key: const ValueKey('composer-reply-bar'),
              target: widget.replyingTo!,
              onCancel: widget.onCancelReply,
            ),
          //   同上：这一行出现/消失也会挤掉输入框，必须给 key
          if (pending.isNotEmpty || widget.uploading)
            Padding(
              key: const ValueKey('composer-pending'),
              // ★ 左右留白交给外层 _tapToReattach（与内容列对齐），这里不要重复
              padding: const EdgeInsets.fromLTRB(0, 0, 0, 6),
              child: SizedBox(
                height: 56,
                child: ListView(
                  scrollDirection: Axis.horizontal,
                  children: [
                    if (widget.uploading)
                      Padding(
                        padding: EdgeInsets.symmetric(
                          horizontal: 8,
                          vertical: 10,
                        ),
                        child: SizedBox(
                          width: 36,
                          height: 36,
                          child: Center(
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              color: PB.colors(context).accentBright,
                            ),
                          ),
                        ),
                      ),
                    for (final att in pending)
                      Padding(
                        padding: const EdgeInsets.only(right: 8, top: 4),
                        child: Stack(
                          clipBehavior: Clip.none,
                          children: [
                            Container(
                              width: 48,
                              height: 48,
                              decoration: BoxDecoration(
                                color: PB.bgActive,
                                borderRadius: BorderRadius.circular(PB.rXl),
                                border: Border.all(color: PB.borderSecondary),
                              ),
                              clipBehavior: Clip.antiAlias,
                              child: att.isImage
                                  ? Image.network(
                                      AppScope.read(context).fileUrl(att.id) ??
                                          '',
                                      fit: BoxFit.cover,
                                      errorBuilder: (c, e, s) => Icon(
                                        LucideIcons.image,
                                        size: 18,
                                        color: PB.textQuaternary,
                                      ),
                                    )
                                  : Icon(
                                      LucideIcons.fileText,
                                      size: 18,
                                      color: PB.textSecondary,
                                    ),
                            ),
                            Positioned(
                              right: -6,
                              top: -6,
                              child: GestureDetector(
                                onTap: () => widget.onRemovePending(att),
                                child: Container(
                                  padding: const EdgeInsets.all(2),
                                  decoration: BoxDecoration(
                                    color: PB.bgActive,
                                    shape: BoxShape.circle,
                                  ),
                                  child: Icon(
                                    LucideIcons.x,
                                    size: 12,
                                    color: PB.textSecondary,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
            ),
          // 输入行：整个 composer 里**唯一有状态**的东西（TextField 的
          // EditableText）。给它一个稳定的 key，任何兄弟的增删都不会碰到它。
          //
          // ★ 一体式胶囊：➕、输入框、停止/发送都在**同一个圆角框里**。
          //   原来它们是四个并列的独立圆按钮，➕ 和发送都在框外 ——
          //   视觉上像工具栏，不像一个输入框。
          //
          //   按钮 32px、贴底对齐（crossAxisAlignment.end）：多行输入时
          //   按钮跟着最后一行往下走，不会吊在中间。
          Padding(
            key: const ValueKey('composer-input-row'),
            padding: const EdgeInsets.fromLTRB(0, 0, 0, 8),
            child: AnimatedContainer(
              key: const ValueKey('composer-capsule'),
              duration: const Duration(milliseconds: 180),
              curve: Curves.easeOut,
              decoration: BoxDecoration(
                color: PB.bgInput,
                borderRadius: BorderRadius.circular(22),
                border: Border.all(
                  color: widget.focus.hasFocus
                      ? PB.colors(context).accent.withValues(alpha: 0.45)
                      : PB.borderSecondary,
                ),
                boxShadow: widget.focus.hasFocus
                    ? PB.glow(PB.colors(context).accent, blur: 14, alpha: 0.12)
                    : null,
              ),
              // 四边统一：左右 6 / 上下 4。
              // 上下给 4 之后单行总高 = 32(按钮) + 8 = 40，
              // 输入框单行内高也调成 32，于是三者天然垂直居中。
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
              // ★ 对齐方式按行数切换：单行居中、多行贴底。
              //
              //   单行：三者都是 32 高，center 让它们在同一水平线上（实测 0.0 偏差）。
              //   多行：输入框变高，按钮必须贴底（end），否则会吊在中间。
              //
              //   判断依据用换行符数量 —— 比读渲染后的行高便宜，且足够准：
              //   有换行就一定是多行；没有换行时单行长文本会横向滚动而不是换行。
              child: Row(
                crossAxisAlignment: _multiLine
                    ? CrossAxisAlignment.end
                    : CrossAxisAlignment.center,
                children: [
                  // ➕ 在框内左侧。
                  // 外面套一个固定 32 的盒子并给 key：测试要量「按钮占位」
                  // 而不是它里面那个 19px 图标 —— 按图标量出的边距会偏小。
                  Container(
                    key: const ValueKey('composer-plus'),
                    width: 32,
                    height: 32,
                    alignment: Alignment.center,
                    child: PlusTriggerButton(
                      anchorKey: _plusKey,
                      size: 32,
                      tooltip: s.t('chat.attachOrTeach'),
                      onTap: _openMenu,
                    ),
                  ),
                  const SizedBox(width: 4),
                  // 中间：输入框本身（回车/换行/粘图那套原样保留）
                  Expanded(
                    child: Focus(
                      // Enter 发送 / Shift+Enter 换行 / Ctrl(⌘)+Enter 也发送
                      onKeyEvent: (node, event) {
                        if (event is! KeyDownEvent &&
                            event is! KeyRepeatEvent) {
                          return KeyEventResult.ignored;
                        }
                        if (_isComposing()) return KeyEventResult.ignored;
                        final intercepted = widget.onInterceptKey?.call(event);
                        if (intercepted == KeyEventResult.handled) {
                          return KeyEventResult.handled;
                        }
                        final key = event.logicalKey;
                        final isEnter =
                            key == LogicalKeyboardKey.enter ||
                            key == LogicalKeyboardKey.numpadEnter;
                        if (!isEnter) return KeyEventResult.ignored;
                        // Shift+Enter 交给 TextField 自己插换行
                        if (HardwareKeyboard.instance.isShiftPressed) {
                          return KeyEventResult.ignored;
                        }
                        onSend();
                        return KeyEventResult.handled;
                      },
                      // ★ 桌面快捷键：按系统习惯绑定（Mac ⌘ / Windows Ctrl）。
                      //   显式声明而不是全靠 Flutter 默认，是因为这里在
                      //   PasteTextIntent 上加了"剪贴板有图就发图"的逻辑 ——
                      //   接管了默认行为，就得把配套的编辑快捷键补全。
                      child: Shortcuts(
                        shortcuts: desktopEditingShortcuts(),
                        child: Actions(
                          actions: <Type, Action<Intent>>{
                            ...desktopEditingActions(controller),
                            // ⌘V / Ctrl+V：先看剪贴板里有没有图（截图），有就当附件
                            PasteTextIntent: CallbackAction<PasteTextIntent>(
                              onInvoke: (_) {
                                unawaited(_paste());
                                return null;
                              },
                            ),
                          },
                          child: TextField(
                            controller: controller,
                            focusNode: widget.focus,
                            // ★ 右键 / 长按菜单里始终给「粘贴」：默认实现会在
                            //   剪贴板是截图、或输入框为空时藏掉它，桌面端就粘不了图；
                            //   有 paste 项时也换成自己的回调（有图就发图）。
                            contextMenuBuilder: (context, editableTextState) {
                              return AdaptiveTextSelectionToolbar.buttonItems(
                                anchors: editableTextState.contextMenuAnchors,
                                buttonItems: composerMenuItemsWithPaste(
                                  editableTextState.contextMenuButtonItems,
                                  () {
                                    ContextMenuController.removeAny();
                                    unawaited(_paste());
                                  },
                                ),
                              );
                            },
                            // ★ 进会话就聚焦输入框 —— 用户不用先点一下才能打字。
                            autofocus: true,
                            minLines: 1,
                            maxLines: 6,
                            keyboardType: TextInputType.multiline,
                            textInputAction: chatInputAction,
                            // ★ onSubmitted 也必须挡同一件事。
                            //   桌面端 Enter 走 onKeyEvent，但手机/某些 IME
                            //   会直接触发 onSubmitted —— 两条路都要看组词状态。
                            onSubmitted: (_) {
                              if (_isComposing()) return;
                              onSend();
                            },
                            style: const TextStyle(
                              fontSize: PB.fsBase,
                              height: 1.4,
                            ),
                            decoration: InputDecoration(
                              hintText: s.t('chat.composerHint'),
                              hintStyle: TextStyle(
                                color: PB.textQuaternary,
                                fontSize: PB.fsBase,
                              ),
                              border: InputBorder.none,
                              enabledBorder: InputBorder.none,
                              focusedBorder: InputBorder.none,
                              filled: false,
                              isDense: true,
                              // 单行高度必须等于按钮直径 32：
                              //   文字行高 = 13 × 1.4 ≈ 18.2
                              //   (32 - 18.2) / 2 ≈ 6.9 → 取 7
                              // 原来是 13（单行约 44），所以单行时按钮
                              // 总比文字矮一截、看起来不居中。
                              contentPadding: const EdgeInsets.symmetric(
                                vertical: 7,
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 4),
                  // 右侧：忙时先停，再发；不忙只有发。
                  //
                  // ★ 不再加 bottom 偏移。原来这里额外给了 bottom: 6，
                  //   而左边的 ➕ 没加 —— 单行时右侧按钮偏上、➕ 贴底，
                  //   两边不对称。现在靠胶囊的上下内边距 + 输入框内高
                  //   统一对齐，两侧都不需要额外偏移。
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (busy) ...[
                        _RoundButton(
                          key: const ValueKey('composer-stop'),
                          icon: LucideIcons.square,
                          color: PB.bgActive,
                          iconColor: PB.textSecondary,
                          tooltip: s.t('chat.stopTurn'),
                          onTap: onStop,
                          size: _composerButtonSize,
                        ),
                        const SizedBox(width: 6),
                      ],
                      // ★ 发送键永远是向上箭头（原来是忙时变闪电，用户看不懂）。
                      //   忙且没字 → 不显示发送键（只有停止键有意义）
                      //   忙且有字 → 显示箭头，tooltip 说明会排队/插话
                      if (!busy || hasText)
                        _RoundButton(
                          key: const ValueKey('composer-send'),
                          icon: LucideIcons.arrowUp,
                          color: hasText
                              ? PB.colors(context).accent
                              : PB.bgActive,
                          iconColor: hasText ? Colors.white : PB.textQuaternary,
                          tooltip: busy
                              ? s.t('chat.sendBusy')
                              : s.t('chat.send'),
                          onTap: onSend,
                          size: _composerButtonSize,
                        ),
                    ],
                  ),
                ],
              ),
            ),
          ),
          // ★ 不放「Enter 发送 · Shift+Enter 换行」的操作说明：
          //   1. 回车能发送不需要被告知 —— 正常聊天软件都不说。
          //   2. 若做成"有字才出现"，一出现就把整个输入区顶高一行，
          //      整个界面会突然波动一下。
          //   快捷键本身照旧（Enter 发送、Shift+Enter 换行）。
        ],
      ),
    );
  }
}

class _RoundButton extends StatefulWidget {
  const _RoundButton({
    super.key,
    required this.icon,
    required this.color,
    required this.iconColor,
    required this.onTap,
    this.tooltip,
    this.size = 40,
  });

  final IconData icon;
  final Color color;
  final Color iconColor;
  final VoidCallback onTap;
  final String? tooltip;

  /// 直径。输入框内那两颗用 32（和单行文字同高），
  /// 「回到底部」这类独立浮动的保持 40。
  final double size;

  @override
  State<_RoundButton> createState() => _RoundButtonState();
}

class _RoundButtonState extends State<_RoundButton> {
  bool _down = false;

  @override
  Widget build(BuildContext context) {
    final button = Padding(
      padding: const EdgeInsets.only(bottom: 1),
      child: AnimatedScale(
        scale: _down ? 0.92 : 1.0,
        duration: const Duration(milliseconds: 90),
        curve: Curves.easeOutCubic,
        child: Material(
          color: widget.color,
          shape: const CircleBorder(),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onHighlightChanged: (v) {
              if (v != _down && mounted) setState(() => _down = v);
            },
            onTap: widget.onTap,
            child: SizedBox(
              width: widget.size,
              height: widget.size,
              child: Icon(
                widget.icon,
                size: widget.size * 0.475,
                color: widget.iconColor,
              ),
            ),
          ),
        ),
      ),
    );
    return widget.tooltip == null
        ? button
        : Tooltip(message: widget.tooltip!, child: button);
  }
}

/// 新消息淡入 + 轻微上浮，不要"啪"地蹦出来
/// 这条消息是不是「从别处转过来的」（需要在气泡上方挂「消息来自 X」）。
///
/// 判断依据是「作者不在这个会话的名单里」，但**主控永远不算**：
/// 主控是全局派活的人，它出现在部门群/某个 bot 的私聊里，本身就是正常的下发任务
/// 或者对任务的回复。把它标成「消息来自 主控」，用户会以为这些消息是从别处
/// 转进来的二手信息，反而看不清真正的链路。
///
/// 真正需要标记的是：某个成员 bot 被负责人转进群里的话（它确实不在这个会话）。
bool isRelayedAuthor({Bot? author, required Room room}) {
  if (author == null) return false;
  if (author.isMain) return false;
  return !room.botIds.contains(author.id);
}

/// 「消息来自 X」—— 这条不是这个会话的人说的，是从别处转过来的。
///
/// 形态：一行居中的小字 + 头像，**可点** ——
/// 点开是**只读**的窥视，看那个 bot 的私聊里到底说了什么，整条链路就看清了。
/// bot 主动私信时另有"已发送给 X"标记；这条覆盖转发进来的消息。
class _RelayedFrom extends StatefulWidget {
  const _RelayedFrom({required this.bot, this.onTap});

  final Bot bot;

  /// null = 找不到对应的私聊房间，只显示"是谁说的"，不给点
  final VoidCallback? onTap;

  @override
  State<_RelayedFrom> createState() => _RelayedFromState();
}

class _RelayedFromState extends State<_RelayedFrom> {
  bool _hover = false;

  @override
  Widget build(BuildContext context) {
    final canTap = widget.onTap != null;
    final accent = PB.colorFor(widget.bot.id);
    return Align(
      alignment: Alignment.center,
      child: MouseRegion(
        cursor: canTap ? SystemMouseCursors.click : SystemMouseCursors.basic,
        onEnter: (_) => setState(() => _hover = true),
        onExit: (_) => setState(() => _hover = false),
        child: GestureDetector(
          onTap: widget.onTap,
          child: Container(
            margin: const EdgeInsets.only(bottom: 6),
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
            decoration: BoxDecoration(
              color: _hover && canTap ? PB.bgHover : Colors.transparent,
              borderRadius: BorderRadius.circular(PB.rFull),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  L10n.s(context).t('chat.relayedFrom'),
                  style: TextStyle(
                    fontSize: PB.fsXxs,
                    color: PB.textQuaternary,
                  ),
                ),
                const SizedBox(width: 6),
                BlobAvatar(
                  seed: widget.bot.id,
                  color: accent,
                  emoji: widget.bot.emoji,
                  size: 14,
                  animate: false,
                ),
                const SizedBox(width: 5),
                Text(
                  widget.bot.name,
                  style: TextStyle(
                    fontSize: PB.fsXxs,
                    fontWeight: FontWeight.w500,
                    color: canTap ? accent : PB.textTertiary,
                  ),
                ),
                if (canTap) ...[
                  const SizedBox(width: 4),
                  Icon(
                    LucideIcons.chevronRight,
                    size: 12,
                    color: _hover ? accent : PB.textQuaternary,
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 消息时间戳：小到不抢戏，但每条都有 —— 插话重排之后，
/// 位置顺序不再等于时间顺序，时间戳是用户核对"谁在什么时候说的"的唯一依据。
class _TimeLabel extends StatelessWidget {
  const _TimeLabel({required this.createdAt, this.alignEnd = false});

  final int createdAt;
  final bool alignEnd;

  @override
  Widget build(BuildContext context) {
    final text = formatTime(createdAt);
    if (text.isEmpty) return const SizedBox.shrink();
    return Align(
      alignment: alignEnd ? Alignment.centerRight : Alignment.centerLeft,
      child: Text(
        text,
        style: TextStyle(
          fontSize: 9,
          color: PB.textQuaternary,
          letterSpacing: 0.2,
        ),
      ),
    );
  }
}

/// 长按菜单包装：只在**触屏**上参与手势竞争。
///
/// 为什么不直接用 GestureDetector(onLongPress:)：
///   Flutter 的 SelectableRegion 在桌面端是用 TapAndPanGestureRecognizer
///   处理鼠标拖动选区的。外层再挂一个 LongPressGestureRecognizer，
///   两者会同时进手势竞技场：长按计时器 500ms 一到就把竞技场赢走，
///   正在进行的拖动随之中断 —— 表现就是"文字拖不动、选不上"。
///
///   长按本来是移动端交互（桌面有右键菜单和 ⌘C）。所以这里把长按
///   限定在 touch/stylus 设备上：鼠标拖动归选区，手指长按归菜单，
///   两者不再抢同一个指针。
Widget _longPressWrapper(VoidCallback? onLongPress, Widget child) {
  if (onLongPress == null) return child;
  return RawGestureDetector(
    gestures: <Type, GestureRecognizerFactory>{
      LongPressGestureRecognizer:
          GestureRecognizerFactoryWithHandlers<LongPressGestureRecognizer>(
            () => LongPressGestureRecognizer(),
            (instance) => instance
              ..onLongPress = onLongPress
              // 桌面鼠标不参与：把拖动让给文字选区
              ..supportedDevices = const <PointerDeviceKind>{
                PointerDeviceKind.touch,
                PointerDeviceKind.stylus,
                PointerDeviceKind.invertedStylus,
              },
          ),
    },
    child: child,
  );
}

/// 系统消息条：`authorType == 'system'` 的那几条（叫停 / 调度 / 中断 / 等待压缩 / 失败回执）。
///
/// ★ 为什么必须单独画：这些消息只带 `authorId`（历史包袱）而没有「本人发言」的语义，
///   一旦套进 Bot 气泡就会：拿 authorId 去查 Bot → 画它的 BlobAvatar、贴「负责人」徽章、
///   用气泡样式排正文。rc.3 真机上的现场就是「评测负责人：已让评测负责人停下」。
///
/// 形态：居中的细胶囊（info 图标 + 来源标签 + 正文），正文可选中复制；
/// 不画头像、不贴头衔、不参与「同一作者连续消息」的合并。
/// 「密钥已自动脱敏隐藏」：服务端把明文 API Key 原地打码后留下的提示。
///
/// 不加这一行，用户会以为输入框/客户端把长密钥截断了（实机反馈：
/// 「长密钥被压缩」）。小锁 + 极轻的灰字，只在被脱敏的消息下出现。
class _SecretRedactedHint extends StatelessWidget {
  const _SecretRedactedHint();

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(LucideIcons.lock, size: 11, color: PB.textQuaternary),
        const SizedBox(width: 3),
        Text(
          L10n.s(context).t('chat.secretRedacted'),
          style: TextStyle(fontSize: PB.fsXxs, color: PB.textQuaternary),
        ),
      ],
    );
  }
}

class SystemNotice extends StatelessWidget {
  const SystemNotice({super.key, required this.msg});

  final Msg msg;

  @override
  Widget build(BuildContext context) {
    final label = msg.authorName.trim();
    final hasLabel = label.isNotEmpty && label != msg.text.trim();
    // ★ 系统提示必须带时间（真机：连跑几段后弹一条「本轮到上限」，卡片没时间，
    //   看起来就像刚发的新消息没重置预算，用户合理怀疑是 bug）。
    //   复用 formatTime：今天只看 HH:mm，跨天自动带 M/d。
    final stamp = msg.createdAt > 0 ? formatTime(msg.createdAt) : '';
    final hasHead = hasLabel || stamp.isNotEmpty;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      child: Align(
        alignment: Alignment.center,
        child: Container(
          constraints: const BoxConstraints(maxWidth: 620),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          decoration: BoxDecoration(
            color: PB.bgElevated,
            borderRadius: BorderRadius.circular(PB.rXl),
            border: Border.all(color: PB.borderSecondary),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 1),
                child: Icon(
                  Icons.info_outline_rounded,
                  size: 14,
                  color: PB.textTertiary,
                ),
              ),
              const SizedBox(width: 8),
              Flexible(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (hasHead)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 2),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (hasLabel)
                              Flexible(
                                child: Text(
                                  label,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w600,
                                    color: PB.textTertiary,
                                  ),
                                ),
                              ),
                            if (hasLabel && stamp.isNotEmpty)
                              const SizedBox(width: 6),
                            if (stamp.isNotEmpty)
                              Text(
                                stamp,
                                style: TextStyle(
                                  fontSize: 11,
                                  color: PB.textQuaternary,
                                  fontFeatures: const [
                                    FontFeature.tabularFigures(),
                                  ],
                                ),
                              ),
                          ],
                        ),
                      ),
                    // 可选中复制：系统回执里有任务名、原因，用户经常要往外贴
                    SelectableText(
                      msg.text,
                      style: TextStyle(
                        fontSize: 12.5,
                        height: 1.45,
                        color: PB.textSecondary,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 本地文档（PDF / Office / 音视频…）交给系统默认程序。
///
/// ★ 只接受 [resolveChatLink] 判定为 localSystemOpen 的扩展名：可执行文件
///   在解析层就被拒绝，永远走不到 launchUrl。
Future<void> openLocalFileWithSystem(
  BuildContext context,
  String path,
  String name,
) async {
  var opened = false;
  try {
    opened = await launchUrl(
      Uri.file(path),
      mode: LaunchMode.externalApplication,
    );
  } catch (_) {
    opened = false;
  }
  if (!context.mounted) return;
  if (!opened) {
    toast(
      context,
      L10n.s(context).tf('link.openFailedFile', {'name': name}),
      kind: ToastKind.error,
    );
  }
}

/// 本地目录（`页面流程熟悉/`、`~/work/x`）交给 Finder / 资源管理器打开。
///
/// ★ 目录没有扩展名，绝不走 [isSafeSystemOpenLocalFile] 那套文件白名单：
///   先确认它此刻还在（旧路径不该弹一个系统错误框），再用 `Uri.directory`。
Future<void> openLocalDirectoryWithSystem(
  BuildContext context,
  String path,
  String name,
) async {
  var opened = false;
  try {
    if (Directory(path).existsSync()) {
      opened = await launchUrl(
        Uri.directory(path),
        mode: LaunchMode.externalApplication,
      );
    }
  } catch (_) {
    opened = false;
  }
  if (!context.mounted) return;
  if (!opened) {
    toast(
      context,
      L10n.s(context).tf('link.openFailedFile', {'name': name}),
      kind: ToastKind.error,
    );
  }
}

/// 聊天里的链接点一下：网页 / 系统应用 / 附件 / 本地 HTML。
///
/// ★ 不能再把一切交给 `normalizeUrl()`：本地路径（`./report.html`、`D:\work\x.html`）
///   会被它当搜词拿去 Bing，`file:///…` 则直接返回 null（点了没反应）。
///   判定全在 `chat_link_resolver.dart`，这里只负责分派。
Future<void> handleChatLinkTap(
  BuildContext context,
  String raw,
  Msg msg, [
  List<Msg>? history,
]) async {
  final state = AppScope.read(context);
  final resolution = resolveChatLink(
    raw,
    message: msg,
    history: history ?? state.messages[msg.roomId] ?? const <Msg>[],
    workspace: state.serverInfo?.workspace,
    fileUrl: (file) => state.fileUrl(file.id),
  );
  switch (resolution) {
    case ChatLinkWebUrl(:final url):
      state.openInBrowser(url);
    case ChatLinkExternalUrl(:final uri):
      try {
        await launchUrl(uri, mode: LaunchMode.externalApplication);
      } catch (_) {
        if (context.mounted) {
          toast(
            context,
            L10n.s(context).t('link.openFailed'),
            kind: ToastKind.error,
          );
        }
      }
    case ChatLinkAttachment(:final file, :final url):
      await openAttachmentPreview(context, file, url);
    case ChatLinkLocalPreview(:final path, :final name, :final size):
      await openAttachmentPreviewRequest(
        context,
        AttachmentPreviewRequest.localFile(path: path, name: name, size: size),
      );
    case ChatLinkLocalSystemOpen(:final path, :final name):
      await openLocalFileWithSystem(context, path, name);
    case ChatLinkLocalDirectory(:final path, :final name):
      await openLocalDirectoryWithSystem(context, path, name);
    case ChatLinkMissingLocalFile(:final label):
      toast(
        context,
        L10n.s(context).tf('link.missingLocalFile', {'name': label}),
        kind: ToastKind.error,
      );
    case ChatLinkRejected():
      return;
  }
}

class _MessageRow extends StatelessWidget {
  const _MessageRow({
    required this.msg,
    required this.showAuthor,
    required this.showAvatar,
    required this.bot,
    required this.isGroup,
    required this.onLongPress,
    this.onReply,
    this.onMention,
    this.onQuoteTap,
    this.highlighted = false,
    this.mentions = const [],
    this.isLead = false,
    this.mentionOf,
    this.columnWidth,
  });

  final Msg msg;
  final bool showAuthor;
  final VoidCallback? onReply;
  final VoidCallback? onMention;
  final void Function(String targetId)? onQuoteTap;
  final bool highlighted;

  /// 消息列的实际可用宽度（聊天栏被展开成多宽，不是整个窗口多宽）。
  ///
  /// 为什么不用 MediaQuery：右侧开着面板 + 浏览器栏时，窗口 2000px
  /// 而聊天栏可能只有 500px —— 按窗口算气泡会被撑到比聊天栏还宽。
  /// 传 null 时退回 MediaQuery（单页、窄屏那些地方没人传）。
  final double? columnWidth;

  /// 这条是不是**最后一条**排队中的消息？
  ///
  /// 用户："这个下面闪电 说下一步会看到不需要每一句话都有" ——
  /// 连着插三句就挂三个提示，太吵。挂在最后一条上，读起来就是
  /// "从这儿往后它还没看到"。
  bool _isLastSteer(BuildContext context, Msg m) {
    final list = AppScope.of(context).messages[m.roomId] ?? const <Msg>[];
    for (var i = list.length - 1; i >= 0; i--) {
      if (list[i].wasSteer) return list[i].id == m.id;
    }
    return true;
  }

  /// 是不是"这个作者连续发言的最后一条" —— 头像挂在这一条上
  final bool showAvatar;
  final Bot? bot;

  /// 群聊还是私聊 —— 决定要不要画头像
  final bool isGroup;
  final VoidCallback onLongPress;

  /// 部门成员名字，用来高亮 @提及
  final List<String> mentions;

  /// 这条消息的作者是不是这个部门的负责人
  final bool isLead;

  /// @提及 → chip/悬停卡要用的信息（名字换成 bot）
  final MentionInfo? Function(String name)? mentionOf;

  /// 用户在卡片上选了/自己写了 → **原样当成一条普通消息发回去**，bot 拿到的就是"用户说话了"。
  /// 带上卡片编号：同时有几张没答时只收这一张，选项叫「取消」也不会被当成叫停。
  Future<void> _answerAsk(BuildContext context, String text) async {
    await AppScope.read(context).sendMessageTracked(msg.roomId, text, askId: msg.id);
  }

  /// 这条消息在回应谁 —— 找出被引用的那条，渲染成引用条。
  Widget _quoteStripFor(BuildContext context, Msg m) {
    final state = AppScope.of(context);
    final target = m.replyToId;
    Msg? quoted;
    if (target != null) {
      for (final x in state.messages[m.roomId] ?? const <Msg>[]) {
        if (x.id == target) {
          quoted = x;
          break;
        }
      }
    }
    final fromId = m.replyToAuthorId;
    final fallback = fromId == null ? '' : (state.botById(fromId)?.name ?? '');
    return MsgQuoteStrip(
      quoted: quoted,
      fallbackName: fallback,
      onTap: quoted != null && onQuoteTap != null
          ? () => onQuoteTap!(quoted!.id)
          : null,
    );
  }

  @override
  Widget build(BuildContext context) {
    // 引用行（bot 私信了别的 bot）不画气泡，只渲染一个可点的小浮动条。
    if (msg.isRef) return MsgRefChip(refs: msg.refs, senderBotId: msg.authorId);
    // 上下文压缩：在对话中间留一条小横条 ——
    // 不然用户看到的是"bot 刚才那几轮说的话不见了"，不知道发生了什么。
    if (msg.isCompact) return CompactNotice(msg: msg);
    // 「问你」卡片：卡住时让用户点一下/写一句，不用打字回一长串
    if (msg.isAsk) {
      return AskCard(msg: msg, onAnswer: (text) => _answerAsk(context, text));
    }
    // 「要动手了，批不批」卡片（部门规矩 = 需要批准时）
    if (msg.isApproval) {
      return ApprovalCard(
        msg: msg,
        onDecide: (approve) =>
            AppScope.read(context)
                .decideApproval(msg.approvalId ?? '', approve: approve),
      );
    }
    // 确认卡片（不可撤销动作 / 高危动作 / 权限申请）。
    //
    // ★ 谁能批（v2.1.2 起的模型）：
    //   PC 桌面端是用户自己的机器，**默认拥有直接确认权**，卡片上直接给
    //   「拒绝 / 确认批准」；已配对的手机端是同一套能力的远程遥控端。
    //   只有用户在设置里显式关掉「允许在这台电脑上批准」
    //   （`allowLocalApproval === false`）且这条确认要 device 通道时，
    //   桌面端才退回“只显示去手机上批准”。
    //
    //   这里**不再**用 `isMobilePlatform` 硬拦 —— 那正是桌面端点按钮没反应
    //   （卡片干脆被隐藏掉）的 bug 来源。
    if (msg.isConfirmation) {
      final settings = AppScope.of(context).desktopSettings;
      final allowLocal = settings['allowLocalApproval'] != false;
      final minChannel = (msg.meta?['minChannel'] as String?) ?? '';
      return ConfirmationCard(
        msg: msg,
        canApproveHere: isMobilePlatform || allowLocal || minChannel == 'local',
        // ★ 服务端权威清单说它早就不在待确认里了 → 卡片退成灰态「已过期」，
        //   不再摆一个点了也只会 404/403 的按钮。
        stillPending: AppScope.of(context)
            .isConfirmationStillPending(msg.confirmationId),
        onDecide: (approve) =>
            AppScope.read(context)
                .decideConfirmation(msg.confirmationId ?? '', approve: approve),
      );
    }

    // ★ 用户按 Esc 终止的那一条：整条不渲染。
    //
    //   跟 pi agent 里的体验对齐：终止就是终止，聊天记录里不留痕。
    //   不画"已按你的要求终止"的灰气泡 —— 看起来像程序出错了，
    //   而那是用户自己的操作，不需要被告知。
    if (hidesAbortedMessage(msg)) return const SizedBox.shrink();

    // ★ 系统消息（叫停回执 / 调度提示 / 中断回执 / 等待压缩提示 / 失败回执）单独画。
    //   `authorType == 'system'` 的消息**不是任何 Bot 说的** —— 套上 Bot 气泡就会拿
    //   `authorId` 去查头像和头衔，出现「评测负责人：已让评测负责人停下」这种精分画面。
    if (msg.authorType == 'system') return SystemNotice(msg: msg);

    final isUser = msg.isUser;
    // ★ 重试中也是「还在进行」：要转圈、要显示占位文案。
    //   原来只认 isStreaming，retrying 那条被当成「已完成但没内容」，
    //   画出来是一个没有内容的透明气泡。
    final streaming = msg.isLive;

    // ★ 名字和 emoji 一律**从 authorId 现查**，不信消息里存的那一份。
    //   消息里的 authorName 是写入时的快照 —— 用户给 bot 改完名字，
    //   已发出的消息就会一直挂着旧名字（改名的经典坑）。
    //   存着那份只当兜底：bot 被删掉之后，历史消息还得有个署名。
    final displayName = bot?.name ?? msg.authorName;
    final displayEmoji = bot?.emoji ?? msg.authorEmoji;

    final accent = PB.colorFor(msg.authorId ?? displayName);

    // 私聊里每条都是同一个人，头像和头部重复 —— 整列都不要（气泡能贴左一点）。
    // 群聊里**这一列永远占位**，只有头像本身按需画：
    // 同一串消息里如果有的行有缩进、有的没有，气泡就不在同一列上（错位）。
    final reserveAvatarColumn = isGroup;
    final avatar = showAvatar && reserveAvatarColumn;
    // 名字/职位**只在群里标**：
    //   · 私聊里一条条都是同一个人，顶上那个胶囊已经写着是谁了 ——
    //     每条气泡上再挂一遍名字，纯属重复。
    //   · 群里主控（总经理）也不标：它是"你这边的人"，标出来只是噪音。
    //     头像还留着 —— 一眼能看出"这条是它说的"。
    final showName = isGroup && showAuthor && bot?.isMain != true;
    // 气泡最宽：**消息列**的 82%，桌面端最多 760。
    //
    // ★ 必须用列宽而不是窗口宽：窗口拉得很宽、但聊天栏被左右两侧挤窄时，
    //   按窗口算会把气泡撑出聊天栏（用户看到的就是「中间像手机一样不拉伸」的反面：
    //   栏变窄了气泡却还那么大，直接把行撑爆）。
    final available = columnWidth ?? MediaQuery.sizeOf(context).width;
    // 气泡宽度随内容列：Bot 85%（≤960）/ 用户 72%（≤720）
    final layout = chatLayoutFor(available);
    final maxBubble = layout.botBubbleMax;

    if (isUser) {
      return AnimatedContainer(
        duration: const Duration(milliseconds: 220),
        decoration: highlighted
            ? BoxDecoration(
                color: PB.colors(context).accentSoft.withValues(alpha: 0.4),
                borderRadius: BorderRadius.circular(PB.rXl),
              )
            : const BoxDecoration(),
        padding: const EdgeInsets.only(top: 22),
        child: Align(
          alignment: Alignment.centerRight,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Column(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  if (msg.attachments.isNotEmpty)
                    Padding(
                      padding: EdgeInsets.only(
                        bottom: msg.text.trim().isEmpty ? 0 : 6,
                      ),
                      child: AttachmentList(
                        items: msg.attachments,
                        urlFor: (id) => AppScope.read(context).fileUrl(id),
                        onLongPress: onLongPress,
                        alignEnd: true,
                        maxWidth: layout.userBubbleMax,
                      ),
                    ),
                  if (msg.text.trim().isNotEmpty)
                    _BubbleQuickActions(
                      isUser: true,
                      textToCopy: msg.text,
                      onReply: onReply,
                      onMention: onMention,
                      onReact: (emoji) => AppScope.read(
                        context,
                      ).toggleReaction(msg.roomId, msg.id, emoji),
                      child: _longPressWrapper(
                        onLongPress,
                        Container(
                          constraints: BoxConstraints(
                            maxWidth: layout.userBubbleMax,
                          ),
                          padding: const EdgeInsets.fromLTRB(15, 13, 15, 13),
                          decoration: BoxDecoration(
                            gradient: LinearGradient(
                              begin: Alignment.topLeft,
                              end: Alignment.bottomRight,
                              colors: [
                                PB.colors(context).userBubbleTop,
                                PB.colors(context).userBubbleBottom,
                              ],
                            ),
                            borderRadius: BorderRadius.circular(PB.rBubble),
                            border: Border.all(
                              color: Colors.white.withValues(alpha: 0.10),
                            ),
                            boxShadow: PB.glow(
                              PB.colors(context).userBubbleBottom,
                              blur: 16,
                              alpha: 0.28,
                            ),
                          ),
                          child: MdText(
                            msg.text,
                            linkColor: PB.colors(context).onAccent,
                            selectable: true,
                            onMentionTap: (name) => openBotDm(context, name),
                            onLinkTap: (url) =>
                                handleChatLinkTap(context, url, msg),
                            mentionOf: mentionOf,
                            style: TextStyle(
                              fontSize: PB.fsBase,
                              height: 1.45,
                              color: PB.colors(context).onAccent,
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
              UserMsgErrorHint(msg: msg),
              if (msg.reactions.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 5, right: 4),
                  child: ReactionPills(
                    reactions: msg.reactions,
                    alignEnd: true,
                    onToggle: (emoji) => AppScope.read(
                      context,
                    ).toggleReaction(msg.roomId, msg.id, emoji),
                  ),
                ),
              // ★ 每条消息都带时间戳：插话/重排之后，顺序光靠位置看不出来，
              //   时间是唯一可信的"这条是什么时候说的"。
              Padding(
                padding: const EdgeInsets.only(top: 3, right: 4),
                child: _TimeLabel(createdAt: msg.createdAt, alignEnd: true),
              ),
              if (msg.meta?['secretRedacted'] == true)
                Padding(
                  padding: const EdgeInsets.only(top: 3, right: 4),
                  child: _SecretRedactedHint(),
                ),
              if (msg.wasSteer && _isLastSteer(context, msg))
                Padding(
                  padding: const EdgeInsets.only(top: 4, right: 4),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(
                        LucideIcons.zap,
                        size: 11,
                        color: PB.colors(context).accentBright,
                      ),
                      const SizedBox(width: 3),
                      Text(
                        // ★ 用户的新要求会让它**立刻停下**，不是排队等。
                        //   followUp 那种"排在后面"只发生在成员互相 @ 的场景；
                        //   amend 是「补一句约束、这一轮继续跑」，不能说成打断重来（P0-2）。
                        msg.meta?['queued'] == 'followUp'
                            ? L10n.s(context).t('chat.steerQueued')
                            : msg.meta?['duplex'] == 'amend'
                            ? L10n.s(context).t('chat.amendApplied')
                            : L10n.s(context).t('chat.steerInterrupted'),
                        style: TextStyle(
                          fontSize: PB.fsXxs,
                          color: PB.colors(context).link,
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ),
        ),
      );
    }

    return AvatarHoverScope(
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 220),
        decoration: highlighted
            ? BoxDecoration(
                color: PB.colors(context).accentSoft.withValues(alpha: 0.4),
                borderRadius: BorderRadius.circular(PB.rXl),
              )
            : const BoxDecoration(),
        // ★ 气泡之间的呼吸：换个人发言 26px，
        //   同一个人连着说 6px —— 间距再小，谁跟谁说的就黏成一坨。
        padding: EdgeInsets.only(top: showAuthor ? 26 : 6),
        child: Row(
          // ★ 头像**贴底**，不是贴顶 —— 这样气泡就落在头像的右上方，
          //   同时名字/职位在气泡的左上方。三者的相对位置一眼看清是谁在说。
          //   （不能用 CrossAxisAlignment.start：头像顶在最上面，名字反而跑到它右边。）
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            if (reserveAvatarColumn) ...[
              SizedBox(
                width: 34,
                child: avatar
                    ? Padding(
                        // 往下留一点，别和气泡的最后一行贴死
                        padding: const EdgeInsets.only(bottom: 2),
                        child: BlobAvatar(
                          seed: msg.authorId ?? displayName,
                          color: accent,
                          emoji: displayEmoji,
                          size: 28,
                          animate: false,
                          mood: streaming
                              ? AvatarMood.speaking
                              : AvatarMood.idle,
                        ),
                      )
                    : null,
              ),
              const SizedBox(width: 8),
            ],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (showName)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 7),
                      child: Row(
                        children: [
                          Text(
                            displayName,
                            style: TextStyle(
                              fontSize: PB.fsSm,
                              fontWeight: FontWeight.w600,
                              color: accent,
                            ),
                          ),
                          if (isLead)
                            Padding(
                              padding: const EdgeInsets.only(left: 6),
                              child: Text(
                                L10n.s(context).t('chat.leadBadge'),
                                style: TextStyle(
                                  fontSize: PB.fsXxs,
                                  fontWeight: FontWeight.w600,
                                  color: PB.textQuaternary,
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  // ★ 这条在回应谁：气泡上方一条引用。
                  //
                  //   没有它，bot 之间的往来就只是一排独立卡片，
                  //   读不出谁在接谁的话；加上之后才是「引用 + 回应」。
                  if (msg.replyToId != null) _quoteStripFor(context, msg),
                  // ★ 工具调用卡片：**平时根本不显示**。
                  //
                  //   用户看的是结论，不是“它跑了什么命令”—— 截屏里一长串
                  //   `read_shell / run_background / kill_shell` 对用户既没用也看不懂，
                  //   还把真正的回答顶到屏幕外面去了。
                  //
                  //   只保留两个必要的瞬间：
                  //     · 正在跑：一行“正在干活…”给人一个反馈（不然以为什么都没发生）
                  //     · 出错了：把失败露出来（失败不能藏）
                  //   跑完且没出错 → 整块消失。
                  // ★ 工具步骤也要跟着 streamTick 刷新。
                  //
                  //   msg.steps 的处理和 msg.delta 一样：改完自增
                  //   streamTick 就 return，不调 notifyListeners
                  //   （见 app_state.dart 的 msg.steps 分支）。
                  //   不订阅的话，「正在干活…」这行和失败卡片同样不会更新。
                  if (msg.steps.isNotEmpty)
                    streaming
                        ? ValueListenableBuilder<int>(
                            valueListenable: AppScope.read(context)
                                .streamTickFor(msg.id),
                            builder: (_, __, ___) => ToolSteps(
                              steps: msg.steps,
                              quietWhenDone: true,
                              isLive: msg.isLive,
                            ),
                          )
                        : ToolSteps(
                            steps: msg.steps,
                            // 消息跑完且无错时不渲染（组件自己返回 SizedBox.shrink）
                            quietWhenDone: true,
                            // 已经结束的消息：残留的 running 步骤按「已中断」渲染，不再转圈
                            isLive: msg.isLive,
                          ),
                  if (msg.changes != null)
                    ChangedFilesView(
                      summary: msg.changes!,
                      onFileTap: (path) =>
                          handleChatLinkTap(context, path, msg),
                    ),
                  if (msg.attachments.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 6),
                      child: AttachmentList(
                        items: msg.attachments,
                        urlFor: (id) => AppScope.read(context).fileUrl(id),
                        onLongPress: onLongPress,
                        maxWidth: maxBubble,
                      ),
                    ),
                  // ★ 「思考中」不再画空气泡。
                  //
                  //   服务端在模型调用**之前**就建了一条 text='' 的 streaming
                  //   消息，所以整个思考期（可能几秒到几十秒）这条空消息都在。
                  //   原来的做法是渲染三个点 —— 但那和左侧胶囊
                  //   「X 正在处理」说的是同一件事，纯粹重复；
                  //   而且空消息占着位置，首字到达时会有一次布局跳动。
                  //
                  //   现在：思考期什么都不画，只靠胶囊；首字一到气泡自然出现。
                  //   顺带修掉一个既有问题：断线导致结束事件丢失时，
                  //   那条空 streaming 消息会永远停在「输入中」—— 现在没有可停的东西了。
                  if (msg.text.trim().isNotEmpty)
                    // ★ 桌面端不挂 onLongPress。
                    //
                    //   长按是移动端交互；桌面上它注册的指针手势会和
                    //   SelectionArea 抢事件 —— 表现就是"文字拖不动、选不上"。
                    //   桌面端有右键菜单与 ⌘C，不需要长按。
                    _BubbleQuickActions(
                      isUser: false,
                      textToCopy: msg.text,
                      onReply: onReply,
                      onMention: onMention,
                      onReact: (emoji) => AppScope.read(
                        context,
                      ).toggleReaction(msg.roomId, msg.id, emoji),
                      child: _longPressWrapper(
                        onLongPress,
                        Container(
                          constraints: BoxConstraints(maxWidth: maxBubble),
                          padding: const EdgeInsets.fromLTRB(15, 13, 15, 13),
                          decoration: BoxDecoration(
                            color: PB.bgBubble,
                            borderRadius: BorderRadius.circular(PB.rBubble),
                            border: Border.all(
                              color: msg.status == 'error'
                                  ? PB.danger.withValues(alpha: 0.45)
                                  : (streaming
                                        ? PB
                                              .colors(context)
                                              .accent
                                              .withValues(alpha: 0.22)
                                        : PB.borderHighlight),
                            ),
                            boxShadow: PB.shadow(y: 1, blur: 4, alpha: 0.22),
                          ),
                          // ★ 流式气泡单独订阅 streamTickFor(msg.id)。
                          child: !streaming
                              ? MdText(
                                  msg.text,
                                  selectable: true,
                                  onMentionTap: (name) =>
                                      openBotDm(context, name),
                                  onLinkTap: (url) =>
                                      handleChatLinkTap(context, url, msg),
                                  mentionOf: mentionOf,
                                  mentions: mentions,
                                  style: TextStyle(
                                    fontSize: PB.fsBase,
                                    height: 1.5,
                                    color: PB.textPrimary,
                                  ),
                                )
                              : ValueListenableBuilder<int>(
                                  valueListenable: AppScope.read(context)
                                      .streamTickFor(msg.id),
                                  builder: (_, __, ___) =>
                                      StreamingMarkdownView(
                                        msg.text,
                                        streaming: true,
                                        onMentionTap: (name) =>
                                            openBotDm(context, name),
                                        onLinkTap: (url) => handleChatLinkTap(
                                          context,
                                          url,
                                          msg,
                                        ),
                                        mentionOf: mentionOf,
                                        mentions: mentions,
                                        style: TextStyle(
                                          fontSize: PB.fsBase,
                                          height: 1.5,
                                          color: PB.textPrimary,
                                        ),
                                      ),
                                ),
                        ),
                      ),
                    ),
                  if (msg.error != null && msg.error!.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 5, left: 2),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            msg.error!,
                            style: TextStyle(
                              fontSize: PB.fsXs,
                              color: PB.danger,
                            ),
                          ),
                          // 气泡上写着"请看服务端日志"，那就得让人点得到（Mac 实机 UX-4）
                          if (!msg.isLive)
                            Padding(
                              padding: const EdgeInsets.only(top: 2),
                              child: InkWell(
                                onTap: () => showDiagnosticsSheet(context),
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(
                                    vertical: 2,
                                  ),
                                  child: Text(
                                    L10n.s(context).t('diag.viewFromBubble'),
                                    style: TextStyle(
                                      fontSize: PB.fsXxs,
                                      color: PB.textTertiary,
                                      decoration: TextDecoration.underline,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  if (msg.reactions.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 5, left: 2),
                      child: ReactionPills(
                        reactions: msg.reactions,
                        onToggle: (emoji) => AppScope.read(
                          context,
                        ).toggleReaction(msg.roomId, msg.id, emoji),
                      ),
                    ),
                  // ★ 每条消息都带时间戳（同用户侧：重排后时间是唯一可信的顺序）
                  Padding(
                    padding: const EdgeInsets.only(top: 3, left: 2),
                    child: _TimeLabel(createdAt: msg.createdAt),
                  ),
                  if (msg.meta?['secretRedacted'] == true)
                    Padding(
                      padding: const EdgeInsets.only(top: 3, left: 2),
                      child: _SecretRedactedHint(),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 点 @提及 → 跳到那个 bot 的私聊。
///
/// agent 之间在群里互相 @ 派活时，用户能一键跟过去看它们私下说了什么。
/// 名字对不上就静默忽略（模型偶尔会 @ 一个不存在的名字，不该弹错）。
Future<void> openBotDm(BuildContext context, String name) async {
  if (name.isEmpty) return;
  final state = AppScope.of(context);
  Bot? target;
  for (final b in state.bots) {
    if (b.name == name) {
      target = b;
      break;
    }
  }
  if (target == null) return;
  final room = await state.ensureDm(target.id);
  if (room == null || !context.mounted) return;
  // ★ 不能用 state.openRoom(room.id)：它只记一个"正在看哪个房间"，不发通知；
  //   而宽屏分栏的选中项是 HomeShell 自己的状态，压根不看这个字段，
  //   点了 @ 什么都不会发生。走统一入口，由 HomeShell 按布局决定怎么切。
  requestRoom(context, room.id);
}

/// 悬停会"浮起来"的包裹器：上移一点、加点阴影、右边冒出一个 `>`。
///
/// 为什么要它：胶囊是**唯一**能打开右侧面板的入口，但上面什么提示都没有 ——
/// 用户不知道它可点（"现代化交互"里，可点的东西得自己说出来）。
/// 预留箭头位置，悬停时标题与头像不横移。
class _HoverLift extends StatefulWidget {
  const _HoverLift({required this.child, this.onTap});

  final Widget child;
  final VoidCallback? onTap;

  @override
  State<_HoverLift> createState() => _HoverLiftState();
}

class _HoverLiftState extends State<_HoverLift> {
  bool _hover = false;

  @override
  Widget build(BuildContext context) {
    return MouseRegion(
      cursor: SystemMouseCursors.basic,
      onEnter: (_) => setState(() => _hover = true),
      onExit: (_) => setState(() => _hover = false),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: widget.onTap,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 140),
          curve: Curves.easeOut,
          // 浮起来：往上挪 1px + 一层柔和的影
          transform: Matrix4.translationValues(0, _hover ? -1 : 0, 0),
          padding: const EdgeInsets.only(right: 6),
          decoration: BoxDecoration(
            color: PB.bgElevated,
            borderRadius: BorderRadius.circular(PB.rFull),
            border: Border.all(color: PB.borderSecondary),
            boxShadow: !_hover
                ? const []
                : isLightMode
                ? PB.shadow(y: 1, blur: 8, alpha: 0.08)
                : PB.shadow(y: 3, blur: 12, alpha: 0.36),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              widget.child,
              SizedBox.square(
                dimension: 14,
                child: AnimatedSwitcher(
                  duration: const Duration(milliseconds: 140),
                  child: _hover
                      ? Icon(LucideIcons.chevronRight, size: 14, color: PB.textTertiary)
                      : null,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 登记每条已挂载消息行的 BuildContext，供引用条跳转定位。
class _MsgAnchor extends StatefulWidget {
  const _MsgAnchor({
    required this.msgId,
    required this.registry,
    required this.child,
  });

  final String msgId;
  final Map<String, BuildContext> registry;
  final Widget child;

  @override
  State<_MsgAnchor> createState() => _MsgAnchorState();
}

class _MsgAnchorState extends State<_MsgAnchor> {
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    widget.registry[widget.msgId] = context;
  }

  @override
  void didUpdateWidget(_MsgAnchor oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.msgId != widget.msgId &&
        oldWidget.registry[oldWidget.msgId] == context) {
      oldWidget.registry.remove(oldWidget.msgId);
    }
    widget.registry[widget.msgId] = context;
  }

  @override
  void dispose() {
    if (widget.registry[widget.msgId] == context) {
      widget.registry.remove(widget.msgId);
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

/// 输入框上方的「正在引用回复某条消息」提示条。
class _ComposerReplyBar extends StatelessWidget {
  const _ComposerReplyBar({super.key, required this.target, this.onCancel});

  final Msg target;
  final VoidCallback? onCancel;

  @override
  Widget build(BuildContext context) {
    final s = L10n.s(context);
    final state = AppScope.of(context);
    final who = target.isUser
        ? s.t('rooms.me')
        : (state.botById(target.authorId)?.name ?? target.authorName);
    final excerpt = markdownPreviewText(target.text, maxChars: 64);

    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 6),
      child: Container(
        padding: const EdgeInsets.fromLTRB(10, 6, 6, 6),
        decoration: BoxDecoration(
          color: PB.bgBubble,
          borderRadius: BorderRadius.circular(PB.rLg),
          border: Border(
            left: BorderSide(color: PB.colors(context).accent, width: 2.5),
          ),
        ),
        child: Row(
          children: [
            Icon(
              LucideIcons.cornerUpLeft,
              size: 13,
              color: PB.colors(context).accentBright,
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    s.tf('chat.replyingTo', {'name': who}),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: PB.fsXxs,
                      fontWeight: FontWeight.w600,
                      color: PB.colors(context).link,
                    ),
                  ),
                  if (excerpt.isNotEmpty)
                    Text(
                      excerpt,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: PB.fsXxs,
                        color: PB.textTertiary,
                      ),
                    ),
                ],
              ),
            ),
            if (onCancel != null)
              IconButton(
                onPressed: onCancel,
                tooltip: s.t('common.close'),
                padding: EdgeInsets.zero,
                constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                visualDensity: VisualDensity.compact,
                icon: Icon(LucideIcons.x, size: 14, color: PB.textTertiary),
              ),
          ],
        ),
      ),
    );
  }
}

/// 桌面悬停快捷操作条（引用 / @TA / 复制）与移动端右滑引用手势。
class _BubbleQuickActions extends StatefulWidget {
  const _BubbleQuickActions({
    required this.isUser,
    required this.textToCopy,
    required this.child,
    this.onReply,
    this.onMention,
    this.onReact,
  });

  final bool isUser;
  final String textToCopy;
  final Widget child;
  final VoidCallback? onReply;
  final VoidCallback? onMention;

  /// 选了一个表情（点已有的胶囊 / 快捷行）。不触发新一轮执行。
  final ValueChanged<String>? onReact;

  @override
  State<_BubbleQuickActions> createState() => _BubbleQuickActionsState();
}

class _BubbleQuickActionsState extends State<_BubbleQuickActions> {
  /// 悬停操作条走 Overlay，不画在气泡里。
  ///
  /// ★ 为什么不满足于 Positioned(top: -24)：
  ///   Stack 的 hit test 只在自身 size 内生效，画到外面虽然「看得见」，
  ///   但点不到 —— 挪出去等于把按钮弄坏。放进气泡里又会挡住第一行正文
  ///   （长消息第一行往往就是结论）。所以用 OverlayEntry 另起一层：
  ///   视觉在气泡上方，点击命中由 Overlay 保证，气泡里的排版一动不动。
  OverlayEntry? _bar;

  /// 气泡右上角的锚点：操作条用 CompositedTransformFollower 跟着它。
  /// 用 LayerLink 而不是记一次 localToGlobal —— 记住的坐标不会随滚动更新，
  /// 列表一滚条子就留在原处，开始压住别的内容。
  final LayerLink _link = LayerLink();
  Timer? _hideTimer;
  bool _hovered = false;
  bool _barHovered = false;
  double _dragX = 0;

  /// 操作条切换成表情选择行（同一块 Material，不再另起浮层）。
  bool _picking = false;

  bool get _hasActions =>
      widget.onReply != null ||
      widget.onMention != null ||
      widget.onReact != null ||
      widget.textToCopy.trim().isNotEmpty;

  @override
  void dispose() {
    _hideTimer?.cancel();
    _removeBar();
    super.dispose();
  }

  void _copy(BuildContext context) {
    HapticFeedback.selectionClick();
    Clipboard.setData(ClipboardData(text: widget.textToCopy));
    toast(context, L10n.s(context).t('msg.copied'), kind: ToastKind.success);
  }

  void _onEnter() {
    _hideTimer?.cancel();
    _hovered = true;
    _syncBar();
  }

  void _onExit() {
    _hovered = false;
    // 气泡与操作条之间有几像素缝，鼠标穿过去会先触发 onExit；
    // 给一点宽限，别把条子瞬移掉导致点不中。
    _hideTimer?.cancel();
    _hideTimer = Timer(const Duration(milliseconds: 160), () {
      if (mounted && !_hovered && !_barHovered) _removeBar();
    });
  }

  void _syncBar() {
    if (!_hasActions || !mounted) return;
    if (_hovered || _barHovered) {
      _insertBar();
    } else {
      _removeBar();
    }
  }

  void _removeBar() {
    _bar?.remove();
    _bar = null;
    _picking = false;
  }

  void _insertBar() {
    if (_bar != null) return;
    final overlay = Overlay.of(context, rootOverlay: true);
    _bar = OverlayEntry(
      builder: (ctx) {
        return Positioned(
          left: 0,
          top: 0,
          // CompositedTransformFollower 会把自身画到锚点位置：
          // 气泡（target）在滚动里怎么动，条子（follower）就跟着动，
          // 永远贴在气泡右上角外侧，不会留在原地压别的消息。
          child: CompositedTransformFollower(
            link: _link,
            showWhenUnlinked: false,
            targetAnchor: Alignment.topRight,
            followerAnchor: Alignment.bottomRight,
            offset: const Offset(0, -2),
            child: MouseRegion(
              onEnter: (_) {
                _hideTimer?.cancel();
                _barHovered = true;
              },
              onExit: (_) {
                _barHovered = false;
                _syncBar();
              },
              child: _barContent(ctx),
            ),
          ),
        );
      },
    );
    overlay.insert(_bar!);
  }

  Widget _barContent(BuildContext ctx) {
    // 展开表情时用大圆角 + 限宽：24 个表情按 260px 自动折 3 行，不会撑出屏幕。
    final picking = _picking && widget.onReact != null;
    final radius = BorderRadius.circular(picking ? PB.rXl : PB.rFull);
    return Material(
      color: PB.bgElevated.withValues(alpha: 0.96),
      borderRadius: radius,
      elevation: 6,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
        decoration: BoxDecoration(
          borderRadius: radius,
          border: Border.all(color: PB.borderSecondary),
        ),
        child: picking
            ? ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 260),
                child: ReactionPickerRow(
                  compact: true,
                  onPick: (emoji) {
                    setState(() => _picking = false);
                    _removeBar();
                    widget.onReact!(emoji);
                  },
                ),
              )
            : Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (widget.onReact != null)
                    _QuickBtn(
                      icon: LucideIcons.smilePlus,
                      tooltip: L10n.s(ctx).t('msg.react'),
                      onTap: () {
                        setState(() => _picking = !_picking);
                        // ★ OverlayEntry 不会随宿主 setState 自动重建，必须显式标脏。
                        _bar?.markNeedsBuild();
                      },
                    ),
                  if (widget.onReply != null)
                    _QuickBtn(
                      icon: LucideIcons.reply,
                      tooltip: L10n.s(ctx).t('msg.reply'),
                      onTap: widget.onReply!,
                    ),
                  if (widget.onMention != null)
                    _QuickBtn(
                      icon: LucideIcons.atSign,
                      tooltip: L10n.s(ctx).t('msg.mentionBot'),
                      onTap: widget.onMention!,
                    ),
                  if (widget.textToCopy.trim().isNotEmpty)
                    _QuickBtn(
                      icon: LucideIcons.copy,
                      tooltip: L10n.s(ctx).t('msg.copyContent'),
                      onTap: () => _copy(ctx),
                    ),
                ],
              ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    Widget body = widget.child;

    if (isMobilePlatform && widget.onReply != null) {
      body = GestureDetector(
        behavior: HitTestBehavior.translucent,
        onHorizontalDragUpdate: (d) {
          final next = (_dragX + d.delta.dx).clamp(0.0, 44.0);
          if (next != _dragX) setState(() => _dragX = next);
        },
        onHorizontalDragEnd: (_) {
          final trigger = _dragX >= 36;
          setState(() => _dragX = 0);
          if (trigger) widget.onReply?.call();
        },
        onHorizontalDragCancel: () {
          if (_dragX != 0) setState(() => _dragX = 0);
        },
        child: Transform.translate(offset: Offset(_dragX, 0), child: body),
      );
    }

    if (!_hasActions) return body;

    return CompositedTransformTarget(
      link: _link,
      child: MouseRegion(
        opaque: false,
        onEnter: (_) => _onEnter(),
        onExit: (_) => _onExit(),
        child: body,
      ),
    );
  }
}

class _QuickBtn extends StatelessWidget {
  const _QuickBtn({
    required this.icon,
    required this.tooltip,
    required this.onTap,
  });

  final IconData icon;
  final String tooltip;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        borderRadius: BorderRadius.circular(PB.rFull),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(5),
          child: Icon(icon, size: 13, color: PB.textSecondary),
        ),
      ),
    );
  }
}

/// 布局后记录单条消息的真实高度，供未布局项叠加估算总高度（零重建成本）。
class _HeightRecorder extends SingleChildRenderObjectWidget {
  const _HeightRecorder({
    required this.id,
    required this.store,
    required super.child,
  });

  final String id;
  final Map<String, double> store;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderHeightRecorder(id, store);

  @override
  void updateRenderObject(
    BuildContext context,
    covariant _RenderHeightRecorder renderObject,
  ) {
    renderObject
      ..id = id
      ..store = store;
  }
}

class _RenderHeightRecorder extends RenderProxyBox {
  _RenderHeightRecorder(this.id, this.store);

  String id;
  Map<String, double> store;

  @override
  void performLayout() {
    super.performLayout();
    store[id] = size.height;
  }
}

/// 带逐项高度缓存与启发式估算的列表代理，避免懒加载滑过长短悬殊消息时 maxScrollExtent 剧烈跳变。
class _ChatSliverChildDelegate extends SliverChildBuilderDelegate {
  _ChatSliverChildDelegate(
    super.builder, {
    required super.childCount,
    required super.findChildIndexCallback,
    required this.extentOfIndex,
  });

  final double Function(int index) extentOfIndex;

  @override
  double? estimateMaxScrollOffset(
    int firstIndex,
    int lastIndex,
    double leadingScrollOffset,
    double trailingScrollOffset,
  ) {
    final count = estimatedChildCount ?? 0;
    var remaining = 0.0;
    for (var i = lastIndex + 1; i < count; i++) {
      remaining += extentOfIndex(i);
    }
    final minAllowed =
        trailingScrollOffset - math.min(0.0, leadingScrollOffset);
    return math.max(minAllowed, trailingScrollOffset + remaining);
  }
}
