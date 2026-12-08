import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/material.dart';

import '../reaction_palette.dart';
import '../theme.dart';
import '../avatar_appearance.dart';
import '../scope.dart';
import 'avatar_life.dart';
import 'avatar_character.dart';
import 'avatar_character_painter.dart';

/// 角色头像宿主，协调交互、动画及独立绘制模块。
class BlobAvatar extends StatefulWidget {
  const BlobAvatar({
    super.key,
    required this.seed,
    required this.color,
    this.emoji,
    this.size = 44,
    this.animate = true,
    this.badge,
    this.ring = false,
    this.mood = AvatarMood.idle,
    this.interactive = false,
    this.followPointer = true,
    this.hovered = false,
    this.shape,
    this.useBotAppearance = true,
    this.activityListenable,
    this.reactionListenable,
    this.reactionRoomId,
  });

  final String seed;
  final Color color;
  final int? shape;

  /// 正常头像读取当前 Bot 设置；草稿预览关闭此项，只使用显式颜色与轮廓。
  final bool useBotAppearance;
  final String? emoji;
  final double size;

  /// 是否启用呼吸、眨眼和按压动画；静态头像仍支持视线跟随。
  final bool animate;
  final Widget? badge;

  final bool ring;

  final AvatarMood mood;

  final bool hovered;

  /// 是否订阅指针；群组合中的成员禁用指针跟随。
  final bool followPointer;

  final bool interactive;

  /// 房间活动计数：长思考/跑工具步骤时把头像「唤醒」，不僵住。
  final ValueListenable<int>? activityListenable;

  /// 表态事件（统一信号源）：命中自己时播一段微表情。
  final ValueListenable<ReactionEvent?>? reactionListenable;

  /// 只响应这个房间的表态（null = 任意房间）。
  final String? reactionRoomId;

  @visibleForTesting
  /// 测试开关，关闭所有动画与指针驱动。
  static bool animationsEnabled = true;

  /// 运行期只读开关，供同类动效组件统一响应测试静默开关。
  static bool get animationsActive => animationsEnabled;

  @visibleForTesting
  static String shapeKindOf(String seed) =>
      AvatarCharacter.fromSeed(seed).kind.name;

  @override
  State<BlobAvatar> createState() => _BlobAvatarState();
}

/// 将区域悬停状态传给后代头像，不拦截区域自身的操作。
class AvatarHoverScope extends StatefulWidget {
  const AvatarHoverScope({
    super.key,
    required this.child,
    this.forceHovered = false,
  });

  final Widget child;

  final bool forceHovered;

  @override
  State<AvatarHoverScope> createState() => _AvatarHoverScopeState();
}

class _AvatarHoverScopeState extends State<AvatarHoverScope> {
  bool _hovered = false;

  void _set(bool v) {
    if (v == _hovered || !mounted) return;
    setState(() => _hovered = v);
  }

  @override
  Widget build(BuildContext context) {
    return MouseRegion(
      opaque: false,
      onEnter: (_) => _set(true),
      onExit: (_) => _set(false),
      child: _AvatarHover(
        hovered: _hovered || widget.forceHovered,
        child: widget.child,
      ),
    );
  }
}

/// 由已持有悬停状态的容器直接广播，避免重复命中区域。
class AvatarHoverBroadcast extends StatelessWidget {
  const AvatarHoverBroadcast({
    super.key,
    required this.hovered,
    required this.child,
  });

  final bool hovered;
  final Widget child;

  @override
  Widget build(BuildContext context) =>
      _AvatarHover(hovered: hovered, child: child);
}

class _AvatarHover extends InheritedWidget {
  const _AvatarHover({required this.hovered, required super.child});

  final bool hovered;

  @override
  bool updateShouldNotify(_AvatarHover old) => hovered != old.hovered;
}

class _BlobAvatarState extends State<BlobAvatar> with TickerProviderStateMixin {
  late AvatarCharacter _baseCharacter = AvatarCharacter.fromSeed(widget.seed);
  late AvatarCharacter _character = _baseCharacter;
  late Color _resolvedColor = widget.color;
  AnimationController? _wobble;
  AnimationController? _blink;
  AnimationController? _poke;
  math.Random? _rng;
  Timer? _blinkTimer;
  Timer? _settleTimer;

  bool _following = false;

  /// 已经为“帧末再算一次视线”排过队（防止同一帧里重复排）
  bool _deferFollowScheduled = false;

  bool _followHovered = false;

  final ValueNotifier<Offset> _gaze = ValueNotifier(Offset.zero);

  Offset _gazeTarget = Offset.zero;

  Ticker? _gazeTicker;
  Duration _lastGazeTick = Duration.zero;

  /// 微动作的歪头角度（弧度），与视线共用同一个 ticker 做阻尼插值。
  /// 歪头角度用 ValueNotifier：wobble 休眠、视线也收敛时，纯歪头动画
  /// 仍然要能重绘（AnimatedBuilder 直接在听它），且不额外开 Ticker。
  final ValueNotifier<double> _roll = ValueNotifier<double>(0);
  double _rollTarget = 0;

  /// 表态动画代数：连续两次表态时，先一次的回调不能把后一次的 mood 抹掉。
  int _reactionGen = 0;

  /// 指针离开后的「回正」仍走快速率（9.0）—— 眼睛被鼠标带着跑完
  /// 一瞬间就该收回原位，用 3.2 会像反应迟钝。自主动作用柔和速率。
  bool _fastReturn = false;

  /// 表态微表情包络（按需创建，1400ms 单次播放，绝不 repeat）。
  AnimationController? _reaction;
  ReactionMood? _activeReactionMood;

  /// 上一次「活动唤醒」的帧时间戳（1.5s 内不重复刷唤醒）。
  Duration? _lastActivityStamp;

  ValueListenable<int>? _subscribedActivity;
  ValueListenable<ReactionEvent?>? _subscribedReaction;

  Timer? _ambientTimer;

  bool _awake = false;

  /// 系统「减少动态效果」（MediaQuery.disableAnimations）：开着就整颗头像静止。
  bool _reduceMotion = false;

  bool get _alive =>
      widget.animate && BlobAvatar.animationsEnabled && !_reduceMotion;

  bool get _ambientAllowed => AvatarLife.ambientAllowedFor(
        animationsEnabled: BlobAvatar.animationsEnabled,
        reduceMotion: _reduceMotion,
        mobile: AvatarLife.mobileProfile,
        activeWork: widget.mood.isActiveWork,
        alive: _alive,
        awake: _awake,
      );

  @override
  void initState() {
    super.initState();

    _rng = math.Random(widget.seed.hashCode);

    _syncAnimationMode();
    _syncSignalSubscriptions();
  }

  /// 控制器按需创建并复用，模式切换时重排活动与休眠。
  void _syncAnimationMode() {
    if (!_alive) {
      _sleep();
      return;
    }
    final wobbleDuration = widget.mood == AvatarMood.speaking
        ? const Duration(milliseconds: 5500)
        : const Duration(seconds: 11);
    _wobble ??= AnimationController(
      vsync: this,
      duration: wobbleDuration,
    );
    if (_wobble!.duration != wobbleDuration) {
      _wobble!.duration = wobbleDuration;
      if (_wobble!.isAnimating) _wobble!.repeat();
    }
    _blink ??= AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 190),
    );
    _poke ??= AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 520),
    );
    _reaction ??= AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 1400),
    );
    _wake();
  }

  void _wake() {
    if (!mounted || !_alive) return;
    if (!_awake) {
      _awake = true;
      _wobble?.repeat();
      _scheduleBlink();
    }
    _syncAmbient();
    _settleTimer?.cancel();
    // ★ 忙/说话也要挂一个上限。
    //
    //   原来这里是 `if (widget.mood.isActiveWork) return;`——
    //   意思是“忙就永远动”，于是 `_wobble.repeat()` 永不停止：
    //   一个忙头像 2 个 Ticker × 60fps，永远在要帧；界面上一旦有 bot
    //   在干活（或有一条卡死的 streaming 消息把界面顶成 busy），
    //   客户端就一直在烧光栅——实测空闲 130% 单核，最小化也停不下来。
    //
    //   现在改成“忙也等一个（更长的）静默窗口”：
    //     · 任何真实事件（新 token / 新工具行 / 悬停 / 点击）都会再调 _wake()
    //       把计时器重置 —— 所以正常流水线的手感一点不变；
    //     · 只有“真的卡住不动了”才会落进低频（_sleep 停 wobble，
    //       ambient 仍然跑，眼睛还会慢慢漂，看起来是安静而不是死了）。
    _settleTimer = Timer(
      widget.mood.isActiveWork
          ? AvatarLife.activeWorkSettleAfter
          : AvatarLife.settleAfter,
      _sleep,
    );
  }

  void _sleep() {
    if (!mounted) return;
    _wobble?.stop();
    _blinkTimer?.cancel();
    _blink?.value = 0;
    _poke?.stop();
    _poke?.value = 0;
    _reaction?.stop();
    _reaction?.value = 0;
    ++_reactionGen;
    _activeReactionMood = null;
    _awake = false;
    _syncAmbient();
  }

  void _scheduleBlink() {
    _blinkTimer?.cancel();
    if (!mounted || _blink == null) return;
    final delay = Duration(milliseconds: 2600 + (_rng?.nextInt(4200) ?? 2000));
    _blinkTimer = Timer(delay, () => unawaited(_runBlink(allowDouble: true)));
  }

  Future<void> _runBlink({required bool allowDouble}) async {
    if (!mounted || !_awake || _blink == null) return;
    await _blink!.forward(from: 0);
    if (!mounted || !_awake || _blink == null) return;
    await _blink!.reverse();
    if (!mounted || !_awake || _blink == null) return;
    if (allowDouble && ((_rng?.nextInt(100) ?? 50) < 22)) {
      _blinkTimer = Timer(
        const Duration(milliseconds: 70),
        () => unawaited(_runBlink(allowDouble: false)),
      );
      return;
    }
    _scheduleBlink();
  }

  void _followPointer() {
    final p = AvatarLife.pointer.value;
    if (!mounted || !BlobAvatar.animationsEnabled || p == null) return;

    // ★★ 先看“现在是什么阶段”—— 这一条是 rc.2 新增的入口，rc.1 的守卫拦不住。
    //
    //   `localToGlobal` 不只是“读一下坐标”，它会沿祖先链调 `applyPaintTransform`。
    //   如果现在处在 build / layout 阶段，祖先可能还没准备好：
    //     · 祖先 sliver 还没给子节点写 `layoutOffset`
    //         → `childMainAxisPosition` 里的 `childScrollOffset(child)!` 空断言
    //           (sliver_multi_box_adaptor.dart:660，日志里那条 rc.2 新崩溃)
    //     · 祖先 RenderTransform 还没 size → `box.dart:2251 'hasSize'` 断言
    //
    //   而 `_syncFollow` 就是从 `didUpdateWidget` / `didChangeDependencies` 里
    //   同步调过来的 —— 那时正处在 `SliverMultiBoxAdaptor._createOrObtainChild
    //   → invokeLayoutCallback → buildScope` 的 layout 中间（日志栈 #55~#63）。
    //
    //   所以这里**不在当前阶段硬算，推到帧末再算**：
    //   post-frame 时 layout 已完成、`layoutOffset` 已写，算出来的坐标才是对的；
    //   而“这一帧眼睛慢一步”根本看不出来（本来就有 9/s 的指数阻尼）。
    //
    //   ★ 不用 try/catch 吞异常：那只盖住症状，而且会静默算出一个错坐标。
    final phase = SchedulerBinding.instance.schedulerPhase;
    if (phase == SchedulerPhase.persistentCallbacks ||
        phase == SchedulerPhase.midFrameMicrotasks) {
      if (_deferFollowScheduled) return;
      _deferFollowScheduled = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        _deferFollowScheduled = false;
        if (mounted) _followPointer();
      });
      return;
    }

    final box = context.findRenderObject() as RenderBox?;
    // ★ 四个条件缺一不可 —— 任何一个不满足时「这一帧算不出全局坐标」。
    //
    //   · box == null       还没建出 render object
    //   · !hasSize          还没 layout（size 是 null）
    //   · !attached         已经从 render tree 上摘下
    //   · owner.rootNode==null  整个 View 已被 deactivate（见下文）
    //
    // ★★ 为什么必须判 attached：
    //
    //   `RenderBox.localToGlobal` 直接转给 `RenderObject.getTransformTo`，
    //   而那个方法是这么开头的（flutter 3.x，object.dart:3686-3699）：
    //
    //       Matrix4 getTransformTo(RenderObject? target) {
    //         assert(attached);                       // ← 3687
    //         ...
    //         RenderObject to = target ?? owner!.rootNode!;   // ← 3699
    //
    //   **debug 下先撞 3687 的 assert；release/profile 下 assert 被剥掉，
    //   于是继续跑到 3699 的 `owner!` → 抛
    //   `Null check operator used on a null value`。**
    //
    //   这正是 app.log 里的栈（object.dart:3699 → box.dart:3114 → 本函数）。
    //   也就是说：日志里那些崩溃，就是「在已经从树上摘下的 box 上算局部坐标」，
    //   而 `hasSize` 拦不住它 —— 它读的是缓存的 `_size`，detach 之后仍然是 true。
    //   实测（app/test/blob_avatar_root_detach_test.dart）确认：把本判断退回
    //   `!hasSize` 时，该测试在 detached 的 box 上必抛；加上 `!attached` 后不再抛。
    //
    // ★ 两个条件不是重复的：
    //   · `!attached`          → box 自己被摘（滚出视口、路由切换），debug 先撞 3687
    //   · `owner.rootNode == null` → **整个 View 被 deactivate**（窗口重建、缩放、
    //     DPI/显示器切换）。那一步只把 RenderView 自己 detach，后代 _owner 还在，
    //     所以 `attached` 仍为 true —— 3687 的 assert 根本不报，直接撞 3699 的
    //     `owner!.rootNode!`。只判 attached 盖不住这条路径，两个都得留。
    if (box == null || !box.attached || !box.hasSize || box.owner?.rootNode == null) {
      return;
    }
    _aimGaze(
      eyeOffsetToward(
        avatarCenter: box.localToGlobal(box.size.center(Offset.zero)),
        pointer: p,
        size: widget.size,
      ),
    );
    _wake();
  }

  void _aimGaze(Offset next) {
    if ((next - _gazeTarget).distance < 0.2) return;
    _gazeTarget = next;
    _startGazeTicker();
  }

  void _aimRoll(double next) {
    if ((next - _rollTarget).abs() < 0.004) return;
    _rollTarget = next;
    _startGazeTicker();
  }

  void _startGazeTicker() {
    if (_gazeTicker?.isActive ?? false) return;
    if (!mounted) return;
    _lastGazeTick = Duration.zero;
    (_gazeTicker ??= createTicker(_onGazeTick)).start();
  }

  void _onGazeTick(Duration elapsed) {
    final dt = _lastGazeTick == Duration.zero
        ? 1 / 60
        : (elapsed - _lastGazeTick).inMicroseconds / 1e6;
    _lastGazeTick = elapsed;
    if (!mounted) return;
    // 指针跟随 / 指针离开后的回正：快速率；自主微动作：柔和速率（3.2）
    final rate = _following || _fastReturn
        ? AvatarLife.gazeFollowRate
        : AvatarLife.ambientGazeRate;
    final step = advanceGaze(
      current: _gaze.value,
      target: _gazeTarget,
      dtSeconds: dt,
      rate: rate,
    );
    _gaze.value = step.value;

    // 歪头用同一个 ticker：指数阻尼趋近目标，和视线一起收敛后停表。
    final rollDiff = _rollTarget - _roll.value;
    final rollArrived = rollDiff.abs() < 0.002;
    if (rollArrived) {
      _roll.value = _rollTarget;
    } else {
      final k = 1 - math.exp(-rate * dt.clamp(0.0, 0.1));
      _roll.value += rollDiff * k;
    }

    if (step.arrived) _fastReturn = false;
    if (step.arrived && rollArrived) {
      _gazeTicker?.stop();
    }
  }

  void _onEnter(PointerEnterEvent _) {
    _selfHovered = true;
    _syncFollow();
  }

  void _onExit(PointerExitEvent _) {
    _selfHovered = false;
    _syncFollow();
  }

  void _startFollow() {
    if (_following) return;
    if (!BlobAvatar.animationsEnabled || !widget.followPointer) return;
    AvatarLife.pointer.addListener(_followPointer);
    _following = true;
    _fastReturn = false;
    // 自主歪头途中鼠标移进来：先把歪头收回，避免卡在一个角度上
    _aimRoll(0);
    _followPointer();
    _wake();
    _syncAmbient();
  }

  void _stopFollow() {
    if (!_following) return;
    AvatarLife.pointer.removeListener(_followPointer);
    _following = false;
    _fastReturn = true;
    _aimRoll(0);
    _aimGaze(Offset.zero);
    _syncAmbient();
  }

  bool _scopeHovered = false;

  bool _selfHovered = false;

  bool _hoveredNow() => widget.hovered || _scopeHovered || _selfHovered;

  /// 自身、区域和显式悬停共同决定跟随；禁用后立即解绑。
  void _syncFollow() {
    final h =
        _hoveredNow() && widget.followPointer && BlobAvatar.animationsEnabled;
    if (h == _followHovered) return;
    _followHovered = h;
    if (h) {
      _startFollow();
    } else {
      _stopFollow();
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // 系统动效开关变了要立刻停/恢复（无障碍设置是随时可改的）。
    // ★ 用 maybeDisableAnimationsOf 而不是 maybeOf().disableAnimations：
    //   后者订阅整个 MediaQueryData —— 键盘高度、安全区一变就重建，
    //   而这里只关心 disableAnimations 这一个 aspect。
    final reduce = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    if (reduce != _reduceMotion) {
      _reduceMotion = reduce;
      _syncAnimationMode();
    }
    _scopeHovered =
        context.dependOnInheritedWidgetOfExactType<_AvatarHover>()?.hovered ??
        false;
    _syncFollow();
  }

  @override
  void didUpdateWidget(BlobAvatar old) {
    super.didUpdateWidget(old);
    if (widget.seed != old.seed) {
      _baseCharacter = AvatarCharacter.fromSeed(widget.seed);
      _character = _baseCharacter;
      _rng = math.Random(widget.seed.hashCode);
    }
    if (widget.seed != old.seed ||
        widget.animate != old.animate ||
        widget.mood != old.mood) {
      _syncAnimationMode();
    }
    if (widget.hovered != old.hovered ||
        widget.followPointer != old.followPointer) {
      _syncFollow();
    }
    if (widget.animate != old.animate ||
        widget.activityListenable != old.activityListenable ||
        widget.reactionListenable != old.reactionListenable) {
      _syncSignalSubscriptions();
    }
    if (widget.size != old.size && _following) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _following) _followPointer();
      });
    }
  }

  void _onPoke() {
    if (!_alive || _poke == null) return;
    _wake();
    unawaited(_poke!.forward(from: 0));
  }

  double _elasticPoke(double t) {
    if (t <= 0 || t >= 1) return 0;
    return math.exp(-4.5 * t) * math.sin(t * math.pi * 2.5);
  }

  double _pokeSmile(double t) {
    if (t <= 0 || t >= 0.85) return 0;
    return math.sin((t / 0.85) * math.pi).clamp(0.0, 1.0);
  }

  /// 忙碌或醒着的头像间歇变换视线；指针跟随时暂停自主动作。
  void _syncAmbient() {
    _ambientTimer?.cancel();
    _ambientTimer = null;
    if (!_ambientAllowed) return;
    _scheduleAmbient();
  }

  void _scheduleAmbient() {
    if (!mounted || !_ambientAllowed) return;
    if (_following) return;
    final rng = _rng;
    if (rng == null) return;
    final active = widget.mood.isActiveWork;
    final base = active ? 1400 : 2600;
    final jitter = rng.nextInt(active ? 1600 : 4200);
    _ambientTimer = Timer(Duration(milliseconds: base + jitter), _doAmbient);
  }

  void _doAmbient() {
    if (!mounted || !_ambientAllowed || _following) return;
    final rng = _rng;
    if (rng == null) return;
    _fastReturn = false;
    final steps = planAmbientGesture(
      mood: widget.mood,
      rng: rng,
      size: widget.size,
    );
    _runAmbientStep(steps, 0);
  }

  /// 逐步执行微动作序列：设目标 → 保持 holdMs → 下一步，末尾回正后重排下次。
  void _runAmbientStep(List<AmbientGestureStep> steps, int index) {
    if (!mounted || !_ambientAllowed || _following) return;
    if (index >= steps.length) {
      _scheduleAmbient();
      return;
    }
    final step = steps[index];
    _aimGaze(step.targetGaze);
    _aimRoll(step.targetRoll);
    if (step.triggerDoubleBlink) unawaited(_runBlink(allowDouble: true));
    _ambientTimer = Timer(
      Duration(milliseconds: step.holdMs),
      () => _runAmbientStep(steps, index + 1),
    );
  }

  /// 活动/表态信号订阅：严格成对，animate=false 的静态头像一根都不挂。
  void _syncSignalSubscriptions() {
    final activity = _alive ? widget.activityListenable : null;
    if (!identical(activity, _subscribedActivity)) {
      _subscribedActivity?.removeListener(_onActivityTick);
      _subscribedActivity = activity;
      _subscribedActivity?.addListener(_onActivityTick);
    }
    final reaction = _alive ? widget.reactionListenable : null;
    if (!identical(reaction, _subscribedReaction)) {
      _subscribedReaction?.removeListener(_onReactionEvent);
      _subscribedReaction = reaction;
      _subscribedReaction?.addListener(_onReactionEvent);
    }
  }

  /// 房间有活动（token / 工具步骤 / 完成 / 表态）→ 刷新静默窗口。
  void _onActivityTick() {
    if (!mounted || !_alive) return;
    // currentFrameTimeStamp 只在帧内有值；这里用系统帧时间戳（恒有值，
    // 测试里随 pump 推进），避免在回调线程外读它触发断言。
    final stamp = SchedulerBinding.instance.currentSystemFrameTimeStamp;
    final last = _lastActivityStamp;
    if (last != null &&
        stamp - last < const Duration(milliseconds: 1500)) {
      return;
    }
    _lastActivityStamp = stamp;
    _wake();
  }

  /// 表态事件：只有「给自己的、加了表情的、本房间的」才播。
  void _onReactionEvent() {
    if (!mounted || !_alive) return;
    final event = widget.reactionListenable?.value;
    if (event == null || !event.added) return;
    if (widget.reactionRoomId != null &&
        event.roomId != widget.reactionRoomId) {
      return;
    }
    if (event.targetAuthorId != widget.seed &&
        event.botId != widget.seed) {
      return;
    }
    _playReaction(event.mood);
  }

  void _playReaction(ReactionMood mood) {
    if (!mounted || !_alive) return;
    _wake();
    final controller = _reaction;
    if (controller == null) return;
    _activeReactionMood = mood;
    final gen = ++_reactionGen;
    unawaited(
      controller.forward(from: 0).whenComplete(() {
        // ★ 连续表态（👍 后 200ms 又点 🐶）：先一次的完成回调不能抹掉后一次。
        if (!mounted || gen != _reactionGen) return;
        // 播完停在 1.0（包络已归 0）；绝不 repeat，避免常驻 Ticker。
        _activeReactionMood = null;
      }),
    );
  }

  /// 包络：前 15% 缓入、中段保持、后 30% 缓出。
  double _reactionEnvelope(double t) {
    const fadeIn = 0.15;
    const fadeOut = 0.30;
    if (t <= 0 || t >= 1) return 0;
    if (t < fadeIn) return t / fadeIn;
    if (t > 1 - fadeOut) return (1 - t) / fadeOut;
    return 1;
  }

  /// 表态配套的轻弹跳 / 轻歪头（纯函数，供绘制与测试复用）。
  double reactionRollFor(ReactionMood? mood, double intensity) {
    final base = switch (mood) {
      ReactionMood.playful => 0.06,
      ReactionMood.skeptical => -0.05,
      ReactionMood.negative => -0.03,
      _ => 0.0,
    };
    return base * intensity;
  }

  double reactionBounceFor(ReactionMood? mood, double intensity) {
    if (mood != ReactionMood.positive) return 0;
    return -math.sin(intensity * math.pi) * widget.size * 0.03;
  }

  @override
  void dispose() {
    AvatarLife.pointer.removeListener(_followPointer);
    _subscribedActivity?.removeListener(_onActivityTick);
    _subscribedActivity = null;
    _subscribedReaction?.removeListener(_onReactionEvent);
    _subscribedReaction = null;
    _blinkTimer?.cancel();
    _settleTimer?.cancel();
    _ambientTimer?.cancel();
    _gazeTicker?.dispose();
    _gaze.dispose();
    _roll.dispose();
    _wobble?.dispose();
    _blink?.dispose();
    _poke?.dispose();
    _reaction?.dispose();
    super.dispose();
  }

  /// 符号角标仅用于大尺寸主控头像，显式badge优先。
  Widget? _emojiBadge() {
    final e = widget.emoji;
    if (!widget.ring) return null;
    if (e == null || e.trim().isEmpty || widget.size < 40) return null;
    return Text(e, style: TextStyle(fontSize: widget.size * 0.27, height: 1.0));
  }

  @override
  Widget build(BuildContext context) {
    final bot = widget.useBotAppearance
        ? context
              .dependOnInheritedWidgetOfExactType<AppScope>()
              ?.notifier
              ?.botById(widget.seed)
        : null;
    final shape = normalizeAvatarShape(bot?.avatarShape ?? widget.shape);
    final kind = shape == null
        ? _baseCharacter.kind
        : AvatarCharacterKind.values[shape];
    if (_character.kind != kind) _character = _baseCharacter.withKind(kind);
    _resolvedColor = resolveAvatarColor(bot) ?? widget.color;
    final cornerBadge = widget.badge ?? _emojiBadge();
    return MouseRegion(
      onEnter: _onEnter,
      onExit: _onExit,
      child: SizedBox(
        width: widget.size,
        height: widget.size,
        child: Stack(
          clipBehavior: Clip.none,
          children: [
            if (widget.interactive && _alive)
              GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTapDown: (_) => _onPoke(),
                child: _content(),
              )
            else
              _content(),
            if (cornerBadge != null)
              Positioned(
                right: -3,
                bottom: -3,
                child: Container(
                  padding: const EdgeInsets.all(2),
                  decoration: BoxDecoration(
                    color: Theme.of(context).scaffoldBackgroundColor,
                    shape: BoxShape.circle,
                  ),
                  child: cornerBadge,
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _content() {
    final moodLift = switch (widget.mood) {
      AvatarMood.busy => Offset(0, -widget.size * 0.045),
      AvatarMood.listening => Offset(0, widget.size * 0.045),
      AvatarMood.speaking => Offset(0, -widget.size * 0.015),
      AvatarMood.idle || AvatarMood.happy => Offset.zero,
    };

    Widget paint(
      double phase,
      double blink,
      double poke,
      Offset gaze, {
      double smile = 0,
    }) {
      final reactionMood = _activeReactionMood;
      final intensity = reactionMood == null
          ? 0.0
          : _reactionEnvelope(_reaction?.value ?? 0);
      final painted = CustomPaint(
        size: Size.square(widget.size),
        painter: AvatarCharacterPainter(
          character: _character,
          color: _resolvedColor,
          phase: phase,
          blink: blink,
          poke: poke,
          gaze: gaze + moodLift,
          ring: widget.ring,
          mood: widget.mood,
          smile: smile,
          extraRoll: _roll.value + reactionRollFor(reactionMood, intensity),
          reactionMood: intensity > 0.01 ? reactionMood : null,
          reactionIntensity: intensity,
        ),
      );
      final bounce = reactionBounceFor(reactionMood, intensity);
      if (bounce == 0) return painted;
      return Transform.translate(offset: Offset(0, bounce), child: painted);
    }

    if (!_alive || _wobble == null) {
      return RepaintBoundary(
        child: ValueListenableBuilder<Offset>(
          valueListenable: _gaze,
          builder: (context, gaze, _) => paint(0, 0, 0, gaze),
        ),
      );
    }

    return RepaintBoundary(
      child: AnimatedBuilder(
        animation: Listenable.merge([
          _wobble!,
          _blink!,
          _poke!,
          _gaze,
          _roll,
          if (_reaction != null) _reaction!,
        ]),
        builder: (context, _) {
          final pokeRaw = _poke!.value;
          return paint(
            _wobble!.value * 2 * math.pi,
            _blink!.value,
            _elasticPoke(pokeRaw),
            _gaze.value,
            smile: _pokeSmile(pokeRaw),
          );
        },
      ),
    );
  }
}

/// 按稳定成员身份组合头像；空组和单成员居中，最多展示四个。
class GroupBlobAvatar extends StatelessWidget {
  const GroupBlobAvatar({
    super.key,
    required this.seeds,
    required this.size,
    this.animate = true,
    this.mood = AvatarMood.idle,
    this.activityListenable,
    this.reactionListenable,
    this.reactionRoomId,
  });

  final List<String> seeds;
  final double size;
  final bool animate;
  final AvatarMood mood;

  /// 透传给每个成员：群里谁被点了表态，只有那个 seed 会做微表情。
  final ValueListenable<int>? activityListenable;
  final ValueListenable<ReactionEvent?>? reactionListenable;
  final String? reactionRoomId;

  @override
  Widget build(BuildContext context) {
    final shown = seeds.toSet().take(4).toList();
    if (shown.isEmpty) shown.add('pi');
    final inner =
        size *
        (shown.length == 1
            ? 1.0
            : shown.length == 2
            ? 0.72
            : 0.64);
    final layout = switch (shown.length) {
      1 => const [Offset.zero],
      2 => const [Offset(-0.14, -0.12), Offset(0.14, 0.12)],
      3 => const [Offset(-0.17, -0.15), Offset(0.17, -0.15), Offset(0, 0.18)],
      _ => const [
        Offset(-0.17, -0.17),
        Offset(0.17, -0.17),
        Offset(-0.17, 0.17),
        Offset(0.17, 0.17),
      ],
    };
    return SizedBox(
      width: size,
      height: size,
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          for (var i = 0; i < shown.length; i++)
            Positioned(
              key: ValueKey(shown[i]),
              left: size / 2 + layout[i].dx * size - inner / 2,
              top: size / 2 + layout[i].dy * size - inner / 2,
              child: BlobAvatar(
                followPointer: false,
                seed: shown[i],
                color: PB.colorFor(shown[i]),
                size: inner,
                animate: animate,
                mood: mood,
                activityListenable: activityListenable,
                reactionListenable: reactionListenable,
                reactionRoomId: reactionRoomId,
              ),
            ),
        ],
      ),
    );
  }
}
